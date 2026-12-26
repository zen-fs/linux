// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FSContext } from '@zenfs/core';
import { InMemoryStore, StoreFS } from '@zenfs/core';
import { O_NONBLOCK, O_RDWR, S_IFSOCK } from '@zenfs/core/constants';
import type { IoctlContext } from '@zenfs/core/internal/ioctl';
import type { Handle } from '@zenfs/core/vfs/file';
import { toFD } from '@zenfs/core/vfs/file';
import { cacheOf } from '@zenfs/core/vfs/vcache';
import type { Message, ReceivedMessage as ReceivedData } from '@zenfs/linux/uapi/socket';
import { AF_MAX, maxAddressSize, MessageFlag, ShutdownMode, SOCK_MAX, SocketFlag, SocketType, SOL_SOCKET } from '@zenfs/linux/uapi/socket';
import { withErrno } from 'kerium';
import type { DeviceIoctl, FileOperations } from '../fs/devtmpfs.js';
import { DeviceHandle, OpenDeviceFile } from '../fs/file.js';
import type { Module } from '../module.js';
import type { Process } from '../process.js';
import { WaitQueue } from '../wait.js';
import type { ControlData } from './core/scm.js';
import { scm_destroy } from './core/scm.js';
import type { Sock } from './core/sock.js';
import { sk_getsockopt, sk_setsockopt } from './core/sock.js';

export interface ReceivedMessage extends ReceivedData {
	/** What becomes control data once there is a process to give it to. Anything in it has to be used or destroyed. */
	scm?: ControlData;
}

/**
 * What a protocol does for its sockets, i.e. `struct proto_ops`.
 *
 * An operation that is left out fails with `EOPNOTSUPP`, like the `sock_no_*` ones.
 * Addresses and options are the bytes of whatever structure the protocol has for them.
 * An operation that waits has to be told which process is waiting, so a signal can interrupt it.
 */
export interface ProtoOps {
	readonly family: number;
	readonly owner?: Module;
	/** Called once, which can be while another operation is still waiting */
	release(socket: Socket): void | Promise<void>;
	bind?(socket: Socket, address: Uint8Array, proc?: Process): void;
	/** @param flags `O_NONBLOCK`, or 0 */
	connect?(socket: Socket, address: Uint8Array, flags: number, proc?: Process): void | Promise<void>;
	/**
	 * Take a connection and give it to `accepted`, which doesn't have a `sk` yet.
	 * @param flags `O_NONBLOCK`, or 0
	 */
	accept?(socket: Socket, accepted: Socket, flags: number, proc?: Process): void | Promise<void>;
	/** @param peer whether to get the address of the other end instead */
	getname?(socket: Socket, peer: boolean): Uint8Array;
	/** Connect two sockets to each other */
	socketpair?(first: Socket, second: Socket, proc?: Process): void;
	/** The `EPOLL*` mask. What changes it has to wake up the `wait` of the socket's `sk`. */
	poll?(socket: Socket, events: number): number;
	/** By command. The socket is the file's `private_data`. */
	readonly ioctl?: Record<number, DeviceIoctl<Socket>>;
	listen?(socket: Socket, backlog: number, proc?: Process): void;
	shutdown?(socket: Socket, how: number): void | Promise<void>;
	setsockopt?(socket: Socket, level: number, option: number, value: Uint8Array): void | Promise<void>;
	/** @returns the whole value, no matter how much room there is for it */
	getsockopt?(socket: Socket, level: number, option: number): Uint8Array;
	/** @param message has to be copied if it is kept @returns how many bytes were sent */
	sendmsg?(socket: Socket, message: Message, flags: number, proc?: Process): number | Promise<number>;
	/** @param length how much data there is room for */
	recvmsg?(socket: Socket, length: number, flags: number, proc?: Process): ReceivedMessage | Promise<ReceivedMessage>;
}

/** A protocol family, i.e. `struct net_proto_family` */
export interface NetProtoFamily {
	readonly family: number;
	readonly owner?: Module;
	/** Set the socket's `ops` and `sk` */
	create(socket: Socket, protocol: number, proc?: Process): void;
}

/** What a socket descriptor refers to, i.e. `struct socket` */
export class Socket {
	/** Set by the family's `create` */
	public ops!: ProtoOps;

	public sk!: Sock;

	/** Whatever is sleeping on the socket */
	public readonly wait: WaitQueue = new WaitQueue();

	/** Only set once the socket has a descriptor */
	public file?: OpenDeviceFile;

	public constructor(public readonly type: SocketType) {}
}

/** The most connections that can wait to be accepted, i.e. `SOMAXCONN` */
const max_connections = 4096;

const net_families = new Map<number, NetProtoFamily>();

/**
 * Add a protocol family.
 * @throws EEXIST when there is one with that number
 */
export function sock_register(family: NetProtoFamily): void {
	if (family.family < 0 || family.family >= AF_MAX) throw withErrno('ENOBUFS');
	if (net_families.has(family.family)) throw withErrno('EEXIST');
	net_families.set(family.family, family);
}

export function sock_unregister(family: number): void {
	net_families.delete(family);
}

/** Make a socket without a descriptor, i.e. `__sock_create`. It has to be released. */
export function sock_create(family: number, type: number, protocol: number, proc?: Process): Socket {
	if (family < 0 || family >= AF_MAX) throw withErrno('EAFNOSUPPORT');
	if (type < 0 || type >= SOCK_MAX) throw withErrno('EINVAL');

	const net_family = net_families.get(family);
	if (!net_family) throw withErrno('EAFNOSUPPORT');

	const socket = new Socket(type);
	net_family.create(socket, protocol, proc);
	if (socket.ops.owner?.try_ref() === false) {
		void socket.ops.release(socket);
		throw withErrno('EAFNOSUPPORT');
	}
	return socket;
}

export async function sock_release(socket: Socket): Promise<void> {
	try {
		await socket.ops.release(socket);
	} finally {
		socket.ops.owner?.unref();
	}
}

/** The `ops` of a socket have to be there to be used, i.e. what `sock_no_*` are for */
function operation<K extends keyof ProtoOps>(socket: Socket, name: K): NonNullable<ProtoOps[K]> {
	const found = socket.ops[name];
	if (!found) throw withErrno('ENOTSUP');
	return found;
}

function check_address(address: Uint8Array): void {
	if (address.byteLength > maxAddressSize) throw withErrno('EINVAL');
}

function is_nonblocking(socket: Socket): boolean {
	return !!((socket.file?.flags ?? 0) & O_NONBLOCK);
}

function message_flags(socket: Socket, flags: number): number {
	return is_nonblocking(socket) ? flags | MessageFlag.DontWait : flags;
}

export function sock_bind(socket: Socket, address: Uint8Array, proc?: Process): void {
	check_address(address);
	operation(socket, 'bind')(socket, address, proc);
}

export async function sock_connect(socket: Socket, address: Uint8Array, proc?: Process): Promise<void> {
	check_address(address);
	await operation(socket, 'connect')(socket, address, is_nonblocking(socket) ? O_NONBLOCK : 0, proc);
}

export function sock_listen(socket: Socket, backlog: number, proc?: Process): void {
	operation(socket, 'listen')(socket, Math.min(backlog >>> 0, max_connections), proc);
}

/** Make two sockets that are connected to each other, i.e. `__sys_socketpair`. Both have to be released. */
export async function sock_create_pair(family: number, type: number, protocol: number, proc?: Process): Promise<[Socket, Socket]> {
	const first = sock_create(family, type, protocol, proc);
	let second: Socket | undefined;
	try {
		second = sock_create(family, type, protocol, proc);
		operation(first, 'socketpair')(first, second, proc);
		return [first, second];
	} catch (error) {
		await sock_release(first);
		if (second) await sock_release(second);
		throw error;
	}
}

/** Wait for a connection, i.e. `do_accept`. The socket this makes has to be released. */
export async function sock_accept(socket: Socket, proc?: Process): Promise<Socket> {
	const accept = operation(socket, 'accept');

	const accepted = new Socket(socket.type);
	accepted.ops = socket.ops;
	await accept(socket, accepted, is_nonblocking(socket) ? O_NONBLOCK : 0, proc);
	accepted.ops.owner?.ref();
	return accepted;
}

export function sock_getname(socket: Socket, peer: boolean): Uint8Array {
	return operation(socket, 'getname')(socket, peer);
}

export async function sock_shutdown(socket: Socket, how: ShutdownMode): Promise<void> {
	if (how < ShutdownMode.Read || how > ShutdownMode.ReadWrite) throw withErrno('EINVAL');
	await operation(socket, 'shutdown')(socket, how);
}

/** @param length how much room there is for the value */
export function sock_getsockopt(socket: Socket, level: number, option: number, length: number, proc?: Process): Uint8Array {
	if (length < 0) throw withErrno('EINVAL');
	const value = level == SOL_SOCKET ? sk_getsockopt(socket.sk, option, length, proc) : operation(socket, 'getsockopt')(socket, level, option);
	return value.subarray(0, length);
}

export async function sock_setsockopt(socket: Socket, level: number, option: number, value: Uint8Array, proc?: Process): Promise<void> {
	if (level == SOL_SOCKET) sk_setsockopt(socket.sk, option, value, proc);
	else await operation(socket, 'setsockopt')(socket, level, option, value);
}

export async function sock_sendmsg(socket: Socket, message: Message, flags: number = 0, proc?: Process): Promise<number> {
	if (message.name) check_address(message.name);
	return await operation(socket, 'sendmsg')(socket, message, message_flags(socket, flags), proc);
}

export async function sock_recvmsg(socket: Socket, length: number, flags: number = 0, proc?: Process): Promise<ReceivedMessage> {
	return await operation(socket, 'recvmsg')(socket, length, message_flags(socket, flags), proc);
}

/** What `read` does on a socket, i.e. `sock_read_iter` */
export async function sock_read(socket: Socket, length: number, proc?: Process): Promise<Uint8Array> {
	if (!length) return new Uint8Array();
	const { data, scm } = await sock_recvmsg(socket, length, 0, proc);
	if (scm) scm_destroy(scm);
	return data;
}

/** What `write` does on a socket, i.e. `sock_write_iter` */
export async function sock_write(socket: Socket, data: Uint8Array, proc?: Process): Promise<number> {
	return await sock_sendmsg(socket, { data }, socket.type == SocketType.SequentialPacket ? MessageFlag.EndOfRecord : 0, proc);
}

/** Socket operations return promises even when they don't have to wait */
function assert_can_wait(nowait: boolean): void {
	if (nowait) throw withErrno('ENOTSUP');
}

const socket_file_ops: FileOperations<Socket> = {
	stream: true,
	async read({ private_data: socket }, buffer, start, end, nowait) {
		assert_can_wait(nowait);
		const data = await sock_read(socket, Math.min(buffer.byteLength, end - start));
		buffer.set(data);
		return data.byteLength;
	},
	async write({ private_data: socket }, buffer, offset, nowait) {
		assert_can_wait(nowait);
		return await sock_write(socket, buffer);
	},
	poll: ({ private_data: socket }, events) => socket.ops.poll?.(socket, events) ?? 0,
	poll_wait: ({ private_data: socket }) => socket.sk.wait,
	async release({ path, private_data: socket }) {
		sockfs.unlinkSync(path);
		await sock_release(socket);
	},
};

/**
 * The file system sockets live on, which is never mounted.
 * There is one, the way there is one `sock_mnt`.
 */
export class SockFS extends StoreFS<InMemoryStore> {
	protected next = 1;

	public constructor() {
		const store = new InMemoryStore(0x1000000, 'sockfs');
		Object.assign(store, { name: 'sockfs', type: 0x534f434b });
		super(store);
		this.readySync();
	}

	/** Make the file for a socket, i.e. `sock_alloc_file` */
	public create_file($: FSContext, socket: Socket, flags: number): DeviceHandle {
		const minor = this.next++;
		const path = `/${minor}`;
		const inode = this.createFileSync(path, { mode: S_IFSOCK | 0o777, uid: $.credentials.euid, gid: $.credentials.egid });

		const file = new OpenDeviceFile({ ...socket_file_ops, ioctl: socket.ops.ioctl }, path, inode, { major: 0, minor }, flags);
		file.private_data = socket;
		socket.file = file;
		void file.open();

		return new DeviceHandle($, `socket:[${minor}]`, path, flags, cacheOf(this).ref(path, inode), file);
	}

	public ioctlSync(context: IoctlContext, command: number, ...args: unknown[]): unknown {
		const file = context.file instanceof DeviceHandle ? context.file.file : undefined;
		const op = file?.find_ioctl(command);
		return file && op ? file.ioctlSync(op, context, command, args) : super.ioctlSync(context, command, ...args);
	}

	public async ioctl(context: IoctlContext, command: number, ...args: unknown[]): Promise<unknown> {
		const file = context.file instanceof DeviceHandle ? context.file.file : undefined;
		const op = file?.find_ioctl(command);
		return file && op ? await file.ioctl(op, context, command, args) : await super.ioctl(context, command, ...args);
	}
}

export const sockfs = new SockFS();

/**
 * Give a socket a descriptor, which releases it once it is closed.
 * @param flags only `SOCK_NONBLOCK` is used
 */
export function sock_map_fd($: FSContext, socket: Socket, flags: number): number {
	return toFD(sockfs.create_file($, socket, O_RDWR | (flags & SocketFlag.NonBlocking)), $);
}

/** @returns nothing when the handle isn't a socket's */
export function sock_from_file(handle: Handle): Socket | undefined {
	if (!(handle instanceof DeviceHandle)) return;
	const { private_data } = handle.file;
	return private_data instanceof Socket ? private_data : undefined;
}
