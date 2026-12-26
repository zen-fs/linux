// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FromThread, ProgramState, SyscallMessage, ToThread } from '@zenfs/linux/uapi/abi';
import { defaultRegionSize, ERESTARTSYS, regionOffset, SyscallData, SyscallStatus } from '@zenfs/linux/uapi/abi';
import { Errno, withErrno } from 'kerium';
import { err, warn } from 'kerium/log';
import type { Section } from 'memium/memory';
import { ProcessMemory } from './mm/nommu.js';
import type { Process } from './process.js';
import { Signal } from './signal.js';
import type { SyscallTable } from './syscall/table.js';
import { dispatch } from './syscall/table.js';

/** Whatever the host runs a thread on: a web worker, or one of Node's. */
export interface HostThread {
	post(message: ToThread): void;
	terminate(): void;
	onMessage(handler: (message: FromThread) => void): void;
	onExit(handler: (code: number) => void): void;
	onError(handler: (error: unknown) => void): void;
}

/** @param script the script that the thread runs, or where it is */
export type ThreadFactory = (script: Uint8Array | URL) => HostThread | Promise<HostThread>;

/** What a thread runs, i.e. what a binary format makes of a program */
export interface ThreadImage {
	script: Uint8Array | URL;
	exe: string;
	interpreter: string;
	/** The program, for a script that doesn't load it */
	module?: WebAssembly.Module;
	/** The syscalls that the program can make, when they aren't the usual ones */
	syscalls?: SyscallTable;
	/** What to continue from, for a program that is a copy of another process */
	state?: ProgramState;
	/** What is mapped in the memory of such a program */
	sections?: Section[];
}

/** The parts of a web worker this uses, so the kernel does not need the DOM to be typed */
interface WebWorker {
	postMessage(message: unknown): void;
	terminate(): void;
	addEventListener(type: string, listener: (event: WorkerEvent) => void): void;
}

/** A `MessageEvent` or an `ErrorEvent`, as much of either as this needs */
interface WorkerEvent {
	data?: unknown;
	message?: string;
	filename?: string;
	lineno?: number;
	error?: unknown;
}

/**
 * What a web worker's `error` event actually says.
 * Stringifying one gives `[object ErrorEvent]`, which says nothing at all.
 */
function describe(event: WorkerEvent): string {
	if (!event.message) return String(event.error ?? event);
	return event.message + (event.filename ? ` (${event.filename}:${event.lineno})` : '');
}

const WebWorker = (globalThis as { Worker?: new (url: URL, options?: { type?: string }) => WebWorker }).Worker;

/** Kept out of the import so it stays opaque to bundlers; a browser build never reaches it */
const node_worker_threads = 'node:' + 'worker_threads';

const entries = new Map<Uint8Array, URL>();

function entry_for(interpreter: Uint8Array): URL {
	let entry = entries.get(interpreter);
	if (entry) return entry;

	if (WebWorker) {
		const blob = new Blob([interpreter as Uint8Array<ArrayBuffer>], { type: 'text/javascript' });
		entry = new URL(URL.createObjectURL(blob));
	} else {
		// Node won't take a blob URL for a worker, but it does read a module out of a `data:` URL
		entry = new URL('data:text/javascript;base64,' + base64(interpreter));
	}

	entries.set(interpreter, entry);
	return entry;
}

function base64(data: Uint8Array): string {
	let text = '';
	for (const byte of data) text += String.fromCharCode(byte);
	return btoa(text);
}

async function host_thread(script: Uint8Array | URL): Promise<HostThread> {
	const entry = script instanceof URL ? script : entry_for(script);

	if (WebWorker) {
		const worker = new WebWorker(entry, { type: 'module' });

		return {
			post: message => worker.postMessage(message),
			terminate: () => worker.terminate(),
			onMessage: handler => worker.addEventListener('message', event => handler(event.data as FromThread)),
			// A web worker has nothing to say when it goes, so an error is the only end we hear about
			onExit: () => {},
			onError: handler => worker.addEventListener('error', event => handler(describe(event))),
		};
	}

	const { Worker: NodeWorker } = (await import(/* @vite-ignore */ node_worker_threads)) as typeof import('node:worker_threads');
	const worker = new NodeWorker(entry);

	return {
		post: message => worker.postMessage(message),
		terminate: () => void worker.terminate(),
		onMessage: handler => void worker.on('message', handler),
		onExit: handler => void worker.on('exit', handler),
		onError: handler => void worker.on('error', handler),
	};
}

export let create_thread: ThreadFactory = host_thread;

/** Run threads on something else, e.g. a pool or a stub for testing */
export function set_thread_factory(factory: ThreadFactory): void {
	create_thread = factory;
}

/**
 * The kernel's half of a process running on its own thread.
 *
 * Everything a sync syscall returns goes through the shared page, since a thread waiting on it can't
 * be handed a message. The page is the control block followed by the return region.
 */
export class Thread {
	public readonly page: SharedArrayBuffer;

	protected readonly control: SyscallData;

	/** Where a syscall leaves anything too big for the control block */
	public readonly region: Uint8Array;

	protected host?: HostThread;

	/** What is running on the thread, once it has started */
	public image?: ThreadImage;

	protected readonly _exited = Promise.withResolvers<number>();

	/** Resolves with the exit code once the thread is gone */
	public readonly exited: Promise<number> = this._exited.promise;

	/** The signals raised but not yet taken, as `1 << sig` */
	public get pending_signals(): number {
		return Atomics.load(this.control.signals, 0);
	}

	protected _interrupts = 0;

	/**
	 * How many times something has interrupted the thread, i.e. signals and being stopped.
	 * This only ever goes up, so a wait can always tell that something arrived after it started.
	 */
	public get interrupts(): number {
		return this._interrupts;
	}

	public constructor(
		public readonly proc: Process,
		regionSize: number = defaultRegionSize
	) {
		if (typeof SharedArrayBuffer == 'undefined')
			throw withErrno('ENOSYS', 'Missing SharedArrayBuffer! If this is a web environment the page must be cross-origin isolated.');

		this.page = new SharedArrayBuffer(regionOffset + regionSize);
		this.control = new SyscallData(this.page);
		this.region = new Uint8Array(this.page, regionOffset, regionSize);
	}

	/**
	 * Start the thread.
	 */
	public async start(image: ThreadImage): Promise<void> {
		const { script, exe, interpreter, module, state, sections } = image;
		this.image = image;
		const host = (this.host = await create_thread(script));

		host.onMessage(message => {
			switch (message.$) {
				case 'syscall':
					void this.syscall(message);
					break;
				case 'memory':
					this.proc.mm = new ProcessMemory(message.memory, sections);
					break;
				case 'fault':
					this.fault(message.reason);
					break;
			}
		});
		host.onError(error => err(`pid ${this.proc.pid}: ${String(error)}`));
		host.onExit(code => this._exited.resolve(this.proc.code ?? code));

		host.post({
			$: 'init',
			page: this.page,
			pid: this.proc.pid,
			argv: this.proc.argv,
			env: this.proc.env,
			cwd: this.proc.cwd,
			exe,
			interpreter,
			module,
			state,
		});
	}

	/** Stop the process for something that it can't handle, i.e. `force_sig` */
	protected fault(reason: string): void {
		warn(`${this.proc.comm}[${this.proc.pid}]: ${reason}`);
		this.proc.killed_by = Signal.SEGV;
		this.proc.exit(128 + Signal.SEGV);
	}

	/** What the last syscall left in the region */
	public get answer(): Uint8Array {
		return this.region.subarray(0, this.control.length);
	}

	/**
	 * Put something in the return region.
	 * A syscall that has more than fits comes back short, which is what a `read` does anyway.
	 * @returns how much of it made it
	 */
	public put(data: Uint8Array): number {
		const length = Math.min(data.byteLength, this.region.byteLength);
		this.region.set(data.subarray(0, length));
		return this.filled(length);
	}

	/** Say how much of the region a syscall wrote into it in place @returns the same */
	public filled(length: number): number {
		this.control.length = Math.min(length, this.region.byteLength);
		return this.control.length;
	}

	protected async syscall({ id, name, args, sync, interruptible }: SyscallMessage): Promise<void> {
		const { proc } = this;
		if (proc.stopped) await proc.continued();
		if (!this.host) return;

		this.control.length = 0;
		const interrupts = this._interrupts;

		let value = interruptible && this.pending_signals ? -ERESTARTSYS : await dispatch(proc, name, args, this.image?.syscalls);
		if (value == -Errno.EINTR && sync && this._interrupts != interrupts) value = -ERESTARTSYS;

		if (proc.stopped) await proc.continued();

		// Nothing can return to a thread that exited or was replaced
		if (!this.host) return;

		if (sync) this.wake(value);
		else this.host.post({ $: 'return', id, value, region: this.region.slice(0, this.control.length) });
	}

	protected wake(value: number): void {
		this.control.value = BigInt(value);
		Atomics.store(this.control.status, 0, SyscallStatus.Done);
		Atomics.notify(this.control.status, 0);
	}

	/**
	 * Raise a signal on the thread, which handles it before the next time it returns from a syscall.
	 * One that is off computing doesn't see it until then.
	 */
	public raise(signal: Signal): void {
		Atomics.or(this.control.signals, 0, 1 << signal);
		this.interrupt();
	}

	/** Take the signal with the lowest number that was raised, i.e. `dequeue_signal` */
	public take_signal(): Signal | undefined {
		const pending = this.pending_signals;
		if (!pending) return;

		const signal: Signal = 31 - Math.clz32(pending & -pending);
		Atomics.and(this.control.signals, 0, ~(1 << signal));
		return signal;
	}

	/** Wake up a syscall that is sleeping, i.e. `signal_wake_up`. Syscalls that are doing something finish it first. */
	public interrupt(): void {
		this._interrupts++;
		this.proc.sigwait.wake_up();
	}

	/** Stop the thread where it stands. This is the only thing that reaches one that isn't listening. */
	public kill(): void {
		this.host?.terminate();
		this.host = undefined;
		this._exited.resolve(this.proc.code ?? 128);
	}
}
