// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Process } from '@zenfs/linux';
import { Device, EPOLLIN, EPOLLOUT, netlink } from '@zenfs/linux';
import { read_filter, run_filter } from '@zenfs/linux/net/core/filter';
import { Instruction } from '@zenfs/linux/uapi/filter';
import { Protocol, SocketAddress, SocketOption as NetlinkOption, SOL_NETLINK, UEventGroup } from '@zenfs/linux/uapi/netlink';
import {
	AddressFamily,
	ControlType,
	MessageFlag,
	read_control,
	read_received,
	SocketOption,
	SocketType,
	SOL_SOCKET,
	UserCredentials,
} from '@zenfs/linux/uapi/socket';
import { Errno } from 'kerium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { before, suite, test } from 'node:test';
import { boot, make_bus, make_process, region_of, syscall } from './common.ts';

before(async () => {
	await boot();
	await netlink.init();
});

const int = (value: number): Uint8Array => new Uint8Array(new Int32Array([value]).buffer);

function address(nl_pid: number, nl_groups: number): Uint8Array {
	const value = new SocketAddress(new ArrayBuffer(SocketAddress.size));
	Object.assign(value, { nl_family: AddressFamily.Netlink, nl_pid, nl_groups });
	return new Uint8Array(value.buffer);
}

const socket = (proc: Process, protocol: number = Protocol.KObjectUEvent) => syscall(proc, 'socket', AddressFamily.Netlink, SocketType.Raw, protocol);

async function listen(proc: Process, groups: number): Promise<number> {
	const fd = await socket(proc);
	assert.equal(await syscall(proc, 'bind', fd, address(0, groups)), 0);
	return fd;
}

async function receive(proc: Process, fd: number, length: number = 4096) {
	const result = await syscall(proc, 'recvmsg', fd, length, 200, MessageFlag.DontWait);
	if (result < 0) return result;
	const { data, name, control, flags } = read_received(region_of(proc));
	const { nl_pid, nl_groups } = new SocketAddress(name.slice().buffer);
	return { text: decodeUTF8(data), control, flags, from: [nl_pid, nl_groups] };
}

async function own_address(proc: Process, fd: number): Promise<number[]> {
	await syscall(proc, 'getsockname', fd);
	const { nl_pid, nl_groups } = new SocketAddress(region_of(proc).buffer);
	return [nl_pid, nl_groups];
}

const instructions = (...list: [code: number, jt: number, jf: number, k: number][]): Uint8Array => {
	const bytes = new Uint8Array(list.length * Instruction.size);
	for (const [i, [code, jt, jf, k]] of list.entries()) Object.assign(new Instruction(bytes.buffer, i * Instruction.size), { code, jt, jf, k });
	return bytes;
};

suite('Netlink', () => {
	test('sockets are numbered after their process', async () => {
		const proc = make_process();
		const first = await listen(proc, 0);
		assert.deepEqual(await own_address(proc, first), [proc.pid, 0]);
		const second = await listen(proc, 0);
		assert.ok((await own_address(proc, second))[0] > 2 ** 31);
		assert.equal(await syscall(proc, 'bind', await socket(proc), address(proc.pid, 0)), -Errno.EADDRINUSE);
		assert.equal(await socket(proc, 0), -Errno.EPROTONOSUPPORT);
	});

	test('device events are sent to who listens', async () => {
		const proc = make_process();
		const fd = await listen(proc, UEventGroup.Kernel);
		await syscall(proc, 'setsockopt', fd, SOL_SOCKET, SocketOption.PassCredentials, int(1));
		const deaf = await listen(proc, 0);

		new Device({ name: 'loud', bus: make_bus('netlink') }).register();

		assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLIN | EPOLLOUT }], 0), 1);
		const received = await receive(proc, fd);
		assert.ok(typeof received == 'object');
		assert.deepEqual(received.from, [0, 1]);
		assert.match(received.text, /^add@\/devices\/loud\0ACTION=add\0DEVPATH=\/devices\/loud\0SUBSYSTEM=netlink\0(.*\0)*SEQNUM=\d+\0$/);

		const [{ type, data }] = read_control(received.control);
		assert.equal(type, ControlType.Credentials);
		const { pid, uid } = new UserCredentials(data.slice().buffer);
		assert.deepEqual([pid, uid], [0, 0]);

		assert.equal(await receive(proc, deaf), -Errno.EAGAIN);
	});

	test('programs can send to groups and to each other', async () => {
		const sender = make_process();
		const proc = make_process();
		const from = await listen(sender, UEventGroup.Udev);
		const fd = await socket(proc);
		assert.equal(await syscall(proc, 'bind', fd, address(0, 0)), 0);
		assert.equal(await syscall(proc, 'setsockopt', fd, SOL_NETLINK, NetlinkOption.AddMembership, int(UEventGroup.Udev)), 0);
		assert.equal(await syscall(proc, 'setsockopt', fd, SOL_NETLINK, NetlinkOption.AddMembership, int(33)), -Errno.EINVAL);

		const send = (to: Uint8Array) => syscall(sender, 'sendmsg', from, { data: encodeUTF8('hello'), name: to }, MessageFlag.DontWait);
		assert.equal(await send(address(0, UEventGroup.Udev)), 5);
		assert.deepEqual(await receive(proc, fd, 4), {
			text: 'hell',
			control: new Uint8Array(),
			flags: MessageFlag.Truncated,
			from: [sender.pid, 2],
		});
		assert.equal(await receive(sender, from), -Errno.EAGAIN);

		assert.equal(await send(address(proc.pid, 0)), 5);
		assert.deepEqual(await receive(proc, fd), { text: 'hello', control: new Uint8Array(), flags: 0, from: [sender.pid, 0] });
		assert.equal(await send(address(12345, 0)), -Errno.ECONNREFUSED);

		sender.caps = { ...sender.caps, effective: 0n };
		assert.equal(await send(address(proc.pid, 0)), -Errno.EPERM);
	});

	test('losing messages is an error', async () => {
		const sender = make_process();
		const proc = make_process();
		const from = await listen(sender, 0);
		const fd = await listen(proc, UEventGroup.Udev);
		await syscall(proc, 'setsockopt', fd, SOL_SOCKET, SocketOption.ReceiveBuffer, int(0));
		for (let i = 0; i < 4; i++) await syscall(sender, 'sendmsg', from, { data: new Uint8Array(2000), name: address(0, UEventGroup.Udev) }, 0);
		assert.equal(await receive(proc, fd), -Errno.ENOBUFS);
		assert.equal(typeof (await receive(proc, fd)), 'object');
	});
});

suite('Socket filters', () => {
	// Accept packets that start with "yes!", and only keep that
	const filter = instructions([0x20, 0, 0, 0], [0x15, 0, 1, 0x79657321], [0x06, 0, 0, 4], [0x06, 0, 0, 0]);

	test('decide what is received', async () => {
		const sender = make_process();
		const proc = make_process();
		const from = await listen(sender, 0);
		const fd = await listen(proc, UEventGroup.Udev);
		const send = (text: string) => syscall(sender, 'sendmsg', from, { data: encodeUTF8(text), name: address(0, UEventGroup.Udev) }, 0);

		assert.equal(await syscall(proc, 'setsockopt', fd, SOL_SOCKET, SocketOption.AttachFilter, filter), 0);
		for (const text of ['no', 'nope!', 'yes! really']) assert.equal(await send(text), text.length);
		const received = await receive(proc, fd);
		assert.equal(typeof received == 'object' && received.text, 'yes!');
		assert.equal(await receive(proc, fd), -Errno.EAGAIN);

		assert.equal(await syscall(proc, 'setsockopt', fd, SOL_SOCKET, SocketOption.DetachFilter, int(0)), 0);
		assert.equal(await syscall(proc, 'setsockopt', fd, SOL_SOCKET, SocketOption.DetachFilter, int(0)), -Errno.ENOENT);
		await syscall(proc, 'setsockopt', fd, SOL_SOCKET, SocketOption.LockFilter, int(1));
		assert.equal(await syscall(proc, 'setsockopt', fd, SOL_SOCKET, SocketOption.AttachFilter, filter), -Errno.EPERM);
	});

	test('calculate with 32 bits', () => {
		const packet = Uint8Array.of(0xff, 0xff, 0xff, 0xff, 5);
		const run = (...list: [number, number, number, number][]) => run_filter(read_filter(instructions(...list, [0x16, 0, 0, 0])), packet);
		assert.equal(run([0x20, 0, 0, 0], [0x04, 0, 0, 2]), 1);
		assert.equal(run([0x80, 0, 0, 0]), 5);
		assert.equal(run([0x30, 0, 0, 4], [0x02, 0, 0, 3], [0x61, 0, 0, 3], [0x2c, 0, 0, 0]), 25);
		assert.equal(run([0x20, 0, 0, 0], [0x74, 0, 0, 31]), 1);
		assert.equal(run([0x20, 0, 0, 2]), 0);
	});

	test('are checked', () => {
		const invalid = (...list: [number, number, number, number][]) => assert.throws(() => read_filter(instructions(...list)), { code: 'EINVAL' });
		invalid();
		invalid([0x20, 0, 0, 0]);
		invalid([0x05, 0, 0, 1], [0x06, 0, 0, 0]);
		invalid([0x34, 0, 0, 0], [0x06, 0, 0, 0]);
		invalid([0x60, 0, 0, 16], [0x06, 0, 0, 0]);
		invalid([0xff, 0, 0, 0], [0x06, 0, 0, 0]);
	});
});
