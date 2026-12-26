// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import type { UEvent } from '@zenfs/linux';
import { PowerSupply, uevent_listeners, wait_for_device_probe, web_battery } from '@zenfs/linux';
import { withErrno } from 'kerium';
import assert from 'node:assert/strict';
import { afterEach, before, beforeEach, suite, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { boot } from './common.ts';

before(boot);

const supplies = '/sys/class/power_supply';

/** Reports being full and plugged in until told otherwise, like a browser */
class FakeBattery extends EventTarget {
	charging = true;
	chargingTime = 0;
	dischargingTime = Infinity;
	level = 1;
	listening = 0;

	override addEventListener(...args: Parameters<EventTarget['addEventListener']>): void {
		this.listening++;
		super.addEventListener(...args);
	}

	override removeEventListener(...args: Parameters<EventTarget['removeEventListener']>): void {
		this.listening--;
		super.removeEventListener(...args);
	}

	set(values: Partial<Pick<FakeBattery, 'charging' | 'chargingTime' | 'dischargingTime' | 'level'>>): void {
		Object.assign(this, values);
		for (const name of Object.keys(values)) this.dispatchEvent(new Event(name.toLowerCase() + 'change'));
	}
}

function set_host(getBattery: (() => Promise<FakeBattery>) | undefined): void {
	Object.defineProperty(navigator, 'getBattery', { value: getBattery, configurable: true });
}

const read = (path: string): string => fs.readFileSync(`${supplies}/${path}`, 'utf8');

const events: UEvent[] = [];
const listener = (event: UEvent): void => void (event.env.SUBSYSTEM == 'power_supply' && events.push(event));

beforeEach(() => uevent_listeners.add(listener));

afterEach(async () => {
	if (web_battery.state == 'live') await web_battery.dispose();
	uevent_listeners.delete(listener);
	events.length = 0;
	set_host(undefined);
});

async function load(battery: FakeBattery): Promise<void> {
	set_host(() => Promise.resolve(battery));
	await web_battery.init();
	await wait_for_device_probe();
}

suite('Battery', () => {
	test('loads without the API, and when it is not allowed', async () => {
		set_host(undefined);
		await web_battery.init();
		assert.equal(fs.existsSync('/sys/bus/platform/devices/webbattery'), false);
		await web_battery.dispose();

		set_host(() => Promise.reject(new DOMException('', 'NotAllowedError')));
		await web_battery.init();
		await wait_for_device_probe();
		assert.deepEqual(fs.readdirSync(supplies), []);
	});

	test('discharging', async () => {
		const battery = new FakeBattery();
		battery.set({ charging: false, chargingTime: Infinity, dischargingTime: 5400, level: 0.254 });
		await load(battery);

		assert.deepEqual(fs.readdirSync(supplies).sort(), ['AC', 'BAT0']);
		assert.equal(fs.readlinkSync(supplies + '/BAT0'), '../../devices/platform/webbattery/power_supply/BAT0');

		const expected = { type: 'Battery', status: 'Discharging', present: '1', capacity: '25', capacity_level: 'Low', scope: 'System' };
		for (const [name, value] of Object.entries(expected)) assert.equal(read('BAT0/' + name), value + '\n');
		assert.equal(read('BAT0/time_to_empty_now'), '5400\n');
		assert.throws(() => read('BAT0/time_to_full_now'), { code: 'ENODATA' });
		assert.equal(fs.existsSync(supplies + '/BAT0/voltage_now'), false);
		assert.equal(fs.existsSync(supplies + '/BAT0/technology'), false);
		assert.equal(read('AC/type'), 'Mains\n');
		assert.equal(read('AC/online'), '0\n');

		assert.deepEqual(read('BAT0/uevent').split('\n'), [
			'DEVTYPE=power_supply',
			'POWER_SUPPLY_NAME=BAT0',
			'POWER_SUPPLY_TYPE=Battery',
			'POWER_SUPPLY_STATUS=Discharging',
			'POWER_SUPPLY_PRESENT=1',
			'POWER_SUPPLY_CAPACITY=25',
			'POWER_SUPPLY_CAPACITY_LEVEL=Low',
			'POWER_SUPPLY_TIME_TO_EMPTY_NOW=5400',
			'POWER_SUPPLY_SCOPE=System',
			'',
		]);
	});

	test('changes', async () => {
		const battery = new FakeBattery();
		battery.set({ charging: false, level: 0.5 });
		await load(battery);
		events.length = 0;

		battery.set({ charging: true, level: 0.51, chargingTime: 60 });
		await setImmediate();
		assert.deepEqual(events.map(({ action, env }) => [action, env.POWER_SUPPLY_NAME]).sort(), [
			['change', 'AC'],
			['change', 'BAT0'],
		]);
		const change = events.find(event => event.env.POWER_SUPPLY_NAME == 'BAT0');
		assert.equal(change?.env.POWER_SUPPLY_STATUS, 'Charging');
		assert.equal(change?.env.POWER_SUPPLY_TIME_TO_FULL_NOW, '60');
		assert.equal(read('AC/online'), '1\n');

		battery.set({ level: 1 });
		assert.equal(read('BAT0/status'), 'Full\n');
		assert.equal(read('BAT0/capacity_level'), 'Full\n');
	});

	test('a battery that may not be there is added once it is', async () => {
		const battery = new FakeBattery();
		await load(battery);
		assert.deepEqual(fs.readdirSync(supplies), ['AC']);
		assert.equal(read('AC/online'), '1\n');

		battery.set({ charging: false });
		assert.deepEqual(fs.readdirSync(supplies).sort(), ['AC', 'BAT0']);
		battery.set({ charging: true });
		assert.equal(read('BAT0/status'), 'Full\n');
	});

	test('unloading', async () => {
		const battery = new FakeBattery();
		battery.set({ level: 0.5 });
		await load(battery);
		events.length = 0;
		await web_battery.dispose();
		assert.equal(battery.listening, 0);
		assert.deepEqual(fs.readdirSync(supplies), []);
		assert.deepEqual(
			events.map(({ action, env }) => [action, env.POWER_SUPPLY_NAME, env.POWER_SUPPLY_STATUS]),
			[
				['remove', 'BAT0', undefined],
				['remove', 'AC', undefined],
			]
		);

		const slow = Promise.withResolvers<FakeBattery>();
		set_host(() => slow.promise);
		await web_battery.init();
		await web_battery.dispose();
		slow.resolve(battery);
		await wait_for_device_probe();
		assert.equal(battery.listening, 0);
		assert.deepEqual(fs.readdirSync(supplies), []);
	});
});

suite('Power supplies', () => {
	test('writable properties and choices', () => {
		let behaviour: 'auto' | 'inhibit-charge' = 'auto';
		let type: string | undefined;
		let limit = 80;
		const supply = new PowerSupply({
			name: 'test',
			type: 'USB',
			properties: {
				charge_behaviour: () => behaviour,
				charge_types: () => 'Long Life',
				charge_type: () => 'Fast',
				charge_control_end_threshold: () => limit,
				model_name: () => 'A name',
				health: () => {
					throw withErrno('ENODEV');
				},
			},
			writable: {
				charge_behaviour(value) {
					if (value != 'auto' && value != 'inhibit-charge') throw withErrno('EINVAL');
					behaviour = value;
				},
				charge_type: value => void (type = value),
				charge_control_end_threshold: value => void (limit = value),
			},
			available: { charge_behaviour: ['auto', 'inhibit-charge'], charge_types: ['Fast', 'Long Life'] },
		});
		supply.register();

		const write = (name: string, value: string): void => fs.writeFileSync(`${supplies}/test/${name}`, value);
		assert.equal(read('test/charge_behaviour'), '[auto] inhibit-charge\n');
		write('charge_behaviour', 'inhibit-charge\n');
		assert.equal(read('test/charge_behaviour'), 'auto [inhibit-charge]\n');
		assert.equal(read('test/charge_types'), 'Fast [Long_Life]\n');

		for (const text of ['Long Life', 'Long_Life\n', '7']) {
			type = undefined;
			write('charge_type', text);
			assert.equal(type, 'Long Life');
		}
		assert.throws(() => write('charge_type', 'Slow'), { code: 'EINVAL' });
		assert.throws(() => write('charge_type', '99'), { code: 'EINVAL' });

		write('charge_control_end_threshold', '60\n');
		assert.equal(limit, 60);
		assert.throws(() => write('charge_control_end_threshold', 'x'), { code: 'EINVAL' });
		assert.equal(read('test/model_name'), 'A name\n');
		assert.throws(() => read('test/health'), { code: 'ENODEV' });

		const vars = read('test/uevent');
		assert.match(vars, /POWER_SUPPLY_CHARGE_TYPES=Long Life\n/);
		assert.doesNotMatch(vars, /HEALTH/);
		supply.unregister();
	});
});
