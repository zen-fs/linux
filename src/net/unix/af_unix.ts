// SPDX-License-Identifier: LGPL-3.0-or-later
/** Sockets between processes. @see `<linux>/net/unix/af_unix.c` */
import { O_RDONLY, O_WRONLY, S_IFSOCK } from '@zenfs/core/constants';
import { isSocket } from '@zenfs/core/internal/inode';
import type { Handle } from '@zenfs/core/vfs/file';
import * as vfs from '@zenfs/core/vfs/sync';
import type { VNode } from '@zenfs/core/vfs/vnode';
import { Ioctl } from '@zenfs/linux/uapi/abi';
import type { Message } from '@zenfs/linux/uapi/socket';
import { AddressFamily, maxUnixPath, MessageFlag, sockaddr_un, SocketType } from '@zenfs/linux/uapi/socket';
import { withErrno } from 'kerium';
import { decodeUTF8 } from 'utilium';
import type { DeviceIoctl } from '../../fs/devtmpfs.js';
import { EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLOUT, EPOLLRDHUP } from '../../fs/devtmpfs.js';
import type { Process } from '../../process.js';
import { Signal } from '../../signal.js';
import { ksys } from '../../syscall/table.js';
import { wait_event_any, WaitQueue } from '../../wait.js';
import type { ControlData } from '../core/scm.js';
import { credentials_of, scm_destroy, scm_send } from '../core/scm.js';
import { SHUTDOWN_MASK, ShutdownFlag, Sock } from '../core/sock.js';
import type { ProtoOps, ReceivedMessage } from '../socket.js';
import { Socket } from '../socket.js';

/** `/proc/sys/net/unix` */
export const unix_limits = {
	/** How many datagrams can wait at a new socket */
	max_dgram_qlen: 10,
};

/** The size of an address without a path, i.e. `offsetof(struct sockaddr_un, sun_path)` */
const family_size = 2;

/** Something that was sent, i.e. a `struct sk_buff` along with its `struct unix_skb_parms` */
interface UnixPacket extends ControlData {
	/** What wasn't received yet */
	data: Uint8Array;
	/** How much of the sender's buffer this takes up until it is gone, in bytes */
	readonly size: number;
	readonly sender: UnixSock;
	readonly timestamp: number;
}

/** i.e. `struct unix_sock` */
export class UnixSock extends Sock {
	public state: 'closed' | 'listening' | 'connected' = 'closed';

	/** What the socket is connected to */
	public peer?: UnixSock;

	/** As a `struct sockaddr_un` */
	public address?: Uint8Array;

	/** The file that the socket is bound to, which is only set for the one that was bound */
	public file?: Handle;

	/** Everything that was sent to the socket */
	public packets: UnixPacket[] = [];

	/** What has to be accepted. The other ends are connected already. */
	public pending: UnixSock[] = [];

	public backlog: number = unix_limits.max_dgram_qlen;

	/** Woken when the socket has room for more, i.e. `peer_wait` */
	public readonly peer_wait = new WaitQueue();

	public dead: boolean = false;

	public constructor(
		public readonly socket: Socket,
		protocol: number
	) {
		super(socket, AddressFamily.Unix, protocol);
	}

	public get connected(): boolean {
		return this.state == 'connected';
	}

	public override get accepts_connections(): boolean {
		return this.state == 'listening';
	}

	public override get rmem(): number {
		return this.packets.reduce((total, { data }) => total + data.byteLength, 0);
	}

	/** Whether a sender has to wait, i.e. `unix_recvq_full` */
	public get full(): boolean {
		return this.packets.length + this.pending.length > this.backlog;
	}

	/** i.e. `unix_writable` */
	public get writable(): boolean {
		return this.state != 'listening' && this.wmem * 4 <= this.sndbuf;
	}

	/** Get rid of a packet, i.e. `sock_wfree` */
	public free_packet(packet: UnixPacket): void {
		scm_destroy(packet);
		packet.sender.wmem -= packet.size;
		packet.sender.wait.wake_up();
		this.peer_wait.wake_up();
	}

	public change(shutdown: number): void {
		this.shutdown |= shutdown;
		this.wait.wake_up();
		this.peer_wait.wake_up();
	}
}

/** The sockets that are bound to files */
const bound_files = new WeakMap<VNode, UnixSock>();

/** The sockets with names that aren't files, which every type of socket has its own of */
const abstract_names = new Map<string, UnixSock>();

function abstract_name({ type }: Sock, address: Uint8Array): string {
	return `${type}:${address.subarray(family_size).toHex()}`;
}

function family_of(address: Uint8Array): AddressFamily {
	return address[0] | (address[1] << 8);
}

/** The parts of an address @returns nothing for the path of an abstract one */
function read_address(address: Uint8Array): { address: Uint8Array; path?: string } {
	if (address.byteLength <= family_size || address.byteLength > family_size + maxUnixPath) throw withErrno('EINVAL');
	if (family_of(address) != AddressFamily.Unix) throw withErrno('EINVAL');
	if (!address[family_size]) return { address };

	const name = address.subarray(family_size);
	const end = name.indexOf(0);
	const path = decodeUTF8(end < 0 ? name : name.subarray(0, end));
	return { address: sockaddr_un(path), path };
}

function require_process(proc: Process | undefined): Process {
	if (!proc) throw withErrno('EINVAL');
	return proc;
}

/**
 * Find the socket at an address, i.e. `unix_find_other`.
 * @throws ECONNREFUSED when nothing is there
 * @throws EPROTOTYPE when it is another type of socket
 */
function find_other(sk: UnixSock, name: Uint8Array, proc?: Process): UnixSock {
	const { address, path } = read_address(name);
	let other: UnixSock | undefined;

	if (path === undefined) other = abstract_names.get(abstract_name(sk, address));
	else {
		using handle = vfs.open(require_process(proc).context, path, { flag: O_WRONLY, allowDirectory: true });
		if (isSocket(handle.inode)) other = bound_files.get(handle.vnode);
	}

	if (!other) throw withErrno('ECONNREFUSED');
	if (other.type != sk.type) throw withErrno('EPROTOTYPE');
	return other;
}

/** Make the file for a socket, i.e. `unix_bind_bsd` */
function bind_file(sk: UnixSock, path: string, proc: Process): void {
	try {
		void ksys(proc, 'mknod', path, S_IFSOCK | 0o777, 0);
	} catch (error) {
		throw (error as { code?: string }).code == 'EEXIST' ? withErrno('EADDRINUSE') : error;
	}

	sk.file = vfs.open(proc.context, path, { flag: O_RDONLY, preserveSymlinks: true });
	bound_files.set(sk.file.vnode, sk);
}

/** Whether who sent something matters to a socket, i.e. `unix_may_passcred` */
const passes_sender = (sk: UnixSock): boolean => sk.pass_credentials || sk.pass_pidfd;

/** Give a socket a name if others need to know where to answer, i.e. `unix_autobind` */
function autobind(sk: UnixSock): void {
	if (sk.address || !passes_sender(sk)) return;

	while (!sk.address) {
		const number = crypto.getRandomValues(new Uint32Array(1))[0] & 0xfffff;
		const address = sockaddr_un('\0' + number.toString(16).padStart(5, '0'));
		const name = abstract_name(sk, address);
		if (abstract_names.has(name)) continue;
		abstract_names.set(name, sk);
		sk.address = address;
	}
}

const sk_of = ({ sk }: Socket): UnixSock => sk as UnixSock;

export function unix_create(ops: ProtoOps, socket: Socket, protocol: number): void {
	if (protocol && (protocol as AddressFamily) != AddressFamily.Unix) throw withErrno('EPROTONOSUPPORT');
	if (![SocketType.Stream, SocketType.Datagram, SocketType.SequentialPacket].includes(socket.type)) throw withErrno('ESOCKTNOSUPPORT');
	socket.ops = ops;
	socket.sk = new UnixSock(socket, 0);
}

/** Close a socket, i.e. `unix_release_sock` */
function release_sock(sk: UnixSock, was_accepted: boolean = true): void {
	const { peer, pending } = sk;
	if (sk.dead) return;

	if (sk.file) {
		bound_files.delete(sk.file.vnode);
		sk.file.closeSync();
		sk.file = undefined;
	} else if (sk.address && abstract_names.get(abstract_name(sk, sk.address)) === sk) {
		abstract_names.delete(abstract_name(sk, sk.address));
	}

	sk.dead = true;
	sk.state = 'closed';
	sk.peer = undefined;

	if (peer && sk.type != SocketType.Datagram) {
		if (sk.packets.length || !was_accepted) peer.error = withErrno('ECONNRESET');
		peer.change(SHUTDOWN_MASK);
	}

	for (const packet of sk.packets.splice(0)) sk.free_packet(packet);
	sk.pending = [];
	for (const embryo of pending) release_sock(embryo, false);
	sk.change(SHUTDOWN_MASK);
}

/** Whether a socket only takes datagrams from another one, i.e. not `unix_may_send` */
function is_taken({ peer }: UnixSock, by: UnixSock): boolean {
	return !!peer && peer !== by;
}

/** Wait for something about a socket @throws EAGAIN when it takes too long */
async function wait_for(queues: WaitQueue[], condition: () => boolean, proc: Process | undefined, flags: number, timeout: number): Promise<void> {
	if (!(await wait_event_any(queues, condition, proc, flags & MessageFlag.DontWait ? 0 : timeout))) throw withErrno('EAGAIN');
}

/** Send one packet, i.e. `unix_dgram_sendmsg` */
async function send_datagram(sk: UnixSock, { name, data }: Message, sent: ControlData, flags: number, proc?: Process): Promise<number> {
	if (name) read_address(name);
	autobind(sk);
	if (data.byteLength > sk.sndbuf - 32) throw withErrno('EMSGSIZE');

	let other!: UnixSock;

	const can_send = (): boolean => {
		sk.throw_error();
		if (sk.shutdown & ShutdownFlag.Send) throw withErrno('EPIPE');

		const found = name ? find_other(sk, name, proc) : sk.peer;
		if (!found) throw withErrno('ENOTCONN');
		other = found;
		if (is_taken(other, sk)) throw withErrno('EPERM');

		if (other.dead) {
			sk.peer = undefined;
			sk.state = 'closed';
			throw withErrno('ECONNREFUSED');
		}

		if (other.shutdown & ShutdownFlag.Receive) throw withErrno('EPIPE');
		return sk.wmem < sk.sndbuf && (other === sk || other.peer === sk || !other.full);
	};

	while (!can_send()) {
		const target = other;
		await wait_for([sk.wait, target.peer_wait], () => can_send() || other !== target, proc, flags, sk.sndtimeo);
	}

	const wanted = other.filter_packet(data);
	if (wanted) queue_packet(sk, other, wanted.slice(), sent, proc);
	else scm_destroy(sent);
	return data.byteLength;
}

function queue_packet(sk: UnixSock, other: UnixSock, data: Uint8Array, { files, credentials }: ControlData, proc?: Process): void {
	sk.wmem += data.byteLength;
	other.packets.push({
		...{ data, size: data.byteLength, sender: sk, files, timestamp: Date.now() },
		credentials: credentials ?? credentials_of(proc),
	});
	other.wait.wake_up();
}

/** Send any amount of data, i.e. `unix_stream_sendmsg` */
async function send_stream(sk: UnixSock, { name, data }: Message, control: ControlData, flags: number, proc?: Process): Promise<number> {
	if (name) throw withErrno(sk.connected ? 'EISCONN' : 'ENOTSUP');
	if (!sk.peer) throw withErrno('ENOTCONN');

	const { peer: other } = sk;
	let sent = 0;

	const can_send = (): boolean => {
		sk.throw_error();
		if (sk.shutdown & ShutdownFlag.Send || other.dead || other.shutdown & ShutdownFlag.Receive) throw withErrno('EPIPE');
		return sk.wmem < sk.sndbuf;
	};

	try {
		while (sent < data.byteLength) {
			await wait_for([sk.wait], can_send, proc, flags, sk.sndtimeo);
			const chunk = data.slice(sent, sent + (sk.sndbuf >> 1) - 64);
			// The files only come with the first part
			queue_packet(sk, other, chunk, { ...control, files: control.files.splice(0) }, proc);
			sent += chunk.byteLength;
		}
	} catch (error) {
		if (sent) return sent;
		if ((error as { code?: string }).code == 'EPIPE' && !(flags & MessageFlag.NoSignal)) proc?.kill(Signal.PIPE);
		throw error;
	}

	return sent;
}

/** What comes along with a packet for whoever receives it, i.e. `unix_skb_to_scm` */
function control_of(sk: UnixSock, packet: UnixPacket, peeking: boolean): ControlData {
	const { credentials, timestamp, files } = packet;
	return {
		files: peeking ? files.map(file => file.ref()) : files.splice(0),
		credentials: sk.pass_credentials ? credentials : undefined,
		process: sk.pass_pidfd ? credentials?.process : undefined,
		timestamp: sk.timestamps ? timestamp : undefined,
	};
}

/** Receive one packet, i.e. `__unix_dgram_recvmsg` */
async function receive_datagram(sk: UnixSock, length: number, flags: number, proc?: Process): Promise<ReceivedMessage> {
	const arrived = (): boolean => {
		sk.throw_error();
		return !!sk.packets.length || !!(sk.shutdown & ShutdownFlag.Receive);
	};
	await wait_for([sk.wait], arrived, proc, flags, sk.rcvtimeo);

	const [packet] = sk.packets;
	if (!packet) return { data: new Uint8Array(), flags: 0 };

	const peeking = !!(flags & MessageFlag.Peek);
	const { byteLength } = packet.data;
	const message: ReceivedMessage = {
		data: packet.data.slice(0, length),
		name: packet.sender.address,
		flags: length < byteLength ? MessageFlag.Truncated : 0,
		length: flags & MessageFlag.Truncated ? byteLength : Math.min(length, byteLength),
		scm: control_of(sk, packet, peeking),
	};

	if (!peeking) {
		sk.packets.shift();
		sk.free_packet(packet);
	}
	return message;
}

function same_sender({ credentials: first }: UnixPacket, { credentials: second }: UnixPacket): boolean {
	return first?.pid == second?.pid && first?.uid == second?.uid && first?.gid == second?.gid;
}

/** Receive any amount of data, i.e. `unix_stream_read_generic` */
async function receive_stream(sk: UnixSock, length: number, flags: number, proc?: Process): Promise<ReceivedMessage> {
	if (!sk.connected) throw withErrno('EINVAL');

	const peeking = !!(flags & MessageFlag.Peek);
	const target = flags & MessageFlag.WaitAll && !peeking ? length : Math.min(1, length);
	const data = new Uint8Array(length);
	let copied = 0;
	let scm: ControlData = { files: [] };
	let first: UnixPacket | undefined;

	/** @returns whether what came next can't be received at once with it */
	const take = (packet: UnixPacket): boolean => {
		if (first && passes_sender(sk) && !same_sender(first, packet)) return true;
		if (first && packet.files.length) return true;
		if (!first) scm = control_of(sk, packet, peeking);
		first ??= packet;

		const part = packet.data.subarray(0, length - copied);
		data.set(part, copied);
		copied += part.byteLength;
		if (peeking) return scm.files.length > 0;

		packet.data = packet.data.subarray(part.byteLength);
		if (packet.data.byteLength) return true;
		sk.packets.shift();
		sk.free_packet(packet);
		return scm.files.length > 0;
	};

	try {
		while (true) {
			for (const packet of [...sk.packets])
				if (copied == length || take(packet)) return { data: data.subarray(0, copied), flags: 0, name: first?.sender.address, scm };
			if (copied >= target) break;

			const arrived = (): boolean => {
				if (sk.packets.length) return true;
				sk.throw_error();
				return !!(sk.shutdown & ShutdownFlag.Receive);
			};
			await wait_for([sk.wait], arrived, proc, flags, sk.rcvtimeo);
			if (!sk.packets.length) break;
		}
	} catch (error) {
		if (!copied) throw error;
	}

	return { data: data.subarray(0, copied), flags: 0, name: first?.sender.address, scm };
}

/** Connect two sockets to each other */
function connect_pair(first: UnixSock, second: UnixSock): void {
	first.peer = second;
	second.peer = first;
	first.state = second.state = 'connected';
}

/** i.e. `unix_dgram_connect` */
function connect_datagram(sk: UnixSock, address: Uint8Array, proc?: Process): void {
	if (family_of(address) == AddressFamily.Unspecified) {
		sk.peer = undefined;
		sk.state = 'closed';
		return;
	}

	autobind(sk);
	const other = find_other(sk, address, proc);
	if (is_taken(other, sk)) throw withErrno('EPERM');
	sk.peer = other;
	sk.state = 'connected';
}

/** i.e. `unix_stream_connect` */
async function connect_stream(sk: UnixSock, address: Uint8Array, flags: number, proc?: Process): Promise<void> {
	read_address(address);
	autobind(sk);

	let other!: UnixSock;
	const can_connect = (): boolean => {
		other = find_other(sk, address, proc);
		if (!other.accepts_connections || other.shutdown & ShutdownFlag.Receive) throw withErrno('ECONNREFUSED');
		return !other.full;
	};

	while (!can_connect()) {
		const target = other;
		await wait_for([target.peer_wait], () => can_connect() || other !== target, proc, flags ? MessageFlag.DontWait : 0, sk.sndtimeo);
	}

	if (sk.state != 'closed') throw withErrno(sk.connected ? 'EISCONN' : 'EINVAL');

	const accepted = new Socket(sk.type);
	accepted.ops = sk.socket.ops;
	const embryo = new UnixSock(accepted, 0);
	accepted.sk = embryo;

	Object.assign(embryo, {
		address: other.address,
		pass_credentials: other.pass_credentials,
		pass_pidfd: other.pass_pidfd,
		peer_credentials: credentials_of(proc),
	});
	embryo.peer_groups = proc?.context.credentials.groups ?? [];
	sk.peer_credentials = other.peer_credentials;
	sk.peer_groups = other.peer_groups;

	connect_pair(sk, embryo);
	other.pending.push(embryo);
	other.wait.wake_up();
}

const unix_ioctl: Record<number, DeviceIoctl<Socket>> = {
	[Ioctl.TIOCOUTQ]: (context, { private_data: { sk } }) => sk.wmem,
	[Ioctl.FIONREAD](context, { private_data: socket }) {
		const sk = sk_of(socket);
		if (sk.accepts_connections) throw withErrno('EINVAL');
		return sk.type == SocketType.Datagram ? (sk.packets[0]?.data.byteLength ?? 0) : sk.rmem;
	},
};

export const unix_ops: ProtoOps = {
	family: AddressFamily.Unix,
	ioctl: unix_ioctl,

	release: socket => release_sock(sk_of(socket)),

	bind(socket, name, proc) {
		const sk = sk_of(socket);

		if (name.byteLength == family_size && family_of(name) == AddressFamily.Unix) {
			if (sk.address) return;
			const { pass_credentials } = sk;
			sk.pass_credentials = true;
			autobind(sk);
			sk.pass_credentials = pass_credentials;
			return;
		}

		const { address, path } = read_address(name);
		if (sk.address) throw withErrno('EINVAL');

		if (path !== undefined) bind_file(sk, path, require_process(proc));
		else {
			const key = abstract_name(sk, address);
			if (abstract_names.has(key)) throw withErrno('EADDRINUSE');
			abstract_names.set(key, sk);
		}
		sk.address = address.slice();
	},

	connect(socket, address, flags, proc) {
		const sk = sk_of(socket);
		return sk.type == SocketType.Datagram ? connect_datagram(sk, address, proc) : connect_stream(sk, address, flags, proc);
	},

	socketpair(first, second, proc) {
		for (const sk of [sk_of(first), sk_of(second)]) {
			sk.peer_credentials = credentials_of(proc);
			sk.peer_groups = proc?.context.credentials.groups ?? [];
		}
		connect_pair(sk_of(first), sk_of(second));
	},

	listen(socket, backlog, proc) {
		const sk = sk_of(socket);
		if (sk.type == SocketType.Datagram) throw withErrno('ENOTSUP');
		if (!sk.address || sk.connected) throw withErrno('EINVAL');
		sk.backlog = backlog >>> 0;
		sk.state = 'listening';
		sk.peer_credentials = credentials_of(proc);
		sk.peer_groups = proc?.context.credentials.groups ?? [];
		sk.peer_wait.wake_up();
	},

	async accept(socket, accepted, flags, proc) {
		const sk = sk_of(socket);
		if (sk.type == SocketType.Datagram) throw withErrno('ENOTSUP');

		const arrived = (): boolean => {
			if (!sk.accepts_connections || sk.shutdown & ShutdownFlag.Receive) throw withErrno('EINVAL');
			return !!sk.pending.length;
		};
		await wait_for([sk.wait], arrived, proc, flags ? MessageFlag.DontWait : 0, sk.rcvtimeo);

		accepted.sk = sk.pending.shift()!;
		sk.peer_wait.wake_up();
	},

	getname(socket, peer) {
		const sk = sk_of(socket);
		if (peer && !sk.peer) throw withErrno('ENOTCONN');
		return (peer ? sk.peer! : sk).address ?? Uint8Array.of(AddressFamily.Unix, 0);
	},

	async sendmsg(socket, message, flags, proc) {
		const sk = sk_of(socket);
		if (flags & MessageFlag.OutOfBand) throw withErrno('ENOTSUP');
		if (sk.type == SocketType.SequentialPacket && !sk.connected) throw withErrno(sk.shutdown & ShutdownFlag.Send ? 'EPIPE' : 'ENOTCONN');

		const sent = scm_send(proc, message.control);
		try {
			if (sk.type == SocketType.Stream) return await send_stream(sk, message, sent, flags, proc);
			const { name } = message;
			const length = await send_datagram(
				sk,
				{ ...message, name: sk.type == SocketType.Datagram && name?.byteLength ? name : undefined },
				sent,
				flags,
				proc
			);
			sent.files = [];
			return length;
		} finally {
			scm_destroy(sent);
		}
	},

	async recvmsg(socket, length, flags, proc) {
		const sk = sk_of(socket);
		if (flags & (MessageFlag.OutOfBand | MessageFlag.ErrorQueue)) throw withErrno('ENOTSUP');
		if (sk.type == SocketType.Stream) return await receive_stream(sk, length, flags, proc);
		if (sk.type == SocketType.SequentialPacket && !sk.connected) throw withErrno('ENOTCONN');
		return await receive_datagram(sk, length, flags, proc);
	},

	poll(socket, events) {
		const sk = sk_of(socket);
		const { shutdown, type, peer } = sk;

		let mask = 0;
		if (sk.error) mask |= EPOLLERR;
		if (shutdown == SHUTDOWN_MASK) mask |= EPOLLHUP;
		if (shutdown & ShutdownFlag.Receive) mask |= EPOLLRDHUP | EPOLLIN;
		if (sk.packets.length || sk.pending.length) mask |= EPOLLIN;
		if (type != SocketType.Datagram && sk.state == 'closed') mask |= EPOLLHUP;

		const blocked = type == SocketType.Datagram && events & EPOLLOUT && peer && peer !== sk && peer.peer !== sk && peer.full;
		if (sk.writable && !blocked) mask |= EPOLLOUT;
		return mask;
	},

	shutdown(socket, how) {
		const sk = sk_of(socket);
		const mode = how + 1;
		sk.change(mode);
		if (!sk.peer || sk.type == SocketType.Datagram) return;
		sk.peer.change((mode & ShutdownFlag.Receive ? ShutdownFlag.Send : 0) | (mode & ShutdownFlag.Send ? ShutdownFlag.Receive : 0));
	},
};
