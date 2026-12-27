// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { Device, init, set_thread_factory } from '@zenfs/linux';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { make_bus, register_driver } from './common.ts';

test('init waits for devices to be probed', async () => {
	const bus = make_bus('boot');
	const driver = register_driver(bus, 'slow', { probe: () => setTimeout(20, true) });
	const device = new Device({ name: 'boot0', bus });
	device.register();

	fs.mkdirSync('/bin');
	for (const file of ['/bin/node', '/bin/init']) fs.writeFileSync(file, 'init', { mode: 0o755 });

	let bound_to: unknown;
	set_thread_factory(() => {
		bound_to = device.driver;
		assert.equal(device._pending, undefined);
		return { post() {}, terminate() {}, onMessage() {}, onExit() {}, onError() {} };
	});

	const proc = await init({ quiet: true });
	assert.equal(bound_to, driver);
	assert.equal(proc.exe, '/bin/init');
	assert.deepEqual(fs.readdirSync('/sys/fs'), ['cgroup']);
	assert.match(fs.readFileSync('/proc/devices', 'utf8'), /^254 console$/m);
	proc.exit();
});
