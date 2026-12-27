// SPDX-License-Identifier: LGPL-3.0-or-later
/** Naming files without their path. @see `<linux>/fs/fhandle.c` */
import type { FileSystem, FSContext, InodeLike, Mount as CoreMount } from '@zenfs/core';
import { StoreFS } from '@zenfs/core';
import { O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import { isDirectory } from '@zenfs/core/internal/inode';
import * as vfs from '@zenfs/core/vfs/sync';
import { AT_FDCWD, FD_PIDFS_ROOT, HandleFlag, O_CLOEXEC } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import { Cap, require_capable } from '../capability.js';
import { CgroupFS } from '../cgroup/cgroup.js';
import type { Process } from '../process.js';
import { fget_raw } from './file.js';
import type { Mount } from './namespace.js';
import { mount_namespace_of, mount_of_handle, mount_shown_as } from './namespace.js';
import { linked_handle } from './open.js';
import { pidfd_create, pidfs } from './pidfs.js';

/** What the bytes of a handle are, i.e. `enum fid_type` */
enum HandleType {
	/** The generation and number of an inode */
	Inode = 1,
	/** The number and generation of an inode, for a file system that can't find it again */
	Identifier = 0x81,
	Kernel = 0xfe,
	Invalid = 0xff,
}

/** Flags in the type of a handle that the file system has nothing to do with, i.e. `FILEID_USER_FLAGS` */
enum TypeFlag {
	Connectable = 0x10000,
	Directory = 0x20000,
}

export interface EncodedHandle {
	type: number;
	bytes: Uint8Array;
}

/** How a file system names its files, i.e. `struct export_operations` */
interface ExportOperations {
	encode(inode: InodeLike): EncodedHandle;
	/** Find the path of a file, if the file is still there */
	decode(handle: EncodedHandle): string | undefined;
	/** Whether the parent of a file can be found too, i.e. `fh_to_parent` */
	connectable?: boolean;
}

/** Inode numbers can be used again once the store is loaded another time, unlike the time a file was made at */
const generation_of = ({ birthtimeMs }: InodeLike): number => Math.floor(birthtimeMs) >>> 0;

const store_operations = (fs: StoreFS): ExportOperations => ({
	encode(inode) {
		const view = new DataView(new ArrayBuffer(12));
		view.setUint32(0, generation_of(inode), true);
		view.setBigUint64(4, inode.ino, true);
		return { type: HandleType.Inode, bytes: new Uint8Array(view.buffer) };
	},
	decode({ type, bytes }) {
		if (type != (HandleType.Inode as number) || bytes.byteLength < 12) return;
		const view = new DataView(bytes.buffer, bytes.byteOffset);
		const path = fs._path(view.getBigUint64(4, true));
		return path && generation_of(fs.statSync(path)) == view.getUint32(0, true) ? path : undefined;
	},
});

const encode_number = ({ ino }: InodeLike): EncodedHandle => ({
	type: HandleType.Kernel,
	bytes: new Uint8Array(new BigUint64Array([ino]).buffer),
});

function decode_number({ type, bytes }: EncodedHandle): bigint | undefined {
	if (type == (HandleType.Kernel as number) && bytes.byteLength >= 8) return new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(0, true);
}

function operations_of(fs: FileSystem): ExportOperations | undefined {
	if (fs === pidfs) return { encode: encode_number, decode: () => undefined };
	if (fs instanceof StoreFS) return store_operations(fs);
	if (!(fs instanceof CgroupFS)) return;
	return {
		encode: encode_number,
		decode(handle) {
			const ino = decode_number(handle);
			return ino === undefined ? undefined : fs.path_of(ino);
		},
		connectable: true,
	};
}

/** A file to make a handle for */
export interface HandleTarget {
	readonly fs: FileSystem;
	readonly inode: InodeLike;
	/** Where it is on the file system */
	readonly internalPath: string;
	readonly mount?: CoreMount;
}

/** Find what a handle is wanted for by its path, i.e. `filename_lookup` */
export function handle_target($: FSContext, path: string, follow: boolean): HandleTarget {
	const linked = follow || path.endsWith('/') ? linked_handle($, path) : undefined;
	if (linked) return linked;
	const { fs, stats, path: internalPath, mount } = vfs.resolve($, path, !follow && !path.endsWith('/'));
	if (!stats) throw withErrno('ENOENT');
	return { fs, inode: stats, internalPath, mount };
}

/**
 * Make a handle for a file, i.e. `do_sys_name_to_handle`.
 * @param size how many bytes there are for the handle
 * @returns the handle, which has no bytes when it needs more of them than there are, and the mount
 * @throws ENOTSUP when the file system couldn't find the file again
 */
export function name_to_handle(
	$: FSContext,
	{ fs, inode, mount }: HandleTarget,
	size: number,
	flags: number
): EncodedHandle & { size: number; mount?: Mount } {
	// Pipes and everything else that is never mounted can't be found again, other than processes
	const operations = mount || fs === pidfs ? operations_of(mount?.fs ?? fs) : undefined;
	const identifier = !!(flags & HandleFlag.Identifier);
	const connectable = !!(flags & HandleFlag.Connectable);
	if ((!operations && !identifier) || (connectable && !operations?.connectable)) throw withErrno('ENOTSUP');

	let { type, bytes } = (operations ?? { encode: encode_identifier }).encode(inode);
	if (connectable) type |= TypeFlag.Connectable | (isDirectory(inode) ? TypeFlag.Directory : 0);

	const { byteLength } = bytes;
	if (byteLength > size) [type, bytes] = [HandleType.Invalid, new Uint8Array()];
	return { type, bytes, size: byteLength, mount: mount_of_handle({ mount }) };
}

function encode_identifier(inode: InodeLike): EncodedHandle {
	const view = new DataView(new ArrayBuffer(12));
	view.setBigUint64(0, inode.ino, true);
	view.setUint32(8, generation_of(inode), true);
	return { type: HandleType.Identifier, bytes: new Uint8Array(view.buffer) };
}

/** i.e. `VALID_FILE_HANDLE_OPEN_FLAGS` */
const pidfd_flags = O_WRONLY | O_RDWR | O_NONBLOCK | O_CLOEXEC | O_EXCL;

function open_pidfd(proc: Process, handle: EncodedHandle, flags: number): number {
	if (flags & ~pidfd_flags) throw withErrno('EINVAL');
	const ino = decode_number(handle);
	const target = ino === undefined ? undefined : pidfs.process_at(ino);
	if (!target) throw withErrno('ESTALE');
	return pidfd_create(proc, target, flags & (O_NONBLOCK | O_EXCL));
}

/**
 * Open the file that a handle is for, i.e. `do_handle_open`.
 * @param mount_fd anything on the mount to find the file on, or `AT_FDCWD`
 * @param open how to open a path
 * @throws ESTALE when the file is gone, or can't be reached by a path
 */
export function open_by_handle<T>(
	proc: Process,
	mount_fd: number,
	{ type, bytes }: EncodedHandle,
	flags: number,
	open: (path: string, flags: number) => T
): T | number {
	const { context } = proc;
	const { Connectable, Directory } = TypeFlag;
	const type_flags = type & 0xffff0000;
	if (!bytes.byteLength || type < 0 || type_flags & ~(Connectable | Directory)) throw withErrno('EINVAL');
	const handle = { type: type & 0xffff, bytes };

	if (mount_fd == FD_PIDFS_ROOT) return open_pidfd(proc, handle, flags);
	const anchor = mount_fd == AT_FDCWD ? handle_target(context, '.', true) : fget_raw(context, mount_fd);
	if (anchor.fs === pidfs) return open_pidfd(proc, handle, flags);
	require_capable(proc, Cap.DAC_READ_SEARCH);

	const mount = anchor.mount && mount_shown_as(context, anchor.mount);
	const internal = mount && operations_of(mount.fs)?.decode(handle);
	if (!mount || !internal) throw withErrno('ESTALE');

	// Part of the file system can be mounted there, while the file is somewhere else on it
	const others = type_flags & Connectable ? [] : mount_namespace_of(context).mounts.filter(({ fs }) => fs === mount.fs);
	for (const candidate of [mount, ...others]) {
		const path = candidate.path_of(internal);
		if (!path) continue;
		const visible = context.root == '/' ? path : path.startsWith(context.root + '/') ? path.slice(context.root.length) : undefined;
		if (!visible) continue;
		const found = vfs.resolve(context, visible, true);
		if (found.mount.fs !== mount.fs || found.path != internal) continue;
		if (type_flags & Directory && !(found.stats && isDirectory(found.stats))) break;
		return open(visible, flags | O_NOFOLLOW);
	}
	throw withErrno('ESTALE');
}
