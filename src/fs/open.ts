// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FSContext } from '@zenfs/core';
import { fs } from '@zenfs/core';
import { O_DIRECTORY, O_NOFOLLOW, O_RDONLY, O_TRUNC } from '@zenfs/core/constants';
import { hasAccess, isDirectory, isFIFO, isSocket, isSymbolicLink } from '@zenfs/core/internal/inode';
import { dirname, resolve } from '@zenfs/core/path';
import { Handle } from '@zenfs/core/vfs/file';
import { parse, toMode } from '@zenfs/core/vfs/flags';
import * as vfs from '@zenfs/core/vfs/sync';
import { cacheOf } from '@zenfs/core/vfs/vcache';
import { checkAccess } from '@zenfs/core/vfs/config';
import type { VNode } from '@zenfs/core/vfs/vnode';
import { O_CLOEXEC, O_PATH } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import { DevTmpFS } from './devtmpfs.js';
import { DeviceHandle, fget_raw } from './file.js';
import { KernelFS } from './kernfs.js';
import { finish_close } from './file_table.js';
import { remove_locks } from './locks.js';
import { MemFdHandle } from './memfd.js';
import { max_links } from './namei.js';
import { open_fifo, reopen_pipe } from './pipe.js';

export interface OpenedFile {
	handle: Handle;
	/** Set when a driver is still opening the file. The handle has to be closed if that fails. */
	opening?: Promise<void>;
}

/** The open file that a path ends up at by going through something like `/proc/<pid>/fd`, i.e. what `nd_jump_link` finds */
export function linked_handle($: FSContext, path: string): Handle | undefined {
	for (let links = 0; links < max_links; links++) {
		let found: ReturnType<typeof vfs.resolve>;
		try {
			found = vfs.resolve($, path, true);
		} catch {
			return;
		}

		const { fs, fullPath, stats } = found;
		if (!stats || !isSymbolicLink(stats)) return;

		const handle = fs instanceof KernelFS ? fs.linked_handle(found.path) : undefined;
		if (handle) return handle;
		path = resolve.call($, dirname(fullPath), vfs.readlink.call($, fullPath));
	}
}

/** Open the file of a descriptor from `memfd_create` again */
function reopen_memfd($: FSContext, linked: MemFdHandle, flags: number): Handle {
	if (checkAccess && !hasAccess($, linked.inode, toMode(flags))) throw withErrno('EACCES');
	const handle = linked.reopen($, flags);
	if (flags & O_TRUNC) handle.truncateSync(0);
	return handle;
}

/** The flags that mean something along with `O_PATH`, i.e. `O_PATH_FLAGS` */
export const path_flags = O_DIRECTORY | O_NOFOLLOW | O_PATH | O_CLOEXEC;

/** Open only the path of a file, which needs no permission for the file and does nothing to it */
export function open_path($: FSContext, path: string, flags: number): Handle {
	const follow = !(flags & O_NOFOLLOW) || path.endsWith('/');
	const linked = follow ? linked_handle($, path) : undefined;
	const {
		fs,
		stats,
		fullPath,
		path: internal,
	} = linked ? { fs: linked.fs, stats: linked.inode, fullPath: linked.path, path: linked.internalPath } : vfs.resolve($, path, !follow);

	if (!stats) throw withErrno('ENOENT');
	if ((flags & O_DIRECTORY || path.endsWith('/')) && !isDirectory(stats)) throw withErrno('ENOTDIR');
	return new Handle($, fullPath, internal, flags & path_flags & ~O_CLOEXEC, cacheOf(fs).ref(internal, stats));
}

/**
 * Open a file, giving a device an open file of its own, i.e. `do_filp_open`.
 * The handle still needs a descriptor.
 */
export function open_file($: FSContext, path: string, options: Parameters<typeof vfs.open>[2]): OpenedFile {
	const linked = linked_handle($, path);
	if (linked) {
		if (isFIFO(linked.inode)) return { handle: reopen_pipe($, linked, parse(options.flag ?? O_RDONLY)) };
		if (isSocket(linked.inode)) throw withErrno('ENXIO');
		if (isSymbolicLink(linked.inode)) throw withErrno('ELOOP');
		if (linked instanceof MemFdHandle) return { handle: reopen_memfd($, linked, parse(options.flag ?? O_RDONLY)) };
		path = linked.path;
	}

	const opened = vfs.open($, path, options);

	try {
		if (isFIFO(opened.inode)) return open_fifo($, opened);
		if (isSocket(opened.inode)) throw withErrno('ENXIO');
		if (!(opened.fs instanceof DevTmpFS)) return { handle: opened };

		const file = opened.fs._open_device(opened.internalPath, opened.inode, opened.flag);
		if (!file) return { handle: opened };

		const opening = file.open();

		// This takes over the vnode reference of the handle it replaces
		const handle = new DeviceHandle($, opened.path, opened.internalPath, opened.flag, opened.vnode, file);

		return { handle, opening };
	} catch (error) {
		opened.closeSync();
		throw error;
	}
}

/**
 * Close a descriptor, i.e. `close_fd`.
 * @returns once the driver has released the file, if this was the last reference to one
 */
export async function close_file($: FSContext, fd: number): Promise<void> {
	const handle = fget_raw($, fd);
	remove_locks($, handle);
	try {
		fs.closeSync.call($, fd);
	} finally {
		finish_close(handle);
	}
	if (handle instanceof DeviceHandle) await handle.released;
}
