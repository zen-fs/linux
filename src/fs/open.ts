// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FSContext } from '@zenfs/core';
import { fs } from '@zenfs/core';
import { O_DIRECTORY, O_NOFOLLOW, O_RDONLY, O_TRUNC } from '@zenfs/core/constants';
import { hasAccess, isBlockDevice, isCharacterDevice, isDirectory, isFIFO, isSocket, isSymbolicLink } from '@zenfs/core/internal/inode';
import { dirname, resolve } from '@zenfs/core/path';
import { checkAccess } from '@zenfs/core/vfs/config';
import { Handle } from '@zenfs/core/vfs/file';
import { parse, toMode } from '@zenfs/core/vfs/flags';
import * as vfs from '@zenfs/core/vfs/sync';
import { cacheOf } from '@zenfs/core/vfs/vcache';
import { O_CLOEXEC, O_PATH } from '@zenfs/linux/uapi/abi';
import { Flag } from '@zenfs/linux/uapi/mount';
import { withErrno } from 'kerium';
import type { FileOperations } from './devtmpfs.js';
import { device_file, EPOLLERR, EPOLLIN, EPOLLOUT, EPOLLPRI } from './devtmpfs.js';
import { DeviceHandle, fget_raw, OpenDeviceFile } from './file.js';
import { finish_close } from './file_table.js';
import type { FileEvents } from './kernfs.js';
import { KernelFS } from './kernfs.js';
import { remove_locks } from './locks.js';
import { MemFdHandle } from './memfd.js';
import { max_links } from './namei.js';
import { DetachedHandle, foreign_location, lookup_from, mount_at } from './namespace.js';
import { nsfs, open_namespace } from './nsfs.js';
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
		mount,
	} = linked
		? { fs: linked.fs, stats: linked.inode, fullPath: linked.path, path: linked.internalPath, mount: linked.mount }
		: vfs.resolve($, path, !follow);

	if (!stats) throw withErrno('ENOENT');
	if ((flags & O_DIRECTORY || path.endsWith('/')) && !isDirectory(stats)) throw withErrno('ENOTDIR');
	return new Handle($, fullPath, internal, flags & path_flags & ~O_CLOEXEC, cacheOf(fs).ref(internal, stats), mount);
}

interface SeenEvents {
	readonly events: FileEvents;
	/** Which change was the last that the file was read or polled after */
	seen: number;
}

const event_file_ops: FileOperations<SeenEvents> = {
	/** i.e. `kernfs_generic_poll` and `mounts_poll` */
	poll({ private_data }) {
		const { events, seen } = private_data;
		if (events.seen_by_poll) private_data.seen = events.count;
		return (events.seen_by_poll ? EPOLLIN : EPOLLIN | EPOLLOUT) | (seen == events.count ? 0 : EPOLLERR | EPOLLPRI);
	},
	poll_wait: ({ private_data: { events } }) => events.wait,
};

/** Open a file of the kernel that can be polled */
function open_events($: FSContext, opened: Handle, events: FileEvents): Handle {
	const file = new OpenDeviceFile(event_file_ops, opened.internalPath, opened.inode, { major: 0, minor: 0 }, opened.flag);
	file.private_data = { events, seen: events.count };
	void file.open();
	// This takes over the vnode reference of the handle it replaces
	return new DeviceHandle($, opened.path, opened.internalPath, opened.flag, opened.vnode, file, opened.mount);
}

/** Remember that what a file shows now was read */
export function saw_events(handle: Handle): void {
	if (!(handle instanceof DeviceHandle) || handle.file.ops !== event_file_ops) return;
	const shown = handle.file.private_data as SeenEvents;
	shown.seen = shown.events.count;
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
		if (linked.fs === nsfs) return { handle: open_namespace($, linked, parse(options.flag ?? O_RDONLY)) };
		if (linked instanceof MemFdHandle) return { handle: reopen_memfd($, linked, parse(options.flag ?? O_RDONLY)) };
		const location = foreign_location($, linked);
		if (location) return lookup_from($, location, () => open_file($, location.path, options));
		path = linked.path;
	}

	const opened = vfs.open($, path, options);

	try {
		if (isFIFO(opened.inode)) return open_fifo($, opened);
		if (isSocket(opened.inode)) throw withErrno('ENXIO');

		if (isCharacterDevice(opened.inode) || isBlockDevice(opened.inode)) {
			if (mount_at($, opened.path).flags & Flag.NoDevices) throw withErrno('EACCES');

			const { path, internalPath, inode, flag, vnode, mount } = opened;
			const file = device_file(internalPath, inode, flag, { context: $, path, mount: mount! });
			const opening = file.open();
			// This takes over the vnode reference of the handle it replaces
			return { handle: new DeviceHandle($, path, internalPath, flag, vnode, file, mount), opening };
		}

		if (opened.fs instanceof KernelFS) {
			opened.fs.assert_open?.(opened.internalPath, opened.flag);
			const events = opened.fs.events_of(opened.internalPath);
			return { handle: events ? open_events($, opened, events) : opened };
		}
		return { handle: opened };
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
	if (handle instanceof DeviceHandle || handle instanceof DetachedHandle) await handle.released;
}
