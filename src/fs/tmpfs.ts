// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/mm/shmem.c` */
import type { FileSystem } from '@zenfs/core';
import { InMemoryStore, StoreFS } from '@zenfs/core';
import { S_IFDIR } from '@zenfs/core/constants';
import { withErrno } from 'kerium';
import { memory_usage } from '../sysinfo.js';
import type { MountContext } from './filesystems.js';
import { assert_options, register_filesystem } from './filesystems.js';

/** `TMPFS_MAGIC` */
export const tmpfs_magic = 0x01021994;

const page_size = 4096;

/** The options that make no difference here */
const ignored_options = ['nr_inodes', 'huge', 'mpol', 'inode32', 'inode64', 'noswap', 'quota', 'usrquota', 'grpquota'];

/** Read a size like `64k`, i.e. `memparse` */
function parse_size(text: string | undefined, total: number): number {
	const [, digits, unit] = /^(\d+)([kmgtpe%]?)$/i.exec(text ?? '') ?? [];
	if (!digits) throw withErrno('EINVAL');
	if (unit == '%') return Math.floor((total * Number(digits)) / 100);
	return Number(digits) * 1024 ** (unit ? 'kmgtpe'.indexOf(unit.toLowerCase()) + 1 : 0);
}

function parse_number(text: string | undefined, radix: number): number {
	if (!text || !(radix == 8 ? /^[0-7]+$/ : /^\d+$/).test(text)) throw withErrno('EINVAL');
	return parseInt(text, radix);
}

/** A store whose size `remount` can change */
class TmpStore extends InMemoryStore {
	public limit: number = Infinity;

	/** What `show_options` shows */
	public shown: string = '';

	public override usage(): { totalSpace: number; freeSpace: number } {
		return { totalSpace: this.limit, freeSpace: Math.max(0, this.limit - this.bytes) };
	}
}

const stores = new WeakMap<FileSystem, TmpStore>();

/** @returns the size in bytes, where 0 is as much as there is */
function read_size({ options }: MountContext): number | undefined {
	const { total } = memory_usage();
	const size = options.has('nr_blocks')
		? parse_size(options.get('nr_blocks'), total) * page_size
		: options.has('size')
			? parse_size(options.get('size'), total)
			: undefined;
	return size === undefined ? undefined : Math.ceil(size / page_size) * page_size || Infinity;
}

const known_options = ['size', 'nr_blocks', 'mode', 'uid', 'gid', ...ignored_options];

register_filesystem({
	name: 'tmpfs',
	mount(context) {
		assert_options(context, known_options);
		const { options, proc } = context;
		const { euid, egid } = proc.context.credentials;
		const size = read_size(context);
		const mode = options.has('mode') ? parse_number(options.get('mode'), 8) & 0o7777 : 0o1777;
		const uid = options.has('uid') ? parse_number(options.get('uid'), 10) : euid;
		const gid = options.has('gid') ? parse_number(options.get('gid'), 10) : egid;

		const store = new TmpStore();
		Object.assign(store, { type: tmpfs_magic });
		store.limit = size ?? Math.floor(memory_usage().total / 2);
		store.shown =
			(size === undefined || size == Infinity ? '' : `,size=${size / 1024}k`) +
			(mode == 0o1777 ? '' : `,mode=${mode.toString(8)}`) +
			(uid ? `,uid=${uid}` : '') +
			(gid ? `,gid=${gid}` : '');

		const fs = new StoreFS(store);
		fs.checkRootSync();
		fs.touchSync('/', { mode: S_IFDIR | mode, uid, gid });
		stores.set(fs, store);
		return fs;
	},
	show_options: fs => stores.get(fs)?.shown ?? '',
	remount(fs, context) {
		assert_options(context, known_options);
		const store = stores.get(fs);
		const size = read_size(context);
		if (!store || size === undefined) return;
		if (size < store.bytes) throw withErrno('EINVAL');
		store.limit = size;
		store.shown = (size == Infinity ? '' : `,size=${size / 1024}k`) + store.shown.replace(/,size=\d+k/, '');
	},
});
