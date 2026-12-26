// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What both sides of the socket syscalls share.
 * Like the rest of the ABI, both the kernel and userspace import this.
 * @see `<linux>/include/linux/socket.h` and `<linux>/include/uapi/asm-generic/socket.h`
 */
import { struct, types as t } from 'memium';
import { long } from './abi.js';

/** Address families */
export enum AddressFamily {
	Unspecified = 0,
	Unix = 1,
	Inet = 2,
	Inet6 = 10,
	Bluetooth = 31,
}

/** How many address families there can be, i.e. `NPROTO` */
export const AF_MAX = 46;

/** Socket types */
export enum SocketType {
	Stream = 1,
	Datagram = 2,
	Raw = 3,
	ReliableDatagram = 4,
	SequentialPacket = 5,
	Dccp = 6,
	Packet = 10,
}

export const SOCK_MAX = SocketType.Packet + 1;

/** The part of a socket's type that isn't flags */
export const SOCK_TYPE_MASK = 0xf;

/** Flags that can be part of the type */
export enum SocketFlag {
	NonBlocking = 0o4000,
	CloseOnExec = 0o2000000,
}

/** Which ways to shut down */
export enum ShutdownMode {
	Read = 0,
	Write = 1,
	ReadWrite = 2,
}

/** Flags of messages */
export enum MessageFlag {
	OutOfBand = 0x1,
	Peek = 0x2,
	ControlTruncated = 0x8,
	Truncated = 0x20,
	DontWait = 0x40,
	EndOfRecord = 0x80,
	WaitAll = 0x100,
	ErrorQueue = 0x2000,
	NoSignal = 0x4000,
}

export const SOL_SOCKET = 1;

/** Options at `SOL_SOCKET` */
export enum SocketOption {
	ReuseAddress = 2,
	Type = 3,
	Error = 4,
	SendBuffer = 7,
	ReceiveBuffer = 8,
	ReceiveTimeoutOld = 20,
	SendTimeoutOld = 21,
	Protocol = 38,
	Domain = 39,
	ReceiveTimeoutNew = 66,
	SendTimeoutNew = 67,
}

/** The size of a `struct sockaddr_storage`, which no address is bigger than */
export const maxAddressSize = 128;

/** `struct timeval`, which the timeout options take */
export class Timeval extends struct('timeval', { sec: long, usec: long }) {}

/** A message to send, i.e. what a `struct msghdr` points at */
export interface Message {
	/** Where it goes, as a `sockaddr` */
	name?: Uint8Array;
	data: Uint8Array;
	/** A run of `struct cmsghdr` */
	control?: Uint8Array;
}

export interface ReceivedMessage extends Message {
	/** Made of {@link MessageFlag}s, like `Truncated` when only part of the message fit */
	flags: number;
	/** What the call returns when that isn't how much data there is, i.e. for a caller that passed `MSG_TRUNC` */
	length?: number;
}

/** What `recvmsg` leaves in the region. The name, the control data and then the data follow it. */
export class ReceivedHeader extends struct('received', {
	flags: t.uint32,
	namelen: t.uint32,
	controllen: t.uint32,
}) {}

/** @returns how many bytes it took */
export function write_received(into: Uint8Array, { name, control, data, flags }: ReceivedMessage): number {
	const namelen = name?.byteLength ?? 0;
	const controllen = control?.byteLength ?? 0;

	Object.assign(new ReceivedHeader(into.buffer, into.byteOffset), { flags, namelen, controllen });

	if (name) into.set(name, ReceivedHeader.size);
	if (control) into.set(control, ReceivedHeader.size + namelen);
	into.set(data, ReceivedHeader.size + namelen + controllen);

	return ReceivedHeader.size + namelen + controllen + data.byteLength;
}

export function read_received(from: Uint8Array): Required<Omit<ReceivedMessage, 'length'>> {
	const { flags, namelen, controllen } = new ReceivedHeader(from.buffer, from.byteOffset);
	const control = ReceivedHeader.size + namelen;
	return {
		flags,
		name: from.slice(ReceivedHeader.size, control),
		control: from.slice(control, control + controllen),
		data: from.slice(control + controllen),
	};
}
