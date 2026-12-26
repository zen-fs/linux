// SPDX-License-Identifier: LGPL-3.0-or-later
import { InodeFlags } from '@zenfs/core';
import { O_APPEND, O_CREAT, O_DIRECT, O_EXCL, O_NOATIME, O_NOCTTY, O_NONBLOCK, O_TRUNC, S_IFIFO, S_IFMT } from '@zenfs/core/constants';
import type { Handle } from '@zenfs/core/vfs/file';
import * as abi from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import { Cap, require_capable } from '../capability.js';
import type { Process } from '../process.js';
import { thread_of } from '../syscall/table.js';
import { DeviceHandle, fget, fget_raw } from './file.js';
import { fput } from './file_table.js';
import { get_lock, set_lock } from './locks.js';
import { memfd_add_seals, memfd_get_seals } from './memfd.js';

/** The flags `F_SETFL` can change, i.e. `SETFL_MASK` */
const changeable_flags = O_APPEND | O_NONBLOCK | O_DIRECT | O_NOATIME;

/** The flags that only mean something while a file is being opened */
const open_flags = O_CREAT | O_EXCL | O_NOCTTY | O_TRUNC | abi.O_CLOEXEC;

/** The `O_*` flags of an open file, i.e. `f_flags` */
export function flags_of(handle: Handle): number {
	return (handle instanceof DeviceHandle ? handle.file.flags : handle.flag) & ~open_flags;
}

/**
 * The commands of `fcntl` that are about locks.
 * `GetLock` and `GetFileLock` leave their answer in the region.
 */
export async function fcntl_lock(proc: Process, fd: number, command: abi.FcntlCommand, lock: abi.FlockFields): Promise<number> {
	const handle = fget(proc.context, fd);
	const flags = flags_of(handle);

	switch (command) {
		case abi.FcntlCommand.GetLock:
		case abi.FcntlCommand.GetFileLock:
			thread_of(proc).put(abi.flock_bytes(get_lock(proc, handle, lock, command == abi.FcntlCommand.GetFileLock)));
			return 0;
		case abi.FcntlCommand.SetLock:
		case abi.FcntlCommand.SetLockWait:
			await set_lock(proc, fd, handle, flags, lock, command == abi.FcntlCommand.SetLockWait, false);
			return 0;
		case abi.FcntlCommand.SetFileLock:
		case abi.FcntlCommand.SetFileLockWait:
			await set_lock(proc, fd, handle, flags, lock, command == abi.FcntlCommand.SetFileLockWait, true);
			return 0;
		default:
			throw withErrno('EINVAL');
	}
}

/**
 * Give an open file a descriptor, which is the first free one from `lowest` on.
 * This takes over the reference to the file, even if it fails.
 */
export function fd_install(proc: Process, handle: Handle, close_on_exec: boolean, lowest: number = 0): number {
	const limit = proc.limits[abi.ResourceLimit.OpenFiles].soft;
	const { descriptors } = proc.context;
	let fd = lowest;
	while (descriptors.has(fd)) fd++;
	if (fd >= limit) {
		fput(handle);
		throw withErrno('EMFILE');
	}

	descriptors.set(fd, handle);
	proc.set_close_on_exec(fd, close_on_exec);
	return fd;
}

function dup_fd(proc: Process, handle: Handle, lowest: number, close_on_exec: boolean): number {
	if (lowest < 0 || lowest >= proc.limits[abi.ResourceLimit.OpenFiles].soft) throw withErrno('EINVAL');
	return fd_install(proc, handle.ref(), close_on_exec, lowest);
}

function set_flags(proc: Process, handle: Handle, wanted: number): void {
	const { inode } = handle;
	const flags = flags_of(handle);

	if ((wanted ^ flags) & O_APPEND && inode.flags! & InodeFlags.Append) throw withErrno('EPERM');
	if (wanted & ~flags & O_NOATIME && proc.context.credentials.euid != inode.uid) require_capable(proc, Cap.FOWNER);
	if (wanted & O_DIRECT && (inode.mode & S_IFMT) != S_IFIFO) throw withErrno('EINVAL');

	const changed = (wanted & changeable_flags) | (flags & ~changeable_flags);
	if (changed == flags) return;

	if (handle instanceof DeviceHandle) handle.file.flags = changed;
	else (handle as { flag: number }).flag = changed;
}

/** The commands that work with a descriptor that is only for a path, i.e. `check_fcntl_cmd` */
const path_commands = [
	abi.FcntlCommand.Duplicate,
	abi.FcntlCommand.DuplicateCloseOnExec,
	abi.FcntlCommand.IsDuplicate,
	abi.FcntlCommand.GetDescriptorFlags,
	abi.FcntlCommand.SetDescriptorFlags,
	abi.FcntlCommand.GetStatusFlags,
];

export function fcntl(proc: Process, fd: number, command: abi.FcntlCommand, arg: number): number {
	const handle = path_commands.includes(command) ? fget_raw(proc.context, fd) : fget(proc.context, fd);

	switch (command) {
		case abi.FcntlCommand.Duplicate:
			return dup_fd(proc, handle, arg, false);
		case abi.FcntlCommand.DuplicateCloseOnExec:
			return dup_fd(proc, handle, arg, true);
		case abi.FcntlCommand.IsDuplicate:
			return Number(fget_raw(proc.context, arg) === handle);
		case abi.FcntlCommand.AddSeals:
			memfd_add_seals(handle, arg);
			return 0;
		case abi.FcntlCommand.GetSeals:
			return memfd_get_seals(handle);
		case abi.FcntlCommand.GetDescriptorFlags:
			return proc.close_on_exec.has(fd) ? abi.FD_CLOEXEC : 0;
		case abi.FcntlCommand.SetDescriptorFlags:
			proc.set_close_on_exec(fd, !!(arg & abi.FD_CLOEXEC));
			return 0;
		case abi.FcntlCommand.GetStatusFlags:
			return flags_of(handle);
		case abi.FcntlCommand.SetStatusFlags:
			set_flags(proc, handle, arg);
			return 0;
		default:
			throw withErrno('EINVAL');
	}
}
