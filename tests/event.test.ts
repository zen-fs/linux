// SPDX-License-Identifier: LGPL-3.0-or-later
import { O_NONBLOCK } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import { EPOLLHUP, EPOLLIN, EPOLLOUT, Signal, signal_name, sigset_of } from '@zenfs/linux';
import { Clock, FD_CLOEXEC, FcntlCommand, O_CLOEXEC } from '@zenfs/linux/uapi/abi';
import { EpollEvent, EpollFlag, EpollOp, EventFdFlag, TimerFlag } from '@zenfs/linux/uapi/event';
import { ChildCode, SignalCode, SignalFdFlag, SignalFdInfo } from '@zenfs/linux/uapi/signal';
import { Errno } from 'kerium';
import assert from 'node:assert/strict';
import { before, beforeEach, suite, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { boot, make_process, region_of, syscall } from './common.ts';

let proc: Process;

before(boot);
beforeEach(() => void (proc = make_process()));

function count(value: bigint): Uint8Array {
	return new Uint8Array(new BigUint64Array([value]).buffer);
}

async function read_count(fd: number): Promise<bigint | number> {
	const result = await syscall(proc, 'read', fd, 8, -1);
	return result == 8 ? new BigUint64Array(region_of(proc).buffer)[0] : result;
}

async function make_pipe(): Promise<[read: number, write: number]> {
	assert.equal(await syscall(proc, 'pipe', O_NONBLOCK), 0);
	const [read, write] = new Int32Array(region_of(proc).buffer);
	return [read, write];
}

async function wait(epoll: number, timeout: number = 0, most: number = 10): Promise<[events: number, data: bigint][]> {
	const ready = await syscall(proc, 'epoll_wait', epoll, most, timeout);
	assert.ok(ready >= 0, `epoll_wait failed with ${ready}`);
	const { buffer } = region_of(proc);
	return Array.from({ length: ready }, (_, i) => {
		const { events, data } = new EpollEvent(buffer, i * EpollEvent.size);
		return [events, data];
	});
}

suite('eventfd', () => {
	test('counts', async () => {
		const fd = await syscall(proc, 'eventfd', 2, EventFdFlag.NonBlocking | EventFdFlag.CloseOnExec);
		assert.equal(await syscall(proc, 'fcntl', fd, FcntlCommand.GetDescriptorFlags, 0), FD_CLOEXEC);
		assert.equal(await syscall(proc, 'write', fd, count(3n), -1), 8);
		assert.equal(await read_count(fd), 5n);
		assert.equal(await read_count(fd), -Errno.EAGAIN);
		assert.equal(await syscall(proc, 'read', fd, 4, -1), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'write', fd, count(2n ** 64n - 1n), -1), -Errno.EINVAL);
	});

	test('as a semaphore', async () => {
		const fd = await syscall(proc, 'eventfd', 2, EventFdFlag.NonBlocking | EventFdFlag.Semaphore);
		assert.deepEqual([await read_count(fd), await read_count(fd), await read_count(fd)], [1n, 1n, -Errno.EAGAIN]);
	});

	test('waiting for the other side', async () => {
		const fd = await syscall(proc, 'eventfd', 0, 0);
		const reading = read_count(fd);
		await syscall(proc, 'write', fd, count(2n ** 64n - 3n), -1);
		assert.equal(await reading, 2n ** 64n - 3n);

		await syscall(proc, 'write', fd, count(2n ** 64n - 3n), -1);
		const writing = syscall(proc, 'write', fd, count(5n), -1);
		await setTimeout(1);
		const other = make_process({ parent: proc });
		assert.equal(await syscall(other, 'read', fd, 8, -1), 8);
		assert.equal(await writing, 8);
		assert.equal(await read_count(fd), 5n);
	});
});

suite('timerfd', () => {
	test('goes off over and over', async () => {
		const fd = await syscall(proc, 'timerfd_create', Clock.Monotonic, 0);
		assert.equal(await syscall(proc, 'timerfd_settime', fd, 0, 10, 10), 0);
		assert.ok((await read_count(fd)) >= 1n);
		await setTimeout(50);
		assert.ok((await read_count(fd)) >= 3n);

		await syscall(proc, 'timerfd_settime', fd, 0, 0, 0);
		const [value, interval] = new Float64Array(region_of(proc).buffer);
		assert.ok(value > 0 && value <= 10);
		assert.equal(interval, 10);
		await syscall(proc, 'timerfd_gettime', fd);
		assert.deepEqual([...new Float64Array(region_of(proc).buffer)], [0, 0]);
	});

	test('absolute times', async () => {
		const fd = await syscall(proc, 'timerfd_create', Clock.Realtime, O_NONBLOCK);
		await syscall(proc, 'timerfd_settime', fd, TimerFlag.Absolute, Date.now() - 1000, 0);
		await setTimeout(10);
		assert.equal(await read_count(fd), 1n);

		await syscall(proc, 'timerfd_settime', fd, TimerFlag.Absolute | TimerFlag.CancelOnSet, Number.MAX_SAFE_INTEGER, 0);
		await setTimeout(10);
		assert.equal(await read_count(fd), -Errno.EAGAIN);
		await syscall(proc, 'close', fd);
	});

	test('bad arguments', async () => {
		assert.equal(await syscall(proc, 'timerfd_create', Clock.ProcessCpu, 0), -Errno.EINVAL);
		const fd = await syscall(proc, 'eventfd', 0, 0);
		assert.equal(await syscall(proc, 'timerfd_settime', fd, 0, 1, 0), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'timerfd_settime', 99, 0, 1, 0), -Errno.EBADF);
	});
});

suite('signalfd', () => {
	const child_signals = sigset_of(Signal.CHLD, Signal.USR1, Signal.RTMIN + 4);

	async function read_signals(fd: number, count: number = 10): Promise<SignalFdInfo[] | number> {
		const length = await syscall(proc, 'read', fd, count * SignalFdInfo.size, -1);
		if (length < 0) return length;
		const { buffer } = region_of(proc);
		return Array.from({ length: length / SignalFdInfo.size }, (_, i) => new SignalFdInfo(buffer, i * SignalFdInfo.size));
	}

	test('reads blocked signals in order', async () => {
		const fd = await syscall(proc, 'signalfd', -1, child_signals, SignalFdFlag.NonBlocking);
		assert.equal(await read_signals(fd), -Errno.EAGAIN);
		proc.set_blocked(child_signals);

		for (const value of [1, 2]) proc.kill(Signal.RTMIN + 4, { code: SignalCode.Queue, value });
		const child = make_process({ parent: proc });
		child.exit(7);
		proc.kill(Signal.USR1);
		proc.kill(Signal.USR1);
		assert.equal(proc.held, child_signals);

		const signals = (await read_signals(fd)) as SignalFdInfo[];
		assert.deepEqual(
			signals.map(({ signo, code, int }) => [signo, code, int]),
			[
				[Signal.USR1, SignalCode.Kernel, 0],
				[Signal.CHLD, ChildCode.Exited, 0],
				[Signal.RTMIN + 4, SignalCode.Queue, 1],
				[Signal.RTMIN + 4, SignalCode.Queue, 2],
			]
		);
		assert.deepEqual([signals[1].pid, signals[1].status], [child.pid, 7]);
		assert.equal(proc.held, 0n);
	});

	test('waiting, with epoll and without', async () => {
		const fd = await syscall(proc, 'signalfd', -1, sigset_of(Signal.USR1), 0);
		proc.set_blocked(child_signals);
		const epoll = await syscall(proc, 'epoll_create', 0);
		await syscall(proc, 'epoll_ctl', epoll, EpollOp.Add, fd, { events: EPOLLIN, data: 5n });

		const waiting = wait(epoll, -1);
		proc.kill(Signal.CHLD);
		await setTimeout(1);
		proc.kill(Signal.USR1);
		assert.deepEqual(await waiting, [[EPOLLIN, 5n]]);
		assert.equal(((await read_signals(fd)) as SignalFdInfo[]).length, 1);

		const reading = read_signals(fd);
		await setTimeout(1);
		assert.equal(await syscall(proc, 'signalfd', fd, sigset_of(Signal.CHLD), 0), fd);
		assert.equal(((await reading) as SignalFdInfo[])[0].signo, Signal.CHLD);
	});

	test('signals that nobody blocked', async () => {
		const child = make_process({ parent: proc });
		child.kill(Signal.RTMIN + 4);
		assert.equal(child.killed_by, Signal.RTMIN + 4);
		assert.equal(signal_name(Signal.RTMIN + 4), 'SIGRTMIN+4');
		assert.throws(() => proc.kill(65), { code: 'EINVAL' });
	});
});

suite('epoll', () => {
	let epoll: number;
	beforeEach(async () => void (epoll = await syscall(proc, 'epoll_create', O_CLOEXEC)));

	const add = (fd: number, events: number, data: bigint = BigInt(fd)): Promise<number> =>
		syscall(proc, 'epoll_ctl', epoll, EpollOp.Add, fd, { events, data });

	test('reports files as long as they are ready', async () => {
		const [read, write] = await make_pipe();
		assert.equal(await add(read, EPOLLIN, 2n ** 63n + 1n), 0);
		assert.equal(await add(write, EPOLLOUT), 0);
		assert.deepEqual(await wait(epoll), [[EPOLLOUT, BigInt(write)]]);
		assert.equal(await syscall(proc, 'epoll_ctl', epoll, EpollOp.Delete, write), 0);

		const waiting = wait(epoll, -1);
		await syscall(proc, 'write', write, Uint8Array.of(1), -1);
		assert.deepEqual(await waiting, [[EPOLLIN, 2n ** 63n + 1n]]);
		assert.deepEqual(await wait(epoll), [[EPOLLIN, 2n ** 63n + 1n]]);

		await syscall(proc, 'read', read, 1, -1);
		assert.deepEqual(await wait(epoll), []);
		await syscall(proc, 'close', write);
		assert.deepEqual(await wait(epoll), [[EPOLLHUP, 2n ** 63n + 1n]]);
	});

	test('edge-triggered and one-shot', async () => {
		const [read, write] = await make_pipe();
		await add(read, EPOLLIN | EpollFlag.EdgeTriggered);
		await syscall(proc, 'write', write, Uint8Array.of(1), -1);
		assert.equal((await wait(epoll)).length, 1);
		assert.equal((await wait(epoll)).length, 0);
		await syscall(proc, 'write', write, Uint8Array.of(2), -1);
		assert.equal((await wait(epoll)).length, 1);

		const again = { events: EPOLLIN | EpollFlag.OneShot, data: 7n };
		assert.equal(await syscall(proc, 'epoll_ctl', epoll, EpollOp.Modify, read, again), 0);
		assert.deepEqual(await wait(epoll), [[EPOLLIN, 7n]]);
		await syscall(proc, 'write', write, Uint8Array.of(3), -1);
		assert.deepEqual(await wait(epoll), []);
		await syscall(proc, 'epoll_ctl', epoll, EpollOp.Modify, read, again);
		assert.deepEqual(await wait(epoll), [[EPOLLIN, 7n]]);
	});

	test('takes turns when not everything fits', async () => {
		const files = await Promise.all([1, 2, 3].map(() => syscall(proc, 'eventfd', 1, 0)));
		for (const fd of files) await add(fd, EPOLLIN);
		const seen = new Set<bigint>();
		for (let i = 0; i < files.length; i++) for (const [, data] of await wait(epoll, 0, 1)) seen.add(data);
		assert.equal(seen.size, 3);
	});

	test('closed files go away once nothing has them open', async () => {
		const fd = await syscall(proc, 'eventfd', 1, 0);
		const duplicate = await syscall(proc, 'dup', fd);
		await add(fd, EPOLLIN);
		await syscall(proc, 'close', fd);
		assert.equal((await wait(epoll)).length, 1);
		await syscall(proc, 'close', duplicate);
		assert.equal((await wait(epoll)).length, 0);
	});

	test('instances inside of each other', async () => {
		const outer = await syscall(proc, 'epoll_create', 0);
		assert.equal(await syscall(proc, 'epoll_ctl', outer, EpollOp.Add, epoll, { events: EPOLLIN, data: 1n }), 0);
		assert.equal(await add(outer, EPOLLIN), -Errno.ELOOP);
		assert.equal(await add(epoll, EPOLLIN), -Errno.EINVAL);

		const fd = await syscall(proc, 'eventfd', 0, 0);
		await add(fd, EPOLLIN);
		const waiting = wait(outer, -1);
		await syscall(proc, 'write', fd, count(1n), -1);
		assert.deepEqual(await waiting, [[EPOLLIN, 1n]]);
	});

	test('errors, timeouts and signals', async () => {
		const fd = await syscall(proc, 'eventfd', 0, 0);
		assert.equal(await syscall(proc, 'epoll_ctl', epoll, EpollOp.Modify, fd, { events: 0, data: 0n }), -Errno.ENOENT);
		assert.equal(await syscall(proc, 'epoll_ctl', epoll, EpollOp.Delete, fd), -Errno.ENOENT);
		assert.equal(await add(fd, EPOLLIN), 0);
		assert.equal(await add(fd, EPOLLIN), -Errno.EEXIST);
		assert.equal(await add(99, EPOLLIN), -Errno.EBADF);
		assert.equal(await syscall(proc, 'epoll_wait', epoll, 0, 0), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'epoll_wait', fd, 1, 0), -Errno.EINVAL);

		assert.deepEqual(await wait(epoll, 5), []);
		await syscall(proc, 'sigaction', Signal.USR1, true);
		const waiting = syscall(proc, 'epoll_wait', epoll, 1, -1);
		await setTimeout(1);
		proc.kill(Signal.USR1);
		assert.equal(await waiting, -Errno.EINTR);
	});
});
