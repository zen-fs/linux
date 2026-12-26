// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What both sides of the socket syscalls share.
 * Like the rest of the ABI, both the kernel and userspace import this.
 * @see `<linux>/include/linux/socket.h` and `<linux>/include/uapi/asm-generic/socket.h`
 */
import { struct, types as t } from 'memium';
import { long } from './abi.js';

export const AF_UNSPEC = 0,
	AF_UNIX = 1,
	AF_INET = 2,
	AF_INET6 = 10,
	AF_BLUETOOTH = 31;

/** How many address families there can be, i.e. `NPROTO` */
export const AF_MAX = 46;

export const SOCK_STREAM = 1,
	SOCK_DGRAM = 2,
	SOCK_RAW = 3,
	SOCK_RDM = 4,
	SOCK_SEQPACKET = 5,
	SOCK_DCCP = 6,
	SOCK_PACKET = 10;

export const SOCK_MAX = SOCK_PACKET + 1;

/** The part of a socket's type that isn't flags */
export const SOCK_TYPE_MASK = 0xf;

export const SOCK_NONBLOCK = 0o4000,
	SOCK_CLOEXEC = 0o2000000;

export const SHUT_RD = 0,
	SHUT_WR = 1,
	SHUT_RDWR = 2;

export const MSG_OOB = 0x1,
	MSG_PEEK = 0x2,
	MSG_CTRUNC = 0x8,
	MSG_TRUNC = 0x20,
	MSG_DONTWAIT = 0x40,
	MSG_EOR = 0x80,
	MSG_WAITALL = 0x100,
	MSG_ERRQUEUE = 0x2000,
	MSG_NOSIGNAL = 0x4000;

export const SOL_SOCKET = 1;

export const SO_REUSEADDR = 2,
	SO_TYPE = 3,
	SO_ERROR = 4,
	SO_SNDBUF = 7,
	SO_RCVBUF = 8,
	SO_RCVTIMEO_OLD = 20,
	SO_SNDTIMEO_OLD = 21,
	SO_PROTOCOL = 38,
	SO_DOMAIN = 39,
	SO_RCVTIMEO_NEW = 66,
	SO_SNDTIMEO_NEW = 67;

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
	/** The `MSG_*` flags, e.g. `MSG_TRUNC` when only part of the message fit */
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
