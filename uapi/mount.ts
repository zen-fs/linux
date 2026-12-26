// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/include/uapi/linux/mount.h` */

/** Flags of `mount`, i.e. `MS_*` */
export enum Flag {
	ReadOnly = 1,
	/** Programs don't get capabilities from their files */
	NoSetuid = 2,
	NoDevices = 4,
	NoExec = 8,
	Synchronous = 0x10,
	/** Change the flags of a mount */
	Remount = 0x20,
	NoSymlinkFollow = 0x100,
	NoAccessTime = 0x400,
	NoDirectoryAccessTime = 0x800,
	/** Have a mount somewhere else too */
	Bind = 0x1000,
	Move = 0x2000,
	/** Along with the mounts inside of it */
	Recursive = 0x4000,
	Silent = 0x8000,
	Unbindable = 0x20000,
	Private = 0x40000,
	Slave = 0x80000,
	Shared = 0x100000,
	RelativeAccessTime = 0x200000,
	StrictAccessTime = 0x1000000,
	LazyTime = 0x2000000,
	NoUser = 0x80000000,
}

/** Flags of `umount2` */
export enum UnmountFlag {
	Force = 1,
	/** Make the mount unreachable now, even if something still uses it */
	Detach = 2,
	/** Only unmount what hasn't been used since the last time this was tried */
	Expire = 4,
	NoFollow = 8,
}
