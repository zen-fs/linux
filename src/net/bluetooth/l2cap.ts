// SPDX-License-Identifier: LGPL-3.0-or-later
import * as abi from '@zenfs/linux/uapi/bluetooth';
import type { Message } from '@zenfs/linux/uapi/socket';
import { AddressFamily, MessageFlag, ShutdownMode, SocketType } from '@zenfs/linux/uapi/socket';
import type { Exception } from 'kerium';
import { withErrno } from 'kerium';
import { Cap, require_capable } from '../../capability.js';
import type { Process } from '../../process.js';
import { wait_event_any } from '../../wait.js';
import { ShutdownFlag } from '../core/sock.js';
import type { ProtoOps, Socket } from '../socket.js';
import { bt_sock_ioctl, bt_sock_poll, bt_sock_recvmsg, bt_sock_wait_state, BtSock, BtState } from './af_bluetooth.js';
import type { HciConn, LinkChannel } from './hci_core.js';
import { hci_get_route } from './hci_core.js';

const PSM_DYN_START = 0x1001,
	PSM_LE_DYN_START = 0x80,
	PSM_LE_DYN_END = 0xff;

const DEFAULT_FLUSH_TO = 0xffff,
	DEFAULT_MAX_TX = 3,
	DEFAULT_TX_WINDOW = 63;

/** `L2CAP_FCS_CRC16` */
const FCS_CRC16 = 1;

/** How long a connection can take in milliseconds, i.e. `L2CAP_CONN_TIMEOUT` */
const connectTimeout = 40000;

function is_le(type: abi.BluetoothAddressType): boolean {
	return type != abi.BluetoothAddressType.BrEdr;
}

/** Sockets that are bound to a PSM */
const bound = new Set<L2capSock>();

/** An L2CAP socket and the channel it is for, i.e. `struct l2cap_pinfo` and `struct l2cap_chan` */
export class L2capSock extends BtSock implements LinkChannel {
	public source: abi.L2capAddress = { address: abi.BDADDR_ANY, type: abi.BluetoothAddressType.BrEdr, psm: 0, cid: 0 };
	public destination: abi.L2capAddress = { ...this.source };

	/** The biggest packet that can be received */
	public imtu: number = abi.L2CAP_DEFAULT_MTU;

	/** The biggest packet that can be sent */
	public omtu: number = 0;

	/** Set once the channel is closed, after which the socket can't be used again, i.e. `SOCK_ZAPPED` */
	public zapped: boolean = false;

	public connection?: HciConn;

	protected timer?: ReturnType<typeof setTimeout>;

	public constructor(socket: Socket, protocol: number) {
		super(socket, protocol);
		this.sndtimeo = connectTimeout;
	}

	/** Open the channel to `destination`, i.e. the end of `l2cap_chan_connect` */
	public open(): void {
		const { address, type, cid } = this.destination;

		const hdev = hci_get_route(address, this.source.address, this.source.type);
		if (!hdev) throw withErrno('EHOSTUNREACH');

		this.connection = hdev.connect(address, type, cid, this);
		this.source = { ...this.source, address: hdev.address, type: hdev.address_type };
		this.state = BtState.CONNECT;
		if (this.sndtimeo >= 0) this.timer = setTimeout(() => this.close(withErrno('ECONNREFUSED')), this.sndtimeo);
	}

	public ready(): void {
		clearTimeout(this.timer);
		this.state = BtState.CONNECTED;
		this.wait.wake_up();
	}

	public recv(data: Uint8Array): void {
		if (this.state == BtState.CONNECTED && data.byteLength <= this.imtu) this.queue_receive(data);
	}

	/** The channel is gone, i.e. `l2cap_sock_teardown_cb` */
	public closed(error?: Exception): void {
		clearTimeout(this.timer);
		bound.delete(this);
		this.connection = undefined;
		this.zapped = true;

		if (this.state != BtState.OPEN && this.state != BtState.BOUND && this.state != BtState.CLOSED) {
			this.state = BtState.CLOSED;
			this.error = error;
		}

		this.wait.wake_up();
	}

	/** Close the channel from this end, i.e. `l2cap_chan_close` */
	public close(error?: Exception): void {
		const { connection } = this;
		this.closed(error);
		connection?.drop(this.destination.cid);
	}
}

function l2cap_sk(socket: Socket): L2capSock {
	return socket.sk as L2capSock;
}

function read_address(bytes: Uint8Array): abi.L2capAddress {
	if (bytes.byteLength < 2 || ((bytes[0] | (bytes[1] << 8)) as AddressFamily) != AddressFamily.Bluetooth) throw withErrno('EINVAL');

	const address = abi.read_sockaddr_l2(bytes);
	if (address.cid && address.psm) throw withErrno('EINVAL');
	if (address.type > abi.BluetoothAddressType.LeRandom) throw withErrno('EINVAL');
	if (is_le(address.type) && address.cid && address.cid != abi.L2CAP_CID_ATT) throw withErrno('EINVAL');
	return address;
}

/** `l2cap_validate_bredr_psm` and `l2cap_validate_le_psm` */
function validate_psm(psm: number, type: number, proc?: Process): void {
	if (is_le(type) ? psm > PSM_LE_DYN_END : (psm & 0x0101) != 0x0001) throw withErrno('EINVAL');
	if (psm >= (is_le(type) ? PSM_LE_DYN_START : PSM_DYN_START) || !proc) return;

	try {
		require_capable(proc, Cap.NET_BIND_SERVICE);
	} catch {
		throw withErrno('EACCES');
	}
}

function is_valid_psm(psm: number, type: number): boolean {
	return !!psm && (is_le(type) ? psm <= PSM_LE_DYN_END : (psm & 0x0101) == 0x0001);
}

function assert_no_error(sk: L2capSock): void {
	sk.throw_error();
	if (sk.state != BtState.CONNECTED) throw withErrno('ENOTCONN');
}

function uint16_bytes(value: number): Uint8Array {
	return new Uint8Array(new Uint16Array([value]).buffer);
}

function read_uint16(value: Uint8Array): number {
	if (value.byteLength < 2) throw withErrno('EINVAL');
	return value[0] | (value[1] << 8);
}

/** The options from before there was a `SOL_BLUETOOTH`, i.e. `l2cap_sock_getsockopt_old` */
function getsockopt_old(sk: L2capSock, option: abi.L2capOption): Uint8Array {
	switch (option) {
		case abi.L2capOption.Options:
			if (is_le(sk.source.type) && sk.source.cid != abi.L2CAP_CID_ATT) throw withErrno('EINVAL');
			return abi.struct_bytes(abi.L2capOptions, {
				omtu: sk.omtu,
				imtu: sk.imtu,
				flush_to: DEFAULT_FLUSH_TO,
				fcs: FCS_CRC16,
				max_tx: DEFAULT_MAX_TX,
				txwin_size: DEFAULT_TX_WINDOW,
			});
		case abi.L2capOption.ConnectionInfo:
			if (sk.state != BtState.CONNECTED) throw withErrno('ENOTCONN');
			return abi.struct_bytes(abi.L2capConninfo, { hci_handle: sk.connection!.handle });
		default:
			throw withErrno('ENOPROTOOPT');
	}
}

/**
 * Drivers have no way to ask for encryption, so the only level that can be set is the one without any.
 * A MIC length only applies to a link that is encrypted.
 */
function set_security(value: Uint8Array): void {
	// `mic_len` was added later, so it can be missing
	const [level, , mic_len = 0] = value;
	if (value.byteLength < 2 || (level as abi.BluetoothSecurity) != abi.BluetoothSecurity.Low || mic_len > 2) throw withErrno('EINVAL');
	if (value.subarray(abi.BtSecurity.size).some(Boolean)) throw withErrno('E2BIG');
}

export const l2cap_sock_ops: Omit<ProtoOps, 'owner'> = {
	family: AddressFamily.Bluetooth,

	bind(socket, bytes, proc) {
		const sk = l2cap_sk(socket);
		const address = read_address(bytes);
		if (sk.state != BtState.OPEN) throw withErrno('EBADFD');

		if (address.psm) {
			validate_psm(address.psm, address.type, proc);

			for (const { source } of bound) {
				if (source.psm == address.psm && source.address == address.address && is_le(source.type) == is_le(address.type))
					throw withErrno('EADDRINUSE');
			}
			bound.add(sk);
		}

		if (address.cid) sk.omtu = abi.L2CAP_DEFAULT_MTU;
		sk.source = address;
		sk.state = BtState.BOUND;
	},

	async connect(socket, bytes, flags, proc) {
		const sk = l2cap_sk(socket);
		if (sk.zapped) throw withErrno('EINVAL');

		const destination = read_address(bytes);
		const { source } = sk;
		const { type, cid, psm } = destination;

		let source_type = source.type;
		if (source_type == abi.BluetoothAddressType.BrEdr && source.address != abi.BDADDR_ANY && is_le(type)) {
			if (source.cid != abi.L2CAP_CID_ATT || cid != abi.L2CAP_CID_ATT) throw withErrno('EINVAL');
			source_type = abi.BluetoothAddressType.LePublic;
		}
		if (is_le(source_type) && !is_le(type)) throw withErrno('EINVAL');

		if (!hci_get_route(destination.address, source.address, source_type)) throw withErrno('EHOSTUNREACH');

		if (!is_valid_psm(psm, type) && !cid) throw withErrno('EINVAL');
		if (source.cid ? !cid : !psm) throw withErrno('EINVAL');

		let timeout = sk.sndtimeo;

		switch (sk.state) {
			case BtState.CONNECT:
				break;
			case BtState.CONNECTED:
				throw withErrno('EISCONN');
			case BtState.OPEN:
			case BtState.BOUND:
				// No controller here does BR/EDR, and no driver can open a channel for a PSM
				if (!is_le(type)) throw withErrno('ENOTSUP');
				if (psm) throw withErrno('ECONNREFUSED');

				sk.source = { ...source, type: source_type };
				sk.destination = destination;
				sk.open();
				// The channel's timer ends the attempt at the same time, and says why
				timeout = -1;
				break;
			default:
				throw withErrno('EBADFD');
		}

		await bt_sock_wait_state(sk, BtState.CONNECTED, flags ? 0 : timeout, proc);
	},

	listen(socket) {
		const sk = l2cap_sk(socket);
		if (sk.state != BtState.BOUND) throw withErrno('EBADFD');
		sk.state = BtState.LISTEN;
	},

	// Nothing can connect to a controller that doesn't advertise, so this only ever waits
	async accept(socket, accepted, flags, proc) {
		const sk = l2cap_sk(socket);

		const stopped = (): boolean => {
			if (sk.state != BtState.LISTEN) throw withErrno('EBADFD');
			return false;
		};

		await wait_event_any([sk.wait], stopped, proc, flags ? 0 : sk.rcvtimeo);
		throw withErrno('EAGAIN');
	},

	getname(socket, peer) {
		const sk = l2cap_sk(socket);
		if (!peer) return abi.sockaddr_l2({ ...sk.source, psm: sk.source.psm || sk.destination.psm });
		if (sk.state != BtState.CONNECTED && sk.state != BtState.CONNECT) throw withErrno('ENOTCONN');
		return abi.sockaddr_l2(sk.destination);
	},

	async sendmsg(socket, { data, control }: Message, flags, proc) {
		const sk = l2cap_sk(socket);
		sk.throw_error();
		if (flags & MessageFlag.OutOfBand) throw withErrno('ENOTSUP');
		assert_no_error(sk);
		if (control?.byteLength) throw withErrno('EINVAL');
		if (data.byteLength > sk.omtu) throw withErrno('EMSGSIZE');

		const has_room = (): boolean => {
			assert_no_error(sk);
			return sk.wmem < sk.sndbuf;
		};
		if (!(await wait_event_any([sk.wait], has_room, proc, flags & MessageFlag.DontWait ? 0 : sk.sndtimeo))) throw withErrno('EAGAIN');

		const packet = data.slice();
		sk.wmem += packet.byteLength;
		void sk.connection!.hdev.driver.send(sk.connection!, sk.destination.cid, packet).then(() => {
			sk.wmem -= packet.byteLength;
			sk.wait.wake_up();
		});

		return packet.byteLength;
	},

	recvmsg(socket, length, flags, proc) {
		// Nothing is ever put on the error queue
		if (flags & MessageFlag.ErrorQueue) throw withErrno('EAGAIN');
		return bt_sock_recvmsg(socket, length, flags, proc);
	},

	poll: bt_sock_poll,
	ioctl: bt_sock_ioctl,

	shutdown(socket, how) {
		const sk = l2cap_sk(socket);
		const mask = how + 1;
		if ((sk.shutdown & mask) == mask) return;

		if (mask & ShutdownFlag.Receive) {
			sk.shutdown |= ShutdownFlag.Receive;
			sk.wait.wake_up();
			if ((sk.shutdown & mask) == mask) return;
		}

		sk.shutdown |= ShutdownFlag.Send;
		sk.close();
	},

	release(socket) {
		const sk = l2cap_sk(socket);
		void l2cap_sock_ops.shutdown!(socket, ShutdownMode.ReadWrite);
		sk.close();
	},

	getsockopt(socket, level: abi.BluetoothLevel, option: abi.BluetoothOption) {
		const sk = l2cap_sk(socket);

		if (level == abi.BluetoothLevel.L2cap) return getsockopt_old(sk, option as number);
		if (level != abi.BluetoothLevel.Bluetooth) throw withErrno('ENOPROTOOPT');

		switch (option) {
			case abi.BluetoothOption.Security:
				return abi.struct_bytes(abi.BtSecurity, { level: abi.BluetoothSecurity.Low });
			case abi.BluetoothOption.SendMtu:
				if (!is_le(sk.source.type)) throw withErrno('EINVAL');
				if (sk.state != BtState.CONNECTED) throw withErrno('ENOTCONN');
				return uint16_bytes(sk.omtu);
			case abi.BluetoothOption.ReceiveMtu:
				if (!is_le(sk.source.type)) throw withErrno('EINVAL');
				return uint16_bytes(sk.imtu);
			default:
				throw withErrno('ENOPROTOOPT');
		}
	},

	setsockopt(socket, level: abi.BluetoothLevel, option: abi.BluetoothOption, value) {
		const sk = l2cap_sk(socket);

		// The old options can only be changed for BR/EDR
		if (level == abi.BluetoothLevel.L2cap)
			throw withErrno((option as number as abi.L2capOption) == abi.L2capOption.Options ? 'EINVAL' : 'ENOPROTOOPT');
		if (level != abi.BluetoothLevel.Bluetooth) throw withErrno('ENOPROTOOPT');

		switch (option) {
			case abi.BluetoothOption.Security:
				set_security(value);
				break;
			case abi.BluetoothOption.SendMtu:
				if (!is_le(sk.source.type)) throw withErrno('EINVAL');
				if (sk.state == BtState.CONNECTED) throw withErrno('EISCONN');
				sk.omtu = read_uint16(value);
				break;
			case abi.BluetoothOption.ReceiveMtu:
				if (!is_le(sk.source.type)) throw withErrno('EINVAL');
				sk.imtu = read_uint16(value);
				break;
			default:
				throw withErrno('ENOPROTOOPT');
		}
	},
};

/** Make an L2CAP socket. LE only has packets, so `SOCK_SEQPACKET` is the only type there is. */
export function l2cap_sock_create(ops: ProtoOps, socket: Socket, protocol: number): void {
	if (socket.type != SocketType.SequentialPacket) throw withErrno('ESOCKTNOSUPPORT');
	socket.ops = ops;
	socket.sk = new L2capSock(socket, protocol);
}
