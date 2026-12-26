// SPDX-License-Identifier: LGPL-3.0-or-later
import { Clock } from '@zenfs/linux/uapi/abi';
import { TimerFdFlag, TimerFlag } from '@zenfs/linux/uapi/event';
import { withErrno } from 'kerium';
import { Cap, require_capable } from '../capability.js';
import type { Process } from '../process.js';
import type { TimerSetting } from '../timer.js';
import { ClockTimer } from '../timer.js';
import { WaitQueue } from '../wait.js';
import { anon_inode_data, anon_inode_getfd } from './anon_inodes.js';
import type { FileOperations } from './devtmpfs.js';
import { EPOLLIN } from './devtmpfs.js';
import { fget } from './file.js';

const alarm_clocks = [Clock.RealtimeAlarm, Clock.BoottimeAlarm];
const clocks = [Clock.Monotonic, Clock.Realtime, Clock.Boottime, Clock.Tai, ...alarm_clocks];

/** The size of what is read, in bytes */
const ticks_size = 8;

/** `struct timerfd_ctx` */
class TimerFd {
	/** How many times the timer went off since that was last read */
	public ticks: number = 0;

	public readonly wait = new WaitQueue();

	public readonly timer: ClockTimer;

	public constructor(clock: Clock) {
		this.timer = new ClockTimer(count => {
			this.ticks += count;
			this.wait.wake_up();
		}, clock);
	}
}

const timerfd_ops: FileOperations<TimerFd> = {
	stream: true,
	release: ({ private_data: { timer } }) => timer.cancel(),
	read({ private_data: timer }, buffer) {
		if (buffer.byteLength < ticks_size) throw withErrno('EINVAL');
		if (!timer.ticks) throw withErrno('EAGAIN');
		new DataView(buffer.buffer, buffer.byteOffset).setBigUint64(0, BigInt(timer.ticks), true);
		timer.ticks = 0;
		return ticks_size;
	},
	read_ready: ({ private_data: { ticks } }, length) => length < ticks_size || !!ticks,
	poll: ({ private_data: { ticks } }) => (ticks ? EPOLLIN : 0),
	poll_wait: ({ private_data }) => private_data.wait,
};

export function timerfd_create(proc: Process, clock: Clock, flags: number): number {
	if (flags & ~(TimerFdFlag.NonBlocking | TimerFdFlag.CloseOnExec) || !clocks.includes(clock)) throw withErrno('EINVAL');
	if (alarm_clocks.includes(clock)) require_capable(proc, Cap.WAKE_ALARM);
	return anon_inode_getfd(proc, '[timerfd]', timerfd_ops, new TimerFd(clock), flags);
}

/** @returns what the timer was set to */
export function timerfd_settime(proc: Process, fd: number, flags: number, setting: TimerSetting): TimerSetting {
	if (flags & ~(TimerFlag.Absolute | TimerFlag.CancelOnSet)) throw withErrno('EINVAL');
	const timer = anon_inode_data(fget(proc.context, fd), timerfd_ops);
	const previous = timer.timer.set(flags, setting);
	timer.ticks = 0;
	return previous;
}

export function timerfd_gettime(proc: Process, fd: number): TimerSetting {
	return anon_inode_data(fget(proc.context, fd), timerfd_ops).timer.setting;
}
