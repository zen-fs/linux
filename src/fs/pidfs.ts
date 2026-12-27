// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/fs/pidfs.c` */
import type { InodeLike } from '@zenfs/core';
import { InMemoryStore, StoreFS } from '@zenfs/core';
import { O_EXCL, O_NONBLOCK, O_RDWR, S_IFREG } from '@zenfs/core/constants';
import { Inode } from '@zenfs/core/internal/inode';
import type { Handle } from '@zenfs/core/vfs/file';
import { cacheOf } from '@zenfs/core/vfs/vcache';
import { _IOC_SIZE } from '@zenfs/linux/uapi/ioctl';
import * as pidfd from '@zenfs/linux/uapi/pidfd';
import { SignalCode } from '@zenfs/linux/uapi/signal';
import { withErrno } from 'kerium';
import type { Process } from '../process.js';
import { info_from, kill_pgrp, process_group, processes } from '../process.js';
import { ptrace_may_access } from '../ptrace.js';
import type { SignalInfo } from '../signal.js';
import { signal_of } from '../signal.js';
import type { FileOperations } from './devtmpfs.js';
import { EPOLLHUP, EPOLLIN } from './devtmpfs.js';
import { fd_install } from './fcntl.js';
import { DeviceHandle, fget, fget_raw, OpenDeviceFile } from './file.js';

/** The file system that processes are files on, which is never mounted. Nothing is stored on it. */
class PidFS extends StoreFS<InMemoryStore> {
	protected next = 1n;

	protected readonly inodes = new WeakMap<Process, InodeLike>();

	public constructor() {
		const store = new InMemoryStore(0x1000000, 'pidfs');
		Object.assign(store, { name: 'pidfs', type: 0x50494446 });
		super(store);
		this.readySync();
	}

	/** The file that a process is, which has a number that no other process ever has */
	public inode_of(proc: Process): InodeLike {
		return this.inodes.getOrInsertComputed(proc, () => new Inode({ ino: this.next++, mode: S_IFREG | 0o700, nlink: 1 }));
	}

	public process_at(ino: bigint): Process | undefined {
		return processes.values().find(proc => this.inode_of(proc).ino == ino);
	}
}

export const pidfs = new PidFS();

const { InfoFlag } = pidfd;

const supported =
	InfoFlag.Pid |
	InfoFlag.Credentials |
	InfoFlag.ControlGroup |
	InfoFlag.Exit |
	InfoFlag.CoreDump |
	InfoFlag.SupportedMask |
	InfoFlag.CoreDumpSignal |
	InfoFlag.CoreDumpCode;

/** Tell a program about a process, i.e. `pidfd_info` */
function get_info(proc: Process, wanted: number, size: number): Partial<pidfd.InfoFields> {
	const exited = wanted & InfoFlag.Exit && proc.reaped;
	if (proc.reaped && !exited) throw withErrno('ESRCH');

	const [, core_dump_size, , supported_mask_size] = pidfd.info_sizes;
	const has_supported = wanted & InfoFlag.SupportedMask && size >= supported_mask_size;

	const { uid, gid, euid, egid, suid, sgid } = proc.context.credentials;
	const has_core_dump = !exited && wanted & InfoFlag.CoreDump && size >= core_dump_size;
	const mask =
		InfoFlag.ControlGroup |
		(exited ? InfoFlag.Exit : InfoFlag.Pid | InfoFlag.Credentials) |
		(has_core_dump ? InfoFlag.CoreDump : 0) |
		(has_supported ? InfoFlag.SupportedMask : 0);

	return {
		mask: BigInt(mask),
		cgroupid: proc.cgroup.id,
		...(has_supported && { supported_mask: BigInt(supported) }),
		...(has_core_dump && { coredump_mask: proc.dumpable ? pidfd.CoreDumpFlag.User : pidfd.CoreDumpFlag.Skipped }),
		...(exited
			? { exit_code: proc.wait_status }
			: {
					...{ pid: proc.pid, tgid: proc.pid, ppid: proc.ppid },
					...{ ruid: uid, rgid: gid, euid, egid, suid, sgid, fsuid: euid, fsgid: egid },
				}),
	};
}

const pidfd_ops: FileOperations<Process> = {
	stream: true,
	poll: ({ private_data: proc }) => (proc.reaped ? EPOLLIN | EPOLLHUP : proc.dead ? EPOLLIN : 0),
	poll_wait: ({ private_data: proc }) => proc.exit_wait,
	show_fdinfo({ private_data: proc }) {
		const pid = proc.reaped ? -1 : proc.pid;
		return `Pid:\t${pid}\nNSpid:\t${pid}\n`;
	},
	ioctl: {
		[pidfd.Ioctl.GetInfo]({ command }, { private_data: proc }, { mask }: pidfd.InfoFields) {
			const size = _IOC_SIZE(command);
			if (size < pidfd.info_sizes[0]) throw withErrno('EINVAL');
			return get_info(proc, Number(mask), size);
		},
	},
};

/**
 * Give a process a descriptor for another one, i.e. `pidfd_prepare` and `fd_install`.
 * This works for one that is gone too, unlike {@link pidfd_open}.
 */
export function pidfd_create(proc: Process, target: Process, flags: number = 0): number {
	const inode = pidfs.inode_of(target);
	const path = `/${inode.ino}`;

	const file = new OpenDeviceFile(pidfd_ops, path, inode, { major: 0, minor: 0 }, O_RDWR | flags);
	file.private_data = target;
	void file.open();

	const vnode = cacheOf(pidfs).ref(path, inode);
	return fd_install(proc, new DeviceHandle(proc.context, 'anon_inode:[pidfd]', path, O_RDWR | flags, vnode, file), true);
}

export function pidfd_open(proc: Process, pid: number, flags: number): number {
	if (flags & ~(O_NONBLOCK | O_EXCL) || pid <= 0) throw withErrno('EINVAL');
	const target = processes.get(pid);
	if (!target) throw withErrno('ESRCH');
	return pidfd_create(proc, target, flags);
}

/**
 * What process a descriptor is for, i.e. `pidfd_pid`.
 * @throws EBADF when it isn't for one
 */
export function pidfd_process(handle: Handle): Process {
	if (!(handle instanceof DeviceHandle) || handle.file.ops !== pidfd_ops) throw withErrno('EBADF');
	return handle.file.private_data as Process;
}

/** @param info what the signal says, instead of who sent it */
export function pidfd_send_signal(proc: Process, fd: number, signal: number, info: SignalInfo | undefined, flags: number): void {
	const { Thread, ThreadGroup, ProcessGroup } = pidfd.SignalFlag;
	if (![0, Thread, ThreadGroup, ProcessGroup].includes(flags)) throw withErrno('EINVAL');

	const own = fd == (pidfd.Self.Thread as number) || fd == (pidfd.Self.ThreadGroup as number);
	const handle = own ? undefined : fget(proc.context, fd);
	const target = handle ? pidfd_process(handle) : proc;
	const from_kernel = info && ((info.code as number) >= 0 || info.code == SignalCode.ThreadKill);
	if (from_kernel && (target !== proc || flags == (ProcessGroup as number))) throw withErrno('EPERM');

	const for_thread = flags
		? flags == (Thread as number)
		: handle
			? !!((handle as DeviceHandle).file.flags & O_EXCL)
			: fd == (pidfd.Self.Thread as number);
	const sent = info ?? info_from(proc, for_thread ? SignalCode.ThreadKill : SignalCode.User);

	if (flags == (ProcessGroup as number)) {
		if (!process_group(target.pid).length) throw withErrno('ESRCH');
		if (signal) kill_pgrp(target.pid, signal_of(signal), sent);
		return;
	}

	if (target.reaped) throw withErrno('ESRCH');
	if (signal) target.kill(signal_of(signal), sent);
}

/** Get a descriptor of another process @returns the new one */
export function pidfd_getfd(proc: Process, fd: number, target_fd: number, flags: number): number {
	if (flags & ~pidfd.GetFdFlag.NoSharedFiles) throw withErrno('EINVAL');
	const target = pidfd_process(fget(proc.context, fd));
	if (target.reaped) throw withErrno('ESRCH');
	if (!ptrace_may_access(proc, target)) throw withErrno('EPERM');
	if (target.zombie) throw withErrno('ESRCH');
	if (flags && target === proc) throw withErrno('ELOOP');
	return fd_install(proc, fget_raw(target.context, target_fd).ref(), true);
}
