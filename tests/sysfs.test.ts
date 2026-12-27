// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs, mount } from '@zenfs/core';
import { O_RDONLY, O_WRONLY } from '@zenfs/core/constants';
import { configfs_root, ConfigGroup, current, DebugFile, DebugFS, KObject, Signal } from '@zenfs/linux';
import { Errno, withErrno } from 'kerium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { before, suite, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { boot, make_process, region_of, syscall } from './common.ts';

before(boot);

suite('Attributes', () => {
	test('show', async () => {
		new KObject('shown').create_attribute('value', () => 'hello\n');
		assert.equal(fs.readFileSync('/sys/shown/value', 'utf8'), 'hello\n');
		assert.equal(await fs.promises.readFile('/sys/shown/value', 'utf8'), 'hello\n');
		assert.equal(fs.readFileSync('/sys/class/mem/null/dev', 'utf8'), '1:3\n');
	});

	test('can only be opened for what they do', async () => {
		const kobject = new KObject('one_way');
		kobject.create_attribute('read', () => '');
		kobject.create_attribute('write', undefined, () => {});
		const proc = make_process();
		assert.equal(await syscall(proc, 'open', '/sys/one_way/read', O_WRONLY, 0), -Errno.EACCES);
		assert.equal(await syscall(proc, 'open', '/sys/one_way/write', O_RDONLY, 0), -Errno.EACCES);
	});

	test('asynchronous show', async () => {
		let shown = 0;
		const kobject = new KObject('slow');
		kobject.create_attribute('value', async (_, nowait) => {
			if (nowait) throw withErrno('ENOTSUP');
			await setImmediate();
			return `${++shown}\n`;
		});
		kobject.create_attribute('polite', (_, nowait) => {
			if (nowait) throw withErrno('ENOTSUP');
			return setImmediate(encodeUTF8('bytes'));
		});
		assert.equal(fs.statSync('/sys/slow/value').size, 4096);
		assert.throws(() => fs.readFileSync('/sys/slow/value'), { code: 'ENOTSUP' });
		assert.throws(() => fs.readFileSync('/sys/slow/polite'), { code: 'ENOTSUP' });
		assert.equal(shown, 0);
		assert.equal(await fs.promises.readFile('/sys/slow/value', 'utf8'), '1\n');
		assert.equal(await fs.promises.readFile('/sys/slow/polite', 'utf8'), 'bytes');

		const proc = make_process();
		const fd = await syscall(proc, 'open', '/sys/slow/value', O_RDONLY, 0);
		assert.equal(await syscall(proc, 'read', fd, 64, -1), 2);
		assert.equal(decodeUTF8(region_of(proc)), '2\n');
		assert.equal(await syscall(proc, 'read', fd, 64, -1), 0);
		assert.equal(shown, 2);
		assert.equal(await syscall(proc, 'read', fd, 1, 0), 1);
		assert.equal(decodeUTF8(region_of(proc)), '3');
		await syscall(proc, 'close', fd);
	});

	test('a signal interrupts a show', async () => {
		const { promise, resolve } = Promise.withResolvers<string>();
		new KObject('stuck').create_attribute('value', () => promise);
		const proc = make_process();
		proc.catch_signal(Signal.USR1);
		const fd = await syscall(proc, 'open', '/sys/stuck/value', O_RDONLY, 0);
		const reading = syscall(proc, 'read', fd, 64, -1);
		await setImmediate();
		proc.kill(Signal.USR1);
		assert.equal(await reading, -Errno.EINTR);
		resolve('done\n');
		assert.equal(await syscall(proc, 'read', fd, 64, -1), 5);
	});

	test('debugfs and configfs files that wait', async () => {
		await fs.promises.mkdir('/debug');
		await mount('/debug', new DebugFS());
		let started = 0;
		const read = async (nowait: boolean): Promise<string> => {
			if (nowait) throw withErrno('ENOTSUP');
			started++;
			await setImmediate();
			return 'waited\n';
		};
		new DebugFile('slow', undefined, 0o444, { read });
		new DebugFile('unicode', undefined, 0o444, { read: () => 'µT\n' });
		configfs_root.create_attribute('slow', (_, nowait) => read(nowait));

		assert.equal(fs.statSync('/debug/slow').size, 4096);
		assert.equal(fs.statSync('/debug/unicode').size, 4);
		assert.throws(() => fs.readFileSync('/debug/slow'), { code: 'ENOTSUP' });
		assert.equal(started, 0);
		assert.equal(await fs.promises.readFile('/debug/slow', 'utf8'), 'waited\n');
		assert.equal(await fs.promises.readFile('/sys/kernel/config/slow', 'utf8'), 'waited\n');
	});

	test('show runs as the process that reads', async () => {
		new KObject('asker').create_attribute('pid', () => `${current?.pid}\n`);
		const processes = [make_process(), make_process()];
		const fds: number[] = [];
		for (const proc of processes) fds.push(await syscall(proc, 'open', '/sys/asker/pid', O_RDONLY, 0));

		await Promise.all(processes.map((proc, i) => syscall(proc, 'read', fds[i], 64, -1)));
		for (const proc of processes) assert.equal(decodeUTF8(region_of(proc)), `${proc.pid}\n`);
	});

	test('store', () => {
		const stored: string[] = [];
		new KObject('stored').create_attribute('value', null, (_, value) => {
			if (value == 'bad') throw withErrno('EINVAL');
			stored.push(value);
		});
		fs.writeFileSync('/sys/stored/value', 'good');
		assert.throws(() => fs.writeFileSync('/sys/stored/value', 'bad'), { code: 'EINVAL' });
		assert.deepEqual(stored, ['good']);
	});

	test('asynchronous store', async () => {
		const stored: string[] = [];
		new KObject('chooser').create_attribute('request', null, async (_, value, nowait) => {
			if (nowait) throw withErrno('ENOTSUP');
			await setImmediate();
			if (value == 'denied') throw withErrno('EPERM');
			stored.push(value);
		});
		const path = '/sys/chooser/request';

		await fs.promises.writeFile(path, 'granted');
		await assert.rejects(fs.promises.writeFile(path, 'denied'), { code: 'EPERM' });
		assert.throws(() => fs.writeFileSync(path, 'sync'), { code: 'ENOTSUP' });

		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_WRONLY, 0);
		assert.equal(await syscall(proc, 'write', fd, new TextEncoder().encode('syscall'), -1), 7);
		assert.equal(await syscall(proc, 'close', fd), 0);

		const denied = await syscall(proc, 'open', path, O_WRONLY, 0);
		assert.equal(await syscall(proc, 'write', denied, new TextEncoder().encode('denied'), -1), -Errno.EPERM);
		assert.equal(await syscall(proc, 'close', denied), 0);

		assert.deepEqual(stored, ['granted', 'syscall']);
	});

	test('configfs links', () => {
		const target = new ConfigGroup('target');
		const from = new ConfigGroup('from');
		from.allow_link = () => {};
		for (const group of [target, from]) group.link(configfs_root);
		fs.symlinkSync('/sys/kernel/config/target', '/sys/kernel/config/from/link');
		assert.equal(from.children.has('link'), true);
		assert.equal(fs.readlinkSync('/sys/kernel/config/from/link'), '../target');
	});
});
