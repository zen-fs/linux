// SPDX-License-Identifier: LGPL-3.0-or-later
import type { InodeLike } from '@zenfs/core';
import { InMemoryStore, InodeFlags, isBlockDevice, isCharacterDevice, StoreFS } from '@zenfs/core';
import { S_IFBLK, S_IFCHR, S_IFDIR } from '@zenfs/core/constants';
import type { IoctlContext } from '@zenfs/core/internal/ioctl';
import { dirname } from '@zenfs/core/path';
import { Mask } from '@zenfs/linux/uapi/inotify';
import { withErrno } from 'kerium';
import { warn } from 'kerium/log';
import type { Device, DevT } from '../device.js';
import { fromDev, is_block_dev, toDev } from '../device.js';
import type { Process } from '../process.js';
import type { WaitQueue } from '../wait.js';
import * as block_dev from './block_dev.js';
import * as char_dev from './char_dev.js';
import type { FileLocation } from './file.js';
import { DeviceHandle, OpenDeviceFile, SharedDeviceFile } from './file.js';
import { notify_entry, notify_removed } from './notify.js';
import { is_octal, is_text, register_filesystem, single_filesystem } from './filesystems.js';

/**
 * An open file a device driver is operating on, i.e. `struct file`.
 *
 * Descriptors that share an open file share one of these.
 * File system calls that don't go through a syscall share one for the whole kernel.
 * That one is released when it hasn't been used for a few seconds, and opened again by the next call.
 * Whatever a driver keeps with it is lost then, such as interfaces that were claimed or input that wasn't read.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface DeviceFile<PrivateData = any> {
	/** The path of the file, relative to the root of the file system it is on */
	readonly path: string;
	readonly inode: InodeLike;
	/** The device number of the node, i.e. `inode.rdev` */
	readonly devt: DevT;
	/** The `O_*` flags of the file. Some can change while it is open, like `O_NONBLOCK`. */
	readonly flags: number;
	/** Where the file was opened, which only files of descriptors know */
	readonly location?: FileLocation;
	/** Whether this is the file that calls which don't go through a syscall share. Those don't say what they opened it for. */
	readonly shared: boolean;
	/** Whatever the driver wants to keep with the file. Set this in `open`. */
	private_data: PrivateData;
	/** What operates on the file. `open` can change this, like `replace_fops`. */
	ops: FileOperations<PrivateData>;
}

export interface DeviceIoctlContext extends IoctlContext {
	/** The command being run, for operations that handle more than one size of it */
	readonly command: number;
	/** Whether the caller can't wait @see FileOperations */
	readonly nowait: boolean;
	/** The process making the call, i.e. `current`. There is none when it isn't a syscall. */
	readonly process?: Process;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type DeviceIoctl<PrivateData = any> = (context: DeviceIoctlContext, file: DeviceFile<PrivateData>, ...args: any[]) => any;

/** Memory of a program that is mapped to a device, i.e. `struct vm_area_struct` */
export interface DeviceMapping {
	/** The memory itself, which is zeroed at first. The program sees every change to it, and the other way around. */
	readonly memory: Uint8Array;
	/** What part of the device is mapped, in bytes. Drivers can give this any meaning. */
	readonly offset: number;
	/** Whether changes are for the device and not only for the program, i.e. `VM_SHARED` */
	readonly shared: boolean;
}

/**
 * The operations a device driver provides, like Linux's `struct file_operations`.
 *
 * Operations that take a while can return a promise.
 * The `proc` that makes the call is there for what depends on it, and is missing for calls that aren't syscalls.
 * With `nowait` set the caller can't wait for one, i.e. `IOCB_NOWAIT`:
 * the operation has to finish right away, or throw `ENOTSUP` before it has done anything.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface FileOperations<PrivateData = any> {
	/** The file isn't released if this fails */
	open?: (file: DeviceFile<PrivateData>) => void | Promise<void>;
	/** Called once, after the last reference to the file is gone */
	release?: (file: DeviceFile<PrivateData>) => void | Promise<void>;
	/** @returns how many bytes were read, or nothing if it was all of them */
	read?: (
		file: DeviceFile<PrivateData>,
		buffer: Uint8Array,
		start: number,
		end: number,
		nowait: boolean,
		proc?: Process
	) => number | void | Promise<number | void>;
	/** @returns how many bytes were written, or nothing if it was all of them */
	write?: (
		file: DeviceFile<PrivateData>,
		buffer: Uint8Array,
		offset: number,
		nowait: boolean,
		proc?: Process
	) => number | void | Promise<number | void>;
	/** Set for devices without positions, where seeking fails with `ESPIPE`, i.e. `stream_open` */
	stream?: boolean;
	/** Called before a process reads or writes, for terminals to stop the ones in the background */
	job_control?: (file: DeviceFile<PrivateData>, proc: Process, writing: boolean) => void;
	sync?: (file: DeviceFile<PrivateData>, nowait: boolean) => void | Promise<void>;
	/**
	 * What the device is ready for right now as `EPOLL*`, i.e. the mask `f_op->poll` gives back.
	 * Without this a device is always taken to be ready.
	 * @param events what the caller is waiting for, i.e. `poll_requested_events`
	 */
	poll?: (file: DeviceFile<PrivateData>, events: number, proc?: Process) => number;
	/**
	 * What to sleep on until that changes, i.e. the queue `poll_wait` registers on.
	 * A device with one is a device a read can block on.
	 */
	poll_wait?: (file: DeviceFile<PrivateData>, proc?: Process) => WaitQueue | undefined;
	/**
	 * Whether a read of `count` bytes can go ahead, for devices where that isn't the same as `EPOLLIN`.
	 * This takes care of `O_NONBLOCK` itself.
	 */
	read_ready?: (file: DeviceFile<PrivateData>, count: number, proc?: Process) => boolean;
	/** Whether a write of `data` can go ahead, for devices where that isn't the same as `EPOLLOUT` */
	write_ready?: (file: DeviceFile<PrivateData>, data: Uint8Array) => boolean;
	/**
	 * Use part of the memory of a program for the device, i.e. `f_op->mmap` along with `get_unmapped_area`.
	 * Memory that the device already has can't be mapped, so this has to work with what it is given for as long as the mapping is there.
	 * @returns what to call once the mapping is gone, i.e. `vm_ops->close`
	 */
	mmap?: (file: DeviceFile<PrivateData>, area: DeviceMapping) => void | (() => void);
	/** Lines for `/proc/<pid>/fdinfo` that are only there for this kind of file */
	show_fdinfo?: (file: DeviceFile<PrivateData>) => string;
	/** By command. One with a size of 0 handles every size of it, see `_IOC` in `uapi/ioctl`. */
	ioctl?: Record<number, DeviceIoctl<PrivateData>>;
	/** Called for commands that `ioctl` doesn't have, which fail with `ENOTTY` without this */
	other_ioctl?: DeviceIoctl<PrivateData>;
}

/** There is something to read, i.e. `EPOLLIN` */
export const EPOLLIN = 0x001;

/** There is something urgent to read, i.e. `EPOLLPRI` */
export const EPOLLPRI = 0x002;

/** A write would not block, i.e. `EPOLLOUT` */
export const EPOLLOUT = 0x004;

/** The device failed, i.e. `EPOLLERR`. This is always polled for. */
export const EPOLLERR = 0x008;

/** The device is gone, i.e. `EPOLLHUP`. This is always polled for. */
export const EPOLLHUP = 0x010;

/** The other end won't send anything else, i.e. `EPOLLRDHUP` */
export const EPOLLRDHUP = 0x2000;

/** The files direct file system calls go through, by device number */
const kernel_files = { char: new Map<number, SharedDeviceFile>(), block: new Map<number, SharedDeviceFile>() };

/**
 * Release the files the kernel has open on a range of device numbers.
 * @internal
 */
export function release_kernel_files(type: keyof typeof kernel_files, devt: DevT, count: number = 1): void {
	const files = kernel_files[type];
	const first = toDev(devt);

	for (const [dev, file] of files) {
		if (dev < first || dev >= first + count) continue;
		files.delete(dev);
		void file.release();
	}
}

/** @throws ENXIO when nothing has claimed the node's device number */
function operations_of(inode: InodeLike): FileOperations {
	const devt = fromDev(inode.rdev);
	const device = isCharacterDevice(inode) ? char_dev.lookup(devt) : block_dev.lookup(devt);
	if (!device) throw withErrno('ENXIO');
	return device.ops;
}

/**
 * Make a file for a device node, which can be on any file system. The file still has to be opened.
 * @param path relative to the root of the file system
 * @throws ENXIO when nothing has claimed the node's device number
 * @internal
 */
export function device_file(path: string, inode: InodeLike, flags: number, location: FileLocation): OpenDeviceFile {
	return new OpenDeviceFile(operations_of(inode), path, inode, fromDev(inode.rdev), flags, false, location);
}

/**
 * The devtmpfs nodes are created in, like Linux's `mnt`.
 */
export let devtmpfs: DevTmpFS | undefined;

/**
 * Devices that should have a node.
 */
export const device_nodes = new Set<Device>();

/**
 * A temporary file system that manages and interfaces with devices
 */
export class DevTmpFS extends StoreFS<InMemoryStore> {
	public constructor() {
		// Please don't store your temporary files in /dev.
		// If you do, you'll have up to 16 MiB
		const store = new InMemoryStore(0x1000000, 'devtmpfs');
		Object.assign(store, { name: 'devtmpfs' });
		super(store);
	}

	public async ready(): Promise<void> {
		await super.ready();
		this._mount();
	}

	public readySync(): void {
		super.readySync();
		this._mount();
	}

	/** Take over as *the* devtmpfs and create nodes for devices registered before we existed */
	protected _mount(): void {
		if (devtmpfs && devtmpfs !== this) throw withErrno('EPERM', 'devtmpfs already exists');
		devtmpfs = this;
		this.touchSync('/', { mode: S_IFDIR | 0o755 });
		for (const device of device_nodes) this.create_node(device);
	}

	/**
	 * Create a device node, like `mknod`.
	 * @param rdev The device number
	 */
	public mknodSync(path: string, mode: number, rdev: number): InodeLike {
		if (!(mode & S_IFCHR) && !(mode & S_IFBLK)) throw withErrno('EINVAL');
		return this.commitNewSync(path, { mode, rdev, uid: 0, gid: 0, flags: InodeFlags.Private }, new Uint8Array());
	}

	/** `mkdir -p` for the parents of a node in a subdirectory */
	protected _create_path(path: string): void {
		const parts = path.split('/').filter(p => p);

		for (let i = 0, dir = ''; i < parts.length; i++) {
			dir += '/' + parts[i];
			if (!this.existsSync(dir)) this.mkdirSync(dir, { mode: 0o755, uid: 0, gid: 0 });
		}
	}

	/** Remove the directories a node was in, as long as they are empty */
	protected _delete_path(path: string): void {
		for (let dir = path; dir != '/'; dir = dirname(dir)) {
			if (this.readdirSync(dir).length) return;
			this.rmdirSync(dir);
		}
	}

	/**
	 * @internal
	 */
	public create_node(device: Device): void {
		if (!device.dev_t) return;

		const { name, mode } = device.dev_node();
		const path = '/' + name;

		this._create_path(dirname(path));
		this.mknodSync(path, (mode || 0o600) | (is_block_dev(device) ? S_IFBLK : S_IFCHR), toDev(device.dev_t));
		notify_entry(this, path, Mask.Create);
	}

	/**
	 * Only remove a node if it is one we created and it still refers to this device,
	 * so a node someone replaced is left alone. This is Linux's `dev_mynode`.
	 * @internal
	 */
	public delete_node(device: Device): void {
		if (!device.dev_t) return;

		const path = '/' + device.dev_node().name;

		let inode: InodeLike;
		try {
			inode = this.statSync(path);
		} catch {
			return;
		}

		if (!(inode.flags! & InodeFlags.Private)) return;
		if (is_block_dev(device) ? !isBlockDevice(inode) : !isCharacterDevice(inode)) return;
		if (inode.rdev != toDev(device.dev_t)) return;

		this.unlinkSync(path);
		notify_removed(this, inode);
		notify_entry(this, path, Mask.Delete);
		if (path.lastIndexOf('/') > 0) this._delete_path(dirname(path));
	}

	/**
	 * The file the kernel has open on the node at `path`, if it is a device node.
	 * This opens it when it isn't, which can still be going on when this returns. It can also still be releasing.
	 */
	protected kernel_file(path: string, inode: InodeLike = this.statSync(path)): SharedDeviceFile | undefined {
		if (!isBlockDevice(inode) && !isCharacterDevice(inode)) return;

		const files = kernel_files[isBlockDevice(inode) ? 'block' : 'char'];
		const existing = files.get(inode.rdev);
		if (existing) {
			existing.inode = inode;
			return existing;
		}

		const file = new SharedDeviceFile(operations_of(inode), path, inode, fromDev(inode.rdev), () => {
			if (files.get(inode.rdev) === file) files.delete(inode.rdev);
		});

		// Nothing is kept when this throws, so the next use tries again
		const opening = file.open();
		files.set(inode.rdev, file);

		opening?.catch(error => {
			if (files.get(inode.rdev) === file) files.delete(inode.rdev);
			warn(`${path}: failed to open: ${String(error)}`);
		});

		return file;
	}

	/** Like `kernel_file`, but opens a file that is releasing again after it is done */
	protected async usable_kernel_file(path: string, inode?: InodeLike): Promise<SharedDeviceFile | undefined> {
		while (true) {
			const file = this.kernel_file(path, inode);
			if (!file?.releasing) return file;
			await file.releasing;
		}
	}

	public readSync(path: string, buffer: Uint8Array, start: number, end: number): number {
		const file = this.kernel_file(path);
		using _ = file?.use();
		return file ? file.readSync(buffer, start, end) : super.readSync(path, buffer, start, end);
	}

	public async read(path: string, buffer: Uint8Array, start: number, end: number): Promise<number> {
		const file = await this.usable_kernel_file(path);
		using _ = file?.use();
		return file ? await file.read(buffer, start, end) : await super.read(path, buffer, start, end);
	}

	public writeSync(path: string, buffer: Uint8Array, offset: number): number {
		const file = this.kernel_file(path);
		using _ = file?.use();
		return file ? file.writeSync(buffer, offset) : super.writeSync(path, buffer, offset);
	}

	public async write(path: string, buffer: Uint8Array, offset: number): Promise<number> {
		const file = await this.usable_kernel_file(path);
		using _ = file?.use();
		return file ? await file.write(buffer, offset) : await super.write(path, buffer, offset);
	}

	public ioctlSync(context: IoctlContext, command: number, ...args: unknown[]): unknown {
		// A descriptor that has a file of its own is what the ioctl is for
		const file = context.file instanceof DeviceHandle ? context.file.file : this.kernel_file(context.path, context.inode);
		using _ = file?.use();
		const op = file?.find_ioctl(command);
		return file && op ? file.ioctlSync(op, context, command, args) : super.ioctlSync(context, command, ...args);
	}

	public async ioctl(context: IoctlContext, command: number, ...args: unknown[]): Promise<unknown> {
		const file = context.file instanceof DeviceHandle ? context.file.file : await this.usable_kernel_file(context.path, context.inode);
		using _ = file?.use();
		const op = file?.find_ioctl(command);
		return file && op ? await file.ioctl(op, context, command, args) : await super.ioctl(context, command, ...args);
	}
}

register_filesystem(single_filesystem('devtmpfs', () => new DevTmpFS(), { mode: is_octal, size: is_text, nr_inodes: is_text }));
