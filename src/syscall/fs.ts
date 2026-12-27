// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FileSystem, FSContext, InodeLike, Mount } from '@zenfs/core';
import { fs } from '@zenfs/core';
import {
	O_CREAT,
	O_DIRECTORY,
	O_EXCL,
	O_NOFOLLOW,
	O_NONBLOCK,
	O_RDWR,
	O_TRUNC,
	O_WRONLY,
	S_IFBLK,
	S_IFCHR,
	S_IFDIR,
	S_IFIFO,
	S_IFMT,
	S_IFREG,
	S_IFSOCK,
} from '@zenfs/core/constants';
import { isCharacterDevice, isDirectory, isFIFO, isFile, isSymbolicLink } from '@zenfs/core/internal/inode';
import { dirname, isAbsolute } from '@zenfs/core/path';
import type { StatsFs } from '@zenfs/core/node/stats';
import type { Handle } from '@zenfs/core/vfs/file';
import { _statfs, chroot, flush } from '@zenfs/core/vfs/shared';
import { ioctl as ioctlAsync } from '@zenfs/core/vfs/ioctl';
import * as vfs from '@zenfs/core/vfs/sync';
import * as xattr from '@zenfs/core/vfs/xattr';
import type { StatFsFields } from '@zenfs/linux/uapi/abi';
import {
	AT_FDCWD,
	capabilityXattr,
	CloseRangeFlag,
	FallocateFlag,
	FcntlCommand,
	Ioctl,
	O_CLOEXEC,
	O_PATH,
	RenameFlag,
	ResolveFlag,
	ResourceLimit,
	Stat,
	StatFs,
	Whence,
	write_dirents,
} from '@zenfs/linux/uapi/abi';
import { _IOC_SIZE, ioctl_layout, ioctl_size } from '@zenfs/linux/uapi/ioctl';
import { Mask } from '@zenfs/linux/uapi/inotify';
import { withErrno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import { Cap, require_capable } from '../capability.js';
import { decode_dev, encode_dev, fromDev, toDev } from '../device.js';
import { EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLOUT } from '../fs/devtmpfs.js';
import type { OpenDeviceFile } from '../fs/file.js';
import { fcntl, fcntl_lock, fd_install, flags_of } from '../fs/fcntl.js';
import { flock } from '../fs/locks.js';
import { DeviceHandle, fget, fget_raw } from '../fs/file.js';
import { AnsweredError } from '../fs/ioctl.js';
import type { KFSDir, KFSFile, KFSLink } from '../fs/kernfs.js';
import { KernelFS } from '../fs/kernfs.js';
import { fsconfig, fsopen, fspick } from '../fs/fs_context.js';
import {
	do_mount,
	do_umount,
	foreign_location,
	fsmount,
	lookup_at,
	mount_setattr,
	move_mount,
	open_tree,
	open_tree_attr,
	pivot_root,
} from '../fs/namespace.js';
import { creating, moving, notify_both, notify_entry, notify_file, notify_inode, notify_path, removing } from '../fs/notify.js';
import { memfd_create } from '../fs/memfd.js';
import { resolve_scoped } from '../fs/namei.js';
import { close_file, linked_handle, open_file, open_path, path_flags, saw_events } from '../fs/open.js';
import { create_pipe } from '../fs/pipe.js';
import { listmount, statmount } from '../fs/statmount.js';
import { get_anon_bdev } from '../fs/super.js';
import { sock_from_file, sock_read, sock_write } from '../net/socket.js';
import { flush_mappings, refresh_mappings } from '../mm/shared.js';
import type { Process } from '../process.js';
import { interruptible, wait_event, wait_event_any, watch_interrupts, watch_thread } from '../wait.js';
import { define_syscall, thread_of } from './table.js';

/** Leave a `struct stat` in the region, which is where `stat` and friends put their answer */
function give_stat(proc: Process, fs: FileSystem, inode: InodeLike): number {
	const { region } = thread_of(proc);
	region.fill(0, 0, Stat.size);

	Object.assign(new Stat(region.buffer, region.byteOffset), {
		dev: get_anon_bdev(fs),
		rdev: encode_dev(fromDev(inode.rdev)),
		blksize: 4096,
		blocks: Math.ceil(inode.size / 512),
		ino: inode.ino,
		nlink: inode.nlink,
		mode: inode.mode,
		uid: inode.uid,
		gid: inode.gid,
		size: inode.size,
		atimeMs: inode.atimeMs,
		mtimeMs: inode.mtimeMs,
		ctimeMs: inode.ctimeMs,
		birthtimeMs: inode.birthtimeMs,
	});

	return thread_of(proc).filled(Stat.size);
}

async function do_open(proc: Process, path: string, flags: number, mode: number): Promise<number> {
	if (flags & O_PATH) return fd_install(proc, open_path(proc.context, path, flags), !!(flags & O_CLOEXEC));

	const interrupted = watch_interrupts(proc);
	const allowDirectory = !(flags & (O_WRONLY | O_RDWR | O_CREAT));

	if (flags & (O_NOFOLLOW | O_DIRECTORY) && !path.endsWith('/')) {
		const linked = flags & O_NOFOLLOW ? undefined : linked_handle(proc.context, path);
		const stats = linked?.inode ?? vfs.resolve(proc.context, path, !!(flags & O_NOFOLLOW)).stats;
		if (stats && flags & O_DIRECTORY && !isDirectory(stats)) throw withErrno('ENOTDIR');
		if (stats && isSymbolicLink(stats)) throw withErrno('ELOOP');
	}

	const created = flags & O_CREAT ? vfs.resolve(proc.context, path) : undefined;
	const { handle, opening } = open_file(proc.context, path, { flag: flags, mode, allowDirectory });
	if (created && !created.stats) notify_entry(created.fs, created.path, Mask.Create);

	try {
		if (opening) await interruptible(opening, proc);
		if (interrupted()) throw withErrno('EINTR');
	} catch (error) {
		handle.closeSync();
		throw error;
	}

	const fd = fd_install(proc, handle, !!(flags & O_CLOEXEC));
	notify_file(handle, Mask.Open);
	if (flags & O_TRUNC) refresh_mappings(handle.vnode, 0, Infinity);
	if (flags & O_TRUNC && (!created || created.stats)) notify_file(handle, Mask.Modify);
	return fd;
}

define_syscall('open', do_open);

/** Every flag there is, i.e. `VALID_OPEN_FLAGS` */
const valid_open_flags = 0o37777703;

const { Beneath, InRoot, NoCrossDevice, NoMagicLinks, NoSymbolicLinks, Cached } = ResolveFlag;

/** Unlike `open`, this doesn't ignore anything that makes no sense, i.e. `build_open_flags` */
define_syscall('openat2', (proc, dirfd, path, flags, mode, resolve) => {
	if (flags > 0xffffffff || flags & ~valid_open_flags) throw withErrno('EINVAL');
	if (resolve & ~(Beneath | InRoot | NoCrossDevice | NoMagicLinks | NoSymbolicLinks | Cached)) throw withErrno('EINVAL');
	if (resolve & Beneath && resolve & InRoot) throw withErrno('EINVAL');
	if (flags & O_CREAT ? mode & ~0o7777 : mode) throw withErrno('EINVAL');
	if (flags & O_PATH && flags & ~path_flags) throw withErrno('EINVAL');

	const ignored = dirfd == AT_FDCWD || (isAbsolute(path) && !(resolve & InRoot));
	const follow = !(flags & O_NOFOLLOW) && (flags & (O_CREAT | O_EXCL)) != (O_CREAT | O_EXCL);
	const open_from = (base: string): Promise<number> => {
		const found = resolve_scoped(proc.context, base, path, resolve, follow || path.endsWith('/'));
		return do_open(proc, path.endsWith('/') ? found + '/' : found, flags, mode);
	};
	return ignored ? open_from('.') : lookup_at(proc.context, fget_raw(proc.context, dirfd), '', open_from);
});

define_syscall('close_range', async (proc, first, last, flags) => {
	const { Unshare, CloseOnExec, Except, OnlyCloseOnExec } = CloseRangeFlag;
	if (flags & ~(Unshare | CloseOnExec | Except | OnlyCloseOnExec) || first > last) throw withErrno('EINVAL');
	if (flags & CloseOnExec && flags & OnlyCloseOnExec) throw withErrno('EINVAL');

	const closing: Promise<void>[] = [];
	for (const fd of [...proc.context.descriptors.keys()]) {
		if ((fd >= first && fd <= last) == !!(flags & Except)) continue;
		if (flags & CloseOnExec) proc.set_close_on_exec(fd, true);
		else if (!(flags & OnlyCloseOnExec) || proc.close_on_exec.has(fd)) closing.push(close_file(proc.context, fd));
	}
	await Promise.allSettled(closing);
});

define_syscall('memfd_create', memfd_create);

define_syscall('close', (proc, fd) => close_file(proc.context, fd));

/**
 * What a device is ready for, i.e. the mask `f_op->poll` gives back.
 * Anything without a `poll` is always ready, since a file always has an answer.
 */
function poll(proc: Process, file: OpenDeviceFile | undefined, events: number): number {
	return file?.ops.poll?.(file, events, proc) ?? EPOLLIN | EPOLLOUT;
}

/** Sleep until a device is ready for one of `events`, the way `n_tty_read` waits on `read_wait` */
async function wait_ready(proc: Process, { file }: DeviceHandle, events: number, can_start?: () => boolean): Promise<void> {
	await file.opening;

	const queue = file.ops.poll_wait?.(file, proc);
	const wanted = (can_start ? 0 : events) | EPOLLERR | EPOLLHUP;
	const ready = (): boolean => !!can_start?.() || !!(poll(proc, file, wanted) & wanted);

	if (!queue || ready()) return;
	if (file.flags & O_NONBLOCK) throw withErrno('EAGAIN');
	await wait_event(queue, ready, proc);
}

function assert_seekable(handle: Handle): void {
	if (handle instanceof DeviceHandle && handle.file.ops.stream) throw withErrno('ESPIPE');
}

/** Whether an operation failed because something else got to the device first, so a blocking caller has to sleep again */
function should_retry({ file }: DeviceHandle, error: unknown): boolean {
	return (error as { code?: string }).code == 'EAGAIN' && !(file.flags & O_NONBLOCK) && !!file.ops.poll_wait;
}

/** Read from a device, going back to sleep when another reader took what this one was woken for */
async function read_device(proc: Process, handle: DeviceHandle, interrupted: () => boolean, buffer: Uint8Array, start?: number): Promise<number> {
	const { file } = handle;
	await file.opening;

	const { read, read_ready } = file.ops;
	if (!read) throw withErrno('EINVAL');
	file.ops.job_control?.(file, proc, false);

	const can_start = read_ready && ((): boolean => read_ready(file, buffer.byteLength, proc));

	while (true) {
		await wait_ready(proc, handle, EPOLLIN, can_start);

		try {
			return await handle.read(buffer, 0, buffer.byteLength, start, proc);
		} catch (error) {
			if (!should_retry(handle, error)) throw error;
		}

		if (interrupted()) throw withErrno('EINTR');
	}
}

/** What each open file showed, so reading the rest of it doesn't make it up again, i.e. the buffer of `struct seq_file` */
const shown = new WeakMap<Handle, Uint8Array>();

/** Read from a file that is made up as it is read, which can take as long as it wants */
async function read_shown(
	proc: Process,
	handle: Handle,
	filesystem: Pick<KernelFS<KFSDir, KFSFile, KFSLink>, 'show'>,
	length: number,
	position?: number
): Promise<Uint8Array> {
	if (handle.flag & O_WRONLY) throw withErrno('EBADF');

	const start = position ?? handle.position;
	const interrupted = watch_interrupts(proc);

	// This has to start before anything is waited for, while the process is still the current one
	const showing = (position === undefined && start ? shown.get(handle) : undefined) ?? filesystem.show(handle.vnode.path, false);
	saw_events(handle);
	const contents = showing instanceof Promise ? await interruptible(showing, proc) : showing;
	if (interrupted()) throw withErrno('EINTR');

	shown.set(handle, contents);
	const data = contents.subarray(start, start + length);
	if (position === undefined) handle.position = start + data.byteLength;
	handle.inode.atimeMs = Date.now();
	handle.vnode.metadataDirty = true;
	return data;
}

async function do_read(proc: Process, fd: number, into: Uint8Array, position: number): Promise<number> {
	const handle = fget(proc.context, fd);
	const length = into.byteLength;
	const start = position < 0 ? undefined : position;
	if (start !== undefined) assert_seekable(handle);

	const give = (data: Uint8Array): number => {
		into.set(data);
		return data.byteLength;
	};

	if (isDirectory(handle.inode)) throw withErrno('EISDIR');
	if (handle.fs instanceof KernelFS && !isCharacterDevice(handle.inode)) return give(await read_shown(proc, handle, handle.fs, length, start));
	if (!(handle instanceof DeviceHandle)) {
		flush_mappings(handle.vnode);
		return handle.readSync(into, 0, length, start);
	}

	handle.assert_readable();
	const interrupted = watch_interrupts(proc);
	const replaced = watch_thread(proc);

	const socket = sock_from_file(handle);
	if (socket) {
		const data = await sock_read(socket, length, proc);
		if (replaced()) throw withErrno('EINTR');
		return give(data);
	}

	// The memory of processes is shared, which most web APIs refuse to fill
	const buffer = new Uint8Array(length);
	const got = await read_device(proc, handle, interrupted, buffer, start);
	if (replaced()) throw withErrno('EINTR');

	return give(buffer.subarray(0, got));
}

/** Read from a descriptor, which is what every way of reading ends up doing @returns how many bytes were read */
export async function ksys_read(proc: Process, fd: number, into: Uint8Array, position: number): Promise<number> {
	const handle = fget(proc.context, fd);
	const length = await do_read(proc, fd, into, position);
	if (length) notify_file(handle, Mask.Access);
	return length;
}

define_syscall('read', async (proc, fd, count, position) => {
	const thread = thread_of(proc);
	return thread.filled(await ksys_read(proc, fd, thread.region.subarray(0, count), position));
});

/** Write to a file that is made up as it is read */
async function store_shown(handle: Handle, data: Uint8Array, position?: number): Promise<number> {
	if (!(handle.flag & (O_WRONLY | O_RDWR))) throw withErrno('EBADF');
	if (!data.byteLength) return 0;
	const start = position ?? handle.position;
	const count = await handle.vnode.write(data, start);
	if (position === undefined) handle.position = start + count;
	return count;
}

async function do_write(proc: Process, handle: Handle, data: Uint8Array, position: number): Promise<number> {
	const start = position < 0 ? undefined : position;
	if (start !== undefined) assert_seekable(handle);

	// Storing to an attribute can take as long as it wants
	if (handle.fs instanceof KernelFS && !isCharacterDevice(handle.inode)) return await store_shown(handle, data, start);

	if (handle instanceof DeviceHandle) {
		handle.assert_writable();

		const socket = sock_from_file(handle);
		if (socket) return await sock_write(socket, data, proc);

		await handle.file.opening;
		if (!handle.file.ops.write) throw withErrno('EINVAL');
		handle.file.ops.job_control?.(handle.file, proc, true);
		const interrupted = watch_interrupts(proc);

		const { write_ready } = handle.file.ops;
		const can_start = write_ready && ((): boolean => write_ready(handle.file, data));

		while (true) {
			await wait_ready(proc, handle, EPOLLOUT, can_start);

			try {
				return await handle.write(data, 0, data.byteLength, start, proc);
			} catch (error) {
				if (!should_retry(handle, error)) throw error;
			}

			if (interrupted()) throw withErrno('EINTR');
		}
	}

	const count = handle.writeSync(data, 0, data.byteLength, start);
	const end = start === undefined ? handle.position : start + count;
	refresh_mappings(handle.vnode, end - count, end);
	return count;
}

/** Change the size of an open file, along with what is mapped of it */
function truncate_file(handle: Handle, length: number): void {
	const { size } = handle.inode;
	handle.truncateSync(length);
	refresh_mappings(handle.vnode, Math.min(size, length), Infinity);
}

define_syscall('write', async (proc, fd, data, position) => {
	const handle = fget(proc.context, fd);
	const length = await do_write(proc, handle, data, position);
	if (length) notify_file(handle, Mask.Modify);
	return length;
});

define_syscall('lseek', (proc, fd, offset, whence) => {
	const handle = fget(proc.context, fd);
	assert_seekable(handle);

	switch (whence) {
		case Whence.Set:
			handle.position = offset;
			break;
		case Whence.Cur:
			handle.position += offset;
			break;
		case Whence.End:
			handle.position = handle.inode.size + offset;
			break;
		default:
			throw withErrno('EINVAL');
	}

	if (handle.position < 0) throw withErrno('EINVAL');
	return handle.position;
});

define_syscall('ftruncate', (proc, fd, length) => {
	const handle = fget(proc.context, fd);
	truncate_file(handle, length);
	notify_file(handle, Mask.Modify);
});

function fsync(proc: Process, fd: number): void | Promise<void> {
	const handle = fget(proc.context, fd);
	if (handle instanceof DeviceHandle) return handle.fsync();
	flush_mappings(handle.vnode);
	handle.syncSync();
}

define_syscall('fsync', fsync);
define_syscall('fdatasync', fsync);
define_syscall('dup', (proc, fd) => fcntl(proc, fd, FcntlCommand.Duplicate, 0));
define_syscall('flock', flock);
define_syscall('fcntl', (proc, fd, command, arg) => (typeof arg == 'number' ? fcntl(proc, fd, command, arg) : fcntl_lock(proc, fd, command, arg)));

define_syscall('dup2', async (proc, oldfd, newfd) => {
	const handle = fget_raw(proc.context, oldfd);
	if (oldfd == newfd) return newfd;
	if (newfd < 0 || newfd >= proc.limits[ResourceLimit.OpenFiles].soft) throw withErrno('EBADF');

	const closing = proc.context.descriptors.has(newfd) ? close_file(proc.context, newfd) : undefined;
	proc.context.descriptors.set(newfd, handle.ref());
	proc.set_close_on_exec(newfd, false);
	await closing;
	return newfd;
});

async function run_ioctl(proc: Process, fd: number, request: number, argument: unknown): Promise<unknown> {
	const handle = fget(proc.context, fd);
	const file = handle instanceof DeviceHandle ? handle.file : undefined;

	switch (request as Ioctl) {
		case Ioctl.FIOCLEX:
		case Ioctl.FIONCLEX:
			proc.set_close_on_exec(fd, request == (Ioctl.FIOCLEX as number));
			return 0;
		case Ioctl.FIONBIO: {
			const flags = flags_of(handle);
			return fcntl(proc, fd, FcntlCommand.SetStatusFlags, argument ? flags | O_NONBLOCK : flags & ~O_NONBLOCK);
		}
	}

	const op = file?.find_ioctl(request);

	if (file && op) {
		const { fs, inode, internalPath: path } = handle;
		return await file.ioctl(op, { fs, inode, path, file: handle, process: proc }, request, [argument]);
	}

	const ioctl = ioctlAsync as unknown as (this: FSContext, fd: number, command: number, ...args: unknown[]) => Promise<unknown>;
	return await ioctl.call(proc.context, fd, request, argument);
}

define_syscall('ioctl', async (proc, fd, request, arg) => {
	const replaced = watch_thread(proc);
	const { argument, answer, returns, pointers, size } = ioctl_layout(request) ?? {};
	const give = (value: unknown): number => {
		if (!answer) return 0;
		// Where the answer goes is up to `pointers`, so the size of the argument says nothing about it
		const into = thread_of(proc).region.subarray(0, pointers ? undefined : (size ?? ioctl_size(request, answer)));
		into.fill(0);
		return thread_of(proc).filled(answer.encode(value, into));
	};

	let value: unknown;
	try {
		value = await run_ioctl(proc, fd, request, arg instanceof Uint8Array && typeof argument == 'object' ? argument.decode(arg) : arg);
	} catch (error) {
		if (error instanceof AnsweredError && !replaced()) give(error.answer);
		throw error;
	}

	if (replaced()) throw withErrno('EINTR');

	if (answer) {
		const length = give(value);
		return returns?.(length, value) ?? 0;
	}

	if (value instanceof Uint8Array) {
		thread_of(proc).put(value.subarray(0, _IOC_SIZE(request) || undefined));
		return 0;
	}

	return typeof value == 'number' ? value : 0;
});

const POLLNVAL = 0x20;

define_syscall('poll', async (proc, fds, timeout) => {
	const entries = await Promise.all(
		fds.map(async ({ fd, events }) => {
			try {
				const handle = fget(proc.context, fd);
				const file = handle instanceof DeviceHandle ? handle.file : undefined;
				await file?.opening;
				return { events: events | EPOLLERR | EPOLLHUP, file, queue: file?.ops.poll_wait?.(file, proc) };
			} catch {
				return { events, invalid: true };
			}
		})
	);

	let revents: number[] = [];
	const ready = (): boolean => {
		revents = entries.map(e => ('invalid' in e ? POLLNVAL : poll(proc, e.file, e.events) & e.events));
		return revents.some(Boolean);
	};

	const queues = entries.flatMap(e => ('queue' in e && e.queue ? [e.queue] : []));
	await wait_event_any(queues, ready, proc, timeout);

	const { region } = thread_of(proc);
	const answer = new DataView(region.buffer, region.byteOffset);
	revents.forEach((mask, i) => answer.setUint16(i * 2, mask, true));
	thread_of(proc).filled(revents.length * 2);

	return revents.filter(Boolean).length;
});

define_syscall('pipe', (proc, flags) => {
	const ends = create_pipe(proc.context, flags);
	for (const fd of ends) proc.set_close_on_exec(fd, !!(flags & O_CLOEXEC));
	const [read, write] = ends;

	const { region } = thread_of(proc);
	const answer = new DataView(region.buffer, region.byteOffset);
	answer.setInt32(0, read, true);
	answer.setInt32(4, write, true);
	thread_of(proc).filled(8);

	return 0;
});

function stat_path(proc: Process, path: string, lstat: boolean): number {
	// A slash at the end means the directory that a link is to
	lstat &&= !path.endsWith('/');
	const linked = lstat ? undefined : linked_handle(proc.context, path);
	if (linked) return give_stat(proc, linked.fs, linked.inode);

	const inode = vfs.stat.call(proc.context, path, lstat);
	return give_stat(proc, vfs.resolve(proc.context, path, lstat).fs, inode);
}

define_syscall('stat', (proc, path) => stat_path(proc, path, false));
define_syscall('lstat', (proc, path) => stat_path(proc, path, true));
define_syscall('fstat', (proc, fd) => {
	const { fs, inode } = fget_raw(proc.context, fd);
	return give_stat(proc, fs, inode);
});

/** `NAME_MAX`. The VFS doesn't cap names, so this is what Linux uses rather than a real limit. */
const nameMax = 255;

function give_statfs(proc: Process, stats: StatsFs): number {
	const { type, bsize, blocks, bfree, bavail, files, ffree, frsize } = stats;

	const { region } = thread_of(proc);
	region.fill(0, 0, StatFs.size);
	Object.assign(new StatFs(region.buffer, region.byteOffset), {
		type,
		bsize,
		blocks,
		bfree,
		bavail,
		files,
		ffree,
		frsize,
		namelen: nameMax,
	} satisfies StatFsFields);

	return thread_of(proc).filled(StatFs.size);
}

define_syscall('statfs', (proc, path) => give_statfs(proc, fs.statfsSync.call(proc.context, path) as StatsFs));
define_syscall('fstatfs', (proc, fd) => give_statfs(proc, _statfs(fget_raw(proc.context, fd).fs) as StatsFs));

/** Lay out the entries of a directory that haven't been read yet @returns how many bytes they took */
export function ksys_getdents(proc: Process, fd: number, into: Uint8Array): number {
	const handle = fget(proc.context, fd);
	const entries = lookup_at(proc.context, handle, '', path => vfs.readdir.call(proc.context, path));
	const { length, position } = write_dirents(into, entries, handle.position);
	if (!length && position < entries.length) throw withErrno('EINVAL');
	handle.position = position;
	notify_file(handle, Mask.Access);
	return length;
}

define_syscall('getdents', (proc, fd) => thread_of(proc).filled(ksys_getdents(proc, fd, thread_of(proc).region)));

define_syscall('mkdir', (proc, path, mode) => void creating(proc.context, path, () => vfs.mkdir.call(proc.context, path, { mode }), Mask.Directory));
define_syscall('rmdir', (proc, path) => removing(proc.context, path, () => fs.rmdirSync.call(proc.context, path)));
define_syscall('unlink', (proc, path) => removing(proc.context, path, () => fs.unlinkSync.call(proc.context, path)));

/** Make a file that isn't a directory, i.e. `do_mknodat` */
define_syscall('mknod', (proc, path, mode, dev) => {
	const type = mode & S_IFMT || S_IFREG;
	if (type == S_IFDIR) throw withErrno('EPERM');
	if (![S_IFREG, S_IFIFO, S_IFSOCK, S_IFCHR, S_IFBLK].includes(type)) throw withErrno('EINVAL');

	const is_device = type == S_IFCHR || type == S_IFBLK;
	if (is_device) require_capable(proc, Cap.MKNOD);

	using handle = creating(proc.context, path, () =>
		vfs.open(proc.context, path, { flag: O_CREAT | O_EXCL | O_WRONLY, mode: mode & 0o7777, preserveSymlinks: true })
	);
	if (type == S_IFREG) return;
	handle._setType(type);
	if (is_device) handle.inode.rdev = toDev(decode_dev(dev));
});

/** The mount that the directory which something is in is on */
const parent_mount = (proc: Process, path: string): Mount =>
	vfs.resolve(proc.context, dirname(vfs.resolveParentReferences(proc.context, path))).mount;

define_syscall('rename', (proc, from, to, flags = 0) => {
	if (flags & ~RenameFlag.NoReplace) throw withErrno('EINVAL');
	if (flags && vfs.resolve(proc.context, to, true).stats) throw withErrno('EEXIST');
	if (parent_mount(proc, from) !== parent_mount(proc, to)) throw withErrno('EXDEV');
	for (const path of [from, to]) {
		const { path: internal, mount } = vfs.resolve(proc.context, path, true);
		if (internal == mount.prefix) throw withErrno('EBUSY');
	}
	moving(proc.context, from, to, () => vfs.rename.call(proc.context, from, to));
});

define_syscall('link', (proc, target, path, follow) => {
	const { fs, stats, fullPath, mount } = vfs.resolve(proc.context, target, !follow);
	if (parent_mount(proc, path) !== mount) throw withErrno('EXDEV');
	creating(proc.context, path, () => {
		vfs.link.call(proc.context, follow ? fullPath : target, path);
		notify_inode(fs, stats!, Mask.Attributes);
	});
});
define_syscall('symlink', (proc, target, path) => creating(proc.context, path, () => fs.symlinkSync.call(proc.context, target, path)));
define_syscall('readlink', (proc, path) => thread_of(proc).put(encodeUTF8(vfs.readlink.call(proc.context, path))));
define_syscall('realpath', (proc, path) => thread_of(proc).put(encodeUTF8(fs.realpathSync.call(proc.context, path) as string)));

define_syscall('truncate', (proc, path, length) => {
	using handle = vfs.open(proc.context, path, { flag: O_WRONLY });
	truncate_file(handle, length);
	notify_path(proc.context, path, Mask.Modify);
});
define_syscall('chmod', (proc, path, mode) => {
	fs.chmodSync.call(proc.context, path, mode);
	notify_path(proc.context, path, Mask.Attributes);
});
define_syscall('fchmod', (proc, fd, mode) => {
	const handle = fget(proc.context, fd);
	handle.chmodSync(mode);
	notify_file(handle, Mask.Attributes);
});
define_syscall('chown', (proc, path, uid, gid, noFollow) => {
	vfs.chown.call(proc.context, path, uid, gid, noFollow);
	if (uid != -1 || gid != -1) notify_path(proc.context, path, Mask.Attributes, noFollow);
});

/** Change who a file belongs to, including one that is only open for its path */
export function chown_file(handle: Handle, uid: number, gid: number): void {
	handle.chownSync(uid, gid);
	const { fs, vnode, inode } = handle;
	if (uid != -1 || gid != -1) notify_both(fs, vnode.path, inode, Mask.Attributes);
}

define_syscall('fchown', (proc, fd, uid, gid) => chown_file(fget(proc.context, fd), uid, gid));

/** What changing the times of a file is, i.e. `fsnotify_change` */
function times_mask(atime?: number, mtime?: number): number {
	if (atime !== undefined && mtime !== undefined) return Mask.Attributes;
	return atime !== undefined ? Mask.Access : mtime !== undefined ? Mask.Modify : 0;
}

/** Change the times of a file, including one that is only open for its path */
export function utimes_file(handle: Handle, atime?: number, mtime?: number): void {
	const { fs, vnode, inode } = handle;
	handle.utimesSync(atime ?? inode.atimeMs, mtime ?? inode.mtimeMs);
	notify_both(fs, vnode.path, inode, times_mask(atime, mtime));
}

define_syscall('utimes', (proc, path, atime, mtime, noFollow) => {
	const { fullPath } = vfs.resolve(proc.context, path, noFollow);
	const inode = vfs.stat.call(proc.context, fullPath, true);
	vfs.utimes.call(proc.context, fullPath, (atime ?? inode.atimeMs) / 1000, (mtime ?? inode.mtimeMs) / 1000, true);
	notify_path(proc.context, fullPath, times_mask(atime, mtime), true);
});
define_syscall('futimes', (proc, fd, atime, mtime) => utimes_file(fget(proc.context, fd), atime, mtime));
define_syscall('access', (proc, path, mode) => {
	if (!linked_handle(proc.context, path)) fs.accessSync.call(proc.context, path, mode);
});

define_syscall('fallocate', (proc, fd, mode, offset, length) => {
	const handle = fget(proc.context, fd);
	const { inode } = handle;
	if (offset < 0 || length <= 0) throw withErrno('EINVAL');
	if (!(handle.flag & (O_WRONLY | O_RDWR))) throw withErrno('EBADF');
	if (isFIFO(inode)) throw withErrno('ESPIPE');
	if (!isFile(inode)) throw withErrno('ENODEV');

	const end = offset + length;

	if (!mode) {
		if (end > inode.size) truncate_file(handle, end);
		notify_file(handle, Mask.Modify);
		return;
	}

	if (mode & ~(FallocateFlag.KeepSize | FallocateFlag.PunchHole) || !(mode & FallocateFlag.KeepSize)) throw withErrno('ENOTSUP');
	const hole = mode & FallocateFlag.PunchHole ? Math.min(end, inode.size) - offset : 0;
	if (hole > 0) {
		handle.writeSync(new Uint8Array(hole), 0, hole, offset);
		refresh_mappings(handle.vnode, offset, offset + hole);
	}
	notify_file(handle, Mask.Modify);
});

define_syscall('mount', do_mount);
define_syscall('umount', do_umount);
define_syscall('pivot_root', pivot_root);
define_syscall('fsopen', fsopen);
define_syscall('fsconfig', fsconfig);
define_syscall('fsmount', fsmount);
define_syscall('fspick', fspick);
define_syscall('open_tree', open_tree);
define_syscall('open_tree_attr', open_tree_attr);
define_syscall('move_mount', move_mount);
define_syscall('mount_setattr', mount_setattr);
define_syscall('statmount', statmount);
define_syscall('listmount', listmount);

define_syscall('sync', async proc => {
	await Promise.allSettled([...proc.context.mounts.values()].map(flush));
});

define_syscall('syncfs', (proc, fd) => flush(fget(proc.context, fd).fs));

define_syscall('getxattr', (proc, path, name, noFollow) =>
	thread_of(proc).put(xattr.getSync.call(proc.context, path, name as xattr.Name, { noFollow }) as unknown as Uint8Array)
);

function may_write_xattr(proc: Process, name: string): void {
	if (name == capabilityXattr) require_capable(proc, Cap.SETFCAP);
}

define_syscall('setxattr', (proc, path, name, value, noFollow) => {
	may_write_xattr(proc, name);
	xattr.setSync.call(proc.context, path, name as xattr.Name, value, { noFollow });
	notify_path(proc.context, path, Mask.Attributes, noFollow);
});

define_syscall('removexattr', (proc, path, name) => {
	may_write_xattr(proc, name);
	xattr.removeSync.call(proc.context, path, name as xattr.Name);
	notify_path(proc.context, path, Mask.Attributes);
});

define_syscall('listxattr', (proc, path) => thread_of(proc).put(encodeUTF8(xattr.listSync.call(proc.context, path).join('\0'))));

define_syscall('chdir', (proc, path) => proc.chdir(path));
define_syscall('fchdir', (proc, fd) => {
	const handle = fget_raw(proc.context, fd);
	if (!isDirectory(handle.inode)) throw withErrno('ENOTDIR');
	// Paths can only start in a mount namespace
	if (foreign_location(proc.context, handle)?.namespace.origin) throw withErrno('ENOTSUP');
	proc.chdir(handle.path);
});

define_syscall('chroot', (proc, path) => {
	const { fullPath, stats } = vfs.resolve(proc.context, path);
	if (!stats) throw withErrno('ENOENT');
	if (!isDirectory(stats)) throw withErrno('ENOTDIR');
	require_capable(proc, Cap.SYS_CHROOT);
	chroot.call(proc.context, fullPath);
});

define_syscall('umask', (proc, mask) => {
	const { umask } = proc.context;
	proc.context.umask = mask & 0o777;
	return umask;
});
define_syscall('getcwd', proc => thread_of(proc).put(encodeUTF8(proc.cwd)));
