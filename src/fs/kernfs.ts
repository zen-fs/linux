// SPDX-License-Identifier: LGPL-3.0-or-later
import type { CreationOptions, InodeLike } from '@zenfs/core';
import { FileSystem, Inode, InodeFlags, Sync } from '@zenfs/core';
import { O_RDWR, O_WRONLY, S_IFDIR, S_IFLNK, S_IFREG } from '@zenfs/core/constants';
import type { Handle } from '@zenfs/core/vfs/file';
import { withErrno } from 'kerium';
import { _throw, decodeUTF8, encodeUTF8 } from 'utilium';
import { finish_nowait, WaitQueue } from '../wait.js';

/** What a file shows. One that takes a while can return a promise. */
export type KFSContents = string | Uint8Array | Promise<string | Uint8Array>;

/** A directory, e.g. a `KObject` in sysfs */
export interface KFSDir<File extends KFSFile = KFSFile, Link extends KFSLink = KFSLink> {
	/** Permissions, without a file type */
	readonly mode: number;
	lookup(name: string): KFSDir<File, Link> | File | Link | undefined;
	keys(): Iterable<string>;
}

/** A file that can be polled for changes to what it shows, i.e. `struct kernfs_open_node` */
export class FileEvents {
	public readonly wait = new WaitQueue();

	/** How often it changed */
	public count: number = 0;

	public constructor(
		/** Whether polling is enough to have seen a change, like for `/proc/<pid>/mountinfo`. Reading is otherwise. */
		public readonly seen_by_poll: boolean = false
	) {}

	/** i.e. `kernfs_notify` */
	public notify(): void {
		this.count++;
		this.wait.wake_up();
	}
}

export interface KFSFile {
	readonly mode: number;
	readonly events?: FileEvents;
	/** How big the file says it is, in bytes. The default is a page. */
	readonly size?: number;
	/** @param nowait whether the caller can't wait, so this has to finish right away or throw `ENOTSUP` before it has done anything */
	show?(nowait: boolean): KFSContents;
	/** @param nowait whether the caller can't wait, so this has to finish right away or throw `ENOTSUP` before it has done anything */
	store?(value: string, nowait: boolean): void | Promise<void>;
}

export interface KFSLink {
	readonly mode: number;
	readonly contents: string;
	/** The open file that the link is to, for one that isn't just a path, i.e. what `nd_jump_link` goes to */
	readonly handle?: Handle;
}

/** How big a file says it is when nobody has worked out how big it is, i.e. `PAGE_SIZE` */
const attributeSize = 4096;

const encode = (contents: string | Uint8Array): Uint8Array => (typeof contents == 'string' ? encodeUTF8(contents) : contents);

/** What every one of the kernel's pseudo file systems does the same way. */
export abstract class KernelFS<Dir extends KFSDir<File, Link>, File extends KFSFile, Link extends KFSLink> extends Sync(FileSystem) {
	protected readonly initTime = Date.now();

	protected _nextIno = 1n;

	protected _inodes = new Map<string, Inode>();

	constructor(
		type: number,
		name: string,
		/** If set, statSync will get the actual file size */
		protected readonly enableFileSize: boolean = false
	) {
		super(type, name);
	}

	/**
	 * Resolve a path to a node.
	 * @returns `null` or `undefined` when nothing is there
	 * @throws ENOTDIR when part of `path` is used as a directory but isn't one
	 */
	protected abstract lookup(path: string): Dir | File | Link | undefined | null;

	protected abstract is_dir(node: Dir | File | Link): node is Dir;
	protected abstract is_link(node: Dir | File | Link): node is Link;

	/**
	 * Resolve a path to a node.
	 * @throws ENOENT when nothing is there, ENOTDIR when part of the path isn't a directory
	 */
	protected _lookup(path: string): Dir | File | Link {
		const entry = this.lookup(path);
		if (!entry) throw withErrno('ENOENT');
		return entry;
	}

	/** What using a file that is open but gone fails with */
	protected readonly gone_error: 'ENODEV' | 'ESRCH' = 'ENODEV';

	protected _lookup_open(path: string): Dir | File | Link {
		const entry = this.lookup(path);
		if (!entry) throw withErrno(this.gone_error);
		return entry;
	}

	/** The open file that the link at `path` is to, if it is that kind of link */
	public linked_handle(path: string): Handle | undefined {
		const node = this._lookup(path);
		return this.is_link(node) ? node.handle : undefined;
	}

	/** Whether nobody can open a file in a way that its mode has for no one, not even root, i.e. `KERNFS_ROOT_EXTRA_OPEN_PERM_CHECK` */
	protected readonly extra_open_check: boolean = false;

	/** @throws EACCES when `extra_open_check` doesn't allow it */
	public assert_open(path: string, flags: number): void {
		if (!this.extra_open_check) return;
		const { mode } = this._lookup(path);
		const readable = !(flags & O_WRONLY);
		const writable = !!(flags & (O_WRONLY | O_RDWR));
		if ((readable && !(mode & 0o444)) || (writable && !(mode & 0o222))) throw withErrno('EACCES');
	}

	/** What the file at `path` can be polled for */
	public events_of(path: string): FileEvents | undefined {
		const node = this._lookup(path);
		return this.is_dir(node) || this.is_link(node) ? undefined : node.events;
	}

	/**
	 * Take what was written to a node.
	 * @throws EIO when there is nothing behind the file to take it
	 */
	protected store(node: Dir | File | Link, value: string, nowait: boolean): void | Promise<void> {
		if (this.is_link(node)) throw withErrno('EPERM');

		const file = node as File;
		if (!file.store) throw withErrno('EIO');
		return file.store(value, nowait);
	}

	/**
	 * The inode for a path, made the first time it is asked for and kept so that the times and the
	 * inode number stay put across calls.
	 */
	protected _getInode(path: string, node: Dir | File | Link): Inode {
		let inode = this._inodes.get(path);
		if (inode) return inode;

		inode = new Inode({
			ino: this._nextIno++,
			data: this._nextIno++,
			atimeMs: this.initTime,
			mtimeMs: this.initTime,
			ctimeMs: this.initTime,
			birthtimeMs: this.initTime,
			size: 0,
			nlink: 1,
			// There is no page cache here: every read is a `show`, and every write is a `store` that can fail
			flags: InodeFlags.DAX,
			mode: (this.is_dir(node) ? S_IFDIR : this.is_link(node) ? S_IFLNK : S_IFREG) | node.mode,
		});

		this._inodes.set(path, inode);
		return inode;
	}

	/** Where the file with an inode number is, if anything has looked at it before */
	public path_of(ino: bigint): string | undefined {
		for (const [path, inode] of this._inodes) if (inode.ino == ino && this.lookup(path)) return path;
	}

	/** Forget the inode for `path`, and for everything that was under it */
	protected _forget(path: string): void {
		for (const known of this._inodes.keys()) if (known == path || known.startsWith(path + '/')) this._inodes.delete(known);
	}

	public statSync(path: string): InodeLike {
		const node = this._lookup(path);
		const inode = this._getInode(path, node);
		if (this.is_dir(node)) return inode;

		if (this.is_link(node)) inode.size = node.contents.length;
		else inode.size = node.size ?? (this.enableFileSize ? this.shown_size(node) : attributeSize);
		return inode;
	}

	/** How big what a file shows is, or the default size if finding out would mean waiting */
	protected shown_size(file: File): number {
		if (!file.show) return 0;

		try {
			return encode(finish_nowait(file.show(true))).byteLength;
		} catch (error) {
			if ((error as { code?: string }).code != 'ENOTSUP') throw error;
			return attributeSize;
		}
	}

	/** This does nothing for files that are open but gone, which can still be read */
	public touchSync(path: string, metadata: Partial<InodeLike>): void {
		const node = this.lookup(path);
		if (node) this._getInode(path, node).update(metadata);
	}

	public readdirSync(path: string): string[] {
		const node = this._lookup(path);
		if (!this.is_dir(node)) throw withErrno('ENOTDIR');
		return Array.from(node.keys());
	}

	/**
	 * Get what is in a file or link.
	 * @throws EIO when there is nothing behind the file to show
	 * @internal
	 */
	public show(path: string, nowait: boolean): Uint8Array | Promise<Uint8Array> {
		const node = this._lookup_open(path);
		if (this.is_dir(node)) throw withErrno('EISDIR');
		if (this.is_link(node)) return encode(node.contents);

		const contents = node.show ? node.show(nowait) : _throw(withErrno('EIO'));
		return contents instanceof Promise ? contents.then(encode) : encode(contents);
	}

	public readSync(path: string, buffer: Uint8Array, start: number, end: number): number {
		const data = finish_nowait(this.show(path, true)).subarray(start, end).subarray(0, buffer.byteLength);
		buffer.set(data);
		return data.byteLength;
	}

	public override read = async (path: string, buffer: Uint8Array, start: number, end: number): Promise<number> => {
		const data = (await this.show(path, false)).subarray(start, end).subarray(0, buffer.byteLength);
		buffer.set(data);
		return data.byteLength;
	};

	protected start_store(path: string, buffer: Uint8Array, offset: number, nowait: boolean): void | Promise<void> {
		const node = this._lookup_open(path);
		if (this.is_dir(node)) throw withErrno('EISDIR');
		if (offset) throw withErrno('EINVAL');

		return this.store(node, decodeUTF8(buffer), nowait);
	}

	public writeSync(path: string, buffer: Uint8Array, offset: number): number {
		finish_nowait(this.start_store(path, buffer, offset, true));
		return buffer.byteLength;
	}

	public override write = async (path: string, buffer: Uint8Array, offset: number): Promise<number> => {
		await this.start_store(path, buffer, offset, false);
		return buffer.byteLength;
	};

	public syncSync(): void {
		return;
	}

	public renameSync(): void {
		throw withErrno('EPERM');
	}

	public linkSync(): void {
		throw withErrno('EPERM');
	}

	public createFileSync(_path: string, _options: CreationOptions): InodeLike {
		throw withErrno('EACCES');
	}

	public unlinkSync(_path: string): void {
		throw withErrno('EPERM');
	}

	public mkdirSync(_path: string, _options: CreationOptions): InodeLike {
		throw withErrno('EPERM');
	}

	public rmdirSync(_path: string): void {
		throw withErrno('EPERM');
	}
}
