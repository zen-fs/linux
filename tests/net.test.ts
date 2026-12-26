// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_NONBLOCK, O_RDWR } from '@zenfs/core/constants';
import type { NetProtoFamily, ProtoOps, Socket } from '@zenfs/linux';
import {
	EPOLLHUP,
	EPOLLIN,
	EPOLLOUT,
	execve,
	Process,
	set_thread_factory,
	ShutdownFlag,
	Signal,
	skb_recv_datagram,
	Sock,
	sock_register,
	sock_unregister,
	wait_event,
} from '@zenfs/linux';
import { FcntlCommand, FD_CLOEXEC } from '@zenfs/linux/uapi/abi';
import * as abi from '@zenfs/linux/uapi/socket';
import { Errno, withErrno } from 'kerium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { after, before, suite, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { boot, make_process, region_of, register_device, syscall } from './common.ts';
import { assemble, run_program } from './guest/wasm.ts';

/** A family whose addresses are a family and one byte, with connected packets within the process */
const AF_LOOP = 20;

class LoopSock extends Sock {
	name = 0;
	peer?: LoopSock;
	listening = false;
	closed = false;
	readonly pending: LoopSock[] = [];

	get connected(): boolean {
		return !!this.peer && !this.peer.closed;
	}
}

const listeners = new Map<number, LoopSock>();
const released: string[] = [];
const sk_of = (socket: Socket): LoopSock => socket.sk as LoopSock;
const loop_address = (name: number): Uint8Array => Uint8Array.of(AF_LOOP, 0, name);

const loop_ops: ProtoOps = {
	family: AF_LOOP,
	release(socket) {
		const sk = sk_of(socket);
		sk.closed = true;
		listeners.delete(sk.name);
		sk.peer?.wait.wake_up();
		sk.wait.wake_up();
		released.push(`${sk.name}`);
	},
	bind(socket, address) {
		sk_of(socket).name = address[2];
	},
	listen(socket) {
		sk_of(socket).listening = true;
		listeners.set(sk_of(socket).name, sk_of(socket));
	},
	async connect(socket, address, flags, proc) {
		const sk = sk_of(socket);
		const listener = listeners.get(address[2]);
		if (!listener) throw withErrno('ECONNREFUSED');
		listener.pending.push(sk);
		listener.wait.wake_up();
		if (flags) throw withErrno('EINPROGRESS');
		await wait_event(sk.wait, () => sk.connected, proc);
	},
	async accept(socket, accepted, flags, proc) {
		const sk = sk_of(socket);
		if (flags && !sk.pending.length) throw withErrno('EAGAIN');
		await wait_event(sk.wait, () => sk.pending.length > 0 || sk.closed, proc);
		const peer = sk.pending.shift();
		if (!peer) throw withErrno('EINVAL');
		const made = new LoopSock(accepted, AF_LOOP, 0);
		Object.assign(made, { name: sk.name, peer });
		accepted.sk = made;
		peer.peer = made;
		peer.wait.wake_up();
	},
	getname(socket, peer) {
		const sk = sk_of(socket);
		if (peer && !sk.peer) throw withErrno('ENOTCONN');
		return loop_address(peer ? sk.peer!.name : sk.name);
	},
	poll(socket) {
		const sk = sk_of(socket);
		return (sk.receive_queue.length || sk.pending.length ? EPOLLIN : 0) | (sk.connected ? EPOLLOUT : 0) | (sk.peer?.closed ? EPOLLHUP : 0);
	},
	shutdown(socket, how) {
		if (how != abi.ShutdownMode.Write) sk_of(socket).shutdown |= ShutdownFlag.Receive;
		socket.wait.wake_up();
	},
	sendmsg(socket, { data, control }) {
		const sk = sk_of(socket);
		if (!sk.connected) throw withErrno('ENOTCONN');
		sk.peer!.queue_receive(data.slice());
		if (control) sk.peer!.queue_receive(control.slice());
		return data.byteLength;
	},
	async recvmsg(socket, length, flags, proc) {
		const sk = sk_of(socket);
		const packet = (await skb_recv_datagram(sk, flags, proc)) ?? new Uint8Array();
		return {
			data: packet.slice(0, length),
			length: flags & abi.MessageFlag.Truncated ? packet.byteLength : undefined,
			flags: packet.byteLength > length ? abi.MessageFlag.Truncated : 0,
			name: sk.peer && loop_address(sk.peer.name),
			control: Uint8Array.of(7, 8),
		};
	},
};

const loop_family: NetProtoFamily = {
	family: AF_LOOP,
	create(socket, protocol) {
		if (protocol == 9) throw withErrno('EPROTONOSUPPORT');
		socket.ops = protocol == 1 ? { family: AF_LOOP, release() {} } : loop_ops;
		socket.sk = new LoopSock(socket, AF_LOOP, protocol);
	},
};

before(async () => {
	await boot();
	sock_register(loop_family);
});
after(() => sock_unregister(AF_LOOP));

const make_socket = (proc: Process, flags: number = 0): Promise<number> =>
	syscall(proc, 'socket', AF_LOOP, abi.SocketType.SequentialPacket | flags, 0);

async function make_listener(proc: Process, name: number, flags: number = 0): Promise<number> {
	const fd = await make_socket(proc, flags);
	assert.equal(await syscall(proc, 'bind', fd, loop_address(name)), 0);
	assert.equal(await syscall(proc, 'listen', fd, 1), 0);
	return fd;
}

async function make_pair(proc: Process, name: number): Promise<[number, number]> {
	const listener = await make_listener(proc, name);
	const client = await make_socket(proc);
	const [connected, accepted] = await Promise.all([syscall(proc, 'connect', client, loop_address(name)), syscall(proc, 'accept', listener, 0)]);
	assert.equal(connected, 0);
	return [client, accepted];
}

function received(proc: Process) {
	return abi.read_received(region_of(proc));
}

suite('Making sockets', () => {
	test('what is not supported', async () => {
		const proc = make_process();
		assert.equal(await syscall(proc, 'socket', abi.AddressFamily.Inet, abi.SocketType.Stream, 0), -Errno.EAFNOSUPPORT);
		assert.equal(await syscall(proc, 'socket', -1, abi.SocketType.Stream, 0), -Errno.EAFNOSUPPORT);
		assert.equal(await syscall(proc, 'socket', AF_LOOP, 12, 0), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'socket', AF_LOOP, abi.SocketType.Stream | 0x100, 0), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'socket', AF_LOOP, abi.SocketType.Stream, 9), -Errno.EPROTONOSUPPORT);
		assert.throws(() => sock_register(loop_family), { code: 'EEXIST' });
	});

	test('a descriptor like any other', async () => {
		const proc = make_process();
		const fd = await make_socket(proc, abi.SocketFlag.CloseOnExec);
		assert.equal(await syscall(proc, 'fstat', fd), 144);
		assert.equal(new DataView(region_of(proc).buffer).getUint32(24, true) & 0o170000, 0o140000);

		await syscall(proc, 'bind', fd, loop_address(3));
		const copy = await syscall(proc, 'dup', fd);
		const child = make_process({ parent: proc });
		released.length = 0;
		await syscall(proc, 'close', fd);
		child.exit();
		assert.deepEqual(released, []);
		assert.equal(await syscall(proc, 'close', copy), 0);
		assert.deepEqual(released, ['3']);

		await syscall(proc, 'bind', await make_socket(proc), loop_address(4));
		proc.exit();
		await proc.exited;
		assert.deepEqual(released, ['3', '4']);
	});

	test('operations a protocol does not have, and files that are not sockets', async () => {
		const proc = make_process();
		const fd = await syscall(proc, 'socket', AF_LOOP, abi.SocketType.Stream, 1);
		assert.equal(await syscall(proc, 'listen', fd, 1), -Errno.ENOTSUP);
		assert.equal(await syscall(proc, 'write', fd, new Uint8Array(1), -1), -Errno.ENOTSUP);
		assert.equal(await syscall(proc, 'getsockopt', fd, 6, 1, 4), -Errno.ENOTSUP);

		const file = await syscall(proc, 'open', '/dev/null', O_RDWR, 0);
		assert.equal(await syscall(proc, 'listen', file, 1), -Errno.ENOTSOCK);
		assert.equal(await syscall(proc, 'listen', 99, 1), -Errno.EBADF);
		assert.equal(await syscall(proc, 'bind', fd, new Uint8Array(129)), -Errno.EINVAL);
	});
});

suite('Connections', () => {
	test('move packets both ways', async () => {
		const proc = make_process();
		const [client, server] = await make_pair(proc, 10);

		assert.equal(await syscall(proc, 'getpeername', client), 0);
		assert.deepEqual(region_of(proc), loop_address(10));
		assert.equal(await syscall(proc, 'getsockname', server), 0);
		assert.deepEqual(region_of(proc), loop_address(10));

		assert.equal(await syscall(proc, 'write', client, encodeUTF8('hello'), -1), 5);
		assert.equal(await syscall(proc, 'read', server, 100, -1), 5);
		assert.equal(decodeUTF8(region_of(proc)), 'hello');

		const reading = syscall(proc, 'read', client, 100, -1);
		assert.equal(await syscall(proc, 'sendmsg', server, { data: encodeUTF8('hi') }, 0), 2);
		assert.equal(await reading, 2);
	});

	test('recvmsg flags', async () => {
		const proc = make_process();
		const [client, server] = await make_pair(proc, 11);
		await syscall(proc, 'write', client, Uint8Array.of(1, 2, 3, 4), -1);

		assert.equal(await syscall(proc, 'recvmsg', server, 2, 1, abi.MessageFlag.Peek | abi.MessageFlag.Truncated), 4);
		assert.deepEqual(received(proc), {
			data: Uint8Array.of(1, 2),
			name: loop_address(0),
			control: Uint8Array.of(7),
			flags: abi.MessageFlag.Truncated | abi.MessageFlag.ControlTruncated,
		});

		assert.equal(await syscall(proc, 'recvmsg', server, 10, 2, 0), 4);
		assert.deepEqual(received(proc).data, Uint8Array.of(1, 2, 3, 4));
		assert.equal(received(proc).flags, 0);
		assert.equal(await syscall(proc, 'recvmsg', server, 10, 0, abi.MessageFlag.DontWait), -Errno.EAGAIN);
	});

	test('two blocked readers get a packet each', async () => {
		const proc = make_process();
		const [client, server] = await make_pair(proc, 12);
		const other = make_process({ parent: proc });
		const reads = [syscall(proc, 'read', server, 9, -1), syscall(other, 'read', server, 9, -1)];
		await setImmediate();
		await syscall(proc, 'write', client, new Uint8Array(1), -1);
		assert.equal(await Promise.race(reads), 1);
		await syscall(proc, 'write', client, new Uint8Array(2), -1);
		assert.deepEqual((await Promise.all(reads)).sort(), [1, 2]);
	});

	test('nonblocking, poll and timeouts', async () => {
		const proc = make_process();
		const listener = await make_listener(proc, 13, abi.SocketFlag.NonBlocking);
		assert.equal(await syscall(proc, 'accept', listener, 0), -Errno.EAGAIN);

		const client = await make_socket(proc, abi.SocketFlag.NonBlocking);
		const polling = syscall(proc, 'poll', [{ fd: listener, events: EPOLLIN }], -1);
		assert.equal(await syscall(proc, 'connect', client, loop_address(13)), -Errno.EINPROGRESS);
		assert.equal(await polling, 1);

		assert.equal(await syscall(proc, 'accept', listener, 0x4), -Errno.EINVAL);
		const server = await syscall(proc, 'accept', listener, abi.SocketFlag.NonBlocking);
		assert.equal(await syscall(proc, 'read', server, 1, -1), -Errno.EAGAIN);

		const blocking = await make_pair(proc, 14);
		const timeout = new abi.Timeval(new ArrayBuffer(16));
		timeout.usec = 20_000;
		assert.equal(
			await syscall(proc, 'setsockopt', blocking[0], abi.SOL_SOCKET, abi.SocketOption.ReceiveTimeoutOld, new Uint8Array(timeout.buffer)),
			0
		);
		assert.equal(await syscall(proc, 'read', blocking[0], 1, -1), -Errno.EAGAIN);
		await syscall(proc, 'getsockopt', blocking[0], abi.SOL_SOCKET, abi.SocketOption.ReceiveTimeoutOld, 16);
		assert.deepEqual([...new BigInt64Array(region_of(proc).buffer)], [0n, 20_000n]);
	});

	test('fcntl changes whether a socket is nonblocking', async () => {
		const proc = make_process();
		const fd = await make_listener(proc, 18);
		assert.equal(await syscall(proc, 'fcntl', fd, FcntlCommand.GetStatusFlags, 0), O_RDWR);
		assert.equal(await syscall(proc, 'fcntl', fd, FcntlCommand.SetStatusFlags, O_NONBLOCK), 0);
		assert.equal(await syscall(proc, 'accept', fd, 0), -Errno.EAGAIN);
		assert.equal(
			await syscall(proc, 'fcntl', await make_socket(proc, abi.SocketFlag.CloseOnExec), FcntlCommand.GetDescriptorFlags, 0),
			FD_CLOEXEC
		);
	});

	test('signals and shutting down end a wait', async () => {
		const proc = make_process();
		proc.catch_signal(Signal.USR1);
		const listener = await make_listener(proc, 15);
		const accepting = syscall(proc, 'accept', listener, 0);
		await setImmediate();
		proc.kill(Signal.USR1);
		assert.equal(await accepting, -Errno.EINTR);

		const [client, server] = await make_pair(proc, 16);
		const reading = syscall(proc, 'read', client, 1, -1);
		assert.equal(await syscall(proc, 'shutdown', client, 5), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'shutdown', client, abi.ShutdownMode.Read), 0);
		assert.equal(await reading, 0);

		const unconnected = syscall(proc, 'read', server, 1, -1);
		await syscall(proc, 'close', client);
		assert.equal(await unconnected, -Errno.ENOTCONN);
	});

	test('direct calls refuse to wait', async () => {
		const proc = make_process();
		const [client] = await make_pair(proc, 17);
		assert.throws(() => fs.readSync.call(proc.context, client, new Uint8Array(1), 0, 1, null), { code: 'ENOTSUP' });
	});
});

test('SOL_SOCKET options', async () => {
	const proc = make_process();
	const fd = await make_socket(proc);
	const get = async (option: number): Promise<number> => {
		assert.equal(await syscall(proc, 'getsockopt', fd, abi.SOL_SOCKET, option, 4), 0);
		return new Int32Array(region_of(proc).buffer)[0];
	};
	const set = (option: number, value: number) =>
		syscall(proc, 'setsockopt', fd, abi.SOL_SOCKET, option, new Uint8Array(new Int32Array([value]).buffer));

	assert.equal(await get(abi.SocketOption.Type), abi.SocketType.SequentialPacket);
	assert.equal(await get(abi.SocketOption.Domain), AF_LOOP);
	assert.equal(await get(abi.SocketOption.Error), 0);
	await set(abi.SocketOption.ReceiveBuffer, 1);
	assert.equal(await get(abi.SocketOption.ReceiveBuffer), 2304);
	await set(abi.SocketOption.SendBuffer, 5000);
	assert.equal(await get(abi.SocketOption.SendBuffer), 10000);
	assert.equal(await set(abi.SocketOption.Type, 1), -Errno.ENOPROTOOPT);
	assert.equal(await syscall(proc, 'setsockopt', fd, abi.SOL_SOCKET, abi.SocketOption.ReuseAddress, new Uint8Array(3)), -Errno.EINVAL);
	assert.equal(await syscall(proc, 'getsockopt', fd, abi.SOL_SOCKET, abi.SocketOption.Type, -1), -Errno.EINVAL);
	assert.equal(await syscall(proc, 'getsockopt', fd, abi.SOL_SOCKET, abi.SocketOption.Type, 1), 0);
	assert.equal(region_of(proc).byteLength, 1);
});

suite('Programs', () => {
	/** Run a program while the kernel's end of the connection sends two packets and gets one */
	async function serve<T>(name: number, run: () => Promise<T>): Promise<T> {
		const server = make_process();
		const accepting = syscall(server, 'accept', await make_listener(server, name), 0);
		const running = run();

		const connection = await accepting;
		assert.equal(await syscall(server, 'read', connection, 10, -1), 3);
		assert.deepEqual(region_of(server), Uint8Array.of(1, 2, 3));
		await syscall(server, 'write', connection, Uint8Array.of(4, 5), -1);
		await syscall(server, 'write', connection, Uint8Array.of(6, 7, 8), -1);

		return await running;
	}

	/** @returns what the guest wrote */
	async function run_guest(address: Uint8Array): Promise<Uint8Array> {
		const output: number[] = [];
		const { path } = register_device('net-guest', { write: (file, buffer) => void output.push(...buffer) });

		set_thread_factory(() => {
			const worker = new Worker(new URL('./guest/net.ts', import.meta.url), { workerData: { address } });
			return {
				post: message => worker.postMessage(message),
				terminate: () => void worker.terminate(),
				onMessage: handler => void worker.on('message', handler),
				onExit: handler => void worker.on('exit', handler),
				onError: handler => void worker.on('error', handler),
			};
		});

		fs.mkdirSync('/bin', { recursive: true });
		for (const file of ['/bin/node', '/bin/guest']) fs.writeFileSync(file, 'guest', { mode: 0o755 });

		const proc = new Process({ console: path });
		await execve(proc, '/bin/guest');
		assert.equal(await proc.exited, 0);
		return new Uint8Array(output);
	}

	test('in JavaScript', async () => {
		assert.deepEqual(JSON.parse(decodeUTF8(await serve(20, () => run_guest(loop_address(20))))), {
			first: [2, AF_LOOP, 0, 20],
			buffer: [4, 5, 0, 0],
			second: [2, abi.MessageFlag.Truncated, 6, 7],
			type: [abi.SocketType.SequentialPacket, 0, 0, 0],
			peer: [AF_LOOP, 0, 20],
		});
	});

	test('in WebAssembly', async () => {
		const data = new Uint8Array(512);
		const words = new Uint32Array(data.buffer);
		data.set(loop_address(21), 128);
		data.set([1, 2, 3], 136);
		words[144 / 4] = 2; // room for an address
		words[148 / 4] = 128; // room for an option
		// struct msghdr for sending the 3 bytes in two parts
		words.set([0, 0, 192, 2, 0, 0, 0, 0, 0], 152 / 4);
		words.set([136, 1, 137, 2], 192 / 4);
		// struct msghdr for receiving 2 bytes in two parts
		words.set([260, 28, 244, 2, 0, 288, 8, 0, 0], 208 / 4);
		words.set([300, 1, 304, 1], 244 / 4);

		const wasm = assemble(
			[
				{ name: 'SYS_socket', args: [AF_LOOP, abi.SocketType.SequentialPacket, 0] },
				{ name: 'SYS_connect', args: [3, 128, 3] },
				{ name: 'SYS_sendmsg', args: [3, 152, 0] },
				{ name: 'SYS_recvfrom', args: [3, 320, 8, 0, 328, 144] },
				{ name: 'SYS_recvmsg', args: [3, 208, 0] },
				{ name: 'SYS_getsockopt', args: [3, abi.SOL_SOCKET, abi.SocketOption.Type, 336, 148] },
				{ name: 'SYS_setsockopt', args: [3, abi.SOL_SOCKET, abi.SocketOption.ReuseAddress, 336, 4] },
				{ name: 'SYS_accept4', args: [3, 0, 0, 1] },
				{ name: 'SYS_fcntl', args: [3, FcntlCommand.SetStatusFlags, O_NONBLOCK] },
				{ name: 'SYS_fcntl', args: [3, FcntlCommand.GetStatusFlags, 0] },
				{ name: 'SYS_recvfrom', args: [3, 320, 8, 0, 0, 0] },
			],
			data,
			512
		);

		const memory = await serve(21, () => run_program(wasm));
		const after = new Uint32Array(memory.buffer);
		assert.deepEqual(
			[...new BigInt64Array(memory.buffer, 0, 11)],
			[...[3n, 0n, 3n, 2n, 2n, 0n, 0n, -BigInt(Errno.EINVAL)], ...[0n, BigInt(O_RDWR | O_NONBLOCK), -BigInt(Errno.EAGAIN)]]
		);
		assert.deepEqual([...memory.subarray(320, 322)], [4, 5]);
		assert.deepEqual([...memory.subarray(328, 331)], [AF_LOOP, 0, 0]);
		assert.equal(after[144 / 4], 3);
		assert.deepEqual([memory[300], memory[304]], [6, 7]);
		assert.deepEqual([...memory.subarray(260, 263)], [...loop_address(21)]);
		assert.deepEqual([...after.subarray(208 / 4, 244 / 4)], [260, 3, 244, 2, 0, 288, 2, 0, abi.MessageFlag.Truncated]);
		assert.deepEqual([...memory.subarray(288, 290)], [7, 8]);
		assert.equal(after[336 / 4], abi.SocketType.SequentialPacket);
		assert.equal(after[148 / 4], 4);
	});
});
