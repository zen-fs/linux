// SPDX-License-Identifier: LGPL-3.0-or-later
import { SignalFdFlag, SignalFdInfo } from '@zenfs/linux/uapi/signal';
import { withErrno } from 'kerium';
import type { Process } from '../process.js';
import type { SignalSet } from '../signal.js';
import { Signal, sigset_of } from '../signal.js';
import { anon_inode_data, anon_inode_getfd } from './anon_inodes.js';
import type { FileOperations } from './devtmpfs.js';
import { EPOLLIN } from './devtmpfs.js';
import { fget } from './file.js';

/** `struct signalfd_ctx` */
interface SignalFd {
	mask: SignalSet;
}

const signalfd_ops: FileOperations<SignalFd> = {
	stream: true,
	read({ private_data: { mask } }, buffer, start, end, nowait, proc) {
		if (!proc || buffer.byteLength < SignalFdInfo.size) throw withErrno('EINVAL');

		let length = 0;
		while (length + SignalFdInfo.size <= buffer.byteLength) {
			const taken = proc.dequeue_signal(mask);
			if (!taken) break;

			const { signal: signo, code, pid = 0, uid = 0, status = 0, value = 0 } = taken;
			const info = new SignalFdInfo(new ArrayBuffer(SignalFdInfo.size));
			Object.assign(info, { signo, code, pid, uid, status, int: value, ptr: BigInt(value >>> 0) });
			buffer.set(new Uint8Array(info.buffer), length);
			length += SignalFdInfo.size;
		}

		if (!length) throw withErrno('EAGAIN');
		return length;
	},
	read_ready: ({ private_data: { mask } }, length, proc) => length < SignalFdInfo.size || !!((proc?.held ?? 0n) & mask),
	poll: ({ private_data: { mask } }, events, proc) => ((proc?.held ?? 0n) & mask ? EPOLLIN : 0),
	poll_wait: (file, proc) => proc?.held_wait,
};

/**
 * Make a descriptor that blocked signals can be read from, i.e. `do_signalfd4`.
 * @param fd one to change the signals of, or -1 for a new one
 */
export function signalfd(proc: Process, fd: number, mask: SignalSet, flags: number): number {
	if (flags & ~(SignalFdFlag.NonBlocking | SignalFdFlag.CloseOnExec)) throw withErrno('EINVAL');
	mask &= ~sigset_of(Signal.KILL, Signal.STOP);
	if (fd == -1) return anon_inode_getfd(proc, '[signalfd]', signalfd_ops, { mask }, flags);

	anon_inode_data(fget(proc.context, fd), signalfd_ops).mask = mask;
	proc.held_wait.wake_up();
	return fd;
}
