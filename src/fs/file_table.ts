// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/fs/file_table.c` */
import type { Handle } from '@zenfs/core/vfs/file';
import { remove_file_locks } from './locks.js';
import { notify_close } from './notify.js';

/** Finish closing an open file if nothing refers to it anymore, i.e. `__fput` */
export function finish_close(handle: Handle): void {
	if (!handle.isClosed) return;
	notify_close(handle);
	remove_file_locks(handle);
}

/** Let go of a reference to an open file, i.e. `fput` */
export function fput(handle: Handle): void {
	try {
		handle.closeSync();
	} finally {
		finish_close(handle);
	}
}
