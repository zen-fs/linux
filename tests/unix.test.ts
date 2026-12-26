// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_RDWR } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import { EPOLLHUP, EPOLLIN, EPOLLOUT, Signal, unix } from '@zenfs/linux';
import { FcntlCommand, FD_CLOEXEC } from '@zenfs/linux/uapi/abi';
import type { ReceivedMessage } from '@zenfs/linux/uapi/socket';
import {
	AddressFamily,
	ControlType,
	credentials_bytes,
	MessageFlag,
	MSG_CMSG_CLOEXEC,
	read_control,
	read_received,
	ShutdownMode,
	sockaddr_un,
	SocketFlag,
	SocketOption,
	SocketType,
	SOL_SOCKET,
	UserCredentials,
	write_control,
} from '@zenfs/linux/uapi/socket';
import { Errno } from 'kerium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { before, beforeEach, suite, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { boot, make_process, region_of, syscall } from './common.ts';

let proc: Process;

before(async () => {
	await boot();
	await unix.init();
	fs.mkdirSync('/run');
});
beforeEach(() => void (proc = make_process()));

const { Unix } = AddressFamily;

const FIONREAD = 0x541b;

async function pair(type: SocketType = SocketType.Stream): Promise<[number, number]> {
	assert.equal(await syscall(proc, 'socketpair', Unix, type, 0), 0);
	const [first, second] = new Int32Array(region_of(proc).buffer);
	return [first, second];
}

const send = (fd: number, text: string, flags: number = 0, control?: Uint8Array, name?: Uint8Array): Promise<number> =>
	syscall(proc, 'sendmsg', fd, { data: encodeUTF8(text), control, name }, flags);

async function receive(
	fd: number,
	length: number = 100,
	flags: number = 0,
	controllen: number = 0,
	from: Process = proc
): Promise<(Omit<Required<ReceivedMessage>, 'data' | 'length'> & { text: string; result: number }) | number> {
	const result = await syscall(from, 'recvmsg', fd, length, controllen, flags);
	if (result < 0) return result;
	const { data, ...message } = read_received(region_of(from));
	return { ...message, text: decodeUTF8(data), result };
}

async function receive_text(fd: number, length?: number, flags?: number): Promise<string | number> {
	const message = await receive(fd, length, flags);
	return typeof message == 'number' ? message : message.text;
}

const rights = (...fds: number[]): Uint8Array =>
	write_control([{ level: SOL_SOCKET, type: ControlType.Rights, data: new Uint8Array(new Int32Array(fds).buffer) }]);

async function listen(name: string, type: SocketType = SocketType.Stream, backlog: number = 5): Promise<number> {
	const fd = await syscall(proc, 'socket', Unix, type, 0);
	assert.equal(await syscall(proc, 'bind', fd, sockaddr_un(name)), 0);
	assert.equal(await syscall(proc, 'listen', fd, backlog), 0);
	return fd;
}

suite('Pairs', () => {
	test('streams have no boundaries', async () => {
		const [first, second] = await pair();
		await send(first, 'one ');
		await send(first, 'two');
		assert.equal(await receive_text(second, 5, MessageFlag.Peek), 'one t');
		assert.equal(await receive_text(second, 5), 'one t');
		assert.equal(await syscall(proc, 'ioctl', second, FIONREAD, 0), 0);
		assert.equal(await receive_text(second), 'wo');
		assert.equal(await receive_text(second, 10, MessageFlag.DontWait), -Errno.EAGAIN);

		const all = receive_text(second, 6, MessageFlag.WaitAll);
		await send(first, 'abc');
		await setTimeout(1);
		await send(first, 'def');
		assert.equal(await all, 'abcdef');
	});

	test('packets do', async () => {
		for (const type of [SocketType.Datagram, SocketType.SequentialPacket]) {
			const [first, second] = await pair(type);
			await send(first, 'long packet');
			await send(first, 'next');
			const message = await receive(second, 4, MessageFlag.Truncated);
			assert.ok(typeof message == 'object');
			assert.deepEqual([message.text, message.result, message.flags], ['long', 11, MessageFlag.Truncated]);
			assert.equal(await receive_text(second), 'next');
		}
	});

	test('writing more than fits', async () => {
		const [first, second] = await pair();
		const size = 1_000_000;
		const writing = syscall(proc, 'write', first, new Uint8Array(size), -1);
		const other = make_process({ parent: proc });
		let read = 0;
		while (read < size) read += await syscall(other, 'read', second, size, -1);
		assert.equal(await writing, size);
	});

	test('the other end goes away', async () => {
		const [first, second] = await pair();
		const poll = async (fd: number): Promise<number> => {
			await syscall(proc, 'poll', [{ fd, events: EPOLLIN | EPOLLOUT }], 0);
			return new Uint16Array(region_of(proc).buffer)[0];
		};

		assert.equal(await poll(first), EPOLLOUT);
		await send(first, 'last');
		await syscall(proc, 'shutdown', first, ShutdownMode.Write);
		assert.equal(await receive_text(second), 'last');
		assert.equal(await receive_text(second), '');
		await syscall(proc, 'close', first);
		assert.equal(await poll(second), EPOLLIN | EPOLLOUT | EPOLLHUP);
		assert.equal(await send(second, 'x', MessageFlag.NoSignal), -Errno.EPIPE);

		const child = make_process({ parent: proc });
		await syscall(child, 'sendmsg', second, { data: Uint8Array.of(1) }, 0);
		assert.equal(child.killed_by, Signal.PIPE);

		const [third, fourth] = await pair();
		await send(third, 'not read');
		await syscall(proc, 'close', fourth);
		assert.equal(await receive_text(third), -Errno.ECONNRESET);
	});
});

suite('Names', () => {
	test('connecting to a file', async () => {
		const server = await listen('/run/server');
		assert.ok(fs.statSync('/run/server').isSocket());
		assert.equal(await syscall(proc, 'open', '/run/server', O_RDWR, 0), -Errno.ENXIO);
		assert.equal(await syscall(proc, 'bind', server, sockaddr_un('/run/other')), -Errno.EINVAL);

		const accepting = syscall(proc, 'accept', server, SocketFlag.CloseOnExec);
		const client_process = make_process({ parent: proc });
		const client = await syscall(client_process, 'socket', Unix, SocketType.Stream, 0);
		fs.symlinkSync('server', '/run/link');
		assert.equal(await syscall(client_process, 'connect', client, sockaddr_un('/run/link')), 0);
		assert.equal(await syscall(client_process, 'connect', client, sockaddr_un('/run/server')), -Errno.EISCONN);
		const accepted = await accepting;

		const credentials_from = async (from: Process, fd: number): Promise<number> => {
			await syscall(from, 'getsockopt', fd, SOL_SOCKET, SocketOption.PeerCredentials, UserCredentials.size);
			return new UserCredentials(region_of(from).buffer).pid;
		};
		assert.equal(await credentials_from(proc, accepted), client_process.pid);
		assert.equal(await credentials_from(client_process, client), proc.pid);

		await syscall(client_process, 'getpeername', client);
		assert.deepEqual(region_of(client_process), sockaddr_un('/run/server'));
		await syscall(proc, 'getpeername', accepted);
		assert.deepEqual(region_of(proc), Uint8Array.of(Unix, 0));

		const second = await syscall(proc, 'socket', Unix, SocketType.Stream, 0);
		assert.equal(await syscall(proc, 'bind', second, sockaddr_un('/run/server')), -Errno.EADDRINUSE);
		const datagrams = await syscall(proc, 'socket', Unix, SocketType.Datagram, 0);
		assert.equal(await syscall(proc, 'connect', datagrams, sockaddr_un('/run/server')), -Errno.EPROTOTYPE);

		for (const having of [proc, client_process]) await syscall(having, 'close', server);
		assert.equal(await syscall(proc, 'connect', second, sockaddr_un('/run/server')), -Errno.ECONNREFUSED);
		assert.equal(await syscall(proc, 'connect', second, sockaddr_un('/run/missing')), -Errno.ENOENT);
	});

	test('names that are not files', async () => {
		const server = await listen('\0abstract', SocketType.SequentialPacket);
		const client = await syscall(proc, 'socket', Unix, SocketType.SequentialPacket, 0);
		assert.equal(await syscall(proc, 'connect', client, sockaddr_un('\0abstract')), 0);
		assert.equal(await send(client, 'early'), 5);
		const accepted = await syscall(proc, 'accept', server, 0);
		assert.equal(await receive_text(accepted), 'early');

		await syscall(proc, 'close', server);
		await syscall(proc, 'close', await listen('\0abstract', SocketType.SequentialPacket));
	});

	test('waiting for room in the backlog', async () => {
		const server = await listen('\0busy', SocketType.Stream, 0);
		const connect = async (flags: number): Promise<number> => {
			const fd = await syscall(proc, 'socket', Unix, SocketType.Stream | flags, 0);
			return await syscall(proc, 'connect', fd, sockaddr_un('\0busy'));
		};

		assert.equal(await connect(0), 0);
		assert.equal(await connect(SocketFlag.NonBlocking), -Errno.EAGAIN);
		const waiting = connect(0);
		await setTimeout(1);
		assert.ok((await syscall(proc, 'accept', server, 0)) > 0);
		assert.equal(await waiting, 0);

		const refused = connect(0);
		await setTimeout(1);
		await syscall(proc, 'close', server);
		assert.equal(await refused, -Errno.ECONNREFUSED);
	});

	test('datagrams to a name', async () => {
		const [server, client] = await Promise.all([0, 1].map(() => syscall(proc, 'socket', Unix, SocketType.Datagram, 0)));
		await syscall(proc, 'bind', server, sockaddr_un('/run/notify'));
		await syscall(proc, 'bind', client, sockaddr_un('/run/client'));
		assert.equal(await send(client, 'READY=1'), -Errno.ENOTCONN);
		assert.equal(await send(client, 'READY=1', 0, undefined, sockaddr_un('/run/notify')), 7);

		const message = await receive(server);
		assert.ok(typeof message == 'object');
		assert.deepEqual([message.text, message.name], ['READY=1', sockaddr_un('/run/client')]);
		assert.equal(await send(server, 'x'.repeat(500_000), 0, undefined, message.name), -Errno.EMSGSIZE);

		while ((await send(client, 'x', MessageFlag.DontWait, undefined, sockaddr_un('/run/notify'))) > 0);
		const waiting = send(client, 'last', 0, undefined, sockaddr_un('/run/notify'));
		await setTimeout(1);
		const other = make_process({ parent: proc });
		assert.ok(typeof (await receive(server, 10, 0, 0, other)) == 'object');
		assert.equal(await waiting, 4);
	});
});

suite('Control data', () => {
	test('passing descriptors', async () => {
		const [first, second] = await pair();
		fs.writeFileSync('/run/passed', 'contents');
		const file = await syscall(proc, 'open', '/run/passed', O_RDWR, 0);
		assert.equal(await send(first, 'x', 0, rights(file, 999)), -Errno.EBADF);
		assert.equal(await send(first, 'x', 0, rights(file, first)), 1);
		await syscall(proc, 'close', file);

		const other = make_process();
		other.context.descriptors.set(9, proc.context.descriptors.get(second)!.ref());
		const message = await receive(9, 10, MSG_CMSG_CLOEXEC, 100, other);
		assert.ok(typeof message == 'object');
		const [{ level, type, data }] = read_control(message.control);
		assert.deepEqual([level, type], [SOL_SOCKET, ControlType.Rights]);

		const [received] = new Int32Array(data.buffer);
		assert.equal(await syscall(other, 'read', received, 100, -1), 8);
		assert.equal(decodeUTF8(region_of(other)), 'contents');
		assert.equal(await syscall(other, 'fcntl', received, FcntlCommand.GetDescriptorFlags, 0), FD_CLOEXEC);
	});

	test('descriptors that nobody takes', async () => {
		const [first, second] = await pair();
		const [read, write] = await pair();
		await send(first, 'x', 0, rights(write));
		await syscall(proc, 'close', write);

		const message = await receive(second);
		assert.ok(typeof message == 'object');
		assert.deepEqual([message.flags, message.control.byteLength], [MessageFlag.ControlTruncated, 0]);
		assert.equal(await receive_text(read), '');
	});

	test('credentials', async () => {
		const [first, second] = await pair(SocketType.Datagram);
		const enable = new Uint8Array(new Int32Array([1]).buffer);
		await syscall(proc, 'setsockopt', second, SOL_SOCKET, SocketOption.PassCredentials, enable);
		await syscall(proc, 'setsockopt', second, SOL_SOCKET, SocketOption.TimestampOld, enable);
		const child = make_process({ parent: proc });
		await syscall(child, 'sendmsg', first, { data: Uint8Array.of(1) }, 0);

		const message = await receive(second, 10, 0, 100);
		assert.ok(typeof message == 'object');
		const [timestamp, credentials] = read_control(message.control);
		assert.equal(timestamp.type, ControlType.Timestamp);
		assert.deepEqual(credentials.data, credentials_bytes({ pid: child.pid, uid: 0, gid: 0 }));

		Object.assign(child.context.credentials, { uid: 5, euid: 5, suid: 5 });
		child.caps.effective = 0n;
		const forged = (ids: Parameters<typeof credentials_bytes>[0]): Promise<number> => {
			const control = write_control([{ level: SOL_SOCKET, type: ControlType.Credentials, data: credentials_bytes(ids) }]);
			return syscall(child, 'sendmsg', first, { data: Uint8Array.of(1), control }, 0);
		};
		assert.equal(await forged({ pid: child.pid, uid: 5, gid: 0 }), 1);
		assert.equal(await forged({ pid: 1, uid: 5, gid: 0 }), -Errno.EPERM);
		assert.equal(await forged({ pid: child.pid, uid: 0, gid: 0 }), -Errno.EPERM);
	});

	test('descriptors for processes', async () => {
		const [first, second] = await pair(SocketType.Datagram);
		const enable = new Uint8Array(new Int32Array([1]).buffer);
		await syscall(proc, 'setsockopt', second, SOL_SOCKET, SocketOption.PassPidfd, enable);
		const child = make_process({ parent: proc });
		await syscall(child, 'sendmsg', first, { data: Uint8Array.of(1) }, 0);
		child.exit(0);
		await syscall(proc, 'wait', child.pid);

		const pid_of = (fd: number): string => fs.readFileSync(`/proc/${proc.pid}/fdinfo/${fd}`, 'utf8').split('\n')[3];

		// Even the one that is gone has one
		const message = await receive(second, 10, 0, 100);
		assert.ok(typeof message == 'object');
		const [{ type, data }] = read_control(message.control);
		assert.equal(type, ControlType.Pidfd);
		assert.equal(pid_of(new Int32Array(data.slice().buffer)[0]), 'Pid:\t-1');

		await syscall(proc, 'sendmsg', first, { data: Uint8Array.of(1) }, 0);
		const truncated = await receive(second, 10, 0, 16);
		assert.ok(typeof truncated == 'object');
		assert.equal(truncated.flags, MessageFlag.ControlTruncated);

		assert.equal(await syscall(proc, 'getsockopt', first, SOL_SOCKET, SocketOption.PeerPidfd, 4), 0);
		assert.equal(pid_of(new Int32Array(region_of(proc).buffer)[0]), `Pid:\t${proc.pid}`);
		assert.equal(await syscall(proc, 'getsockopt', first, SOL_SOCKET, SocketOption.PeerPidfd, 2), -Errno.EINVAL);
		const alone = await syscall(proc, 'socket', Unix, SocketType.Stream, 0);
		assert.equal(await syscall(proc, 'getsockopt', alone, SOL_SOCKET, SocketOption.PeerPidfd, 4), -Errno.ENODATA);
	});
});
