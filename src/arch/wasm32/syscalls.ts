// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The syscalls of programs with 32-bit pointers into linear memory, named the way they import them.
 * These work out what the pointers are for and leave the rest to the usual syscalls.
 *
 * Structures are laid out like on x86-64, except for the size of the pointers in them.
 */
import { O_APPEND, O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import { isDirectory, isFIFO, isFile, isSymbolicLink } from '@zenfs/core/internal/inode';
import { isAbsolute } from '@zenfs/core/path';
import type { Handle } from '@zenfs/core/vfs/file';
import { cap_task_prctl } from '../../capability.js';
import type { MountAttributeChange, MountRequest, ProgramState, Syscalls } from '@zenfs/linux/uapi/abi';
import {
	AtFlag,
	FileHandle,
	HandleFlag,
	max_handle_size,
	capabilityVersion,
	CapData,
	CapHeader,
	Clock,
	comm_size,
	FcntlCommand,
	Flock,
	long,
	MapFlag,
	O_CLOEXEC,
	ProcessControl,
	read_flock,
	SignalMaskCommand,
	Stat,
	ulong,
	AT_FDCWD,
	OpenHow,
	WaitInfo,
} from '@zenfs/linux/uapi/abi';
import { EpollEvent, EpollOp, TimerFlag } from '@zenfs/linux/uapi/event';
import { Command as RebootCommand } from '@zenfs/linux/uapi/reboot';
import type { GuestMemory } from '@zenfs/linux/uapi/ioctl';
import { gather_ioctl, scatter_ioctl } from '@zenfs/linux/uapi/ioctl';
import { clone_args_sizes, CloneArgs, CloneFlag, exit_signal_mask, ExtendedCloneFlag } from '@zenfs/linux/uapi/sched';
import type { ChildCode } from '@zenfs/linux/uapi/signal';
import { ConfigCommand, first_request_size, MountAttributes, RequestArgs } from '@zenfs/linux/uapi/mount';
import { SignalCode } from '@zenfs/linux/uapi/signal';
import { Instruction } from '@zenfs/linux/uapi/filter';
import { read_received, SocketOption, SOL_SOCKET, Timeval } from '@zenfs/linux/uapi/socket';
import { withErrno } from 'kerium';
import { packed, struct, types as t } from 'memium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import { setgid, setgroups, setregid, setresgid, setresuid, setreuid, setuid } from '../../cred.js';
import { decode_dev } from '../../device.js';
import { EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLOUT, EPOLLPRI } from '../../fs/devtmpfs.js';
import { epoll_wait } from '../../fs/eventpoll.js';
import { DeviceHandle, fget, fget_raw } from '../../fs/file.js';
import { AnsweredError } from '../../fs/ioctl.js';
import { KernelFS } from '../../fs/kernfs.js';
import type { MountNamespace } from '../../fs/namespace.js';
import { foreign_location, last_mount_of, lookup_at } from '../../fs/namespace.js';
import { pidfd_send_signal } from '../../fs/pidfs.js';
import { timerfd_gettime, timerfd_settime } from '../../fs/timerfd.js';
import type { ProcessMemory } from '../../mm/nommu.js';
import { execve } from '../../fs/exec.js';
import { handle_target, name_to_handle, open_by_handle } from '../../fs/fhandle.js';
import type { CloneOptions } from '../../fork.js';
import { clone } from '../../fork.js';
import type { Process } from '../../process.js';
import { info_from, kill, processes, setpgid, setsid } from '../../process.js';
import type { Limit } from '../../rlimit.js';
import { do_prlimit } from '../../rlimit.js';
import { getpriority, ioprio_get, ioprio_set, setpriority } from '../../sched.js';
import type { PendingSignal, SignalDisposition, SignalSet } from '../../signal.js';
import { SIG_DFL, Signal, signal_of, sigset_of } from '../../signal.js';
import { chown_file, ksys_getdents, ksys_read, utimes_file } from '../../syscall/fs.js';
import type { SyscallHandler, SyscallTable } from '../../syscall/table.js';
import { ksys, thread_of } from '../../syscall/table.js';
import { memory_usage, uptime } from '../../sysinfo.js';
import type { TimerSetting } from '../../timer.js';
import { clock_now, ClockTimer, timespec_of } from '../../timer.js';
import { wait_event_any } from '../../wait.js';

/** What `utimensat` takes in place of nanoseconds */
const UTIME_NOW = 0x3fffffff;
const UTIME_OMIT = 0x3ffffffe;

/** The size of a `struct rusage` in bytes */
const rusage_size = 144;

class Iovec extends struct('iovec', { base: t.uint32, length: t.uint32 }) {}

class Pollfd extends struct('pollfd', { fd: t.int32, events: t.uint16, revents: t.uint16 }) {}

class Timespec extends struct('timespec', { sec: long, nsec: long }) {}

/** `struct rlimit` */
class Rlimit extends struct('rlimit', { soft: t.uint64, hard: t.uint64 }) {}

const RLIM_INFINITY = 2n ** 64n - 1n;

class StatxTimestamp extends struct('statx_timestamp', { sec: long, nsec: t.uint32, __reserved: t.int32 }) {}

class Statx extends struct('statx', {
	mask: t.uint32,
	blksize: t.uint32,
	attributes: t.uint64,
	nlink: t.uint32,
	uid: t.uint32,
	gid: t.uint32,
	mode: t.uint16,
	__spare0: t.uint16,
	ino: t.uint64,
	size: ulong,
	blocks: ulong,
	attributes_mask: t.uint64,
	atime: StatxTimestamp,
	btime: StatxTimestamp,
	ctime: StatxTimestamp,
	mtime: StatxTimestamp,
	rdev_major: t.uint32,
	rdev_minor: t.uint32,
	dev_major: t.uint32,
	dev_minor: t.uint32,
	mnt_id: t.uint64,
	__spare2: t.uint64(13),
}) {}

/** Everything `struct stat` has, and when the file was made, i.e. `STATX_BASIC_STATS | STATX_BTIME` */
const statx_mask = 0xfff;

/** `STATX_MNT_ID` */
const statx_mount_id = 0x1000;

/** `STATX_MNT_ID_UNIQUE` */
const statx_unique_mount_id = 0x4000;

/** `STATX_ATTR_MOUNT_ROOT` */
const statx_mount_root = 0x2000n;

/** `struct sysinfo` */
class Sysinfo extends struct('sysinfo', {
	uptime: long,
	loads: ulong(3),
	totalram: ulong,
	freeram: ulong,
	sharedram: ulong,
	bufferram: ulong,
	totalswap: ulong,
	freeswap: ulong,
	procs: t.uint16,
	__pad: t.uint16,
	totalhigh: ulong,
	freehigh: ulong,
	mem_unit: t.uint32,
}) {}

/** How much is copied between files at once, in bytes */
const copy_size = 1024 * 1024;

/** How much one call of `sendfile` copies at most, in bytes, i.e. `MAX_RW_COUNT` */
const max_count = 0x7ffff000;

class Itimerval extends struct('itimerval', { interval: Timeval, value: Timeval }) {}

class Itimerspec extends struct('itimerspec', { interval: Timespec, value: Timespec }) {}

/** `struct sigevent` */
class Sigevent extends struct('sigevent', { value: t.uint32, signal: t.int32, notify: t.int32.$type<SignalNotify>(), tid: t.int32 }) {}

/** How a program finds out that something happened, i.e. `SIGEV_*` */
enum SignalNotify {
	Signal = 0,
	None = 1,
	/** A process only has one thread, so this is the same as `Signal` */
	ThreadId = 4,
}

/** With the padding that musl has in place of the other half of a 64-bit `size_t` */
class Msghdr extends struct('msghdr', {
	name: t.uint32,
	namelen: t.uint32,
	iov: t.uint32,
	iovlen: t.uint32,
	__pad1: t.uint32,
	control: t.uint32,
	controllen: t.uint32,
	__pad2: t.uint32,
	flags: t.uint32,
}) {}

/** `struct k_sigaction` */
class KSigaction extends struct(
	'k_sigaction',
	{
		handler: t.uint32,
		flags: ulong,
		restorer: t.uint32,
		mask: t.uint64,
	},
	packed
) {}

/** The parts of `siginfo_t` that signals here have. The `status` of a child is where the value of the others is. */
class SigInfo extends struct('siginfo', {
	signo: t.int32,
	errno: t.int32,
	code: t.int32.$type<SignalCode | ChildCode>(),
	__pad: t.int32,
	pid: t.uint32,
	uid: t.uint32,
	value: t.int32,
}) {}

/** The size of a `siginfo_t` in bytes, i.e. `SI_MAX_SIZE` */
const siginfo_size = 128;

/** The size of a `sigset_t` in bytes, i.e. `_NSIG / 8` */
const sigset_size = 8;

function get_sigset(memory: ProcessMemory, pointer: number, size: number): SignalSet {
	if (size != sigset_size) throw withErrno('EINVAL');
	return new BigUint64Array(memory.read(pointer, size).buffer)[0] << 1n;
}

function put_sigset(memory: ProcessMemory, pointer: number, size: number, set: SignalSet): void {
	if (size > sigset_size) throw withErrno('EINVAL');
	memory.write(pointer, new Uint8Array(new BigUint64Array([set >> 1n]).buffer, 0, size));
}

/** `struct sock_fprog` */
class FilterProgram extends struct('sock_fprog', { len: t.uint16, __pad: t.uint16, filter: t.uint32 }) {}

/** How `pselect6` gets a `sigset_t`, i.e. `struct sigset_argpack` with 64-bit members */
class SigsetArgument extends struct('sigset_argpack', { mask: ulong, size: ulong }) {}

/** Do something that waits while blocking other signals, i.e. `set_user_sigmask` and `restore_saved_sigmask_unless` */
async function with_sigmask<T>(proc: Process, pointer: number, size: number, wait: () => Promise<T>): Promise<T> {
	if (!pointer) return await wait();

	const mask = get_sigset(memory_of(proc), pointer, size);
	const previous = proc.blocked;
	proc.set_blocked(mask);

	try {
		if (proc.thread?.signal_pending) throw withErrno('EINTR');
		return await wait();
	} finally {
		// A handler runs with the new mask, and puts the old one back when it is done
		if (proc.thread?.signal_pending) proc.saved_mask = previous;
		else proc.set_blocked(previous);
	}
}

/** The memory of a process, which it has as long as it can make these syscalls */
export function memory_of(proc: Process): ProcessMemory {
	if (!proc.mm) throw withErrno('EFAULT');
	return proc.mm;
}

function string_of(proc: Process, pointer: number): string {
	return memory_of(proc).read_string(pointer);
}

/** A path, i.e. what `getname` copies */
function path_of(proc: Process, pointer: number): string {
	const path = string_of(proc, pointer);
	if (!path) throw withErrno('ENOENT');
	return path;
}

/** The open directory that a path starts from, if there is one */
function directory_of(proc: Process, dirfd: number, path: string): Handle | undefined {
	return dirfd == AT_FDCWD || isAbsolute(path) ? undefined : fget_raw(proc.context, dirfd);
}

/**
 * Do something with a path relative to an open directory, i.e. what `user_path_at` finds
 * @param flags with `AtFlag.EmptyPath`, an empty path is the directory
 */
function at<T>(proc: Process, dirfd: number, pointer: number, use: (path: string) => T, flags: number = 0): T {
	const path = pointer || !(flags & AtFlag.EmptyPath) ? string_of(proc, pointer) : '';
	if (!path && !(flags & AtFlag.EmptyPath)) throw withErrno('ENOENT');
	const directory = directory_of(proc, dirfd, path);
	return directory ? lookup_at(proc.context, directory, path, use) : use(path || '.');
}

/** Like {@link at}, for something that needs two paths on the same mount */
function at_both<T>(
	proc: Process,
	[from_fd, from, flags]: [dirfd: number, pointer: number, flags: number],
	[to_fd, to]: [dirfd: number, pointer: number],
	use: (from: string, to: string) => T
): T {
	const namespace_of = (dirfd: number, pointer: number): MountNamespace | undefined => {
		const directory = directory_of(proc, dirfd, pointer ? string_of(proc, pointer) : '');
		return directory && foreign_location(proc.context, directory)?.namespace;
	};
	if (namespace_of(from_fd, from) !== namespace_of(to_fd, to)) throw withErrno('EXDEV');
	return at(proc, from_fd, from, from => at(proc, to_fd, to, to => use(from, to)), flags);
}

/** Do something with the path of an open file */
function at_file<T>(proc: Process, fd: number, use: (path: string) => T): T {
	return lookup_at(proc.context, fget(proc.context, fd), '', use);
}

/** Whether a syscall is about the descriptor itself, i.e. what an empty path with `AT_EMPTY_PATH` means */
function is_descriptor(proc: Process, dirfd: number, pointer: number, flags: number): boolean {
	return !!(flags & AtFlag.EmptyPath) && dirfd != AT_FDCWD && (!pointer || !string_of(proc, pointer));
}

function do_fstatat(proc: Process, dirfd: number, path: number, flags: number): ReturnType<SyscallHandler<never>> {
	if (is_descriptor(proc, dirfd, path, flags)) return ksys(proc, 'fstat', dirfd);
	return at(proc, dirfd, path, path => ksys(proc, flags & AtFlag.NoFollow ? 'lstat' : 'stat', path), flags);
}

async function do_statx(proc: Process, dirfd: number, path: number, flags: number, wanted: number, pointer: number): Promise<number> {
	const memory = memory_of(proc);
	await do_fstatat(proc, dirfd, path, flags);
	const target = is_descriptor(proc, dirfd, path, flags)
		? fget_raw(proc.context, dirfd)
		: at(proc, dirfd, path, path => handle_target(proc.context, path, !(flags & AtFlag.NoFollow)), flags);

	const { answer } = thread_of(proc);
	const stat = new Stat(answer.buffer, answer.byteOffset);
	const { nlink, uid, gid, mode, ino, size, blocks, blksize } = stat;
	const { major: rdev_major, minor: rdev_minor } = decode_dev(stat.rdev);
	const { major: dev_major, minor: dev_minor } = decode_dev(stat.dev);

	memory.range(pointer, Statx.size).fill(0);
	const statx = memory.struct(Statx, pointer);
	const mount = last_mount_of(target);
	const mask = statx_mask | (mount ? (wanted & statx_unique_mount_id ? statx_unique_mount_id : statx_mount_id) : 0);
	const mnt_id = wanted & statx_unique_mount_id ? mount?.unique_id : BigInt(mount?.id ?? 0);
	const attributes = mount && target.internalPath == mount.prefix ? statx_mount_root : 0n;
	Object.assign(statx, {
		mask,
		mnt_id,
		attributes,
		attributes_mask: statx_mount_root,
		nlink,
		uid,
		gid,
		mode,
		ino,
		size,
		blocks,
		blksize,
		rdev_major,
		rdev_minor,
		dev_major,
		dev_minor,
	});
	Object.assign(statx.atime, { sec: stat.atime, nsec: stat.atime_nsec });
	Object.assign(statx.btime, { sec: stat.btime, nsec: stat.btime_nsec });
	Object.assign(statx.ctime, { sec: stat.ctime, nsec: stat.ctime_nsec });
	Object.assign(statx.mtime, { sec: stat.mtime, nsec: stat.mtime_nsec });
	return 0;
}

/** Change the times of a file, with a time that is `undefined` staying as it is */
function do_utimes(proc: Process, dirfd: number, path: number, times: (number | undefined)[], flags: number): ReturnType<SyscallHandler<never>> {
	const [atime, mtime] = times;
	if (is_descriptor(proc, dirfd, path, flags)) {
		utimes_file(fget_raw(proc.context, dirfd), atime, mtime);
		return 0;
	}
	if (!path && dirfd != AT_FDCWD) return ksys(proc, 'futimes', dirfd, atime, mtime);
	return at(proc, dirfd, path, path => ksys(proc, 'utimes', path, atime, mtime, !!(flags & AtFlag.NoFollow)), flags);
}

/** The two times that `utimensat` is given */
function read_times(memory: ProcessMemory, pointer: number): (number | undefined)[] {
	const now = Date.now();
	if (!pointer) return [now, now];

	return [pointer, pointer + Timespec.size].map(pointer => {
		const time = memory.struct(Timespec, pointer);
		if (time.nsec == UTIME_NOW) return now;
		if (time.nsec == UTIME_OMIT) return undefined;
		if (time.nsec < 0 || time.nsec >= 1e9) throw withErrno('EINVAL');
		return time_of(time);
	});
}

/** The two times that `utimes` is given, which are now if there are none */
function read_timevals(memory: ProcessMemory, pointer: number): number[] {
	const now = Date.now();
	return pointer ? [pointer, pointer + Timeval.size].map(pointer => time_of(memory.struct(Timeval, pointer))) : [now, now];
}

function do_rename(proc: Process, from_fd: number, from: number, to_fd: number, to: number, flags: number = 0): ReturnType<SyscallHandler<never>> {
	return at_both(proc, [from_fd, from, 0], [to_fd, to], (from, to) => ksys(proc, 'rename', from, to, flags));
}

/** Where a copy starts, which is what the file is at unless there is a pointer to an offset */
function copy_offset(memory: ProcessMemory, pointer: number): number {
	return pointer ? Number(new DataView(memory.read(pointer, 8).buffer).getBigInt64(0, true)) : -1;
}

function add_offset(memory: ProcessMemory, pointer: number, length: number): void {
	if (!pointer) return;
	const view = new DataView(memory.read(pointer, 8).buffer);
	view.setBigInt64(0, view.getBigInt64(0, true) + BigInt(length), true);
	memory.write(pointer, new Uint8Array(view.buffer));
}

/** Copy between files without the data going through the program, i.e. `vfs_copy_file_range` */
async function copy_file_range(
	proc: Process,
	from: number,
	from_offset: number,
	to: number,
	to_offset: number,
	length: number,
	flags: number
): Promise<number> {
	const memory = memory_of(proc);
	const source = fget(proc.context, from);
	const target = fget(proc.context, to);
	if (flags || !isFile(source.inode) || !isFile(target.inode)) throw withErrno('EINVAL');
	if (source.fs instanceof KernelFS || target.fs instanceof KernelFS) throw withErrno('EXDEV');
	if (target.flag & O_APPEND) throw withErrno('EBADF');

	const buffer = new Uint8Array(Math.min(length >>> 0, copy_size));
	const got = await ksys_read(proc, from, buffer, copy_offset(memory, from_offset));
	const written = got ? Number(await ksys(proc, 'write', to, buffer.subarray(0, got), copy_offset(memory, to_offset))) : 0;
	add_offset(memory, from_offset, written);
	add_offset(memory, to_offset, written);
	return written;
}

/** Copy from a file that has positions to anything, i.e. `do_sendfile` */
async function sendfile(proc: Process, to: number, from: number, offset: number, length: number): Promise<number> {
	const memory = memory_of(proc);
	const source = fget(proc.context, from);
	if (source.flag & O_WRONLY) throw withErrno('EBADF');
	const is_stream = source instanceof DeviceHandle && source.file.ops.stream;
	if (offset && is_stream) throw withErrno('ESPIPE');
	const start = offset ? copy_offset(memory, offset) : source.position;
	if (start < 0) throw withErrno('EINVAL');

	const target = fget(proc.context, to);
	if (!(target.flag & (O_WRONLY | O_RDWR))) throw withErrno('EBADF');
	if (is_stream || isDirectory(source.inode) || target.flag & O_APPEND) throw withErrno('EINVAL');

	const count = Math.min(length >>> 0, max_count);
	const buffer = new Uint8Array(Math.min(count, copy_size));
	let sent = 0;
	try {
		while (sent < count) {
			const got = await ksys_read(proc, from, buffer.subarray(0, count - sent), start + sent);
			if (!got) break;
			const written = await write(proc, to, buffer.subarray(0, got));
			sent += written;
			if (written < got) break;
		}
	} catch (error) {
		if (!sent) throw error;
	}

	if (offset) add_offset(memory, offset, sent);
	else source.position = start + sent;
	return sent;
}

/** Read the value of a socket option, along with what it points to */
function read_option(proc: Process, level: number, option: SocketOption, pointer: number, length: number): Uint8Array {
	const memory = memory_of(proc);
	if (level != SOL_SOCKET || option != SocketOption.AttachFilter) return memory.read(pointer, length);
	if (length != FilterProgram.size) throw withErrno('EINVAL');
	const { len, filter } = memory.struct(FilterProgram, pointer);
	return memory.read(filter, len * Instruction.size);
}

function read_limit(memory: ProcessMemory, pointer: number): Limit {
	const { soft, hard } = memory.struct(Rlimit, pointer);
	const number_of = (limit: bigint): number => (limit == RLIM_INFINITY ? Infinity : Number(limit));
	return { soft: number_of(soft), hard: number_of(hard) };
}

function prlimit(proc: Process, pid: number, resource: number, pointer: number, old_pointer: number): number {
	const memory = memory_of(proc);
	const { soft, hard } = do_prlimit(proc, process_of(proc, pid), resource, pointer ? read_limit(memory, pointer) : undefined);
	const limit_of = (limit: number): bigint => (limit == Infinity ? RLIM_INFINITY : BigInt(limit));
	if (old_pointer) Object.assign(memory.struct(Rlimit, old_pointer), { soft: limit_of(soft), hard: limit_of(hard) });
	return 0;
}

function put_words(memory: ProcessMemory, values: number[], pointers: number[]): number {
	for (const [i, pointer] of pointers.entries()) memory.write(pointer, new Uint8Array(new Uint32Array([values[i]]).buffer));
	return 0;
}

function prctl(proc: Process, option: ProcessControl, arg: number, ...rest: number[]): number {
	const result = cap_task_prctl(proc, option, arg, ...rest);
	if (result !== undefined) return result;

	const memory = memory_of(proc);
	const flag = (): boolean => {
		if (arg != 0 && arg != 1) throw withErrno('EINVAL');
		return !!arg;
	};

	switch (option) {
		case ProcessControl.SetDeathSignal:
			proc.death_signal = arg ? signal_of(arg) : undefined;
			return 0;
		case ProcessControl.GetDeathSignal:
			return put_words(memory, [proc.death_signal ?? 0], [arg]);
		case ProcessControl.GetDumpable:
			return Number(proc.dumpable);
		case ProcessControl.SetDumpable:
			proc.dumpable = flag();
			return 0;
		case ProcessControl.SetName:
			proc.comm = decodeUTF8(encodeUTF8(memory.read_string(arg)).subarray(0, comm_size - 1));
			return 0;
		case ProcessControl.GetName: {
			const name = new Uint8Array(comm_size);
			name.set(encodeUTF8(proc.comm).subarray(0, comm_size - 1));
			memory.write(arg, name);
			return 0;
		}
		case ProcessControl.SetChildSubreaper:
			proc.subreaper = !!arg;
			return 0;
		case ProcessControl.GetChildSubreaper:
			return put_words(memory, [Number(proc.subreaper)], [arg]);
		case ProcessControl.SetNoNewPrivileges:
			if (arg != 1) throw withErrno('EINVAL');
			proc.no_new_privileges = true;
			return 0;
		case ProcessControl.GetNoNewPrivileges:
			return Number(proc.no_new_privileges);
		default:
			throw withErrno('EINVAL');
	}
}

/** The CPUs that a process can run on, which is all of them */
function getaffinity(proc: Process, pid: number, size: number, pointer: number): number {
	process_of(proc, pid);
	const cpus = navigator.hardwareConcurrency || 1;
	const mask = new Uint8Array(Math.ceil(cpus / 64) * 8);
	if (size < mask.byteLength || size % 8) throw withErrno('EINVAL');
	for (let cpu = 0; cpu < cpus; cpu++) mask[cpu >> 3] |= 1 << (cpu & 7);
	memory_of(proc).write(pointer, mask);
	return mask.byteLength;
}

function sysinfo(proc: Process, pointer: number): number {
	const memory = memory_of(proc);
	const { total, free } = memory_usage();
	memory.range(pointer, Sysinfo.size).fill(0);
	Object.assign(memory.struct(Sysinfo, pointer), {
		uptime: Math.floor(uptime()),
		totalram: total,
		freeram: free,
		procs: processes.size,
		mem_unit: 1,
	});
	return 0;
}

/** Make a syscall that leaves its whole answer at a pointer */
async function fill<K extends keyof Syscalls>(proc: Process, pointer: number, name: K, ...args: Parameters<Syscalls[K]>): Promise<number> {
	const memory = memory_of(proc);
	await ksys(proc, name, ...args);
	memory.write(pointer, thread_of(proc).answer);
	return 0;
}

/** Make a syscall that leaves what fits of its answer at a pointer @returns how much that was */
async function fill_part<K extends keyof Syscalls>(
	proc: Process,
	pointer: number,
	size: number,
	name: K,
	...args: Parameters<Syscalls[K]>
): Promise<number> {
	const memory = memory_of(proc);
	await ksys(proc, name, ...args);
	const answer = thread_of(proc).answer.subarray(0, size);
	memory.write(pointer, answer);
	return answer.byteLength;
}

/** Get extended attributes, where a size of 0 asks how much there is */
async function fill_xattr<K extends 'getxattr' | 'listxattr'>(
	proc: Process,
	pointer: number,
	size: number,
	name: K,
	...args: Parameters<Syscalls[K]>
): Promise<number> {
	const memory = memory_of(proc);
	await ksys(proc, name, ...args);
	const { answer } = thread_of(proc);
	if (!size) return answer.byteLength;
	if (answer.byteLength > size) throw withErrno('ERANGE');
	memory.write(pointer, answer);
	return answer.byteLength;
}

/** Leave what fits at a pointer, when another has how much that is and gets how much there was */
function put_sized(memory: GuestMemory, pointer: number, length_pointer: number, data: Uint8Array): void {
	const length = new DataView(memory.read(length_pointer, 4).buffer);
	memory.write(pointer, data.subarray(0, length.getUint32(0, true)));
	length.setUint32(0, data.byteLength, true);
	memory.write(length_pointer, new Uint8Array(length.buffer));
}

async function fill_sized<K extends keyof Syscalls>(
	proc: Process,
	pointer: number,
	length_pointer: number,
	name: K,
	...args: Parameters<Syscalls[K]>
): Promise<number> {
	const memory = memory_of(proc);
	await ksys(proc, name, ...args);
	put_sized(memory, pointer, length_pointer, thread_of(proc).answer);
	return 0;
}

/** The buffers that an array of `struct iovec` points at, i.e. `import_iovec` */
function iovecs(memory: ProcessMemory, pointer: number, count: number): Uint8Array[] {
	return Array.from({ length: count }, (_, i) => {
		const { base, length } = memory.struct(Iovec, pointer + i * Iovec.size);
		return length ? memory.range(base, length) : new Uint8Array();
	});
}

function total_length(buffers: Uint8Array[]): number {
	return buffers.reduce((total, { byteLength }) => total + byteLength, 0);
}

function gather(buffers: Uint8Array[]): Uint8Array {
	const data = new Uint8Array(total_length(buffers));
	let offset = 0;
	for (const buffer of buffers) {
		data.set(buffer, offset);
		offset += buffer.byteLength;
	}
	return data;
}

function scatter(buffers: Uint8Array[], data: Uint8Array): void {
	let offset = 0;
	for (const buffer of buffers) {
		buffer.set(data.subarray(offset, offset + buffer.byteLength));
		offset += buffer.byteLength;
	}
}

/** In milliseconds, or -1 to wait forever when there isn't a timeout */
function timeout_of(proc: Process, Time: typeof Timespec | typeof Timeval, pointer: number): number {
	return pointer ? time_of(memory_of(proc).struct<Timespec | Timeval>(Time, pointer)) : -1;
}

function time_of(time: Timespec | Timeval): number {
	return time.sec * 1000 + ('nsec' in time ? time.nsec / 1e6 : time.usec / 1000);
}

function timeval_of(time: number): { sec: number; usec: number } {
	return { sec: Math.floor(time / 1000), usec: Math.round((time % 1000) * 1000) };
}

function timer_create(proc: Process, clock: number, event_pointer: number, id_pointer: number): number {
	if (!(clock in Clock)) throw withErrno('EINVAL');
	const memory = memory_of(proc);
	let id = 0;
	while (proc.timers.has(id)) id++;

	const { signal, notify, value } = event_pointer
		? memory.struct(Sigevent, event_pointer)
		: { signal: Signal.ALRM, notify: SignalNotify.Signal, value: id };
	if (!(notify in SignalNotify)) throw withErrno('EINVAL');
	const raised = notify == SignalNotify.None ? undefined : signal_of(signal);
	const timer = new ClockTimer(() => raised && proc.kill(raised, { code: SignalCode.Timer, value }), clock);
	proc.timers.set(id, timer);
	return put_words(memory, [id], [id_pointer]);
}

function timer_of(proc: Process, id: number): ClockTimer {
	const timer = proc.timers.get(id);
	if (!timer) throw withErrno('EINVAL');
	return timer;
}

function put_itimerspec(memory: ProcessMemory, pointer: number, { value, interval }: TimerSetting): void {
	const setting = memory.struct(Itimerspec, pointer);
	Object.assign(setting.value, timespec_of(value));
	Object.assign(setting.interval, timespec_of(interval));
}

function read_itimerspec(memory: ProcessMemory, pointer: number): TimerSetting {
	const { value, interval } = memory.struct(Itimerspec, pointer);
	for (const { sec, nsec } of [value, interval]) if (sec < 0 || nsec < 0 || nsec >= 1e9) throw withErrno('EINVAL');
	return { value: time_of(value), interval: time_of(interval) };
}

function timer_settime(proc: Process, id: number, flags: number, pointer: number, old_pointer: number): number {
	const memory = memory_of(proc);
	const previous = timer_of(proc, id).set(flags, read_itimerspec(memory, pointer));
	if (old_pointer) put_itimerspec(memory, old_pointer, previous);
	return 0;
}

/** Sleep, unless a signal arrives first */
async function sleep(proc: Process, duration: number, remaining: number): Promise<number> {
	if (!(duration >= 0)) throw withErrno('EINVAL');
	const memory = memory_of(proc);
	const end = Date.now() + duration;

	try {
		await wait_event_any([], () => false, proc, duration);
	} catch (error) {
		if (remaining) {
			Object.assign(memory.struct(Timespec, remaining), timespec_of(Math.max(0, end - Date.now())));
		}
		throw error;
	}
	return 0;
}

/** The strings that a NULL-terminated array points at, like the arguments of `execve` */
function strings_of(memory: ProcessMemory, pointer: number): string[] {
	const strings: string[] = [];
	if (!pointer) return strings;

	for (let entry = pointer; ; entry += 4) {
		const string = new DataView(memory.read(entry, 4).buffer).getUint32(0, true);
		if (!string) return strings;
		strings.push(memory.read_string(string));
	}
}

async function readv(proc: Process, fd: number, pointer: number, count: number, position: number): Promise<number> {
	const buffers = iovecs(memory_of(proc), pointer, count);
	const data = new Uint8Array(total_length(buffers));
	const length = await ksys_read(proc, fd, data, position);
	scatter(buffers, data.subarray(0, length));
	return length;
}

/** Write for a program that didn't ask for errors about nothing reading it, i.e. what `pipe_write` does */
async function write(proc: Process, fd: number, data: Uint8Array): Promise<number> {
	try {
		return Number(await ksys(proc, 'write', fd, data, -1));
	} catch (error) {
		if ((error as { code?: string }).code == 'EPIPE') proc.kill(Signal.PIPE);
		throw error;
	}
}

function process_of(proc: Process, pid: number): Process {
	const target = pid ? processes.get(pid) : proc;
	if (!target) throw withErrno('ESRCH');
	return target;
}

/** Signal a thread, which is a whole process here, i.e. `do_tkill` */
function tkill(proc: Process, tid: number, signal: number): number {
	if (tid <= 0) throw withErrno('EINVAL');
	kill(tid, signal && signal_of(signal), proc, info_from(proc, SignalCode.ThreadKill));
	return 0;
}

/** Signal a process with a value, i.e. `do_rt_sigqueueinfo` */
function sigqueue(proc: Process, pid: number, signal: number, pointer: number): number {
	const { code, pid: from, uid, value } = memory_of(proc).struct(SigInfo, pointer);
	const from_kernel = (code as number) >= 0 || code == SignalCode.ThreadKill;
	if (from_kernel && pid != proc.pid) throw withErrno('EPERM');
	if (pid <= 0) throw withErrno('ESRCH');
	kill(pid, signal && signal_of(signal), proc, { code, pid: from, uid, value });
	return 0;
}

/** Wait for a blocked signal, i.e. `do_sigtimedwait` */
async function sigtimedwait(proc: Process, set_pointer: number, pointer: number, timeout: number, size: number): Promise<number> {
	const memory = memory_of(proc);
	const set = get_sigset(memory, set_pointer, size) & ~sigset_of(Signal.KILL, Signal.STOP);
	const previous = proc.blocked;
	let taken: PendingSignal | undefined;

	// Nothing else can happen to the signals while they are waited for
	proc.set_blocked(previous | set);
	try {
		await wait_event_any([proc.held_wait], () => !!(taken = proc.dequeue_signal(set)), proc, timeout_of(proc, Timespec, timeout));
	} finally {
		proc.set_blocked(previous);
	}

	if (!taken) throw withErrno('EAGAIN');
	if (pointer) put_siginfo(memory, pointer, taken);
	return taken.signal;
}

/** Leave what a signal says at a pointer, i.e. `copy_siginfo_to_user` */
function put_siginfo(memory: ProcessMemory, pointer: number, { signal, code, pid = 0, uid = 0, status, value = 0 }: PendingSignal): void {
	memory.range(pointer, siginfo_size).fill(0);
	Object.assign(memory.struct(SigInfo, pointer), { signo: signal, code, pid, uid, value: status ?? value });
}

async function accept(proc: Process, fd: number, address: number, length: number, flags: number): Promise<number> {
	const memory = memory_of(proc);
	const accepted = Number(await ksys(proc, 'accept', fd, flags));
	if (address) put_sized(memory, address, length, thread_of(proc).answer);
	return accepted;
}

async function do_poll(proc: Process, pointer: number, count: number, timeout: number): Promise<number> {
	const memory = memory_of(proc);
	const entries = Array.from({ length: count }, (_, i) => memory.struct(Pollfd, pointer + i * Pollfd.size));
	const fds = entries.map(({ fd, events }) => ({ fd, events }));
	const ready = await ksys(proc, 'poll', fds, timeout);

	const { answer } = thread_of(proc);
	const revents = new Uint16Array(answer.buffer, answer.byteOffset, count);
	entries.forEach((entry, i) => (entry.revents = revents[i]));
	return Number(ready);
}

/** The events that each set of `select` is for, and what counts as one of them, i.e. `POLLIN_SET` and the others */
const select_sets = [
	{ wants: EPOLLIN, accepts: EPOLLIN | EPOLLHUP | EPOLLERR },
	{ wants: EPOLLOUT, accepts: EPOLLOUT | EPOLLERR },
	{ wants: EPOLLPRI, accepts: EPOLLPRI },
];

async function do_select(proc: Process, count: number, pointers: number[], timeout: number): Promise<number> {
	const memory = memory_of(proc);
	const sets = select_sets.flatMap((set, i) => (pointers[i] ? [{ ...set, bits: memory.range(pointers[i], Math.ceil(count / 8)) }] : []));

	const fds: { fd: number; events: number }[] = [];
	for (let fd = 0; fd < count; fd++) {
		const events = sets.reduce((mask, { wants, bits }) => (bits[fd >> 3] & (1 << (fd & 7)) ? mask | wants : mask), 0);
		if (events) fds.push({ fd, events });
	}

	await ksys(proc, 'poll', fds, timeout);

	const { answer } = thread_of(proc);
	const revents = new Uint16Array(answer.buffer, answer.byteOffset, fds.length);
	for (const { bits } of sets) bits.fill(0);

	let ready = 0;
	for (const [i, { fd, events }] of fds.entries()) {
		for (const { wants, accepts, bits } of sets) {
			if (!(events & wants) || !(revents[i] & accepts)) continue;
			bits[fd >> 3] |= 1 << (fd & 7);
			ready++;
		}
	}
	return ready;
}

async function do_epoll_wait(proc: Process, fd: number, pointer: number, count: number, timeout: number): Promise<number> {
	const memory = memory_of(proc);
	const events = await epoll_wait(proc, fd, count, timeout);
	for (const [i, event] of events.entries()) Object.assign(memory.struct(EpollEvent, pointer + i * EpollEvent.size), event);
	return events.length;
}

function capabilities_header(proc: Process, pointer: number): CapHeader {
	const header = memory_of(proc).struct(CapHeader, pointer);
	if (header.version != capabilityVersion) throw withErrno('EINVAL');
	return header;
}

const getpid = (proc: Process): number => proc.pid;
const nothing = (): number => 0;

const handlers: Record<string, (proc: Process, ...args: number[]) => ReturnType<SyscallHandler<never>>> = {
	// Memory
	SYS_mmap(proc, _address, length, protection, flags, fd, offset) {
		const file = flags & MapFlag.Anonymous ? undefined : fget(proc.context, fd);
		return memory_of(proc).mmap(proc.context, length, protection, flags, file, offset);
	},
	SYS_munmap: (proc, address, length) => memory_of(proc).munmap(address, length),
	SYS_mremap: (proc, address, old_length, length, flags) => memory_of(proc).mremap(address, old_length, length, flags),
	SYS_mprotect: (proc, address, length, protection) => memory_of(proc).mprotect(address, length, protection),
	SYS_msync: (proc, address, length, flags) => memory_of(proc).msync(address, length, flags),
	SYS_madvise: nothing,
	/** There is no break to move, which makes the C library use `mmap` */
	SYS_brk: nothing,

	// Files
	SYS_open: (proc, path, flags, mode) => ksys(proc, 'open', path_of(proc, path), flags, mode),
	SYS_openat: (proc, dirfd, path, flags, mode) => at(proc, dirfd, path, path => ksys(proc, 'open', path, flags, mode)),
	SYS_openat2(proc, dirfd, path, pointer, size) {
		const { flags, mode, resolve } = read_versioned(proc, OpenHow, pointer, size);
		return ksys(proc, 'openat2', dirfd, string_of(proc, path), Number(flags), Number(mode), Number(resolve));
	},
	SYS_close_range: (proc, first, last, flags) => ksys(proc, 'close_range', first >>> 0, last >>> 0, flags),
	SYS_memfd_create: (proc, name, flags) => ksys(proc, 'memfd_create', string_of(proc, name), flags),
	SYS_close: (proc, fd) => ksys(proc, 'close', fd),
	SYS_read: (proc, fd, pointer, count) => ksys_read(proc, fd, memory_of(proc).range(pointer, count), -1),
	SYS_pread64: (proc, fd, pointer, count, offset) => {
		if (offset < 0) throw withErrno('EINVAL');
		return ksys_read(proc, fd, memory_of(proc).range(pointer, count), offset);
	},
	SYS_readv: (proc, fd, pointer, count) => readv(proc, fd, pointer, count, -1),
	SYS_preadv(proc, fd, pointer, count, offset) {
		fget(proc.context, fd);
		if (offset < 0) throw withErrno('EINVAL');
		return readv(proc, fd, pointer, count, offset);
	},
	SYS_write: (proc, fd, pointer, count) => write(proc, fd, memory_of(proc).read(pointer, count)),
	SYS_pwrite64: (proc, fd, pointer, count, offset) => {
		if (offset < 0) throw withErrno('EINVAL');
		return ksys(proc, 'write', fd, memory_of(proc).read(pointer, count), offset);
	},
	SYS_writev: (proc, fd, pointer, count) => write(proc, fd, gather(iovecs(memory_of(proc), pointer, count))),
	SYS_pwritev(proc, fd, pointer, count, offset) {
		fget(proc.context, fd);
		if (offset < 0) throw withErrno('EINVAL');
		return ksys(proc, 'write', fd, gather(iovecs(memory_of(proc), pointer, count)), offset);
	},
	SYS_lseek: (proc, fd, offset, whence) => ksys(proc, 'lseek', fd, offset, whence),
	SYS_truncate: (proc, path, length) => ksys(proc, 'truncate', path_of(proc, path), length),
	SYS_ftruncate: (proc, fd, length) => ksys(proc, 'ftruncate', fd, length),
	SYS_fsync: (proc, fd) => ksys(proc, 'fsync', fd),
	SYS_fdatasync: (proc, fd) => ksys(proc, 'fdatasync', fd),
	SYS_fallocate: (proc, fd, mode, offset, length) => ksys(proc, 'fallocate', fd, mode, offset, length),
	/** Nothing is read before it is asked for, so there is nothing to do with advice */
	SYS_fadvise(proc, fd) {
		if (isFIFO(fget(proc.context, fd).inode)) throw withErrno('ESPIPE');
		return 0;
	},
	SYS_copy_file_range: copy_file_range,
	SYS_sendfile: sendfile,
	SYS_sync: proc => ksys(proc, 'sync'),
	SYS_syncfs: (proc, fd) => ksys(proc, 'syncfs', fd),
	SYS_dup: (proc, fd) => ksys(proc, 'dup', fd),
	SYS_dup2: (proc, from, to) => ksys(proc, 'dup2', from, to),
	SYS_dup3(proc, from, to, flags) {
		if (from == to || flags & ~O_CLOEXEC) throw withErrno('EINVAL');
		const duplicate = ksys(proc, 'dup2', from, to);
		proc.set_close_on_exec(to, !!(flags & O_CLOEXEC));
		return duplicate;
	},
	SYS_pipe: (proc, pointer) => fill(proc, pointer, 'pipe', 0),
	SYS_pipe2: (proc, pointer, flags) => fill(proc, pointer, 'pipe', flags),
	SYS_fcntl(proc, fd, command: FcntlCommand, arg) {
		switch (command) {
			case FcntlCommand.GetLock:
			case FcntlCommand.GetFileLock:
				return fill(proc, arg, 'fcntl', fd, command, read_flock(memory_of(proc).range(arg, Flock.size)));
			case FcntlCommand.SetLock:
			case FcntlCommand.SetLockWait:
			case FcntlCommand.SetFileLock:
			case FcntlCommand.SetFileLockWait:
				return ksys(proc, 'fcntl', fd, command, read_flock(memory_of(proc).range(arg, Flock.size)));
			default:
				// Everything else takes an `int`, and what is above that can be anything
				return ksys(proc, 'fcntl', fd, command, Number(BigInt.asIntN(32, BigInt(arg))));
		}
	},
	SYS_mount(proc, source, path, type, flags, data) {
		const text = (pointer: number): string => (pointer ? string_of(proc, pointer) : '');
		return ksys(proc, 'mount', text(source), path_of(proc, path), text(type), flags, text(data));
	},
	SYS_umount2: (proc, path, flags) => ksys(proc, 'umount', path_of(proc, path), flags),
	SYS_pivot_root: (proc, new_root, put_old) => ksys(proc, 'pivot_root', path_of(proc, new_root), path_of(proc, put_old)),
	SYS_fsopen: (proc, type, flags) => ksys(proc, 'fsopen', string_of(proc, type), flags),
	SYS_fsconfig: fsconfig,
	SYS_fsmount: (proc, fd, flags, attributes) => ksys(proc, 'fsmount', fd, flags, attributes >>> 0),
	SYS_fspick: (proc, dirfd, path, flags) => ksys(proc, 'fspick', dirfd, string_of(proc, path), flags),
	SYS_open_tree: (proc, dirfd, path, flags) => ksys(proc, 'open_tree', dirfd, string_of(proc, path), flags >>> 0),
	SYS_open_tree_attr(proc, dirfd, path, flags, pointer, size) {
		if (!pointer && size) throw withErrno('EINVAL');
		return ksys(proc, 'open_tree_attr', dirfd, string_of(proc, path), flags >>> 0, pointer ? read_attributes(proc, pointer, size) : undefined);
	},
	SYS_move_mount(proc, from_fd, from, to_fd, to, flags) {
		const text = (pointer: number): string => (pointer ? string_of(proc, pointer) : '');
		return ksys(proc, 'move_mount', from_fd, text(from), to_fd, text(to), flags);
	},
	SYS_mount_setattr: (proc, dirfd, path, flags, pointer, size) =>
		ksys(proc, 'mount_setattr', dirfd, string_of(proc, path), flags, read_attributes(proc, pointer, size)),
	SYS_statmount: (proc, request, pointer, size, flags) => fill(proc, pointer, 'statmount', read_mount_request(proc, request), size >>> 0, flags),
	async SYS_listmount(proc, request, pointer, count, flags) {
		const memory = memory_of(proc);
		const given = await ksys(proc, 'listmount', read_mount_request(proc, request), count >>> 0, flags);
		memory.write(pointer, thread_of(proc).answer);
		return given;
	},
	SYS_flock: (proc, fd, operation) => ksys(proc, 'flock', fd, operation),
	async SYS_ioctl(proc, fd, request, pointer) {
		const memory = memory_of(proc);
		const command = request >>> 0;
		const argument = gather_ioctl(command, pointer, memory);
		let value;
		try {
			value = await ksys(proc, 'ioctl', fd, command, argument);
		} catch (error) {
			if (error instanceof AnsweredError) scatter_ioctl(command, pointer, thread_of(proc).answer, memory);
			throw error;
		}
		scatter_ioctl(command, pointer, thread_of(proc).answer, memory);
		return value;
	},
	SYS_poll: do_poll,
	SYS_ppoll: (proc, fds, count, timeout, mask, size) =>
		with_sigmask(proc, mask, size, () => do_poll(proc, fds, count, timeout_of(proc, Timespec, timeout))),
	SYS_select: (proc, count, read, write, except, timeout) => do_select(proc, count, [read, write, except], timeout_of(proc, Timeval, timeout)),
	SYS_pselect6(proc, count, read, write, except, timeout, signals) {
		const { mask, size } = signals ? memory_of(proc).struct(SigsetArgument, signals) : { mask: 0, size: 0 };
		return with_sigmask(proc, mask, size, () => do_select(proc, count, [read, write, except], timeout_of(proc, Timespec, timeout)));
	},

	// Events
	SYS_eventfd: (proc, count) => ksys(proc, 'eventfd', count, 0),
	SYS_eventfd2: (proc, count, flags) => ksys(proc, 'eventfd', count, flags),
	SYS_timerfd_create: (proc, clock, flags) => ksys(proc, 'timerfd_create', clock, flags),
	SYS_timerfd_settime(proc, fd, flags, pointer, old_pointer) {
		const memory = memory_of(proc);
		const previous = timerfd_settime(proc, fd, flags, read_itimerspec(memory, pointer));
		if (old_pointer) put_itimerspec(memory, old_pointer, previous);
		return 0;
	},
	SYS_timerfd_gettime(proc, fd, pointer) {
		put_itimerspec(memory_of(proc), pointer, timerfd_gettime(proc, fd));
		return 0;
	},
	SYS_epoll_create(proc, size) {
		if (size <= 0) throw withErrno('EINVAL');
		return ksys(proc, 'epoll_create', 0);
	},
	SYS_epoll_create1: (proc, flags) => ksys(proc, 'epoll_create', flags),
	SYS_epoll_ctl(proc, epfd, op: EpollOp, fd, pointer) {
		const { events, data } = op == EpollOp.Delete ? { events: 0, data: 0n } : memory_of(proc).struct(EpollEvent, pointer);
		return ksys(proc, 'epoll_ctl', epfd, op, fd, { events, data });
	},
	SYS_epoll_wait: do_epoll_wait,
	SYS_epoll_pwait: (proc, fd, pointer, count, timeout, mask, size) =>
		with_sigmask(proc, mask, size, () => do_epoll_wait(proc, fd, pointer, count, timeout)),
	SYS_epoll_pwait2: (proc, fd, pointer, count, timeout, mask, size) =>
		with_sigmask(proc, mask, size, () => do_epoll_wait(proc, fd, pointer, count, timeout_of(proc, Timespec, timeout))),

	SYS_inotify_init: proc => ksys(proc, 'inotify_init', 0),
	SYS_inotify_init1: (proc, flags) => ksys(proc, 'inotify_init', flags),
	SYS_inotify_add_watch: (proc, fd, path, mask) => ksys(proc, 'inotify_add_watch', fd, path_of(proc, path), mask >>> 0),
	SYS_inotify_rm_watch: (proc, fd, wd) => ksys(proc, 'inotify_rm_watch', fd, wd),
	SYS_signalfd: (proc, fd, mask, size) => ksys(proc, 'signalfd', fd, get_sigset(memory_of(proc), mask, size), 0),
	SYS_signalfd4: (proc, fd, mask, size, flags) => ksys(proc, 'signalfd', fd, get_sigset(memory_of(proc), mask, size), flags),

	// Metadata
	SYS_stat: (proc, path, pointer) => fill(proc, pointer, 'stat', path_of(proc, path)),
	SYS_lstat: (proc, path, pointer) => fill(proc, pointer, 'lstat', path_of(proc, path)),
	SYS_fstat: (proc, fd, pointer) => fill(proc, pointer, 'fstat', fd),
	async SYS_newfstatat(proc, dirfd, path, pointer, flags) {
		const memory = memory_of(proc);
		await do_fstatat(proc, dirfd, path, flags);
		memory.write(pointer, thread_of(proc).answer);
		return 0;
	},
	/** What programs from before WALI had `newfstatat` import */
	SYS_fstatat: (proc, dirfd, path, pointer, flags) => handlers.SYS_newfstatat(proc, dirfd, path, pointer, flags),
	SYS_name_to_handle_at: name_to_handle_at,
	SYS_open_by_handle_at: open_by_handle_at,
	SYS_statx: (proc, dirfd, path, flags, mask, pointer) => do_statx(proc, dirfd, path, flags, mask, pointer),
	SYS_statfs: (proc, path, pointer) => fill(proc, pointer, 'statfs', path_of(proc, path)),
	SYS_fstatfs: (proc, fd, pointer) => fill(proc, pointer, 'fstatfs', fd),
	SYS_access: (proc, path, mode) => ksys(proc, 'access', path_of(proc, path), mode),
	SYS_faccessat: (proc, dirfd, path, mode) => at(proc, dirfd, path, path => ksys(proc, 'access', path, mode)),
	SYS_faccessat2: (proc, dirfd, path, mode, flags) => at(proc, dirfd, path, path => ksys(proc, 'access', path, mode), flags),
	SYS_chmod: (proc, path, mode) => ksys(proc, 'chmod', path_of(proc, path), mode),
	SYS_fchmod: (proc, fd, mode) => ksys(proc, 'fchmod', fd, mode),
	SYS_fchmodat: (proc, dirfd, path, mode) => at(proc, dirfd, path, path => ksys(proc, 'chmod', path, mode)),
	SYS_chown: (proc, path, uid, gid) => ksys(proc, 'chown', path_of(proc, path), uid, gid),
	SYS_fchown: (proc, fd, uid, gid) => ksys(proc, 'fchown', fd, uid, gid),
	SYS_lchown: (proc, path, uid, gid) => ksys(proc, 'chown', path_of(proc, path), uid, gid, true),
	SYS_fchownat(proc, dirfd, path, uid, gid, flags) {
		if (is_descriptor(proc, dirfd, path, flags)) {
			chown_file(fget_raw(proc.context, dirfd), uid, gid);
			return 0;
		}
		return at(proc, dirfd, path, path => ksys(proc, 'chown', path, uid, gid, !!(flags & AtFlag.NoFollow)), flags);
	},
	SYS_umask: (proc, mask) => ksys(proc, 'umask', mask),
	SYS_utimensat: (proc, dirfd, path, times, flags) => do_utimes(proc, dirfd, path, read_times(memory_of(proc), times), flags),
	SYS_futimesat: (proc, dirfd, path, times) => do_utimes(proc, dirfd, path, read_timevals(memory_of(proc), times), 0),
	SYS_utimes: (proc, path, times) => do_utimes(proc, AT_FDCWD, path, read_timevals(memory_of(proc), times), 0),

	SYS_getxattr: (proc, path, name, pointer, size) => fill_xattr(proc, pointer, size, 'getxattr', path_of(proc, path), string_of(proc, name), false),
	SYS_lgetxattr: (proc, path, name, pointer, size) => fill_xattr(proc, pointer, size, 'getxattr', path_of(proc, path), string_of(proc, name), true),
	SYS_setxattr: (proc, path, name, pointer, size) =>
		ksys(proc, 'setxattr', path_of(proc, path), string_of(proc, name), memory_of(proc).read(pointer, size), false),
	SYS_lsetxattr: (proc, path, name, pointer, size) =>
		ksys(proc, 'setxattr', path_of(proc, path), string_of(proc, name), memory_of(proc).read(pointer, size), true),
	SYS_removexattr: (proc, path, name) => ksys(proc, 'removexattr', path_of(proc, path), string_of(proc, name), false),
	SYS_lremovexattr: (proc, path, name) => ksys(proc, 'removexattr', path_of(proc, path), string_of(proc, name), true),
	SYS_listxattr: (proc, path, pointer, size) => fill_xattr(proc, pointer, size, 'listxattr', path_of(proc, path), false),
	SYS_llistxattr: (proc, path, pointer, size) => fill_xattr(proc, pointer, size, 'listxattr', path_of(proc, path), true),
	SYS_fgetxattr: (proc, fd, name, pointer, size) =>
		at_file(proc, fd, path => fill_xattr(proc, pointer, size, 'getxattr', path, string_of(proc, name), false)),
	SYS_fsetxattr: (proc, fd, name, pointer, size) =>
		at_file(proc, fd, path => ksys(proc, 'setxattr', path, string_of(proc, name), memory_of(proc).read(pointer, size), false)),
	SYS_fremovexattr: (proc, fd, name) => at_file(proc, fd, path => ksys(proc, 'removexattr', path, string_of(proc, name), false)),
	SYS_flistxattr: (proc, fd, pointer, size) => at_file(proc, fd, path => fill_xattr(proc, pointer, size, 'listxattr', path, false)),

	// Directories and names
	SYS_getdents64: (proc, fd, pointer, size) => ksys_getdents(proc, fd, memory_of(proc).range(pointer, size)),
	SYS_mkdir: (proc, path, mode) => ksys(proc, 'mkdir', path_of(proc, path), mode),
	SYS_mkdirat: (proc, dirfd, path, mode) => at(proc, dirfd, path, path => ksys(proc, 'mkdir', path, mode)),
	SYS_mknod: (proc, path, mode, dev) => ksys(proc, 'mknod', path_of(proc, path), mode, dev),
	SYS_mknodat: (proc, dirfd, path, mode, dev) => at(proc, dirfd, path, path => ksys(proc, 'mknod', path, mode, dev)),
	SYS_rmdir: (proc, path) => ksys(proc, 'rmdir', path_of(proc, path)),
	SYS_unlink: (proc, path) => ksys(proc, 'unlink', path_of(proc, path)),
	SYS_unlinkat: (proc, dirfd, path, flags) => at(proc, dirfd, path, path => ksys(proc, flags & AtFlag.RemoveDirectory ? 'rmdir' : 'unlink', path)),
	SYS_rename: (proc, from, to) => ksys(proc, 'rename', path_of(proc, from), path_of(proc, to)),
	SYS_renameat: do_rename,
	SYS_renameat2: do_rename,
	SYS_link: (proc, target, path) => ksys(proc, 'link', path_of(proc, target), path_of(proc, path)),
	SYS_linkat: (proc, target_fd, target, dirfd, path, flags) =>
		at_both(proc, [target_fd, target, flags], [dirfd, path], (target, path) => ksys(proc, 'link', target, path, !!(flags & AtFlag.Follow))),
	SYS_symlink: (proc, target, path) => ksys(proc, 'symlink', path_of(proc, target), path_of(proc, path)),
	SYS_symlinkat: (proc, target, dirfd, path) => at(proc, dirfd, path, path => ksys(proc, 'symlink', path_of(proc, target), path)),
	SYS_readlink: (proc, path, pointer, size) => fill_part(proc, pointer, size, 'readlink', path_of(proc, path)),
	SYS_readlinkat(proc, dirfd, path, pointer, size) {
		if (is_descriptor(proc, dirfd, path, AtFlag.EmptyPath) && !isSymbolicLink(fget_raw(proc.context, dirfd).inode)) throw withErrno('ENOENT');
		return at(proc, dirfd, path, path => fill_part(proc, pointer, size, 'readlink', path), AtFlag.EmptyPath);
	},
	SYS_chdir: (proc, path) => ksys(proc, 'chdir', path_of(proc, path)),
	SYS_fchdir: (proc, fd) => ksys(proc, 'fchdir', fd),
	SYS_chroot: (proc, path) => ksys(proc, 'chroot', path_of(proc, path)),
	SYS_getcwd(proc, pointer, size) {
		const path = encodeUTF8(proc.cwd + '\0');
		if (path.byteLength > size) throw withErrno('ERANGE');
		memory_of(proc).write(pointer, path);
		return path.byteLength;
	},

	// Sockets
	SYS_socket: (proc, family, type, protocol) => ksys(proc, 'socket', family, type, protocol),
	SYS_socketpair: (proc, family, type, protocol, pointer) => fill(proc, pointer, 'socketpair', family, type, protocol),
	SYS_bind: (proc, fd, address, length) => ksys(proc, 'bind', fd, memory_of(proc).read(address, length)),
	SYS_connect: (proc, fd, address, length) => ksys(proc, 'connect', fd, memory_of(proc).read(address, length)),
	SYS_listen: (proc, fd, backlog) => ksys(proc, 'listen', fd, backlog),
	SYS_accept: (proc, fd, address, length) => accept(proc, fd, address, length, 0),
	SYS_accept4: accept,
	SYS_getsockname: (proc, fd, address, length) => fill_sized(proc, address, length, 'getsockname', fd),
	SYS_getpeername: (proc, fd, address, length) => fill_sized(proc, address, length, 'getpeername', fd),
	SYS_shutdown: (proc, fd, how) => ksys(proc, 'shutdown', fd, how),
	SYS_setsockopt: (proc, fd, level, option, value, length) =>
		ksys(proc, 'setsockopt', fd, level, option, read_option(proc, level, option, value, length)),
	SYS_getsockopt(proc, fd, level, option, value, length) {
		const size = new DataView(memory_of(proc).read(length, 4).buffer).getInt32(0, true);
		return fill_sized(proc, value, length, 'getsockopt', fd, level, option, size);
	},
	SYS_sendto(proc, fd, pointer, count, flags, address, length) {
		const memory = memory_of(proc);
		const name = address ? memory.read(address, length) : undefined;
		return ksys(proc, 'sendmsg', fd, { data: memory.read(pointer, count), name }, flags);
	},
	async SYS_recvfrom(proc, fd, pointer, count, flags, address, length) {
		const memory = memory_of(proc);
		const received = await ksys(proc, 'recvmsg', fd, count, 0, flags);
		const { data, name } = read_received(thread_of(proc).answer);
		memory.write(pointer, data);
		if (address) put_sized(memory, address, length, name);
		return received;
	},
	SYS_sendmsg(proc, fd, pointer, flags) {
		const memory = memory_of(proc);
		const { name, namelen, iov, iovlen, control, controllen } = memory.struct(Msghdr, pointer);
		const message = {
			data: gather(iovecs(memory, iov, iovlen)),
			name: name ? memory.read(name, namelen) : undefined,
			control: control ? memory.read(control, controllen) : undefined,
		};
		return ksys(proc, 'sendmsg', fd, message, flags);
	},
	async SYS_recvmsg(proc, fd, pointer, flags) {
		const memory = memory_of(proc);
		const header = memory.struct(Msghdr, pointer);
		const buffers = iovecs(memory, header.iov, header.iovlen);
		const received = await ksys(proc, 'recvmsg', fd, total_length(buffers), header.control ? header.controllen : 0, flags);

		const { data, name, control, flags: received_flags } = read_received(thread_of(proc).answer);
		scatter(buffers, data);
		if (header.name) {
			memory.write(header.name, name.subarray(0, header.namelen));
			header.namelen = name.byteLength;
		}
		if (header.control) memory.write(header.control, control);

		Object.assign(header, { controllen: control.byteLength, flags: received_flags });
		return received;
	},

	// Processes
	SYS_exit: (proc, code) => ksys(proc, 'exit', code),
	SYS_exit_group: (proc, code) => ksys(proc, 'exit', code),
	SYS_getpid: getpid,
	SYS_getppid: proc => proc.ppid,
	SYS_getuid: proc => ksys(proc, 'getuid'),
	SYS_geteuid: proc => ksys(proc, 'geteuid'),
	SYS_getgid: proc => ksys(proc, 'getgid'),
	SYS_getegid: proc => ksys(proc, 'getegid'),
	SYS_setuid: setuid,
	SYS_setgid: setgid,
	SYS_setreuid: setreuid,
	SYS_setregid: setregid,
	SYS_setresuid: setresuid,
	SYS_setresgid: setresgid,
	SYS_getresuid(proc, ...pointers) {
		const { uid, euid, suid } = proc.context.credentials;
		return put_words(memory_of(proc), [uid, euid, suid], pointers.slice(0, 3));
	},
	SYS_getresgid(proc, ...pointers) {
		const { gid, egid, sgid } = proc.context.credentials;
		return put_words(memory_of(proc), [gid, egid, sgid], pointers.slice(0, 3));
	},
	SYS_getgroups(proc, count, pointer) {
		const { groups } = proc.context.credentials;
		if (!count) return groups.length;
		if (count < groups.length) throw withErrno('EINVAL');
		memory_of(proc).write(pointer, new Uint8Array(new Uint32Array(groups).buffer));
		return groups.length;
	},
	SYS_setgroups(proc, count, pointer) {
		setgroups(proc, Array.from(new Uint32Array(memory_of(proc).read(pointer, count * 4).buffer)));
		return 0;
	},
	SYS_prctl: prctl,
	/** A process only has one thread */
	SYS_gettid: getpid,
	SYS_set_tid_address: getpid,
	SYS_getpgrp: proc => proc.pgid,
	SYS_getpgid: (proc, pid) => process_of(proc, pid).pgid,
	SYS_getsid: (proc, pid) => process_of(proc, pid).sid,
	SYS_setsid: setsid,
	SYS_setpgid: setpgid,
	async SYS_execve(proc, path, argv, envp) {
		const memory = memory_of(proc);
		const env = strings_of(memory, envp).map(entry => {
			const [, name, value] = /^([^=]*)=?([^]*)$/.exec(entry)!;
			return [name, value];
		});
		await execve(proc, path_of(proc, path), strings_of(memory, argv), Object.fromEntries(env) as Record<string, string>);
		return 0;
	},
	async SYS_wait4(proc, pid, status_pointer, options, usage) {
		const memory = memory_of(proc);
		const result = await proc.wait_child(pid, options);
		if (!result) return 0;
		if (status_pointer) memory.write(status_pointer, new Uint8Array(new Int32Array([result.status]).buffer));
		if (usage) memory.range(usage, rusage_size).fill(0);
		return result.child.pid;
	},
	async SYS_waitid(proc, target, id, pointer, options, usage) {
		const memory = memory_of(proc);
		const found = await ksys(proc, 'waitid', target, id, options);
		if (found && usage) memory.range(usage, rusage_size).fill(0);
		if (!pointer) return 0;

		const { answer } = thread_of(proc);
		const { cause = 0, pid = 0, uid = 0, status = 0 } = found ? new WaitInfo(answer.slice().buffer) : {};
		Object.assign(memory.struct(SigInfo, pointer), { signo: found ? Signal.CHLD : 0, errno: 0, code: cause, pid, uid, value: status });
		return 0;
	},
	SYS_pidfd_open: (proc, pid, flags) => ksys(proc, 'pidfd_open', pid, flags),
	SYS_pidfd_getfd: (proc, fd, target, flags) => ksys(proc, 'pidfd_getfd', fd, target, flags),
	SYS_pidfd_send_signal(proc, fd, signal, pointer, flags) {
		if (!pointer) return ksys(proc, 'pidfd_send_signal', fd, signal, flags);
		const { signo, code, pid, uid, value } = memory_of(proc).struct(SigInfo, pointer);
		if (signo != signal) throw withErrno('EINVAL');
		pidfd_send_signal(proc, fd, signal, { code, pid, uid, value }, flags);
		return 0;
	},
	SYS_nanosleep: (proc, pointer, remaining) => sleep(proc, time_of(memory_of(proc).struct(Timespec, pointer)), remaining),
	SYS_clock_nanosleep(proc, clock, flags, pointer, remaining) {
		const time = time_of(memory_of(proc).struct(Timespec, pointer));
		if (!(flags & TimerFlag.Absolute)) return sleep(proc, time, remaining);

		return sleep(proc, Math.max(0, time - clock_now(clock)), 0);
	},
	SYS_sched_yield: nothing,
	SYS_sched_getaffinity: getaffinity,
	SYS_getpriority: getpriority,
	SYS_setpriority: setpriority,
	SYS_ioprio_get: ioprio_get,
	SYS_ioprio_set: ioprio_set,
	SYS_getrlimit: (proc, resource, pointer) => prlimit(proc, 0, resource, 0, pointer),
	SYS_setrlimit: (proc, resource, pointer) => prlimit(proc, 0, resource, pointer, 0),
	SYS_prlimit64: prlimit,
	/** What a process uses isn't counted */
	SYS_getrusage(proc, _who, pointer) {
		memory_of(proc).range(pointer, rusage_size).fill(0);
		return 0;
	},
	SYS_capget(proc, header, data) {
		const { pid } = capabilities_header(proc, header);
		return data ? fill(proc, data, 'capget', pid) : 0;
	},
	SYS_capset(proc, header, data) {
		const { pid } = capabilities_header(proc, header);
		const { effective, permitted, inheritable } = memory_of(proc).struct(CapData, data);
		return ksys(proc, 'capset', pid, effective, permitted, inheritable);
	},

	// Signals
	SYS_kill: (proc, pid, signal) => ksys(proc, 'kill', pid, signal),
	SYS_tkill: tkill,
	SYS_tgkill: (proc, _tgid, tid, signal) => tkill(proc, tid, signal),
	SYS_rt_sigqueueinfo: sigqueue,
	SYS_rt_tgsigqueueinfo: (proc, _tgid, tid, signal, info) => sigqueue(proc, tid, signal, info),
	SYS_rt_sigaction(proc, number, pointer, old_pointer, size) {
		if (size != sigset_size) throw withErrno('EINVAL');
		const memory = memory_of(proc);
		const signal = signal_of(number);
		const previous = proc.actions.get(signal);

		if (pointer) {
			const { handler, flags, restorer, mask } = memory.struct(KSigaction, pointer);
			proc.set_action(signal, { handler, flags, restorer, mask: mask << 1n });
		}

		if (old_pointer) {
			const { handler, flags, restorer, mask } =
				previous ?? ({ handler: SIG_DFL, flags: 0, restorer: 0, mask: 0n } satisfies SignalDisposition);
			Object.assign(memory.struct(KSigaction, old_pointer), { handler, flags, restorer, mask: mask >> 1n });
		}
		return 0;
	},
	SYS_rt_sigprocmask(proc, command: SignalMaskCommand, pointer, old_pointer, size) {
		const memory = memory_of(proc);
		const previous = proc.blocked;

		if (pointer) {
			const mask = get_sigset(memory, pointer, size);
			switch (command) {
				case SignalMaskCommand.Block:
					proc.set_blocked(previous | mask);
					break;
				case SignalMaskCommand.Unblock:
					proc.set_blocked(previous & ~mask);
					break;
				case SignalMaskCommand.Set:
					proc.set_blocked(mask);
					break;
				default:
					throw withErrno('EINVAL');
			}
		}

		if (old_pointer) put_sigset(memory, old_pointer, size, previous);
		return 0;
	},
	SYS_rt_sigtimedwait: sigtimedwait,
	SYS_rt_sigpending(proc, pointer, size) {
		put_sigset(memory_of(proc), pointer, size, proc.held);
		return 0;
	},
	SYS_rt_sigsuspend: (proc, pointer, size) => with_sigmask(proc, pointer, size, () => wait_event_any([], () => false, proc).then(nothing)),
	SYS_pause: proc => wait_event_any([], () => false, proc).then(nothing),
	/** Handlers run on the usual stack */
	SYS_sigaltstack: nothing,
	/** Take a signal to handle, and leave how to in the region @returns 0 when there are none */
	take_signal(proc) {
		const taken = proc.take_signal();
		if (!taken) return 0;

		const { signal, action, restore } = taken;
		thread_of(proc).put(new Uint8Array(new BigUint64Array([BigInt(action.handler), BigInt(action.flags), restore]).buffer));
		return signal;
	},
	SYS_setitimer(proc, which, pointer, old_pointer) {
		const memory = memory_of(proc);
		const { value, interval } = memory.struct(Itimerval, pointer);
		const previous = proc.setitimer(which, time_of(value), time_of(interval));
		if (!old_pointer) return 0;

		const old = memory.struct(Itimerval, old_pointer);
		Object.assign(old.value, timeval_of(previous.value));
		Object.assign(old.interval, timeval_of(previous.interval));
		return 0;
	},
	SYS_timer_create: timer_create,
	SYS_timer_settime: timer_settime,
	SYS_timer_gettime(proc, id, pointer) {
		put_itimerspec(memory_of(proc), pointer, timer_of(proc, id).setting);
		return 0;
	},
	/** Signals that weren't delivered yet aren't counted */
	SYS_timer_getoverrun(proc, id) {
		timer_of(proc, id);
		return 0;
	},
	SYS_timer_delete(proc, id) {
		timer_of(proc, id).arm({ value: 0, interval: 0 });
		proc.timers.delete(id);
		return 0;
	},
	SYS_alarm: (proc, seconds) => Math.ceil(proc.setitimer(0, seconds * 1000, 0).value / 1000),

	// The system
	SYS_sysinfo: sysinfo,
	SYS_uname: (proc, pointer) => fill(proc, pointer, 'uname'),
	SYS_unshare: (proc, flags) => ksys(proc, 'unshare', flags),
	SYS_setns: (proc, fd, flags) => ksys(proc, 'setns', fd, flags),
	SYS_sethostname: (proc, pointer, length) => ksys(proc, 'sethostname', decodeUTF8(memory_of(proc).read(pointer, length))),
	SYS_setdomainname: (proc, pointer, length) => ksys(proc, 'setdomainname', decodeUTF8(memory_of(proc).read(pointer, length))),
	SYS_reboot: (proc, magic1, magic2, command, argument) =>
		ksys(
			proc,
			'reboot',
			magic1 >>> 0,
			magic2,
			command >>> 0,
			command >>> 0 == (RebootCommand.RestartWith as number) ? string_of(proc, argument).slice(0, 255) : undefined
		),
	SYS_getrandom(proc, pointer, length) {
		// Browsers don't fill shared memory, or more than this at once
		const random = crypto.getRandomValues(new Uint8Array(Math.min(length, 65536)));
		memory_of(proc).write(pointer, random);
		return random.byteLength;
	},
};

/** How long the name and the text of a parameter can be in bytes, with the 0 at the end */
const parameter_size = 256;

function fsconfig(proc: Process, fd: number, command: ConfigCommand, name: number, value: number, extra: number): ReturnType<SyscallHandler<never>> {
	const text = (pointer: number): string => {
		const found = string_of(proc, pointer);
		if (encodeUTF8(found).byteLength >= parameter_size) throw withErrno('EINVAL');
		return found;
	};
	const read_value = (): string | Uint8Array =>
		command == ConfigCommand.SetBinary
			? memory_of(proc).read(value, Math.max(0, Math.min(extra, 1024 * 1024)))
			: command == ConfigCommand.SetString
				? text(value)
				: string_of(proc, value);
	return ksys(proc, 'fsconfig', fd, command, name ? text(name) : undefined, value ? read_value() : undefined, extra);
}

/**
 * Copy a structure that programs can have an older or newer version of, i.e. `copy_struct_from_user`
 * @param smallest the size of the first version in bytes
 */
function read_versioned<T>(
	proc: Process,
	Struct: { new (buffer: ArrayBuffer, offset: number): T; readonly size: number },
	pointer: number,
	size: number,
	smallest: number = Struct.size
): T {
	if (size > 4096) throw withErrno('E2BIG');
	if (size < smallest) throw withErrno('EINVAL');
	const given = memory_of(proc).read(pointer, size);
	if (given.subarray(Struct.size).some(Boolean)) throw withErrno('E2BIG');
	const bytes = new Uint8Array(Struct.size);
	bytes.set(given.subarray(0, Struct.size));
	return new Struct(bytes.buffer, 0);
}

/** i.e. `copy_mnt_id_req` */
function read_mount_request(proc: Process, pointer: number): MountRequest {
	const [size] = new Uint32Array(memory_of(proc).read(pointer, 4).buffer);
	const { fd, mnt_id, param, mnt_ns_id } = read_versioned(proc, RequestArgs, pointer, size, first_request_size);
	return { fd, mount_id: mnt_id, parameter: param, namespace_id: mnt_ns_id };
}

function read_attributes(proc: Process, pointer: number, size: number): MountAttributeChange {
	const { attr_set, attr_clr, propagation, userns_fd } = read_versioned(proc, MountAttributes, pointer, size);
	// Every flag there is fits in 32 bits
	if ((attr_set | attr_clr | propagation) >> 31n) throw withErrno('EINVAL');
	return { set: Number(attr_set), clear: Number(attr_clr), propagation: Number(propagation), user_namespace: Number(userns_fd) };
}

function name_to_handle_at(proc: Process, dirfd: number, path: number, pointer: number, mount_id: number, flags: number): number {
	const { UniqueMountId, Connectable, Identifier } = HandleFlag;
	if (flags & ~(AtFlag.Follow | AtFlag.EmptyPath | UniqueMountId | Connectable | Identifier)) throw withErrno('EINVAL');
	if (flags & Connectable && flags & (Identifier | AtFlag.EmptyPath)) throw withErrno('EINVAL');

	const { context } = proc;
	const target = is_descriptor(proc, dirfd, path, flags)
		? fget_raw(context, dirfd)
		: at(proc, dirfd, path, path => handle_target(context, path, !!(flags & AtFlag.Follow)), flags);

	const memory = memory_of(proc);
	const header = memory.struct(FileHandle, pointer);
	const room = header.handle_bytes;
	if (room > max_handle_size) throw withErrno('EINVAL');

	const handle = name_to_handle(context, target, room, flags);
	Object.assign(header, { handle_bytes: handle.size, handle_type: handle.type });
	memory.write(pointer + FileHandle.size, handle.bytes);
	const { id = 0, unique_id = 0n } = handle.mount ?? {};
	memory.write(mount_id, new Uint8Array((flags & UniqueMountId ? new BigUint64Array([unique_id]) : new Int32Array([id])).buffer));
	if (handle.size > room) throw withErrno('EOVERFLOW');
	return 0;
}

async function open_by_handle_at(proc: Process, mount_fd: number, pointer: number, flags: number): Promise<number> {
	const memory = memory_of(proc);
	const { handle_bytes, handle_type: type } = memory.struct(FileHandle, pointer);
	if (handle_bytes > max_handle_size) throw withErrno('EINVAL');
	const bytes = memory.read(pointer + FileHandle.size, handle_bytes);
	return Number(await open_by_handle(proc, mount_fd, { type, bytes }, flags, (path, flags) => ksys(proc, 'open', path, flags, 0)));
}

interface CloneTargets {
	/** Where the parent wants the id of the child */
	parent_tid: number;
	/** Where the parent wants the descriptor of the child */
	pidfd: number;
}

/** Copy a process. This is given where the program is, since only its thread knows. */
async function do_clone(proc: Process, state: ProgramState, options: CloneOptions, { parent_tid, pidfd }: CloneTargets): Promise<number> {
	const flags = options.flags ?? 0;
	const both = CloneFlag.ProcessDescriptor | CloneFlag.SetParentId;
	if ((flags & both) == both && parent_tid == pidfd) throw withErrno('EINVAL');

	const put = (pointer: number, value: number): void => memory_of(proc).write(pointer, new Uint8Array(new Int32Array([value]).buffer));
	const { pid } = await clone(proc, state, {
		...options,
		created(child, descriptor) {
			if (descriptor !== undefined) put(pidfd, descriptor);
			if (flags & CloneFlag.SetParentId && parent_tid) put(parent_tid, child.pid);
		},
	});
	return pid;
}

/** The arguments are in the order that x86-64 has them. There is no other stack to start on, since the copy has its own. */
function sys_clone(proc: Process, state: ProgramState, flags: number, _stack: number, parent_tid: number, child_tid: number): Promise<number> {
	const options = { flags: (flags & ~exit_signal_mask) >>> 0, exit_signal: flags & exit_signal_mask, child_tid };
	return do_clone(proc, state, options, { parent_tid, pidfd: parent_tid });
}

/** Every flag of `clone3`, other than the ones it can't have because `clone` has a signal there */
const clone3_flags = 0xffffff80 & ~CloneFlag.Detached;

/** i.e. `copy_clone_args_from_user` and `clone3_args_valid` */
function sys_clone3(proc: Process, state: ProgramState, pointer: number, size: number): Promise<number> {
	const args = read_versioned(proc, CloneArgs, pointer, size, clone_args_sizes[0]);

	const flags = Number(args.flags & 0xffffffffn);
	const extended = Number(args.flags >> 32n);
	const exit_signal = Number(args.exit_signal);
	const all_extended = Object.values(ExtendedCloneFlag).reduce<number>((all, flag) => (typeof flag == 'number' ? all | flag : all), 0);
	const { IntoCgroup, ClearSignalHandlers } = ExtendedCloneFlag;

	// Processes can't choose their id
	if (args.set_tid || args.set_tid_size) throw withErrno('EINVAL');
	if (exit_signal & ~exit_signal_mask || (flags & ~clone3_flags) >>> 0 || extended & ~all_extended) throw withErrno('EINVAL');
	if (extended & IntoCgroup && (args.cgroup > 0x7fffffffn || size < clone_args_sizes[2])) throw withErrno('EINVAL');
	if (flags & CloneFlag.SharedSignalHandlers && extended & ClearSignalHandlers) throw withErrno('EINVAL');
	if (flags & (CloneFlag.Thread | CloneFlag.SameParent) && exit_signal) throw withErrno('EINVAL');
	if (!args.stack != !args.stack_size) throw withErrno('EINVAL');

	const options = { flags, extended, exit_signal, cgroup: Number(args.cgroup), child_tid: Number(args.child_tid) };
	return do_clone(proc, state, options, { parent_tid: Number(args.parent_tid), pidfd: Number(args.pidfd) });
}

/** Offsets and lengths are `i64`s, which nothing here needs all of */
function narrow(value: number | bigint): number {
	return Number(value);
}

/** Every syscall that a program with linear memory can make */
export const wasm32_syscalls: SyscallTable = new Map<string, SyscallHandler<never>>([
	...Object.entries(handlers).map(
		([name, handler]) => [name, (proc: Process, ...args: (number | bigint)[]) => handler(proc, ...args.map(narrow))] as const
	),
	['SYS_fork', async (proc: Process, state: ProgramState) => (await clone(proc, state)).pid],
	['SYS_vfork', async (proc: Process, state: ProgramState) => (await clone(proc, state, { flags: CloneFlag.SharedMemory | CloneFlag.Wait })).pid],
	['SYS_clone', sys_clone],
	['SYS_clone3', sys_clone3],
	/** Go back to what was blocked before a handler, i.e. `rt_sigreturn` */
	['finish_signal', (proc: Process, mask: SignalSet) => proc.set_blocked(mask)],
]);
