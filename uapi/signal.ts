// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/include/uapi/asm-generic/siginfo.h` and `<linux>/include/uapi/linux/signalfd.h` */
import { struct, types as t } from 'memium';

/** Why a signal was sent, i.e. `SI_*` */
export enum SignalCode {
	User = 0,
	Kernel = 0x80,
	Queue = -1,
	Timer = -2,
	ThreadKill = -6,
}

/** Why `SIGCHLD` was sent, i.e. `CLD_*` */
export enum ChildCode {
	Exited = 1,
	Killed = 2,
	Dumped = 3,
	Trapped = 4,
	Stopped = 5,
	Continued = 6,
}

export enum SignalFdFlag {
	NonBlocking = 0o4000,
	CloseOnExec = 0o2000000,
}

/** `struct signalfd_siginfo` */
export class SignalFdInfo extends struct('signalfd_siginfo', {
	signo: t.uint32,
	errno: t.int32,
	code: t.int32,
	pid: t.uint32,
	uid: t.uint32,
	fd: t.int32,
	tid: t.uint32,
	band: t.uint32,
	overrun: t.uint32,
	trapno: t.uint32,
	status: t.int32,
	int: t.int32,
	ptr: t.uint64,
	utime: t.uint64,
	stime: t.uint64,
	addr: t.uint64,
	addr_lsb: t.uint16,
	__pad2: t.uint16,
	syscall: t.int32,
	call_addr: t.uint64,
	arch: t.uint32,
	__pad: t.uint8(28),
}) {}
