// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Sockets between the kernel and programs.
 * @see `<linux>/include/uapi/linux/netlink.h`
 */
import { struct, types as t } from 'memium';

/** The protocols, i.e. `NETLINK_*` */
export enum Protocol {
	/** Events about devices */
	KObjectUEvent = 15,
}

/** How many protocols there can be */
export const MAX_LINKS = 32;

/** `struct sockaddr_nl` */
export class SocketAddress extends struct('sockaddr_nl', {
	nl_family: t.uint16,
	nl_pad: t.uint16,
	/** The number of a socket, which is 0 for the kernel */
	nl_pid: t.uint32,
	/** A bit for every one of the first 32 multicast groups */
	nl_groups: t.uint32,
}) {}

/** The level of {@link SocketOption} */
export const SOL_NETLINK = 270;

export enum SocketOption {
	/** Takes the number of a multicast group, starting at 1 */
	AddMembership = 1,
	DropMembership = 2,
	/** Gives a bit for every group the socket is in */
	ListMemberships = 9,
}

/** The multicast groups of `Protocol.KObjectUEvent` */
export enum UEventGroup {
	/** Events the way that the kernel sends them */
	Kernel = 1,
	/** The same events once udev is done with them */
	Udev = 2,
}
