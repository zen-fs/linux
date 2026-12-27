// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_CREAT, O_DIRECTORY, O_RDONLY, O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import { AT_FDCWD, AtFlag, O_CLOEXEC, read_dirents } from '@zenfs/linux/uapi/abi';
import { Attribute, ConfigCommand, Flag, MoveMountFlag, OpenTreeFlag, PickFlag, UnmountFlag } from '@zenfs/linux/uapi/mount';
import { CloneFlag } from '@zenfs/linux/uapi/sched';
import { Errno } from 'kerium';
import assert from 'node:assert/strict';
import { before, beforeEach, suite, test } from 'node:test';
import { decodeUTF8 } from 'utilium';
import { boot, make_process, region_of, syscall } from './common.ts';

const { FromEmptyPath, ToEmptyPath, Beneath, SetGroup } = MoveMountFlag;

let proc: Process, directory: string;
let count = 0;

before(boot);
beforeEach(async () => {
	proc = make_process();
	directory = `/api${count++}`;
	fs.mkdirSync(directory);
	assert.equal(await syscall(proc, 'mount', 'base', directory, 'tmpfs', 0, ''), 0);
	for (const name of ['/a', '/b']) fs.mkdirSync(directory + name);
	fs.writeFileSync(directory + '/file', '');
});

const set = (fd: number, name: string, value?: string): Promise<number> =>
	syscall(proc, 'fsconfig', fd, value === undefined ? ConfigCommand.SetFlag : ConfigCommand.SetString, name, value, 0);
const run = (fd: number, command: ConfigCommand): Promise<number> => syscall(proc, 'fsconfig', fd, command, undefined, undefined, 0);
const fsmount = (fd: number, attributes: number = 0): Promise<number> => syscall(proc, 'fsmount', fd, 0, attributes);

/** Mount a tmpfs with a file in it, without putting it anywhere */
async function detached(source: string): Promise<number> {
	const fd = await syscall(proc, 'fsopen', 'tmpfs', 0);
	await set(fd, 'source', source);
	assert.equal(await run(fd, ConfigCommand.Create), 0);
	const mount = await fsmount(fd);
	await syscall(proc, 'close', fd);
	await syscall(proc, 'close', await open_at(mount, source, O_CREAT | O_WRONLY));
	return mount;
}

const open_at = (dirfd: number, path: string, flags: number = O_RDONLY): Promise<number> =>
	syscall(proc, 'openat2', dirfd, path, flags, flags & O_CREAT ? 0o644 : 0, 0);
const move = (from: number, to: string, flags: number = 0): Promise<number> =>
	syscall(proc, 'move_mount', from, '', AT_FDCWD, directory + to, FromEmptyPath | flags);
const clone = (path: string, flags: number = 0): Promise<number> =>
	syscall(proc, 'open_tree', AT_FDCWD, directory + path, OpenTreeFlag.Clone | flags);
const change = (fd: number, values: { set?: number; clear?: number; propagation?: number }, flags: number = 0): Promise<number> =>
	syscall(proc, 'mount_setattr', fd, '', AtFlag.EmptyPath | flags, { set: 0, clear: 0, propagation: 0, user_namespace: 0, ...values });

async function names(dirfd: number): Promise<string[]> {
	const fd = await open_at(dirfd, '.', O_RDONLY | O_DIRECTORY);
	assert.ok(fd >= 0, `open: ${fd}`);
	await syscall(proc, 'getdents', fd);
	const entries = read_dirents(region_of(proc)).map(({ name }) => name);
	await syscall(proc, 'close', fd);
	return entries.filter(name => name != '.' && name != '..').sort();
}

function mounts(): string[] {
	return fs
		.readFileSync('/proc/self/mounts', 'utf8')
		.split('\n')
		.filter(line => line.includes(directory + '/'))
		.map(line => line.replaceAll(directory, ''));
}

async function log(fd: number): Promise<string | number> {
	const length = await syscall(proc, 'read', fd, 1000, -1);
	return length < 0 ? length : decodeUTF8(region_of(proc));
}

suite('Setting up a file system', () => {
	test('with parameters', async () => {
		const fd = await syscall(proc, 'fsopen', 'tmpfs', 0);
		assert.equal(await fsmount(fd), -Errno.EINVAL);
		for (const [name, value] of [['source', 'some'], ['size', '1M'], ['mode', '0750'], ['ro']]) assert.equal(await set(fd, name, value), 0);
		assert.equal(await run(fd, ConfigCommand.Reconfigure), -Errno.EBUSY);
		assert.equal(await run(fd, ConfigCommand.Create), 0);
		assert.equal(await run(fd, ConfigCommand.Create), -Errno.EBUSY);
		assert.equal(await set(fd, 'size', '2M'), -Errno.EBUSY);

		const mount = await fsmount(fd, Attribute.NoSetuid | Attribute.NoAccessTime);
		assert.equal(await fsmount(fd), -Errno.EBUSY);
		assert.deepEqual(mounts(), []);
		assert.equal(await move(mount, '/a'), 0);
		assert.deepEqual(mounts(), ['some /a tmpfs ro,nosuid,noatime,size=1024k,mode=750 0 0']);

		await set(fd, 'rw');
		await set(fd, 'size', '2M');
		assert.equal(await run(fd, ConfigCommand.Reconfigure), 0);
		assert.deepEqual(mounts(), ['some /a tmpfs rw,nosuid,noatime,size=2048k,mode=750 0 0']);
	});

	test('says what is wrong', async () => {
		assert.equal(await syscall(proc, 'fsopen', 'nothing', 0), -Errno.ENODEV);
		const fd = await syscall(proc, 'fsopen', 'tmpfs', 0);
		assert.equal(await log(fd), -Errno.ENODATA);
		assert.equal(await set(fd, 'what', '1'), -Errno.EINVAL);
		assert.equal(await set(fd, 'mode', '9'), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'read', fd, 4, -1), -Errno.EMSGSIZE);
		assert.equal(await log(fd), "e tmpfs: Unknown parameter 'what'\n");
		assert.equal(await log(fd), "e tmpfs: Bad value for 'mode'\n");
		assert.equal(await log(fd), -Errno.ENODATA);
		assert.equal(await syscall(proc, 'fsconfig', fd, 99, undefined, undefined, 0), -Errno.ENOTSUP);
	});

	test('can insist on a new one', async () => {
		const fd = await syscall(proc, 'fsopen', 'proc', 0);
		assert.equal(await run(fd, ConfigCommand.CreateExclusive), -Errno.EBUSY);
		assert.equal(await run(fd, ConfigCommand.Create), -Errno.EBUSY);
	});

	test('that is mounted already', async () => {
		const pick = (path: string): Promise<number> => syscall(proc, 'fspick', AT_FDCWD, path, PickFlag.CloseOnExec);
		assert.equal(await pick(directory + '/a'), -Errno.EINVAL);
		const fd = await pick(directory);
		const written = await open_at(AT_FDCWD, directory + '/file', O_WRONLY);
		await set(fd, 'ro');
		assert.equal(await run(fd, ConfigCommand.Reconfigure), -Errno.EBUSY);
		assert.equal(await set(fd, 'ro'), -Errno.EBUSY);
		await syscall(proc, 'close', written);

		const again = await pick(directory);
		await set(again, 'ro');
		assert.equal(await run(again, ConfigCommand.Reconfigure), 0);
		assert.equal(await syscall(proc, 'mkdir', directory + '/x', 0o755), -Errno.EROFS);
	});
});

suite('Detached mounts', () => {
	test('can be used before they are anywhere', async () => {
		const mount = await detached('one');
		assert.deepEqual(await names(mount), ['one']);
		assert.equal(await open_at(mount, '../file'), -Errno.ENOENT);

		const reopened = await syscall(proc, 'open', `/proc/self/fd/${mount}`, O_RDONLY | O_DIRECTORY, 0);
		assert.deepEqual(await names(reopened), ['one']);
		assert.equal(await syscall(proc, 'fchdir', mount), -Errno.ENOTSUP);
		assert.equal(await syscall(proc, 'umount', `/proc/self/fd/${mount}`, UnmountFlag.Detach), -Errno.EINVAL);
	});

	test('keep what is open when they are put somewhere', async () => {
		const mount = await detached('one');
		const file = await open_at(mount, 'one', O_RDWR);
		assert.equal(await move(mount, '/file'), -Errno.EINVAL);
		assert.equal(await move(mount, '/a'), 0);
		assert.equal(fs.readlinkSync(`/proc/${proc.pid}/fd/${file}`), directory + '/a/one');
		await syscall(proc, 'write', file, new Uint8Array(3), -1);
		assert.equal(fs.statSync(directory + '/a/one').size, 3);

		await syscall(proc, 'close', mount);
		assert.equal(mounts().length, 1);
	});

	test('are gone with their last descriptor', async () => {
		const mount = await detached('one');
		const copy = await syscall(proc, 'dup', mount);
		await syscall(proc, 'close', mount);
		assert.deepEqual(await names(copy), ['one']);
		await syscall(proc, 'close', copy);
		assert.equal(await open_at(copy, 'one'), -Errno.EBADF);
	});

	test('can be put on each other', async () => {
		const [outer, inner] = [await detached('outer'), await detached('inner')];
		await syscall(proc, 'close', await open_at(outer, 'target', O_CREAT | O_WRONLY));
		assert.equal(await syscall(proc, 'move_mount', inner, '', outer, 'target', FromEmptyPath), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'move_mount', inner, '', outer, '', FromEmptyPath | ToEmptyPath), 0);
		assert.equal(await move(inner, '/a'), -Errno.EINVAL);
		assert.equal(await move(outer, '/a'), 0);
		assert.deepEqual(fs.readdirSync(directory + '/a'), ['inner']);
		await syscall(proc, 'umount', directory + '/a', UnmountFlag.Detach);
		assert.deepEqual(fs.readdirSync(directory + '/a').sort(), ['outer', 'target']);
	});

	test('only belong to the namespace they were made in', async () => {
		const mount = await detached('one');
		assert.equal(await syscall(proc, 'unshare', CloneFlag.NewMounts), 0);
		assert.deepEqual(await names(mount), ['one']);
		assert.equal(await syscall(proc, 'open_tree', mount, '', AtFlag.EmptyPath | OpenTreeFlag.Clone), -Errno.EINVAL);
	});
});

suite('Copying mounts', () => {
	beforeEach(async () => {
		await move(await detached('outer'), '/a');
		fs.mkdirSync(directory + '/a/dir');
		await move(await detached('inner'), '/a/dir');
	});

	test('with or without the ones inside', async () => {
		assert.equal(await syscall(proc, 'open_tree', AT_FDCWD, directory + '/a', AtFlag.Recursive), -Errno.EINVAL);
		assert.deepEqual(await names(await open_at(await clone('/a'), 'dir')), []);

		const all = await clone('/a', AtFlag.Recursive | O_CLOEXEC);
		assert.deepEqual(await names(await open_at(all, 'dir')), ['inner']);
		assert.equal(await move(all, '/b'), 0);
		assert.deepEqual(mounts(), ['outer /a tmpfs rw 0 0', 'inner /a/dir tmpfs rw 0 0', 'outer /b tmpfs rw 0 0', 'inner /b/dir tmpfs rw 0 0']);
	});

	test('changing a copy leaves the original alone', async () => {
		const all = await clone('/a', AtFlag.Recursive);
		assert.equal(await change(all, { set: Attribute.ReadOnly }, AtFlag.Recursive), 0);
		assert.equal(await open_at(all, 'dir/new', O_CREAT | O_WRONLY), -Errno.EROFS);
		await syscall(proc, 'close', await open_at(AT_FDCWD, directory + '/a/dir/new', O_CREAT | O_WRONLY));
		assert.deepEqual(await names(await open_at(all, 'dir')), ['inner', 'new']);
	});

	test('one file', async () => {
		fs.writeFileSync(directory + '/a/outer', 'text');
		const file = await clone('/a/outer');
		assert.equal(await move(file, '/b'), -Errno.EINVAL);
		assert.equal(await move(file, '/file'), 0);
		assert.equal(fs.readFileSync(directory + '/file', 'utf8'), 'text');
	});

	test('opening one without a copy', async () => {
		const mount = await syscall(proc, 'open_tree', AT_FDCWD, directory + '/a', 0);
		assert.equal(await move(mount, '/b'), 0);
		await syscall(proc, 'close', mount);
		assert.deepEqual(fs.readdirSync(directory + '/b').sort(), ['dir', 'outer']);
	});

	test('with other attributes', async () => {
		const flags = AtFlag.Recursive | OpenTreeFlag.Clone;
		const attributes = { set: Attribute.NoExec, clear: 0, propagation: 0, user_namespace: 0 };
		await move(await syscall(proc, 'open_tree_attr', AT_FDCWD, directory + '/a', flags, attributes), '/b');
		assert.deepEqual(mounts().slice(2), ['outer /b tmpfs rw,noexec 0 0', 'inner /b/dir tmpfs rw,noexec 0 0']);
	});
});

suite('Moving mounts', () => {
	test('beneath others', async () => {
		const [top, low] = [await detached('top'), await detached('low')];
		assert.equal(await move(low, '/a', Beneath), -Errno.EINVAL);
		await move(top, '/a');
		assert.equal(await move(low, '/a', Beneath), 0);
		assert.deepEqual(fs.readdirSync(directory + '/a'), ['top']);
		await syscall(proc, 'umount', directory + '/a', UnmountFlag.Detach);
		assert.deepEqual(fs.readdirSync(directory + '/a'), ['low']);
	});

	test('reaches peers, also beneath others', async () => {
		await syscall(proc, 'mount', '', directory, '', Flag.Shared, '');
		const peer = directory + 'peer';
		fs.mkdirSync(peer);
		await syscall(proc, 'mount', directory, peer, '', Flag.Bind, '');
		await move(await detached('top'), '/a');
		assert.equal(await move(await detached('low'), '/a', Beneath), 0);
		assert.deepEqual(fs.readdirSync(peer + '/a'), ['top']);
		await syscall(proc, 'umount', directory + '/a', UnmountFlag.Detach);
		assert.deepEqual([fs.readdirSync(directory + '/a'), fs.readdirSync(peer + '/a')], [['low'], ['low']]);

		const unbindable = await detached('unbindable');
		assert.equal(await change(unbindable, { propagation: Flag.Unbindable }), 0);
		assert.equal(await move(unbindable, '/b'), -Errno.EINVAL);
		await syscall(proc, 'umount', peer, UnmountFlag.Detach);
	});

	test('can join a peer group', async () => {
		await move(await detached('one'), '/a');
		await syscall(proc, 'mount', directory + '/a', directory + '/b', '', Flag.Bind, '');
		const join = (): Promise<number> => syscall(proc, 'move_mount', AT_FDCWD, directory + '/a', AT_FDCWD, directory + '/b', SetGroup);
		assert.equal(await join(), -Errno.EINVAL);
		await syscall(proc, 'mount', '', directory + '/a', '', Flag.Shared, '');
		assert.equal(await join(), 0);
		await syscall(proc, 'mkdir', directory + '/a/dir', 0o755);
		await syscall(proc, 'mount', 'x', directory + '/a/dir', 'tmpfs', 0, '');
		assert.equal(mounts().filter(line => line.startsWith('x ')).length, 2);
	});
});

suite('Attributes', () => {
	test('are set and cleared', async () => {
		const mount = await detached('one');
		await move(mount, '/a');
		assert.equal(await change(mount, { set: Attribute.ReadOnly | Attribute.NoDevices }), 0);
		assert.equal(await change(mount, { set: Attribute.NoAccessTime, clear: Attribute.ReadOnly | Attribute.AccessTime }), 0);
		assert.deepEqual(mounts(), ['one /a tmpfs rw,nodev,noatime 0 0']);
	});

	test('mistakes', async () => {
		const mount = await detached('one');
		assert.equal(await change(mount, { set: Attribute.NoAccessTime }), -Errno.EINVAL);
		assert.equal(await change(mount, { set: Attribute.NoAccessTime, clear: Attribute.NoAccessTime }), -Errno.EINVAL);
		assert.equal(await change(mount, { set: 0x400 }), -Errno.EINVAL);
		assert.equal(await change(mount, { propagation: Flag.Shared | Flag.Slave }), -Errno.EINVAL);
		assert.equal(await change(mount, { set: Attribute.MapOwners }), -Errno.EINVAL);

		const file = await open_at(mount, 'one', O_WRONLY);
		assert.equal(await change(mount, { set: Attribute.ReadOnly }), -Errno.EBUSY);
		await syscall(proc, 'close', file);
		assert.equal(await change(mount, { set: Attribute.ReadOnly }), 0);
	});

	test('programs without the capability can not', async () => {
		const mount = await detached('one');
		proc.caps.effective = 0n;
		assert.equal(await change(mount, { set: Attribute.ReadOnly }), -Errno.EPERM);
		assert.equal(await syscall(proc, 'fsopen', 'tmpfs', 0), -Errno.EPERM);
		assert.equal(await clone('/a'), -Errno.EPERM);
		assert.equal(await move(mount, '/a'), -Errno.EPERM);
	});
});
