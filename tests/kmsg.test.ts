// SPDX-License-Identifier: LGPL-3.0-or-later
import { O_NONBLOCK, O_RDWR } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import { info, warn } from 'kerium/log';
import { Errno } from 'kerium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { before, suite, test } from 'node:test';
import { boot, make_process, region_of, syscall } from './common.ts';

before(boot);

const open = (proc: Process, flags: number = O_RDWR) => syscall(proc, 'open', '/dev/kmsg', flags, 0);

async function read(proc: Process, fd: number): Promise<string> {
	const size = await syscall(proc, 'read', fd, 8192, -1);
	assert.ok(size > 0, `read gave ${size}`);
	return decodeUTF8(region_of(proc));
}

async function read_until(proc: Process, fd: number, text: string): Promise<string> {
	for (;;) {
		const record = await read(proc, fd);
		if (record.includes(text)) return record;
	}
}

suite('/dev/kmsg', () => {
	test('has what the kernel logged, one message at a time', async () => {
		const proc = make_process();
		info('first message');
		warn('second \\ message');
		const fd = await open(proc);
		const [, first] = /^6,(\d+),\d+,-;first message\n$/.exec(await read_until(proc, fd, 'first')) ?? [];
		const [, second] = /^4,(\d+),\d+,-;second \\x5c message\n$/.exec(await read(proc, fd)) ?? [];
		assert.equal(Number(second), Number(first) + 1);
	});

	test('can be written, with a priority', async () => {
		const proc = make_process();
		const fd = await open(proc);
		assert.equal(await syscall(proc, 'write', fd, encodeUTF8('<30>from a daemon\n'), -1), 18);
		assert.match(await read_until(proc, fd, 'daemon'), /^30,\d+,\d+,-;from a daemon\n$/);
		await syscall(proc, 'write', fd, encodeUTF8('<6>from a user'), -1);
		assert.match(await read(proc, fd), /^14,/);
		assert.equal(await syscall(proc, 'write', fd, new Uint8Array(1025), -1), -Errno.EINVAL);
	});

	test('waits for messages', async () => {
		const proc = make_process();
		const fd = await open(proc, O_RDWR | O_NONBLOCK);
		while ((await syscall(proc, 'read', fd, 8192, -1)) > 0);
		assert.equal(await syscall(proc, 'read', fd, 8192, -1), -Errno.EAGAIN);

		const reader = make_process();
		const blocking = await open(reader);
		for (let left = true; left;) left = !(await read(reader, blocking)).includes('from a user');
		const reading = read(reader, blocking);
		info('worth the wait');
		assert.match(await reading, /worth the wait/);
	});
});
