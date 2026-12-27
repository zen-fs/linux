// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_CREAT, O_DIRECTORY, O_RDONLY, O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import type { MountRequest } from '@zenfs/linux/uapi/abi';
import { AT_FDCWD, AtFlag, O_CLOEXEC, O_PATH, read_dirents } from '@zenfs/linux/uapi/abi';
import {
	Attribute,
	ConfigCommand,
	Flag,
	list_root,
	ListFlag,
	MoveMountFlag,
	OpenTreeFlag,
	PickFlag,
	Status,
	StatusField,
	StatusFlag,
	unique_id_offset,
	UnmountFlag,
} from '@zenfs/linux/uapi/mount';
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
		assert.deepEqual(mounts(), [
			'outer /a tmpfs rw,relatime 0 0',
			'inner /a/dir tmpfs rw,relatime 0 0',
			'outer /b tmpfs rw,relatime 0 0',
			'inner /b/dir tmpfs rw,relatime 0 0',
		]);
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
		assert.deepEqual(mounts().slice(2), ['outer /b tmpfs rw,noexec,relatime 0 0', 'inner /b/dir tmpfs rw,noexec,relatime 0 0']);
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

suite('Asking about mounts', () => {
	const all_fields = 0x7fff;

	interface Answer {
		status: Status;
		text(name: 'fs_type' | 'mnt_root' | 'mnt_point' | 'mnt_opts' | 'sb_source'): string;
	}

	/** @returns 0 or what went wrong */
	async function ask(request: Partial<MountRequest>, size: number = 4096, flags: number = 0): Promise<number> {
		const given = await syscall(
			proc,
			'statmount',
			{ mount_id: 0n, parameter: BigInt(all_fields), namespace_id: 0n, fd: 0, ...request },
			size,
			flags
		);
		return Math.min(given, 0);
	}

	async function status_of(path: string): Promise<Answer> {
		const fd = await syscall(proc, 'open', path, O_PATH, 0);
		assert.equal(await ask({ fd }, 4096, StatusFlag.ByDescriptor), 0);
		await syscall(proc, 'close', fd);
		return answer();
	}

	function answer(): Answer {
		const region = region_of(proc);
		const status = new Status(region.buffer, region.byteOffset);
		assert.equal(status.size, region.byteLength);
		return { status, text: name => decodeUTF8(region.subarray(Status.size + status[name])).split('\0')[0] };
	}

	async function list(id: bigint, last: bigint = 0n, count: number = 100, flags: number = 0): Promise<bigint[]> {
		const given = await syscall(proc, 'listmount', { mount_id: id, parameter: last, namespace_id: 0n, fd: 0 }, count, flags);
		assert.ok(given >= 0, `listmount: ${given}`);
		return [...new BigUint64Array(region_of(proc).buffer)].slice(0, given);
	}

	test('what a mount is', async () => {
		await syscall(proc, 'mount', 'from', directory + '/a', 'tmpfs', Flag.NoExec | Flag.ReadOnly, 'size=64k');
		const parent = await status_of(directory);
		const { status, text } = await status_of(directory + '/a');
		assert.deepEqual([text('fs_type'), text('mnt_root'), text('mnt_point'), text('sb_source')], ['tmpfs', '/', directory + '/a', 'from']);
		assert.equal(text('mnt_opts'), 'size=64k');
		assert.equal(status.opt_num, 1);
		assert.equal(status.mnt_parent_id, parent.status.mnt_id);
		assert.equal(status.mnt_id, unique_id_offset + BigInt(status.mnt_id_old));
		assert.equal(status.mnt_attr, BigInt(Attribute.ReadOnly | Attribute.NoExec));
		assert.equal(status.mnt_propagation, BigInt(Flag.Private));
		assert.equal(status.sb_magic, 0x1021994n);
		assert.equal(status.supported_mask, BigInt(all_fields));
		assert.equal(status.mnt_ns_id, 8n);

		assert.equal(await ask({ mount_id: status.mnt_id }), 0);
		assert.equal(answer().status.mnt_id, status.mnt_id);
	});

	test('how much room there has to be', async () => {
		const { mnt_id: mount_id } = (await status_of(directory)).status;
		const parameter = BigInt(StatusField.Type);
		assert.equal(await ask({ mount_id, parameter }, Status.size + 6), -Errno.EOVERFLOW);
		assert.equal(await ask({ mount_id, parameter }, Status.size + 7), 0);
		assert.equal(await ask({ mount_id, parameter: BigInt(StatusField.Subtype) }, Status.size), -Errno.EOVERFLOW);
		assert.equal(await ask({ mount_id, parameter: BigInt(StatusField.Mount) }, 100), 0);
		assert.equal(region_of(proc).byteLength, 100);
	});

	test('which mounts there are', async () => {
		for (const path of ['/a', '/b']) await syscall(proc, 'mount', path, directory + path, 'tmpfs', 0, '');
		fs.mkdirSync(directory + '/a/inner');
		await syscall(proc, 'mount', 'inner', directory + '/a/inner', 'tmpfs', 0, '');
		const ids: bigint[] = [];
		for (const path of ['', '/a', '/b', '/a/inner']) ids.push((await status_of(directory + path)).status.mnt_id);
		const [base, first, second, inner] = ids;

		assert.deepEqual(await list(base), [first, second, inner]);
		assert.deepEqual(await list(base, 0n, 2, ListFlag.Reverse), [inner, second]);
		assert.deepEqual(await list(base, first), [second, inner]);
		assert.deepEqual(await list(base, second, 100, ListFlag.Reverse), [first]);
		assert.deepEqual(await list(first), [inner]);
		assert.deepEqual((await list(list_root)).slice(-4), [base, first, second, inner]);

		await syscall(proc, 'chroot', directory + '/a');
		assert.deepEqual(await list(list_root), [first, inner]);
		assert.equal((await status_of('/inner')).text('mnt_point'), '/inner');
		proc.caps.effective = 0n;
		assert.equal(await ask({ mount_id: base }), -Errno.EPERM);
	});

	test('mounts that are not anywhere', async () => {
		const loose = await detached('loose');
		assert.equal(await ask({ fd: loose }, 4096, StatusFlag.ByDescriptor), 0);
		const { status, text } = answer();
		assert.deepEqual([text('mnt_point'), text('sb_source'), status.mnt_ns_id], ['/', 'loose', 0n]);
		assert.equal(await ask({ mount_id: status.mnt_id }), -Errno.ENOENT);

		await syscall(proc, 'mount', 'gone', directory + '/a', 'tmpfs', 0, '');
		const fd = await syscall(proc, 'open', directory + '/a', O_PATH, 0);
		await syscall(proc, 'umount', directory + '/a', UnmountFlag.Detach);
		assert.equal(await ask({ fd }, 4096, StatusFlag.ByDescriptor), 0);
		const unmounted = answer();
		assert.equal(unmounted.text('sb_source'), 'gone');
		assert.equal(unmounted.status.mask & BigInt(StatusField.Path | StatusField.Namespace), 0n);
		assert.equal(unmounted.status.mnt_parent_id, unmounted.status.mnt_id);
	});

	test('what a slave hears from', async () => {
		for (const path of ['/c', '/a/x', '/b/x', '/c/x']) fs.mkdirSync(directory + path, { recursive: true });
		await syscall(proc, 'mount', 'top', directory + '/a', 'tmpfs', 0, '');
		await syscall(proc, 'mount', '', directory + '/a', '', Flag.Shared, '');
		await syscall(proc, 'mount', directory + '/a', directory + '/b', '', Flag.Bind, '');
		for (const type of [Flag.Slave, Flag.Shared]) await syscall(proc, 'mount', '', directory + '/b', '', type, '');
		await syscall(proc, 'mount', directory + '/b', directory + '/c', '', Flag.Bind, '');
		await syscall(proc, 'mount', '', directory + '/c', '', Flag.Slave, '');

		const top = (await status_of(directory + '/a')).status;
		const middle = (await status_of(directory + '/b')).status;
		const { status } = await status_of(directory + '/c');
		assert.equal(status.mnt_propagation, BigInt(Flag.Slave));
		assert.equal(middle.mnt_master, top.mnt_peer_group);
		assert.deepEqual([status.mnt_master, status.propagate_from], [middle.mnt_peer_group, middle.mnt_peer_group]);

		// Only the top one and the last one stay in the namespace of the process
		const other = make_process({ parent: proc });
		await syscall(other, 'unshare', CloneFlag.NewMounts);
		await syscall(proc, 'umount', directory + '/b', 0);
		const after = (await status_of(directory + '/c')).status;
		assert.deepEqual([after.mnt_master, after.propagate_from], [middle.mnt_peer_group, top.mnt_peer_group]);
		assert.match(fs.readFileSync(`/proc/${proc.pid}/mountinfo`, 'utf8'), / master:\d+ propagate_from:\d+ - tmpfs top/);
		other.exit();
	});

	test('mistakes', async () => {
		const { mnt_id: mount_id } = (await status_of(directory)).status;
		const request = { mount_id, parameter: 0n, namespace_id: 0n, fd: 0 };
		assert.equal(await ask(request, 4096, 2), -Errno.EINVAL);
		assert.equal(await ask({ mount_id: 5n }), -Errno.EINVAL);
		assert.equal(await ask({ mount_id: mount_id + 1000n }), -Errno.ENOENT);
		assert.equal(await ask({ mount_id, namespace_id: 8n, fd: 1 }), -Errno.EINVAL);
		assert.equal(await ask({ mount_id, namespace_id: 1000n }), -Errno.ENOENT);
		assert.equal(await ask({ mount_id, fd: 99 }), -Errno.EBADF);
		assert.equal(await syscall(proc, 'listmount', request, 1, 2), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'listmount', request, 1000001, 0), -Errno.EOVERFLOW);
		assert.equal(await syscall(proc, 'listmount', { ...request, parameter: 7n }, 1, 0), -Errno.EINVAL);
		await syscall(proc, 'pipe', 0);
		assert.equal(await ask({ fd: Math.max(...proc.context.descriptors.keys()) }, 4096, StatusFlag.ByDescriptor), -Errno.EINVAL);
	});
});
