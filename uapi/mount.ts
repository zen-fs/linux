// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/include/uapi/linux/mount.h` */
import { struct, types as t } from 'memium';
import type { StructValue } from './ioctl.js';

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

/** What `statmount` tells about a mount, i.e. `STATMOUNT_*` */
export enum StatusField {
	FileSystem = 1,
	Mount = 2,
	PropagateFrom = 4,
	Root = 8,
	Path = 0x10,
	Type = 0x20,
	Namespace = 0x40,
	Options = 0x80,
	Subtype = 0x100,
	Source = 0x200,
	OptionList = 0x400,
	SecurityOptionList = 0x800,
	Supported = 0x1000,
	/** How the owners of files are changed */
	UserMap = 0x2000,
	GroupMap = 0x4000,
}

/** Flags of `statmount` */
export enum StatusFlag {
	/** Use the mount of an open file */
	ByDescriptor = 1,
}

/** Flags of `listmount` */
export enum ListFlag {
	Reverse = 1,
}

/** What `listmount` takes in place of an id for the root of the process, i.e. `LSMT_ROOT` */
export const list_root = 0xffffffffffffffffn;

/** What comes before the first id that is never used again, i.e. `MNT_UNIQUE_ID_OFFSET` */
export const unique_id_offset = 1n << 31n;

/** What `statmount` and `listmount` take, i.e. `struct mnt_id_req` */
export class RequestArgs extends struct('mnt_id_req', {
	size: t.uint32,
	/** A mount namespace, or an open file with `StatusFlag.ByDescriptor` */
	fd: t.uint32,
	mnt_id: t.uint64,
	param: t.uint64,
	mnt_ns_id: t.uint64,
}) {}

/** How big the first version of `struct mnt_id_req` was, in bytes */
export const first_request_size = 24;

/** `struct statmount`. The text comes after it, and the fields for that say where in there it starts. */
export class Status extends struct('statmount', {
	/** In bytes, along with the text */
	size: t.uint32,
	mnt_opts: t.uint32,
	/** Which `StatusField`s there are */
	mask: t.uint64,
	sb_dev_major: t.uint32,
	sb_dev_minor: t.uint32,
	sb_magic: t.uint64,
	/** Some of `Flag` */
	sb_flags: t.uint32,
	fs_type: t.uint32,
	mnt_id: t.uint64,
	/** The same as `mnt_id` for the root */
	mnt_parent_id: t.uint64,
	/** What `/proc/<pid>/mountinfo` has */
	mnt_id_old: t.uint32,
	mnt_parent_id_old: t.uint32,
	/** Some of `Attribute` */
	mnt_attr: t.uint64,
	/** The propagation flags of `Flag` */
	mnt_propagation: t.uint64,
	mnt_peer_group: t.uint64,
	mnt_master: t.uint64,
	/** The closest group that a slave hears from and the process can see */
	propagate_from: t.uint64,
	mnt_root: t.uint32,
	mnt_point: t.uint32,
	mnt_ns_id: t.uint64,
	fs_subtype: t.uint32,
	sb_source: t.uint32,
	opt_num: t.uint32,
	opt_array: t.uint32,
	opt_sec_num: t.uint32,
	opt_sec_array: t.uint32,
	supported_mask: t.uint64,
	mnt_uidmap_num: t.uint32,
	mnt_uidmap: t.uint32,
	mnt_gidmap_num: t.uint32,
	mnt_gidmap: t.uint32,
	__spare2: t.uint64(43),
}) {}

export type StatusFields = StructValue<Status>;
