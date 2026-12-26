// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Descriptors for things that happen, and what waits for them.
 * @see `<linux>/include/uapi/linux/eventpoll.h`, `<linux>/include/uapi/linux/eventfd.h` and `<linux>/include/uapi/linux/timerfd.h`
 */
import { packed, struct, types as t } from 'memium';

/** What `epoll_ctl` does */
export enum EpollOp {
	Add = 1,
	Delete = 2,
	Modify = 3,
}

/** Flags that can be part of the events given to `epoll_ctl`, as opposed to events */
export enum EpollFlag {
	/** Only wake up one of the instances that wait for the file */
	Exclusive = 0x10000000,
	WakeUp = 0x20000000,
	/** Stop reporting the file once it has been reported */
	OneShot = 0x40000000,
	/** Only report the file when something happens to it, instead of as long as it is ready */
	EdgeTriggered = 0x80000000,
}

export interface EpollEventFields {
	events: number;
	/** Anything the program wants to know the file by */
	data: bigint;
}

/** `struct epoll_event` */
export class EpollEvent extends struct('epoll_event', { events: t.uint32, data: t.uint64 }, packed) {}

export enum EventFdFlag {
	/** Reading takes 1 at a time, instead of everything */
	Semaphore = 1,
	NonBlocking = 0o4000,
	CloseOnExec = 0o2000000,
}

export enum TimerFdFlag {
	NonBlocking = 0o4000,
	CloseOnExec = 0o2000000,
}

/** Flags for setting timers, with or without a descriptor */
export enum TimerFlag {
	/** When the timer goes off is a time instead of how long it takes */
	Absolute = 1,
	/** Setting the clock cancels the timer */
	CancelOnSet = 2,
}
