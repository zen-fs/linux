// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/mm/memfd.c` */
import type { FSContext } from '@zenfs/core';
import { InMemoryStore, StoreFS } from '@zenfs/core';
import { O_RDWR, O_WRONLY, S_IFREG } from '@zenfs/core/constants';
import { isFile } from '@zenfs/core/internal/inode';
import { Handle } from '@zenfs/core/vfs/file';
import { cacheOf } from '@zenfs/core/vfs/vcache';
import type { VNode } from '@zenfs/core/vfs/vnode';
import { FileSeal, MemfdFlag } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import { is_writably_mapped } from '../mm/shared.js';
import type { Process } from '../process.js';
import { fd_install } from './fcntl.js';
import { tmpfs_magic } from './tmpfs.js';

/** The longest name in bytes, which is what is left of `NAME_MAX` after the prefix */
const max_name = 249;

const all_seals = FileSeal.Seal | FileSeal.Shrink | FileSeal.Grow | FileSeal.Write | FileSeal.FutureWrite | FileSeal.Exec;

/** The file system that files without a name live on, i.e. `shm_mnt`. It is never mounted. */
class MemFdFS extends StoreFS<InMemoryStore> {
	protected next = 1;

	public constructor() {
		const store = new InMemoryStore(undefined, 'memfd');
		Object.assign(store, { name: 'tmpfs', type: tmpfs_magic });
		super(store);
		this.readySync();
	}

	public create($: FSContext, mode: number): { path: string; vnode: VNode } {
		const path = '/' + this.next++;
		const { euid: uid, egid: gid } = $.credentials;
		const inode = this.commitNewSync(path, { mode: S_IFREG | mode, uid, gid }, new Uint8Array());
		return { path, vnode: cacheOf(this).ref(path, inode) };
	}
}

export const memfd_fs = new MemFdFS();

/** What can't be done to a file anymore, i.e. `shmem_inode_info.seals` */
const seals = new WeakMap<VNode, number>();

/** An open file that only descriptors refer to, which is gone once none do */
export class MemFdHandle extends Handle {
	public get seals(): number {
		return seals.get(this.vnode) ?? FileSeal.Seal;
	}

	/** Open the same file again, which is what `/proc/<pid>/fd` does */
	public reopen($: FSContext, flags: number): MemFdHandle {
		const vnode = cacheOf(memfd_fs).ref(this.internalPath, this.inode);
		return new MemFdHandle($, this.path, this.internalPath, flags, vnode);
	}

	/** @throws EPERM when a seal is in the way of the file having another size */
	protected assert_size(size: number): void {
		if (size < this.inode.size && this.seals & FileSeal.Shrink) throw withErrno('EPERM');
		if (size > this.inode.size && this.seals & FileSeal.Grow) throw withErrno('EPERM');
	}

	protected assert_write(length: number, position?: number | null): void {
		if (this.seals & (FileSeal.Write | FileSeal.FutureWrite)) throw withErrno('EPERM');
		this.assert_size(Math.max(this.inode.size, (position ?? this.position) + length));
	}

	public override truncateSync(length: number): void {
		this.assert_size(length);
		super.truncateSync(length);
	}

	public override async truncate(length: number): Promise<void> {
		this.assert_size(length);
		await super.truncate(length);
	}

	public override writeSync(buffer: Uint8Array, offset: number = 0, length: number = buffer.byteLength - offset, position?: number | null): number {
		this.assert_write(length, position);
		return super.writeSync(buffer, offset, length, position);
	}

	public override async write(
		buffer: Uint8Array,
		offset: number = 0,
		length: number = buffer.byteLength - offset,
		position?: number | null
	): Promise<number> {
		this.assert_write(length, position);
		return await super.write(buffer, offset, length, position);
	}

	public override chmodSync(mode: number): void {
		if (this.seals & FileSeal.Exec && (mode ^ this.inode.mode) & 0o111) throw withErrno('EPERM');
		super.chmodSync(mode);
	}

	protected override disposeSync(force?: boolean): void {
		super.disposeSync(force);
		this.forget();
	}

	protected override dispose(force?: boolean): void {
		super.dispose(force);
		this.forget();
	}

	protected forget(): void {
		if (!this.vnode.refs) memfd_fs.unlinkSync(this.internalPath);
	}
}

export function memfd_create(proc: Process, name: string, flags: number): number {
	if (flags & ~(MemfdFlag.CloseOnExec | MemfdFlag.AllowSealing | MemfdFlag.NoExecSeal | MemfdFlag.Exec)) throw withErrno('EINVAL');
	if (flags & MemfdFlag.Exec && flags & MemfdFlag.NoExecSeal) throw withErrno('EINVAL');
	if (encodeUTF8(name).byteLength > max_name) throw withErrno('EINVAL');

	const no_exec = !!(flags & MemfdFlag.NoExecSeal);
	const { path, vnode } = memfd_fs.create(proc.context, no_exec ? 0o666 : 0o777);
	seals.set(vnode, no_exec ? FileSeal.Exec : flags & MemfdFlag.AllowSealing ? 0 : FileSeal.Seal);
	return fd_install(proc, new MemFdHandle(proc.context, `/memfd:${name} (deleted)`, path, O_RDWR, vnode), !!(flags & MemfdFlag.CloseOnExec));
}

/** Make a file for memory that is shared without one, i.e. `shmem_zero_setup` */
export function shmem_file_setup($: FSContext, size: number): MemFdHandle {
	const { path, vnode } = memfd_fs.create($, 0o777);
	const handle = new MemFdHandle($, '/dev/zero (deleted)', path, O_RDWR, vnode);
	handle.truncateSync(size);
	seals.set(vnode, FileSeal.Seal);
	return handle;
}

/** Keep things from being done to a file */
export function memfd_add_seals(handle: Handle, added: number): void {
	if (!(handle.flag & (O_WRONLY | O_RDWR))) throw withErrno('EPERM');
	if (added & ~all_seals) throw withErrno('EINVAL');
	const existing = memfd_get_seals(handle);
	if (existing & FileSeal.Seal) throw withErrno('EPERM');

	// Something that is sealed to be a program can't change either
	if (added & FileSeal.Exec && handle.inode.mode & 0o111) added |= FileSeal.Shrink | FileSeal.Grow | FileSeal.Write | FileSeal.FutureWrite;
	if (added & FileSeal.Write && is_writably_mapped(handle.vnode)) throw withErrno('EBUSY');
	seals.set(handle.vnode, existing | added);
}

export function memfd_get_seals(handle: Handle): number {
	if (handle instanceof MemFdHandle) return handle.seals;
	// Files that do have a name can't get any
	if (handle.fs.type == tmpfs_magic && isFile(handle.inode)) return FileSeal.Seal;
	throw withErrno('EINVAL');
}
