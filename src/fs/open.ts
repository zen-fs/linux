// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FSContext } from '@zenfs/core';
import { fs } from '@zenfs/core';
import { O_RDONLY } from '@zenfs/core/constants';
import { isFIFO, isSocket, isSymbolicLink } from '@zenfs/core/internal/inode';
import { dirname, resolve } from '@zenfs/core/path';
import type { Handle } from '@zenfs/core/vfs/file';
import { parse } from '@zenfs/core/vfs/flags';
import * as vfs from '@zenfs/core/vfs/sync';
import { withErrno } from 'kerium';
import { DevTmpFS } from './devtmpfs.js';
import { DeviceHandle, fget } from './file.js';
import { KernelFS } from './kernfs.js';
import { remove_file_locks, remove_locks } from './locks.js';
import { open_fifo, reopen_pipe } from './pipe.js';

export interface OpenedFile {
	handle: Handle;
	/** Set when a driver is still opening the file. The handle has to be closed if that fails. */
	opening?: Promise<void>;
}

/** What `MAXSYMLINKS` is */
const max_links = 40;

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

/**
 * Open a file, giving a device an open file of its own, i.e. `do_filp_open`.
 * The handle still needs a descriptor.
 */
export function open_file($: FSContext, path: string, options: Parameters<typeof vfs.open>[2]): OpenedFile {
	const linked = linked_handle($, path);
	if (linked) {
		if (isFIFO(linked.inode)) return { handle: reopen_pipe($, linked, parse(options.flag ?? O_RDONLY)) };
		if (isSocket(linked.inode)) throw withErrno('ENXIO');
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
	const handle = fget($, fd);
	remove_locks($, handle);
	try {
		fs.closeSync.call($, fd);
	} finally {
		remove_file_locks(handle);
	}
	if (handle instanceof DeviceHandle) await handle.released;
}
