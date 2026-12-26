// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FSContext, InodeLike } from '@zenfs/core';
import { InMemoryStore, StoreFS } from '@zenfs/core';
import { O_NONBLOCK, O_RDONLY, O_RDWR, O_WRONLY, S_IFIFO } from '@zenfs/core/constants';
import type { Handle } from '@zenfs/core/vfs/file';
import { toFD } from '@zenfs/core/vfs/file';
import { cacheOf } from '@zenfs/core/vfs/vcache';
import type { VNode } from '@zenfs/core/vfs/vnode';
import { withErrno } from 'kerium';
import { wait_event, WaitQueue } from '../wait.js';
import type { FileOperations } from './devtmpfs.js';
import { EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLOUT } from './devtmpfs.js';
import { DeviceHandle, OpenDeviceFile } from './file.js';
import type { OpenedFile } from './open.js';

/** How much a pipe holds before a write has to wait. Linux's default is sixteen pages. */
export const pipeCapacity = 65536;

/** One pipe, i.e. `struct pipe_inode_info` */
class Pipe {
	/** What has been written and not yet read */
	protected buffer = new Uint8Array(0);

	/** Whatever is sleeping on the pipe, at either end */
	public readonly wait = new WaitQueue();

	/** How often each end is open, i.e. `readers` and `writers` */
	public readonly open = { read: 0, write: 0 };

	/** How often each end was ever opened, i.e. `r_counter` and `w_counter` */
	public readonly opened = { read: 0, write: 0 };

	/** @param name where the pipe is, for one that isn't gone once nothing has it open */
	public constructor(public readonly name?: string) {}

	public get readable(): number {
		return this.buffer.byteLength;
	}

	public get writable(): number {
		return pipeCapacity - this.buffer.byteLength;
	}

	/** @returns how much came out, which is short when there is less than was asked for */
	public take(into: Uint8Array): number {
		const length = Math.min(into.byteLength, this.buffer.byteLength);
		into.set(this.buffer.subarray(0, length));
		this.buffer = this.buffer.slice(length);

		// A reader taking data is what makes room for a writer
		this.wait.wake_up();
		return length;
	}

	/** @returns how much went in, which is short when the pipe filled up */
	public put(data: Uint8Array): number {
		const length = Math.min(data.byteLength, this.writable);
		if (!length) return 0;

		const grown = new Uint8Array(this.buffer.byteLength + length);
		grown.set(this.buffer);
		grown.set(data.subarray(0, length), this.buffer.byteLength);
		this.buffer = grown;

		this.wait.wake_up();
		return length;
	}
}

/**
 * The file system that pipes without a name live on, which is never mounted.
 * There is one, the way there is one `pipe_mnt`.
 */
export class PipeFS extends StoreFS<InMemoryStore> {
	protected next = 1;

	public constructor() {
		const store = new InMemoryStore(0x1000000, 'pipefs');
		Object.assign(store, { name: 'pipefs', type: 0x50495045 });
		super(store);
		this.readySync();
	}

	/** Make the file that both ends of a pipe are */
	public create(): { path: string; inode: InodeLike } {
		const path = '/' + this.next++;
		return { path, inode: this.commitNewSync(path, { mode: S_IFIFO | 0o600, uid: 0, gid: 0 }, new Uint8Array()) };
	}
}

export const pipefs = new PipeFS();

/** The pipes that are open, by the file that they are */
const pipes = new WeakMap<VNode, Pipe>();

type PipeEnd = keyof Pipe['open'];

/** The ends that a file opened with `flags` is */
function ends_of(flags: number): PipeEnd[] {
	if (flags & O_RDWR) return ['read', 'write'];
	return flags & O_WRONLY ? ['write'] : ['read'];
}

const pipe_ops: FileOperations<Pipe> = {
	stream: true,
	open({ private_data: pipe, flags }) {
		for (const end of ends_of(flags)) {
			pipe.open[end]++;
			pipe.opened[end]++;
		}
		pipe.wait.wake_up();
	},
	release({ private_data: pipe, path, flags }) {
		for (const end of ends_of(flags)) pipe.open[end]--;
		pipe.wait.wake_up();
		if (!pipe.name && !pipe.open.read && !pipe.open.write) pipefs.unlinkSync(path);
	},
	read({ private_data: pipe }, buffer, start, end) {
		const into = buffer.subarray(0, end - start);
		if (into.byteLength && !pipe.readable && pipe.open.write) throw withErrno('EAGAIN');
		return pipe.take(into);
	},
	write({ private_data: pipe }, buffer) {
		// Nothing left to read it, so the write is pointless and Linux says so rather than buffering
		if (!pipe.open.read) throw withErrno('EPIPE');
		if (buffer.byteLength && !pipe.writable) throw withErrno('EAGAIN');
		return pipe.put(buffer);
	},
	poll({ private_data: pipe, flags }) {
		let mask = 0;
		for (const end of ends_of(flags)) {
			if (end == 'read') mask |= (pipe.readable ? EPOLLIN : 0) | (pipe.open.write ? 0 : EPOLLHUP);
			else mask |= (pipe.writable ? EPOLLOUT : 0) | (pipe.open.read ? 0 : EPOLLERR);
		}
		return mask;
	},
	poll_wait: ({ private_data: pipe }) => pipe.wait,
};

/** Open an end of the pipe that a file is, which takes over the reference to the file */
function open_pipe($: FSContext, path: string, internal_path: string, vnode: VNode, flags: number): { handle: DeviceHandle; pipe: Pipe } {
	const pipe = pipes.getOrInsertComputed(vnode, () => new Pipe(vnode.fs === pipefs ? undefined : path));
	const file = new OpenDeviceFile(pipe_ops, internal_path, vnode.inode, { major: 0, minor: 0 }, flags);
	file.private_data = pipe;
	void file.open();
	return { pipe, handle: new DeviceHandle($, path, internal_path, flags, vnode, file) };
}

/** Open the same pipe as a descriptor again, i.e. what opening `/proc/<pid>/fd/<fd>` does */
export function reopen_pipe($: FSContext, { fs, path, internalPath, inode }: Handle, flags: number): DeviceHandle {
	return open_pipe($, path, internalPath, cacheOf(fs).ref(internalPath, inode), flags).handle;
}

/**
 * Open a named pipe, i.e. `fifo_open`.
 * This takes over the reference that `opened` has to the file.
 * @returns what to wait for, which is something opening the other end
 * @throws ENXIO when nothing would read what is written, for a file that can't wait
 */
export function open_fifo($: FSContext, opened: Handle): OpenedFile {
	const { flag, vnode } = opened;
	const [end, both] = ends_of(flag);
	const other = end == 'read' ? 'write' : 'read';

	if (end == 'write' && flag & O_NONBLOCK && !pipes.get(vnode)?.open.read) throw withErrno('ENXIO');

	const { handle, pipe } = open_pipe($, opened.path, opened.internalPath, vnode, flag);
	const before = pipe.opened[other];
	if (both || flag & O_NONBLOCK || pipe.open[other]) return { handle };

	return { handle, opening: wait_event(pipe.wait, () => pipe.opened[other] != before) };
}

/**
 * Make a pipe.
 * @param flags what both descriptors are opened with, e.g. `O_NONBLOCK`
 * @returns the read end and then the write end, the way `pipe` fills in its array
 */
export function create_pipe($: FSContext, flags: number = 0): [read: number, write: number] {
	const { path, inode } = pipefs.create();
	const open_end = (flag: number): number =>
		toFD(open_pipe($, `pipe:[${inode.ino}]`, path, cacheOf(pipefs).ref(path, inode), flag | flags).handle, $);
	return [open_end(O_RDONLY), open_end(O_WRONLY)];
}
