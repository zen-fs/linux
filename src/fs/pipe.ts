// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FSContext, InodeLike } from '@zenfs/core';
import { InMemoryStore, StoreFS } from '@zenfs/core';
import { O_RDONLY, O_WRONLY, S_IFIFO } from '@zenfs/core/constants';
import { toFD } from '@zenfs/core/vfs/file';
import { cacheOf } from '@zenfs/core/vfs/vcache';
import { withErrno } from 'kerium';
import { WaitQueue } from '../wait.js';
import type { FileOperations } from './devtmpfs.js';
import { EPOLLIN, EPOLLOUT } from './devtmpfs.js';
import { DeviceHandle, OpenDeviceFile } from './file.js';

/** How much a pipe holds before a write has to wait. Linux's default is sixteen pages. */
export const pipeCapacity = 65536;

/** One pipe, i.e. `struct pipe_inode_info` */
class Pipe {
	/** What has been written and not yet read */
	protected buffer = new Uint8Array(0);

	/** Whatever is sleeping on the pipe, at either end */
	public readonly wait = new WaitQueue();

	/** Whether each end is still open, i.e. `readers` and `writers` */
	public readonly open = { read: true, write: true };

	public constructor(public readonly id: number) {}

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

/** The read end of pipe 3 is `/3.r` and the write end `/3.w`, so the two ends are separate files */
function path_of(id: number, write: boolean): string {
	return `/${id}.${write ? 'w' : 'r'}`;
}

/**
 * The file system pipes live on, which is never mounted.
 * There is one, the way there is one `pipe_mnt`.
 */
export class PipeFS extends StoreFS<InMemoryStore> {
	protected next = 1;

	public constructor() {
		const store = new InMemoryStore(0x1000000, 'pipefs');
		Object.assign(store, { name: 'pipefs' });
		super(store);
		this.readySync();
	}

	/** Make a pipe and the two files that are its ends */
	public create(): { pipe: Pipe; read: InodeLike; write: InodeLike } {
		const pipe = new Pipe(this.next++);

		const mode = S_IFIFO | 0o600;
		return {
			pipe,
			read: this.createFileSync(path_of(pipe.id, false), { mode, uid: 0, gid: 0 }),
			write: this.createFileSync(path_of(pipe.id, true), { mode, uid: 0, gid: 0 }),
		};
	}
}

export const pipefs = new PipeFS();

/** Close one end, letting whatever is sleeping at the other know */
function release_end(pipe: Pipe, write: boolean): void {
	pipe.open[write ? 'write' : 'read'] = false;
	pipefs.unlinkSync(path_of(pipe.id, write));
	pipe.wait.wake_up();
}

const read_ops: FileOperations<Pipe> = {
	stream: true,
	read({ private_data: pipe }, buffer, start, end) {
		const into = buffer.subarray(0, end - start);
		if (into.byteLength && !pipe.readable && pipe.open.write) throw withErrno('EAGAIN');
		return pipe.take(into);
	},
	poll: ({ private_data: pipe }) => (pipe.readable || !pipe.open.write ? EPOLLIN : 0),
	poll_wait: ({ private_data: pipe }) => pipe.wait,
	release: ({ private_data: pipe }) => release_end(pipe, false),
};

const write_ops: FileOperations<Pipe> = {
	stream: true,
	write({ private_data: pipe }, buffer) {
		// Nothing left to read it, so the write is pointless and Linux says so rather than buffering
		if (!pipe.open.read) throw withErrno('EPIPE');
		if (buffer.byteLength && !pipe.writable) throw withErrno('EAGAIN');
		return pipe.put(buffer);
	},
	poll: ({ private_data: pipe }) => (pipe.writable || !pipe.open.read ? EPOLLOUT : 0),
	poll_wait: ({ private_data: pipe }) => pipe.wait,
	release: ({ private_data: pipe }) => release_end(pipe, true),
};

/**
 * Make a pipe.
 * @param flags what both descriptors are opened with, e.g. `O_NONBLOCK`
 * @returns the read end and then the write end, the way `pipe` fills in its array
 */
export function create_pipe($: FSContext, flags: number = 0): [read: number, write: number] {
	const { pipe, read, write } = pipefs.create();

	function open_end(ops: FileOperations<Pipe>, inode: InodeLike, is_write: boolean): number {
		const path = path_of(pipe.id, is_write);
		const flag = (is_write ? O_WRONLY : O_RDONLY) | flags;

		const file = new OpenDeviceFile(ops, path, inode, { major: 0, minor: pipe.id }, flag);
		file.private_data = pipe;
		void file.open();

		return toFD(new DeviceHandle($, `pipe:[${pipe.id}]`, path, flag, cacheOf(pipefs).ref(path, inode), file), $);
	}

	return [open_end(read_ops, read, false), open_end(write_ops, write, true)];
}
