// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/include/uapi/linux/mount.h` */
import { struct, types as t } from 'memium';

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

/** Flags of `open_tree`, which also takes some of `AtFlag` and `O_CLOEXEC` */
export enum OpenTreeFlag {
	/** Copy the mount instead of only opening it */
	Clone = 1,
}

/** Flags of `move_mount` */
export enum MoveMountFlag {
	FromSymbolicLinks = 1,
	FromAutomounts = 2,
	FromEmptyPath = 4,
	ToSymbolicLinks = 0x10,
	ToAutomounts = 0x20,
	ToEmptyPath = 0x40,
	/** Join the peer group of a mount instead of moving it */
	SetGroup = 0x100,
	/** Put the mount below what is mounted there */
	Beneath = 0x200,
}

/** Flags of `fsopen` */
export enum OpenFlag {
	CloseOnExec = 1,
}

/** Flags of `fspick` */
export enum PickFlag {
	CloseOnExec = 1,
	NoFollow = 2,
	NoAutomount = 4,
	EmptyPath = 8,
}

/** Flags of `fsmount` */
export enum CreateFlag {
	CloseOnExec = 1,
}

/** What `fsconfig` does, i.e. `enum fsconfig_command` */
export enum ConfigCommand {
	SetFlag = 0,
	SetString = 1,
	SetBinary = 2,
	SetPath = 3,
	SetPathEmpty = 4,
	SetDescriptor = 5,
	/** Make the file system, or use one that there is already */
	Create = 6,
	Reconfigure = 7,
	/** Make the file system, and fail if there is one already */
	CreateExclusive = 8,
}

/** What `fsmount` and `mount_setattr` can change about a mount, i.e. `MOUNT_ATTR_*` */
export enum Attribute {
	ReadOnly = 1,
	NoSetuid = 2,
	NoDevices = 4,
	NoExec = 8,
	RelativeAccessTime = 0,
	NoAccessTime = 0x10,
	StrictAccessTime = 0x20,
	/** Every bit that says when access times change */
	AccessTime = 0x70,
	NoDirectoryAccessTime = 0x80,
	/** Show other owners for files */
	MapOwners = 0x100000,
	NoSymlinkFollow = 0x200000,
}

/** What `mount_setattr` takes, i.e. `struct mount_attr` */
export class MountAttributes extends struct('mount_attr', {
	attr_set: t.uint64,
	attr_clr: t.uint64,
	/** One of the propagation flags of `Flag`, or 0 */
	propagation: t.uint64,
	userns_fd: t.uint64,
}) {}
