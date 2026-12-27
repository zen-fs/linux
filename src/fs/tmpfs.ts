// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/mm/shmem.c` */
import type { FileSystem } from '@zenfs/core';
import { InMemoryStore, StoreFS } from '@zenfs/core';
import { S_IFDIR } from '@zenfs/core/constants';
import { withErrno } from 'kerium';
import { memory_usage } from '../sysinfo.js';
import type { MountContext, ParameterCheck } from './filesystems.js';
import { is_flag, is_number, is_octal, is_text, parse_number, register_filesystem } from './filesystems.js';

/** `TMPFS_MAGIC` */
export const tmpfs_magic = 0x01021994;

const page_size = 4096;

const is_count: ParameterCheck = value => /^\d+[kmgtpe]?$/i.test(value ?? '');

/** Read a size like `64k`, i.e. `memparse` */
function parse_size(text: string, total: number): number {
	const unit = text.replace(/^\d+/, '');
	const digits = parseInt(text);
	if (unit == '%') return Math.floor((total * digits) / 100);
	return digits * 1024 ** (unit ? 'kmgtpe'.indexOf(unit.toLowerCase()) + 1 : 0);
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
	const blocks = options.get('nr_blocks');
	const text = options.get('size');
	if (!blocks && !text) return;
	const size = blocks ? parse_size(blocks, total) * page_size : parse_size(text!, total);
	return Math.ceil(size / page_size) * page_size || Infinity;
}

register_filesystem({
	name: 'tmpfs',
	parameters: {
		size: value => /^\d+[kmgtpe%]?$/i.test(value ?? ''),
		nr_blocks: is_count,
		mode: is_octal,
		uid: is_number,
		gid: is_number,
		// These make no difference here
		nr_inodes: is_count,
		huge: is_text,
		mpol: is_text,
		inode32: is_flag,
		inode64: is_flag,
		noswap: is_flag,
		quota: is_flag,
		usrquota: is_flag,
		grpquota: is_flag,
	},
	mount(context) {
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
		const store = stores.get(fs);
		const size = read_size(context);
		if (!store || size === undefined) return;
		if (size < store.bytes) throw withErrno('EINVAL');
		store.limit = size;
		store.shown = (size == Infinity ? '' : `,size=${size / 1024}k`) + store.shown.replace(/,size=\d+k/, '');
	},
});
