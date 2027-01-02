// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What a thread runs when its program is a WebAssembly module.
 * Every import enters the kernel, except for what only needs the memory of the process.
 */
import { Clock, exported_table, FutexCommand, SignalActionFlag } from '@zenfs/linux/uapi/abi';
import { enter_kernel, ready, returned, set_signal_delivery, trap } from '@zenfs/linux/uapi/base';
import { send } from '@zenfs/linux/uapi/port';
import { Errno } from 'kerium';
import { wasmPageSize } from 'memium/memory';
import { LinkedModules } from './linking.js';
import { CallStack } from './stack.js';

const { module, state, boot_time, descriptor } = await ready;

let memory: WebAssembly.Memory;

/** Write the two halves of a time in milliseconds, with `scale` of the smaller unit in each millisecond */
function put_time(pointer: number, time: number, scale: number): void {
	const view = new DataView(memory.buffer);
	view.setBigInt64(pointer, BigInt(Math.floor(time / 1000)), true);
	view.setBigInt64(pointer + 8, BigInt(Math.floor((time % 1000) * scale)), true);
}

function clock_time(clock: Clock): number | undefined {
	switch (clock) {
		case Clock.Realtime:
		case Clock.RealtimeCoarse:
			return Date.now();
		case Clock.Monotonic:
		case Clock.MonotonicRaw:
		case Clock.MonotonicCoarse:
		case Clock.Boottime:
			return performance.timeOrigin + performance.now() - boot_time;
		case Clock.ProcessCpu:
		case Clock.ThreadCpu:
			return performance.now();
	}
}

/** What doesn't have to enter the kernel, like the vDSO */
const local: Record<string, WebAssembly.ImportValue> = {
	SYS_clock_gettime(clock: Clock, pointer: number): bigint {
		const time = clock_time(clock);
		if (time === undefined) return -BigInt(Errno.EINVAL);
		put_time(pointer, time, 1e6);
		return 0n;
	},

	SYS_clock_getres(clock: Clock, pointer: number): bigint {
		if (clock_time(clock) === undefined) return -BigInt(Errno.EINVAL);
		if (pointer) put_time(pointer, 1, 1e6);
		return 0n;
	},

	SYS_gettimeofday(pointer: number): bigint {
		if (pointer) put_time(pointer, Date.now(), 1e3);
		return 0n;
	},

	/** There is only one address space, so it doesn't matter whether the futex is private */
	SYS_futex(pointer: number, operation: number, value: number, timeout: number): bigint {
		const words = new Int32Array(memory.buffer);
		const command: FutexCommand = operation & ~FutexCommand.PrivateFlag;

		switch (command) {
			case FutexCommand.Wait: {
				const view = new DataView(memory.buffer);
				const time = timeout ? Number(view.getBigInt64(timeout, true)) * 1000 + Number(view.getBigInt64(timeout + 8, true)) / 1e6 : Infinity;
				const result = Atomics.wait(words, pointer >> 2, value, time);
				if (result == 'not-equal') return -BigInt(Errno.EAGAIN);
				if (result == 'timed-out') return -BigInt(Errno.ETIMEDOUT);
				return 0n;
			}
			case FutexCommand.Wake:
				return BigInt(Atomics.notify(words, pointer >> 2, value));
			default:
				return -BigInt(Errno.ENOSYS);
		}
	},
};

/** Syscalls return an `i64`, and everything else that a program can import returns an `i32` */
function forward(name: string): WebAssembly.ImportValue {
	if (name.startsWith('SYS_')) return (...args: unknown[]) => trap(name, args);
	return (...args: unknown[]) => Number(trap(name, args));
}

let stack: CallStack | undefined;

/** What takes the program off of its stack, if it can be */
const suspending: Record<string, WebAssembly.ImportValue> = {
	SYS_fork: () => stack?.fork('SYS_fork') ?? -BigInt(Errno.ENOSYS),
	SYS_vfork: () => stack?.fork('SYS_vfork') ?? -BigInt(Errno.ENOSYS),
	SYS_clone: (...args: unknown[]) => stack?.fork('SYS_clone', args) ?? -BigInt(Errno.ENOSYS),
	SYS_clone3: (...args: unknown[]) => stack?.fork('SYS_clone3', args) ?? -BigInt(Errno.ENOSYS),
	setjmp: (pointer: number) => stack?.setjmp(pointer) ?? 0,
	sigsetjmp: (pointer: number, save_mask: number) => stack?.setjmp(pointer, save_mask) ?? 0,
	longjmp(pointer: number, value: number) {
		if (stack) stack.longjmp(pointer, value);
		trap('longjmp', []);
	},
};

type Handler = (...args: (number | bigint)[]) => void;

/**
 * Call a signal handler.
 * Binaryen's `--fpcast-emu` changes every function in the table to have the same type, with many `i64` parameters.
 */
function call_handler(handler: Handler, signal: number): void {
	if (handler.length > 3) handler(...Array.from({ length: handler.length }, (_, i) => (i ? 0n : BigInt(signal))));
	else handler(signal, 0, 0);
}

/** Run the handler of every signal that was raised, like `exit_to_user_mode_loop` */
function deliver(table: WebAssembly.Table): boolean {
	let restart = true;

	while (true) {
		const signal = Number(enter_kernel('take_signal', [], false));
		if (!signal) return restart;

		const [index, flags, restore] = new BigUint64Array(returned.slice().buffer);
		restart &&= !!(Number(flags) & SignalActionFlag.Restart);

		const call = (): void => call_handler(table.get(Number(index)) as Handler, signal);
		if (stack) stack.run_handler(call);
		else call();

		enter_kernel('finish_signal', [restore], false);
	}
}

const import_of = (name: string): WebAssembly.ImportValue => local[name] ?? suspending[name] ?? forward(name);

/** @returns what starts the program */
function load_linked(linker: WebAssembly.Module): () => void {
	const linked = new LinkedModules(
		linker,
		name => (name == '__dl_load' ? load : import_of(name)),
		state && { memory: state.memory!, modules: state.modules! }
	);
	({ memory } = linked);
	stack = CallStack.of_linked(linked);

	function load(...args: Parameters<LinkedModules['load']>): number {
		try {
			return linked.load(...args);
		} catch (error) {
			return error instanceof RangeError ? -Errno.ENOMEM : -Errno.ENOEXEC;
		}
	}

	send({ $: 'memory', memory });
	set_signal_delivery(() => deliver(linked.table));
	return () => linked.start(descriptor);
}

/** @returns what starts the program */
async function load_static(module: WebAssembly.Module): Promise<() => void> {
	const imports: WebAssembly.Imports = {};
	for (const { module: from, name } of WebAssembly.Module.imports(module)) (imports[from] ??= {})[name] = import_of(name);

	const { exports } = await WebAssembly.instantiate(module, imports);
	memory = exports.memory as WebAssembly.Memory;
	stack = CallStack.of(exports);

	if (state) {
		const { byteLength } = memory.buffer;
		memory.grow((state.memory!.byteLength - byteLength) / wasmPageSize);
		new Uint8Array(memory.buffer).set(new Uint8Array(state.memory!));
	}

	send({ $: 'memory', memory });
	const table = exports[exported_table] as WebAssembly.Table | undefined;
	if (table) set_signal_delivery(() => deliver(table));

	return exports._start as () => void;
}

try {
	const is_linked = WebAssembly.Module.imports(module!).some(({ kind }) => kind == 'memory');
	const start = is_linked ? load_linked(module!) : await load_static(module!);

	if (state) stack!.restore(state);
	if (stack) stack.run(start);
	else start();
	trap('SYS_exit_group', [0]);
} catch (error) {
	send({ $: 'fault', reason: String(error) });
}
