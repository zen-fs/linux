// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/include/uapi/linux/sched.h` and `nsfs.h` */
import { struct, types as t } from 'memium';
import { _IO } from './ioctl.js';

/** What a new process shares with its parent, or gets anew, i.e. `CLONE_*` */
export enum CloneFlag {
	NewTime = 0x80,
	SharedMemory = 0x100,
	SharedDirectories = 0x200,
	SharedFiles = 0x400,
	SharedSignalHandlers = 0x800,
	/** Give the parent a descriptor for the process */
	ProcessDescriptor = 0x1000,
	Traced = 0x2000,
	/** Have the parent wait until the process exits or runs another program */
	Wait = 0x4000,
	/** Make a sibling instead of a child */
	SameParent = 0x8000,
	Thread = 0x10000,
	NewMounts = 0x20000,
	SharedSemaphoreUndo = 0x40000,
	SetThreadStorage = 0x80000,
	/** Put the id where the parent finds it */
	SetParentId = 0x100000,
	/** Clear the id when the process is done with memory it shares */
	ClearChildId = 0x200000,
	Detached = 0x400000,
	Untraced = 0x800000,
	/** Put the id where the process finds it */
	SetChildId = 0x1000000,
	NewCgroup = 0x2000000,
	NewHostname = 0x4000000,
	NewMessageQueues = 0x8000000,
	NewUsers = 0x10000000,
	NewProcesses = 0x20000000,
	NewNetwork = 0x40000000,
	SharedIoContext = 0x80000000,
}

/** The flags that only `clone3` has, which start at bit 32 */
export enum ExtendedCloneFlag {
	/** Go back to the default for every signal that isn't ignored */
	ClearSignalHandlers = 1,
	/** Start in the cgroup of a descriptor */
	IntoCgroup = 2,
	/** Don't leave anything to wait for */
	AutoReap = 4,
	NoNewPrivileges = 8,
	KillWithDescriptor = 16,
	EmptyMounts = 32,
}

/** The bits of `clone`'s flags that have the signal for when the process exits, i.e. `CSIGNAL` */
export const exit_signal_mask = 0xff;

/** `struct clone_args` */
export class CloneArgs extends struct('clone_args', {
	flags: t.uint64,
	pidfd: t.uint64,
	child_tid: t.uint64,
	parent_tid: t.uint64,
	exit_signal: t.uint64,
	stack: t.uint64,
	stack_size: t.uint64,
	tls: t.uint64,
	set_tid: t.uint64,
	set_tid_size: t.uint64,
	cgroup: t.uint64,
}) {}

/** How big `struct clone_args` was in each version, in bytes */
export const clone_args_sizes = [64, 80, 88] as const;

export enum NamespaceIoctl {
	/** Which `CloneFlag` makes a namespace of the same kind */
	GetType = _IO(0xb7, 3),
}
