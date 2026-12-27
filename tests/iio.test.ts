// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_NONBLOCK, O_RDONLY } from '@zenfs/core/constants';
import type { SensorHost } from '@zenfs/linux';
import { IIODevice, industrialio, request_sensors, Signal, wait_for_device_probe, web_sensor } from '@zenfs/linux';
import { IioIoctl } from '@zenfs/linux/uapi/iio';
import { Errno } from 'kerium';
import { decodeUTF8 } from 'utilium';
import { boot_time } from '@zenfs/linux/timer';
import assert from 'node:assert/strict';
import { afterEach, before, beforeEach, suite, test } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { boot, make_process, region_of, syscall } from './common.ts';

before(async () => {
	await boot();
	await industrialio.init();
	web_sensor.params.get('autosuspend')!.value = 20;
});

/** What the fake browser and its user are like */
const page = {
	states: {} as Record<string, string>,
	user_allows: true,
	missing: new Set<string>(),
	blocked: false,
	silent: false,
	prompts: 0,
	statuses: new Map<string, FakeStatus>(),
	running: new Set<FakeSensor>(),
};

class FakeStatus extends EventTarget {
	readonly name: string;

	constructor(name: string) {
		super();
		this.name = name;
	}

	get state(): string {
		return page.states[this.name];
	}
}

function set_permission(name: string, state: string): void {
	page.states[name] = state;
	page.statuses.get(name)?.dispatchEvent(new Event('change'));
}

/** Follows the Generic Sensor specification: readings are only there while it is activated, and failures are events */
class FakeSensor extends EventTarget {
	static permissions: string[] = [];

	state: 'idle' | 'activating' | 'activated' = 'idle';
	latest?: { timestamp: number };
	readonly options: { frequency: number };

	constructor(options: { frequency: number }) {
		super();
		this.options = options;
		if (page.blocked) throw new DOMException('Blocked by policy', 'SecurityError');
	}

	get hasReading(): boolean {
		return !!this.latest;
	}

	get timestamp(): number | null {
		return this.latest?.timestamp ?? null;
	}

	start(): void {
		if (this.state != 'idle') return;
		this.state = 'activating';
		void this.activate();
	}

	async activate(): Promise<void> {
		await setImmediate();
		const { permissions } = this.constructor as typeof FakeSensor;
		for (const name of permissions) {
			if (page.states[name] != 'prompt') continue;
			page.prompts++;
			page.states[name] = page.user_allows ? 'granted' : 'denied';
		}

		if (page.silent) return;
		if (permissions.some(name => page.states[name] != 'granted')) return this.fail('NotAllowedError');
		if (page.missing.has(this.constructor.name)) return this.fail('NotReadableError');
		if (this.state != 'activating') return;
		this.state = 'activated';
		page.running.add(this);
		this.dispatchEvent(new Event('activate'));
	}

	fail(name: string): void {
		this.stop();
		this.dispatchEvent(Object.assign(new Event('error'), { error: new DOMException('', name) }));
	}

	stop(): void {
		this.state = 'idle';
		this.latest = undefined;
		page.running.delete(this);
	}

	report(values: Record<string, unknown>, timestamp: number = 1000): void {
		assert.equal(this.state, 'activated');
		Object.assign(this, values);
		this.latest = { timestamp };
		this.dispatchEvent(new Event('reading'));
	}
}

class Accelerometer extends FakeSensor {
	static override permissions = ['accelerometer'];
}
class Magnetometer extends FakeSensor {
	static override permissions = ['magnetometer'];
}
class AmbientLightSensor extends FakeSensor {
	static override permissions = ['ambient-light-sensor'];
}
class RelativeOrientationSensor extends FakeSensor {
	static override permissions = ['accelerometer', 'gyroscope'];
}

const classes = { Accelerometer, Magnetometer, AmbientLightSensor, RelativeOrientationSensor };

/** Browsers can have more than the fake ones */
const all_classes = [...Object.keys(classes), 'AbsoluteOrientationSensor', 'GravitySensor', 'Gyroscope', 'LinearAccelerationSensor'];

const devices = '/sys/bus/iio/devices';
const request = '/sys/bus/platform/devices/websensor/request';
const read = (path: string): string => fs.readFileSync(`${devices}/${path}`, 'utf8');
const read_later = (path: string): Promise<string> => fs.promises.readFile(`${devices}/${path}`, 'utf8');
const write = (path: string, value: string): void => fs.writeFileSync(`${devices}/${path}`, value);

/** Find a device by the name of its sensor */
function find(name: string): string {
	const found = fs.readdirSync(devices).find(device => read(device + '/name') == name + '\n');
	assert(found, `there is no ${name}`);
	return found;
}

const names = (): string[] => fs.readdirSync(devices).map(device => read(device + '/name').trim());

async function load(states: Record<string, string>): Promise<void> {
	page.states = { accelerometer: 'prompt', gyroscope: 'prompt', magnetometer: 'prompt', ...states };
	await web_sensor.init();
	await wait_for_device_probe();
}

/** The only sensor that is running, once it is activated */
async function running(): Promise<FakeSensor> {
	while (!page.running.size) await setImmediate();
	assert.equal(page.running.size, 1);
	return [...page.running][0];
}

beforeEach(() => {
	Object.assign(globalThis, classes);
	Object.defineProperty(navigator, 'permissions', {
		configurable: true,
		value: {
			async query({ name }: { name: string }) {
				if (!page.states[name]) throw new TypeError('Unknown permission');
				if (!page.statuses.has(name)) page.statuses.set(name, new FakeStatus(name));
				return page.statuses.get(name);
			},
		},
	});
});

afterEach(async () => {
	if (web_sensor.state == 'live') await web_sensor.dispose();
	for (const name of Object.keys(classes)) delete (globalThis as SensorHost)[name as keyof typeof classes];
	Object.assign(page, { user_allows: true, missing: new Set(), blocked: false, silent: false, prompts: 0, statuses: new Map() });
	assert.equal(page.running.size, 0);
	assert.deepEqual(fs.readdirSync(devices), []);
});

suite('Finding sensors', () => {
	test('nothing without the API', async () => {
		for (const name of all_classes) Object.assign(globalThis, { [name]: undefined });
		await load({});
		assert.equal(fs.existsSync(request), false);
		await assert.rejects(request_sensors(), { code: 'ENODEV' });
	});

	test('only ones that are allowed and there, without asking', async () => {
		page.missing.add('Magnetometer');
		await load({ accelerometer: 'granted', magnetometer: 'granted' });
		assert.deepEqual(names(), ['accel_3d']);
		assert.equal(page.prompts, 0);
		assert.equal(page.running.size, 0);
		assert.equal(fs.readlinkSync(devices + '/iio:device0'), '../../../devices/platform/websensor/iio:device0');
		assert(fs.statSync('/dev/iio:device0').isCharacterDevice());
		assert.match(read('iio:device0/uevent'), /DEVNAME=iio:device0\nDEVTYPE=iio_device|DEVTYPE=iio_device\n[^]*DEVNAME=iio:device0\n/);
	});

	test('a sensor that never answers', async () => {
		const timeout = web_sensor.params.get('timeout')!;
		const { value } = timeout;
		timeout.value = 50;
		page.silent = true;
		await load({ accelerometer: 'granted' });
		timeout.value = value;
		assert.deepEqual(names(), []);
	});

	test('permission changes', async () => {
		await load({ accelerometer: 'granted' });
		set_permission('gyroscope', 'granted');
		while (names().length < 2) await setImmediate();
		assert.deepEqual(names(), ['accel_3d', 'relative_orientation']);

		set_permission('gyroscope', 'denied');
		assert.deepEqual(names(), ['accel_3d']);
	});
});

suite('Requesting sensors', () => {
	test('function', async () => {
		await load({});
		assert.deepEqual(names(), []);

		const [first] = await request_sensors('accel_3d');
		assert.equal(page.prompts, 1);
		assert.deepEqual(names(), ['accel_3d']);

		const [[second], [third]] = await Promise.all([request_sensors('accel_3d'), request_sensors('accel_3d')]);
		assert.equal(second, first);
		assert.equal(third, first);

		const both = await Promise.all([request_sensors('magn_3d'), request_sensors('magn_3d')]);
		assert.equal(both[0][0], both[1][0]);
		assert.deepEqual(names(), ['accel_3d', 'magn_3d']);
	});

	test('attribute', async () => {
		await load({ 'ambient-light-sensor': 'prompt' });
		assert.throws(() => fs.writeFileSync(request, ''), { code: 'ENOTSUP' });
		assert.throws(() => fs.writeFileSync(request, 'gps'), { code: 'EINVAL' });
		assert.equal(page.prompts, 0);
		await fs.promises.writeFile(request, 'accel_3d magn_3d\n');
		assert.deepEqual(names().sort(), ['accel_3d', 'magn_3d']);
		await fs.promises.writeFile(request, '\n');
		assert.deepEqual(names().sort(), ['accel_3d', 'als', 'magn_3d', 'relative_orientation']);
	});

	test('failures', async () => {
		await load({});
		page.user_allows = false;
		await assert.rejects(request_sensors('accel_3d'), { code: 'EPERM' });
		page.user_allows = true;
		page.missing.add('Magnetometer');
		await assert.rejects(request_sensors('magn_3d'), { code: 'ENODEV' });
		await assert.rejects(request_sensors('gravity'), { code: 'ENODEV' });
		page.blocked = true;
		await assert.rejects(fs.promises.writeFile(request, 'accel_3d'), { code: 'EPERM' });
		assert.deepEqual(names(), []);
	});

	test('unloading during a request', async () => {
		await load({});
		page.silent = true;
		const requested = assert.rejects(request_sensors('accel_3d'), { code: 'ENODEV' });
		await web_sensor.dispose();
		await requested;
	});
});

suite('Channel attributes', () => {
	test('raw values', async () => {
		await load({ accelerometer: 'granted' });
		const device = find('accel_3d');
		assert.throws(() => read(device + '/in_accel_x_raw'), { code: 'ENOTSUP' });
		await setImmediate();
		assert.equal(page.running.size, 0);

		const readings = Promise.all([read_later(device + '/in_accel_x_raw'), read_later(device + '/in_accel_y_raw')]);
		const sensor = await running();
		// It keeps running for longer than `autosuspend` while something waits
		await setTimeout(40);
		assert.throws(() => read(device + '/in_accel_x_raw'), { code: 'ENOTSUP' });
		sensor.report({ x: 0.1, y: -9.81, z: -0 });
		assert.deepEqual(await readings, ['100000\n', '-9810000\n']);
		assert.equal(read(device + '/in_accel_x_raw'), '100000\n');
		assert.equal(read(device + '/in_accel_y_raw'), '-9810000\n');
		assert.equal(read(device + '/in_accel_z_raw'), '0\n');
		assert.equal(read(device + '/in_accel_scale'), '0.000001\n');

		await setTimeout(60);
		assert.equal(page.running.size, 0);
		assert.throws(() => read(device + '/in_accel_x_raw'), { code: 'ENOTSUP' });
	});

	test('a raw value through a syscall', async () => {
		await load({ accelerometer: 'granted' });
		const path = `${devices}/${find('accel_3d')}/in_accel_x_raw`;
		const proc = make_process();
		proc.catch_signal(Signal.USR1);
		const fd = await syscall(proc, 'open', path, O_RDONLY, 0);

		const interrupted = syscall(proc, 'read', fd, 64, -1);
		await running();
		proc.kill(Signal.USR1);
		assert.equal(await interrupted, -Errno.EINTR);

		const reading = syscall(proc, 'read', fd, 64, -1);
		(await running()).report({ x: 2 });
		assert.equal(await reading, 8);
		assert.equal(decodeUTF8(region_of(proc)), '2000000\n');
		assert.equal(await syscall(proc, 'read', fd, 64, -1), 0);
		await syscall(proc, 'close', fd);
	});

	test('no reading in time', async context => {
		await load({ accelerometer: 'granted' });
		context.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
		const reading = read_later(find('accel_3d') + '/in_accel_x_raw');
		await running();
		context.mock.timers.tick(5000);
		await assert.rejects(reading, { code: 'ETIMEDOUT' });
		assert.equal(page.running.size, 0);
	});

	test('the sensor goes away before its first reading', async () => {
		await load({ accelerometer: 'granted' });
		const reading = read_later(find('accel_3d') + '/in_accel_x_raw');
		(await running()).fail('NotReadableError');
		await assert.rejects(reading, { code: 'ENODEV' });
		assert.deepEqual(names(), []);
	});

	test('sampling frequency', async () => {
		await load({ accelerometer: 'granted' });
		const path = find('accel_3d') + '/sampling_frequency';
		assert.equal(read(path), '60.000000\n');
		for (const bad of ['0', '-1', 'fast', '']) assert.throws(() => write(path, bad || '\n'), { code: 'EINVAL' });
		assert.throws(() => write(find('accel_3d') + '/in_accel_x_raw', '1'), { code: 'EINVAL' });

		write(path, '12.5\n');
		assert.equal(read(path), '12.500000\n');
		assert.equal(page.running.size, 0);
		const reading = read_later(find('accel_3d') + '/in_accel_x_raw');
		assert.equal((await running()).options.frequency, 12.5);

		write(path, '30');
		const sensor = await running();
		assert.equal(sensor.options.frequency, 30);
		sensor.report({ x: 1 });
		assert.equal(await reading, '1000000\n');
	});

	test('units and quaternions', async () => {
		await load({ accelerometer: 'granted', gyroscope: 'granted', magnetometer: 'granted', 'ambient-light-sensor': 'granted' });

		for (const [name, attribute, reading, raw, scale] of [
			['magn_3d', 'in_magn_x', { x: 48.5, y: 0, z: 0 }, '485000\n', '0.000001\n'],
			['als', 'in_illuminance', { illuminance: 100000 }, '100000000\n', '0.001000\n'],
			['relative_orientation', 'in_rot_quaternion', { quaternion: [0, 0.6, -0.8, 1] }, '0 600000000 -800000000 1000000000 \n', '0.000000001\n'],
		] as const) {
			const device = find(name);
			const value = read_later(`${device}/${attribute}_raw`);
			(await running()).report(reading);
			assert.equal(await value, raw);
			assert.equal(read(`${device}/${attribute.replace(/_(x|quaternion)$/, '')}_scale`), scale);
			while (page.running.size) await setTimeout(5);
		}
	});
});

suite('Buffers', () => {
	test('attributes', async () => {
		await load({ accelerometer: 'granted', gyroscope: 'granted' });
		const device = find('accel_3d');
		assert.equal(read(device + '/scan_elements/in_accel_y_index'), '1\n');
		assert.equal(read(device + '/buffer0/in_accel_y_type'), 'le:s32/32>>0\n');
		assert.equal(read(device + '/scan_elements/in_timestamp_type'), 'le:s64/64>>0\n');
		assert.equal(read(find('relative_orientation') + '/buffer0/in_rot_quaternion_type'), 'le:s32/32X4>>0\n');

		assert.throws(() => write(device + '/buffer0/enable', '1'), { code: 'EINVAL' });
		write(device + '/buffer0/in_timestamp_en', '1');
		assert.throws(() => write(device + '/buffer0/enable', '1'), { code: 'EINVAL' });

		assert.throws(() => write(device + '/buffer0/watermark', '3'), { code: 'EINVAL' });
		assert.throws(() => write(device + '/buffer0/watermark', '0'), { code: 'EINVAL' });
		write(device + '/buffer/length', '16');
		write(device + '/buffer0/watermark', '10');
		write(device + '/buffer0/length', '1');
		assert.equal(read(device + '/buffer/length'), '2\n');
		assert.equal(read(device + '/buffer/watermark'), '2\n');

		write(device + '/scan_elements/in_accel_x_en', '1');
		assert.equal(read(device + '/buffer0/in_accel_x_en'), '1\n');
		write(device + '/buffer/enable', '1');
		assert.equal(read(device + '/buffer0/enable'), '1\n');
		for (const name of ['buffer0/length', 'buffer0/in_accel_x_en', 'current_timestamp_clock']) {
			assert.throws(() => write(`${device}/${name}`, name.endsWith('clock') ? 'monotonic' : '10'), { code: 'EBUSY' });
		}
		write(device + '/buffer0/enable', '0');
		await setImmediate();
		assert.equal(page.running.size, 0);
	});

	test('scans', async () => {
		await load({ accelerometer: 'granted' });
		const device = find('accel_3d');
		const proc = make_process();
		const fd = await syscall(proc, 'open', '/dev/' + device, O_RDONLY, 0);
		assert.equal(await syscall(proc, 'open', '/dev/' + device, O_RDONLY, 0), -Errno.EBUSY);
		assert.equal(await syscall(proc, 'read', fd, 64, -1), 0);

		for (const name of ['in_accel_x_en', 'in_accel_y_en', 'in_accel_z_en', 'in_timestamp_en']) write(`${device}/buffer0/${name}`, '1');
		write(device + '/current_timestamp_clock', 'monotonic\n');
		write(device + '/buffer0/length', '3');
		write(device + '/buffer0/enable', '1');
		const sensor = await running();

		const reading = syscall(proc, 'read', fd, 64, -1);
		await setImmediate();
		sensor.report({ x: 1, y: -2, z: 3 }, 1234.5);
		assert.equal(await reading, 24);
		const view = new DataView(region_of(proc).buffer);
		assert.deepEqual([view.getInt32(0, true), view.getInt32(4, true), view.getInt32(8, true)], [1e6, -2e6, 3e6]);
		assert.equal(view.getInt32(12, true), 0);
		assert.equal(view.getBigInt64(16, true), BigInt(Math.round(1234500 - Math.round(boot_time * 1000))) * 1000n);

		assert.equal(await syscall(proc, 'read', fd, 23, -1), -Errno.EINVAL);
		for (let x = 0; x < 6; x++) sensor.report({ x });
		assert.equal(read(device + '/buffer0/data_available'), '4\n');
		assert.equal(await syscall(proc, 'read', fd, 64, -1), 48);
		assert.equal(new DataView(region_of(proc).buffer).getInt32(24, true), 1e6);

		for (const command of [IioIoctl.GetBufferDescriptor, IioIoctl.GetEventDescriptor]) {
			assert.equal(await syscall(proc, 'ioctl', fd, command, 0), -Errno.ENODEV);
		}
		await syscall(proc, 'close', fd);
		assert.equal(page.running.size, 1);
		const again = await syscall(proc, 'open', '/dev/' + device, O_RDONLY, 0);
		assert(again >= 0);
		await syscall(proc, 'close', again);
	});

	test('watermark', async () => {
		await load({ accelerometer: 'granted' });
		const device = find('accel_3d');
		write(device + '/buffer0/in_accel_x_en', '1');
		write(device + '/buffer0/length', '8');
		write(device + '/buffer0/watermark', '4');
		write(device + '/buffer0/enable', '1');
		const sensor = await running();
		const proc = make_process();
		const fd = await syscall(proc, 'open', '/dev/' + device, O_RDONLY, 0);

		const whole = syscall(proc, 'read', fd, 64, -1);
		for (let x = 0; x < 3; x++) sensor.report({ x });
		assert.equal(await Promise.race([whole, setTimeout(10, 'waiting')]), 'waiting');
		sensor.report({ x: 3 });
		assert.equal(await whole, 16);

		const part = syscall(proc, 'read', fd, 4, -1);
		sensor.report({ x: 4 });
		assert.equal(await part, 4);

		const last = syscall(proc, 'read', fd, 64, -1);
		sensor.report({ x: 5 });
		write(device + '/buffer0/enable', '0');
		assert.equal(await last, 4);
		await syscall(proc, 'close', fd);

		write(device + '/buffer0/enable', '1');
		const nonblocking = await syscall(proc, 'open', '/dev/' + device, O_RDONLY | O_NONBLOCK, 0);
		assert.equal(await syscall(proc, 'read', nonblocking, 64, -1), -Errno.EAGAIN);
		(await running()).report({ x: 6 });
		assert.equal(await syscall(proc, 'read', nonblocking, 64, -1), 4);
		await syscall(proc, 'close', nonblocking);
	});

	test('two readers', async () => {
		await load({ accelerometer: 'granted' });
		const device = find('accel_3d');
		write(device + '/buffer0/in_accel_x_en', '1');
		write(device + '/buffer0/enable', '1');
		const sensor = await running();
		const proc = make_process();
		const fd = await syscall(proc, 'open', '/dev/' + device, O_RDONLY, 0);
		const other = await syscall(proc, 'dup', fd);

		const reads = [syscall(proc, 'read', fd, 4, -1), syscall(proc, 'read', other, 4, -1)];
		sensor.report({ x: 1 });
		assert.equal(await Promise.race(reads), 4);
		assert.equal(await Promise.race([Promise.all(reads), setTimeout(10, 'waiting')]), 'waiting');
		sensor.report({ x: 2 });
		assert.deepEqual(await Promise.all(reads), [4, 4]);
		await syscall(proc, 'close', fd);
		await syscall(proc, 'close', other);
	});

	test('quaternion scans are aligned to 16 bytes', async () => {
		await load({ accelerometer: 'granted', gyroscope: 'granted' });
		const device = find('relative_orientation');
		write(device + '/buffer0/in_rot_quaternion_en', '1');
		write(device + '/buffer0/in_timestamp_en', '1');
		write(device + '/buffer0/enable', '1');
		(await running()).report({ quaternion: [0, 0, 0, 1] }, 2);

		const scan = new Uint8Array(64);
		const file = fs.openSync('/dev/' + device, 'r');
		assert.equal(fs.readSync(file, scan, 0, 64, 0), 32);
		fs.closeSync(file);
		const view = new DataView(scan.buffer);
		assert.equal(view.getInt32(12, true), 1e9);
		assert.equal(view.getBigInt64(16, true), (BigInt(Math.round(performance.timeOrigin * 1000)) + 2000n) * 1000n);
	});

	test('losing the sensor during a read', async () => {
		await load({ accelerometer: 'granted' });
		const device = find('accel_3d');
		write(device + '/buffer0/in_accel_x_en', '1');
		write(device + '/buffer0/enable', '1');
		const sensor = await running();
		const proc = make_process();
		const fd = await syscall(proc, 'open', '/dev/' + device, O_RDONLY, 0);
		const reading = syscall(proc, 'read', fd, 4, -1);
		await setImmediate();
		sensor.fail('NotReadableError');
		assert.equal(await reading, -Errno.ENODEV);
		assert.equal(fs.existsSync('/dev/' + device), false);
		assert.equal(await syscall(proc, 'close', fd), 0);
		assert.equal((await request_sensors('accel_3d')).length, 1);
		assert.equal(read(find('accel_3d') + '/buffer0/enable'), '0\n');
	});
});

suite('Core', () => {
	test('ioctl numbers', () => {
		assert.equal(IioIoctl.GetEventDescriptor, 0x80046990);
		assert.equal(IioIoctl.GetBufferDescriptor, 0xc0046991);
	});

	test('shifted and big endian channels', async () => {
		const device = new IIODevice({
			sensor_name: 'packed',
			channels: [
				{ type: 'voltage', index: 1, scan_index: 1, scan_type: { sign: 's', realbits: 12, storagebits: 16, shift: 4, endianness: 'be' } },
				{ type: 'voltage', index: 0, scan_index: 0, scan_type: { sign: 'u', realbits: 8, storagebits: 8 }, info_separate: ['input'] },
			],
			read_raw: () => ({ value: -0.5, digits: 6 }),
			enable: () => {},
			disable: () => {},
		});
		device.register();
		const directory = `${device.name}/buffer0`;
		assert.equal(read(device.name + '/in_voltage0_input'), '-0.500000\n');
		assert.equal(read(directory + '/in_voltage1_type'), 'be:s12/16>>4\n');
		write(directory + '/in_voltage0_en', '1');
		write(directory + '/in_voltage1_en', '1');
		write(directory + '/enable', '1');
		device.push_to_buffers([0x7f, -2], 0n);

		const proc = make_process();
		const fd = await syscall(proc, 'open', '/dev/' + device.name, O_RDONLY, 0);
		assert.equal(await syscall(proc, 'read', fd, 64, -1), 4);
		assert.deepEqual([...region_of(proc)], [0x7f, 0, 0xff, 0xe0]);
		await syscall(proc, 'close', fd);
		device.unregister();
	});
});
