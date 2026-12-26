// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_CREAT, O_RDONLY, O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import { execve, Process, set_thread_factory, Signal } from '@zenfs/linux';
import type { FlockFields } from '@zenfs/linux/uapi/abi';
import { FcntlCommand, flock_bytes, FlockOperation, LockType, read_flock } from '@zenfs/linux/uapi/abi';
import { Errno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { before, suite, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { boot, make_process, region_of, register_device, syscall } from './common.ts';
import { assemble, run_program } from './guest/wasm.ts';

before(boot);

const SEEK_SET = 0,
	SEEK_CUR = 1,
	SEEK_END = 2;

const range = (type: LockType, start: number, length: number, whence: number = SEEK_SET): FlockFields => ({ type, whence, start, length, pid: 0 });
const lock = (proc: Process, fd: number, ...args: Parameters<typeof range>) => syscall(proc, 'fcntl', fd, FcntlCommand.SetLock, range(...args));
const lock_wait = (proc: Process, fd: number, ...args: Parameters<typeof range>) =>
	syscall(proc, 'fcntl', fd, FcntlCommand.SetLockWait, range(...args));

/** What is in the way of writing to a range @returns its type, start, length and process */
async function conflict(proc: Process, fd: number, start: number, length: number, type: LockType = LockType.Write) {
	assert.equal(await syscall(proc, 'fcntl', fd, FcntlCommand.GetLock, range(type, start, length)), 0);
	const found = read_flock(region_of(proc));
	return found.type == LockType.Unlock ? undefined : [found.type, found.start, found.length, found.pid];
}

let files = 0;

/** Have some processes open the same file */
async function share(count: number, flags: number = O_RDWR): Promise<{ proc: Process; fd: number; path: string }[]> {
	const path = `/locked${files++}`;
	fs.writeFileSync(path, new Uint8Array(100));
	return await Promise.all(
		Array.from({ length: count }, async () => {
			const proc = make_process();
			return { proc, fd: await syscall(proc, 'open', path, flags, 0), path };
		})
	);
}

suite('Conflicts', () => {
	test('writers exclude everyone and readers only writers', async () => {
		const [first, second] = await share(2);
		assert.equal(await lock(first.proc, first.fd, LockType.Read, 0, 10), 0);
		assert.equal(await lock(second.proc, second.fd, LockType.Read, 0, 10), 0);
		assert.equal(await lock(second.proc, second.fd, LockType.Write, 0, 10), -Errno.EAGAIN);
		assert.equal(await lock(second.proc, second.fd, LockType.Write, 10, 10), 0);
		assert.equal(await lock(first.proc, first.fd, LockType.Read, 5, 10), -Errno.EAGAIN);
		assert.deepEqual(await conflict(first.proc, first.fd, 0, 0), [LockType.Read, 0, 10, second.proc.pid]);
		assert.deepEqual(await conflict(first.proc, first.fd, 0, 0, LockType.Read), [LockType.Write, 10, 10, second.proc.pid]);
	});

	test('looking for one leaves the lock alone when there is none', async () => {
		const [{ proc, fd }] = await share(1);
		await lock(proc, fd, LockType.Write, 0, 0);
		await syscall(proc, 'fcntl', fd, FcntlCommand.GetLock, range(LockType.Write, -5, 3, SEEK_END));
		assert.deepEqual(read_flock(region_of(proc)), range(LockType.Unlock, -5, 3, SEEK_END));
	});

	test('unlocking the middle leaves both sides, and locking it again joins them', async () => {
		const [first, second] = await share(2);
		await lock(first.proc, first.fd, LockType.Write, 0, 30);
		await lock(first.proc, first.fd, LockType.Unlock, 10, 10);
		assert.deepEqual(await conflict(second.proc, second.fd, 0, 15), [LockType.Write, 0, 10, first.proc.pid]);
		assert.equal(await conflict(second.proc, second.fd, 10, 10), undefined);
		assert.deepEqual(await conflict(second.proc, second.fd, 15, 15), [LockType.Write, 20, 10, first.proc.pid]);

		await lock(first.proc, first.fd, LockType.Write, 10, 10);
		assert.deepEqual(await conflict(second.proc, second.fd, 29, 1), [LockType.Write, 0, 30, first.proc.pid]);
	});

	test('locking part of a range for reading only changes that part', async () => {
		const [first, second] = await share(2);
		await lock(first.proc, first.fd, LockType.Write, 0, 0);
		await lock(first.proc, first.fd, LockType.Read, 10, 10);
		assert.equal(await lock(second.proc, second.fd, LockType.Read, 10, 10), 0);
		assert.deepEqual(await conflict(second.proc, second.fd, 0, 1), [LockType.Write, 0, 10, first.proc.pid]);
		assert.deepEqual(await conflict(second.proc, second.fd, 50, 1), [LockType.Write, 20, 0, first.proc.pid]);
	});

	test('ranges can be from the position or the end, and go backwards', async () => {
		const [first, second] = await share(2);
		await syscall(first.proc, 'lseek', first.fd, 40, SEEK_SET);
		await lock(first.proc, first.fd, LockType.Write, 2, 5, SEEK_CUR);
		assert.deepEqual(await conflict(second.proc, second.fd, 0, 0), [LockType.Write, 42, 5, first.proc.pid]);
		await lock(first.proc, first.fd, LockType.Unlock, 0, 0);
		await lock(first.proc, first.fd, LockType.Write, 0, -10, SEEK_END);
		assert.deepEqual(await conflict(second.proc, second.fd, 0, 0), [LockType.Write, 90, 10, first.proc.pid]);
	});
});

test('mistakes', async () => {
	const [{ proc, fd }] = await share(1);
	assert.equal(await lock(proc, fd, 7 as number, 0, 0), -Errno.EINVAL);
	assert.equal(await lock(proc, fd, LockType.Read, -1, 0), -Errno.EINVAL);
	assert.equal(await lock(proc, fd, LockType.Read, 5, -6), -Errno.EINVAL);
	assert.equal(await lock(proc, fd, LockType.Read, 0, 0, 3), -Errno.EINVAL);
	assert.equal(await lock(proc, 99, LockType.Read, 0, 0), -Errno.EBADF);
	assert.equal(await syscall(proc, 'fcntl', fd, FcntlCommand.GetLock, range(LockType.Unlock, 0, 0)), -Errno.EINVAL);

	const [reader] = await share(1, O_RDONLY);
	assert.equal(await lock(reader.proc, reader.fd, LockType.Write, 0, 0), -Errno.EBADF);
	const [writer] = await share(1, O_WRONLY);
	assert.equal(await lock(writer.proc, writer.fd, LockType.Read, 0, 0), -Errno.EBADF);
});

suite('Waiting', () => {
	test('ends once the lock is let go of', async () => {
		const [first, second] = await share(2);
		await lock(first.proc, first.fd, LockType.Write, 0, 10);
		let done = false;
		const waiting = lock_wait(second.proc, second.fd, LockType.Write, 5, 10).then(result => ((done = true), result));
		await lock(first.proc, first.fd, LockType.Unlock, 0, 5);
		await setImmediate();
		assert.equal(done, false);
		await lock(first.proc, first.fd, LockType.Unlock, 5, 5);
		assert.equal(await waiting, 0);
		assert.deepEqual(await conflict(first.proc, first.fd, 0, 0), [LockType.Write, 5, 10, second.proc.pid]);
	});

	test('is interrupted by a signal', async () => {
		const [first, second] = await share(2);
		await lock(first.proc, first.fd, LockType.Write, 0, 0);
		const waiting = lock_wait(second.proc, second.fd, LockType.Write, 0, 0);
		await setImmediate();
		second.proc.catch_signal(Signal.USR1);
		second.proc.kill(Signal.USR1);
		assert.equal(await waiting, -Errno.EINTR);
		await lock(first.proc, first.fd, LockType.Unlock, 0, 0);
		assert.equal(await conflict(first.proc, first.fd, 0, 0), undefined);
	});

	test('fails when it would never end', async () => {
		const [first, second, third] = await share(3);
		await lock(first.proc, first.fd, LockType.Write, 0, 1);
		await lock(second.proc, second.fd, LockType.Write, 1, 1);
		await lock(third.proc, third.fd, LockType.Write, 2, 1);
		const first_waiting = lock_wait(first.proc, first.fd, LockType.Write, 1, 1);
		const second_waiting = lock_wait(second.proc, second.fd, LockType.Write, 2, 1);
		await setImmediate();
		assert.equal(await lock_wait(third.proc, third.fd, LockType.Write, 0, 1), -Errno.EDEADLK);
		await lock(third.proc, third.fd, LockType.Unlock, 0, 0);
		assert.equal(await second_waiting, 0);
		await lock(second.proc, second.fd, LockType.Unlock, 0, 0);
		assert.equal(await first_waiting, 0);
	});

	test('fails when the descriptor is closed, and a process that exits gets nothing', async () => {
		const [first, second, third] = await share(3);
		await lock(first.proc, first.fd, LockType.Write, 0, 0);
		const closed = lock_wait(second.proc, second.fd, LockType.Write, 0, 0);
		const exited = lock_wait(third.proc, third.fd, LockType.Write, 0, 0);
		await setImmediate();
		await syscall(second.proc, 'close', second.fd);
		third.proc.exit(0);
		await lock(first.proc, first.fd, LockType.Unlock, 0, 0);
		assert.equal(await closed, -Errno.EBADF);
		assert.equal(await exited, -Errno.EINTR);
		assert.equal(await conflict(first.proc, first.fd, 0, 0), undefined);
	});
});

suite('Letting go', () => {
	test('closing any descriptor for the file unlocks it', async () => {
		const [first, second] = await share(2);
		await lock(first.proc, first.fd, LockType.Write, 0, 0);
		const other = await syscall(first.proc, 'open', first.path, O_RDONLY, 0);
		await syscall(first.proc, 'close', other);
		assert.equal(await conflict(second.proc, second.fd, 0, 0), undefined);
	});

	test('children do not have the locks, and exiting unlocks', async () => {
		const [first, second] = await share(2);
		await lock(first.proc, first.fd, LockType.Write, 0, 0);
		const child = make_process({ parent: first.proc });
		assert.equal(await lock(child, first.fd, LockType.Write, 0, 0), -Errno.EAGAIN);
		child.exit(0);
		assert.deepEqual(await conflict(second.proc, second.fd, 0, 0), [LockType.Write, 0, 0, first.proc.pid]);
		first.proc.exit(0);
		assert.equal(await conflict(second.proc, second.fd, 0, 0), undefined);
	});
});

suite('Open files', () => {
	const { SetFileLock, SetFileLockWait, GetFileLock } = FcntlCommand;

	test('own their locks, so children share them and closing another one changes nothing', async () => {
		const [first, second] = await share(2);
		assert.equal(await syscall(first.proc, 'fcntl', first.fd, SetFileLock, range(LockType.Write, 0, 10)), 0);
		const child = make_process({ parent: first.proc });
		assert.equal(await syscall(child, 'fcntl', first.fd, SetFileLock, range(LockType.Write, 10, 10)), 0);

		const other = await syscall(first.proc, 'open', first.path, O_RDWR, 0);
		assert.equal(await syscall(first.proc, 'fcntl', other, SetFileLock, range(LockType.Write, 0, 10)), -Errno.EAGAIN);
		await syscall(first.proc, 'close', other);
		await syscall(first.proc, 'close', first.fd);
		assert.deepEqual(await conflict(second.proc, second.fd, 0, 0), [LockType.Write, 0, 20, -1]);

		const waiting = syscall(second.proc, 'fcntl', second.fd, SetFileLockWait, range(LockType.Write, 0, 0));
		child.exit(0);
		assert.equal(await waiting, 0);
	});

	test('conflict with the locks of processes, even their own', async () => {
		const [{ proc, fd }] = await share(1);
		await lock(proc, fd, LockType.Write, 0, 10);
		assert.equal(await syscall(proc, 'fcntl', fd, SetFileLock, range(LockType.Read, 0, 1)), -Errno.EAGAIN);
		assert.equal(await syscall(proc, 'fcntl', fd, GetFileLock, range(LockType.Read, 0, 1)), 0);
		assert.equal(read_flock(region_of(proc)).pid, proc.pid);
	});

	test('need the process to be 0', async () => {
		const [{ proc, fd }] = await share(1);
		for (const command of [SetFileLock, SetFileLockWait, GetFileLock])
			assert.equal(await syscall(proc, 'fcntl', fd, command, { ...range(LockType.Read, 0, 1), pid: 1 }), -Errno.EINVAL);
	});
});

suite('flock', () => {
	const { Shared, Exclusive, NonBlocking, Unlock, Mandatory } = FlockOperation;

	test('writers exclude everyone and readers only writers', async () => {
		const [first, second] = await share(2, O_RDONLY);
		assert.equal(await syscall(first.proc, 'flock', first.fd, Shared), 0);
		assert.equal(await syscall(second.proc, 'flock', second.fd, Shared), 0);
		assert.equal(await syscall(second.proc, 'flock', second.fd, Exclusive | NonBlocking), -Errno.EAGAIN);
		// The shared lock is gone after that
		assert.equal(await syscall(first.proc, 'flock', first.fd, Exclusive | NonBlocking), 0);
		assert.equal(await syscall(second.proc, 'flock', second.fd, Shared | NonBlocking), -Errno.EAGAIN);
	});

	test('does not get in the way of the other locks', async () => {
		const [first, second] = await share(2);
		await syscall(first.proc, 'flock', first.fd, Exclusive);
		assert.equal(await lock(second.proc, second.fd, LockType.Write, 0, 0), 0);
	});

	test('goes with the open file', async () => {
		const [first, second] = await share(2);
		await syscall(first.proc, 'flock', first.fd, Exclusive);
		const duplicate = await syscall(first.proc, 'dup', first.fd);
		assert.equal(await syscall(first.proc, 'flock', duplicate, Exclusive | NonBlocking), 0);
		await syscall(first.proc, 'close', first.fd);
		assert.equal(await syscall(second.proc, 'flock', second.fd, Exclusive | NonBlocking), -Errno.EAGAIN);

		const waiting = syscall(second.proc, 'flock', second.fd, Exclusive);
		await syscall(first.proc, 'close', duplicate);
		assert.equal(await waiting, 0);
	});

	test('waiting is interrupted by a signal', async () => {
		const [first, second] = await share(2);
		await syscall(first.proc, 'flock', first.fd, Exclusive);
		const waiting = syscall(second.proc, 'flock', second.fd, Shared);
		await setImmediate();
		second.proc.catch_signal(Signal.USR1);
		second.proc.kill(Signal.USR1);
		assert.equal(await waiting, -Errno.EINTR);
		await syscall(first.proc, 'flock', first.fd, Unlock);
		assert.equal(await syscall(first.proc, 'flock', first.fd, Exclusive | NonBlocking), 0);
	});

	test('mistakes', async () => {
		const [{ proc, fd }] = await share(1);
		assert.equal(await syscall(proc, 'flock', fd, 0), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'flock', fd, Shared | Exclusive), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'flock', 99, Shared), -Errno.EBADF);
		assert.equal(await syscall(proc, 'flock', 99, Mandatory), 0);
	});
});

test('from WASM', async () => {
	const [{ proc, fd, path }] = await share(1);
	await lock(proc, fd, LockType.Write, 10, 5);

	const data = new Uint8Array(256);
	data.set(encodeUTF8(path), 64);
	data.set(flock_bytes(range(LockType.Write, 0, 0)), 128);
	data.set(flock_bytes(range(LockType.Write, 0, 10)), 160);
	const opened = 3;
	const wasm = assemble(
		[
			{ name: 'SYS_open', args: [64, O_RDWR | O_CREAT, 0o644] },
			{ name: 'SYS_fcntl', args: [opened, FcntlCommand.SetLock, 128] },
			{ name: 'SYS_fcntl', args: [opened, FcntlCommand.GetLock, 128] },
			{ name: 'SYS_fcntl', args: [opened, FcntlCommand.SetLock, 160] },
			{ name: 'SYS_flock', args: [opened, FlockOperation.Exclusive | FlockOperation.NonBlocking] },
		],
		data,
		256
	);

	const memory = await run_program(wasm);
	assert.deepEqual([...new BigInt64Array(memory.buffer, 0, 5)], [3n, -BigInt(Errno.EAGAIN), 0n, 0n, 0n]);
	assert.deepEqual(read_flock(memory.subarray(128, 160)), { type: LockType.Write, whence: SEEK_SET, start: 10, length: 5, pid: proc.pid });
	assert.equal(await conflict(proc, fd, 0, 0), undefined);
});
