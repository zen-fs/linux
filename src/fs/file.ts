// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FSContext, Mount, InodeLike } from '@zenfs/core';
import { InodeFlags } from '@zenfs/core';
import { O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import type { IoctlContext } from '@zenfs/core/internal/ioctl';
import { Handle } from '@zenfs/core/vfs/file';
import type { VNode } from '@zenfs/core/vfs/vnode';
import { O_PATH } from '@zenfs/linux/uapi/abi';
import { find_ioctl } from '@zenfs/linux/uapi/ioctl';
import { UV, withErrno } from 'kerium';
import { err } from 'kerium/log';
import type { DevT } from '../device.js';
import type { Process } from '../process.js';
import { finish_nowait } from '../wait.js';
import type { DeviceFile, DeviceIoctl, FileOperations } from './devtmpfs.js';

/** Where a file was opened, i.e. `f_path` */
export interface FileLocation {
	readonly context: FSContext;
	/** From the root of the context */
	readonly path: string;
	readonly mount: Mount;
}

/**
 * A device file that has been opened, i.e. `struct file`.
 * The synchronous methods fail with EAGAIN while the driver is still opening the file.
 */
export class OpenDeviceFile implements DeviceFile {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	public private_data: any;

	/** Set while the driver is opening the file */
	public opening?: Promise<void>;

	/** What to call when the file is closed, which is how everything that waits for it stops */
	public readonly closing = new Set<() => void>();

	protected opened: boolean = false;

	public constructor(
		public ops: FileOperations,
		public readonly path: string,
		public inode: InodeLike,
		public readonly devt: DevT,
		/** `F_SETFL` changes this */
		public flags: number = O_RDWR,
		public readonly shared: boolean = false,
		public readonly location?: FileLocation
	) {}

	/** @returns nothing when the file is already open */
	public open(): Promise<void> | undefined {
		const opening = this.ops.open?.(this);

		if (!(opening instanceof Promise)) {
			this.opened = true;
			return;
		}

		this.opening = opening.then(() => void (this.opened = true)).finally(() => (this.opening = undefined));
		return this.opening;
	}

	/**
	 * Let go of the file. This does nothing for one that isn't open.
	 * Like on Linux, nobody can do anything about a release that fails, so it is only logged.
	 */
	public release(): Promise<void> | undefined {
		if (this.opening) {
			return this.opening.then(
				() => this.release(),
				() => {}
			);
		}

		if (!this.opened) return;
		this.opened = false;
		for (const closed of [...this.closing]) closed();

		const failed = (error: unknown): void => void err(`${this.path}: failed to release: ${String(error)}`);

		try {
			const released = this.ops.release?.(this);
			if (released instanceof Promise) return released.catch(failed);
		} catch (error) {
			failed(error);
		}
	}

	protected assert_open(): void {
		if (this.opening) throw withErrno('EAGAIN');
	}

	/** Keep the file from being released for not being used, which only happens to the shared file */
	public use(): Disposable | undefined {
		return undefined;
	}

	public readSync(buffer: Uint8Array, start: number, end: number): number {
		this.assert_open();
		if (!this.ops.read) throw withErrno('EINVAL');
		return finish_nowait(this.ops.read(this, buffer, start, end, true)) ?? end - start;
	}

	public async read(buffer: Uint8Array, start: number, end: number, proc?: Process): Promise<number> {
		await this.opening;
		if (!this.ops.read) throw withErrno('EINVAL');
		return (await this.ops.read(this, buffer, start, end, false, proc)) ?? end - start;
	}

	public writeSync(data: Uint8Array, offset: number): number {
		this.assert_open();
		if (!this.ops.write) throw withErrno('EINVAL');
		return finish_nowait(this.ops.write(this, data, offset, true)) ?? data.byteLength;
	}

	public async write(data: Uint8Array, offset: number, proc?: Process): Promise<number> {
		await this.opening;
		if (!this.ops.write) throw withErrno('EINVAL');
		return (await this.ops.write(this, data, offset, false, proc)) ?? data.byteLength;
	}

	public async sync(): Promise<void> {
		await this.opening;
		await this.ops.sync?.(this, false);
	}

	/** @returns nothing when the driver doesn't have the command */
	public find_ioctl(command: number): DeviceIoctl | undefined {
		return find_ioctl(this.ops.ioctl, command) ?? this.ops.other_ioctl;
	}

	public ioctlSync(op: DeviceIoctl, context: IoctlContext, command: number, args: unknown[]): unknown {
		this.assert_open();
		return finish_nowait<unknown>(op({ ...context, command, nowait: true }, this, ...args));
	}

	public async ioctl(op: DeviceIoctl, context: IoctlContext & { process?: Process }, command: number, args: unknown[]): Promise<unknown> {
		await this.opening;
		return await op({ ...context, command, nowait: false }, this, ...args);
	}
}

/** How long the shared file of a device stays open without being used, in milliseconds */
export const shared_file_timeout = 5000;

/**
 * The file that calls which don't go through a syscall share.
 * Nothing closes it, so it is released once it hasn't been used for `shared_file_timeout`.
 * The synchronous methods fail with EAGAIN while the driver is still releasing the file.
 */
export class SharedDeviceFile extends OpenDeviceFile {
	/** Set while the driver is releasing the file. It can't be used again after that. */
	public releasing?: Promise<void>;

	/** How many operations are running, including opening the file */
	protected running: number = 0;

	/** When the last operation finished, in milliseconds */
	protected last_used: number = 0;

	protected timer?: ReturnType<typeof setTimeout>;

	public constructor(
		ops: FileOperations,
		path: string,
		inode: InodeLike,
		devt: DevT,
		/** Called when the file is released, before anything waiting on `releasing` continues */
		protected readonly released: () => void
	) {
		super(ops, path, inode, devt, O_RDWR, true);
	}

	public override open(): Promise<void> | undefined {
		const opening = super.open();
		if (!opening) return;

		const using = this.use();
		const done = (): void => using[Symbol.dispose]();
		opening.then(done, done);
		return opening;
	}

	public override use(): Disposable {
		this.running++;

		return {
			[Symbol.dispose]: () => {
				this.running--;
				this.last_used = Date.now();
				if (!this.running && this.opened && !this.timer) this.release_after(shared_file_timeout);
			},
		};
	}

	protected release_after(delay: number): void {
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (this.running) return;

			const left = this.last_used + shared_file_timeout - Date.now();
			if (left > 0) this.release_after(left);
			else void this.release();
		}, delay);

		// This can't keep Node running, and browsers have no such thing
		(this.timer as { unref?(): void }).unref?.();
	}

	public override release(): Promise<void> | undefined {
		clearTimeout(this.timer);
		this.timer = undefined;
		if (this.releasing) return this.releasing;
		if (this.opening) return super.release();

		const releasing = super.release();
		if (releasing) this.releasing = releasing.then(this.released);
		else this.released();
		return this.releasing;
	}

	protected override assert_open(): void {
		super.assert_open();
		if (this.releasing) throw withErrno('EAGAIN');
	}
}

/** The open file of a descriptor, including one that is only for the path of a file. @throws EBADF when there isn't one */
export function fget_raw({ descriptors }: FSContext, fd: number): Handle {
	const handle = descriptors.get(fd);
	if (!handle) throw withErrno('EBADF');
	return handle;
}

/** The open file of a descriptor. @throws EBADF when there isn't one, or when it is only for the path of a file */
export function fget(context: FSContext, fd: number): Handle {
	const handle = fget_raw(context, fd);
	if (handle.flag & O_PATH) throw withErrno('EBADF');
	return handle;
}

function view_of(buffer: ArrayBufferView, offset: number, length: number): Uint8Array {
	return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).subarray(offset, offset + length);
}

/**
 * A descriptor's handle on a device, which goes to the driver with an open file of its own.
 * The file is released along with the last reference to the handle.
 */
export class DeviceHandle extends Handle {
	/** Settles once a driver that releases the file asynchronously is done */
	public released?: Promise<void>;

	public constructor(
		context: FSContext,
		path: string,
		internalPath: string,
		flag: number,
		vnode: VNode,
		public readonly file: OpenDeviceFile,
		mount?: Mount
	) {
		super(context, path, internalPath, flag, vnode, mount);
	}

	protected override disposeSync(force?: boolean): void {
		super.disposeSync(force);
		this.released = this.file.release();
	}

	protected override dispose(force?: boolean): void {
		super.dispose(force);
		this.released = this.file.release();
	}

	/** @throws EBADF when the handle is closed or wasn't opened for reading */
	public assert_readable(): void {
		if (this.closed || this.flag & O_WRONLY) throw UV('EBADF', 'read', this.path);
	}

	/** @throws EBADF when the handle is closed or wasn't opened for writing */
	public assert_writable(): void {
		if (this.closed || !(this.flag & (O_WRONLY | O_RDWR))) throw UV('EBADF', 'write', this.path);
		this.assertWritable('write', true);
		if (this.inode.flags! & InodeFlags.Immutable) throw UV('EPERM', 'write', this.path);
	}

	/** Update the position and times after a read */
	protected did_read(end: number, positioned: boolean): void {
		if (!positioned) this._position = end;
		if (this.inode.flags! & InodeFlags.NoAtime || this.fs.attributes.has('no_atime')) return;
		this.inode.atimeMs = Date.now();
		this.vnode.metadataDirty = true;
	}

	/** Update the position and times after a write */
	protected did_write(end: number, positioned: boolean): void {
		if (!positioned) this._position = end;
		this.inode.mtimeMs = this.inode.ctimeMs = Date.now();
		this.vnode.metadataDirty = true;
	}

	public override readSync(
		buffer: ArrayBufferView,
		offset: number = 0,
		length: number = buffer.byteLength - offset,
		position?: number | null
	): number {
		this.assert_readable();
		const start = position ?? this._position;
		const count = this.file.readSync(view_of(buffer, offset, length), start, start + length);
		this.did_read(start + count, position != null);
		return count;
	}

	public override async read(
		buffer: ArrayBufferView,
		offset: number = 0,
		length: number = buffer.byteLength - offset,
		position?: number | null,
		proc?: Process
	): Promise<number> {
		this.assert_readable();
		const start = position ?? this._position;
		const count = await this.file.read(view_of(buffer, offset, length), start, start + length, proc);
		this.did_read(start + count, position != null);
		return count;
	}

	public override writeSync(buffer: Uint8Array, offset: number = 0, length: number = buffer.byteLength - offset, position?: number | null): number {
		this.assert_writable();
		const start = position ?? this.position;
		const count = this.file.writeSync(buffer.subarray(offset, offset + length), start);
		this.did_write(start + count, position != null);
		return count;
	}

	public override async write(
		buffer: Uint8Array,
		offset: number = 0,
		length: number = buffer.byteLength - offset,
		position?: number | null,
		proc?: Process
	): Promise<number> {
		this.assert_writable();
		const start = position ?? this.position;
		const count = await this.file.write(buffer.subarray(offset, offset + length), start, proc);
		this.did_write(start + count, position != null);
		return count;
	}

	/**
	 * Have the driver finish what it was given, i.e. `f_op->fsync`.
	 * `sync` only does the inode, since closing a file calls it too.
	 */
	public async fsync(): Promise<void> {
		await this.sync();
		await this.file.sync();
	}
}
