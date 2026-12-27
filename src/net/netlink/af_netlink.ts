// SPDX-License-Identifier: LGPL-3.0-or-later
/** Sockets between the kernel and programs. @see `<linux>/net/netlink/af_netlink.c` */
import * as abi from '@zenfs/linux/uapi/netlink';
import { AddressFamily, MessageFlag, SocketType } from '@zenfs/linux/uapi/socket';
import { withErrno } from 'kerium';
import { Cap, capable } from '../../capability.js';
import { EPOLLERR, EPOLLIN, EPOLLOUT } from '../../fs/devtmpfs.js';
import type { Process } from '../../process.js';
import { wait_event_any } from '../../wait.js';
import type { SocketCredentials } from '../core/scm.js';
import { credentials_of, scm_destroy, scm_send } from '../core/scm.js';
import { Sock, sock_writeable } from '../core/sock.js';
import type { ProtoOps, Socket } from '../socket.js';

interface NetlinkPacket {
	readonly data: Uint8Array;
	/** The number of the socket that sent this */
	readonly portid: number;
	/** The multicast group that this was sent to, or 0 */
	readonly group: number;
	readonly sender: SocketCredentials;
}

/** What the kernel does with a protocol, i.e. `struct netlink_kernel_cfg` */
export interface NetlinkProtocol {
	/** How many multicast groups there are */
	readonly groups: number;
	/** Whether receiving from multicast groups takes no privileges, i.e. `NL_CFG_F_NONROOT_RECV` */
	readonly anyone_receives?: boolean;
	/** Whether sending to other sockets takes no privileges, i.e. `NL_CFG_F_NONROOT_SEND` */
	readonly anyone_sends?: boolean;
	/** Called with what is sent to the kernel */
	input?(data: Uint8Array, proc?: Process): void;
}

/** What the kernel sends messages as */
const kernel_credentials: SocketCredentials = { pid: 0, uid: 0, gid: 0 };

const protocols = new Map<number, NetlinkProtocol>();

const sockets = new Set<NetlinkSock>();

/** `struct netlink_sock` */
export class NetlinkSock extends Sock {
	/** The number of the socket, which it has once it is bound */
	public portid?: number;

	public readonly groups = new Set<number>();

	/** Where messages without an address go */
	public destination: { portid: number; group: number } = { portid: 0, group: 0 };

	public readonly packets: NetlinkPacket[] = [];

	public override get connected(): boolean {
		return true;
	}

	public override get rmem(): number {
		return this.packets.reduce((total, { data }) => total + data.byteLength, 0);
	}

	/** @throws EADDRINUSE when another socket has the number */
	public insert(portid: number): void {
		if (find_socket(this.protocol, portid)) throw withErrno('EADDRINUSE');
		this.portid = portid;
	}

	/** Get a number, which is that of the process unless another socket has it already, i.e. `netlink_autobind` */
	public autobind(proc?: Process): void {
		let portid = proc?.pid ?? 0;
		for (let next = -4097; !portid || find_socket(this.protocol, portid); next--) portid = next >>> 0;
		this.portid = portid;
	}

	/** @returns whether there was room */
	public queue(packet: NetlinkPacket): boolean {
		const data = this.filter_packet(packet.data);
		if (!data) return true;
		if (this.rmem >= this.rcvbuf) return false;
		this.packets.push({ ...packet, data });
		this.wait.wake_up();
		return true;
	}
}

function find_socket(protocol: number, portid: number): NetlinkSock | undefined {
	for (const sk of sockets) if (sk.protocol == protocol && sk.portid === portid) return sk;
}

function netlink_sk({ sk }: Socket): NetlinkSock {
	return sk as NetlinkSock;
}

/** Make a protocol available, i.e. `netlink_kernel_create` */
export function netlink_register(protocol: abi.Protocol, config: NetlinkProtocol): void {
	if (protocols.has(protocol)) throw withErrno('EADDRINUSE');
	protocols.set(protocol, config);
}

export function netlink_unregister(protocol: abi.Protocol): void {
	protocols.delete(protocol);
}

function deliver(protocol: number, packet: NetlinkPacket): void {
	for (const sk of sockets) {
		if (sk.protocol != protocol || !sk.groups.has(packet.group) || (packet.portid && sk.portid === packet.portid)) continue;
		if (sk.queue(packet)) continue;
		sk.error = withErrno('ENOBUFS');
		sk.wait.wake_up();
	}
}

/** Send something from the kernel to a multicast group, i.e. `netlink_broadcast` */
export function netlink_broadcast(protocol: abi.Protocol, group: number, data: Uint8Array): void {
	deliver(protocol, { data, portid: 0, group, sender: kernel_credentials });
}

function read_address(bytes: Uint8Array): abi.SocketAddress {
	if (bytes.byteLength < abi.SocketAddress.size) throw withErrno('EINVAL');
	const address = new abi.SocketAddress(bytes.slice().buffer);
	if ((address.nl_family as AddressFamily) != AddressFamily.Netlink) throw withErrno('EINVAL');
	return address;
}

function address_bytes(portid: number, groups: number): Uint8Array {
	const address = new abi.SocketAddress(new ArrayBuffer(abi.SocketAddress.size));
	Object.assign(address, { nl_family: AddressFamily.Netlink, nl_pid: portid, nl_groups: groups });
	return new Uint8Array(address.buffer);
}

/** The bit of a group in an address, i.e. `netlink_group_mask` */
const group_bit = (group: number): number => (group && group <= 32 ? (1 << (group - 1)) >>> 0 : 0);

/** The number of the first group in an address, or 0 */
const first_group = (groups: number): number => (groups ? 32 - Math.clz32(groups & -groups) : 0);

function require_admin(allowed: boolean | undefined, proc?: Process): void {
	if (!allowed && proc && !capable(proc, Cap.NET_ADMIN)) throw withErrno('EPERM');
}

/** Send something to one socket, i.e. `netlink_unicast` */
async function unicast(sk: NetlinkSock, packet: NetlinkPacket, portid: number, flags: number, proc?: Process): Promise<void> {
	if (!portid) {
		const protocol = protocols.get(sk.protocol);
		if (!protocol?.input) throw withErrno('ECONNREFUSED');
		return protocol.input(packet.data, proc);
	}

	const target = find_socket(sk.protocol, portid);
	if (!target) throw withErrno('ECONNREFUSED');

	const timeout = flags & MessageFlag.DontWait ? 0 : sk.sndtimeo;
	const is_sent = () => {
		if (!sockets.has(target)) throw withErrno('ECONNREFUSED');
		return target.queue(packet);
	};
	if (!(await wait_event_any([target.wait], is_sent, proc, timeout))) throw withErrno('EAGAIN');
}

export const netlink_ops: Omit<ProtoOps, 'owner'> = {
	family: AddressFamily.Netlink,

	bind(socket, bytes, proc) {
		const sk = netlink_sk(socket);
		const { nl_pid, nl_groups } = read_address(bytes);
		const { groups, anyone_receives } = protocols.get(sk.protocol)!;

		if (nl_groups) require_admin(anyone_receives, proc);
		if (sk.portid !== undefined && nl_pid != sk.portid) throw withErrno('EINVAL');

		if (sk.portid === undefined) {
			if (nl_pid) sk.insert(nl_pid);
			else sk.autobind(proc);
		}

		for (let group = 1; group <= Math.min(groups, 32); group++) {
			if (nl_groups & group_bit(group)) sk.groups.add(group);
			else sk.groups.delete(group);
		}
	},

	connect(socket, bytes, flags, proc) {
		const sk = netlink_sk(socket);
		const { nl_pid: portid, nl_groups } = read_address(bytes);
		if (portid || nl_groups) require_admin(protocols.get(sk.protocol)!.anyone_sends, proc);
		if (sk.portid === undefined) sk.autobind(proc);
		sk.destination = { portid, group: first_group(nl_groups) };
	},

	getname(socket, peer) {
		const sk = netlink_sk(socket);
		if (peer) return address_bytes(sk.destination.portid, group_bit(sk.destination.group));
		return address_bytes(
			sk.portid ?? 0,
			[...sk.groups].reduce((bits, group) => bits | group_bit(group), 0)
		);
	},

	async sendmsg(socket, { name, data, control }, flags, proc) {
		const sk = netlink_sk(socket);
		if (flags & MessageFlag.OutOfBand) throw withErrno('ENOTSUP');
		if (!data.byteLength) throw withErrno('ENODATA');

		const scm = scm_send(proc, control);
		scm_destroy(scm);

		let { portid, group } = sk.destination;
		if (name?.byteLength) {
			const { nl_pid, nl_groups } = read_address(name);
			portid = nl_pid;
			group = first_group(nl_groups);
			if (portid || group) require_admin(protocols.get(sk.protocol)!.anyone_sends, proc);
		}

		if (sk.portid === undefined) sk.autobind(proc);
		if (data.byteLength > sk.sndbuf - 32) throw withErrno('EMSGSIZE');

		const packet: NetlinkPacket = { data: data.slice(), portid: sk.portid!, group, sender: scm.credentials ?? credentials_of(proc) };
		if (group) deliver(sk.protocol, packet);
		await unicast(sk, packet, portid, flags, proc);
		return data.byteLength;
	},

	async recvmsg(socket, length, flags, proc) {
		const sk = netlink_sk(socket);
		if (flags & MessageFlag.OutOfBand) throw withErrno('ENOTSUP');

		const arrived = () => {
			sk.throw_error();
			return !!sk.packets.length;
		};
		if (!(await wait_event_any([sk.wait], arrived, proc, flags & MessageFlag.DontWait ? 0 : sk.rcvtimeo))) throw withErrno('EAGAIN');

		const [{ data, portid, group, sender }] = sk.packets;
		if (!(flags & MessageFlag.Peek)) {
			sk.packets.shift();
			sk.wait.wake_up();
		}

		const is_truncated = data.byteLength > length;
		return {
			name: address_bytes(portid, group_bit(group)),
			data: data.subarray(0, length),
			flags: is_truncated ? MessageFlag.Truncated : 0,
			length: flags & MessageFlag.Truncated ? data.byteLength : undefined,
			scm: {
				files: [],
				credentials: sk.pass_credentials ? sender : undefined,
				process: sk.pass_pidfd ? sender.process : undefined,
			},
		};
	},

	poll(socket) {
		const sk = netlink_sk(socket);
		return (sk.packets.length ? EPOLLIN : 0) | (sk.error ? EPOLLERR : 0) | (sock_writeable(sk) ? EPOLLOUT : 0);
	},

	getsockopt(socket, level, option) {
		if (level != abi.SOL_NETLINK || (option as abi.SocketOption) != abi.SocketOption.ListMemberships) throw withErrno('ENOPROTOOPT');
		const sk = netlink_sk(socket);
		const words = new Uint32Array(Math.ceil(protocols.get(sk.protocol)!.groups / 32));
		for (const group of sk.groups) words[(group - 1) >> 5] |= 1 << ((group - 1) & 31);
		return new Uint8Array(words.buffer);
	},

	setsockopt(socket, level, option: abi.SocketOption, value) {
		if (level != abi.SOL_NETLINK) throw withErrno('ENOPROTOOPT');
		if (option != abi.SocketOption.AddMembership && option != abi.SocketOption.DropMembership) throw withErrno('ENOPROTOOPT');
		if (value.byteLength < 4) throw withErrno('EINVAL');

		const sk = netlink_sk(socket);
		const { groups } = protocols.get(sk.protocol)!;
		const [group] = new Uint32Array(value.slice(0, 4).buffer);
		if (!group || group > groups) throw withErrno('EINVAL');
		if (option == abi.SocketOption.AddMembership) sk.groups.add(group);
		else sk.groups.delete(group);
	},

	release(socket) {
		const sk = netlink_sk(socket);
		sockets.delete(sk);
		sk.wait.wake_up();
	},
};

export function netlink_create(ops: ProtoOps, socket: Socket, protocol: number): void {
	if (socket.type != SocketType.Raw && socket.type != SocketType.Datagram) throw withErrno('ESOCKTNOSUPPORT');
	if (protocol < 0 || protocol >= abi.MAX_LINKS || !protocols.has(protocol)) throw withErrno('EPROTONOSUPPORT');

	const sk = new NetlinkSock(socket, AddressFamily.Netlink, protocol);
	socket.ops = ops;
	socket.sk = sk;
	sockets.add(sk);
}
