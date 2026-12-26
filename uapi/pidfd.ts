// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Descriptors that stand for processes.
 * @see `<linux>/include/uapi/linux/pidfd.h`
 */
import { struct, types as t } from 'memium';
import type { StructValue } from './ioctl.js';
import { _IOWR, define_ioctl, struct_layout } from './ioctl.js';

/** Flags of `pidfd_open` */
export enum OpenFlag {
	/** The descriptor is for a thread instead of a process, which is the same here */
	Thread = 0o200,
	NonBlocking = 0o4000,
}

/** What `pidfd_send_signal` signals. Without any this depends on the descriptor. */
export enum SignalFlag {
	Thread = 1,
	ThreadGroup = 2,
	ProcessGroup = 4,
}

export enum GetFdFlag {
	/** Fail if both processes have the same descriptors */
	NoSharedFiles = 1,
}

/** Descriptors that `pidfd_send_signal` takes for the caller */
export enum Self {
	Thread = -10000,
	ThreadGroup = -10001,
}

/** What there is in an {@link Info} */
export enum InfoFlag {
	Pid = 1,
	Credentials = 2,
	ControlGroup = 4,
	/** How the process exited, once it has been waited for */
	Exit = 8,
	CoreDump = 0x10,
	SupportedMask = 0x20,
	CoreDumpSignal = 0x40,
	CoreDumpCode = 0x80,
}

/** What happens when a process dumps core */
export enum CoreDumpFlag {
	Dumped = 1,
	Skipped = 2,
	User = 4,
	Root = 8,
}

/** `struct pidfd_info` */
export class Info extends struct('pidfd_info', {
	/** Which `InfoFlag`s to get, and then which there are */
	mask: t.uint64,
	cgroupid: t.uint64,
	pid: t.uint32,
	tgid: t.uint32,
	ppid: t.uint32,
	ruid: t.uint32,
	rgid: t.uint32,
	euid: t.uint32,
	egid: t.uint32,
	suid: t.uint32,
	sgid: t.uint32,
	fsuid: t.uint32,
	fsgid: t.uint32,
	/** A wait status */
	exit_code: t.int32,
	coredump_mask: t.uint32,
	coredump_signal: t.uint32,
	coredump_code: t.uint32,
	coredump_pad: t.uint32,
	supported_mask: t.uint64,
}) {}

export type InfoFields = StructValue<Info>;

/** The sizes that `struct pidfd_info` had, in bytes */
export const info_sizes = [64, 72, 80, 88] as const;

export enum Ioctl {
	/** This has every size of the structure */
	GetInfo = _IOWR(0xff, 11, 0),
}

define_ioctl(Ioctl.GetInfo, struct_layout(Info));
