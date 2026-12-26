// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The syscalls of programs with 32-bit pointers into linear memory, named the way they import them.
 * These work out what the pointers are for and leave the rest to the usual syscalls.
 *
 * Structures are laid out like on x86-64, except for the size of the pointers in them.
 */
import { fromFD } from '@zenfs/core/vfs/file';
import { isAbsolute, join } from '@zenfs/core/path';
import type { Syscalls } from '@zenfs/linux/uapi/abi';
import { capabilityVersion, CapData, CapHeader, FcntlCommand, Flock, long, MapFlag, read_flock, ulong } from '@zenfs/linux/uapi/abi';
import type { GuestMemory } from '@zenfs/linux/uapi/ioctl';
import { gather_ioctl, scatter_ioctl } from '@zenfs/linux/uapi/ioctl';
import { read_received, Timeval } from '@zenfs/linux/uapi/socket';
import { withErrno } from 'kerium';
import { packed, struct, types as t } from 'memium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import { EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLOUT, EPOLLPRI } from '../../fs/devtmpfs.js';
import type { ProcessMemory } from '../../mm/nommu.js';
import type { Process } from '../../process.js';
import { signal_of } from '../../signal.js';
import { ksys_getdents, ksys_read } from '../../syscall/fs.js';
import type { SyscallHandler, SyscallTable } from '../../syscall/table.js';
import { ksys, thread_of } from '../../syscall/table.js';

const AT_FDCWD = -100;
const AT_SYMLINK_NOFOLLOW = 0x100;
const AT_REMOVEDIR = 0x200;

class Iovec extends struct('iovec', { base: t.uint32, length: t.uint32 }) {}

class Pollfd extends struct('pollfd', { fd: t.int32, events: t.uint16, revents: t.uint16 }) {}

class Timespec extends struct('timespec', { sec: long, nsec: long }) {}

class Itimerval extends struct('itimerval', { interval: Timeval, value: Timeval }) {}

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
class Sigaction extends struct(
	'k_sigaction',
	{
		handler: t.uint32,
		flags: ulong,
		restorer: t.uint32,
		mask: t.uint32(2),
	},
	packed
) {}

/** The memory of a process, which it has as long as it can make these syscalls */
export function memory_of(proc: Process): ProcessMemory {
	if (!proc.mm) throw withErrno('EFAULT');
	return proc.mm;
}

function path_of(proc: Process, pointer: number): string {
	return memory_of(proc).read_string(pointer);
}

/** A path relative to an open directory, i.e. what `user_path_at` finds */
function path_at(proc: Process, dirfd: number, pointer: number): string {
	const path = path_of(proc, pointer);
	if (dirfd == AT_FDCWD || isAbsolute(path)) return path;
	if (!path) throw withErrno('ENOENT');
	return join(fromFD(proc.context, dirfd).path, path);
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

function capabilities_header(proc: Process, pointer: number): CapHeader {
	const header = memory_of(proc).struct(CapHeader, pointer);
	if (header.version != capabilityVersion) throw withErrno('EINVAL');
	return header;
}

const getpid = (proc: Process): number => proc.pid;
const nothing = (): number => 0;

const handlers: Record<string, (proc: Process, ...args: number[]) => ReturnType<SyscallHandler<never>>> = {
	// Memory
	SYS_mmap(proc, _address, length, _protection, flags, fd, offset) {
		const file = flags & MapFlag.Anonymous ? undefined : fromFD(proc.context, fd);
		return memory_of(proc).mmap(length, flags, file, offset);
	},
	SYS_munmap: (proc, address, length) => memory_of(proc).munmap(address, length),
	SYS_mremap: (proc, address, old_length, length, flags) => memory_of(proc).mremap(address, old_length, length, flags),
	SYS_mprotect: nothing,
	SYS_madvise: nothing,
	/** There is no break to move, which makes the C library use `mmap` */
	SYS_brk: nothing,

	// Files
	SYS_open: (proc, path, flags, mode) => ksys(proc, 'open', path_of(proc, path), flags, mode),
	SYS_openat: (proc, dirfd, path, flags, mode) => ksys(proc, 'open', path_at(proc, dirfd, path), flags, mode),
	SYS_close: (proc, fd) => ksys(proc, 'close', fd),
	SYS_read: (proc, fd, pointer, count) => ksys_read(proc, fd, memory_of(proc).range(pointer, count), -1),
	SYS_pread64: (proc, fd, pointer, count, offset) => {
		if (offset < 0) throw withErrno('EINVAL');
		return ksys_read(proc, fd, memory_of(proc).range(pointer, count), offset);
	},
	async SYS_readv(proc, fd, pointer, count) {
		const buffers = iovecs(memory_of(proc), pointer, count);
		const data = new Uint8Array(total_length(buffers));
		const length = await ksys_read(proc, fd, data, -1);
		scatter(buffers, data.subarray(0, length));
		return length;
	},
	SYS_write: (proc, fd, pointer, count) => ksys(proc, 'write', fd, memory_of(proc).read(pointer, count), -1),
	SYS_pwrite64: (proc, fd, pointer, count, offset) => {
		if (offset < 0) throw withErrno('EINVAL');
		return ksys(proc, 'write', fd, memory_of(proc).read(pointer, count), offset);
	},
	SYS_writev: (proc, fd, pointer, count) => ksys(proc, 'write', fd, gather(iovecs(memory_of(proc), pointer, count)), -1),
	SYS_lseek: (proc, fd, offset, whence) => ksys(proc, 'lseek', fd, offset, whence),
	SYS_truncate: (proc, path, length) => ksys(proc, 'truncate', path_of(proc, path), length),
	SYS_ftruncate: (proc, fd, length) => ksys(proc, 'ftruncate', fd, length),
	SYS_fsync: (proc, fd) => ksys(proc, 'fsync', fd),
	SYS_fdatasync: (proc, fd) => ksys(proc, 'fdatasync', fd),
	SYS_dup: (proc, fd) => ksys(proc, 'dup', fd),
	SYS_dup2: (proc, from, to) => ksys(proc, 'dup2', from, to),
	SYS_pipe: (proc, pointer) => fill(proc, pointer, 'pipe', 0),
	SYS_pipe2: (proc, pointer, flags) => fill(proc, pointer, 'pipe', flags),
	SYS_fcntl(proc, fd, command: FcntlCommand, arg) {
		switch (command) {
			case FcntlCommand.GetLock:
				return fill(proc, arg, 'fcntl', fd, command, read_flock(memory_of(proc).range(arg, Flock.size)));
			case FcntlCommand.SetLock:
			case FcntlCommand.SetLockWait:
				return ksys(proc, 'fcntl', fd, command, read_flock(memory_of(proc).range(arg, Flock.size)));
			default:
				return ksys(proc, 'fcntl', fd, command, arg);
		}
	},
	async SYS_ioctl(proc, fd, request, pointer) {
		const memory = memory_of(proc);
		const command = request >>> 0;
		const value = await ksys(proc, 'ioctl', fd, command, gather_ioctl(command, pointer, memory));
		scatter_ioctl(command, pointer, thread_of(proc).answer, memory);
		return value;
	},
	SYS_poll: do_poll,
	SYS_ppoll: (proc, fds, count, timeout) => do_poll(proc, fds, count, timeout_of(proc, Timespec, timeout)),
	SYS_select: (proc, count, read, write, except, timeout) => do_select(proc, count, [read, write, except], timeout_of(proc, Timeval, timeout)),
	SYS_pselect6: (proc, count, read, write, except, timeout) => do_select(proc, count, [read, write, except], timeout_of(proc, Timespec, timeout)),

	// Metadata
	SYS_stat: (proc, path, pointer) => fill(proc, pointer, 'stat', path_of(proc, path)),
	SYS_lstat: (proc, path, pointer) => fill(proc, pointer, 'lstat', path_of(proc, path)),
	SYS_fstat: (proc, fd, pointer) => fill(proc, pointer, 'fstat', fd),
	SYS_fstatat: (proc, dirfd, path, pointer, flags) =>
		fill(proc, pointer, flags & AT_SYMLINK_NOFOLLOW ? 'lstat' : 'stat', path_at(proc, dirfd, path)),
	SYS_statfs: (proc, path, pointer) => fill(proc, pointer, 'statfs', path_of(proc, path)),
	SYS_fstatfs: (proc, fd, pointer) => fill(proc, pointer, 'fstatfs', fd),
	SYS_access: (proc, path, mode) => ksys(proc, 'access', path_of(proc, path), mode),
	SYS_faccessat: (proc, dirfd, path, mode) => ksys(proc, 'access', path_at(proc, dirfd, path), mode),
	SYS_faccessat2: (proc, dirfd, path, mode) => ksys(proc, 'access', path_at(proc, dirfd, path), mode),
	SYS_chmod: (proc, path, mode) => ksys(proc, 'chmod', path_of(proc, path), mode),
	SYS_fchmod: (proc, fd, mode) => ksys(proc, 'fchmod', fd, mode),
	SYS_fchmodat: (proc, dirfd, path, mode) => ksys(proc, 'chmod', path_at(proc, dirfd, path), mode),
	SYS_chown: (proc, path, uid, gid) => ksys(proc, 'chown', path_of(proc, path), uid, gid),
	SYS_fchown: (proc, fd, uid, gid) => ksys(proc, 'fchown', fd, uid, gid),
	SYS_fchownat: (proc, dirfd, path, uid, gid) => ksys(proc, 'chown', path_at(proc, dirfd, path), uid, gid),
	/** The mask isn't kept, so this says that it is the usual one */
	SYS_umask: () => 0o022,

	SYS_getxattr: (proc, path, name, pointer, size) => fill_xattr(proc, pointer, size, 'getxattr', path_of(proc, path), path_of(proc, name), false),
	SYS_lgetxattr: (proc, path, name, pointer, size) => fill_xattr(proc, pointer, size, 'getxattr', path_of(proc, path), path_of(proc, name), true),
	SYS_setxattr: (proc, path, name, pointer, size) =>
		ksys(proc, 'setxattr', path_of(proc, path), path_of(proc, name), memory_of(proc).read(pointer, size), false),
	SYS_lsetxattr: (proc, path, name, pointer, size) =>
		ksys(proc, 'setxattr', path_of(proc, path), path_of(proc, name), memory_of(proc).read(pointer, size), true),
	SYS_removexattr: (proc, path, name) => ksys(proc, 'removexattr', path_of(proc, path), path_of(proc, name), false),
	SYS_lremovexattr: (proc, path, name) => ksys(proc, 'removexattr', path_of(proc, path), path_of(proc, name), true),
	SYS_listxattr: (proc, path, pointer, size) => fill_xattr(proc, pointer, size, 'listxattr', path_of(proc, path), false),
	SYS_llistxattr: (proc, path, pointer, size) => fill_xattr(proc, pointer, size, 'listxattr', path_of(proc, path), true),

	// Directories and names
	SYS_getdents64: (proc, fd, pointer, size) => ksys_getdents(proc, fd, memory_of(proc).range(pointer, size)),
	SYS_mkdir: (proc, path, mode) => ksys(proc, 'mkdir', path_of(proc, path), mode),
	SYS_mkdirat: (proc, dirfd, path, mode) => ksys(proc, 'mkdir', path_at(proc, dirfd, path), mode),
	SYS_rmdir: (proc, path) => ksys(proc, 'rmdir', path_of(proc, path)),
	SYS_unlink: (proc, path) => ksys(proc, 'unlink', path_of(proc, path)),
	SYS_unlinkat: (proc, dirfd, path, flags) => ksys(proc, flags & AT_REMOVEDIR ? 'rmdir' : 'unlink', path_at(proc, dirfd, path)),
	SYS_rename: (proc, from, to) => ksys(proc, 'rename', path_of(proc, from), path_of(proc, to)),
	SYS_link: (proc, target, path) => ksys(proc, 'link', path_of(proc, target), path_of(proc, path)),
	SYS_symlink: (proc, target, path) => ksys(proc, 'symlink', path_of(proc, target), path_of(proc, path)),
	SYS_symlinkat: (proc, target, dirfd, path) => ksys(proc, 'symlink', path_of(proc, target), path_at(proc, dirfd, path)),
	SYS_readlink: (proc, path, pointer, size) => fill_part(proc, pointer, size, 'readlink', path_of(proc, path)),
	SYS_readlinkat: (proc, dirfd, path, pointer, size) => fill_part(proc, pointer, size, 'readlink', path_at(proc, dirfd, path)),
	SYS_chdir: (proc, path) => ksys(proc, 'chdir', path_of(proc, path)),
	SYS_getcwd(proc, pointer, size) {
		const path = encodeUTF8(proc.cwd + '\0');
		if (path.byteLength > size) throw withErrno('ERANGE');
		memory_of(proc).write(pointer, path);
		return path.byteLength;
	},

	// Sockets
	SYS_socket: (proc, family, type, protocol) => ksys(proc, 'socket', family, type, protocol),
	SYS_bind: (proc, fd, address, length) => ksys(proc, 'bind', fd, memory_of(proc).read(address, length)),
	SYS_connect: (proc, fd, address, length) => ksys(proc, 'connect', fd, memory_of(proc).read(address, length)),
	SYS_listen: (proc, fd, backlog) => ksys(proc, 'listen', fd, backlog),
	SYS_accept: (proc, fd, address, length) => accept(proc, fd, address, length, 0),
	SYS_accept4: accept,
	SYS_getsockname: (proc, fd, address, length) => fill_sized(proc, address, length, 'getsockname', fd),
	SYS_getpeername: (proc, fd, address, length) => fill_sized(proc, address, length, 'getpeername', fd),
	SYS_shutdown: (proc, fd, how) => ksys(proc, 'shutdown', fd, how),
	SYS_setsockopt: (proc, fd, level, option, value, length) => ksys(proc, 'setsockopt', fd, level, option, memory_of(proc).read(value, length)),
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
		if (header.name) memory.write(header.name, name.subarray(0, header.namelen));
		if (header.control) memory.write(header.control, control);

		Object.assign(header, { namelen: name.byteLength, controllen: control.byteLength, flags: received_flags });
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
	/** A process only has one thread, and is the leader of its own group and session */
	SYS_gettid: getpid,
	SYS_set_tid_address: getpid,
	SYS_getpgid: getpid,
	SYS_getsid: getpid,
	SYS_setsid: getpid,
	SYS_setpgid: nothing,
	SYS_sched_yield: nothing,
	SYS_getrlimit: nothing,
	SYS_setrlimit: nothing,
	SYS_prlimit64: nothing,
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
	SYS_tkill: (proc, _tid, signal) => ksys(proc, 'kill', proc.pid, signal),
	/** Handlers are never called, since programs don't export the table that they are in. The signals still interrupt syscalls. */
	SYS_rt_sigaction(proc, signal, action, old_action) {
		const memory = memory_of(proc);
		const previous = proc.sigactions.get(signal_of(signal));

		if (action) {
			const disposition = memory.read(action, Sigaction.size);
			void ksys(proc, 'sigaction', signal, !!new Sigaction(disposition.buffer).handler);
			proc.sigactions.set(signal_of(signal), disposition);
		}

		if (old_action) memory.write(old_action, previous ?? new Uint8Array(Sigaction.size));
		return 0;
	},
	SYS_rt_sigprocmask: nothing,
	SYS_rt_sigpending(proc, pointer, size) {
		const set = memory_of(proc).range(pointer, size).fill(0);
		new DataView(set.buffer, set.byteOffset, size).setUint32(0, thread_of(proc).pending_signals >>> 1, true);
		return 0;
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
	SYS_alarm: (proc, seconds) => Math.ceil(proc.setitimer(0, seconds * 1000, 0).value / 1000),

	// The system
	SYS_uname: (proc, pointer) => fill(proc, pointer, 'uname'),
	SYS_sethostname: (proc, pointer, length) => ksys(proc, 'sethostname', decodeUTF8(memory_of(proc).read(pointer, length))),
	SYS_setdomainname: (proc, pointer, length) => ksys(proc, 'setdomainname', decodeUTF8(memory_of(proc).read(pointer, length))),
	SYS_getrandom(proc, pointer, length) {
		// Browsers don't fill shared memory, or more than this at once
		const random = crypto.getRandomValues(new Uint8Array(Math.min(length, 65536)));
		memory_of(proc).write(pointer, random);
		return random.byteLength;
	},
};

/** Offsets and lengths are `i64`s, which nothing here needs all of */
function narrow(value: number | bigint): number {
	return Number(value);
}

/** Every syscall that a program with linear memory can make */
export const wasm32_syscalls: SyscallTable = new Map(
	Object.entries(handlers).map(([name, handler]) => [name, (proc: Process, ...args: (number | bigint)[]) => handler(proc, ...args.map(narrow))])
);
