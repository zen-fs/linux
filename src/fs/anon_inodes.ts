// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FSContext } from '@zenfs/core';
import { InMemoryStore, StoreFS } from '@zenfs/core';
import { O_NONBLOCK, O_RDWR } from '@zenfs/core/constants';
import type { Handle } from '@zenfs/core/vfs/file';
import { cacheOf } from '@zenfs/core/vfs/vcache';
import { O_CLOEXEC } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import type { Process } from '../process.js';
import type { FileOperations } from './devtmpfs.js';
import { fd_install } from './fcntl.js';
import { DeviceHandle, OpenDeviceFile } from './file.js';

const path = '/anon_inode';

/** The file system with the one file that everything without a file of its own shares. It is never mounted. */
class AnonInodeFS extends StoreFS<InMemoryStore> {
	public constructor() {
		const store = new InMemoryStore(0x1000000, 'anon_inodefs');
		Object.assign(store, { name: 'anon_inodefs', type: 0x09041934 });
		super(store);
		this.readySync();
		this.commitNewSync(path, { mode: 0o600, uid: 0, gid: 0 }, new Uint8Array());
	}
}

export const anon_inodefs = new AnonInodeFS();

/**
 * Open something that isn't a file, i.e. `anon_inode_getfile`.
 * @param name what it is called in `/proc/<pid>/fd`
 * @param flags `O_NONBLOCK` or 0
 */
export function anon_inode_getfile<T>($: FSContext, name: string, ops: FileOperations<T>, private_data: T, flags: number = 0): DeviceHandle {
	const inode = anon_inodefs.statSync(path);
	const file_flags = O_RDWR | (flags & O_NONBLOCK);

	const file = new OpenDeviceFile(ops, path, inode, { major: 0, minor: 0 }, file_flags);
	file.private_data = private_data;
	void file.open();

	const vnode = cacheOf(anon_inodefs).ref(path, inode);
	return new DeviceHandle($, `anon_inode:${name}`, path, file_flags, vnode, file);
}

/**
 * Give something that isn't a file a descriptor, i.e. `anon_inode_getfd`.
 * @param flags `O_NONBLOCK` and `O_CLOEXEC`
 */
export function anon_inode_getfd<T>(proc: Process, name: string, ops: FileOperations<T>, private_data: T, flags: number): number {
	return fd_install(proc, anon_inode_getfile(proc.context, name, ops, private_data, flags), !!(flags & O_CLOEXEC));
}

/**
 * What a descriptor from {@link anon_inode_getfd} is for.
 * @throws EINVAL when it is for something else
 */
export function anon_inode_data<T>(handle: Handle, ops: FileOperations<T>): T {
	if (!(handle instanceof DeviceHandle) || handle.file.ops !== ops) throw withErrno('EINVAL');
	return handle.file.private_data as T;
}
