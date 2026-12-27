// SPDX-License-Identifier: LGPL-3.0-or-later
import { bindContext, fs } from '@zenfs/core';
import { O_CREAT, O_RDONLY, O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import { EPOLLERR, EPOLLIN, EPOLLPRI, mount_namespace_of } from '@zenfs/linux';
import { all_events, InitFlag, Mask, read_events } from '@zenfs/linux/uapi/inotify';
import { Flag, UnmountFlag } from '@zenfs/linux/uapi/mount';
import { CloneFlag } from '@zenfs/linux/uapi/sched';
import { decodeUTF8 } from 'utilium';
import { Errno } from 'kerium';
import assert from 'node:assert/strict';
import { before, beforeEach, suite, test } from 'node:test';
import { boot, make_process, region_of, syscall } from './common.ts';

let proc: Process, directory: string;
let count = 0;

before(boot);
beforeEach(() => {
	proc = make_process();
	directory = `/mounts${count++}`;
	for (const name of ['', '/a', '/b']) fs.mkdirSync(directory + name);
	fs.writeFileSync(directory + '/file', '');
});

const mount = (
	path: string,
	flags: number = 0,
	data: string = '',
	source: string = 'none',
	type: string = 'tmpfs',
	by: Process = proc
): Promise<number> => syscall(by, 'mount', source, directory + path, type, flags, data);

const umount = (path: string, flags: number = 0, by: Process = proc): Promise<number> => syscall(by, 'umount', directory + path, flags);

async function create(path: string, by: Process = proc): Promise<number> {
	return await syscall(by, 'open', directory + path, O_CREAT | O_RDWR, 0o755);
}

/** The lines of `/proc/<pid>/mounts` about this test's directory */
async function mounts(by: Process = proc): Promise<string[]> {
	const fd = await syscall(by, 'open', '/proc/self/mounts', O_RDONLY, 0);
	await syscall(by, 'read', fd, 0x4000, -1);
	const text = decodeUTF8(region_of(by));
	await syscall(by, 'close', fd);
	return text
		.split('\n')
		.filter(line => line.includes(directory + '/'))
		.map(line => line.replaceAll(directory, ''));
}

suite('Mounting', () => {
	test('a tmpfs hides what is there until it is unmounted', async () => {
		fs.writeFileSync(directory + '/a/below', '');
		assert.equal(await mount('/a', Flag.NoSetuid | Flag.NoDevices, 'mode=0750,size=1M', 'source'), 0);
		assert.deepEqual(await mounts(), ['source /a tmpfs rw,nosuid,nodev,relatime,size=1024k,mode=750 0 0']);
		assert.deepEqual(fs.readdirSync(directory + '/a'), []);
		assert.equal(fs.statSync(directory + '/a').mode & 0o7777, 0o750);

		assert.equal(await umount('/a'), 0);
		assert.deepEqual(await mounts(), []);
		assert.deepEqual(fs.readdirSync(directory + '/a'), ['below']);
		assert.equal(await umount('/a'), -Errno.EINVAL);
	});

	test('what is wrong is said', async () => {
		assert.equal(await mount('/file'), -Errno.ENOTDIR);
		assert.equal(await mount('/missing'), -Errno.ENOENT);
		assert.equal(await mount('/a', 0, '', 'none', 'nothing'), -Errno.ENODEV);
		assert.equal(await mount('/a', 0, 'what=1'), -Errno.EINVAL);
		assert.equal(await mount('/a', 0, 'mode=9'), -Errno.EINVAL);
		assert.equal(await umount('/a', 16), -Errno.EINVAL);
		assert.deepEqual(await mounts(), []);
	});

	test('mounts stack', async () => {
		await mount('/a', 0, '', 'first');
		await syscall(proc, 'close', await create('/a/file'));
		await mount('/a', 0, '', 'second');
		assert.deepEqual(await mounts(), ['first /a tmpfs rw,relatime 0 0', 'second /a tmpfs rw,relatime 0 0']);
		assert.deepEqual(fs.readdirSync(directory + '/a'), []);
		await umount('/a');
		assert.deepEqual(fs.readdirSync(directory + '/a'), ['file']);
		await umount('/a');
	});

	test('a bind mount has the same files and outlives the original', async () => {
		await mount('/a');
		assert.equal(await mount('/b', Flag.Bind, '', directory + '/a'), 0);
		const fd = await create('/a/file');
		await syscall(proc, 'close', fd);
		assert.equal(await umount('/a'), 0);
		assert.deepEqual(fs.readdirSync(directory + '/b'), ['file']);
		assert.equal((await mounts()).length, 1);
		await umount('/b');
	});

	test('a mount moves along with what is mounted in it', async () => {
		await mount('/a');
		await syscall(proc, 'mkdir', directory + '/a/inner', 0o755);
		await mount('/a/inner', Flag.NoExec, '', 'inner');
		assert.equal(await umount('/a'), -Errno.EBUSY);
		assert.equal(await mount('/a/inner', Flag.Move, '', directory + '/a'), -Errno.ELOOP);
		assert.equal(await mount('/b', Flag.Move, '', directory + '/a'), 0);
		assert.deepEqual(await mounts(), ['none /b tmpfs rw,relatime 0 0', 'inner /b/inner tmpfs rw,noexec,relatime 0 0']);
		assert.equal(await umount('/b', UnmountFlag.Detach), 0);
		assert.deepEqual(await mounts(), []);
	});

	test('a mount covers the ones inside of what it is on', async () => {
		fs.mkdirSync(directory + '/a/inner');
		await mount('/a/inner');
		await syscall(proc, 'close', await create('/a/inner/hidden'));
		await mount('/a');
		await syscall(proc, 'mkdir', directory + '/a/inner', 0o755);
		assert.deepEqual(fs.readdirSync(directory + '/a/inner'), []);
		assert.equal(await umount('/a/inner'), -Errno.EINVAL);
		await umount('/a');
		assert.deepEqual(fs.readdirSync(directory + '/a/inner'), ['hidden']);
		assert.equal(await umount('/a/inner'), 0);
	});

	test('part of a file system can be mounted, and only read there', async () => {
		await mount('/a');
		await syscall(proc, 'mkdir', directory + '/a/inner', 0o755);
		await syscall(proc, 'close', await create('/a/inner/file'));
		assert.equal(await mount('/b', Flag.Bind, '', directory + '/a/inner'), 0);
		assert.equal(await mount('/file', Flag.Bind, '', directory + '/a/inner/file'), 0);
		assert.deepEqual(fs.readdirSync(directory + '/b'), ['file']);
		const mountinfo = fs.readFileSync('/proc/self/mountinfo', 'utf8');
		assert.match(mountinfo, new RegExp(` /inner/file ${directory}/file rw`));

		const fd = await syscall(proc, 'open', directory + '/b/file', O_WRONLY, 0);
		const read_only = Flag.Remount | Flag.Bind | Flag.ReadOnly;
		assert.equal(await mount('/b', read_only), -Errno.EBUSY);
		await syscall(proc, 'close', fd);
		assert.equal(await mount('/b', read_only), 0);
		assert.equal(await create('/b/other'), -Errno.EROFS);
		await syscall(proc, 'close', await create('/a/inner/other'));
		assert.deepEqual(fs.readdirSync(directory + '/b'), ['file', 'other']);
		assert.match(fs.readFileSync('/proc/self/mountinfo', 'utf8'), new RegExp(` /inner ${directory}/b ro,relatime - tmpfs none rw`));

		assert.equal(await syscall(proc, 'rename', directory + '/a/inner/file', directory + '/b/moved'), -Errno.EXDEV);
		assert.equal(await syscall(proc, 'rmdir', directory + '/b'), -Errno.EBUSY);
		for (const path of ['/b', '/file', '/a']) assert.equal(await umount(path), 0);
	});

	test('a file system that is written to does not become read-only', async () => {
		await mount('/a');
		const fd = await create('/a/file');
		assert.equal(await mount('/a', Flag.Remount | Flag.ReadOnly), -Errno.EBUSY);
		assert.equal(await umount('/a'), -Errno.EBUSY);
		await syscall(proc, 'close', fd);
		assert.equal(await mount('/a', Flag.Remount | Flag.ReadOnly), 0);
		assert.equal(await create('/a/other'), -Errno.EROFS);
		assert.equal(await mount('/a', Flag.Remount), 0);
		await syscall(proc, 'close', await create('/a/other'));
		assert.equal(await umount('/a'), 0);
	});

	test('an unused mount expires the second time', async () => {
		await mount('/a');
		assert.equal(await umount('/a', UnmountFlag.Expire), -Errno.EAGAIN);
		assert.equal(await umount('/a', UnmountFlag.Expire), 0);
		assert.deepEqual(await mounts(), []);
	});

	test('programs without the capability can not', async () => {
		const user = make_process();
		user.caps.effective = 0n;
		assert.equal(await mount('/a', 0, '', 'none', 'tmpfs', user), -Errno.EPERM);
	});
});

suite('Noticing mounts', () => {
	test('by polling the mount table', async () => {
		const fd = await syscall(proc, 'open', '/proc/self/mountinfo', O_RDONLY, 0);
		const poll = async (timeout: number): Promise<number> => {
			await syscall(proc, 'poll', [{ fd, events: EPOLLPRI }], timeout);
			return new DataView(region_of(proc).buffer).getUint16(0, true);
		};
		assert.equal(await poll(0), 0);
		const polling = poll(5000);
		await mount('/a', 0, '', 'none', 'tmpfs', make_process());
		assert.equal(await polling, EPOLLERR | EPOLLPRI);
		assert.equal(await poll(0), 0);
		await umount('/a');
		assert.equal(await poll(0), EPOLLERR | EPOLLPRI);
	});

	test('by watching what is unmounted', async () => {
		await mount('/a');
		const fd = await syscall(proc, 'inotify_init', InitFlag.NonBlocking);
		await syscall(proc, 'inotify_add_watch', fd, directory + '/a', all_events);
		await umount('/a');
		await syscall(proc, 'read', fd, 4096, -1);
		assert.deepEqual(
			read_events(region_of(proc)).map(({ mask }) => mask),
			[(Mask.Unmount | Mask.Directory) >>> 0, Mask.Ignored]
		);
	});
});

suite('Propagation', () => {
	beforeEach(async () => {
		await mount('/a');
		await syscall(proc, 'mkdir', directory + '/a/inner', 0o755);
		await mount('/a', Flag.Shared);
		await mount('/b', Flag.Bind, '', directory + '/a');
	});

	test('peers have the same mounts', async () => {
		await mount('/a/inner', 0, '', 'inner');
		assert.deepEqual((await mounts()).slice(2), ['inner /a/inner tmpfs rw,relatime 0 0', 'inner /b/inner tmpfs rw,relatime 0 0']);
		assert.equal(await umount('/b/inner'), 0);
		assert.equal((await mounts()).length, 2);
	});

	test('a slave only hears from others', async () => {
		await mount('/b', Flag.Slave);
		await mount('/b/inner', 0, '', 'slave');
		assert.deepEqual((await mounts()).slice(2), ['slave /b/inner tmpfs rw,relatime 0 0']);
		await umount('/b/inner');
		await mount('/a/inner', 0, '', 'master');
		assert.deepEqual((await mounts()).slice(2), ['master /a/inner tmpfs rw,relatime 0 0', 'master /b/inner tmpfs rw,relatime 0 0']);
	});

	test('a private mount is left alone', async () => {
		await mount('/b', Flag.Private);
		await mount('/a/inner');
		assert.equal((await mounts()).length, 3);
	});

	test('mounts reach other namespaces', async () => {
		const inside = make_process({ parent: proc });
		assert.equal(await syscall(inside, 'unshare', CloneFlag.NewMounts), 0);
		await mount('/a/inner', 0, '', 'outside');
		assert.equal((await mounts(inside)).filter(line => line.startsWith('outside')).length, 2);
	});
});

suite('Contexts with a mount table of their own', () => {
	let inside: Process;

	beforeEach(() => {
		inside = make_process({ context: bindContext({ mounts: proc.context.mounts }) });
	});

	test('start with the same mounts, and change only theirs', async () => {
		assert.notEqual(mount_namespace_of(inside.context), mount_namespace_of(proc.context));
		await mount('/a', 0, '', 'outside');
		assert.deepEqual(await mounts(inside), []);

		await mount('/a', 0, '', 'inside', 'tmpfs', inside);
		await syscall(inside, 'close', await create('/a/file', inside));
		assert.deepEqual(await mounts(inside), ['inside /a tmpfs rw,relatime 0 0']);
		assert.deepEqual(await mounts(), ['outside /a tmpfs rw,relatime 0 0']);
		assert.deepEqual(fs.readdirSync(directory + '/a'), []);

		assert.equal(await umount('/a', 0, inside), 0);
		assert.deepEqual(await mounts(), ['outside /a tmpfs rw,relatime 0 0']);
		await umount('/a');
	});

	test('keep what is unmounted elsewhere', async () => {
		await mount('/a');
		const fd = await create('/a/file');
		await syscall(proc, 'write', fd, Uint8Array.of(1, 2, 3), -1);
		await syscall(proc, 'close', fd);
		const holder = make_process({ context: bindContext({ mounts: proc.context.mounts }) });
		const notifier = await syscall(holder, 'inotify_init', InitFlag.NonBlocking);
		await syscall(holder, 'inotify_add_watch', notifier, directory + '/a', all_events);
		const kept = await syscall(holder, 'open', directory + '/a/file', O_WRONLY, 0);

		assert.equal(await umount('/a'), 0);
		assert.equal(await syscall(holder, 'close', kept), 0);
		assert.equal((await syscall(holder, 'stat', directory + '/a/file')) > 0, true);
		await syscall(holder, 'read', notifier, 4096, -1);
		assert.ok(read_events(region_of(holder)).every(({ mask }) => !(mask & Mask.Unmount)));
		assert.equal(await umount('/a', UnmountFlag.Detach, holder), 0);
		await syscall(holder, 'read', notifier, 4096, -1);
		assert.ok(read_events(region_of(holder)).some(({ mask }) => mask & Mask.Unmount));
	});
});

suite('Changing the root', () => {
	let child: Process;

	const pivot = (new_root: string, put_old: string): Promise<number> => syscall(child, 'pivot_root', new_root, put_old);
	const names = (path: string): string[] => fs.readdirSync.call(child.context, path).sort() as string[];

	beforeEach(async () => {
		child = make_process({ parent: proc });
		await syscall(child, 'unshare', CloneFlag.NewMounts);
		await mount('/a', 0, '', 'none', 'tmpfs', child);
		for (const name of ['old', 'proc']) await syscall(child, 'mkdir', `${directory}/a/${name}`, 0o755);
		await syscall(child, 'mount', '/proc', directory + '/a/proc', '', Flag.Bind, '');
	});

	test('everything moves along', async () => {
		const [old_root, new_root] = await Promise.all(['/', directory + '/a'].map(path => syscall(child, 'open', path, O_RDONLY, 0)));
		await syscall(child, 'chdir', directory + '/a');
		assert.equal(await pivot('.', 'old'), 0);

		assert.deepEqual([child.context.root, child.context.pwd], ['/', '/']);
		assert.deepEqual(names('/'), ['old', 'proc']);
		assert.ok(names('/old' + directory).includes('file'));
		assert.ok(names('/proc').includes('self'));
		assert.ok(fs.existsSync(directory + '/file'));

		await syscall(child, 'fchdir', old_root);
		assert.equal(child.cwd, '/old');
		await syscall(child, 'fchdir', new_root);
		assert.equal(child.cwd, '/');

		await syscall(child, 'close', old_root);
		assert.equal(await syscall(child, 'umount', '/old', 0), -Errno.EBUSY);
		assert.equal(await syscall(child, 'umount', '/old', UnmountFlag.Detach), 0);
		assert.deepEqual(names('/old'), []);
		assert.deepEqual([...child.context.mounts.keys()].sort(), ['/', '/proc']);
	});

	test('the old root can be on top of the new one', async () => {
		await syscall(child, 'chdir', directory + '/a');
		assert.equal(await pivot('.', '.'), 0);
		assert.ok(fs.existsSync.call(child.context, directory + '/file'));
		assert.equal(await syscall(child, 'umount', '.', UnmountFlag.Detach), 0);
		assert.deepEqual(names('/'), ['old', 'proc']);
		assert.ok(names('/proc').includes('self'));
	});

	test('mistakes', async () => {
		const new_root = directory + '/a';
		assert.equal(await pivot(directory + '/missing', new_root), -Errno.ENOENT);
		assert.equal(await pivot(directory + '/file', new_root), -Errno.ENOTDIR);
		assert.equal(await pivot(directory + '/b', new_root), -Errno.EBUSY);
		assert.equal(await pivot(new_root, directory + '/b'), -Errno.EBUSY);
		assert.equal(await pivot(new_root + '/old', new_root), -Errno.EINVAL);
		await syscall(child, 'mount', '', new_root, '', Flag.Shared, '');
		assert.equal(await pivot(new_root, new_root + '/old'), -Errno.EINVAL);
		child.caps.effective = 0n;
		assert.equal(await pivot(new_root, new_root + '/old'), -Errno.EPERM);
	});
});
