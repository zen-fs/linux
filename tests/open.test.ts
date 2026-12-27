// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_RDONLY, O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import { AT_FDCWD, CloseRangeFlag, FcntlCommand, FileSeal, MemfdFlag, O_PATH, ResolveFlag, Stat } from '@zenfs/linux/uapi/abi';
import { Errno } from 'kerium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { before, beforeEach, suite, test } from 'node:test';
import { boot, make_process, region_of, syscall } from './common.ts';

let proc: Process;

before(async () => {
	await boot();
	fs.mkdirSync('/tree/inside/deep', { recursive: true });
	fs.writeFileSync('/tree/file', 'file');
	fs.writeFileSync('/tree/inside/file', 'inside');
	fs.symlinkSync('/tree/file', '/tree/absolute');
	fs.symlinkSync('../file', '/tree/inside/up');
	fs.symlinkSync('inside', '/tree/link');
	fs.symlinkSync('loop', '/tree/loop');
});
beforeEach(() => void (proc = make_process()));

async function text(fd: number): Promise<string | number> {
	const length = await syscall(proc, 'read', fd, 100, 0);
	return length < 0 ? length : decodeUTF8(region_of(proc));
}

suite('O_PATH', () => {
	test('is only good for the path', async () => {
		fs.chmodSync('/tree/file', 0);
		Object.assign(proc.context.credentials, { uid: 5, euid: 5, suid: 5 });
		const fd = await syscall(proc, 'open', '/tree/file', O_PATH | O_RDWR, 0);
		assert.ok(fd >= 0);
		fs.chmodSync('/tree/file', 0o644);

		assert.equal(await syscall(proc, 'read', fd, 1, -1), -Errno.EBADF);
		assert.equal(await syscall(proc, 'write', fd, Uint8Array.of(1), -1), -Errno.EBADF);
		assert.equal(await syscall(proc, 'fchmod', fd, 0), -Errno.EBADF);
		assert.equal(await syscall(proc, 'fcntl', fd, FcntlCommand.SetStatusFlags, 0), -Errno.EBADF);
		assert.equal(await syscall(proc, 'fcntl', fd, FcntlCommand.GetStatusFlags, 0), O_PATH);
		assert.equal(await syscall(proc, 'fstat', fd), Stat.size);
		assert.equal(new Stat(region_of(proc).buffer).size, 4);

		const copy = await syscall(proc, 'dup', fd);
		assert.equal(await syscall(proc, 'fcntl', fd, FcntlCommand.IsDuplicate, copy), 1);
		assert.equal(await syscall(proc, 'fcntl', fd, FcntlCommand.IsDuplicate, 0), 0);
		assert.equal(await text(await syscall(proc, 'open', `/proc/${proc.pid}/fd/${copy}`, O_RDONLY, 0)), 'file');
		assert.equal(await syscall(proc, 'close', fd), 0);
	});

	test('directories and links', async () => {
		const directory = await syscall(proc, 'open', '/tree/link', O_PATH | O_DIRECTORY, 0);
		assert.equal(await text(await syscall(proc, 'openat2', directory, 'file', 0, 0, 0)), 'inside');
		assert.equal(await syscall(proc, 'fchdir', directory), 0);
		assert.equal(proc.context.pwd, '/tree/inside');

		const link = await syscall(proc, 'open', '/tree/link', O_PATH | O_NOFOLLOW, 0);
		assert.equal(fs.readlinkSync(`/proc/${proc.pid}/fd/${link}`), '/tree/link');
		assert.equal(await syscall(proc, 'open', '/tree/link', O_PATH | O_NOFOLLOW | O_DIRECTORY, 0), -Errno.ENOTDIR);
		assert.equal(await syscall(proc, 'open', '/tree/file', O_PATH | O_DIRECTORY, 0), -Errno.ENOTDIR);
		assert.equal(await syscall(proc, 'open', '/tree/nothing', O_PATH | O_CREAT, 0o644), -Errno.ENOENT);
	});
});

suite('openat2', () => {
	const { Beneath, InRoot, NoSymbolicLinks, NoMagicLinks, NoCrossDevice } = ResolveFlag;
	let tree: number;
	beforeEach(async () => void (tree = await syscall(proc, 'open', '/tree', O_PATH, 0)));

	const open = async (path: string, resolve: number, flags: number = 0): Promise<string | number> => {
		const fd = await syscall(proc, 'openat2', tree, path, flags, 0, resolve);
		return fd < 0 ? fd : await text(fd);
	};

	test('staying beneath a directory', async () => {
		assert.equal(await open('link/file', Beneath), 'inside');
		assert.equal(await open('link/up', Beneath), 'file');
		assert.equal(await open('inside/../file', Beneath), 'file');
		for (const path of ['../tree/file', '/tree/file', 'absolute']) assert.equal(await open(path, Beneath), -Errno.EXDEV);
	});

	test('with the directory as the root', async () => {
		assert.equal(await open('/file', InRoot), 'file');
		assert.equal(await open('../../inside/../../file', InRoot), 'file');
		assert.equal(await open('absolute', InRoot), -Errno.ENOENT);
	});

	test('without links', async () => {
		assert.equal(await open('inside/file', NoSymbolicLinks), 'inside');
		assert.equal(await open('link/file', NoSymbolicLinks), -Errno.ELOOP);
		assert.equal(await open('loop', Beneath), -Errno.ELOOP);

		const magic = `/proc/${proc.pid}/fd/${await syscall(proc, 'open', '/tree/file', O_RDONLY, 0)}`;
		assert.equal(await open(magic, 0), 'file');
		assert.equal(await open(magic, NoMagicLinks), -Errno.ELOOP);
		assert.equal(await open(magic, NoCrossDevice), -Errno.EXDEV);
		assert.equal(await open('link/../file', NoCrossDevice), 'file');
		assert.equal(await syscall(proc, 'openat2', AT_FDCWD, 'proc/mounts', 0, 0, NoCrossDevice), -Errno.EXDEV);
	});

	test('creating', async () => {
		assert.equal(await syscall(proc, 'openat2', tree, 'link/new', O_CREAT | O_EXCL | O_WRONLY, 0o600, Beneath), 4);
		assert.equal(fs.statSync('/tree/inside/new').mode & 0o777, 0o600);
		assert.equal(await syscall(proc, 'openat2', tree, 'link/new', O_CREAT | O_EXCL | O_WRONLY, 0o600, Beneath), -Errno.EEXIST);
	});

	test('mistakes', async () => {
		assert.equal(await open('file', 0x40), -Errno.EINVAL);
		assert.equal(await open('file', Beneath | InRoot), -Errno.EINVAL);
		assert.equal(await open('file', 0, 8), -Errno.EINVAL);
		assert.equal(await open('file', 0, O_PATH | O_RDWR), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'openat2', tree, 'file', 0, 0o600, 0), -Errno.EINVAL);
		assert.equal(await open('', 0), -Errno.ENOENT);
		assert.equal(await open('file/x', Beneath), -Errno.ENOTDIR);
	});
});

test('close_range', async () => {
	const fds = await Promise.all(Array.from({ length: 5 }, () => syscall(proc, 'open', '/tree/file', O_RDONLY, 0)));
	const open = (): boolean[] => fds.map(fd => proc.context.descriptors.has(fd));
	const last = 0xffffffff;

	assert.equal(await syscall(proc, 'close_range', fds[1], fds[2], 0), 0);
	assert.deepEqual(open(), [true, false, false, true, true]);
	assert.equal(await syscall(proc, 'close_range', fds[4], last, CloseRangeFlag.CloseOnExec), 0);
	assert.deepEqual(open(), [true, false, false, true, true]);
	assert.equal(await syscall(proc, 'close_range', 0, last, CloseRangeFlag.OnlyCloseOnExec), 0);
	assert.deepEqual(open(), [true, false, false, true, false]);
	assert.equal(await syscall(proc, 'close_range', 0, fds[0], CloseRangeFlag.Except), 0);
	assert.deepEqual(open(), [true, false, false, false, false]);
	assert.equal(await syscall(proc, 'close_range', 2, 1, 0), -Errno.EINVAL);
	assert.equal(await syscall(proc, 'close_range', 0, 1, 1), -Errno.EINVAL);
});

suite('memfd_create', () => {
	const { AddSeals, GetSeals } = FcntlCommand;

	test('a file without a name', async () => {
		const fd = await syscall(proc, 'memfd_create', 'some', 0);
		assert.equal(await syscall(proc, 'write', fd, encodeUTF8('data'), -1), 4);
		const link = `/proc/${proc.pid}/fd/${fd}`;
		assert.equal(fs.readlinkSync(link), '/memfd:some (deleted)');

		const again = await syscall(proc, 'open', link, O_RDONLY, 0);
		await syscall(proc, 'close', fd);
		assert.equal(await text(again), 'data');
		assert.equal(await syscall(proc, 'write', again, encodeUTF8('data'), -1), -Errno.EBADF);
		assert.equal(await syscall(proc, 'fcntl', again, GetSeals, 0), FileSeal.Seal);
	});

	test('seals', async () => {
		const fd = await syscall(proc, 'memfd_create', '', MemfdFlag.AllowSealing);
		await syscall(proc, 'write', fd, encodeUTF8('data'), -1);
		assert.equal(await syscall(proc, 'fcntl', fd, AddSeals, FileSeal.Shrink | FileSeal.Grow), 0);
		assert.equal(await syscall(proc, 'ftruncate', fd, 1), -Errno.EPERM);
		assert.equal(await syscall(proc, 'ftruncate', fd, 10), -Errno.EPERM);
		assert.equal(await syscall(proc, 'write', fd, encodeUTF8('x'), 4), -Errno.EPERM);
		assert.equal(await syscall(proc, 'write', fd, encodeUTF8('x'), 0), 1);

		assert.equal(await syscall(proc, 'fcntl', fd, AddSeals, FileSeal.Write | FileSeal.Seal), 0);
		assert.equal(await syscall(proc, 'write', fd, encodeUTF8('x'), 0), -Errno.EPERM);
		assert.equal(await syscall(proc, 'fcntl', fd, AddSeals, FileSeal.Exec), -Errno.EPERM);
		assert.equal(await text(fd), 'xata');
	});

	test('mistakes', async () => {
		assert.equal(await syscall(proc, 'memfd_create', 'x'.repeat(250), 0), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'memfd_create', '', 0x100), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'memfd_create', '', MemfdFlag.Exec | MemfdFlag.NoExecSeal), -Errno.EINVAL);
		const temporary = await syscall(proc, 'open', '/tree/file', O_RDWR, 0);
		assert.equal(await syscall(proc, 'fcntl', temporary, GetSeals, 0), FileSeal.Seal);
		const other = await syscall(proc, 'open', '/proc/uptime', O_RDONLY, 0);
		assert.equal(await syscall(proc, 'fcntl', other, GetSeals, 0), -Errno.EINVAL);
	});
});
