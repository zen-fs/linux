// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_WRONLY } from '@zenfs/core/constants';
import { configfs_root, ConfigGroup, KObject } from '@zenfs/linux';
import { Errno, withErrno } from 'kerium';
import assert from 'node:assert/strict';
import { before, suite, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { boot, make_process, syscall } from './common.ts';

before(boot);

suite('Attributes', () => {
	test('show', async () => {
		new KObject('shown').create_attribute('value', () => 'hello\n');
		assert.equal(fs.readFileSync('/sys/shown/value', 'utf8'), 'hello\n');
		assert.equal(await fs.promises.readFile('/sys/shown/value', 'utf8'), 'hello\n');
		assert.equal(fs.readFileSync('/sys/class/mem/null/dev', 'utf8'), '1:3\n');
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
