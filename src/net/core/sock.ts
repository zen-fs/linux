// SPDX-License-Identifier: LGPL-3.0-or-later
import * as abi from '@zenfs/linux/uapi/socket';
import type { Exception } from 'kerium';
import { withErrno } from 'kerium';
import { Cap, capable } from '../../capability.js';
import type { Process } from '../../process.js';
import type { WaitQueue } from '../../wait.js';
import { wait_event_any } from '../../wait.js';
import type { Socket } from '../socket.js';
import type { SocketCredentials } from './scm.js';
import { pidfd_create } from '../../fs/pidfs.js';
import type { Filter } from './filter.js';
import { read_filter, run_filter } from './filter.js';
import { no_credentials } from './scm.js';

/** Which ways a socket has been shut down, i.e. `RCV_SHUTDOWN` and `SEND_SHUTDOWN` */
export enum ShutdownFlag {
	Receive = 1,
	Send = 2,
}

export const SHUTDOWN_MASK = 3;

/** The default and the most that can be asked for, i.e. `sysctl_rmem_max` and `sysctl_wmem_max` */
const bufferMax = 212992;

/** `SOCK_MIN_SNDBUF` and `SOCK_MIN_RCVBUF` */
const minSendBuffer = 4608,
	minReceiveBuffer = 2304;

/** The part of a socket that doesn't depend on its protocol, i.e. `struct sock` */
export abstract class Sock {
	public readonly type: abi.SocketType;

	public readonly wait: WaitQueue;

	/** Packets that have arrived */
	public readonly receive_queue: Uint8Array[] = [];

	/** How many bytes have been sent but not dealt with, i.e. `sk_wmem_alloc` */
	public wmem: number = 0;

	/** Reported once, by whatever is called next */
	public error?: Exception;

	/** `RCV_SHUTDOWN` and `SEND_SHUTDOWN` */
	public shutdown: number = 0;

	public reuse: boolean = false;

	/** Whether to say who sent something, i.e. `SO_PASSCRED` */
	public pass_credentials: boolean = false;

	/** Whether to give a descriptor for what sent something, i.e. `SO_PASSPIDFD` */
	public pass_pidfd: boolean = false;

	/** Whether to say when something was sent, i.e. `SO_TIMESTAMP` */
	public timestamps: boolean = false;

	/** Who connected the other end, or is listening there */
	public peer_credentials: SocketCredentials = no_credentials;

	public peer_groups: readonly number[] = [];

	public sndbuf: number = bufferMax;
	public rcvbuf: number = bufferMax;

	/** How long to wait in milliseconds, or -1 to wait forever */
	public sndtimeo: number = -1;
	public rcvtimeo: number = -1;

	/** What decides which packets the socket gets */
	public filter?: Filter;

	public filter_locked: boolean = false;

	public constructor(
		socket: Socket,
		public readonly family: number,
		public readonly protocol: number
	) {
		this.type = socket.type;
		this.wait = socket.wait;
	}

	/** Whether there is anyone to receive from */
	public abstract get connected(): boolean;

	/** Whether the socket is listening */
	public get accepts_connections(): boolean {
		return false;
	}

	/** How many bytes are waiting to be received, i.e. `sk_rmem_alloc` */
	public get rmem(): number {
		return this.receive_queue.reduce((total, packet) => total + packet.byteLength, 0);
	}

	/** Throw the error the socket has, if it has one, i.e. `sock_error` */
	public throw_error(): void {
		const { error } = this;
		if (!error) return;
		this.error = undefined;
		throw error;
	}

	/** @returns how much of a packet the socket wants, or nothing when it doesn't want it, i.e. `sk_filter` */
	public filter_packet(packet: Uint8Array): Uint8Array | undefined {
		if (!this.filter) return packet;
		const size = run_filter(this.filter, packet);
		return size ? packet.subarray(0, size) : undefined;
	}

	/**
	 * Take in a packet, i.e. `sock_queue_rcv_skb`.
	 * @returns whether there was room for it
	 */
	public queue_receive(packet: Uint8Array): boolean {
		if (this.rmem >= this.rcvbuf) return false;
		this.receive_queue.push(packet);
		this.wait.wake_up();
		return true;
	}
}

/** Whether a socket has enough room for something to be sent, i.e. `sock_writeable` */
export function sock_writeable(sk: Sock): boolean {
	return sk.wmem < sk.sndbuf >> 1;
}

/**
 * Wait for a packet, i.e. `skb_recv_datagram`.
 * @returns nothing when receiving was shut down
 */
export async function skb_recv_datagram(sk: Sock, flags: number, proc?: Process): Promise<Uint8Array | undefined> {
	let packet: Uint8Array | undefined;

	const arrived = (): boolean => {
		sk.throw_error();
		packet = flags & abi.MessageFlag.Peek ? sk.receive_queue[0] : sk.receive_queue.shift();
		if (packet || sk.shutdown & ShutdownFlag.Receive) return true;
		if (!sk.connected) throw withErrno('ENOTCONN');
		return false;
	};

	if (await wait_event_any([sk.wait], arrived, proc, flags & abi.MessageFlag.DontWait ? 0 : sk.rcvtimeo)) return packet;
	throw withErrno('EAGAIN');
}

/** @param size how big the buffer is, which counts twice to make up for overhead */
function buffer_size(size: number, least: number, most: number): number {
	return Math.max(Math.min(size >>> 0, most) * 2, least);
}

function int_bytes(value: number): Uint8Array {
	return new Uint8Array(new Int32Array([value]).buffer);
}

/** @param timeout in milliseconds */
function timeout_bytes(timeout: number): Uint8Array {
	const time = new abi.Timeval(new ArrayBuffer(abi.Timeval.size));
	if (timeout > 0) Object.assign(time, { sec: Math.floor(timeout / 1000), usec: Math.floor((timeout % 1000) * 1000) });
	return new Uint8Array(time.buffer);
}

function read_timeout(value: Uint8Array): number {
	if (value.byteLength < abi.Timeval.size) throw withErrno('EINVAL');
	const { sec, usec } = new abi.Timeval(value.slice().buffer);
	if (usec < 0 || usec >= 1e6) throw withErrno('EDOM');
	if (sec < 0) return 0;
	return sec || usec ? sec * 1000 + Math.ceil(usec / 1000) : -1;
}

/** Get an option at the `SOL_SOCKET` level @param length how much room there is for it */
export function sk_getsockopt(sk: Sock, option: abi.SocketOption, length: number, proc?: Process): Uint8Array {
	switch (option) {
		case abi.SocketOption.ReuseAddress:
			return int_bytes(Number(sk.reuse));
		case abi.SocketOption.Type:
			return int_bytes(sk.type);
		case abi.SocketOption.Protocol:
			return int_bytes(sk.protocol);
		case abi.SocketOption.Domain:
			return int_bytes(sk.family);
		case abi.SocketOption.PassCredentials:
			return int_bytes(Number(sk.pass_credentials));
		case abi.SocketOption.PassPidfd:
			return int_bytes(Number(sk.pass_pidfd));
		case abi.SocketOption.PeerPidfd:
			if (length < 4) throw withErrno('EINVAL');
			if (!proc || !sk.peer_credentials.process) throw withErrno('ENODATA');
			return int_bytes(pidfd_create(proc, sk.peer_credentials.process));
		case abi.SocketOption.PeerCredentials:
			return abi.credentials_bytes(sk.peer_credentials);
		case abi.SocketOption.PeerGroups:
			if (sk.peer_credentials === no_credentials) throw withErrno('ENODATA');
			return new Uint8Array(new Uint32Array(sk.peer_groups).buffer);
		case abi.SocketOption.LockFilter:
			return int_bytes(Number(sk.filter_locked));
		case abi.SocketOption.TimestampOld:
			return int_bytes(Number(sk.timestamps));
		case abi.SocketOption.AcceptsConnections:
			return int_bytes(Number(sk.accepts_connections));
		case abi.SocketOption.Error: {
			const errno = sk.error?.errno ?? 0;
			sk.error = undefined;
			return int_bytes(errno);
		}
		case abi.SocketOption.SendBuffer:
			return int_bytes(sk.sndbuf);
		case abi.SocketOption.ReceiveBuffer:
			return int_bytes(sk.rcvbuf);
		case abi.SocketOption.SendTimeoutOld:
		case abi.SocketOption.SendTimeoutNew:
			return timeout_bytes(sk.sndtimeo);
		case abi.SocketOption.ReceiveTimeoutOld:
		case abi.SocketOption.ReceiveTimeoutNew:
			return timeout_bytes(sk.rcvtimeo);
		default:
			throw withErrno('ENOPROTOOPT');
	}
}

/** Set an option at the `SOL_SOCKET` level */
export function sk_setsockopt(sk: Sock, option: abi.SocketOption, value: Uint8Array, proc?: Process): void {
	if (value.byteLength < 4) throw withErrno('EINVAL');
	const [int] = new Int32Array(value.slice(0, 4).buffer);

	switch (option) {
		case abi.SocketOption.ReuseAddress:
			sk.reuse = !!int;
			break;
		case abi.SocketOption.PassCredentials:
			sk.pass_credentials = !!int;
			break;
		case abi.SocketOption.PassPidfd:
			sk.pass_pidfd = !!int;
			break;
		case abi.SocketOption.TimestampOld:
			sk.timestamps = !!int;
			break;
		case abi.SocketOption.AttachFilter:
			if (sk.filter_locked) throw withErrno('EPERM');
			sk.filter = read_filter(value);
			break;
		case abi.SocketOption.DetachFilter:
			if (sk.filter_locked) throw withErrno('EPERM');
			if (!sk.filter) throw withErrno('ENOENT');
			sk.filter = undefined;
			break;
		case abi.SocketOption.LockFilter:
			if (sk.filter_locked && !int) throw withErrno('EPERM');
			sk.filter_locked = !!int;
			break;
		// A size that is negative is as big as it can be
		case abi.SocketOption.SendBuffer:
			sk.sndbuf = buffer_size(int, minSendBuffer, bufferMax);
			sk.wait.wake_up();
			break;
		case abi.SocketOption.ReceiveBuffer:
			sk.rcvbuf = buffer_size(int, minReceiveBuffer, bufferMax);
			break;
		case abi.SocketOption.SendBufferForce:
			if (!proc || !capable(proc, Cap.NET_ADMIN)) throw withErrno('EPERM');
			sk.sndbuf = buffer_size(Math.max(int, 0), minSendBuffer, 2 ** 30 - 1);
			sk.wait.wake_up();
			break;
		case abi.SocketOption.ReceiveBufferForce:
			if (!proc || !capable(proc, Cap.NET_ADMIN)) throw withErrno('EPERM');
			sk.rcvbuf = buffer_size(Math.max(int, 0), minReceiveBuffer, 2 ** 30 - 1);
			break;
		case abi.SocketOption.SendTimeoutOld:
		case abi.SocketOption.SendTimeoutNew:
			sk.sndtimeo = read_timeout(value);
			break;
		case abi.SocketOption.ReceiveTimeoutOld:
		case abi.SocketOption.ReceiveTimeoutNew:
			sk.rcvtimeo = read_timeout(value);
			break;
		default:
			throw withErrno('ENOPROTOOPT');
	}
}
