// SPDX-License-Identifier: LGPL-3.0-or-later
import { O_RDWR } from '@zenfs/core/constants';
import { block_dev, GenDisk } from '@zenfs/linux';
import { BlkIoctl } from '@zenfs/linux/uapi/block';
import { _IOC_ANY_SIZE, _IOR } from '@zenfs/linux/uapi/ioctl';
import { Errno } from 'kerium';
import assert from 'node:assert/strict';
import { after, before, suite, test } from 'node:test';
import { boot, make_process, region_of, syscall } from './common.ts';

let disk: GenDisk;

before(async () => {
	await boot();
	disk = new GenDisk({ major: block_dev.register(0, 'test'), name: 'test0', capacity: 2048, ops: { write() {} } });
	disk.add();
});
after(() => disk.del());

suite('Block devices', () => {
	test('answer programs where their pointer says', async () => {
		const proc = make_process();
		const fd = await syscall(proc, 'open', '/dev/test0', O_RDWR, 0);
		const get = async (command: number): Promise<number[]> => {
			assert.equal(await syscall(proc, 'ioctl', fd, command, undefined), 0);
			return [...region_of(proc)];
		};

		assert.deepEqual(await get(BlkIoctl.SSzGet), [0, 2, 0, 0]);
		assert.deepEqual(await get(BlkIoctl.PbSzGet), [0, 2, 0, 0]);
		assert.deepEqual(await get(BlkIoctl.GetSize), [0, 8, 0, 0, 0, 0, 0, 0]);
		assert.deepEqual(await get(BlkIoctl.GetSize64), [0, 0, 16, 0, 0, 0, 0, 0]);
		assert.deepEqual(await get(BlkIoctl.BSzGet), [0, 2, 0, 0]);

		// The number that programs with 32-bit pointers use
		assert.equal(_IOC_ANY_SIZE(BlkIoctl.GetSize64), _IOC_ANY_SIZE(_IOR(0x12, 114, 4)));
		assert.deepEqual(await get(_IOR(0x12, 114, 4)), [0, 0, 16, 0, 0, 0, 0, 0]);
	});

	test('can be made read only', async () => {
		const proc = make_process();
		const fd = await syscall(proc, 'open', '/dev/test0', O_RDWR, 0);
		assert.equal(await syscall(proc, 'ioctl', fd, BlkIoctl.RoSet, new Uint8Array([1, 0, 0, 0])), 0);
		assert.equal(await syscall(proc, 'ioctl', fd, BlkIoctl.RoGet, undefined), 0);
		assert.deepEqual([...region_of(proc)], [1, 0, 0, 0]);
		assert.equal(await syscall(proc, 'write', fd, new Uint8Array(512), 0), -Errno.EROFS);
	});
});
