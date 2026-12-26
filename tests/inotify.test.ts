// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_CREAT, O_RDONLY, O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import { EPOLLIN } from '@zenfs/linux';
import { all_events, EventHeader, InitFlag, Mask, read_events, WatchFlag } from '@zenfs/linux/uapi/inotify';
import { Errno } from 'kerium';
import assert from 'node:assert/strict';
import { before, beforeEach, suite, test } from 'node:test';
import { boot, make_process, region_of, register_device, syscall } from './common.ts';

let proc: Process, fd: number, directory: string;
let count = 0;

before(boot);
beforeEach(async () => {
	proc = make_process();
	fd = await syscall(proc, 'inotify_init', InitFlag.NonBlocking);
	directory = `/watched${count++}`;
	fs.mkdirSync(directory);
});

const watch = (path: string, mask: number = all_events): Promise<number> => syscall(proc, 'inotify_add_watch', fd, path, mask);

/** What happened, as the watch, the events and the name */
async function events(): Promise<[wd: number, mask: number, name: string][]> {
	const length = await syscall(proc, 'read', fd, 4096, -1);
	if (length == -Errno.EAGAIN) return [];
	assert.ok(length > 0, `read failed with ${length}`);
	return read_events(region_of(proc)).map(({ wd, mask, name }) => [wd, mask, name]);
}

suite('Events', () => {
	test('of files in a directory and of a file itself', async () => {
		assert.equal(await watch(directory), 1);
		const file = await syscall(proc, 'open', directory + '/file', O_CREAT | O_RDWR, 0o644);
		assert.deepEqual(await events(), [
			[1, Mask.Create, 'file'],
			[1, Mask.Open, 'file'],
		]);

		assert.equal(await watch(directory + '/file'), 2);
		await syscall(proc, 'write', file, Uint8Array.of(1), -1);
		await syscall(proc, 'read', file, 1, 0);
		await syscall(proc, 'close', file);
		assert.deepEqual(await events(), [
			[1, Mask.Modify, 'file'],
			[2, Mask.Modify, ''],
			[1, Mask.Access, 'file'],
			[2, Mask.Access, ''],
			[1, Mask.CloseWrite, 'file'],
			[2, Mask.CloseWrite, ''],
		]);

		await syscall(proc, 'unlink', directory + '/file');
		assert.deepEqual(await events(), [
			[2, Mask.Attributes, ''],
			[2, Mask.DeleteSelf, ''],
			[2, Mask.Ignored, ''],
			[1, Mask.Delete, 'file'],
		]);
		assert.equal(await syscall(proc, 'inotify_rm_watch', fd, 2), -Errno.EINVAL);
	});

	test('of moving', async () => {
		fs.mkdirSync(directory + '/inner');
		await watch(directory);
		await watch(directory + '/inner');
		await syscall(proc, 'rename', directory + '/inner', directory + '/moved');
		await syscall(proc, 'read', fd, 4096, -1);
		const [from, to, self] = read_events(region_of(proc));
		assert.deepEqual([from.name, to.name, self.wd, self.mask], ['inner', 'moved', 2, Mask.MoveSelf]);
		assert.equal(from.mask, (Mask.MovedFrom | Mask.Directory) >>> 0);
		assert.ok(from.cookie && from.cookie == to.cookie);

		await syscall(proc, 'mkdir', directory + '/moved/new', 0o755);
		assert.deepEqual(await events(), [[2, (Mask.Create | Mask.Directory) >>> 0, 'new']]);
	});

	test('of a deleted file wait until it is closed', async () => {
		fs.writeFileSync(directory + '/file', '');
		await watch(directory + '/file', Mask.DeleteSelf);
		const file = await syscall(proc, 'open', directory + '/file', O_RDONLY, 0);
		await syscall(proc, 'unlink', directory + '/file');
		assert.deepEqual(await events(), []);
		await syscall(proc, 'close', file);
		assert.deepEqual(await events(), [
			[1, Mask.DeleteSelf, ''],
			[1, Mask.Ignored, ''],
		]);
	});

	test('of devices', async () => {
		await watch('/dev', Mask.Create | Mask.Delete | Mask.CloseWrite);
		const { path, unregister } = register_device('watched', { write: () => {} });
		await syscall(proc, 'close', await syscall(proc, 'open', path, O_WRONLY, 0));
		unregister();
		assert.deepEqual(await events(), [
			[1, Mask.Create, 'watched'],
			[1, Mask.CloseWrite, 'watched'],
			[1, Mask.Delete, 'watched'],
		]);
	});
});

suite('Reading', () => {
	test('waits for something to happen', async () => {
		const blocking = await syscall(proc, 'inotify_init', 0);
		await syscall(proc, 'inotify_add_watch', blocking, directory, Mask.Create);
		const ready = syscall(proc, 'poll', [{ fd: blocking, events: EPOLLIN }], -1);
		const other = make_process();
		await syscall(other, 'mkdir', directory + '/new', 0o755);
		assert.equal(await ready, 1);
		assert.equal(await syscall(proc, 'read', blocking, 4096, -1), EventHeader.size * 2);
	});

	test('fails when there is no room for the first event', async () => {
		await watch(directory);
		await syscall(proc, 'mkdir', directory + '/new', 0o755);
		assert.equal(await syscall(proc, 'read', fd, EventHeader.size, -1), -Errno.EINVAL);
		assert.equal((await events()).length, 1);
	});

	test('the same event twice in a row is one', async () => {
		fs.writeFileSync(directory + '/file', '');
		await watch(directory + '/file', Mask.Modify);
		for (let i = 0; i < 3; i++) await syscall(proc, 'truncate', directory + '/file', i);
		assert.deepEqual(await events(), [[1, Mask.Modify, '']]);
	});
});

suite('Watches', () => {
	const touch = async (name: string): Promise<void> => {
		await syscall(proc, 'close', await syscall(proc, 'open', `${directory}/${name}`, O_CREAT | O_WRONLY, 0o644));
	};

	test('can be changed', async () => {
		await watch(directory, Mask.Open);
		assert.equal(await watch(directory, Mask.Create), 1);
		assert.equal(await watch(directory, Mask.CloseWrite | WatchFlag.Add), 1);
		assert.equal(await watch(directory, Mask.Open | WatchFlag.OnlyCreate), -Errno.EEXIST);
		await touch('file');
		assert.deepEqual(await events(), [
			[1, Mask.Create, 'file'],
			[1, Mask.CloseWrite, 'file'],
		]);
	});

	test('can be for one event', async () => {
		await watch(directory, all_events | WatchFlag.OneShot);
		await touch('file');
		assert.deepEqual(await events(), [
			[1, Mask.Create, 'file'],
			[1, Mask.Ignored, ''],
		]);
	});

	test('are gone after being removed or closed', async () => {
		await watch(directory);
		assert.equal(await syscall(proc, 'inotify_rm_watch', fd, 1), 0);
		assert.deepEqual(await events(), [[1, Mask.Ignored, '']]);
		await touch('file');
		assert.deepEqual(await events(), []);
		assert.equal(await watch(directory), 2);
		await syscall(proc, 'close', fd);
		await touch('file');
	});

	test('mistakes', async () => {
		fs.writeFileSync(directory + '/file', '');
		assert.equal(await watch(directory + '/file', Mask.Open | WatchFlag.OnlyDirectory), -Errno.ENOTDIR);
		assert.equal(await watch(directory + '/nothing'), -Errno.ENOENT);
		assert.equal(await watch(directory, 0), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'inotify_init', 1), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'inotify_add_watch', 0, directory, Mask.Open), -Errno.EINVAL);
	});
});
