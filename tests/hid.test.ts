// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_NONBLOCK, O_RDWR } from '@zenfs/core/constants';
import type { HidDevice } from '@zenfs/linux';
import {
	build_report_descriptor,
	char_dev,
	EPOLLERR,
	EPOLLHUP,
	EPOLLIN,
	EPOLLOUT,
	hid,
	hid_generic,
	hid_generic_driver,
	hid_hw_start,
	hid_parse,
	HidConnect,
	HidDriver,
	HidGroup,
	parse_report_descriptor,
	request_hid,
	wait_for_device_probe,
	webhid,
	webhid_device,
} from '@zenfs/linux';
import type { HidrawDescriptorFields } from '@zenfs/linux/uapi/hidraw';
import * as hidraw from '@zenfs/linux/uapi/hidraw';
import { gather_ioctl, ioctl_layout, scatter_ioctl } from '@zenfs/linux/uapi/ioctl';
import { Errno } from 'kerium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { after, before, suite, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { boot, make_memory, make_process, region_of, syscall } from './common.ts';
import { FakeHID, FakeHIDDevice, parse_collections } from './fakes/webhid.ts';

const bytes = (text: string): Uint8Array => Uint8Array.from(text.trim().split(/\s+/), byte => parseInt(byte, 16));

const descriptors = {
	'a boot keyboard': bytes(`
		05 01 09 06 a1 01 05 07 19 e0 29 e7 15 00 25 01 75 01 95 08 81 02 95 01 75 08 81 03
		95 05 75 01 05 08 19 01 29 05 91 02 95 01 75 03 91 03
		95 06 75 08 15 00 25 65 05 07 19 00 29 65 81 00 c0`),
	'a mouse with nested collections': bytes(`
		05 01 09 02 a1 01 09 01 a1 00 05 09 19 01 29 03 15 00 25 01 95 03 75 01 81 02 95 01 75 05 81 03
		05 01 09 30 09 31 09 38 15 81 25 7f 75 08 95 03 81 06 c0 c0`),
	'a numbered gamepad with units': bytes(`
		05 01 09 05 a1 01 85 01
		09 39 15 00 25 07 35 00 46 3b 01 65 14 75 04 95 01 81 42 75 04 95 01 81 03
		65 00 35 00 45 00 26 ff 00 75 08 95 02 09 30 09 31 81 02
		85 02 06 00 ff 09 20 95 04 91 02
		85 03 0a 21 26 95 2f b1 02 c0`),
	'unsigned maximums that browsers sign extend': bytes(`
		06 00 ff 09 01 a1 01 15 00 25 ff 75 08 95 01 09 02 81 02
		26 ff ff 75 10 09 03 81 02 27 ff ff ff 7f 75 20 09 04 81 02 c0`),
	'siblings between items, extended usages and exponents': bytes(`
		05 01 09 04 a1 01 85 01 15 00 26 ff 03 75 0a 95 01 09 30 81 02
		09 01 a1 00 09 33 81 02 55 0e 66 11 f0 09 34 b1 02 09 35 81 02 c0
		55 00 65 00 75 02 81 03 09 31 75 0a 81 02
		09 01 a1 02 a4 05 09 0b 01 00 09 00 0b 02 00 0c 00 75 01 95 02 81 02 b4 09 36 81 02 c0
		09 32 81 02 09 37 b1 02 c0
		05 0c 09 01 a1 01 85 02 15 00 26 3c 02 19 00 2a 3c 02 75 10 95 01 81 00
		85 01 09 40 75 08 81 02 c0`),
};

const navigator_hid = new FakeHID();

/** A keyboard, whose reports aren't numbered, and a device with reports 1 (input), 2 (output) and 3 (feature) */
const plain = descriptors['a boot keyboard'];
const numbered = descriptors['a numbered gamepad with units'];

/** Plug in a device the page has permission for @returns the path of its hidraw node */
async function plug(device: FakeHIDDevice): Promise<string> {
	const existing = new Set(fs.readdirSync('/sys/class/hidraw'));
	navigator_hid.plug_granted(device);
	await wait_for_device_probe();
	return '/dev/' + fs.readdirSync('/sys/class/hidraw').find(name => !existing.has(name));
}

/** The directory of the hid_device a hidraw node belongs to */
const device_of = (path: string): string => fs.realpathSync(`/sys/class/hidraw/${path.slice(5)}/device`);

const at_boot = navigator_hid.plug(new FakeHIDDevice(numbered, 0x46d, 0xc52b, 'Found at boot'));
navigator_hid.granted.add(at_boot);

before(async () => {
	await boot();
	Object.defineProperty(navigator, 'hid', { value: navigator_hid, configurable: true });
	for (const module of [hid, hid_generic, webhid]) await module.init();
	await wait_for_device_probe();
});

suite('Report descriptors', () => {
	for (const [name, descriptor] of Object.entries(descriptors)) {
		test(`rebuilt for ${name}`, () => {
			const rebuilt = build_report_descriptor(parse_collections(descriptor));
			assert.deepEqual(parse_report_descriptor(rebuilt), parse_report_descriptor(descriptor));
			assert.deepEqual(build_report_descriptor(parse_collections(rebuilt)), rebuilt);
		});
	}

	test('parse like Linux', () => {
		const { collections, report_enum } = parse_report_descriptor(numbered);
		assert.deepEqual(collections, [{ type: 1, usage: 0x10005, level: 0, parent: -1 }]);

		const input = report_enum[hidraw.HidReportType.Input];
		assert.equal(input.numbered, true);
		const { size, application, fields } = input.reports.get(1)!;
		assert.equal(size, 24);
		assert.equal(application, 0x10005);
		assert.equal(fields.length, 2);
		assert.equal(fields[0].physical_maximum, 315);
		assert.equal(fields[0].unit, 0x14);
		assert.equal(fields[1].report_offset, 8);
		assert.equal(fields[1].logical_maximum, 255);
		assert.deepEqual(
			fields[1].usage.map(usage => usage.hid),
			[0x10030, 0x10031]
		);
		assert.equal(report_enum[hidraw.HidReportType.Feature].reports.get(3)!.fields[0].usage.length, 0x2f);

		const unsigned = parse_report_descriptor(descriptors['unsigned maximums that browsers sign extend']);
		assert.deepEqual(
			unsigned.report_enum[hidraw.HidReportType.Input].reports.get(0)!.fields.map(field => field.logical_maximum),
			[0xff, 0xffff, 0x7fffffff]
		);
	});

	test('of a device the browser hides reports of', () => {
		const [mouse] = parse_collections(descriptors['a mouse with nested collections']);
		const hidden: HIDCollectionInfo = { ...mouse, inputReports: [] };
		assert.deepEqual(build_report_descriptor([hidden]), build_report_descriptor([mouse]));
	});

	for (const [name, malformed] of [
		['empty', ''],
		['a truncated item', '05 01 26 ff'],
		['an open collection', '05 01 09 06 a1 01'],
		['a collection that was not open', 'c0'],
		['report number 0', '85 00'],
		['a maximum below the minimum', '05 01 09 30 a1 01 15 05 25 02 75 08 95 01 09 30 81 02 c0'],
	]) {
		test(`malformed: ${name}`, () => {
			assert.throws(() => parse_report_descriptor(name == 'empty' ? new Uint8Array() : bytes(malformed)), { code: 'EINVAL' });
		});
	}
});

suite('ABI', () => {
	test('matches Linux', () => {
		assert.deepEqual(
			[
				hidraw.HidrawIoctl.GetReportDescriptorSize,
				hidraw.HidrawIoctl.GetReportDescriptor,
				hidraw.HidrawIoctl.GetInfo,
				hidraw.HIDIOCGRAWNAME(256),
				hidraw.HIDIOCGRAWPHYS(256),
				hidraw.HIDIOCSFEATURE(9),
				hidraw.HIDIOCGFEATURE(9),
				hidraw.HIDIOCGRAWUNIQ(64),
				hidraw.HIDIOCSINPUT(9),
				hidraw.HIDIOCGINPUT(9),
				hidraw.HIDIOCSOUTPUT(9),
				hidraw.HIDIOCGOUTPUT(9),
				hidraw.HidrawIoctl.Revoke,
			],
			[
				0x80044801, 0x90044802, 0x80084803, 0x81004804, 0x81004805, 0xc0094806, 0xc0094807, 0x80404808, 0xc0094809, 0xc009480a, 0xc009480b,
				0xc009480c, 0x4004480d,
			]
		);
		assert.equal(hidraw.HidrawReportDescriptor.size, 4100);

		const info = new Uint8Array(8);
		ioctl_layout(hidraw.HidrawIoctl.GetInfo)!.answer!.encode({ bustype: 3, vendor: 0x46d, product: 0xc52b }, info);
		assert.deepEqual(info, bytes('03 00 00 00 6d 04 2b c5'));
	});

	test('pointers', () => {
		const memory = make_memory(8192);
		memory.write(16, bytes('02 00 00 00'));
		const argument = gather_ioctl(hidraw.HidrawIoctl.GetReportDescriptor, 16, memory) as Uint8Array;
		assert.equal(argument.byteLength, 4100);

		const layout = ioctl_layout(hidraw.HidrawIoctl.GetReportDescriptor)!;
		assert.equal((layout.argument as { decode(data: Uint8Array): HidrawDescriptorFields }).decode(argument).size, 2);

		memory.bytes.fill(0xff, 20, 30);
		const answer = new Uint8Array(4100);
		const length = layout.answer!.encode({ size: 2, value: bytes('05 01') }, answer);
		scatter_ioctl(hidraw.HidrawIoctl.GetReportDescriptor, 16, answer.subarray(0, length), memory);
		assert.deepEqual(memory.read(16, 8), bytes('02 00 00 00 05 01 ff ff'));

		assert.equal(gather_ioctl(hidraw.HidrawIoctl.Revoke, 0, memory), 0);
		assert.equal((gather_ioctl(hidraw.HIDIOCGFEATURE(5), 16, memory) as Uint8Array).byteLength, 5);
	});
});

suite('Devices', () => {
	test('found at boot', () => {
		const name = '0003:046D:C52B.0001';
		const path = `/sys/devices/platform/webhid/${name}`;
		assert.equal(device_of('/dev/hidraw0'), path);
		assert.deepEqual(fs.readdirSync('/sys/bus/hid/devices'), [name]);
		assert.equal(fs.readlinkSync(path + '/driver'), '../../../../bus/hid/drivers/hid-generic');
		assert.equal(
			fs.readFileSync(path + '/uevent', 'utf8'),
			[
				'DRIVER=hid-generic',
				'HID_ID=0003:0000046D:0000C52B',
				'HID_NAME=Found at boot',
				'HID_PHYS=webhid-0/input0',
				'HID_UNIQ=',
				'MODALIAS=hid:b0003g0001v0000046Dp0000C52B',
				'',
			].join('\n')
		);
		assert.equal(fs.readFileSync(path + '/modalias', 'utf8'), 'hid:b0003g0001v0000046Dp0000C52B\n');
		assert.equal(fs.readFileSync(path + '/country', 'utf8'), '00\n');
		for (const [attribute, value] of Object.entries({ bustype: '0003', vendor: '046d', product: 'c52b', version: '0000' }))
			assert.equal(fs.readFileSync(`${path}/id/${attribute}`, 'utf8'), value + '\n');

		const descriptor = new Uint8Array(fs.readFileSync(path + '/report_descriptor'));
		assert.deepEqual(parse_report_descriptor(descriptor), parse_report_descriptor(numbered));
		assert.match(fs.readFileSync('/proc/devices', 'utf8'), / hidraw\n/);
		assert.equal(at_boot.opens, 0);
	});

	test('without a name', async () => {
		const device = new FakeHIDDevice(plain, 0x12, 0x34, '');
		const path = await plug(device);
		assert.match(fs.readFileSync(device_of(path) + '/uevent', 'utf8'), /^HID_NAME=HID 0012:0034$/m);
		navigator_hid.unplug(device);
	});

	test('a malformed descriptor leaves the device without a driver', async () => {
		const device = new FakeHIDDevice([]);
		navigator_hid.plug_granted(device);
		await wait_for_device_probe();
		const name = fs.readdirSync('/sys/bus/hid/devices').at(-1)!;
		assert.equal(fs.existsSync(`/sys/bus/hid/devices/${name}/driver`), false);
		assert.equal(fs.readFileSync(`/sys/bus/hid/devices/${name}/report_descriptor`).byteLength, 0);
		navigator_hid.unplug(device);
		assert.equal(fs.existsSync(`/sys/bus/hid/devices/${name}`), false);
	});
});

suite('Requesting devices', () => {
	const request = '/sys/devices/platform/webhid/request';

	test('through sysfs', async () => {
		const device = navigator_hid.plug(new FakeHIDDevice(plain, 0x5ac, 0x24f));
		const proc = make_process();
		const fd = await syscall(proc, 'open', request, 1, 0);

		assert.equal(await syscall(proc, 'write', fd, encodeUTF8('\n'), 0), -Errno.EPERM);
		for (const invalid of ['vendor', 'Vendor=1', 'product=1', 'usage=1', 'vendor=xyz', 'vendor=12345', 'serial=1'])
			assert.equal(await syscall(proc, 'write', fd, encodeUTF8(invalid + '\n'), 0), -Errno.EINVAL);

		navigator_hid.gesture = true;
		assert.throws(() => fs.writeFileSync(request, '\n'), { code: 'ENOTSUP' });
		assert.equal(navigator_hid.requests.length, 0);

		const before = fs.readdirSync('/sys/class/hidraw').length;
		const text = 'vendor=05ac product=0x24f usage_page=1 usage=6\nvendor=ffff\n';
		assert.equal(await syscall(proc, 'write', fd, encodeUTF8(text), 0), text.length);
		assert.deepEqual(navigator_hid.requests.pop(), {
			filters: [{ vendorId: 0x5ac, productId: 0x24f, usagePage: 1, usage: 6 }, { vendorId: 0xffff }],
		});
		assert.equal(fs.readdirSync('/sys/class/hidraw').length, before + 1);
		navigator_hid.unplug(device);
	});

	test('through the function', async () => {
		await assert.rejects(request_hid(), { code: 'EPERM' });

		navigator_hid.gesture = navigator_hid.cancel = true;
		await assert.rejects(request_hid(), { code: 'ENODEV' });
		navigator_hid.cancel = false;

		const device = navigator_hid.plug(new FakeHIDDevice(plain, 0x5ac));
		const added: HidDevice[] = [];
		for (let i = 0; i < 2; i++) {
			navigator_hid.gesture = true;
			added.push(...(await request_hid({ filters: [{ vendorId: 0x5ac }] })));
		}
		assert.equal(added.length, 2);
		assert.equal(added[0], added[1]);
		assert.ok(fs.existsSync('/dev/' + added[0].hidraw!.name));
		navigator_hid.unplug(device);
	});
});

suite('hidraw', () => {
	test('opens the device for as long as it has files', async () => {
		const device = new FakeHIDDevice(plain);
		const path = await plug(device);
		const [first, second] = [make_process(), make_process()];

		let resolve = () => {};
		device.delay = new Promise(done => (resolve = done));
		const opening = [first, second].map(proc => syscall(proc, 'open', path, O_RDWR, 0));
		await setImmediate();
		assert.equal(device.state, 'opening');
		resolve();
		const [one, two] = await Promise.all(opening);
		assert.ok(one >= 0 && two >= 0);
		assert.equal(device.opens, 1);

		await syscall(first, 'close', one);
		assert.equal(device.opened, true);
		await syscall(second, 'close', two);
		assert.equal(device.opened, false);
		assert.equal(device.listeners, 0);

		assert.ok((await syscall(first, 'open', path, O_RDWR, 0)) >= 0);
		assert.equal(device.opens, 2);
		first.exit();
		await first.exited;
		assert.equal(device.opened, false);
		navigator_hid.unplug(device);
	});

	test('failing to open', async () => {
		const device = new FakeHIDDevice(plain);
		const path = await plug(device);
		const proc = make_process();

		for (const [name, code] of [
			['NotAllowedError', Errno.EPERM],
			['NetworkError', Errno.EIO],
		] as const) {
			device.failure = new DOMException('Failed to open the device.', name);
			assert.equal(await syscall(proc, 'open', path, O_RDWR, 0), -code);
			assert.equal(device.listeners, 0);
		}

		await device.open();
		assert.equal(await syscall(proc, 'open', path, O_RDWR, 0), -Errno.EBUSY);
		await device.close();
		assert.ok((await syscall(proc, 'open', path, O_RDWR, 0)) >= 0);
		navigator_hid.unplug(device);
	});

	test('numbered reports', async () => {
		const device = new FakeHIDDevice(numbered);
		const path = await plug(device);
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);

		const reading = syscall(proc, 'read', fd, 64, -1);
		await setImmediate();
		device.input(9, 1, 2, 3); // Not in the descriptor
		device.input(1, 0x0f, 10, 20);
		assert.equal(await reading, 4);
		assert.deepEqual(region_of(proc), bytes('01 0f 0a 14'));

		const shared = new Uint8Array(new SharedArrayBuffer(5));
		shared.set([2, 9, 8, 7, 6]);
		assert.equal(await syscall(proc, 'write', fd, shared, -1), 5);
		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HIDIOCSOUTPUT(5), shared), 5);
		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HIDIOCSFEATURE(3), bytes('03 05 06')), 3);
		assert.deepEqual(device.sent, [
			['output', 2, 9, 8, 7, 6],
			['output', 2, 9, 8, 7, 6],
			['feature', 3, 5, 6],
		]);

		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HIDIOCGFEATURE(16), new Uint8Array(16).fill(3, 0, 1)), 3);
		assert.deepEqual(region_of(proc), bytes('03 05 06'));
		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HIDIOCGFEATURE(2), bytes('03 00')), 2);
		assert.deepEqual(region_of(proc), bytes('03 05'));
		navigator_hid.unplug(device);
	});

	test('reports without a number', async () => {
		const device = new FakeHIDDevice(plain);
		const path = await plug(device);
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);

		device.input(0, 2, 0, 4, 0, 0, 0, 0, 0);
		assert.equal(await syscall(proc, 'read', fd, 3, -1), 3);
		assert.deepEqual(region_of(proc), bytes('02 00 04'));
		assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLIN }], 0), 0);

		assert.equal(await syscall(proc, 'write', fd, bytes('00 07'), -1), 2);
		assert.deepEqual(device.sent, [['output', 0, 7]]);

		device.features.set(0, [1, 2, 3]);
		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HIDIOCGFEATURE(3), new Uint8Array(3)), 3);
		assert.deepEqual(region_of(proc), bytes('00 01 02'));
		navigator_hid.unplug(device);
	});

	test('information', async () => {
		const device = new FakeHIDDevice(plain, 0x1234, 0xabcd, 'Keyboard');
		const path = await plug(device);
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);
		const descriptor = new Uint8Array(fs.readFileSync(device_of(path) + '/report_descriptor'));

		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HidrawIoctl.GetReportDescriptorSize, undefined), 0);
		assert.equal(new Int32Array(region_of(proc).buffer)[0], descriptor.byteLength);

		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HidrawIoctl.GetReportDescriptor, bytes('04 00 00 00')), 0);
		assert.deepEqual(region_of(proc), new Uint8Array([4, 0, 0, 0, ...descriptor.subarray(0, 4)]));
		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HidrawIoctl.GetReportDescriptor, { size: 4095 }), 0);
		assert.deepEqual(region_of(proc).subarray(4), descriptor);
		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HidrawIoctl.GetReportDescriptor, { size: 4096 }), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HidrawIoctl.GetReportDescriptor, undefined), -Errno.EFAULT);

		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HidrawIoctl.GetInfo, undefined), 0);
		assert.deepEqual(region_of(proc), bytes('03 00 00 00 34 12 cd ab'));

		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HIDIOCGRAWNAME(256), undefined), 9);
		assert.equal(decodeUTF8(region_of(proc)), 'Keyboard\0');
		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HIDIOCGRAWNAME(3), undefined), 3);
		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HIDIOCGRAWUNIQ(64), undefined), 1);
		await syscall(proc, 'ioctl', fd, hidraw.HIDIOCGRAWPHYS(64), undefined);
		assert.match(decodeUTF8(region_of(proc)), /^webhid-\d+\/input0\0$/);
		navigator_hid.unplug(device);
	});

	test('errors', async () => {
		const device = new FakeHIDDevice(numbered);
		const path = await plug(device);
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);

		assert.equal(await syscall(proc, 'write', fd, bytes('02'), -1), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'write', fd, new Uint8Array(16385), -1), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'write', fd, bytes('00 01'), -1), -Errno.EINVAL);

		for (const [name, code] of [
			['NotAllowedError', Errno.EPERM],
			['NetworkError', Errno.EIO],
			['AbortError', Errno.ENODEV],
		] as const) {
			device.failure = new DOMException('Failed to write the report.', name);
			assert.equal(await syscall(proc, 'write', fd, bytes('02 01'), -1), -code);
		}

		for (const command of [hidraw.HIDIOCGINPUT, hidraw.HIDIOCSINPUT, hidraw.HIDIOCGOUTPUT])
			assert.equal(await syscall(proc, 'ioctl', fd, command(4), new Uint8Array(4)), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HIDIOCGFEATURE(4), undefined), -Errno.EFAULT);
		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HIDIOCGFEATURE(1), bytes('03')), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'ioctl', fd, 0x480e, undefined), -Errno.ENOTTY);
		assert.deepEqual(device.sent, []);
		navigator_hid.unplug(device);
	});

	test('each file has a queue of 63 reports', async () => {
		const device = new FakeHIDDevice(numbered);
		const path = await plug(device);
		const proc = make_process();
		const full = await syscall(proc, 'open', path, O_RDWR | O_NONBLOCK, 0);
		for (let i = 0; i < 70; i++) device.input(1, i, 0, 0);
		const late = await syscall(proc, 'open', path, O_RDWR | O_NONBLOCK, 0);
		device.input(1, 99, 0, 0);

		for (let i = 0; i < 63; i++) {
			assert.equal(await syscall(proc, 'read', full, 64, -1), 4);
			assert.equal(region_of(proc)[1], i);
		}
		assert.equal(await syscall(proc, 'read', full, 64, -1), -Errno.EAGAIN);
		assert.equal(await syscall(proc, 'read', late, 64, -1), 4);
		assert.equal(region_of(proc)[1], 99);
		navigator_hid.unplug(device);
	});

	test('blocked readers each get the report', async () => {
		const device = new FakeHIDDevice(numbered);
		const path = await plug(device);
		const readers = [make_process(), make_process()];
		const reading = readers.map(async proc => syscall(proc, 'read', await syscall(proc, 'open', path, O_RDWR, 0), 64, -1));
		await setImmediate();
		device.input(1, 1, 2, 3);
		assert.deepEqual(await Promise.all(reading), [4, 4]);
		for (const proc of readers) assert.deepEqual(region_of(proc), bytes('01 01 02 03'));
		navigator_hid.unplug(device);
	});

	test('revoking', async () => {
		const device = new FakeHIDDevice(numbered);
		const path = await plug(device);
		const proc = make_process();
		const [revoked, other] = [await syscall(proc, 'open', path, O_RDWR, 0), await syscall(proc, 'open', path, O_RDWR, 0)];

		assert.equal(await syscall(proc, 'ioctl', revoked, hidraw.HidrawIoctl.Revoke, 1), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'ioctl', revoked, hidraw.HidrawIoctl.Revoke, 0), 0);
		assert.equal(await syscall(proc, 'read', revoked, 4, -1), -Errno.ENODEV);
		assert.equal(await syscall(proc, 'write', revoked, bytes('02 01'), -1), -Errno.ENODEV);
		assert.equal(await syscall(proc, 'ioctl', revoked, hidraw.HidrawIoctl.GetInfo, undefined), -Errno.ENODEV);
		await syscall(proc, 'poll', [{ fd: revoked, events: EPOLLOUT }], 0);
		assert.equal(region_of(proc)[0], EPOLLOUT | EPOLLERR | EPOLLHUP);

		device.input(1, 1, 2, 3);
		assert.equal(await syscall(proc, 'read', other, 4, -1), 4);
		navigator_hid.unplug(device);
	});

	test('direct calls', async () => {
		const device = new FakeHIDDevice(numbered);
		const path = await plug(device);

		await fs.promises.writeFile(path, bytes('02 01'));
		assert.deepEqual(device.sent, [['output', 2, 1]]);
		assert.throws(() => fs.writeFileSync(path, bytes('02 01')), { code: 'ENOTSUP' });
		await setImmediate();
		assert.equal(device.sent.length, 1);

		const fd = fs.openSync(path, 'r');
		assert.throws(() => fs.readSync(fd, new Uint8Array(8)), { code: 'EAGAIN' });
		device.input(1, 1, 2, 3);
		assert.equal(fs.readSync(fd, new Uint8Array(8)), 4);
		fs.closeSync(fd);

		navigator_hid.unplug(device);
		assert.equal(fs.existsSync(path), false);
	});
});

suite('Hot plug', () => {
	test('unplugging wakes readers and keeps the number until they are done', async () => {
		const device = new FakeHIDDevice(numbered);
		const path = await plug(device);
		const directory = device_of(path);
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);
		const reading = syscall(proc, 'read', fd, 4, -1);
		await setImmediate();

		navigator_hid.unplug(device);
		assert.equal(await reading, -Errno.EIO);
		assert.equal(fs.existsSync(path), false);
		assert.equal(fs.existsSync(directory), false);
		assert.equal(device.listeners, 0);
		assert.equal(await syscall(proc, 'write', fd, bytes('02 01'), -1), -Errno.ENODEV);
		assert.equal(await syscall(proc, 'ioctl', fd, hidraw.HidrawIoctl.GetInfo, undefined), -Errno.ENODEV);
		await syscall(proc, 'poll', [{ fd, events: EPOLLIN }], 0);
		assert.equal(region_of(proc)[0], EPOLLERR | EPOLLHUP);

		const again = await plug(device);
		assert.notEqual(again, path);
		assert.notEqual(device_of(again), directory);
		navigator_hid.unplug(device);

		await syscall(proc, 'close', fd);
		assert.equal(await plug(device), path);
		navigator_hid.unplug(device);
	});

	test('unplugging while opening', async () => {
		const device = new FakeHIDDevice(numbered);
		const path = await plug(device);
		let resolve = () => {};
		device.delay = new Promise(done => (resolve = done));
		const opening = syscall(make_process(), 'open', path, O_RDWR, 0);
		await setImmediate();
		navigator_hid.unplug(device);
		resolve();
		assert.equal(await opening, -Errno.ENODEV);
		assert.equal(device.opened, false);
		assert.equal(device.listeners, 0);
	});

	test('connecting twice adds one device', async () => {
		const device = new FakeHIDDevice(plain);
		await plug(device);
		const count = fs.readdirSync('/sys/bus/hid/devices').length;
		navigator_hid.plug(device);
		await wait_for_device_probe();
		assert.equal(fs.readdirSync('/sys/bus/hid/devices').length, count);
		navigator_hid.unplug(device);
	});
});

suite('Permission', () => {
	test('a page that may not use the API has no devices', async () => {
		const device = new FakeHIDDevice(plain);
		const path = await plug(device);
		const driver = '/sys/bus/platform/drivers/webhid';

		fs.writeFileSync(driver + '/unbind', 'webhid');
		await wait_for_device_probe();
		assert.equal(fs.existsSync(path), false);
		assert.equal(navigator_hid.listeners, 0);

		navigator_hid.denied = true;
		fs.writeFileSync(driver + '/bind', 'webhid');
		await wait_for_device_probe();
		assert.equal(webhid.state, 'live');
		assert.equal(webhid_device!.driver?.name, 'webhid');
		assert.equal(fs.existsSync(path), false);
		await assert.rejects(request_hid(), { code: 'EPERM', message: /permissions policy/ });

		navigator_hid.denied = false;
		fs.writeFileSync(driver + '/unbind', 'webhid');

		let resolve = () => {};
		navigator_hid.delay = new Promise(done => (resolve = done));
		fs.writeFileSync(driver + '/bind', 'webhid');
		webhid_device!.release_driver();
		resolve();
		await wait_for_device_probe();
		assert.equal(navigator_hid.listeners, 0);
		assert.equal(fs.existsSync(path), false);

		fs.writeFileSync(driver + '/bind', 'webhid');
		await wait_for_device_probe();
		assert.equal(fs.existsSync(path), true);
		navigator_hid.unplug(device);
	});
});

suite('Drivers', () => {
	test('take devices from hid-generic and give them back', async () => {
		const device = new FakeHIDDevice(numbered, 0x9999, 1);
		const path = await plug(device);
		const directory = device_of(path);
		const driver_name = (): string =>
			fs
				.readlinkSync(directory + '/driver')
				.split('/')
				.at(-1)!;
		assert.equal(driver_name(), 'hid-generic');

		const seen: number[] = [];
		const driver = new HidDriver({
			name: 'special',
			id_table: [{ vendor: 0x9999, driver_data: 5 }],
			async probe(device, id) {
				seen.push(id.driver_data!);
				hid_parse(device);
				await hid_hw_start(device, HidConnect.Hidraw);
			},
			report_fixup: (device, descriptor) => (descriptor[3] == 5 && (descriptor[3] = 4), descriptor),
			raw_event: (device, report, data) => (seen.push(report.id, data.byteLength), data[1] != 0),
		});
		driver.register();
		await wait_for_device_probe();
		assert.equal(driver_name(), 'special');
		assert.equal(fs.readFileSync(directory + '/report_descriptor')[3], 4);

		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);
		device.input(1, 0, 0, 0);
		device.input(1, 1, 0, 0);
		assert.equal(await syscall(proc, 'read', fd, 4, -1), 4);
		assert.equal(region_of(proc)[1], 1);
		assert.deepEqual(seen, [5, 1, 4, 1, 4]);

		driver.unregister();
		await wait_for_device_probe();
		assert.equal(driver_name(), 'hid-generic');
		assert.equal(device.opened, false);
		navigator_hid.unplug(device);
	});

	test('new_id', async () => {
		const device = new FakeHIDDevice(numbered, 0x8888, 2);
		const driver = new HidDriver({ name: 'dynamic', id_table: [] });
		driver.register();
		assert.throws(() => fs.writeFileSync('/sys/bus/hid/drivers/dynamic/new_id', '3 8888'), { code: 'EINVAL' });
		fs.writeFileSync('/sys/bus/hid/drivers/dynamic/new_id', '3 8888 2');
		const path = await plug(device);
		assert.match(fs.readlinkSync(device_of(path) + '/driver'), /dynamic$/);
		navigator_hid.unplug(device);
		driver.unregister();
	});

	test('multitouch devices have their own group', async () => {
		const device = new FakeHIDDevice(bytes('05 0d 09 04 a1 01 09 22 a1 02 09 51 15 00 25 0f 75 08 95 01 81 02 c0 c0'));
		const path = await plug(device);
		assert.match(fs.readFileSync(device_of(path) + '/modalias', 'utf8'), new RegExp(`g${HidGroup.Multitouch.toString().padStart(4, '0')}v`));
		navigator_hid.unplug(device);
	});
});

after(async () => {
	const device = new FakeHIDDevice(numbered);
	const path = await plug(device);
	const proc = make_process();
	const fd = await syscall(proc, 'open', path, O_RDWR, 0);
	const reading = syscall(proc, 'read', fd, 4, -1);
	await assert.rejects(hid.dispose(), { code: 'EBUSY' });

	await webhid.dispose();
	assert.equal(await reading, -Errno.EIO);
	assert.equal(device.opened, false);
	assert.equal(device.listeners, 0);
	assert.equal(navigator_hid.listeners, 0);
	assert.equal(webhid_device, undefined);
	assert.equal(fs.existsSync('/sys/devices/platform/webhid'), false);
	assert.deepEqual(fs.readdirSync('/sys/bus/hid/devices'), []);
	await assert.rejects(request_hid(), { code: 'ENODEV' });

	await hid_generic.dispose();
	assert.equal(hid_generic_driver.kobject, undefined);
	await hid.dispose();
	assert.equal(
		char_dev.regions().some(([, name]) => name == 'hidraw'),
		false
	);
});
