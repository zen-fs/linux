// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The Bluetooth socket ABI.
 * @see `<linux>/include/net/bluetooth/bluetooth.h`, `l2cap.h` and `hci_sock.h` next to it
 */
import { struct, types as t } from 'memium';
import { AF_BLUETOOTH } from './socket.js';

export const BTPROTO_L2CAP = 0,
	BTPROTO_HCI = 1,
	BTPROTO_SCO = 2,
	BTPROTO_RFCOMM = 3,
	BTPROTO_BNEP = 4,
	BTPROTO_CMTP = 5,
	BTPROTO_HIDP = 6,
	BTPROTO_AVDTP = 7,
	BTPROTO_ISO = 8;

export const BT_MAX_PROTO = BTPROTO_ISO + 1;

export const SOL_HCI = 0,
	SOL_L2CAP = 6,
	SOL_BLUETOOTH = 274;

export const BT_SECURITY = 4,
	BT_SNDMTU = 12,
	BT_RCVMTU = 13;

export const BT_SECURITY_SDP = 0,
	BT_SECURITY_LOW = 1,
	BT_SECURITY_MEDIUM = 2,
	BT_SECURITY_HIGH = 3,
	BT_SECURITY_FIPS = 4;

export const BDADDR_BREDR = 0,
	BDADDR_LE_PUBLIC = 1,
	BDADDR_LE_RANDOM = 2;

export const L2CAP_OPTIONS = 1,
	L2CAP_CONNINFO = 2;

export const L2CAP_CID_ATT = 4;

export const L2CAP_DEFAULT_MTU = 672;

export const HCI_DEV_NONE = 0xffff;

export const HCI_CHANNEL_RAW = 0,
	HCI_CHANNEL_USER = 1,
	HCI_CHANNEL_MONITOR = 2,
	HCI_CHANNEL_CONTROL = 3,
	HCI_CHANNEL_LOGGING = 4;

/** `BLUETOOTH_VER_4_0`, the first version with LE */
export const BLUETOOTH_VER_4_0 = 6;

/** `BDADDR_ANY` as `ba2str` writes it */
export const BDADDR_ANY = '00:00:00:00:00:00';

/** `ba2str`: the bytes of a `bdaddr_t` start with the end of the address */
export function ba2str(bytes: Iterable<number>): string {
	return Array.from(bytes, byte => byte.toString(16).padStart(2, '0'))
		.reverse()
		.join(':');
}

export function str2ba(address: string): number[] {
	return address
		.split(':')
		.map(byte => parseInt(byte, 16))
		.reverse();
}

export class BtSecurity extends struct('bt_security', { level: t.uint8, key_size: t.uint8, mic_len: t.uint8 }) {}

export class SockaddrL2 extends struct('sockaddr_l2', {
	family: t.uint16,
	psm: t.uint16,
	bdaddr: t.uint8(6).align(1),
	cid: t.uint16,
	bdaddr_type: t.uint8,
}) {}

export class L2capOptions extends struct('l2cap_options', {
	omtu: t.uint16,
	imtu: t.uint16,
	flush_to: t.uint16,
	mode: t.uint8,
	fcs: t.uint8,
	max_tx: t.uint8,
	txwin_size: t.uint16,
}) {}

export class L2capConninfo extends struct('l2cap_conninfo', {
	hci_handle: t.uint16,
	dev_class: t.uint8(3).align(1),
}) {}

export class SockaddrHci extends struct('sockaddr_hci', { hci_family: t.uint16, hci_dev: t.uint16, hci_channel: t.uint16 }) {}

/** The bytes of a structure with some of its fields set. The rest are 0. */
export function struct_bytes<T extends object>(
	Struct: { new (buffer: ArrayBuffer): T; readonly size: number },
	fields: { [K in Exclude<keyof T, 'constructor'>]?: T[K] extends number ? number : ArrayLike<number> }
): Uint8Array {
	const bytes = new Uint8Array(Struct.size);
	const instance = new Struct(bytes.buffer);
	for (const [name, value] of Object.entries(fields)) {
		if (typeof value == 'number') Object.assign(instance, { [name]: value });
		else (instance[name as keyof T] as Uint8Array).set(value as ArrayLike<number>);
	}
	return bytes;
}

/** @param channel an `HCI_CHANNEL_*` */
export function sockaddr_hci(channel: number, dev: number = HCI_DEV_NONE): Uint8Array {
	return struct_bytes(SockaddrHci, { hci_family: AF_BLUETOOTH, hci_dev: dev, hci_channel: channel });
}

export interface L2capAddress {
	psm: number;
	/** As `ba2str` writes it */
	address: string;
	cid: number;
	/** A `BDADDR_*` */
	type: number;
}

/** The bytes of a `struct sockaddr_l2`. Anything left out is 0. */
export function sockaddr_l2({ psm = 0, address = BDADDR_ANY, cid = 0, type = BDADDR_BREDR }: Partial<L2capAddress>): Uint8Array {
	return struct_bytes(SockaddrL2, { family: AF_BLUETOOTH, psm, bdaddr: str2ba(address), cid, bdaddr_type: type });
}

/** @param bytes the bytes of a `struct sockaddr_l2`, where anything missing from the end is 0 */
export function read_sockaddr_l2(bytes: Uint8Array): L2capAddress {
	const copy = new Uint8Array(SockaddrL2.size);
	copy.set(bytes.subarray(0, copy.byteLength));
	const { psm, bdaddr, cid, bdaddr_type } = new SockaddrL2(copy.buffer);
	return { psm, address: ba2str(bdaddr), cid, type: bdaddr_type };
}
