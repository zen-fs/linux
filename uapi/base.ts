// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The syscall boundary, from userspace.
 *
 * A sync syscall goes out over `postMessage` and the thread then blocks on the shared page, so the
 * arguments can be any values structured clone handles but the result cannot: it comes back as an
 * `i64`, with anything bigger left in the region. {@link returnedCopy} is that region.
 */
import { Errno, UV } from 'kerium';
import type { InitMessage, Syscalls } from './abi.js';
import { ERESTARTSYS, regionOffset, SyscallData, SyscallStatus } from './abi.js';
import { receive, send } from './port.js';

/** The control block of this thread's shared page, once the kernel has handed it over */
let control: SyscallData | undefined;

/** What the last syscall left behind */
export let returned: Uint8Array<ArrayBufferLike> = new Uint8Array();

/** What the last syscall returned, kept whole since a `number` can't hold every `i64` exactly */
let value = 0n;

/** What the kernel started this thread with */
export let init: InitMessage | undefined;

const started = Promise.withResolvers<InitMessage>();

/** Resolves once the kernel has handed over the shared page and this thread knows what it is */
export const ready: Promise<InitMessage> = started.promise;

const waiters = new Map<number, PromiseWithResolvers<number>>();

/** What userspace does when a signal arrives, i.e. the handlers `sigaction` installed */
export type SignalHandler = (signal: number) => void;

const signalHandlers = new Map<number, Set<SignalHandler>>();

receive(message => {
	switch (message.$) {
		case 'init':
			control = new SyscallData(message.page);
			init = message;
			started.resolve(message);
			break;
		case 'return': {
			const waiter = waiters.get(message.id);
			if (!waiter) return;
			waiters.delete(message.id);
			returned = message.region ?? new Uint8Array();
			value = BigInt(message.value);
			waiter.resolve(message.value);
			break;
		}
	}
});

/** Runs the handlers of every signal that was raised @returns whether the syscall they interrupted should be made again */
export type SignalDelivery = () => boolean;

let deliver: SignalDelivery = () => {
	let restart = true;

	while (true) {
		const signal = Number(enter_kernel('take_signal', [], false));
		if (!signal) return restart;
		restart = false;
		for (const handler of [...(signalHandlers.get(signal) ?? [])]) handler(signal);
	}
};

/** Handle signals some other way than with {@link on_signal} */
export function set_signal_delivery(delivery: SignalDelivery): void {
	deliver = delivery;
}

/** Ask to be told when a signal arrives. The kernel is told too, so it stops taking the default action. */
export function on_signal(signal: number, handler: SignalHandler): void {
	let handlers = signalHandlers.get(signal);
	if (!handlers) signalHandlers.set(signal, (handlers = new Set()));
	handlers.add(handler);
	syscall('sigaction', signal, true);
}

/** Go back to the default action for a signal */
export function off_signal(signal: number, handler?: SignalHandler): void {
	const handlers = signalHandlers.get(signal);
	if (!handlers) return;

	if (handler) handlers.delete(handler);
	else handlers.clear();

	if (handlers.size) return;
	signalHandlers.delete(signal);
	syscall('sigaction', signal, false);
}

let _nextId = 1;

/** Syscalls that a signal always cuts short, even if the program asked for them to be restarted */
const never_restarted = new Set([
	...['SYS_poll', 'SYS_ppoll', 'SYS_select', 'SYS_pselect6', 'SYS_epoll_wait', 'SYS_epoll_pwait', 'SYS_epoll_pwait2'],
	...['SYS_nanosleep', 'SYS_clock_nanosleep', 'SYS_pause', 'SYS_rt_sigsuspend'],
]);

/** Make a syscall, and handle signals the way Linux does before going back to userspace */
export function trap(name: string, args: unknown[]): bigint {
	while (true) {
		const result = enter_kernel(name, args, true);
		const interrupted = result == -BigInt(ERESTARTSYS);

		if (!interrupted && !Atomics.load(control!.signal_pending, 0)) return result;

		// Handlers can make syscalls of their own, which use the same region
		const answer = returned.slice();
		const handled = !!Atomics.load(control!.signal_pending, 0);
		const restart = deliver();

		if (!interrupted || (handled && (!restart || never_restarted.has(name)))) {
			returned = answer;
			value = interrupted ? -BigInt(Errno.EINTR) : result;
			return value;
		}
	}
}

/**
 * Enter the kernel and block until it is done, i.e. the `syscall` instruction.
 * @param interruptible whether signals that arrived since the last syscall come first
 */
export function enter_kernel(name: string, args: unknown[], interruptible: boolean): bigint {
	if (!control) throw UV('ENOSYS', { syscall: name });

	const id = _nextId++;
	control.id = id;
	control.length = 0;
	Atomics.store(control.status, 0, SyscallStatus.Pending);

	send({ $: 'syscall', id, name, args, sync: true, interruptible });

	// `not-equal` means the kernel answered before we got here, so either way the page has the result
	Atomics.wait(control.status, 0, SyscallStatus.Pending);

	value = control.value;
	returned = new Uint8Array(control.buffer, regionOffset, control.length);
	return value;
}

/**
 * Make a syscall and block until it is done.
 * @returns what the kernel returned, with a negative value being `-errno` the way a Linux syscall returns
 */
export function syscall_raw<K extends keyof Syscalls>(name: K, ...args: Parameters<Syscalls[K]>): number {
	return Number(trap(name, args));
}

/**
 * Make a syscall and block until it is done.
 * @throws whatever the syscall failed with
 */
export function syscall<K extends keyof Syscalls>(name: K, ...args: Parameters<Syscalls[K]>): number {
	const value = syscall_raw(name, ...args);
	if (value < 0) throw UV(errno_name(-value), { syscall: name });
	return value;
}

/**
 * Like {@link syscall}, for the handful that count in something a `number` can't hold exactly, e.g.
 * an offset in a file.
 */
export function syscall_64<K extends keyof Syscalls>(name: K, ...args: Parameters<Syscalls[K]>): bigint {
	syscall(name, ...args);
	return value;
}

/**
 * Make a syscall without blocking. The kernel answers with a message, so this works with no shared
 * page at all, which is what a browser without cross-origin isolation gives you.
 */
export async function syscall_async<K extends keyof Syscalls>(name: K, ...args: Parameters<Syscalls[K]>): Promise<number> {
	const id = _nextId++;
	const waiter = Promise.withResolvers<number>();
	waiters.set(id, waiter);
	send({ $: 'syscall', id, name, args, sync: false });

	const value = await waiter.promise;
	if (value < 0) throw UV(errno_name(-value), { syscall: name });
	return value;
}

export function copyOut<const T>(struct: new (buffer: ArrayBuffer, byteOffset: number) => T): T {
	const copy = returned.slice();
	return new struct(copy.buffer, copy.byteOffset);
}

/** kerium's `Errno` is a numeric enum, so the name a code goes with is a lookup away */
function errno_name(code: number): keyof typeof Errno {
	return (Errno as unknown as Record<number, keyof typeof Errno>)[code] ?? 'EINVAL';
}
