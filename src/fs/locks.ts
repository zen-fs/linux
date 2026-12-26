// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FSContext } from '@zenfs/core';
import { O_RDONLY, O_WRONLY } from '@zenfs/core/constants';
import type { Handle } from '@zenfs/core/vfs/file';
import type { VNode } from '@zenfs/core/vfs/vnode';
import type { FlockFields } from '@zenfs/linux/uapi/abi';
import { FlockOperation, LockType, Whence } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import type { Process } from '../process.js';
import { wait_event, WaitQueue } from '../wait.js';
import { fget } from './file.js';

/** `O_ACCMODE` */
const accessMode = 3;

/**
 * What a lock belongs to, i.e. `fl_owner_t`. This is a process, or an open file that processes can share.
 * Every process has a context of its own, like it has a `files_struct`.
 */
type LockOwner = FSContext | Handle;

/** A lock on a range of a file, i.e. `struct file_lock` */
interface FileLock {
	readonly owner: LockOwner;
	/** What `GetLock` says, which is -1 for the lock of an open file */
	readonly pid: number;
	readonly type: LockType;
	readonly start: number;
	/** Not part of the range. Infinite for a lock that goes on past the end of the file. */
	readonly end: number;
}

/** The locks on a file, i.e. `struct file_lock_context` */
interface FileLocks {
	held: FileLock[];
	/** The ones from `flock`, which don't get in the way of the others */
	whole: FileLock[];
	/** Woken when something is unlocked */
	readonly released: WaitQueue;
}

const locked_files = new WeakMap<VNode, FileLocks>();

/** What each process that is asleep wants, i.e. `blocked_hash` */
const blocked = new Map<LockOwner, { readonly lock: FileLock; readonly locks: FileLocks }>();

function locks_of(vnode: VNode): FileLocks {
	const existing = locked_files.get(vnode);
	if (existing) return existing;
	const locks: FileLocks = { held: [], whole: [], released: new WaitQueue() };
	locked_files.set(vnode, locks);
	return locks;
}

function range_base(handle: Handle, whence: Whence): number {
	switch (whence) {
		case Whence.Set:
			return 0;
		case Whence.Cur:
			return handle.position;
		case Whence.End:
			return handle.inode.size;
		default:
			throw withErrno('EINVAL');
	}
}

/** Work out what a program asked for, i.e. `flock_to_posix_lock` */
function read_lock(proc: Process, handle: Handle, shared: boolean, { type, whence, start: offset, length }: FlockFields): FileLock {
	const from = range_base(handle, whence) + offset;
	const start = length < 0 ? from + length : from;
	if (from < 0 || start < 0) throw withErrno('EINVAL');
	if (type != LockType.Read && type != LockType.Write && type != LockType.Unlock) throw withErrno('EINVAL');

	const owner = shared ? { owner: handle, pid: -1 } : { owner: proc.context, pid: proc.pid };
	return { ...owner, type, start, end: length > 0 ? from + length : length < 0 ? from : Infinity };
}

/** Find a lock that is in the way of another, i.e. `posix_locks_conflict` */
function find_conflict(held: readonly FileLock[], wanted: FileLock): FileLock | undefined {
	return held.find(
		({ owner, type, start, end }) =>
			owner !== wanted.owner && start < wanted.end && end > wanted.start && (type == LockType.Write || wanted.type == LockType.Write)
	);
}

/** Whether waiting for a lock would be waiting for the process itself, i.e. `posix_locks_deadlock` */
function would_deadlock(wanted: FileLock, conflict: FileLock): boolean {
	const seen = new Set<LockOwner>();
	let { owner } = conflict;

	while (!seen.has(owner)) {
		seen.add(owner);
		const waiting = blocked.get(owner);
		const next = waiting && find_conflict(waiting.locks.held, waiting.lock);
		if (!next) return false;
		if (next.owner === wanted.owner) return true;
		owner = next.owner;
	}

	return false;
}

/** Put a lock in place of what its owner has in the range, i.e. the end of `posix_lock_inode` */
function apply_lock(locks: FileLocks, lock: FileLock): void {
	const held: FileLock[] = [];
	let { start, end } = lock;

	for (const other of locks.held) {
		const touches = other.start <= end && other.end >= start;
		if (other.owner !== lock.owner || !touches) {
			held.push(other);
			continue;
		}

		if (other.type == lock.type) {
			start = Math.min(start, other.start);
			end = Math.max(end, other.end);
			continue;
		}

		if (other.start < lock.start) held.push({ ...other, end: Math.min(other.end, lock.start) });
		if (other.end > lock.end) held.push({ ...other, start: Math.max(other.start, lock.end) });
	}

	if (lock.type != LockType.Unlock) held.push({ ...lock, start, end });

	locks.held = held.sort((first, second) => first.start - second.start);
	locks.released.wake_up();
}

/**
 * Find what is in the way of a lock, i.e. `F_GETLK`.
 * @param shared whether the lock would belong to the open file instead of the process, i.e. `F_OFD_GETLK`
 */
export function get_lock(proc: Process, handle: Handle, wanted: FlockFields, shared: boolean): FlockFields {
	if (wanted.type == LockType.Unlock || (shared && wanted.pid)) throw withErrno('EINVAL');

	const conflict = find_conflict(locks_of(handle.vnode).held, read_lock(proc, handle, shared, wanted));
	if (!conflict) return { ...wanted, type: LockType.Unlock };

	const { pid, type, start, end } = conflict;
	return { type, whence: Whence.Set, start, length: end == Infinity ? 0 : end - start, pid };
}

/**
 * Lock or unlock part of a file, i.e. `F_SETLK` and `F_SETLKW`.
 * @param flags the `O_*` flags of the file
 * @param wait whether to wait for locks that are in the way, instead of failing with EAGAIN
 * @param shared whether the lock belongs to the open file instead of the process, i.e. `F_OFD_SETLK`
 * @throws EDEADLK when waiting would never end, which only locks of processes can tell
 */
export async function set_lock(
	proc: Process,
	fd: number,
	handle: Handle,
	flags: number,
	wanted: FlockFields,
	wait: boolean,
	shared: boolean
): Promise<void> {
	if (shared && wanted.pid) throw withErrno('EINVAL');
	const lock = read_lock(proc, handle, shared, wanted);
	const access = flags & accessMode;
	if (lock.type == LockType.Read && access == O_WRONLY) throw withErrno('EBADF');
	if (lock.type == LockType.Write && access == O_RDONLY) throw withErrno('EBADF');

	const locks = locks_of(handle.vnode);

	const acquired = (): boolean => {
		if (proc.zombie) throw withErrno('EINTR');
		if (proc.context.descriptors.get(fd) !== handle) throw withErrno('EBADF');

		const conflict = lock.type == LockType.Unlock ? undefined : find_conflict(locks.held, lock);
		if (!conflict) {
			blocked.delete(proc.context);
			apply_lock(locks, lock);
			return true;
		}

		if (!wait) throw withErrno('EAGAIN');
		if (shared) return false;
		if (would_deadlock(lock, conflict)) throw withErrno('EDEADLK');
		blocked.set(proc.context, { lock, locks });
		return false;
	};

	try {
		await wait_event(locks.released, acquired, proc);
	} finally {
		blocked.delete(proc.context);
	}
}

/** i.e. `flock_translate_cmd` */
function flock_type(operation: number): LockType {
	switch ((operation & ~FlockOperation.NonBlocking) as FlockOperation) {
		case FlockOperation.Shared:
			return LockType.Read;
		case FlockOperation.Exclusive:
			return LockType.Write;
		case FlockOperation.Unlock:
			return LockType.Unlock;
		default:
			throw withErrno('EINVAL');
	}
}

/**
 * Lock or unlock a whole file for everything that shares the open file, i.e. `flock_lock_inode_wait`.
 * Changing the type of a lock lets go of it first, even if that then fails.
 */
export async function flock(proc: Process, fd: number, operation: number): Promise<number> {
	// Linux ignores these since they never worked
	if (operation & FlockOperation.Mandatory) return 0;

	const type = flock_type(operation);
	const handle = fget(proc.context, fd);
	const locks = locks_of(handle.vnode);
	const lock: FileLock = { owner: handle, pid: proc.pid, type, start: 0, end: Infinity };

	const acquired = (): boolean => {
		if (proc.zombie) throw withErrno('EINTR');
		if (handle.isClosed) throw withErrno('EBADF');

		const existing = locks.whole.find(({ owner }) => owner === handle);
		if (existing?.type == type) return true;

		if (existing) {
			locks.whole = locks.whole.filter(other => other !== existing);
			locks.released.wake_up();
		}

		if (type == LockType.Unlock) return true;

		if (!find_conflict(locks.whole, lock)) {
			locks.whole.push(lock);
			return true;
		}

		if (operation & FlockOperation.NonBlocking) throw withErrno('EAGAIN');
		return false;
	};

	await wait_event(locks.released, acquired, proc);
	return 0;
}

/** Let go of the locks of an open file if nothing refers to it anymore, i.e. `locks_remove_file` */
export function remove_file_locks(handle: Handle): void {
	if (!handle.isClosed) return;
	const locks = locked_files.get(handle.vnode);
	if (!locks) return;
	locks.held = locks.held.filter(({ owner }) => owner !== handle);
	locks.whole = locks.whole.filter(({ owner }) => owner !== handle);
	locks.released.wake_up();
}

/** Let go of a reference to an open file, i.e. `fput` */
export function fput(handle: Handle): void {
	try {
		handle.closeSync();
	} finally {
		remove_file_locks(handle);
	}
}

/** Let go of the locks a process has on a file. Closing any of its descriptors for the file does this, i.e. `locks_remove_posix`. */
export function remove_locks(owner: FSContext, { vnode }: Handle): void {
	const locks = locked_files.get(vnode);
	if (!locks?.held.some(lock => lock.owner === owner)) return;
	locks.held = locks.held.filter(lock => lock.owner !== owner);
	locks.released.wake_up();
}
