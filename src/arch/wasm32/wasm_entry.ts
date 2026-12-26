// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What a thread runs when its program is a WebAssembly module.
 * Every import enters the kernel, except for what only needs the memory of the process.
 */
import { Clock, FutexCommand } from '@zenfs/linux/uapi/abi';
import { ready, trap } from '@zenfs/linux/uapi/base';
import { send } from '@zenfs/linux/uapi/port';
import { Errno } from 'kerium';

const { module } = await ready;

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
			return performance.timeOrigin + performance.now();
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
function enter_kernel(name: string): WebAssembly.ImportValue {
	if (name.startsWith('SYS_')) return (...args: unknown[]) => trap(name, args);
	return (...args: unknown[]) => Number(trap(name, args));
}

try {
	const imports: WebAssembly.Imports = {};
	for (const { module: from, name } of WebAssembly.Module.imports(module!)) (imports[from] ??= {})[name] = local[name] ?? enter_kernel(name);

	const { exports } = await WebAssembly.instantiate(module!, imports);
	memory = exports.memory as WebAssembly.Memory;
	send({ $: 'memory', memory });

	(exports._start as () => void)();
	trap('SYS_exit_group', [0]);
} catch (error) {
	send({ $: 'fault', reason: String(error) });
}
