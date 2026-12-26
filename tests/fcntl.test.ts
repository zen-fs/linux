// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_APPEND, O_CREAT, O_DIRECT, O_NONBLOCK, O_RDONLY, O_RDWR, O_TRUNC, O_WRONLY } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import { execve, set_thread_factory } from '@zenfs/linux';
import * as abi from '@zenfs/linux/uapi/abi';
import { Errno } from 'kerium';
import assert from 'node:assert/strict';
import { before, suite, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { boot, make_process, region_of, register_device, syscall } from './common.ts';

before(boot);

const open = (proc: Process, path: string, flags: number): Promise<number> => syscall(proc, 'open', path, flags, 0o644);
const fcntl = (proc: Process, fd: number, command: number, arg: number = 0): Promise<number> => syscall(proc, 'fcntl', fd, command, arg);

async function make_pipe(proc: Process, flags: number = 0): Promise<[number, number]> {
	assert.equal(await syscall(proc, 'pipe', flags), 0);
	const [read, write] = new Int32Array(region_of(proc).buffer);
	return [read, write];
}

test('duplicating uses the first free descriptor from the argument on', async () => {
	const proc = make_process();
	assert.equal(await fcntl(proc, 0, abi.FcntlCommand.Duplicate, 1), 3);
	assert.equal(await fcntl(proc, 0, abi.FcntlCommand.Duplicate, 10), 10);
	assert.equal(await fcntl(proc, 0, abi.FcntlCommand.DuplicateCloseOnExec, 10), 11);
	assert.equal(await fcntl(proc, 10, abi.FcntlCommand.GetDescriptorFlags), 0);
	assert.equal(await fcntl(proc, 11, abi.FcntlCommand.GetDescriptorFlags), abi.FD_CLOEXEC);
	assert.equal(await fcntl(proc, 0, abi.FcntlCommand.Duplicate, -1), -Errno.EINVAL);
	assert.equal(await fcntl(proc, 99, abi.FcntlCommand.Duplicate), -Errno.EBADF);
	assert.equal(await fcntl(proc, 0, 999), -Errno.EINVAL);
});

suite('File status flags', () => {
	test('leave out the ones for opening', async () => {
		const proc = make_process();
		const fd = await open(proc, '/flags', O_WRONLY | O_CREAT | O_TRUNC | O_APPEND | abi.O_CLOEXEC);
		assert.equal(await fcntl(proc, fd, abi.FcntlCommand.GetStatusFlags), O_WRONLY | O_APPEND);
		assert.equal(await fcntl(proc, await open(proc, '/dev/null', O_RDWR | abi.O_CLOEXEC), abi.FcntlCommand.GetStatusFlags), O_RDWR);
		assert.equal(
			fs.readFileSync(`/proc/${proc.pid}/fdinfo/${fd}`, 'utf8').split('\n')[1],
			'flags:\t0' + (O_WRONLY | O_APPEND | abi.O_CLOEXEC).toString(8)
		);
	});

	test('are shared by copies and apply right away', async () => {
		const proc = make_process();
		const [read, write] = await make_pipe(proc);
		const copy = await syscall(proc, 'dup', read);
		assert.equal(await fcntl(proc, read, abi.FcntlCommand.SetStatusFlags, O_NONBLOCK | O_RDWR), 0);
		assert.equal(await fcntl(proc, copy, abi.FcntlCommand.GetStatusFlags), O_RDONLY | O_NONBLOCK);
		assert.equal(await fcntl(proc, write, abi.FcntlCommand.GetStatusFlags), O_WRONLY);
		assert.equal(await syscall(proc, 'read', copy, 1, -1), -Errno.EAGAIN);

		assert.equal(await fcntl(proc, copy, abi.FcntlCommand.SetStatusFlags, 0), 0);
		const reading = syscall(proc, 'read', read, 1, -1);
		await setImmediate();
		await syscall(proc, 'write', write, new Uint8Array(1), -1);
		assert.equal(await reading, 1);
	});

	test('drivers see the change', async () => {
		const seen: number[] = [];
		const { path } = register_device('fcntl', { write: file => void seen.push(file.flags) });
		const proc = make_process();
		const fd = await open(proc, path, O_WRONLY);
		await fcntl(proc, fd, abi.FcntlCommand.SetStatusFlags, O_NONBLOCK);
		await syscall(proc, 'write', fd, new Uint8Array(1), -1);
		assert.deepEqual(seen, [O_WRONLY | O_NONBLOCK]);
		assert.equal(await fcntl(proc, fd, abi.FcntlCommand.SetStatusFlags, O_DIRECT), -Errno.EINVAL);
	});

	test('of other files', async () => {
		const proc = make_process();
		const fd = await open(proc, '/regular', O_RDWR | O_CREAT);
		assert.equal(await fcntl(proc, fd, abi.FcntlCommand.SetStatusFlags, O_RDWR), 0);
		assert.equal(await fcntl(proc, fd, abi.FcntlCommand.SetStatusFlags, O_APPEND), 0);
		assert.equal(await fcntl(proc, fd, abi.FcntlCommand.GetStatusFlags), O_RDWR | O_APPEND);
		await syscall(proc, 'write', fd, new Uint8Array(4), -1);
		await syscall(proc, 'lseek', fd, 0, abi.Whence.Set);
		await syscall(proc, 'write', fd, new Uint8Array(4), -1);
		assert.equal(fs.statSync('/regular').size, 8);
	});
});

suite('Close on exec', () => {
	test('belongs to the descriptor', async () => {
		const proc = make_process();
		const fd = await open(proc, '/dev/null', O_RDWR | abi.O_CLOEXEC);
		const copy = await syscall(proc, 'dup', fd);
		assert.equal(await fcntl(proc, fd, abi.FcntlCommand.GetDescriptorFlags), abi.FD_CLOEXEC);
		assert.equal(await fcntl(proc, copy, abi.FcntlCommand.GetDescriptorFlags), 0);
		assert.equal(await fcntl(proc, copy, abi.FcntlCommand.SetDescriptorFlags, abi.FD_CLOEXEC), 0);
		assert.equal(await syscall(proc, 'dup2', 0, copy), copy);
		assert.equal(await fcntl(proc, copy, abi.FcntlCommand.GetDescriptorFlags), 0);

		await syscall(proc, 'close', fd);
		assert.equal(await open(proc, '/dev/null', O_RDWR), fd);
		assert.equal(await fcntl(proc, fd, abi.FcntlCommand.GetDescriptorFlags), 0);

		for (const end of await make_pipe(proc, abi.O_CLOEXEC))
			assert.equal(await fcntl(proc, end, abi.FcntlCommand.GetDescriptorFlags), abi.FD_CLOEXEC);
	});

	test('execve closes them, once it is sure to happen', async () => {
		let released = 0;
		const { path } = register_device('cloexec', {
			async release() {
				await setImmediate();
				released++;
			},
		});
		const proc = make_process();
		const kept = await open(proc, path, O_RDWR);
		const closed = await open(proc, path, O_RDWR | abi.O_CLOEXEC);
		const child = make_process({ parent: proc });
		assert.equal(await fcntl(child, closed, abi.FcntlCommand.GetDescriptorFlags), abi.FD_CLOEXEC);

		await assert.rejects(execve(proc, '/bin/missing'), { code: 'ENOENT' });
		assert.equal(await fcntl(proc, closed, abi.FcntlCommand.GetDescriptorFlags), abi.FD_CLOEXEC);

		fs.mkdirSync('/bin');
		for (const file of ['/bin/node', '/bin/program']) fs.writeFileSync(file, 'program', { mode: 0o755 });

		let released_at_start: number | undefined;
		set_thread_factory(() => {
			released_at_start = released;
			return { post() {}, terminate() {}, onMessage() {}, onExit() {}, onError() {} };
		});

		await execve(child, '/bin/program');
		assert.equal(released_at_start, 0);
		await execve(proc, '/bin/program');
		assert.equal(released_at_start, 1);
		assert.equal(await fcntl(proc, closed, abi.FcntlCommand.GetDescriptorFlags), -Errno.EBADF);
		assert.equal(await fcntl(proc, kept, abi.FcntlCommand.GetDescriptorFlags), 0);
	});
});
