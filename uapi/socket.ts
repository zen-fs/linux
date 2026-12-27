// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What both sides of the socket syscalls share.
 * Like the rest of the ABI, both the kernel and userspace import this.
 * @see `<linux>/include/linux/socket.h` and `<linux>/include/uapi/asm-generic/socket.h`
 */
import { withErrno } from 'kerium';
import { struct, types as t } from 'memium';
import { encodeUTF8 } from 'utilium';
import { long } from './abi.js';

/** Address families */
export enum AddressFamily {
	Unspecified = 0,
	Unix = 1,
	Inet = 2,
	Inet6 = 10,
	Netlink = 16,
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

/** Descriptors that are received get closed by `execve` */
export const MSG_CMSG_CLOEXEC = 0x40000000;

/** Options at `SOL_SOCKET` */
export enum SocketOption {
	ReuseAddress = 2,
	Type = 3,
	Error = 4,
	SendBuffer = 7,
	ReceiveBuffer = 8,
	PassCredentials = 16,
	PeerCredentials = 17,
	ReceiveTimeoutOld = 20,
	SendTimeoutOld = 21,
	/** Takes a `struct sock_fprog`, or the instructions themselves when it isn't a program setting it */
	AttachFilter = 26,
	DetachFilter = 27,
	TimestampOld = 29,
	AcceptsConnections = 30,
	SendBufferForce = 32,
	ReceiveBufferForce = 33,
	Protocol = 38,
	Domain = 39,
	/** Whether the filter has to stay the way it is */
	LockFilter = 44,
	PeerGroups = 59,
	ReceiveTimeoutNew = 66,
	SendTimeoutNew = 67,
	/** Whether to give a descriptor for the process that sent something */
	PassPidfd = 76,
	/** A descriptor for the process on the other end */
	PeerPidfd = 77,
}

/** The size of a `struct sockaddr_storage`, which no address is bigger than */
export const maxAddressSize = 128;

/** `struct timeval`, which the timeout options take */
export class Timeval extends struct('timeval', { sec: long, usec: long }) {}

/** @param time in milliseconds */
export function timeval_bytes(time: number): Uint8Array {
	const value = new Timeval(new ArrayBuffer(Timeval.size));
	const sec = Math.floor(time / 1000);
	Object.assign(value, { sec, usec: Math.floor((time - sec * 1000) * 1000) });
	return new Uint8Array(value.buffer);
}

/** `struct ucred` */
export class UserCredentials extends struct('ucred', { pid: t.int32, uid: t.uint32, gid: t.uint32 }) {}

export function credentials_bytes({ pid, uid, gid }: { pid: number; uid: number; gid: number }): Uint8Array {
	const ucred = new UserCredentials(new ArrayBuffer(UserCredentials.size));
	Object.assign(ucred, { pid, uid, gid });
	return new Uint8Array(ucred.buffer);
}

/** Control messages at `SOL_SOCKET`, i.e. `SCM_*` */
export enum ControlType {
	/** Descriptors */
	Rights = 1,
	/** Who sent the data, as `UserCredentials` */
	Credentials = 2,
	/** A descriptor for the process that sent the data */
	Pidfd = 4,
	/** When the data was sent, as a `Timeval` */
	Timestamp = 29,
}

/** `struct cmsghdr`, with the padding that musl has in place of the other half of a 64-bit `size_t` */
export class ControlHeader extends struct('cmsghdr', { len: t.uint32, __pad: t.uint32, level: t.int32, type: t.int32 }) {}

export interface ControlMessage {
	level: number;
	type: number;
	data: Uint8Array;
}

/** `CMSG_ALIGN`, for a 32-bit `size_t` */
function control_align(length: number): number {
	return (length + 3) & ~3;
}

/** @throws EINVAL when one of the messages doesn't fit in the rest of the control data */
export function read_control(bytes: Uint8Array): ControlMessage[] {
	const messages: ControlMessage[] = [];

	for (let offset = 0; offset + ControlHeader.size <= bytes.byteLength;) {
		const { len, level, type } = new ControlHeader(bytes.slice(offset, offset + ControlHeader.size).buffer);
		if (len < ControlHeader.size || offset + len > bytes.byteLength) throw withErrno('EINVAL');
		messages.push({ level, type, data: bytes.slice(offset + ControlHeader.size, offset + len) });
		offset += control_align(len);
	}

	return messages;
}

export function write_control(messages: readonly ControlMessage[]): Uint8Array {
	const bytes = new Uint8Array(messages.reduce((total, { data }) => total + control_align(ControlHeader.size + data.byteLength), 0));
	let offset = 0;

	for (const { level, type, data } of messages) {
		const len = ControlHeader.size + data.byteLength;
		Object.assign(new ControlHeader(bytes.buffer, offset), { len, level, type });
		bytes.set(data, offset + ControlHeader.size);
		offset += control_align(len);
	}

	return bytes;
}

/** The most that can come before a NUL in the path of a Unix socket, in bytes */
export const maxUnixPath = 108;

/** The address of a Unix socket, i.e. `struct sockaddr_un`. One that starts with a NUL isn't a file. */
export function sockaddr_un(path: string): Uint8Array {
	const name = encodeUTF8(path.startsWith('\0') ? path : path + '\0');
	const address = new Uint8Array(2 + name.byteLength);
	address[0] = AddressFamily.Unix;
	address.set(name, 2);
	return address;
}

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
