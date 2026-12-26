// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import type { Process } from '@zenfs/linux';
import {
	bluetooth,
	EPOLLERR,
	EPOLLHUP,
	EPOLLIN,
	EPOLLOUT,
	find_module,
	processes,
	request_bluetooth_device,
	Signal,
	TtyIoctl,
	wait_for_device_probe,
	web_bluetooth,
} from '@zenfs/linux';
import * as abi from '@zenfs/linux/uapi/bluetooth';
import { AddressFamily, ShutdownMode, SocketFlag, SocketOption, SocketType, SOL_SOCKET } from '@zenfs/linux/uapi/socket';
import { Errno } from 'kerium';
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, suite, test } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { boot, make_process, region_of, syscall } from './common.ts';
import type { FakeCharacteristic, FakeService } from './web_bluetooth.ts';
import { FakeBluetooth, FakePeripheral, install_bluetooth, uuid } from './web_bluetooth.ts';

const custom = '12345678-1234-5678-1234-56789abcdef0';

const measurement: FakeCharacteristic = {
	uuid: uuid(0x2a37),
	properties: ['notify'],
	value: [],
	descriptors: [
		{ uuid: uuid(0x2902), value: [0, 0] },
		{ uuid: uuid(0x2901), value: [104, 105] },
	],
};
const control: FakeCharacteristic = { uuid: uuid(0x2a39), properties: ['read', 'write', 'indicate'], value: [1, 2, 3] };
const long: FakeCharacteristic = { uuid: custom, properties: ['read', 'write', 'writeWithoutResponse'], value: [] };
const battery: FakeCharacteristic = { uuid: uuid(0x2a19), properties: ['read', 'notify'], value: [99] };

const included: FakeService = { uuid: uuid(0x180a), secondary: true, characteristics: [] };
const heart_rate: FakeService = { uuid: uuid(0x180d), includes: [included], characteristics: [measurement, control, long] };
const battery_service: FakeService = { uuid: uuid(0x180f), characteristics: [battery] };
const keyboard: FakeService = { uuid: uuid(0x1812), characteristics: [] };

const web = new FakeBluetooth();
const monitor = new FakePeripheral('R2QKs0+fFBbOWMbO3Rn5Xw==', 'Heart\nmonitor', [heart_rate, battery_service, keyboard]);
const other = new FakePeripheral('other', undefined, [battery_service]);
web.grant([monitor], [0x180d, 0x180f, 0x1812]);

const platform = '/sys/devices/platform/webbluetooth';
const hci0 = `${platform}/bluetooth/hci0`;

const address = 'ee:1b:7a:9c:7d:a8';

before(async () => {
	await boot();
	await bluetooth.init();
	install_bluetooth(web);
	await web_bluetooth.init();
	await wait_for_device_probe();
});

beforeEach(() => {
	monitor.log.length = 0;
	monitor.in_range = true;
	control.value = [1, 2, 3];
	long.value = Array.from({ length: 100 }, (_, i) => i);
});

const l2cap = (proc: Process, flags: number = 0): Promise<number> =>
	syscall(proc, 'socket', AddressFamily.Bluetooth, SocketType.SequentialPacket | flags, abi.BluetoothProtocol.L2cap);

const att = (to: string = address, type: number = abi.BluetoothAddressType.LeRandom): Uint8Array =>
	abi.sockaddr_l2({ address: to, type, cid: abi.L2CAP_CID_ATT });

async function bound(proc: Process, flags: number = 0): Promise<number> {
	const fd = await l2cap(proc, flags);
	assert.equal(await syscall(proc, 'bind', fd, att(abi.BDADDR_ANY)), 0);
	return fd;
}

async function connected(proc: Process): Promise<number> {
	const fd = await bound(proc);
	assert.equal(await syscall(proc, 'connect', fd, att()), 0);
	return fd;
}

async function receive(proc: Process, fd: number): Promise<number[]> {
	const length = await syscall(proc, 'read', fd, 1000, -1);
	assert.ok(length >= 0, `read failed with ${Errno[-length]}`);
	return [...region_of(proc)];
}

/** Send a request and wait for what comes back */
async function ask(proc: Process, fd: number, ...request: number[]): Promise<number[]> {
	assert.equal(await syscall(proc, 'write', fd, Uint8Array.from(request), -1), request.length);
	return await receive(proc, fd);
}

const u16 = (value: number): [number, number] => [value & 0xff, value >> 8];
const uuid_bytes = [...custom.replaceAll('-', '').match(/../g)!].map(byte => parseInt(byte, 16)).reverse();
const error = (request: number, handle: number, code: number): number[] => [1, request, ...u16(handle), code];

async function socket_error(proc: Process, fd: number): Promise<number> {
	assert.equal(await syscall(proc, 'getsockopt', fd, SOL_SOCKET, SocketOption.Error, 4), 0);
	return new Int32Array(region_of(proc).buffer)[0];
}

test('structures have the same layout as on Linux', () => {
	assert.equal(abi.SockaddrL2.size, 14);
	assert.equal(abi.L2capOptions.size, 12);
	assert.equal(abi.L2capConninfo.size, 6);
	assert.equal(abi.BtSecurity.size, 3);
	const bytes = abi.sockaddr_l2({ psm: 0x0102, address: 'c0:01:02:03:04:05', cid: 0x0304, type: 2 });
	assert.deepEqual([...bytes], [31, 0, 2, 1, 5, 4, 3, 2, 1, 0xc0, 4, 3, 2, 0]);
	assert.deepEqual(abi.read_sockaddr_l2(bytes), { psm: 0x0102, address: 'c0:01:02:03:04:05', cid: 0x0304, type: 2 });
});

suite('sysfs', () => {
	test('the controller', () => {
		assert.equal(fs.readlinkSync('/sys/class/bluetooth/hci0'), '../../devices/platform/webbluetooth/bluetooth/hci0');
		assert.equal(fs.existsSync('/sys/module/bluetooth/holders/webbluetooth'), true);
		assert.equal(fs.existsSync(platform + '/devices'), false);
		fs.writeFileSync(hci0 + '/reset', '1');
	});

	test('a connection', async () => {
		const proc = make_process();
		const fd = await connected(proc);
		assert.equal(fs.existsSync(hci0 + '/hci0:1'), true);
		assert.equal(fs.readlinkSync(hci0 + '/hci0:1/device'), '..');
		assert.equal(await syscall(proc, 'getsockopt', fd, abi.BluetoothLevel.L2cap, abi.L2capOption.ConnectionInfo, 6), 0);
		assert.equal(region_of(proc)[0], 1);
		await syscall(proc, 'close', fd);
		assert.equal(fs.existsSync(hci0 + '/hci0:1'), false);
		assert.deepEqual(monitor.log, ['connect', 'disconnect']);
	});
});

suite('Requesting a device', () => {
	const request = platform + '/request';

	test('fails without a gesture or a choice', async () => {
		await assert.rejects(fs.promises.writeFile(request, '180f\n'), { code: 'EPERM' });
		web.gesture = true;
		await assert.rejects(fs.promises.writeFile(request, '180f\n'), { code: 'ENODEV' });
		assert.throws(() => fs.writeFileSync(request, '180f'), { code: 'ENOTSUP' });
		web.gesture = true;
		await assert.rejects(fs.promises.writeFile(request, 'not a uuid'), { code: 'EINVAL' });
		web.gesture = false;
	});

	test('adds each device once', async () => {
		web.choice = other;
		web.gesture = true;
		await fs.promises.writeFile(request, `180d ${custom.toUpperCase()} optional=180f\n`);
		assert.deepEqual(web.last_request, {
			filters: [{ services: [0x180d] }, { services: [custom] }],
			optionalServices: [0x180f],
		});
		web.gesture = true;
		await fs.promises.writeFile(request, '\n');
		assert.deepEqual(web.last_request, { acceptAllDevices: true, optionalServices: [] });
		web.gesture = true;
		const peer = await request_bluetooth_device({ acceptAllDevices: true });
		assert.equal(parseInt(peer.address, 16) >> 6, 3);
		web.gesture = true;
		assert.equal((await request_bluetooth_device({ acceptAllDevices: true })).address, peer.address);
	});
});

suite('L2CAP sockets', () => {
	test('what is not supported', async () => {
		const proc = make_process();
		assert.equal(await syscall(proc, 'socket', AddressFamily.Bluetooth, SocketType.Stream, abi.BluetoothProtocol.L2cap), -Errno.ESOCKTNOSUPPORT);
		assert.equal(
			await syscall(proc, 'socket', AddressFamily.Bluetooth, SocketType.SequentialPacket, abi.BluetoothProtocol.Rfcomm),
			-Errno.EPROTONOSUPPORT
		);
		assert.equal(await syscall(proc, 'socket', AddressFamily.Bluetooth, SocketType.SequentialPacket, 9), -Errno.EINVAL);
	});

	test('bind', async () => {
		const proc = make_process();
		const fd = await l2cap(proc);
		const bind = (fields: Partial<abi.L2capAddress>) => syscall(proc, 'bind', fd, abi.sockaddr_l2(fields));
		assert.equal(await syscall(proc, 'bind', fd, new Uint8Array(1)), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'bind', fd, new Uint8Array(14)), -Errno.EINVAL);
		assert.equal(await bind({ cid: 4, psm: 0x80 }), -Errno.EINVAL);
		assert.equal(await bind({ cid: 5, type: 2 }), -Errno.EINVAL);
		assert.equal(await bind({ cid: 4, type: 3 as number }), -Errno.EINVAL);
		assert.equal(await bind({ psm: 0x100, type: 2 }), -Errno.EINVAL);
		proc.caps.effective = 0n;
		assert.equal(await bind({ psm: 0x25, type: 2 }), -Errno.EACCES);
		assert.equal(await bind({ psm: 0x81, type: 2 }), 0);
		assert.equal(await bind({ psm: 0x82, type: 2 }), -Errno.EBADFD);
		assert.equal(await syscall(proc, 'bind', await l2cap(proc), abi.sockaddr_l2({ psm: 0x81, type: 1 })), -Errno.EADDRINUSE);
	});

	test('addresses that can not be connected to', async () => {
		const proc = make_process();
		const unbound = await l2cap(proc);
		assert.equal(await syscall(proc, 'connect', unbound, att()), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'connect', unbound, abi.sockaddr_l2({ address, type: 2, psm: 0x80 })), -Errno.ECONNREFUSED);
		assert.equal(await syscall(proc, 'connect', unbound, abi.sockaddr_l2({ address, psm: 0x1001 })), -Errno.ENOTSUP);

		assert.equal(await syscall(proc, 'connect', await bound(proc), att(abi.BDADDR_ANY)), -Errno.EHOSTUNREACH);
		assert.equal(await syscall(proc, 'connect', await bound(proc), att('c0:00:00:00:00:01')), -Errno.EHOSTDOWN);
		assert.equal(await syscall(proc, 'connect', await bound(proc), att(address, abi.BluetoothAddressType.LePublic)), -Errno.EHOSTDOWN);

		const elsewhere = await l2cap(proc);
		await syscall(proc, 'bind', elsewhere, att('00:00:00:00:00:01'));
		assert.equal(await syscall(proc, 'connect', elsewhere, att()), -Errno.EHOSTUNREACH);
	});

	test('names', async () => {
		const proc = make_process();
		const fd = await bound(proc);
		assert.equal(await syscall(proc, 'getpeername', fd), -Errno.ENOTCONN);
		await syscall(proc, 'connect', fd, att());
		assert.equal(await syscall(proc, 'getpeername', fd), 0);
		assert.deepEqual(region_of(proc), att());
		assert.equal(await syscall(proc, 'getsockname', fd), 0);
		assert.deepEqual(region_of(proc), att(abi.BDADDR_ANY));
		proc.exit();
	});

	test('one connection at a time', async () => {
		const proc = make_process();
		const fd = await connected(proc);
		assert.equal(await syscall(proc, 'connect', fd, att()), -Errno.EISCONN);
		assert.equal(await syscall(proc, 'connect', await bound(proc), att()), -Errno.EBUSY);
		await syscall(proc, 'close', fd);
		await syscall(proc, 'close', await connected(proc));
		assert.deepEqual(monitor.log, ['connect', 'disconnect', 'connect', 'disconnect']);
	});

	test('a device that is out of range', async () => {
		monitor.in_range = false;
		const proc = make_process();
		const fd = await bound(proc);
		assert.equal(await syscall(proc, 'connect', fd, att()), -Errno.EHOSTDOWN);
		assert.equal(await syscall(proc, 'connect', fd, att()), -Errno.EINVAL);
	});

	test('nonblocking', async () => {
		const proc = make_process();
		const fd = await bound(proc, SocketFlag.NonBlocking);
		assert.equal(await syscall(proc, 'connect', fd, att()), -Errno.EINPROGRESS);
		assert.equal(await syscall(proc, 'write', fd, new Uint8Array(1), -1), -Errno.ENOTCONN);
		assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLOUT }], 0), 0);
		assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLOUT }], -1), 1);
		assert.equal(await socket_error(proc, fd), 0);
		assert.equal(await syscall(proc, 'read', fd, 10, -1), -Errno.EAGAIN);
		await syscall(proc, 'close', fd);

		monitor.in_range = false;
		const failing = await bound(proc, SocketFlag.NonBlocking);
		await syscall(proc, 'connect', failing, att());
		assert.equal(await syscall(proc, 'poll', [{ fd: failing, events: EPOLLOUT }], -1), 1);
		assert.equal(region_of(proc)[0] & (EPOLLERR | EPOLLHUP), EPOLLERR | EPOLLHUP);
		assert.equal(await socket_error(proc, failing), Errno.EHOSTDOWN);
		assert.equal(await socket_error(proc, failing), 0);
	});

	test('a connection that takes too long, is interrupted or is given up on', async () => {
		const gate = Promise.withResolvers<void>();
		monitor.gate = gate.promise;

		const proc = make_process();
		const slow = await bound(proc);
		await syscall(proc, 'setsockopt', slow, SOL_SOCKET, SocketOption.SendTimeoutOld, new Uint8Array(new BigInt64Array([0n, 20_000n]).buffer));
		assert.equal(await syscall(proc, 'connect', slow, att()), -Errno.ECONNREFUSED);

		proc.catch_signal(Signal.USR1);
		const fd = await bound(proc);
		const connecting = syscall(proc, 'connect', fd, att());
		await setImmediate();
		proc.kill(Signal.USR1);
		assert.equal(await connecting, -Errno.EINTR);
		await syscall(proc, 'close', fd);

		const next = await bound(proc);
		const again = syscall(proc, 'connect', next, att());
		gate.resolve();
		delete monitor.gate;
		assert.equal(await again, 0);
		assert.deepEqual(monitor.log, ['connect']);
		proc.exit();
	});

	test('listening waits forever', async () => {
		const proc = make_process();
		assert.equal(await syscall(proc, 'listen', await l2cap(proc), 1), -Errno.EBADFD);
		const fd = await bound(proc);
		assert.equal(await syscall(proc, 'listen', fd, 1), 0);
		const accepting = syscall(proc, 'accept', fd, 0);
		await setImmediate();
		await syscall(proc, 'shutdown', fd, ShutdownMode.ReadWrite);
		assert.equal(await accepting, -Errno.EBADFD);
	});

	test('options', async () => {
		const proc = make_process();
		const fd = await bound(proc);
		const set = (option: number, ...value: number[]) =>
			syscall(proc, 'setsockopt', fd, abi.BluetoothLevel.Bluetooth, option, Uint8Array.from(value));
		const get = async (option: number, level: number = abi.BluetoothLevel.Bluetooth) => {
			const result = await syscall(proc, 'getsockopt', fd, level, option, 100);
			return result < 0 ? result : [...region_of(proc)];
		};

		assert.deepEqual(await get(abi.BluetoothOption.Security), [abi.BluetoothSecurity.Low, 0, 0]);
		assert.equal(await set(abi.BluetoothOption.Security, abi.BluetoothSecurity.Low, 0), 0);
		assert.equal(await set(abi.BluetoothOption.Security, abi.BluetoothSecurity.Low, 0, 0), 0);
		assert.equal(await set(abi.BluetoothOption.Security, abi.BluetoothSecurity.Low, 0, 3), -Errno.EINVAL);
		assert.equal(await set(abi.BluetoothOption.Security, abi.BluetoothSecurity.Low, 0, 0, 1), -Errno.E2BIG);
		assert.equal(await set(abi.BluetoothOption.Security, abi.BluetoothSecurity.Low), -Errno.EINVAL);
		assert.equal(await set(abi.BluetoothOption.Security, abi.BluetoothSecurity.Medium, 0), -Errno.EINVAL);

		assert.equal(await get(abi.BluetoothOption.SendMtu), -Errno.ENOTCONN);
		assert.deepEqual(await get(abi.BluetoothOption.ReceiveMtu), u16(672));
		assert.equal(await set(abi.BluetoothOption.ReceiveMtu, ...u16(517)), 0);
		assert.equal(await set(abi.BluetoothOption.SendMtu, 5, 0), 0);
		assert.equal(await syscall(proc, 'connect', fd, att()), 0);
		assert.deepEqual(await get(abi.BluetoothOption.SendMtu), [5, 0]);
		assert.equal(await set(abi.BluetoothOption.SendMtu, 9, 0), -Errno.EISCONN);
		assert.equal(await syscall(proc, 'write', fd, new Uint8Array(6), -1), -Errno.EMSGSIZE);
		assert.deepEqual(await get(abi.L2capOption.Options, abi.BluetoothLevel.L2cap), [5, 0, ...u16(517), 0xff, 0xff, 0, 1, 3, 0, 63, 0]);
		assert.equal(await get(99), -Errno.ENOPROTOOPT);
		assert.equal(await set(99, 0), -Errno.ENOPROTOOPT);
		proc.exit();
	});
});

suite('Discovery', () => {
	let proc: Process, fd: number;
	before(async () => {
		proc = make_process();
		fd = await connected(proc);
	});
	after(() => proc.exit());

	// 1 heart rate, 2 include, 3-6 measurement, 7-9 control (with a made up descriptor), 10-11 custom, 12 battery, 13-15 level, 16 secondary
	test('services', async () => {
		assert.deepEqual(await ask(proc, fd, 0x10, 1, 0, 0xff, 0xff, 0, 0x28), [0x11, 6, 1, 0, 11, 0, 0x0d, 0x18, 12, 0, 15, 0, 0x0f, 0x18]);
		assert.deepEqual(await ask(proc, fd, 0x10, 16, 0, 0xff, 0xff, 0, 0x28), error(0x10, 16, 0x0a));
		assert.deepEqual(await ask(proc, fd, 0x10, 1, 0, 0xff, 0xff, 1, 0x28), [0x11, 6, 16, 0, 16, 0, 0x0a, 0x18]);
		assert.deepEqual(await ask(proc, fd, 0x10, 1, 0, 0xff, 0xff, 3, 0x28), error(0x10, 1, 0x10));
		assert.deepEqual(await ask(proc, fd, 0x06, 1, 0, 0xff, 0xff, 0, 0x28, 0x0f, 0x18), [0x07, 12, 0, 15, 0]);
		assert.deepEqual(await ask(proc, fd, 0x06, 1, 0, 0xff, 0xff, 0, 0x28, 0x12, 0x18), error(0x06, 1, 0x0a));
	});

	test('includes and characteristics', async () => {
		assert.deepEqual(await ask(proc, fd, 0x08, 1, 0, 11, 0, 2, 0x28), [0x09, 8, 2, 0, 16, 0, 16, 0, 0x0a, 0x18]);
		assert.deepEqual(await ask(proc, fd, 0x08, 1, 0, 11, 0, 3, 0x28), [
			...[0x09, 7],
			...[3, 0, 0x10, 4, 0, 0x37, 0x2a],
			...[7, 0, 0x2a, 8, 0, 0x39, 0x2a],
		]);
		assert.deepEqual(await ask(proc, fd, 0x08, 8, 0, 11, 0, 3, 0x28), [0x09, 21, 10, 0, 0x0e, 11, 0, ...uuid_bytes]);
	});

	test('information', async () => {
		assert.deepEqual(await ask(proc, fd, 0x04, 4, 0, 6, 0), [0x05, 1, 4, 0, 0x37, 0x2a, 5, 0, 2, 0x29, 6, 0, 1, 0x29]);
		assert.deepEqual(await ask(proc, fd, 0x04, 11, 0, 12, 0), [0x05, 2, 11, 0, ...uuid_bytes]);
		assert.deepEqual(await ask(proc, fd, 0x04, 17, 0, 20, 0), error(0x04, 17, 0x0a));
		assert.deepEqual(await ask(proc, fd, 0x04, 0, 0, 20, 0), error(0x04, 0, 1));
		assert.deepEqual(await ask(proc, fd, 0x04, 9, 0, 8, 0), error(0x04, 9, 1));
	});

	test('requests that are wrong', async () => {
		assert.deepEqual(await ask(proc, fd, 0x04, 1, 0), error(0x04, 0, 4));
		assert.deepEqual(await ask(proc, fd, 0x20, 1, 0, 2, 0), error(0x20, 0, 6));
		// Neither of these gets an answer
		await syscall(proc, 'write', fd, Uint8Array.of(0xd2, 1, 0), -1);
		await syscall(proc, 'write', fd, Uint8Array.of(0x1b, 1, 0), -1);
		assert.deepEqual(await ask(proc, fd, 0x0a, 99, 0), error(0x0a, 99, 1));
	});
});

suite('Values', () => {
	let proc: Process, fd: number;
	beforeEach(async () => {
		proc = make_process();
		fd = await connected(proc);
		monitor.log.length = 0;
	});
	afterEach(() => proc.exit());

	test('reading', async () => {
		assert.deepEqual(await ask(proc, fd, 0x0a, 8, 0), [0x0b, 1, 2, 3]);
		assert.deepEqual(await ask(proc, fd, 0x0a, 6, 0), [0x0b, 104, 105]);
		assert.deepEqual(await ask(proc, fd, 0x0a, 1, 0), [0x0b, 0x0d, 0x18]);
		assert.deepEqual(await ask(proc, fd, 0x0a, 4, 0), error(0x0a, 4, 2));
		assert.deepEqual(await ask(proc, fd, 0x08, 1, 0, 0xff, 0xff, 0x19, 0x2a), [0x09, 3, 14, 0, 99]);
		assert.deepEqual(await ask(proc, fd, 0x0e, 8, 0, 14, 0), [0x0f, 1, 2, 3, 99]);
		assert.deepEqual(await ask(proc, fd, 0x0e, 8, 0, 4, 0), error(0x0e, 4, 2));
		assert.deepEqual(await ask(proc, fd, 0x0e, 8, 0, 77, 0), error(0x0e, 77, 1));
		assert.deepEqual(monitor.log, ['read 2a39', 'read 2901', 'read 2a19', 'read 2a39', 'read 2a19', 'read 2a39']);
	});

	test('reading a long value takes one read of the device', async () => {
		const parts = [(await ask(proc, fd, 0x0a, 11, 0)).slice(1)];
		while (parts.at(-1)!.length == 22) {
			parts.push((await ask(proc, fd, 0x0c, 11, 0, ...u16(parts.flat().length))).slice(1));
		}
		assert.deepEqual(parts.flat(), long.value);
		assert.deepEqual(await ask(proc, fd, 0x0c, 11, 0, 100, 0), [0x0d]);
		assert.deepEqual(await ask(proc, fd, 0x0c, 11, 0, 101, 0), error(0x0c, 11, 7));
		assert.deepEqual(monitor.log, ['read 5678']);

		assert.deepEqual(await ask(proc, fd, 0x02, ...u16(200)), [0x03, ...u16(517)]);
		assert.deepEqual(await ask(proc, fd, 0x0a, 11, 0), [0x0b, ...long.value]);
	});

	test('writing', async () => {
		assert.deepEqual(await ask(proc, fd, 0x12, 8, 0, 9, 8), [0x13]);
		assert.deepEqual(control.value, [9, 8]);
		assert.deepEqual(await ask(proc, fd, 0x12, 14, 0, 9), error(0x12, 14, 3));
		assert.deepEqual(await ask(proc, fd, 0x12, 1, 0, 9), error(0x12, 1, 3));
		assert.deepEqual(await ask(proc, fd, 0x12, 6, 0, 65), [0x13]);
		assert.deepEqual(measurement.descriptors![1].value, [65]);
		measurement.descriptors![1].value = [104, 105];

		// The second of these isn't allowed, which nobody is told about
		await syscall(proc, 'write', fd, Uint8Array.of(0x52, 11, 0, 7), -1);
		await syscall(proc, 'write', fd, Uint8Array.of(0x52, 8, 0, 7), -1);
		assert.deepEqual(await ask(proc, fd, 0x0a, 11, 0), [0x0b, 7]);
		assert.deepEqual(control.value, [9, 8]);
		assert.deepEqual(monitor.log, ['write 2a39', 'write 2901', 'command 5678', 'read 5678']);
	});

	test('preparing writes', async () => {
		assert.deepEqual(await ask(proc, fd, 0x16, 11, 0, 0, 0, 1, 2), [0x17, 11, 0, 0, 0, 1, 2]);
		assert.deepEqual(await ask(proc, fd, 0x16, 8, 0, 0, 0, 5), [0x17, 8, 0, 0, 0, 5]);
		assert.deepEqual(await ask(proc, fd, 0x16, 11, 0, 2, 0, 3), [0x17, 11, 0, 2, 0, 3]);
		assert.deepEqual(monitor.log, []);
		assert.deepEqual(await ask(proc, fd, 0x18, 1), [0x19]);
		assert.deepEqual([long.value, control.value], [[1, 2, 3], [5]]);

		await ask(proc, fd, 0x16, 11, 0, 0, 0, 9);
		assert.deepEqual(await ask(proc, fd, 0x18, 0), [0x19]);
		assert.deepEqual(await ask(proc, fd, 0x18, 1), [0x19]);
		await ask(proc, fd, 0x16, 11, 0, 4, 0, 9);
		assert.deepEqual(await ask(proc, fd, 0x18, 1), error(0x18, 11, 7));
		assert.deepEqual(long.value, [1, 2, 3]);
		assert.deepEqual(await ask(proc, fd, 0x16, 14, 0, 0, 0, 9), error(0x16, 14, 3));

		for (let i = 0; i < 64; i++) await ask(proc, fd, 0x16, 11, 0, i, 0, i);
		assert.deepEqual(await ask(proc, fd, 0x16, 11, 0, 64, 0, 9), error(0x16, 11, 9));
	});

	test('errors from the device', async () => {
		for (const [name, code] of [
			['NotSupportedError', 0x0e],
			['InvalidModificationError', 0x0d],
			['SecurityError', 0x08],
			['InvalidStateError', 0x01],
		] as const) {
			control.error = name;
			assert.deepEqual(await ask(proc, fd, 0x12, 8, 0, 1), error(0x12, 8, code));
		}
		delete control.error;
	});

	test('requests sent without waiting are done in order', async () => {
		for (const handle of [8, 11, 14]) await syscall(proc, 'write', fd, Uint8Array.of(0x0a, handle, 0), -1);
		assert.equal((await receive(proc, fd))[1], 1);
		assert.equal((await receive(proc, fd))[1], 0);
		assert.equal((await receive(proc, fd))[1], 99);
	});
});

suite('Notifications and indications', () => {
	let proc: Process, fd: number;
	beforeEach(async () => {
		proc = make_process();
		fd = await connected(proc);
		monitor.log.length = 0;
	});
	afterEach(() => proc.exit());

	test('notifications', async () => {
		monitor.notify(measurement, [1]);
		assert.deepEqual(await ask(proc, fd, 0x0a, 5, 0), [0x0b, 0, 0]);
		measurement.interrupt = [5];
		assert.deepEqual(await ask(proc, fd, 0x12, 5, 0, 1, 0), [0x13]);
		assert.deepEqual(await receive(proc, fd), [0x1b, 4, 0, 5]);
		assert.deepEqual(await ask(proc, fd, 0x0a, 5, 0), [0x0b, 1, 0]);

		const reading = receive(proc, fd);
		await setImmediate();
		monitor.notify(measurement, Array(40).fill(6));
		assert.deepEqual(await reading, [0x1b, 4, 0, ...Array(20).fill(6)]);

		assert.deepEqual(await ask(proc, fd, 0x12, 5, 0, 0, 0), [0x13]);
		monitor.notify(measurement, [7]);
		assert.deepEqual(await ask(proc, fd, 0x0a, 5, 0), [0x0b, 0, 0]);
		assert.deepEqual(monitor.log, ['start 2a37', 'stop 2a37']);
	});

	test('reading a characteristic is not a notification', async () => {
		await ask(proc, fd, 0x12, 15, 0, 1, 0);
		battery.interrupt = [50];
		assert.deepEqual(await ask(proc, fd, 0x0a, 14, 0), [0x0b, 99]);
		assert.deepEqual(await receive(proc, fd), [0x1b, 14, 0, 50]);
		assert.deepEqual(await ask(proc, fd, 0x0a, 14, 0), [0x0b, 99]);
	});

	test('indications wait to be confirmed', async () => {
		assert.deepEqual(await ask(proc, fd, 0x12, 9, 0, 1, 0), error(0x12, 9, 0xfd));
		assert.deepEqual(await ask(proc, fd, 0x12, 9, 0, 2), error(0x12, 9, 0x0d));
		assert.deepEqual(await ask(proc, fd, 0x12, 9, 0, 2, 0), [0x13]);
		monitor.notify(control, [1]);
		monitor.notify(control, [2]);
		assert.deepEqual(await receive(proc, fd), [0x1d, 8, 0, 1]);
		assert.deepEqual(await ask(proc, fd, 0x0a, 8, 0), [0x0b, 1, 2, 3]);
		assert.deepEqual(await ask(proc, fd, 0x1e), [0x1d, 8, 0, 2]);
		await syscall(proc, 'write', fd, Uint8Array.of(0x1e), -1);
	});

	test('an indication that is never confirmed ends the connection', async context => {
		await ask(proc, fd, 0x12, 9, 0, 2, 0);
		context.mock.timers.enable({ apis: ['setTimeout'] });
		monitor.notify(control, [1]);
		assert.deepEqual(await receive(proc, fd), [0x1d, 8, 0, 1]);
		const reading = syscall(proc, 'read', fd, 10, -1);
		context.mock.timers.tick(30_000);
		assert.equal(await reading, -Errno.ETIMEDOUT);
		assert.equal(monitor.object!.gatt.connected, false);
	});

	test('a full queue drops what arrives', async () => {
		await ask(proc, fd, 0x12, 5, 0, 1, 0);
		await syscall(proc, 'setsockopt', fd, SOL_SOCKET, SocketOption.ReceiveBuffer, new Uint8Array(4));
		for (let i = 0; i < 200; i++) monitor.notify(measurement, Array(20).fill(i));
		for (let i = 0; i < 101; i++) assert.equal((await receive(proc, fd))[3], i);
		assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLIN }], 0), 0);
	});

	test('a subscription that fails', async () => {
		measurement.error = 'NotSupportedError';
		assert.deepEqual(await ask(proc, fd, 0x12, 5, 0, 1, 0), error(0x12, 5, 0x0e));
		delete measurement.error;
		assert.deepEqual(await ask(proc, fd, 0x0a, 5, 0), [0x0b, 0, 0]);
	});

	test('two blocked readers, and queue ioctls', async () => {
		await ask(proc, fd, 0x12, 5, 0, 1, 0);
		const child = make_process({ parent: proc });
		const reads = [syscall(proc, 'read', fd, 100, -1), syscall(child, 'read', fd, 100, -1)];
		await setImmediate();
		monitor.notify(measurement, [1]);
		assert.equal(await Promise.race(reads), 4);
		monitor.notify(measurement, [1, 2]);
		assert.deepEqual((await Promise.all(reads)).sort(), [4, 5]);

		monitor.notify(measurement, [1, 2, 3]);
		assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLIN }], 0), 1);
		assert.equal(await syscall(proc, 'ioctl', fd, TtyIoctl.InputQueue, undefined), 0);
		assert.equal(new Int32Array(region_of(proc).buffer)[0], 6);
		assert.equal(await syscall(proc, 'ioctl', fd, TtyIoctl.OutputQueue, undefined), 0);
		assert.equal(new Int32Array(region_of(proc).buffer)[0], 212992);
		assert.equal(await syscall(proc, 'ioctl', fd, TtyIoctl.GetTermios, undefined), -Errno.ENOTTY);
		child.exit();
	});
});

suite('Losing the connection', () => {
	test('during a blocked read', async () => {
		const proc = make_process();
		const fd = await connected(proc);
		const reading = syscall(proc, 'read', fd, 10, -1);
		await setImmediate();
		monitor.object!.gatt.disconnect();
		assert.equal(await reading, -Errno.ECONNRESET);
		assert.equal(await syscall(proc, 'read', fd, 10, -1), -Errno.ENOTCONN);
		assert.equal(await syscall(proc, 'write', fd, new Uint8Array(1), -1), -Errno.ENOTCONN);
		assert.equal(await syscall(proc, 'poll', [{ fd, events: 0 }], 0), 1);
		assert.equal(fs.existsSync(hci0 + '/hci0:1'), false);
	});

	test('during an operation, after which the handles are the same', async () => {
		const proc = make_process();
		const fd = await connected(proc);
		const gate = Promise.withResolvers<void>();
		monitor.gate = gate.promise;
		await syscall(proc, 'write', fd, Uint8Array.of(0x0a, 8, 0), -1);
		await setImmediate();
		await syscall(proc, 'close', fd);
		delete monitor.gate;
		gate.resolve();
		await setTimeout(5);

		heart_rate.characteristics.reverse();
		const again = await connected(proc);
		assert.deepEqual(await ask(proc, again, 0x0a, 14, 0), [0x0b, 99]);
		// The service that changed is somewhere else now, after the secondary one
		assert.deepEqual(await ask(proc, again, 0x0a, 8, 0), error(0x0a, 8, 1));
		assert.deepEqual(await ask(proc, again, 0x06, 1, 0, 0xff, 0xff, 0, 0x28, 0x0d, 0x18), [0x07, 17, 0, 27, 0]);
		await syscall(proc, 'close', again);

		heart_rate.characteristics.reverse();
		const last = await connected(proc);
		assert.deepEqual(await ask(proc, last, 0x0a, 8, 0), [0x0b, 1, 2, 3]);
		proc.exit();
	});

	test('a connection the page has stays', async () => {
		await monitor.object!.gatt.connect();
		const proc = make_process();
		const fd = await connected(proc);
		await ask(proc, fd, 0x12, 5, 0, 1, 0);
		await syscall(proc, 'close', fd);
		await setImmediate();
		assert.equal(monitor.object!.gatt.connected, true);
		assert.deepEqual(monitor.log, ['connect', 'start 2a37', 'stop 2a37']);
		monitor.object!.gatt.disconnect();
	});

	test('Bluetooth being turned off takes the controller away', async () => {
		const proc = make_process();
		const fd = await connected(proc);
		const reading = syscall(proc, 'read', fd, 10, -1);
		await setImmediate();
		web.set_available(false);
		assert.equal(await reading, -Errno.ECONNABORTED);
		assert.equal(fs.existsSync('/sys/class/bluetooth/hci0'), false);
		assert.equal(await syscall(proc, 'connect', await bound(proc), att()), -Errno.EHOSTUNREACH);

		web.set_available(true);
		web.set_available(true);
		assert.equal(fs.existsSync('/sys/class/bluetooth/hci0'), true);
		await syscall(proc, 'close', await connected(proc));
	});
});

test('services the page did not ask for are not there', async () => {
	const proc = make_process();
	const peer = await (async () => {
		other.object!.allowed.clear();
		web.choice = other;
		web.gesture = true;
		return await request_bluetooth_device({ acceptAllDevices: true });
	})();
	const fd = await bound(proc);
	assert.equal(await syscall(proc, 'connect', fd, att(peer.address)), 0);
	assert.deepEqual(await ask(proc, fd, 0x10, 1, 0, 0xff, 0xff, 0, 0x28), error(0x10, 1, 0x0a));
	proc.exit();
});

test('modules', async () => {
	const proc = make_process();
	const fd = await connected(proc);
	await assert.rejects(bluetooth.dispose(), { code: 'EBUSY' });

	await web_bluetooth.dispose();
	assert.equal(await syscall(proc, 'read', fd, 1, -1), -Errno.ECONNABORTED);
	assert.equal(monitor.object!.gatt.connected, false);
	assert.equal(fs.existsSync(platform), false);
	web.set_available(false);
	web.set_available(true);
	assert.equal(fs.existsSync('/sys/class/bluetooth/hci0'), false);
	await assert.rejects(request_bluetooth_device({ acceptAllDevices: true }), { code: 'ENODEV' });

	await assert.rejects(bluetooth.dispose(), { code: 'EBUSY' });
	const running = [...processes.values()];
	for (const process of running) process.exit();
	await Promise.all(running.map(({ exited }) => exited));
	assert.equal(bluetooth.refcnt, 0);
	await bluetooth.dispose();
	assert.equal(find_module('bluetooth'), null);
	assert.equal(await l2cap(make_process()), -Errno.EAFNOSUPPORT);
	assert.equal(fs.existsSync('/sys/class/bluetooth'), false);
});
