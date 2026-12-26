// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/fs/notify/inotify/inotify_user.c` */
import type { FileSystem, InodeLike } from '@zenfs/core';
import { R_OK } from '@zenfs/core/constants';
import { hasAccess, isDirectory } from '@zenfs/core/internal/inode';
import { checkAccess } from '@zenfs/core/vfs/config';
import * as vfs from '@zenfs/core/vfs/sync';
import { Ioctl } from '@zenfs/linux/uapi/abi';
import * as abi from '@zenfs/linux/uapi/inotify';
import { withErrno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import type { Process } from '../process.js';
import { WaitQueue } from '../wait.js';
import { anon_inode_data, anon_inode_getfd } from './anon_inodes.js';
import type { FileOperations } from './devtmpfs.js';
import { EPOLLIN } from './devtmpfs.js';
import { fget } from './file.js';
import type { Mark } from './notify.js';
import { add_mark, marks_of, remove_mark } from './notify.js';

/** How many events there can be before the rest is dropped, i.e. `inotify_max_queued_events` */
const max_events = 16384;

const { EventHeader, Mask, WatchFlag } = abi;

const watch_flags =
	WatchFlag.OnlyDirectory | WatchFlag.NoFollow | WatchFlag.ExcludeUnlinked | WatchFlag.OnlyCreate | WatchFlag.Add | WatchFlag.OneShot;

/** The name of an event, with enough zeros that the next event is aligned, i.e. `round_event_name_len` */
function padded_name(name: string): Uint8Array {
	if (!name) return new Uint8Array();
	const bytes = encodeUTF8(name);
	const padded = new Uint8Array(Math.ceil((bytes.byteLength + 1) / EventHeader.size) * EventHeader.size);
	padded.set(bytes);
	return padded;
}

/** `struct inotify_inode_mark` */
class Watch implements Mark {
	public mask: number = 0;
	public exclude_unlinked: boolean = false;
	protected one_shot: boolean = false;

	public constructor(
		protected readonly instance: Inotify,
		public readonly wd: number,
		public readonly fs: FileSystem,
		public readonly ino: bigint,
		public readonly directory: boolean
	) {}

	/** @param mask some of `Mask` and `WatchFlag` */
	public update(mask: number): void {
		const adding = !!(mask & WatchFlag.Add);
		this.mask = (adding ? this.mask : Mask.Unmount) | (mask & abi.all_events);
		this.exclude_unlinked = (adding && this.exclude_unlinked) || !!(mask & WatchFlag.ExcludeUnlinked);
		this.one_shot = (adding && this.one_shot) || !!(mask & WatchFlag.OneShot);
	}

	public handle(mask: number, name: string, cookie: number): void {
		this.instance.queue({ wd: this.wd, mask, cookie, name });
		if (this.one_shot) this.free();
	}

	public free(): void {
		if (!this.instance.watches.delete(this.wd)) return;
		remove_mark(this.fs, this, this);
		this.instance.queue({ wd: this.wd, mask: Mask.Ignored, cookie: 0, name: '' });
	}
}

/** An inotify descriptor, i.e. `struct fsnotify_group` */
class Inotify {
	public readonly wait = new WaitQueue();
	public readonly watches = new Map<number, Watch>();
	public events: abi.Event[] = [];
	protected last_wd = 0;

	public queue(event: abi.Event): void {
		const last = this.events.at(-1);
		const mergeable = !(event.mask & (Mask.Ignored | Mask.MovedFrom | Mask.MovedTo));
		if (mergeable && last?.wd == event.wd && last.mask == event.mask && last.name == event.name) return;

		if (this.events.length < max_events) this.events.push(event);
		else if (last!.wd != -1) this.events.push({ wd: -1, mask: Mask.Overflow, cookie: 0, name: '' });
		this.wait.wake_up();
	}

	public watch(fs: FileSystem, inode: InodeLike, mask: number): number {
		const existing = [...(marks_of(fs, inode) ?? [])].find((mark): mark is Watch => this.watches.get((mark as Watch).wd) === mark);
		if (existing && mask & WatchFlag.OnlyCreate) throw withErrno('EEXIST');

		const watch = existing ?? new Watch(this, ++this.last_wd, fs, inode.ino, isDirectory(inode));
		watch.update(mask);
		if (existing) return existing.wd;

		this.watches.set(watch.wd, watch);
		add_mark(fs, inode, watch);
		return watch.wd;
	}

	public release(): void {
		for (const watch of this.watches.values()) remove_mark(watch.fs, watch, watch);
		this.watches.clear();
	}
}

const event_size = ({ name }: abi.Event): number => EventHeader.size + padded_name(name).byteLength;

const inotify_ops: FileOperations<Inotify> = {
	stream: true,
	release: ({ private_data }) => private_data.release(),
	read({ private_data: instance }, buffer) {
		let length = 0;
		while (instance.events.length) {
			const [event] = instance.events;
			if (length + event_size(event) > buffer.byteLength) break;
			instance.events.shift();

			const { wd, mask, cookie } = event;
			const name = padded_name(event.name);
			const header = Object.assign(new EventHeader(), { wd, mask, cookie, len: name.byteLength });
			buffer.set(new Uint8Array(header.buffer, header.byteOffset, EventHeader.size), length);
			buffer.set(name, length + EventHeader.size);
			length += event_size(event);
		}

		if (!length) throw withErrno(instance.events.length ? 'EINVAL' : 'EAGAIN');
		return length;
	},
	poll: ({ private_data: { events } }) => (events.length ? EPOLLIN : 0),
	poll_wait: ({ private_data }) => private_data.wait,
	show_fdinfo: ({ private_data: { watches } }) =>
		[...watches.values()]
			.map(({ wd, ino, mask }) => `inotify wd:${wd.toString(16)} ino:${ino.toString(16)} mask:${mask.toString(16)}\n`)
			.join(''),
	ioctl: {
		[Ioctl.FIONREAD]: (context, { private_data: { events } }) => events.reduce((total, event) => total + event_size(event), 0),
	},
};

export function inotify_init(proc: Process, flags: number): number {
	if (flags & ~(abi.InitFlag.NonBlocking | abi.InitFlag.CloseOnExec)) throw withErrno('EINVAL');
	return anon_inode_getfd(proc, 'inotify', inotify_ops, new Inotify(), flags);
}

/** @param mask some of `Mask` and `WatchFlag` @returns the watch, which is the same one when there is one for the file already */
export function inotify_add_watch(proc: Process, fd: number, path: string, mask: number): number {
	if (!(mask & abi.all_events) || (mask & WatchFlag.Add && mask & WatchFlag.OnlyCreate)) throw withErrno('EINVAL');
	if (mask & ~(abi.all_events | watch_flags | Mask.Unmount | Mask.Overflow | Mask.Ignored | Mask.Directory)) throw withErrno('EINVAL');
	const instance = anon_inode_data(fget(proc.context, fd), inotify_ops);

	const { fs, stats } = vfs.resolve(proc.context, path, !!(mask & WatchFlag.NoFollow));
	if (!stats) throw withErrno('ENOENT');
	if (mask & WatchFlag.OnlyDirectory && !isDirectory(stats)) throw withErrno('ENOTDIR');
	if (checkAccess && !hasAccess(proc.context, stats, R_OK)) throw withErrno('EACCES');
	return instance.watch(fs, stats, mask);
}

export function inotify_rm_watch(proc: Process, fd: number, wd: number): void {
	const watch = anon_inode_data(fget(proc.context, fd), inotify_ops).watches.get(wd);
	if (!watch) throw withErrno('EINVAL');
	watch.free();
}
