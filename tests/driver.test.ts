// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import type { DeviceDriver, UEvent } from '@zenfs/linux';
import { Device, uevent_listeners, wait_for_device_probe } from '@zenfs/linux';
import { withErrno } from 'kerium';
import assert from 'node:assert/strict';
import { before, suite, test } from 'node:test';
import { boot, make_bus, register_driver } from './common.ts';

before(boot);

/** Collect the bind and unbind events for a device while the test runs */
function watch(device: Device): string[] {
	const events: string[] = [];
	uevent_listeners.add((event: UEvent) => {
		if (event.kobject === device.kobject && event.action.endsWith('bind')) events.push(`${event.action} ${event.env.DRIVER}`);
	});
	return events;
}

suite('Synchronous probes', () => {
	test('bind and throw right away', () => {
		const bus = make_bus('sync');
		const failing = register_driver(bus, 'failing', {
			probe() {
				throw withErrno('EIO');
			},
		});
		const device = new Device({ name: 'sync0', bus });
		assert.throws(() => device.register(), { code: 'EIO' });
		assert.equal(device.driver, undefined);
		device.unregister();
		failing.unregister();

		register_driver(bus, 'declines', { probe: () => false });
		const accepts = register_driver(bus, 'accepts', { probe: () => true });
		device.register();
		assert.equal(device.driver, accepts);
	});
});

suite('Asynchronous probes', () => {
	test('success links the driver', async () => {
		const bus = make_bus('success');
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const driver = register_driver(bus, 'slow', { probe: () => promise });
		const device = new Device({ name: 'success0', bus });
		const events = watch(device);
		device.register();

		register_driver(bus, 'late', { probe: () => assert.fail('the device was offered while it was being probed') });
		assert.throws(() => driver.bind('success0'), { code: 'EBUSY' });
		assert.equal(fs.existsSync('/sys/bus/success/devices/success0/driver'), false);
		assert.deepEqual(events, []);

		resolve(true);
		await wait_for_device_probe();
		assert.equal(device.driver, driver);
		assert.deepEqual(events, ['bind slow']);
		assert.equal(fs.readlinkSync('/sys/devices/success0/driver'), '../../bus/success/drivers/slow');
	});

	test('false and errors move on to the next driver', async () => {
		const bus = make_bus('next');
		const order: string[] = [];
		register_driver(bus, 'declines', { probe: async () => (order.push('declines'), false) });
		register_driver(bus, 'rejects', { probe: () => (order.push('rejects'), Promise.reject(withErrno('ENODEV'))) });
		register_driver(bus, 'throws', {
			probe() {
				order.push('throws');
				throw withErrno('ENODEV');
			},
		});
		const last = register_driver(bus, 'accepts', { probe: async () => (order.push('accepts'), true) });

		const device = new Device({ name: 'next0', bus });
		device.register();
		await wait_for_device_probe();
		assert.equal(device.driver, last);
		assert.deepEqual(order, ['declines', 'rejects', 'throws', 'accepts']);
	});

	test('a driver registered in the meantime gets its turn', async () => {
		const bus = make_bus('meantime');
		register_driver(bus, 'declines', { probe: async () => false });
		const device = new Device({ name: 'meantime0', bus });
		device.register();
		const late = register_driver(bus, 'late', {});
		await wait_for_device_probe();
		assert.equal(device.driver, late);
	});

	for (const [name, remove] of [
		['device', (device: Device) => device.unregister()],
		['driver', (device: Device, driver: DeviceDriver) => driver.unregister()],
	] as const) {
		for (const accepted of [true, false]) {
			test(`unregistering the ${name} before the probe gives ${accepted}`, async () => {
				const bus = make_bus(`cancelled-${name}-${accepted}`);
				const { promise, resolve } = Promise.withResolvers<boolean>();
				const removed: (DeviceDriver | undefined)[] = [];
				const driver = register_driver(bus, 'cancelled', { probe: () => promise, remove: device => void removed.push(device.driver) });
				const device = new Device({ name: bus.name + '0', bus });
				const events = watch(device);
				device.register();

				remove(device, driver);
				assert.deepEqual(removed, []);
				resolve(accepted);
				await wait_for_device_probe();
				assert.deepEqual(removed, accepted ? [driver] : []);
				assert.equal(device.driver, undefined);
				assert.deepEqual(events, []);
			});
		}
	}

	test('a device registered again waits for the old probe', async () => {
		const bus = make_bus('again');
		const probes: PromiseWithResolvers<boolean>[] = [];
		let removed = 0;
		const driver = register_driver(bus, 'again', {
			probe: () => (probes.push(Promise.withResolvers<boolean>()), probes.at(-1)!.promise),
			remove: () => void removed++,
		});
		const device = new Device({ name: 'again0', bus });
		device.register();
		device.unregister();
		device.register();
		assert.equal(probes.length, 1);

		probes[0].resolve(true);
		await assert.doesNotReject(async () => {
			while (probes.length < 2) await Promise.resolve();
		});
		assert.equal(removed, 1);
		probes[1].resolve(true);
		await wait_for_device_probe();
		assert.equal(device.driver, driver);
	});

	test('an asynchronous remove holds the device', async () => {
		const bus = make_bus('removing');
		const { promise, resolve } = Promise.withResolvers<void>();
		const slow = register_driver(bus, 'slow', { remove: () => promise });
		const device = new Device({ name: 'removing0', bus });
		device.register();
		slow.unbind('removing0');
		slow.unregister();

		const next = register_driver(bus, 'next', {});
		assert.equal(device.driver, undefined);
		resolve();
		await wait_for_device_probe();
		assert.equal(device.driver, next);
	});
});

suite('uevents', () => {
	test('come from the device and its bus, and can be read', () => {
		const bus = make_bus('uevents');
		bus.dev_uevent = (device, env) => void (env.BUS_SAYS = device.name);
		register_driver(bus, 'parental', {});
		const parent = new Device({ name: 'parent0', bus });
		const child = new Device({ name: 'child0', parent });
		const events: UEvent[] = [];
		uevent_listeners.add(event => void events.push(event));
		parent.register();
		child.register();

		assert.equal(events.at(-2)!.env.BUS_SAYS, 'parent0');
		assert.deepEqual(events.at(-1)!.env, { ACTION: 'add', DEVPATH: '/devices/parent0/child0' });
		assert.equal(fs.readFileSync('/sys/devices/parent0/uevent', 'utf8'), 'DRIVER=parental\nBUS_SAYS=parent0\n');
		assert.equal(fs.readFileSync('/sys/devices/parent0/child0/uevent', 'utf8'), '');
	});

	test('can be sent by programs', () => {
		const device = new Device({ name: 'synthetic0' });
		device.register();
		const events: UEvent[] = [];
		uevent_listeners.add(event => void events.push(event));
		const send = (text: string) => fs.writeFileSync('/sys/devices/synthetic0/uevent', text);
		const uuid = 'fe4d7c9d-b8c6-4a70-9ef1-3d8a58d18eed';

		send('add\n');
		assert.equal(events.at(-1)!.env.SYNTH_UUID, '0');
		send(`change ${uuid} A=1 B=abc`);
		assert.deepEqual(events.at(-1)!.env, {
			ACTION: 'change',
			DEVPATH: '/devices/synthetic0',
			SYNTH_UUID: uuid,
			SYNTH_ARG_A: '1',
			SYNTH_ARG_B: 'abc',
		});

		for (const text of ['', 'explode', 'add A=1', `add ${uuid} A`, `add ${uuid} A=`, `add ${uuid}  A=1`, `add ${uuid} A=a-b`])
			assert.throws(() => send(text), { code: 'EINVAL' }, text);
	});
});
