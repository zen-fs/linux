// SPDX-License-Identifier: LGPL-3.0-or-later
/** The file system that pseudo-terminals are on. @see `<linux>/fs/devpts/inode.c` */
import type { FileSystem } from '@zenfs/core';
import { Inode, InodeFlags } from '@zenfs/core';
import { S_IFCHR, S_IFDIR } from '@zenfs/core/constants';
import { cacheOf } from '@zenfs/core/vfs/vcache';
import { Mask } from '@zenfs/linux/uapi/inotify';
import { withErrno } from 'kerium';
import type { DevT } from '../device.js';
import { toDev } from '../device.js';
import type { TTY } from '../drivers/tty/tty.js';
import { current, processes } from '../process.js';
import type { MountContext } from './filesystems.js';
import { is_flag, is_number, is_octal, parse_number, register_filesystem } from './filesystems.js';
import type { KFSDir, KFSFile, KFSLink } from './kernfs.js';
import { KernelFS } from './kernfs.js';
import { mount_namespace_of } from './namespace.js';
import { notify_entry, notify_removed } from './notify.js';

/** `DEVPTS_SUPER_MAGIC` */
export const devpts_magic = 0x1cd1;

/** The most pseudo-terminals a file system can have, i.e. `NR_UNIX98_PTY_MAX` */
export const max_ptys = 1 << 20;

/** What `/proc/sys/kernel/pty` has */
export const pty_limits = {
	/** The most pseudo-terminals there can be */
	max: 4096,
	/** How many of those are only for the first mount namespace */
	reserve: 1024,
	/** How many there are */
	count: 0,
};

export const ptmx_dev: DevT = { major: 5, minor: 2 };
export const pts_major = 136;

export interface DevPTSOptions {
	/** Who owns new terminals. The default is whoever opens them. */
	uid?: number;
	gid?: number;
	mode?: number;
	ptmxmode?: number;
	max?: number;
	/** Whether the file system can use what is reserved for the first mount namespace */
	reserve?: boolean;
}

interface PtsNode extends KFSFile {
	readonly ino: bigint;
	readonly devt: DevT;
	readonly uid: number;
	readonly gid: number;
	readonly tty?: () => TTY;
}

const owner = (): { uid: number; gid: number } => {
	const { euid: uid, egid: gid } = current?.context.credentials ?? { euid: 0, egid: 0 };
	return { uid, gid };
};

/** A set of pseudo-terminals, which other instances know nothing about */
export class DevPTS extends KernelFS<KFSDir<PtsNode>, PtsNode, KFSLink> {
	protected readonly nodes = new Map<string, PtsNode>();
	protected readonly allocated = new Set<number>();

	protected readonly root: KFSDir<PtsNode> = {
		mode: 0o755,
		lookup: name => this.nodes.get(name),
		keys: () => this.nodes.keys(),
	};

	public constructor(public options: DevPTSOptions = {}) {
		super(devpts_magic, 'devpts');
		this.nodes.set('ptmx', { mode: options.ptmxmode ?? 0, size: 0, ino: 2n, devt: ptmx_dev, ...owner() });
	}

	protected lookup(path: string): KFSDir<PtsNode> | PtsNode | undefined {
		const [name, ...rest] = path.split('/').filter(Boolean);
		if (!name) return this.root;
		const node = this.nodes.get(name);
		if (node && rest.length) throw withErrno('ENOTDIR');
		return node;
	}

	protected is_dir(node: KFSDir<PtsNode> | PtsNode | KFSLink): node is KFSDir<PtsNode> {
		return node === this.root;
	}

	protected is_link(_node: KFSDir<PtsNode> | PtsNode | KFSLink): _node is KFSLink {
		return false;
	}

	protected override _getInode(path: string, node: KFSDir<PtsNode> | PtsNode): Inode {
		const known = this._inodes.get(path);
		if (known) return known;

		const now = Date.now();
		const times = { atimeMs: now, mtimeMs: now, ctimeMs: now, birthtimeMs: now };
		const inode = this.is_dir(node)
			? new Inode({ ino: 1n, data: 1n, mode: S_IFDIR | node.mode, nlink: 2, size: 0, flags: InodeFlags.DAX, ...times })
			: new Inode({
					ino: node.ino,
					data: node.ino,
					mode: S_IFCHR | node.mode,
					uid: node.uid,
					gid: node.gid,
					nlink: 1,
					size: 0,
					rdev: toDev(node.devt),
					flags: InodeFlags.DAX,
					...times,
				});
		this._inodes.set(path, inode);
		return inode;
	}

	/** Change the options of a file system that is already mounted, i.e. `devpts_reconfigure` */
	public reconfigure(options: DevPTSOptions): void {
		this.options = { ...options, reserve: this.options.reserve };
		this.touchSync('/ptmx', { mode: S_IFCHR | (options.ptmxmode ?? 0) });
	}

	/** Take the lowest number that no terminal has, i.e. `devpts_new_index` @throws ENOSPC when there are too many */
	public new_index(): number {
		const limit = pty_limits.max - (this.options.reserve ? 0 : pty_limits.reserve);
		if (pty_limits.count + 1 >= limit) throw withErrno('ENOSPC');

		let index = 0;
		while (this.allocated.has(index)) index++;
		if (index >= (this.options.max ?? max_ptys)) throw withErrno('ENOSPC');

		this.allocated.add(index);
		pty_limits.count++;
		return index;
	}

	/** i.e. `devpts_kill_index` */
	public free_index(index: number): void {
		if (this.allocated.delete(index)) pty_limits.count--;
	}

	/** Make the node of a terminal, i.e. `devpts_pty_new` @param tty what opening it opens */
	public add(index: number, tty: () => TTY): void {
		const { uid, gid } = owner();
		this.nodes.set(String(index), {
			mode: this.options.mode ?? 0o600,
			size: 0,
			ino: BigInt(index + 3),
			devt: { major: pts_major, minor: index },
			uid: this.options.uid ?? uid,
			gid: this.options.gid ?? gid,
			tty,
		});
		notify_entry(this, '/' + index, Mask.Create);
	}

	/** Take the node of a terminal away, i.e. `devpts_pty_kill` */
	public remove(index: number): void {
		const path = '/' + index;
		const inode = this.statSync(path);
		this.nodes.delete(String(index));
		this._forget(path);
		cacheOf(this).remove(path);
		notify_removed(this, inode);
		notify_entry(this, path, Mask.Delete);
	}

	/** The terminal that a path is the node of, i.e. `devpts_get_priv` */
	public tty_at(path: string): TTY | undefined {
		return this.nodes.get(path.slice(1))?.tty?.();
	}
}

function read_options(context: MountContext): DevPTSOptions {
	const { options, proc } = context;
	const number = (name: string, radix: number): number | undefined => (options.has(name) ? parse_number(options.get(name), radix) : undefined);

	const max = number('max', 10);
	if (max === 0 || (max ?? 0) > max_ptys) throw withErrno('EINVAL');
	const [mode, ptmxmode] = [number('mode', 8), number('ptmxmode', 8)];
	const init = processes.get(1);

	return {
		uid: number('uid', 10),
		gid: number('gid', 10),
		mode: mode === undefined ? undefined : mode & 0o7777,
		ptmxmode: ptmxmode === undefined ? undefined : ptmxmode & 0o7777,
		max,
		reserve: !!init && mount_namespace_of(init.context) === mount_namespace_of(proc.context),
	};
}

const octal = (mode: number): string => mode.toString(8).padStart(3, '0');

register_filesystem({
	name: 'devpts',
	parameters: { gid: is_number, max: is_number, mode: is_octal, newinstance: is_flag, ptmxmode: is_octal, uid: is_number },
	mount: context => new DevPTS(read_options(context)),
	show_options(fs: FileSystem) {
		if (!(fs instanceof DevPTS)) return '';
		const { uid, gid, mode = 0o600, ptmxmode = 0, max = max_ptys } = fs.options;
		return (
			(uid === undefined ? '' : `,uid=${uid}`) +
			(gid === undefined ? '' : `,gid=${gid}`) +
			`,mode=${octal(mode)},ptmxmode=${octal(ptmxmode)}` +
			(max < max_ptys ? `,max=${max}` : '')
		);
	},
	remount(fs, context) {
		if (fs instanceof DevPTS) fs.reconfigure(read_options(context));
	},
});
