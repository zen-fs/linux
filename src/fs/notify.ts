// SPDX-License-Identifier: LGPL-3.0-or-later
/** Letting others know what happens to files, i.e. `fsnotify`. @see `<linux>/fs/notify/fsnotify.c` */
import type { FileSystem, FSContext, InodeLike } from '@zenfs/core';
import { O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import { isDirectory } from '@zenfs/core/internal/inode';
import { basename, dirname } from '@zenfs/core/path';
import type { Handle } from '@zenfs/core/vfs/file';
import * as vfs from '@zenfs/core/vfs/sync';
import { cacheOf } from '@zenfs/core/vfs/vcache';
import { O_PATH } from '@zenfs/linux/uapi/abi';
import { Mask } from '@zenfs/linux/uapi/inotify';

/** Something that wants to know what happens to a file, i.e. `struct fsnotify_mark` */
export interface Mark {
	/** Whether it is on a directory */
	readonly directory: boolean;
	/** Some of `Mask` */
	mask: number;
	/** Whether to leave out children that were deleted but are still open */
	exclude_unlinked: boolean;
	/** @param name what the event is about, for one that is in the directory being watched */
	handle(mask: number, name: string, cookie: number): void;
	/** Called once the file is gone, after which there are no more events */
	free(): void;
}

/** Marks by file system and file, i.e. `i_fsnotify_marks` */
const marks = new Map<string, Map<bigint, Set<Mark>>>();

export function add_mark(fs: FileSystem, { ino }: InodeLike, mark: Mark): void {
	marks
		.getOrInsertComputed(fs.uuid, () => new Map<bigint, Set<Mark>>())
		.getOrInsertComputed(ino, () => new Set<Mark>())
		.add(mark);
}

export function remove_mark(fs: FileSystem, { ino }: Pick<InodeLike, 'ino'>, mark: Mark): void {
	const marked = marks.get(fs.uuid);
	const existing = marked?.get(ino);
	existing?.delete(mark);
	if (!existing?.size) marked?.delete(ino);
	if (!marked?.size) marks.delete(fs.uuid);
}

export function marks_of(fs: FileSystem, { ino }: InodeLike): ReadonlySet<Mark> | undefined {
	return marks.get(fs.uuid)?.get(ino);
}

/** Whether anything on a file system is being watched */
const is_watched = (fs: FileSystem): boolean => marks.has(fs.uuid);

/**
 * Say that something happened to a file, i.e. `fsnotify_inode`.
 * @param name what it happened to, when that is in the file, which is a directory
 */
export function notify_inode(fs: FileSystem, inode: InodeLike, mask: number, name: string = '', cookie: number = 0, unlinked: boolean = false): void {
	for (const mark of [...(marks_of(fs, inode) ?? [])]) {
		if (mark.mask & mask & ~Mask.Directory && !(unlinked && mark.exclude_unlinked)) mark.handle(mask >>> 0, name, cookie);
	}
}

/** Say that something happened to what is at a path, i.e. `fsnotify_name` @param path relative to the file system */
export function notify_entry(fs: FileSystem, path: string, mask: number, cookie?: number, unlinked?: boolean): void {
	if (!is_watched(fs) || path == '/') return;
	let directory: InodeLike;
	try {
		directory = cacheOf(fs).statSync(dirname(path));
	} catch {
		return;
	}
	notify_inode(fs, directory, mask, basename(path), cookie, unlinked);
}

/** Say that something happened to a file, to those watching either it or the directory it is in, i.e. `fsnotify_parent` */
export function notify_both(fs: FileSystem, path: string, inode: InodeLike, mask: number, unlinked?: boolean): void {
	if (!is_watched(fs)) return;
	if (isDirectory(inode)) mask |= Mask.Directory;
	notify_entry(fs, path, mask, 0, unlinked);
	notify_inode(fs, inode, mask);
}

/** Say that something happened to an open file, i.e. `fsnotify_file` */
export function notify_file({ fs, vnode, inode, flag }: Handle, mask: number): void {
	if (!(flag & O_PATH)) notify_both(fs, vnode.path, inode, mask, !vnode.paths.size);
}

/** Say that something about a file changed, i.e. `fsnotify_dentry` */
export function notify_path($: FSContext, path: string, mask: number, no_follow?: boolean): void {
	const { fs, path: internal, stats } = vfs.resolve($, path, no_follow);
	if (stats) notify_both(fs, internal, stats, mask);
}

/** Say that a file is gone, and forget about who watched it, i.e. `fsnotify_inoderemove` */
export function notify_removed(fs: FileSystem, inode: InodeLike): void {
	notify_inode(fs, inode, Mask.DeleteSelf);
	for (const mark of [...(marks_of(fs, inode) ?? [])]) mark.free();
}

/** Say that a file was closed, i.e. what `__fput` does */
export function notify_close(handle: Handle): void {
	const { fs, vnode, inode, flag } = handle;
	if (!is_watched(fs)) return;
	notify_file(handle, flag & (O_WRONLY | O_RDWR) ? Mask.CloseWrite : Mask.CloseNoWrite);
	if (!vnode.paths.size && !vnode.refs) notify_removed(fs, inode);
}

/** Say that a file system is gone, i.e. `fsnotify_sb_delete` */
export function notify_unmounted(fs: FileSystem): void {
	for (const marked of [...(marks.get(fs.uuid)?.values() ?? [])]) {
		for (const mark of [...marked]) {
			mark.handle(Mask.Unmount | (mark.directory ? Mask.Directory : 0), '', 0);
			mark.free();
		}
	}
}

let last_cookie = 0;

/** Do something that makes a file at `path`, letting others know if it works @param mask what else to say */
export function creating<T>($: FSContext, path: string, create: () => T, mask: number = 0): T {
	const result = create();
	const { fs, path: internal } = vfs.resolve($, path, true);
	notify_entry(fs, internal, Mask.Create | mask);
	return result;
}

/** Do something that removes what is at `path`, letting others know if it works, i.e. `vfs_unlink` and `vfs_rmdir` */
export function removing($: FSContext, path: string, remove: () => void): void {
	const { fs, path: internal, stats, cache } = vfs.resolve($, path, true);
	if (!stats || !is_watched(fs)) {
		remove();
		return;
	}

	const vnode = cache.get(internal);
	const inode = { ...stats, ino: stats.ino, mode: stats.mode, nlink: stats.nlink } as InodeLike;
	const directory = isDirectory(inode);
	remove();

	if (!directory) notify_inode(fs, inode, Mask.Attributes);
	const gone = (directory || inode.nlink <= 1) && !vnode?.refs;
	if (gone) notify_removed(fs, inode);
	notify_entry(fs, internal, Mask.Delete | (directory ? Mask.Directory : 0));
}

/** Do something that moves a file, letting others know if it works, i.e. `fsnotify_move` */
export function moving($: FSContext, from: string, to: string, move: () => void): void {
	const source = vfs.resolve($, from, true);
	const target = vfs.resolve($, to, true);
	if (!source.stats || !is_watched(source.fs)) {
		move();
		return;
	}

	const { fs, stats } = source;
	const replaced = target.stats && target.stats.ino != stats.ino ? ({ ino: target.stats.ino, nlink: target.stats.nlink } as InodeLike) : undefined;
	const replaced_node = replaced && target.cache.get(target.path);
	const kind = isDirectory(stats) ? Mask.Directory : 0;
	move();
	if (target.stats?.ino === stats.ino) return;

	const cookie = (last_cookie = (last_cookie + 1) >>> 0 || 1);
	notify_entry(fs, source.path, Mask.MovedFrom | kind, cookie);
	notify_entry(fs, target.path, Mask.MovedTo | kind, cookie);
	if (replaced) notify_inode(fs, replaced, Mask.Attributes);
	notify_inode(fs, stats, Mask.MoveSelf);
	if (replaced && replaced.nlink <= 1 && !replaced_node?.refs) notify_removed(fs, replaced);
}
