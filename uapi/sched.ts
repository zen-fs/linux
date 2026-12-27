// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/include/uapi/linux/sched.h` and `nsfs.h` */
import { _IO } from './ioctl.js';

/** What a new process shares with its parent, or gets anew, i.e. `CLONE_*` */
export enum CloneFlag {
	NewTime = 0x80,
	SharedMemory = 0x100,
	SharedDirectories = 0x200,
	SharedFiles = 0x400,
	SharedSignalHandlers = 0x800,
	Thread = 0x10000,
	NewMounts = 0x20000,
	SharedSemaphoreUndo = 0x40000,
	NewCgroup = 0x2000000,
	NewHostname = 0x4000000,
	NewMessageQueues = 0x8000000,
	NewUsers = 0x10000000,
	NewProcesses = 0x20000000,
	NewNetwork = 0x40000000,
}

export enum NamespaceIoctl {
	/** Which `CloneFlag` makes a namespace of the same kind */
	GetType = _IO(0xb7, 3),
}
