// SPDX-License-Identifier: LGPL-3.0-or-later
import * as abi from '@zenfs/linux/uapi/bluetooth';
import { MGMT_INDEX_NONE, MgmtHeader, MgmtStatus } from '@zenfs/linux/uapi/mgmt';
import { AddressFamily, MessageFlag, SocketType } from '@zenfs/linux/uapi/socket';
import { withErrno } from 'kerium';
import { Cap, capable } from '../../capability.js';
import type { ProtoOps, Socket } from '../socket.js';
import { bt_sock_poll, bt_sock_recvmsg, BtSock, BtState } from './af_bluetooth.js';
import type { HciDev } from './hci_core.js';
import { hci_devices } from './hci_core.js';
import { mgmt_cmd_status } from './mgmt_util.js';

/** `HCI_MAX_FRAME_SIZE` */
const maxFrameSize = 1028;

/** What a socket may do and wants to hear about */
export enum HciSockFlag {
	/** Whoever bound the socket had `CAP_NET_ADMIN` */
	TRUSTED,
	INDEX_EVENTS,
	EXT_INDEX_EVENTS,
	SETTING_EVENTS,
}

/** `struct hci_pinfo` */
export class HciSock extends BtSock {
	/** Set once the socket is bound */
	public channel?: abi.HciChannel;

	/** The biggest packet that can be sent, which is nothing until the socket is bound */
	public mtu: number = 0;

	public readonly flags = new Set<HciSockFlag>();

	/** There is no other end to be connected to */
	public override get connected(): boolean {
		return true;
	}
}

const hci_sockets = new Set<HciSock>();

/** Something a management channel can be asked to do */
export interface HciMgmtHandler {
	/** How many bytes of parameters it takes, or the least it takes with `variable` */
	readonly size: number;
	readonly variable?: boolean;
	/** Whether it is about every controller instead of one */
	readonly no_hdev?: boolean;
	/** Whether a socket that isn't trusted can use it */
	readonly untrusted?: boolean;
	/** @param hdev missing with `no_hdev` */
	handle(sk: HciSock, hdev: HciDev, data: Uint8Array): void;
}

/** `struct hci_mgmt_chan` */
export interface HciMgmtChannel {
	/** `HCI_CHANNEL_CONTROL` or above */
	readonly channel: abi.HciChannel;
	/** By opcode */
	readonly handlers: ReadonlyMap<number, HciMgmtHandler>;
}

const mgmt_channels = new Map<number, HciMgmtChannel>();

export function hci_mgmt_chan_register(channel: HciMgmtChannel): void {
	if (channel.channel < abi.HciChannel.Control) throw withErrno('EINVAL');
	if (mgmt_channels.has(channel.channel)) throw withErrno('EALREADY');
	mgmt_channels.set(channel.channel, channel);
}

export function hci_mgmt_chan_unregister({ channel }: HciMgmtChannel): void {
	mgmt_channels.delete(channel);
}

/** Give a packet to every socket on a channel that has a flag */
export function hci_send_to_channel(channel: abi.HciChannel, packet: Uint8Array, flag: HciSockFlag): void {
	for (const sk of hci_sockets) {
		if (sk.channel == channel && sk.flags.has(flag)) sk.queue_receive(packet.slice());
	}
}

function hci_sk(socket: Socket): HciSock {
	return socket.sk as HciSock;
}

function hci_mgmt_cmd({ handlers }: HciMgmtChannel, sk: HciSock, packet: Uint8Array): void {
	if (packet.byteLength < MgmtHeader.size) throw withErrno('EINVAL');
	const { opcode, index, len } = new MgmtHeader(packet.buffer);
	const data = packet.subarray(MgmtHeader.size);
	if (len != data.byteLength) throw withErrno('EINVAL');

	const fail = (status: number): void => mgmt_cmd_status(sk, index, opcode, status);

	const handler = handlers.get(opcode);
	if (!handler) return fail(MgmtStatus.UnknownCommand);
	if (!sk.flags.has(HciSockFlag.TRUSTED) && !handler.untrusted) return fail(MgmtStatus.PermissionDenied);

	const hdev = hci_devices.get(index);
	if (handler.no_hdev ? index != MGMT_INDEX_NONE : !hdev) return fail(MgmtStatus.InvalidIndex);
	if (handler.variable ? len < handler.size : len != handler.size) return fail(MgmtStatus.InvalidParams);

	if (hdev) hdev.managed = true;
	handler.handle(sk, hdev!, data);
}

/** The options for raw HCI, which is the only thing these apply to */
function assert_not_hci_level(sk: HciSock, level: abi.BluetoothLevel): void {
	if (level == abi.BluetoothLevel.Hci && sk.channel !== undefined) throw withErrno('EBADFD');
}

function is_mtu(sk: HciSock, level: abi.BluetoothLevel, option: abi.BluetoothOption): boolean {
	return (
		level == abi.BluetoothLevel.Bluetooth &&
		(option == abi.BluetoothOption.SendMtu || option == abi.BluetoothOption.ReceiveMtu) &&
		sk.channel !== undefined
	);
}

export const hci_sock_ops: Omit<ProtoOps, 'owner'> = {
	family: AddressFamily.Bluetooth,

	bind(socket, bytes, proc) {
		const sk = hci_sk(socket);

		const copy = new Uint8Array(abi.SockaddrHci.size);
		copy.set(bytes.subarray(0, copy.byteLength));
		const { hci_family, hci_dev, hci_channel } = new abi.SockaddrHci(copy.buffer);

		if ((hci_family as AddressFamily) != AddressFamily.Bluetooth) throw withErrno('EINVAL');
		if (sk.state == BtState.BOUND) throw withErrno('EALREADY');
		if (!mgmt_channels.has(hci_channel) || hci_dev != abi.HCI_DEV_NONE) throw withErrno('EINVAL');

		if (!proc || capable(proc, Cap.NET_ADMIN)) sk.flags.add(HciSockFlag.TRUSTED);
		sk.flags.add(HciSockFlag.INDEX_EVENTS);
		sk.flags.add(HciSockFlag.SETTING_EVENTS);
		sk.channel = hci_channel;
		sk.mtu ||= maxFrameSize;
		sk.state = BtState.BOUND;
	},

	getname(socket, peer) {
		// Only a socket for one controller has a name
		throw withErrno(peer ? 'ENOTSUP' : 'EBADFD');
	},

	sendmsg(socket, { data }, flags) {
		const sk = hci_sk(socket);
		if (flags & MessageFlag.OutOfBand) throw withErrno('ENOTSUP');
		if (flags & ~(MessageFlag.DontWait | MessageFlag.NoSignal | MessageFlag.ErrorQueue)) throw withErrno('EINVAL');
		if (data.byteLength < 4 || data.byteLength > sk.mtu) throw withErrno('EINVAL');

		const channel = mgmt_channels.get(sk.channel!);
		if (!channel) throw withErrno('EINVAL');
		hci_mgmt_cmd(channel, sk, data.slice());
		return data.byteLength;
	},

	recvmsg: bt_sock_recvmsg,
	poll: bt_sock_poll,

	release(socket) {
		hci_sockets.delete(hci_sk(socket));
	},

	getsockopt(socket, level, option) {
		const sk = hci_sk(socket);
		assert_not_hci_level(sk, level);
		if (!is_mtu(sk, level, option)) throw withErrno('ENOPROTOOPT');
		return new Uint8Array(new Uint16Array([sk.mtu]).buffer);
	},

	setsockopt(socket, level, option, value) {
		const sk = hci_sk(socket);
		assert_not_hci_level(sk, level);
		if (!is_mtu(sk, level, option)) throw withErrno('ENOPROTOOPT');
		if (value.byteLength < 2) throw withErrno('EINVAL');
		sk.mtu = value[0] | (value[1] << 8);
	},
};

export function hci_sock_create(ops: ProtoOps, socket: Socket, protocol: number): void {
	if (socket.type != SocketType.Raw) throw withErrno('ESOCKTNOSUPPORT');
	const sk = new HciSock(socket, protocol);
	socket.ops = ops;
	socket.sk = sk;
	hci_sockets.add(sk);
}
