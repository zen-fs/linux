// SPDX-License-Identifier: LGPL-3.0-or-later
import { Ioctl } from '@zenfs/linux/uapi/abi';
import { BT_MAX_PROTO } from '@zenfs/linux/uapi/bluetooth';
import type { ReceivedMessage } from '@zenfs/linux/uapi/socket';
import { AddressFamily, MessageFlag } from '@zenfs/linux/uapi/socket';
import { withErrno } from 'kerium';
import type { DeviceIoctl } from '../../fs/devtmpfs.js';
import { EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLOUT } from '../../fs/devtmpfs.js';
import type { Process } from '../../process.js';
import { wait_event_any } from '../../wait.js';
import { SHUTDOWN_MASK, ShutdownFlag, skb_recv_datagram, Sock, sock_writeable } from '../core/sock.js';
import type { NetProtoFamily, Socket } from '../socket.js';

/** `enum bt_sock_state` */
export enum BtState {
	CONNECTED = 1,
	OPEN,
	BOUND,
	LISTEN,
	CONNECT,
	CONNECT2,
	CONFIG,
	DISCONN,
	CLOSED,
}

/** `struct bt_sock` */
export class BtSock extends Sock {
	public state: BtState = BtState.OPEN;

	public constructor(socket: Socket, protocol: number) {
		super(socket, AddressFamily.Bluetooth, protocol);
	}

	public get connected(): boolean {
		return this.state == BtState.CONNECTED;
	}
}

const bt_proto = new Map<number, NetProtoFamily>();

/** Add a Bluetooth protocol */
export function bt_sock_register(protocol: number, family: NetProtoFamily): void {
	if (protocol < 0 || protocol >= BT_MAX_PROTO) throw withErrno('EINVAL');
	if (bt_proto.has(protocol)) throw withErrno('EEXIST');
	bt_proto.set(protocol, family);
}

export function bt_sock_unregister(protocol: number): void {
	bt_proto.delete(protocol);
}

export function bt_sock_create(socket: Socket, protocol: number, proc?: Process): void {
	if (protocol < 0 || protocol >= BT_MAX_PROTO) throw withErrno('EINVAL');
	const family = bt_proto.get(protocol);
	if (!family) throw withErrno('EPROTONOSUPPORT');
	family.create(socket, protocol, proc);
}

export function bt_sock_poll({ sk }: Socket): number {
	const { state, error, shutdown, receive_queue } = sk as BtSock;

	// Nothing ever connects to a socket that is listening
	if (state == BtState.LISTEN) return 0;

	let mask = 0;
	if (error) mask |= EPOLLERR;
	if (shutdown & ShutdownFlag.Receive || receive_queue.length) mask |= EPOLLIN;
	if (shutdown == SHUTDOWN_MASK || state == BtState.CLOSED) mask |= EPOLLHUP;

	const connecting = state == BtState.CONNECT || state == BtState.CONNECT2 || state == BtState.CONFIG;
	if (!connecting && sock_writeable(sk)) mask |= EPOLLOUT;

	return mask;
}

export async function bt_sock_recvmsg({ sk }: Socket, length: number, flags: number, proc?: Process): Promise<ReceivedMessage> {
	if (flags & MessageFlag.OutOfBand) throw withErrno('ENOTSUP');

	const packet = (await skb_recv_datagram(sk, flags, proc)) ?? new Uint8Array();
	const data = packet.subarray(0, length);

	return {
		data,
		flags: data.byteLength < packet.byteLength ? MessageFlag.Truncated : 0,
		length: flags & MessageFlag.Truncated ? packet.byteLength : data.byteLength,
	};
}

/**
 * Wait for a socket to be in a state.
 * @param timeout in milliseconds, or -1 to wait forever
 * @throws EINPROGRESS when the time runs out
 */
export async function bt_sock_wait_state(sk: BtSock, state: BtState, timeout: number, proc?: Process): Promise<void> {
	const reached = (): boolean => {
		if (sk.state == state) return true;
		sk.throw_error();
		if (sk.state == BtState.CLOSED) throw withErrno('ECONNABORTED');
		return false;
	};

	if (!(await wait_event_any([sk.wait], reached, proc, timeout))) throw withErrno('EINPROGRESS');
}

export const bt_sock_ioctl: Record<number, DeviceIoctl<Socket>> = {
	[Ioctl.TIOCOUTQ](context, { private_data: { sk } }) {
		if ((sk as BtSock).state == BtState.LISTEN) throw withErrno('EINVAL');
		return Math.max(0, sk.sndbuf - sk.wmem);
	},
	[Ioctl.FIONREAD](context, { private_data: { sk } }) {
		if ((sk as BtSock).state == BtState.LISTEN) throw withErrno('EINVAL');
		return sk.receive_queue[0]?.byteLength ?? 0;
	},
};
