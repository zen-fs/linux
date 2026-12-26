// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Process } from '@zenfs/linux';
import { bluetooth, Cap, cap_bit, EPOLLIN, EPOLLOUT, processes, request_bluetooth_device, wait_for_device_probe, web_bluetooth } from '@zenfs/linux';
import * as abi from '@zenfs/linux/uapi/bluetooth';
import * as mgmt from '@zenfs/linux/uapi/mgmt';
import { AddressFamily, MessageFlag, SocketFlag, SocketOption, SocketType, SOL_SOCKET } from '@zenfs/linux/uapi/socket';
import { Errno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { afterEach, before, beforeEach, suite, test } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { boot, make_process, region_of, syscall } from './common.ts';
import { FakeBluetooth, FakePeripheral, install_bluetooth, uuid } from './web_bluetooth.ts';

const web = new FakeBluetooth();
const monitor = new FakePeripheral('R2QKs0+fFBbOWMbO3Rn5Xw==', 'Heart', [{ uuid: uuid(0x180d), characteristics: [] }]);
const other = new FakePeripheral('other', 'Ünit', [{ uuid: uuid(0x180f), characteristics: [] }]);
const nameless = new FakePeripheral('nameless', undefined, []);
web.grant([monitor], [0x180d]);

const address = 'ee:1b:7a:9c:7d:a8';
const device = [...abi.str2ba(address), abi.BluetoothAddressType.LeRandom];
const heart = [6, mgmt.EirType.NameComplete, ...encodeUTF8('Heart')];

const { MGMT_INDEX_NONE: NONE } = mgmt;

before(async () => {
	await boot();
	await bluetooth.init();
	install_bluetooth(web);
	await web_bluetooth.init();
	await wait_for_device_probe();
});

let proc: Process;
let fd: number;

beforeEach(async () => {
	proc = make_process();
	fd = await control(proc);
});

afterEach(async () => {
	web.gesture = false;
	web.choice = undefined;
	web.choosing = undefined;
	const running = [...processes.values()];
	for (const process of running) process.exit();
	await Promise.all(running.map(({ exited }) => exited));
});

const u16 = (value: number): number[] => [value & 0xff, value >> 8];
const u32 = (value: number): number[] => [...u16(value & 0xffff), ...u16(value >>> 16)];

const hci = (proc: Process, flags: number = 0): Promise<number> =>
	syscall(proc, 'socket', AddressFamily.Bluetooth, SocketType.Raw | flags, abi.BluetoothProtocol.Hci);

async function control(proc: Process): Promise<number> {
	const fd = await hci(proc, SocketFlag.NonBlocking);
	assert.equal(await syscall(proc, 'bind', fd, abi.sockaddr_hci(abi.HciChannel.Control)), 0);
	return fd;
}

function untrusted_process(): Process {
	const proc = make_process();
	proc.caps.effective &= ~cap_bit(Cap.NET_ADMIN);
	return proc;
}

interface Packet {
	opcode: number;
	index: number;
	data: number[];
}

/** Everything that has arrived */
async function received(proc: Process, fd: number): Promise<Packet[]> {
	const packets: Packet[] = [];
	for (;;) {
		const length = await syscall(proc, 'read', fd, 2000, -1);
		if (length == -Errno.EAGAIN) return packets;
		assert.ok(length >= 6, `read returned ${length}`);
		const bytes = [...region_of(proc)];
		assert.equal(bytes[4] | (bytes[5] << 8), length - 6);
		packets.push({ opcode: bytes[0] | (bytes[1] << 8), index: bytes[2] | (bytes[3] << 8), data: bytes.slice(6) });
	}
}

/** Wait for a packet like the last one expected, and get everything up to it */
async function received_until(last: number, value?: number): Promise<Packet[]> {
	const packets: Packet[] = [];
	for (;;) {
		packets.push(...(await received(proc, fd)));
		const packet = packets.at(-1);
		if (packet?.opcode == last && (value === undefined || packet.data.at(-1) == value)) return packets;
		await setImmediate();
	}
}

function command(proc: Process, fd: number, opcode: number, index: number, data: number[] = []): Promise<number> {
	return syscall(proc, 'write', fd, Uint8Array.from([...u16(opcode), ...u16(index), ...u16(data.length), ...data]), -1);
}

async function ask(opcode: number, index: number, data: number[] = [], from: [Process, number] = [proc, fd]): Promise<Packet[]> {
	assert.equal(await command(...from, opcode, index, data), 6 + data.length);
	return await received(...from);
}

const complete = (opcode: number, index: number, status: number, data: number[]): Packet => ({
	opcode: mgmt.MgmtEvent.CommandComplete,
	index,
	data: [...u16(opcode), status, ...data],
});
const status = (opcode: number, index: number, code: number): Packet => ({
	opcode: mgmt.MgmtEvent.CommandStatus,
	index,
	data: [...u16(opcode), code],
});
const event = (opcode: number, data: number[] = []): Packet => ({ opcode, index: 0, data });
const discovering = (on: number): Packet => event(mgmt.MgmtEvent.Discovering, [mgmt.DiscoveryType.LowEnergy, on]);
const found = (device: number[], eir: number[]): Packet => event(mgmt.MgmtEvent.DeviceFound, [...device, 127, ...u32(0), ...u16(eir.length), ...eir]);

async function connect(proc: Process, flags: number = 0): Promise<number> {
	const socket = await syscall(proc, 'socket', AddressFamily.Bluetooth, SocketType.SequentialPacket | flags, abi.BluetoothProtocol.L2cap);
	const att = (address: string): Uint8Array => abi.sockaddr_l2({ address, type: abi.BluetoothAddressType.LeRandom, cid: abi.L2CAP_CID_ATT });
	assert.equal(await syscall(proc, 'bind', socket, att(abi.BDADDR_ANY)), 0);
	assert.equal(await syscall(proc, 'connect', socket, att(address)), flags ? -Errno.EINPROGRESS : 0);
	return socket;
}

test('structures have the same layout as on Linux', () => {
	const sizes = Object.entries({ ...mgmt, SockaddrHci: abi.SockaddrHci }).flatMap(([name, value]) =>
		typeof value == 'function' ? [[name, value.size]] : []
	);
	assert.deepEqual(Object.fromEntries(sizes), {
		MgmtHeader: 6,
		MgmtCommandComplete: 3,
		MgmtCommandStatus: 3,
		MgmtAddress: 7,
		MgmtVersion: 3,
		MgmtCommands: 4,
		MgmtInfo: 280,
		MgmtExtendedInfo: 19,
		MgmtExtendedIndex: 4,
		MgmtStartServiceDiscovery: 4,
		MgmtDeviceConnected: 13,
		MgmtDeviceDisconnected: 8,
		MgmtConnectFailed: 8,
		MgmtDeviceFound: 14,
		MgmtDiscovering: 2,
		SockaddrHci: 6,
	});
	assert.deepEqual([...abi.sockaddr_hci(3)], [31, 0, 0xff, 0xff, 3, 0]);
});

suite('HCI sockets', () => {
	test('bind', async () => {
		assert.equal(
			await syscall(proc, 'socket', AddressFamily.Bluetooth, SocketType.SequentialPacket, abi.BluetoothProtocol.Hci),
			-Errno.ESOCKTNOSUPPORT
		);

		const socket = await hci(proc);
		const bind = (address: Uint8Array): Promise<number> => syscall(proc, 'bind', socket, address);
		for (const channel of [abi.HciChannel.Raw, abi.HciChannel.User, abi.HciChannel.Monitor, abi.HciChannel.Logging, 5])
			for (const index of [abi.HCI_DEV_NONE, 0]) assert.equal(await bind(abi.sockaddr_hci(channel, index)), -Errno.EINVAL);
		assert.equal(await bind(abi.sockaddr_hci(abi.HciChannel.Control, 0)), -Errno.EINVAL);
		assert.equal(await bind(new Uint8Array(6)), -Errno.EINVAL);

		assert.equal(await syscall(proc, 'write', socket, new Uint8Array(6), -1), -Errno.EINVAL);
		assert.equal(await bind(abi.sockaddr_hci(abi.HciChannel.Control)), 0);
		assert.equal(await bind(abi.sockaddr_hci(abi.HciChannel.Control)), -Errno.EALREADY);
		assert.equal(await syscall(proc, 'getsockname', socket), -Errno.EBADFD);
		assert.equal(await syscall(proc, 'getpeername', socket), -Errno.ENOTSUP);
		assert.equal(await syscall(proc, 'listen', socket, 1), -Errno.ENOTSUP);
	});

	test('packets that are not a command', async () => {
		const write = (...bytes: number[]): Promise<number> => syscall(proc, 'write', fd, Uint8Array.from(bytes), -1);
		assert.equal(await write(1, 0, 0xff), -Errno.EINVAL);
		assert.equal(await write(1, 0, 0xff, 0xff, 0), -Errno.EINVAL);
		assert.equal(await write(1, 0, 0xff, 0xff, 1, 0), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'write', fd, new Uint8Array(1029), -1), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'sendmsg', fd, { data: new Uint8Array(6) }, MessageFlag.OutOfBand), -Errno.ENOTSUP);
		assert.deepEqual(await received(proc, fd), []);
	});

	test('options', async () => {
		const get = (level: number, option: number): Promise<number> => syscall(proc, 'getsockopt', fd, level, option, 4);
		assert.equal(await get(abi.BluetoothLevel.Bluetooth, abi.BluetoothOption.SendMtu), 0);
		assert.deepEqual([...region_of(proc)], u16(1028));
		assert.equal(
			await syscall(proc, 'setsockopt', fd, abi.BluetoothLevel.Bluetooth, abi.BluetoothOption.ReceiveMtu, Uint8Array.of(8)),
			-Errno.EINVAL
		);
		assert.equal(await syscall(proc, 'setsockopt', fd, abi.BluetoothLevel.Bluetooth, abi.BluetoothOption.ReceiveMtu, Uint8Array.of(8, 0)), 0);
		assert.equal(await syscall(proc, 'write', fd, new Uint8Array(9), -1), -Errno.EINVAL);
		assert.equal(await get(abi.BluetoothLevel.Bluetooth, abi.BluetoothOption.Security), -Errno.ENOPROTOOPT);
		assert.equal(await get(abi.BluetoothLevel.Hci, 2), -Errno.EBADFD);
		assert.equal(await get(SOL_SOCKET, SocketOption.Error), 0);
	});

	test('waiting for a packet', async () => {
		const blocking = await hci(proc);
		await syscall(proc, 'bind', blocking, abi.sockaddr_hci(abi.HciChannel.Control));
		const poll = async (): Promise<number> => {
			await syscall(proc, 'poll', [{ fd, events: EPOLLIN | EPOLLOUT }], 0);
			return region_of(proc)[0];
		};
		assert.equal(await poll(), EPOLLOUT);
		await command(proc, fd, mgmt.MgmtOpcode.ReadVersion, NONE);
		assert.equal(await poll(), EPOLLIN | EPOLLOUT);

		assert.equal(await syscall(proc, 'recvmsg', fd, 100, 0, MessageFlag.Peek), 12);
		assert.equal((await received(proc, fd)).length, 1);

		const reading = syscall(proc, 'read', blocking, 100, -1);
		await setImmediate();
		await command(proc, blocking, mgmt.MgmtOpcode.ReadVersion, NONE);
		assert.equal(await reading, 12);
	});
});

suite('Commands', () => {
	test('version and what is supported', async () => {
		assert.deepEqual(await ask(mgmt.MgmtOpcode.ReadVersion, NONE), [complete(mgmt.MgmtOpcode.ReadVersion, NONE, 0, [1, 23, 0])]);

		const commands = [0x03, 0x04, 0x14, 0x15, 0x23, 0x24, 0x3a, 0x3c, 0x42];
		const events = [0x04, 0x05, 0x06, 0x0b, 0x0c, 0x0d, 0x12, 0x13, 0x20, 0x21];
		assert.deepEqual(await ask(mgmt.MgmtOpcode.ReadCommands, NONE), [
			complete(mgmt.MgmtOpcode.ReadCommands, NONE, 0, [...u16(9), ...u16(10), ...[...commands, ...events].flatMap(u16)]),
		]);
	});

	test('that can not be done', async () => {
		const set_powered = 5;
		assert.deepEqual(await ask(set_powered, 0, [1]), [status(set_powered, 0, mgmt.MgmtStatus.UnknownCommand)]);
		assert.deepEqual(await ask(0, NONE), [status(0, NONE, mgmt.MgmtStatus.UnknownCommand)]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.ReadInfo, 1), [status(mgmt.MgmtOpcode.ReadInfo, 1, mgmt.MgmtStatus.InvalidIndex)]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.ReadInfo, NONE), [status(mgmt.MgmtOpcode.ReadInfo, NONE, mgmt.MgmtStatus.InvalidIndex)]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.ReadVersion, 0), [status(mgmt.MgmtOpcode.ReadVersion, 0, mgmt.MgmtStatus.InvalidIndex)]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.ReadInfo, 0, [1]), [status(mgmt.MgmtOpcode.ReadInfo, 0, mgmt.MgmtStatus.InvalidParams)]);
	});

	test('without CAP_NET_ADMIN', async () => {
		const process = untrusted_process();
		const from: [Process, number] = [process, await control(process)];
		const [{ data }] = await ask(mgmt.MgmtOpcode.ReadCommands, NONE, [], from);
		assert.deepEqual(data.slice(3), [...u16(4), ...u16(5), ...[0x03, 0x04, 0x3c, 0x42, 0x04, 0x05, 0x06, 0x20, 0x21].flatMap(u16)]);
		for (const opcode of [mgmt.MgmtOpcode.GetConnections, mgmt.MgmtOpcode.StartDiscovery])
			assert.deepEqual(await ask(opcode, 0, [], from), [status(opcode, 0, mgmt.MgmtStatus.PermissionDenied)]);
		assert.equal((await ask(mgmt.MgmtOpcode.ReadInfo, 0, [], from))[0].opcode, mgmt.MgmtEvent.CommandComplete);

		await connect(proc);
		assert.deepEqual(await received(...from), []);
		assert.equal((await received(proc, fd))[0].opcode, mgmt.MgmtEvent.DeviceConnected);
	});

	test('controllers', async () => {
		const settings = u32(mgmt.MgmtSetting.Powered | mgmt.MgmtSetting.LowEnergy);
		const info = [0, 0, 0, 0, 0, 0, 6, 0xff, 0xff, ...settings, ...settings];
		assert.deepEqual(await ask(mgmt.MgmtOpcode.ReadIndexList, NONE), [complete(mgmt.MgmtOpcode.ReadIndexList, NONE, 0, [1, 0, 0, 0])]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.ReadExtendedIndexList, NONE), [
			complete(mgmt.MgmtOpcode.ReadExtendedIndexList, NONE, 0, [1, 0, 0, 0, 0, 0]),
		]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.ReadInfo, 0), [
			complete(mgmt.MgmtOpcode.ReadInfo, 0, 0, [...info, ...new Array<number>(3 + 249 + 11).fill(0)]),
		]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.ReadExtendedInfo, 0), [
			complete(mgmt.MgmtOpcode.ReadExtendedInfo, 0, 0, [...info, 8, 0, 3, 0x19, 0, 0, 1, 9, 1, 8]),
		]);
	});
});

suite('Connections', () => {
	const connected_event = event(mgmt.MgmtEvent.DeviceConnected, [...device, ...u32(8), ...u16(heart.length), ...heart]);

	test('are listed and can be ended', async () => {
		assert.deepEqual(await ask(mgmt.MgmtOpcode.GetConnections, 0), [complete(mgmt.MgmtOpcode.GetConnections, 0, 0, [0, 0])]);
		const socket = await connect(proc);
		assert.deepEqual(await received(proc, fd), [connected_event]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.GetConnections, 0), [complete(mgmt.MgmtOpcode.GetConnections, 0, 0, [1, 0, ...device])]);

		assert.deepEqual(await ask(mgmt.MgmtOpcode.Disconnect, 0, [...device.slice(0, 6), 3]), [
			complete(mgmt.MgmtOpcode.Disconnect, 0, mgmt.MgmtStatus.InvalidParams, [...device.slice(0, 6), 3]),
		]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.Disconnect, 0, device), [
			event(mgmt.MgmtEvent.DeviceDisconnected, [...device, mgmt.MgmtDisconnectReason.LocalHost]),
			complete(mgmt.MgmtOpcode.Disconnect, 0, 0, device),
		]);
		assert.equal(await syscall(proc, 'read', socket, 10, -1), -Errno.ECONNABORTED);
		assert.equal(monitor.object!.gatt.connected, false);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.Disconnect, 0, device), [
			complete(mgmt.MgmtOpcode.Disconnect, 0, mgmt.MgmtStatus.Disconnected, device),
		]);
	});

	test('that the device or a program ends', async () => {
		await connect(proc);
		monitor.object!.gatt.disconnect();
		assert.deepEqual(await received(proc, fd), [
			connected_event,
			event(mgmt.MgmtEvent.DeviceDisconnected, [...device, mgmt.MgmtDisconnectReason.Unknown]),
		]);
		await syscall(proc, 'close', await connect(proc));
		assert.deepEqual(await received(proc, fd), [
			connected_event,
			event(mgmt.MgmtEvent.DeviceDisconnected, [...device, mgmt.MgmtDisconnectReason.LocalHost]),
		]);
	});

	test('that fail, are ended early or are given up on', async () => {
		const failed = (code: number): Packet => event(mgmt.MgmtEvent.ConnectFailed, [...device, code]);

		monitor.in_range = false;
		await connect(proc, SocketFlag.NonBlocking);
		assert.deepEqual(await received_until(mgmt.MgmtEvent.ConnectFailed), [failed(mgmt.MgmtStatus.ConnectFailed)]);
		monitor.in_range = true;

		await connect(proc, SocketFlag.NonBlocking);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.Disconnect, 0, device), [
			failed(mgmt.MgmtStatus.Disconnected),
			complete(mgmt.MgmtOpcode.Disconnect, 0, 0, device),
		]);

		await syscall(proc, 'close', await connect(proc, SocketFlag.NonBlocking));
		await setTimeout(10);
		assert.deepEqual(await received(proc, fd), []);
	});
});

suite('Discovery', () => {
	const type = mgmt.DiscoveryType.LowEnergy;
	const start = (code: number, data: number[] = [type]): Packet => complete(mgmt.MgmtOpcode.StartDiscovery, 0, code, data);
	const service = (uuids: number[], rssi: number = 127, count: number = uuids.length / 16): number[] => [type, rssi, ...u16(count), ...uuids];
	const heart_rate = [0xfb, 0x34, 0x9b, 0x5f, 0x80, 0, 0, 0x80, 0, 0x10, 0, 0, 0x0d, 0x18, 0, 0];

	test('is refused', async () => {
		assert.deepEqual(await ask(mgmt.MgmtOpcode.StartDiscovery, 0, [type]), [start(mgmt.MgmtStatus.Rejected)]);
		web.gesture = true;
		assert.deepEqual(await ask(mgmt.MgmtOpcode.StartDiscovery, 0, [1]), [start(mgmt.MgmtStatus.NotSupported, [1])]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.StartDiscovery, 0, [7]), [start(mgmt.MgmtStatus.NotSupported, [7])]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.StartDiscovery, 0, [2]), [start(mgmt.MgmtStatus.InvalidParams, [2])]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.StartServiceDiscovery, 0, service(heart_rate, 127, 2)), [
			complete(mgmt.MgmtOpcode.StartServiceDiscovery, 0, mgmt.MgmtStatus.InvalidParams, [type]),
		]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.StartServiceDiscovery, 0, service(heart_rate, 200)), [
			complete(mgmt.MgmtOpcode.StartServiceDiscovery, 0, mgmt.MgmtStatus.NotSupported, [type]),
		]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.StopDiscovery, 0, [type]), [
			complete(mgmt.MgmtOpcode.StopDiscovery, 0, mgmt.MgmtStatus.Rejected, [type]),
		]);
		assert.equal(web.gesture, true);
	});

	test('finds devices the page has, and then the one that is picked', async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		web.gesture = true;
		web.choosing = promise;
		web.choice = other;
		await command(proc, fd, mgmt.MgmtOpcode.StartDiscovery, 0, [type]);
		assert.deepEqual(await received_until(mgmt.MgmtEvent.DeviceFound), [start(0), discovering(1), found(device, heart)]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.StartDiscovery, 0, [type]), [start(mgmt.MgmtStatus.Busy)]);

		resolve();
		const [picked, ...rest] = await received_until(mgmt.MgmtEvent.Discovering, 0);
		const name = [6, 9, ...encodeUTF8('Ünit')];
		web.gesture = true;
		const { address } = await request_bluetooth_device({ acceptAllDevices: true });
		assert.deepEqual(picked, found([...abi.str2ba(address), 2], name));
		assert.deepEqual(rest, [discovering(0)]);
		assert.equal(other.object!.allowed.has(uuid(0x180f)), true);
	});

	test('ends without anything else when the user cancels', async () => {
		web.gesture = true;
		await command(proc, fd, mgmt.MgmtOpcode.StartDiscovery, 0, [type]);
		const packets = await received_until(mgmt.MgmtEvent.Discovering, 0);
		assert.deepEqual(packets.slice(0, 3), [start(0), discovering(1), found(device, heart)]);
		assert.deepEqual(packets.at(-1), discovering(0));
	});

	test('of services only finds what is picked', async () => {
		web.gesture = true;
		web.choice = nameless;
		await command(proc, fd, mgmt.MgmtOpcode.StartServiceDiscovery, 0, service([...heart_rate, ...new Array<number>(16).fill(0x11)]));
		const packets = await received_until(mgmt.MgmtEvent.Discovering, 0);
		assert.equal(packets.length, 4);
		assert.deepEqual(packets[2].data.slice(7), [127, 0, 0, 0, 0, 0, 0]);
		assert.deepEqual(web.last_request && 'filters' in web.last_request && web.last_request.filters, [
			{ services: ['0000180d-0000-1000-8000-00805f9b34fb'] },
			{ services: ['11111111-1111-1111-1111-111111111111'] },
		]);
	});

	test('can be stopped', async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		web.gesture = true;
		web.choosing = promise;
		web.choice = other;
		await command(proc, fd, mgmt.MgmtOpcode.StartDiscovery, 0, [type]);
		await received_until(mgmt.MgmtEvent.DeviceFound);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.StopDiscovery, 0, [7]), [
			complete(mgmt.MgmtOpcode.StopDiscovery, 0, mgmt.MgmtStatus.InvalidParams, [7]),
		]);
		assert.deepEqual(await ask(mgmt.MgmtOpcode.StopDiscovery, 0, [type]), [
			discovering(0),
			complete(mgmt.MgmtOpcode.StopDiscovery, 0, 0, [type]),
		]);
		resolve();
		await setTimeout(10);
		assert.deepEqual(await received(proc, fd), []);
	});
});

test('controllers coming and going', async () => {
	const extended = await control(proc);
	await ask(mgmt.MgmtOpcode.ReadExtendedIndexList, NONE, [], [proc, extended]);
	const process = untrusted_process();
	const untrusted = await control(process);
	const { promise, resolve } = Promise.withResolvers<void>();
	web.gesture = true;
	web.choosing = promise;
	await command(proc, fd, mgmt.MgmtOpcode.StartDiscovery, 0, [mgmt.DiscoveryType.LowEnergy]);
	await connect(proc);
	for (const socket of [fd, extended]) await received(proc, socket);

	web.set_available(false);
	resolve();
	await setTimeout(10);
	const powered_off = event(mgmt.MgmtEvent.NewSettings, u32(mgmt.MgmtSetting.LowEnergy));
	const removed = event(mgmt.MgmtEvent.IndexRemoved);
	assert.deepEqual(await received(proc, fd), [discovering(0), powered_off, removed]);
	assert.deepEqual(await received(proc, extended), [discovering(0), powered_off, event(mgmt.MgmtEvent.ExtendedIndexRemoved, [0, 0])]);
	assert.deepEqual(await received(process, untrusted), [powered_off, removed]);
	assert.deepEqual(await ask(mgmt.MgmtOpcode.ReadIndexList, NONE), [complete(mgmt.MgmtOpcode.ReadIndexList, NONE, 0, [0, 0])]);

	web.set_available(true);
	assert.deepEqual(await received(proc, fd), [event(mgmt.MgmtEvent.IndexAdded)]);
	assert.deepEqual(await received(proc, extended), [event(mgmt.MgmtEvent.ExtendedIndexAdded, [0, 0])]);
});
