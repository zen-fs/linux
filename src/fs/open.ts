// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FSContext } from '@zenfs/core';
import { fs } from '@zenfs/core';
import type { Handle } from '@zenfs/core/vfs/file';
import { parse } from '@zenfs/core/vfs/flags';
import * as vfs from '@zenfs/core/vfs/sync';
import { DevTmpFS } from './devtmpfs.js';
import { DeviceHandle, fget } from './file.js';
import { KernelFS } from './kernfs.js';
import { remove_locks } from './locks.js';

export interface OpenedFile {
	handle: Handle;
	/** Set when a driver is still opening the file. The handle has to be closed if that fails. */
	opening?: Promise<void>;
}

/**
 * Open a file, giving a device an open file of its own, i.e. `do_filp_open`.
 * The handle still needs a descriptor.
 */
export function open_file($: FSContext, path: string, options: Parameters<typeof vfs.open>[2]): OpenedFile {
	const opened = vfs.open($, path, options);
	if (!(opened.fs instanceof DevTmpFS)) return { handle: opened };

	try {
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
	fs.closeSync.call($, fd);
	if (handle instanceof DeviceHandle) await handle.released;
}
