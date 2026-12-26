// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_RDWR } from '@zenfs/core/constants';
import type { TTYOperations } from '@zenfs/linux';
import { char_dev, node_driver, probe_stdio, TTYDriver, tty, TtyIoctl, xterm_driver } from '@zenfs/linux';

import { cflags } from '@zenfs/linux/uapi/abi';
import { Errno, withErrno } from 'kerium';
import assert from 'node:assert/strict';
import { before, suite, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { boot, make_process, region_of, syscall } from './common.ts';

before(async () => {
	await boot();
	await tty.init();
});

function register_tty(name: string, ops: TTYOperations): TTYDriver {
	const driver = new TTYDriver({ name, major: 0, ops });
	driver.register();
	driver.line().register();
	return driver;
}

suite('Terminals', () => {
	test('a major of 0 is allocated', () => {
		const driver = register_tty('dynamic', { write() {} });
		const { major } = driver;
		assert.ok(major);
		assert.equal(fs.readFileSync('/sys/class/tty/dynamic0/dev', 'utf8'), major + ':0\n');
		driver.unregister();
		assert.equal(driver.major, 0);
		assert.equal(char_dev.name({ major, minor: 0 }), undefined);
		driver.register();
		assert.ok(driver.major);
	});

	test('4:64 is free', () => {
		assert.equal(xterm_driver.major, 4);
		for (let minor = 64; minor < 192; minor++) assert.equal(char_dev.name({ major: 4, minor }), undefined);
	});

	test('the terminal Node has is the console', { skip: !probe_stdio() }, () => {
		assert.ok(node_driver.major);
		assert.ok(fs.existsSync('/dev/console0'));
	});

	test('opens are counted', async () => {
		const counts: string[] = [];
		const driver = register_tty('counted', {
			write() {},
			open: async tty => void counts.push('open ' + tty.count),
			close: async tty => {
				await setImmediate();
				counts.push('close ' + tty.count);
			},
		});
		const proc = make_process();
		const first = await syscall(proc, 'open', '/dev/counted0', O_RDWR, 0);
		const second = await syscall(proc, 'open', '/dev/counted0', O_RDWR, 0);
		await syscall(proc, 'close', first);

		const closing = syscall(proc, 'close', second);
		await syscall(proc, 'open', '/dev/counted0', O_RDWR, 0);
		await closing;
		assert.deepEqual(counts, ['open 1', 'open 2', 'close 1', 'close 0', 'open 1']);
		assert.equal(driver.line().count, 1);
	});

	test('terminals without a line', async () => {
		const driver = register_tty('plain', { write() {} });
		const proc = make_process();
		const fd = await syscall(proc, 'open', '/dev/plain0', O_RDWR, 0);
		const { cflag } = driver.line().termios;

		assert.equal(await syscall(proc, 'ioctl', fd, TtyIoctl.SetTermios, { cflag: 0, lflag: 0 }), 0);
		assert.equal(driver.line().termios.cflag, cflag & ~(cflags.CREAD | cflags.HUPCL));
		assert.equal(driver.line().termios.ospeed, 38400);

		assert.equal(await syscall(proc, 'ioctl', fd, TtyIoctl.SendBreak, 0), 0);
		assert.equal(await syscall(proc, 'ioctl', fd, TtyIoctl.OutputQueue, undefined), 0);
		assert.equal(await syscall(proc, 'ioctl', fd, TtyIoctl.GetModemLines, undefined), -Errno.ENOTTY);

		driver.line().receive(new Uint8Array([0]));
		assert.equal(await syscall(proc, 'read', fd, 10, -1), 1);
	});

	test('settings that fail are changed back', async () => {
		const driver = register_tty('settings', {
			write() {},
			set_termios(tty, old, nowait) {
				if (nowait) throw withErrno('ENOTSUP');
				return Promise.reject(withErrno('EIO'));
			},
		});
		const terminal = driver.line();
		const { lflag } = terminal.termios;
		const proc = make_process();
		const fd = await syscall(proc, 'open', '/dev/settings0', O_RDWR, 0);
		assert.equal(await syscall(proc, 'ioctl', fd, TtyIoctl.SetTermios, { lflag: 0 }), -Errno.EIO);
		assert.equal(terminal.termios.lflag, lflag);
	});

	test('asynchronous writes', async () => {
		const written: number[] = [];
		const driver = register_tty('written', {
			async write(tty, data) {
				await setImmediate();
				written.push(...data);
			},
		});
		const proc = make_process();
		const fd = await syscall(proc, 'open', '/dev/written0', O_RDWR, 0);
		assert.equal(await syscall(proc, 'write', fd, new Uint8Array([0x61, 0x0a]), -1), 2);
		assert.deepEqual(written, [0x61, 0x0d, 0x0a]);

		driver.line().receive('hi\n');
		assert.equal(await syscall(proc, 'read', fd, 10, -1), 3);
		assert.deepEqual(region_of(proc), new Uint8Array([0x68, 0x69, 0x0a]));
	});
});
