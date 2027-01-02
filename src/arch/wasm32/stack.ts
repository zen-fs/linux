// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Taking a program off of its call stack and putting it back, which is what `fork` and `setjmp` are made of.
 * This works for programs that were built with Binaryen's Asyncify.
 * @see https://github.com/WebAssembly/binaryen/blob/main/src/passes/Asyncify.cpp
 */
import type { LoadedModule, ProgramState, SavedJump, SavedStack } from '@zenfs/linux/uapi/abi';
import { exported_global, MapFlag, SignalMaskCommand } from '@zenfs/linux/uapi/abi';
import { trap } from '@zenfs/linux/uapi/base';
import { Errno } from 'kerium';
import { struct, types as t } from 'memium';
import type { LinkedModules } from './linking.js';

/** What Asyncify exports */
interface Asyncify {
	asyncify_start_unwind(data: number): void;
	asyncify_stop_unwind(): void;
	asyncify_start_rewind(data: number): void;
	asyncify_stop_rewind(): void;
	asyncify_get_state(): AsyncifyState;
}

enum AsyncifyState {
	Normal = 0,
	Unwinding = 1,
	Rewinding = 2,
}

/** What the pointers given to Asyncify point at. The stack follows it. */
class AsyncifyData extends struct('asyncify_data', { current: t.uint32, end: t.uint32 }) {}

/** How much room there is for a stack in bytes */
const buffer_size = 1024 * 1024;

/** The parts of a `sigjmp_buf` after the 26 `long`s for a `jmp_buf` */
const jmp_buf_has_mask = 208;
const jmp_buf_mask = 216;
const sigset_size = 8;

/** Thrown to get off of the stack for a `longjmp` */
class Jump extends Error {
	public constructor(
		public readonly id: number,
		public readonly value: number
	) {
		super('longjmp to a function that already returned');
	}
}

/** Something that has to be done while the program isn't on its stack @returns what the import returns afterwards */
type Suspension = (stack: SavedStack) => number | bigint;

/** The call stack of a program */
export class CallStack {
	/** Where in memory stacks are saved, once there has been one */
	protected buffer: number = 0;

	/** Where the program can jump back to. A handler has its own, since it can't be resumed after it returns. */
	protected jumps = new Map<number, SavedJump>();

	protected next_jump: number = 1;

	/** How many handlers the program is in */
	protected depth: number = 0;

	protected suspension?: Suspension;
	protected globals_before: WebAssembly.Global['value'][] = [];

	/** What the import that the program is resumed in returns */
	protected result: number | bigint = 0;

	protected constructor(
		protected readonly asyncify: Asyncify,
		protected readonly memory: WebAssembly.Memory,
		/** Every variable, the stack pointer first. Loading a library adds to these. */
		protected readonly globals: readonly WebAssembly.Global[],
		/** What to load for a copy of the process */
		protected readonly modules?: LoadedModule[]
	) {}

	/** @returns nothing for programs that don't support this */
	public static of(exports: WebAssembly.Exports): CallStack | undefined {
		if (!('asyncify_start_unwind' in exports)) return;
		const globals = Object.keys(exports)
			.filter(name => name.startsWith(exported_global))
			.map(name => exports[name] as WebAssembly.Global);
		return new CallStack(exports as unknown as Asyncify, exports.memory as WebAssembly.Memory, globals);
	}

	/** Every module has to be built to share the state of Asyncify. @returns nothing when the dynamic linker isn't */
	public static of_linked({ linker, memory, globals, loaded }: LinkedModules): CallStack | undefined {
		if (!('asyncify_start_unwind' in linker)) return;
		return new CallStack(linker as unknown as Asyncify, memory, globals, loaded);
	}

	/** Call into the program, doing what it asks for when that takes it off of the stack */
	public run(call: () => void): void {
		while (true) {
			try {
				call();
			} catch (error) {
				if (!(error instanceof Jump)) throw error;
				const target = this.jumps.get(error.id);
				if (!target) throw error;
				this.resume(target, error.value);
				continue;
			}

			if (this.asyncify.asyncify_get_state() != AsyncifyState.Unwinding) return;
			this.asyncify.asyncify_stop_unwind();

			const stack = { frames: this.read_frames(), globals: this.globals_before };
			this.resume(stack, this.suspension!(stack));
		}
	}

	/** Run a signal handler, which happens in the middle of a syscall */
	public run_handler(call: () => void): void {
		const { jumps } = this;
		this.jumps = new Map();
		this.depth++;

		try {
			this.run(call);
		} finally {
			this.jumps = jumps;
			this.depth--;
		}
	}

	/** Continue from a copy of the state of another process, where `fork` returns 0 */
	public restore({ stack, jumps, buffer }: ProgramState): void {
		this.buffer = buffer;
		this.jumps = jumps;
		this.next_jump = Math.max(0, ...jumps.keys()) + 1;
		this.resume(stack, 0n);
	}

	/** Make a copy of the process @param name which syscall to do that with */
	public fork(name: 'SYS_fork' | 'SYS_vfork' | 'SYS_clone' | 'SYS_clone3', args: readonly unknown[] = []): bigint {
		if (this.is_resuming) return this.resumed() as bigint;

		// The handler was called from outside of the program, which can't be put back on the stack of another process
		if (this.depth) return -BigInt(Errno.ENOSYS);

		return (
			this.suspend(stack => {
				const { jumps, buffer, modules } = this;
				return trap(name, [{ stack, jumps, buffer, modules } satisfies ProgramState, ...args]);
			}) ?? 0n
		);
	}

	public setjmp(pointer: number, save_mask: number = 0): number {
		if (this.is_resuming) return Number(this.resumed());

		const failed = this.suspend(stack => {
			const [stack_pointer] = stack.globals as number[];

			// Functions that were deeper than this one have returned
			for (const [id, jump] of this.jumps) if (jump.pointer < stack_pointer) this.jumps.delete(id);

			// Programs can copy a `jmp_buf`, so it has to say which one it is
			const view = new DataView(this.memory.buffer);
			view.setUint32(pointer, this.next_jump, true);
			this.jumps.set(this.next_jump++, { ...stack, pointer: stack_pointer });

			view.setUint32(pointer + jmp_buf_has_mask, save_mask, true);
			if (save_mask) trap('SYS_rt_sigprocmask', [SignalMaskCommand.Set, 0, pointer + jmp_buf_mask, sigset_size]);
			return 0;
		});
		return Number(failed ?? 0);
	}

	public longjmp(pointer: number, value: number): never {
		const view = new DataView(this.memory.buffer);
		if (view.getUint32(pointer + jmp_buf_has_mask, true))
			trap('SYS_rt_sigprocmask', [SignalMaskCommand.Set, pointer + jmp_buf_mask, 0, sigset_size]);
		throw new Jump(view.getUint32(pointer, true), value || 1);
	}

	/** Whether the program is on its way back to an import that it was suspended in */
	protected get is_resuming(): boolean {
		return this.asyncify.asyncify_get_state() == AsyncifyState.Rewinding;
	}

	protected resumed(): number | bigint {
		this.asyncify.asyncify_stop_rewind();
		return this.result;
	}

	/** Start getting off of the stack. The import has to return right after this. @returns an error if that isn't possible */
	protected suspend(suspension: Suspension): bigint | undefined {
		if (!this.buffer) {
			const mapped = trap('SYS_mmap', [0, buffer_size, 0, MapFlag.Private | MapFlag.Anonymous, -1, 0]);
			if (mapped < 0n) return mapped;
			this.buffer = Number(mapped);
		}

		const start = this.buffer + AsyncifyData.size;
		Object.assign(new AsyncifyData(this.memory.buffer, this.buffer), { current: start, end: this.buffer + buffer_size });

		this.globals_before = this.globals.map(global => global.value);
		this.suspension = suspension;
		this.asyncify.asyncify_start_unwind(this.buffer);
	}

	protected read_frames(): Uint8Array {
		const { current } = new AsyncifyData(this.memory.buffer, this.buffer);
		return new Uint8Array(this.memory.buffer).slice(this.buffer + AsyncifyData.size, current);
	}

	/** Get ready to put the program back on a stack, which happens the next time it is called */
	protected resume({ frames, globals }: SavedStack, result: number | bigint): void {
		const start = this.buffer + AsyncifyData.size;
		new Uint8Array(this.memory.buffer).set(frames, start);
		Object.assign(new AsyncifyData(this.memory.buffer, this.buffer), {
			current: start + frames.byteLength,
			end: this.buffer + buffer_size,
		});

		for (const [i, value] of globals.entries()) this.globals[i].value = value;
		this.result = result;
		this.asyncify.asyncify_start_rewind(this.buffer);
	}
}
