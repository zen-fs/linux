// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_RDONLY, O_RDWR } from '@zenfs/core/constants';
import type { Process, UEvent } from '@zenfs/linux';
import {
	EPOLLERR,
	EPOLLHUP,
	EPOLLOUT,
	parse_usb_filters,
	request_usb_device,
	Signal,
	uevent_listeners,
	usb_match_one_id,
	usbcore,
	UsbDriver,
	wait_for_device_probe,
	web_usb,
} from '@zenfs/linux';
import type { IoctlLayout } from '@zenfs/linux/uapi/ioctl';
import { gather_ioctl, ioctl_layout, scatter_ioctl } from '@zenfs/linux/uapi/ioctl';
import * as uapi from '@zenfs/linux/uapi/usb';
import { Errno } from 'kerium';
import { decodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, suite, test } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { boot, make_memory, make_process, region_of, syscall } from './common.ts';
import { FakeUsb, FakeUsbDevice } from './webusb.ts';

const UsbfsUrbType = { Isochronous: 0, Interrupt: 1, Control: 2, Bulk: 3 };

const node = '/dev/bus/usb/001/002';
const sys = '/sys/bus/usb/devices';

let usb: FakeUsb;
let device: FakeUsbDevice;

const provide = (value: unknown): void => void Object.defineProperty(globalThis.navigator, 'usb', { value, configurable: true });

before(boot);
after(() => provide(undefined));

/** Start everything with one device the page can use already */
beforeEach(async () => {
	usb = new FakeUsb();
	device = new FakeUsbDevice();
	usb.granted.push(device);
	provide(usb);
	await usbcore.init();
	await web_usb.init();
	await wait_for_device_probe();
});

afterEach(async () => {
	if (web_usb.state == 'live') await web_usb.dispose();
	if (usbcore.state == 'live') await usbcore.dispose();
});

const read = (path: string): string => fs.readFileSync(path, 'utf8');

/** An ioctl made with a value, and what it answered with */
async function ioctl<Answer>(proc: Process, fd: number, command: number, argument?: unknown): Promise<{ result: number; answer: Answer }> {
	const result = await syscall(proc, 'ioctl', fd, command, argument);
	const { answer } = (ioctl_layout(command) as IoctlLayout) ?? {};
	return { result, answer: (result >= 0 && answer ? answer.decode(region_of(proc)) : undefined) as Answer };
}

async function result_of(proc: Process, fd: number, command: number, argument?: unknown): Promise<number> {
	return (await ioctl(proc, fd, command, argument)).result;
}

async function open(flags: number = O_RDWR, path: string = node) {
	const proc = make_process();
	const fd = await syscall(proc, 'open', path, flags, 0);
	assert.ok(fd >= 0, `open: ${Errno[-fd]}`);
	return { proc, fd };
}

const reap = (proc: Process, fd: number, command = uapi.UsbfsCommand.ReapUrb) => ioctl<uapi.UsbfsReapedUrb>(proc, fd, command);

const vendor_in = { bRequestType: 0xc0, bRequest: 7, wValue: 1, wIndex: 2, wLength: 8, timeout: 1000 };

suite('Interface', () => {
	test('numbers and layouts match Linux', () => {
		// From gcc -m32 with <linux/usbdevice_fs.h>
		const numbers = {
			Control: 0xc0105500,
			Bulk: 0xc0105502,
			ResetEndpoint: 0x80045503,
			SetInterface: 0x80085504,
			SetConfiguration: 0x80045505,
			GetDriver: 0x41045508,
			SubmitUrb: 0x802c550a,
			DiscardUrb: 0x550b,
			ReapUrb: 0x4004550c,
			ReapUrbNoDelay: 0x4004550d,
			DisconnectSignal: 0x8008550e,
			ClaimInterface: 0x8004550f,
			ReleaseInterface: 0x80045510,
			ConnectInfo: 0x40085511,
			Ioctl: 0xc00c5512,
			Reset: 0x5514,
			ClearHalt: 0x80045515,
			Disconnect: 0x5516,
			Connect: 0x5517,
			GetCapabilities: 0x8004551a,
			DisconnectClaim: 0x8108551b,
			DropPrivileges: 0x4004551e,
			GetSpeed: 0x551f,
		};
		for (const [name, number] of Object.entries(numbers)) assert.equal(uapi.UsbfsCommand[name as keyof typeof numbers], number, name);
		assert.equal(uapi.USBDEVFS_CONNINFO_EX(24), 0x80185520);

		const layout = ({ size, fields }: { size: number; fields: readonly { offset: number }[] }) => [size, ...fields.map(({ offset }) => offset)];
		assert.deepEqual(layout(uapi.UsbfsControlTransfer), [16, 0, 1, 2, 4, 6, 8, 12]);
		assert.deepEqual(layout(uapi.UsbfsBulkTransfer), [16, 0, 4, 8, 12]);
		assert.deepEqual(layout(uapi.UsbfsGetDriver), [260, 0, 4]);
		assert.deepEqual(layout(uapi.UsbfsConnectInfo), [8, 0, 4]);
		assert.deepEqual(layout(uapi.UsbfsConnectInfoEx), [24, 0, 4, 8, 12, 16, 17]);
		assert.deepEqual(layout(uapi.UsbfsIsoPacket), [12, 0, 4, 8]);
		assert.deepEqual(layout(uapi.UsbfsUrb), [44, 0, 1, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40]);
		assert.deepEqual(layout(uapi.UsbfsIoctl), [12, 0, 4, 8]);
		assert.deepEqual(layout(uapi.UsbfsDisconnectClaim), [264, 0, 4, 8]);
	});

	test('filters', () => {
		assert.deepEqual(parse_usb_filters('\n'), []);
		assert.deepEqual(parse_usb_filters('idVendor=1d6b,idProduct=0002 bInterfaceClass=ff,serial=A=1\n'), [
			{ vendorId: 0x1d6b, productId: 2 },
			{ classCode: 0xff, serialNumber: 'A=1' },
		]);
		for (const text of ['1d6b', 'idVendor', 'idVendor=xyz', 'toString=1']) assert.throws(() => parse_usb_filters(text), { code: 'EINVAL' });
	});
});

suite('sysfs', () => {
	test('devices, interfaces and endpoints', () => {
		assert.deepEqual(fs.readdirSync(sys).sort(), ['1-0:1.0', '1-1', '1-1:1.0', '1-1:1.1', '1-1:1.2', 'usb1']);
		assert.equal(fs.realpathSync(sys + '/1-1:1.0'), '/sys/devices/platform/webusb/usb1/1-1/1-1:1.0');

		const expected = {
			idVendor: '1209',
			idProduct: '0abc',
			bcdDevice: '0123',
			bDeviceClass: '00',
			manufacturer: 'Maker',
			product: 'Widget',
			version: ' 2.10',
			busnum: '1',
			devnum: '2',
			devpath: '1',
			dev: '189:1',
			bNumInterfaces: ' 3',
			bConfigurationValue: '1',
			bNumConfigurations: '2',
			configuration: 'Main',
		};
		for (const [name, value] of Object.entries(expected)) assert.equal(read(`${sys}/1-1/${name}`), value + '\n', name);
		for (const name of ['serial', 'speed', 'bMaxPower']) assert.equal(fs.existsSync(`${sys}/1-1/${name}`), false, name);

		const intf = sys + '/1-1:1.0';
		assert.equal(read(intf + '/bInterfaceClass'), 'ff\n');
		assert.equal(read(intf + '/bAlternateSetting'), ' 0\n');
		assert.equal(read(intf + '/interface'), 'Data\n');
		assert.equal(read(intf + '/modalias'), 'usb:v1209p0ABCd0123dc00dsc00dp00icFFisc01ip02in00\n');
		assert.equal(read(intf + '/ep_83/type'), 'Interrupt\n');
		assert.equal(read(intf + '/ep_83/direction'), 'in\n');
		assert.equal(read(intf + '/ep_02/wMaxPacketSize'), '0040\n');

		assert.equal(read(sys + '/usb1/idVendor'), '1d6b\n');
		assert.match(read(sys + '/1-1/uevent'), /^DEVNAME=bus\/usb\/001\/002\n.*^PRODUCT=1209\/abc\/123\n/ms);
		assert.equal(
			fs
				.readlinkSync(sys + '/1-0:1.0/driver')
				.split('/')
				.pop(),
			'hub'
		);
		assert.equal(
			fs
				.readlinkSync(sys + '/1-1/driver')
				.split('/')
				.pop(),
			'usb'
		);
	});

	test('configurations can be switched', async () => {
		await fs.promises.writeFile(sys + '/1-1/bConfigurationValue', '2');
		assert.equal(read(sys + '/1-1/bConfigurationValue'), '2\n');
		assert.ok(fs.existsSync(sys + '/1-1:2.0'));
		assert.equal(fs.existsSync(sys + '/1-1:1.0'), false);
		assert.deepEqual(device.log, ['open', 'configuration 2', 'close']);

		await assert.rejects(fs.promises.writeFile(sys + '/1-1/bConfigurationValue', '3'), { code: 'EINVAL' });
		assert.throws(() => fs.writeFileSync(sys + '/1-1/bConfigurationValue', '1'), { code: 'ENOTSUP' });
	});

	test('uevents and hot plugging', () => {
		const events: UEvent[] = [];
		const listener = (event: UEvent) => events.push(event);
		uevent_listeners.add(listener);
		const another = new FakeUsbDevice();
		usb.plug(another);
		usb.plug(another);
		usb.unplug(another);
		uevent_listeners.delete(listener);

		const added = events.find(({ action, path }) => action == 'add' && path.endsWith('/1-2'))!;
		assert.deepEqual(added.env, {
			ACTION: 'add',
			DEVPATH: '/devices/platform/webusb/usb1/1-2',
			SUBSYSTEM: 'usb',
			DEVTYPE: 'usb_device',
			MAJOR: '189',
			MINOR: '2',
			DEVNAME: 'bus/usb/001/003',
			PRODUCT: '1209/abc/123',
			TYPE: '0/0/0',
			BUSNUM: '001',
			DEVNUM: '003',
		});

		const intf = events.find(({ action, path }) => action == 'add' && path.endsWith('/1-2:1.1'))!;
		assert.deepEqual(intf.env, {
			ACTION: 'add',
			DEVPATH: '/devices/platform/webusb/usb1/1-2/1-2:1.1',
			SUBSYSTEM: 'usb',
			DEVTYPE: 'usb_interface',
			PRODUCT: '1209/abc/123',
			TYPE: '0/0/0',
			INTERFACE: '3/1/2',
			MODALIAS: 'usb:v1209p0ABCd0123dc00dsc00dp00ic03isc01ip02in01',
		});

		assert.equal(events.filter(({ action, path }) => action == 'add' && path.endsWith('/1-2')).length, 1);
		assert.ok(events.some(({ action, path }) => action == 'remove' && path.endsWith('/1-2')));
		assert.equal(fs.existsSync('/dev/bus/usb/001/003'), false);
		assert.equal(fs.existsSync(sys + '/1-2'), false);
	});
});

suite('Requesting devices', () => {
	const request = '/sys/devices/platform/webusb/request';

	test('from a function and through sysfs', async () => {
		const wanted = new FakeUsbDevice();
		wanted.vendorId = 0x4321;
		usb.attached.push(device, wanted);
		await assert.rejects(request_usb_device(), { code: 'EPERM' });

		usb.activated = true;
		await fs.promises.writeFile(request, 'idVendor=4321\n');
		assert.equal(read(sys + '/1-2/idVendor'), '4321\n');

		const udev = await request_usb_device([{ vendorId: 0x4321 }]);
		assert.equal(udev.name, '1-2');
		assert.equal((await request_usb_device()).name, '1-1');
		assert.deepEqual(usb.last_filters, [{}]);
		assert.equal(fs.existsSync(sys + '/1-3'), false);
	});

	test('errors', async () => {
		assert.equal(fs.statSync(request).mode & 0o777, 0o200);
		await assert.rejects(fs.promises.writeFile(request, '\n'), { code: 'EPERM' });
		usb.activated = true;
		await assert.rejects(fs.promises.writeFile(request, '\n'), { code: 'ENODEV' });
		await assert.rejects(fs.promises.writeFile(request, 'idProduct=1'), { code: 'EINVAL' });
		await assert.rejects(fs.promises.writeFile(request, 'nonsense'), { code: 'EINVAL' });

		usb.last_filters = undefined;
		assert.throws(() => fs.writeFileSync(request, '\n'), { code: 'ENOTSUP' });
		assert.equal(usb.last_filters, undefined);
	});
});

suite('Modules', () => {
	test('nothing happens without WebUSB', async () => {
		await web_usb.dispose();
		provide(undefined);
		await web_usb.init();
		assert.deepEqual(fs.readdirSync(sys), []);
		assert.equal(fs.existsSync('/sys/devices/platform/webusb'), false);
		await assert.rejects(request_usb_device(), { code: 'ENODEV' });
	});

	test('a page that may not use USB still boots', async () => {
		await web_usb.dispose();
		usb.allowed = false;
		await web_usb.init();
		await wait_for_device_probe();
		assert.deepEqual(fs.readdirSync(sys).sort(), ['1-0:1.0', 'usb1']);
	});

	test('unloading lets go of everything', async () => {
		const { proc, fd } = await open();
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.ClaimInterface, 0), 0);
		await assert.rejects(usbcore.dispose(), { code: 'EBUSY' });
		await web_usb.dispose();

		assert.equal(device.opened, false);
		assert.equal(usb.listeners.connect.size + usb.listeners.disconnect.size, 0);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.ClaimInterface, 0), -Errno.ENODEV);
		assert.equal(fs.existsSync('/dev/bus'), false);
		await usbcore.dispose();
		assert.equal(fs.existsSync('/sys/bus/usb'), false);
		proc.exit();
	});
});

suite('Interface drivers', () => {
	test('are matched, and own the interface', async () => {
		const events: string[] = [];
		const driver = new UsbDriver({
			name: 'widget',
			id_table: [{ idVendor: 1 }, { idVendor: 0x1209, bInterfaceNumber: 2, driver_info: 'yes' }],
			probe: (intf, id) => (events.push(`probe ${intf.name} ${String(id.driver_info)} ${intf.claimed}`), true),
			disconnect: intf => void events.push(`disconnect ${intf.name}`),
			ioctl: (intf, command, data) => new Uint8Array([intf.number, command & 0xff, ...(data ?? [])]),
		});
		driver.register();
		await wait_for_device_probe();
		assert.deepEqual(events, ['probe 1-1:1.2 yes true']);
		assert.deepEqual(device.log, ['open', 'claim 2']);

		const { proc, fd } = await open();
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.ClaimInterface, 2), -Errno.EBUSY);
		const driver_name = await ioctl<uapi.UsbfsGetDriver>(proc, fd, uapi.UsbfsCommand.GetDriver, { interface: 2 });
		assert.equal(driver_name.answer.driver, 'widget');

		const command = 0xc0025501;
		const talked = await ioctl<uapi.UsbfsResult>(proc, fd, uapi.UsbfsCommand.Ioctl, {
			ifno: 2,
			ioctl_code: command,
			data: new Uint8Array([9, 9]),
		});
		assert.deepEqual([...talked.answer.data], [2, 1, 9, 9]);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.Ioctl, { ifno: 0, ioctl_code: command }), -Errno.ENOTTY);

		const claim = (flags: number) => result_of(proc, fd, uapi.UsbfsCommand.DisconnectClaim, { interface: 2, flags, driver: 'widget' });
		assert.equal(await claim(uapi.UsbfsDisconnectClaimFlag.ExceptDriver), -Errno.EBUSY);
		assert.equal(await claim(uapi.UsbfsDisconnectClaimFlag.IfDriver), 0);
		assert.equal(events.at(-1), 'disconnect 1-1:1.2');
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.Ioctl, { ifno: 2, ioctl_code: uapi.UsbfsCommand.Connect }), -Errno.EBUSY);

		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.ReleaseInterface, 2), 0);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.Ioctl, { ifno: 2, ioctl_code: uapi.UsbfsCommand.Connect }), 1);
		assert.equal(events.at(-1), 'probe 1-1:1.2 yes true');
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.Ioctl, { ifno: 2, ioctl_code: uapi.UsbfsCommand.Disconnect }), 0);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.Ioctl, { ifno: 2, ioctl_code: uapi.UsbfsCommand.Disconnect }), -Errno.ENODATA);

		await syscall(proc, 'close', fd);
		assert.equal(device.opened, false);
		driver.unregister();
	});

	test('vendor specific devices need a vendor to match by interface', async () => {
		const odd = new FakeUsbDevice();
		odd.deviceClass = 0xff;
		usb.attached.push(odd);
		usb.activated = true;
		const udev = await request_usb_device();
		const intf = udev.interfaces[0];
		assert.equal(usb_match_one_id(intf, { bInterfaceClass: 0xff }), false);
		assert.equal(usb_match_one_id(intf, { idVendor: 0x1209, bInterfaceClass: 0xff }), true);
		assert.equal(usb_match_one_id(intf, { bcdDevice_lo: 0x124 }), false);
	});
});

suite('usbfs', () => {
	test('reading descriptors', async () => {
		const closed = await open(O_RDONLY);
		assert.equal(device.opened, false);
		assert.equal(await syscall(closed.proc, 'read', closed.fd, 18, -1), 18);
		assert.deepEqual([...region_of(closed.proc)], [18, 1, 0x10, 2, 0, 0, 0, 0, 0x09, 0x12, 0xbc, 0x0a, 0x23, 1, 0, 0, 0, 2]);
		assert.equal(await syscall(closed.proc, 'read', closed.fd, 1000, -1), 9 + 9 * 4 + 7 * 7 + 9 + 9);
		assert.deepEqual([...region_of(closed.proc).subarray(0, 9)], [9, 2, 94, 0, 3, 1, 0, 0x80, 0]);
		assert.deepEqual([...region_of(closed.proc).subarray(18, 25)], [7, 5, 0x81, 2, 64, 0, 0]);
		assert.equal(await syscall(closed.proc, 'read', closed.fd, 1000, -1), 0);
		assert.equal(await result_of(closed.proc, closed.fd, uapi.UsbfsCommand.GetCapabilities), -Errno.EPERM);

		const { proc, fd } = await open();
		assert.equal(await syscall(proc, 'read', fd, 1000, -1), 18 + 12 + 9);
		assert.equal(region_of(proc)[7], 64);
		assert.deepEqual(new Uint8Array(fs.readFileSync(sys + '/1-1/descriptors')), region_of(proc));
		proc.exit();
		closed.proc.exit();
	});

	test('the device is open while a file is', async () => {
		const first = await open();
		const second = await open();
		await syscall(first.proc, 'close', first.fd);
		assert.deepEqual(device.log, ['open']);
		await syscall(second.proc, 'close', second.fd);
		assert.deepEqual(device.log, ['open', 'close']);

		device.open_error = 'SecurityError';
		assert.equal(await syscall(first.proc, 'open', node, O_RDWR, 0), -Errno.EACCES);
		device.open_error = undefined;
		await open();
		assert.equal(device.opened, true);
	});

	test('a device the page has open stays open', async () => {
		await device.open();
		const { proc, fd } = await open();
		await syscall(proc, 'close', fd);
		assert.equal(device.opened, true);
	});

	test('claims', async () => {
		const { proc, fd } = await open();
		const other = await open();
		const claim = (number: number) => result_of(proc, fd, uapi.UsbfsCommand.ClaimInterface, number);

		assert.equal(await claim(1), -Errno.EBUSY);
		assert.equal(fs.existsSync(sys + '/1-1:1.1/driver'), false);
		assert.equal(await claim(7), -Errno.ENOENT);
		assert.equal(await claim(64), -Errno.EINVAL);
		assert.equal(await claim(0), 0);
		assert.equal(await claim(0), 0);
		assert.equal(
			fs
				.readlinkSync(sys + '/1-1:1.0/driver')
				.split('/')
				.pop(),
			'usbfs'
		);
		assert.equal(await result_of(other.proc, other.fd, uapi.UsbfsCommand.ClaimInterface, 0), -Errno.EBUSY);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.SetConfiguration, 2), -Errno.EBUSY);

		await syscall(proc, 'close', fd);
		assert.equal(await result_of(other.proc, other.fd, uapi.UsbfsCommand.ClaimInterface, 0), 0);
		assert.deepEqual(device.log, ['open', 'claim 0', 'release 0', 'claim 0']);
		assert.equal(await result_of(other.proc, other.fd, uapi.UsbfsCommand.ReleaseInterface, 0), 0);

		device.busy = true;
		assert.equal(await result_of(other.proc, other.fd, uapi.UsbfsCommand.ClaimInterface, 0), -Errno.EBUSY);
		device.busy = false;
		assert.equal(await result_of(other.proc, other.fd, uapi.UsbfsCommand.SetConfiguration, 2), 0);
		assert.ok(fs.existsSync(sys + '/1-1:2.0'));
		other.proc.exit();
	});

	test('claiming does not send uevents', async () => {
		const events: string[] = [];
		const listener = ({ action, path }: UEvent) => events.push(`${action} ${path}`);
		uevent_listeners.add(listener);
		const { proc, fd } = await open();
		await result_of(proc, fd, uapi.UsbfsCommand.ClaimInterface, 0);
		await syscall(proc, 'close', fd);
		uevent_listeners.delete(listener);
		assert.deepEqual(events, []);
	});

	test('dropping privileges', async () => {
		const { proc, fd } = await open();
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.DropPrivileges, 1), 0);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.ClaimInterface, 2), -Errno.EACCES);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.ClaimInterface, 0), 0);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.Ioctl, { ifno: 0, ioctl_code: uapi.UsbfsCommand.Disconnect }), -Errno.EACCES);
	});

	test('information', async () => {
		const { proc, fd } = await open();
		assert.equal((await ioctl(proc, fd, uapi.UsbfsCommand.GetCapabilities)).answer, 0x01 | 0x04 | 0x10 | 0x40 | 0x80);
		assert.equal((await ioctl<uapi.UsbfsConnectInfo>(proc, fd, uapi.UsbfsCommand.ConnectInfo)).answer.devnum, 2);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.GetSpeed), 0);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.GetDriver, { interface: 0 }), -Errno.ENODATA);

		const { answer } = await ioctl<Uint8Array>(proc, fd, uapi.USBDEVFS_CONNINFO_EX(24));
		assert.deepEqual([...answer], [24, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0]);
		assert.equal((await ioctl<Uint8Array>(proc, fd, uapi.USBDEVFS_CONNINFO_EX(8))).answer.byteLength, 8);
		assert.equal(await result_of(proc, fd, uapi.USBDEVFS_CONNINFO_EX(2)), -Errno.EINVAL);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.ResetEndpoint, 0x81), -Errno.ENOTTY);
	});

	test('control transfers', async () => {
		const { proc, fd } = await open();
		const { result, answer } = await ioctl<uapi.UsbfsResult>(proc, fd, uapi.UsbfsCommand.Control, vendor_in);
		assert.equal(result, 3);
		assert.deepEqual([...answer.data], [1, 2, 3]);

		const shared = new Uint8Array(new SharedArrayBuffer(2)).fill(5);
		const send = { ...vendor_in, bRequestType: 0x21, wIndex: 0, wLength: 2, data: shared };
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.Control, send), 2);
		assert.ok(device.claimed.has(0));
		assert.equal(device.log.at(-1), 'control out interface 7 [5,5]');

		const control = (changes: object) => result_of(proc, fd, uapi.UsbfsCommand.Control, { ...vendor_in, ...changes });
		assert.equal(await control({ bRequestType: 0xa1, wIndex: 1 }), -Errno.EBUSY);
		assert.equal(await control({ bRequestType: 0x80, bRequest: 6, wValue: 0x300 }), -Errno.EPIPE);
		assert.equal(await control({ bRequestType: 0x00, bRequest: 9, wLength: 0 }), -Errno.EPERM);
		assert.equal(await control({ wLength: 4097 }), -Errno.EINVAL);

		device.stuck = true;
		assert.equal(await control({ timeout: 5 }), -Errno.ETIMEDOUT);
	});

	test('bulk transfers', async () => {
		const { proc, fd } = await open();
		const bulk = (ep: number, len: number, timeout = 0, data?: Uint8Array) =>
			ioctl<uapi.UsbfsResult>(proc, fd, uapi.UsbfsCommand.Bulk, { ep, len, timeout, data });

		assert.equal((await bulk(0x02, 3, 0, new Uint8Array([1, 2, 3]))).result, 3);
		assert.equal(device.log.at(-1), 'out 2 [1,2,3]');
		assert.equal((await bulk(0x02, 3, 0, new Uint8Array(2))).result, -Errno.EFAULT);
		assert.equal((await bulk(0x02, 1, 0, new Uint8Array([0xff]))).result, -Errno.EPIPE);
		assert.equal((await bulk(0x09, 1)).result, -Errno.ENOENT);
		assert.equal((await bulk(0x81, 17 * 1024 * 1024)).result, -Errno.ENOMEM);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.ClearHalt, 0x02), 0);
		assert.equal(device.log.at(-1), 'clear out 2');

		const reading = bulk(0x81, 64);
		await setImmediate();
		device.push(1, [4, 5]);
		assert.deepEqual([...(await reading).answer.data], [4, 5]);
	});

	test('nothing is lost when a transfer times out', async () => {
		const { proc, fd } = await open();
		const bulk = (len: number, timeout = 0) => ioctl<uapi.UsbfsResult>(proc, fd, uapi.UsbfsCommand.Bulk, { ep: 0x81, len, timeout });

		assert.equal((await bulk(128, 5)).result, -Errno.ETIMEDOUT);
		assert.equal(device.pending.length, 1);
		device.push(1, new Uint8Array(100).fill(7));
		await setImmediate();
		assert.equal((await bulk(64)).result, 64);
		assert.equal((await bulk(64)).result, 36);

		// One that was given up on is shorter than the next, which goes on where it ended
		assert.equal((await bulk(64, 5)).result, -Errno.ETIMEDOUT);
		const longer = bulk(192);
		device.push(1, new Uint8Array(64));
		await setImmediate();
		assert.equal(device.pending[0].length, 128);
		device.push(1, [1]);
		assert.equal((await longer).result, 65);

		assert.equal((await bulk(64, 5)).result, -Errno.ETIMEDOUT);
		const small = bulk(10);
		device.push(1, new Uint8Array(20));
		assert.equal((await small).result, -Errno.EOVERFLOW);
	});

	test('direct calls that have to wait', async () => {
		const file = await fs.promises.open(node, 'r+');
		await file.read(new Uint8Array(1), 0, 1, 0);
		assert.ok(device.opened);
		const { log } = device;
		for (const [command, argument] of [
			[uapi.UsbfsCommand.Control, vendor_in],
			[uapi.UsbfsCommand.ClaimInterface, 0],
			[uapi.UsbfsCommand.ReapUrb],
			[uapi.UsbfsCommand.Reset],
		] as const)
			assert.throws(() => (fs.ioctlSync as (...args: unknown[]) => unknown)(node, command, argument), { code: 'ENOTSUP' });
		await setImmediate();
		assert.deepEqual(log, ['open']);
		await file.close();
	});

	test('reset', async () => {
		const { proc, fd } = await open();
		await result_of(proc, fd, uapi.UsbfsCommand.ClaimInterface, 0);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.Reset), 0);
		assert.deepEqual(device.log.slice(-2), ['release 0', 'reset']);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.ClaimInterface, 0), 0);
	});

	test('the root hub', async () => {
		const { proc, fd } = await open(O_RDWR, '/dev/bus/usb/001/001');
		const request = { bRequestType: 0x80, bRequest: 6, wIndex: 0x409, wLength: 255, timeout: 0 };
		const { answer } = await ioctl<uapi.UsbfsResult>(proc, fd, uapi.UsbfsCommand.Control, { ...request, wValue: 0x302 });
		assert.equal(decodeUTF8(answer.data.subarray(2)).replaceAll('\0', ''), 'WebUSB Host Controller');
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.Control, { ...request, wValue: 0x2900 }), -Errno.EPIPE);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.Reset), -Errno.EISDIR);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.ClaimInterface, 0), -Errno.EBUSY);
	});
});

suite('URBs', () => {
	const input = { address: 1, type: UsbfsUrbType.Bulk, endpoint: 0x81, buffer_length: 64, usercontext: 42 };
	const poll = (proc: Process, fd: number, timeout = 0) => syscall(proc, 'poll', [{ fd, events: EPOLLOUT }], timeout);

	test('submit, poll and reap', async () => {
		const { proc, fd } = await open();
		for (const address of [1, 2]) assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.SubmitUrb, { ...input, address }), 0);
		assert.equal(await poll(proc, fd), 0);
		assert.equal((await reap(proc, fd, uapi.UsbfsCommand.ReapUrbNoDelay)).result, -Errno.EAGAIN);

		// Reading descriptors has nothing to do with what is pending
		assert.equal(await syscall(proc, 'read', fd, 18, 0), 18);

		const polling = poll(proc, fd, 1000);
		device.push(1, [1, 2]);
		assert.equal(await polling, 1);
		assert.equal(new Uint16Array(region_of(proc).buffer)[0], EPOLLOUT);
		const { answer } = await reap(proc, fd);
		assert.deepEqual(
			{ ...answer, data: [...answer.data] },
			{ address: 1, status: 0, actual_length: 2, error_count: 0, usercontext: 42, packets: [], data: [1, 2] }
		);

		const reaping = reap(proc, fd);
		await setImmediate();
		device.push(1, [], 'stall');
		const stalled = (await reaping).answer;
		assert.deepEqual([stalled.address, stalled.status], [2, -Errno.EPIPE]);
	});

	test('discarding gives data to the ones that are left', async () => {
		const { proc, fd } = await open();
		for (const address of [1, 2]) await result_of(proc, fd, uapi.UsbfsCommand.SubmitUrb, { ...input, address });
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.DiscardUrb, 1), 0);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.DiscardUrb, 1), -Errno.EINVAL);
		assert.deepEqual((({ address, status }) => [address, status])((await reap(proc, fd)).answer), [1, -Errno.ENOENT]);

		device.push(1, [3]);
		const { answer } = await reap(proc, fd);
		assert.deepEqual([answer.address, ...answer.data], [2, 3]);
	});

	test('flags and what is refused', async () => {
		const { proc, fd } = await open();
		const submit = (request: object) => result_of(proc, fd, uapi.UsbfsCommand.SubmitUrb, request);

		assert.equal(await submit({ ...input, flags: uapi.UsbfsUrbFlag.ShortNotOk }), 0);
		device.push(1, [1]);
		assert.equal((await reap(proc, fd)).answer.status, -Errno.EREMOTEIO);

		const full = { address: 3, type: UsbfsUrbType.Bulk, endpoint: 2, buffer: new Uint8Array(64), flags: uapi.UsbfsUrbFlag.ZeroPacket };
		assert.equal(await submit(full), 0);
		assert.equal((await reap(proc, fd)).answer.actual_length, 64);
		assert.equal(device.log.at(-1), 'out 2 []');

		assert.equal(await submit({ ...input, flags: uapi.UsbfsUrbFlag.BulkContinuation }), -Errno.EINVAL);
		assert.equal(await submit({ ...input, type: 9 }), -Errno.EINVAL);
		assert.equal(await submit({ ...input, type: UsbfsUrbType.Interrupt }), -Errno.EINVAL);
		assert.equal(await submit({ ...input, endpoint: 0x8a }), -Errno.ENOENT);
		assert.equal(await submit({ ...input, endpoint: 0x85 }), -Errno.EBUSY);
		assert.equal(await submit({ address: 1, type: UsbfsUrbType.Control, endpoint: 0, buffer: new Uint8Array(4) }), -Errno.EINVAL);
		assert.equal(await poll(proc, fd), 0);
	});

	test('memory is given back', async () => {
		const { proc, fd } = await open();
		const size = 9 * 1024 * 1024;
		for (let round = 0; round < 3; round++) {
			assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.SubmitUrb, { ...input, buffer_length: size }), 0);
			assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.SubmitUrb, { ...input, buffer_length: size }), -Errno.ENOMEM);
			await result_of(proc, fd, uapi.UsbfsCommand.DiscardUrb, 1);
			await reap(proc, fd);
		}
	});

	test('control and isochronous transfers', async () => {
		const { proc, fd } = await open();
		const setup = new Uint8Array([0xc0, 7, 1, 0, 2, 0, 8, 0]);
		await result_of(proc, fd, uapi.UsbfsCommand.SubmitUrb, {
			address: 1,
			type: UsbfsUrbType.Control,
			endpoint: 0,
			buffer: setup,
			buffer_length: 16,
		});
		assert.deepEqual([...(await reap(proc, fd)).answer.data], [1, 2, 3]);

		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.SetInterface, { interface: 0, altsetting: 9 }), -Errno.EINVAL);
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.SetInterface, { interface: 0, altsetting: 1 }), 0);
		assert.equal(read(sys + '/1-1:1.0/bAlternateSetting'), ' 1\n');
		assert.ok(fs.existsSync(sys + '/1-1:1.0/ep_84'));
		assert.equal(fs.existsSync(sys + '/1-1:1.0/ep_81') || fs.existsSync(sys + '/1-1:1.0/interface'), false);

		const packets = { address: 5, type: UsbfsUrbType.Isochronous, packets: [4, 4], flags: uapi.UsbfsUrbFlag.IsoAsap };
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.SubmitUrb, { ...packets, endpoint: 0x84 }), 0);
		const { answer } = await reap(proc, fd);
		assert.deepEqual([...answer.data], [1, 0, 0, 0, 2, 2, 0, 0]);
		assert.deepEqual(answer.packets, [
			{ actual_length: 1, status: 0 },
			{ actual_length: 2, status: -Errno.EOVERFLOW },
		]);
		assert.deepEqual([answer.status, answer.actual_length, answer.error_count], [0, 3, 1]);

		await result_of(proc, fd, uapi.UsbfsCommand.SubmitUrb, { ...packets, endpoint: 0x04, buffer: new Uint8Array(8).fill(1) });
		assert.equal((await reap(proc, fd)).answer.actual_length, 8);

		await syscall(proc, 'close', fd);
		assert.deepEqual(device.log.slice(-3), ['alternate 0 0', 'release 0', 'close']);
	});

	test('an interface with one setting', async () => {
		const { proc, fd } = await open();
		assert.equal(await result_of(proc, fd, uapi.UsbfsCommand.SetInterface, { interface: 2, altsetting: 0 }), 0);
		assert.equal(device.log.at(-1), 'clear in 6');
	});

	test('closing cancels what is pending', async () => {
		const { proc, fd } = await open();
		await result_of(proc, fd, uapi.UsbfsCommand.SubmitUrb, input);
		const reaping = reap(proc, fd);
		await setImmediate();
		await syscall(proc, 'close', fd);
		assert.equal(device.opened, false);
		assert.ok([0, -Errno.ENODEV].includes((await reaping).result));
	});

	test('two readers', async () => {
		const first = await open();
		await result_of(first.proc, first.fd, uapi.UsbfsCommand.SubmitUrb, input);
		const child = make_process({ parent: first.proc });
		const reaping = [reap(first.proc, first.fd), reap(child, first.fd)];
		await setImmediate();
		device.push(1, [1]);
		assert.equal((await reaping[0]).answer.data[0], 1);

		await result_of(first.proc, first.fd, uapi.UsbfsCommand.SubmitUrb, input);
		device.push(1, [2]);
		assert.equal((await reaping[1]).answer.data[0], 2);

		const other = await open();
		assert.equal((await reap(other.proc, other.fd, uapi.UsbfsCommand.ReapUrbNoDelay)).result, -Errno.EAGAIN);
		child.exit();
	});

	test('a signal does not take a transfer with it', async () => {
		const { proc, fd } = await open();
		proc.catch_signal(Signal.USR1);
		await result_of(proc, fd, uapi.UsbfsCommand.SubmitUrb, input);
		const reaping = reap(proc, fd);
		await setImmediate();
		proc.kill(Signal.USR1);
		assert.equal((await reaping).result, -Errno.EINTR);
		device.push(1, [6]);
		assert.equal((await reap(proc, fd)).answer.data[0], 6);

		const signals: number[] = [];
		proc.sig_action(Signal.USR2, (name, signal) => signals.push(signal));
		await result_of(proc, fd, uapi.UsbfsCommand.SubmitUrb, { ...input, signr: Signal.USR2 });
		device.push(1, [6]);
		await setImmediate();
		assert.deepEqual(signals, [Signal.USR2]);
	});

	test('unplugging', async () => {
		const { proc, fd } = await open();
		const signals: number[] = [];
		proc.sig_action(Signal.USR2, (name, signal) => signals.push(signal));
		await result_of(proc, fd, uapi.UsbfsCommand.DisconnectSignal, { signr: Signal.USR2 });
		for (const address of [1, 2]) await result_of(proc, fd, uapi.UsbfsCommand.SubmitUrb, { ...input, address });

		const reaping = reap(proc, fd);
		const waiting = result_of(proc, fd, uapi.UsbfsCommand.Bulk, { ep: 0x86, len: 64, timeout: 0 });
		await setTimeout(5);
		usb.unplug(device);

		assert.ok((await waiting) < 0);
		assert.ok((await reaping).answer.status < 0);
		assert.deepEqual(signals, [Signal.USR2]);
		assert.equal(await poll(proc, fd), 1);
		assert.equal(new Uint16Array(region_of(proc).buffer)[0], EPOLLOUT | EPOLLHUP | EPOLLERR);
		assert.equal((await reap(proc, fd)).answer.address, 2);
		assert.equal((await reap(proc, fd)).result, -Errno.ENODEV);
		assert.equal((await reap(proc, fd, uapi.UsbfsCommand.ReapUrbNoDelay)).result, -Errno.ENODEV);
		assert.equal(await syscall(proc, 'read', fd, 1, 0), -Errno.ENODEV);
		assert.equal(await syscall(proc, 'close', fd), 0);

		const again = new FakeUsbDevice();
		usb.plug(again);
		assert.equal(read(sys + '/1-1/devnum'), '3\n');
	});

	test('unplugging while a reap waits for nothing', async () => {
		const { proc, fd } = await open();
		const reaping = reap(proc, fd);
		await setImmediate();
		usb.unplug(device);
		assert.equal((await reaping).result, -Errno.ENODEV);
	});
});

suite('Programs with pointers', () => {
	/** What `SYS_ioctl` does for a wasm module */
	async function guest_ioctl(proc: Process, fd: number, command: number, pointer: number, memory: ReturnType<typeof make_memory>) {
		const result = await syscall(proc, 'ioctl', fd, command, structuredClone(gather_ioctl(command, pointer, memory)));
		if (result >= 0) scatter_ioctl(command, pointer, region_of(proc), memory);
		return result;
	}

	const words = (...values: number[]) => new Uint8Array(new Int32Array(values).buffer);

	test('control and bulk', async () => {
		const { proc, fd } = await open();
		const memory = make_memory();
		memory.write(16, new Uint8Array([0xc0, 7, 1, 0, 2, 0, 8, 0]));
		memory.write(24, words(1000, 100));
		assert.equal(await guest_ioctl(proc, fd, uapi.UsbfsCommand.Control, 16, memory), 3);
		assert.deepEqual([...memory.read(100, 4)], [1, 2, 3, 0]);

		memory.write(32, words(0x02, 3, 0, 100));
		assert.equal(await guest_ioctl(proc, fd, uapi.UsbfsCommand.Bulk, 32, memory), 3);
		assert.equal(device.log.at(-1), 'out 2 [1,2,3]');
	});

	test('URBs', async () => {
		const { proc, fd } = await open();
		const memory = make_memory();
		const urb = 64;
		memory.write(urb, new Uint8Array([UsbfsUrbType.Bulk, 0x81]));
		memory.write(urb + 4, words(-1, 0, 200, 64, -1, 0, 0, -1, 0, 77));
		assert.equal(await guest_ioctl(proc, fd, uapi.UsbfsCommand.SubmitUrb, urb, memory), 0);
		device.push(1, [8, 9]);
		assert.equal(await guest_ioctl(proc, fd, uapi.UsbfsCommand.ReapUrb, 16, memory), 0);
		assert.deepEqual([...memory.read(16, 4)], [...words(urb)]);
		assert.deepEqual([...memory.read(200, 3)], [8, 9, 0]);
		assert.deepEqual(memory.read(urb + 4, 40), words(0, 0, 200, 64, 2, 0, 0, 0, 0, 77));

		assert.equal(await guest_ioctl(proc, fd, uapi.UsbfsCommand.SubmitUrb, urb, memory), 0);
		assert.equal(await guest_ioctl(proc, fd, uapi.UsbfsCommand.DiscardUrb, urb, memory), 0);
		assert.equal(await guest_ioctl(proc, fd, uapi.UsbfsCommand.ReapUrbNoDelay, 16, memory), 0);
		assert.deepEqual(memory.read(urb + 4, 4), words(-Errno.ENOENT));
	});

	test('isochronous and control URBs', async () => {
		const { proc, fd } = await open();
		await result_of(proc, fd, uapi.UsbfsCommand.SetInterface, { interface: 0, altsetting: 1 });
		const memory = make_memory();
		memory.write(64, new Uint8Array([UsbfsUrbType.Isochronous, 0x84]));
		memory.write(68, words(0, 0, 200, 8, 0, 0, 2, 0, 0, 0, 4, -1, -1, 4, -1, -1));
		assert.equal(await guest_ioctl(proc, fd, uapi.UsbfsCommand.SubmitUrb, 64, memory), 0);
		assert.equal(await guest_ioctl(proc, fd, uapi.UsbfsCommand.ReapUrb, 16, memory), 0);
		assert.deepEqual(memory.read(108, 24), words(4, 1, 0, 4, 2, -Errno.EOVERFLOW));
		assert.deepEqual([...memory.read(200, 8)], [1, 0, 0, 0, 2, 2, 0, 0]);

		memory.write(64, new Uint8Array([UsbfsUrbType.Control, 0]));
		memory.write(68, words(0, 0, 300, 16, 0, 0, 0, 0, 0, 0));
		memory.write(300, new Uint8Array([0xc0, 7, 1, 0, 2, 0, 8, 0]));
		assert.equal(await guest_ioctl(proc, fd, uapi.UsbfsCommand.SubmitUrb, 64, memory), 0);
		assert.equal(await guest_ioctl(proc, fd, uapi.UsbfsCommand.ReapUrb, 16, memory), 0);
		assert.deepEqual([...memory.read(300, 12)], [0xc0, 7, 1, 0, 2, 0, 8, 0, 1, 2, 3, 0]);
	});
});
