// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/fs/namei.c` */
import type { FSContext, Mount } from '@zenfs/core';
import { isDirectory, isSymbolicLink } from '@zenfs/core/internal/inode';
import { dirname, isAbsolute, join } from '@zenfs/core/path';
import * as vfs from '@zenfs/core/vfs/sync';
import { ResolveFlag } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import { KernelFS } from './kernfs.js';

/** What `MAXSYMLINKS` is */
export const max_links = 40;

/**
 * Find a file without going where `flags` doesn't allow, i.e. `path_lookupat` with `LOOKUP_BENEATH` and the like.
 * @param base the directory that a relative path starts from
 * @param flags some of `ResolveFlag`
 * @param follow whether to follow a symbolic link that the path ends at
 * @returns the real path, which only the end of can be missing
 */
export function resolve_scoped($: FSContext, base: string, path: string, flags: number, follow: boolean): string {
	if (!path) throw withErrno('ENOENT');

	const beneath = !!(flags & ResolveFlag.Beneath);
	const in_root = !!(flags & ResolveFlag.InRoot);
	const scope = vfs.resolve($, base).fullPath;
	let real = scope;

	const jump_to_root = (): void => {
		if (beneath) throw withErrno('EXDEV');
		real = in_root ? scope : '/';
	};

	const start = vfs.resolve($, isAbsolute(path) && !in_root ? '/' : real).mount;
	const assert_same_mount = (mount: Mount): void => {
		if (flags & ResolveFlag.NoCrossDevice && mount !== start) throw withErrno('EXDEV');
	};

	if (isAbsolute(path)) jump_to_root();
	const pending = path.split('/').reverse();

	for (let links = 0; pending.length;) {
		const name = pending.pop()!;
		if (!name || name == '.') continue;

		if (name == '..') {
			if (real == scope && beneath) throw withErrno('EXDEV');
			if (real == scope && in_root) continue;
			real = dirname(real);
			assert_same_mount(vfs.resolve($, real).mount);
			continue;
		}

		const next = join(real, name);
		const { fs, path: internal, stats, mount } = vfs.resolve($, next, true);
		if (!stats) {
			if (pending.some(Boolean)) throw withErrno('ENOENT');
			return next;
		}
		assert_same_mount(mount);

		if (!isSymbolicLink(stats)) {
			if (pending.length && !isDirectory(stats)) throw withErrno('ENOTDIR');
			real = next;
			continue;
		}

		if (!pending.length && !follow) return next;
		if (flags & ResolveFlag.NoSymbolicLinks || ++links > max_links) throw withErrno('ELOOP');

		const linked = fs instanceof KernelFS ? fs.linked_handle(internal) : undefined;
		if (linked) {
			if (flags & ResolveFlag.NoMagicLinks) throw withErrno('ELOOP');
			if (beneath || in_root) throw withErrno('EXDEV');
			if (!pending.length) return next;
			real = linked.path;
			continue;
		}

		const target = vfs.readlink.call($, next);
		if (isAbsolute(target)) jump_to_root();
		pending.push(...target.split('/').reverse());
	}

	return real;
}
