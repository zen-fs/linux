// SPDX-License-Identifier: LGPL-3.0-or-later
import { Protocol, UEventGroup } from '@zenfs/linux/uapi/netlink';
import { AddressFamily } from '@zenfs/linux/uapi/socket';
import { encodeUTF8 } from 'utilium';
import type { UEvent } from '../../kobject.js';
import { uevent_listeners } from '../../kobject.js';
import { Module } from '../../module.js';
import type { ProtoOps } from '../socket.js';
import { sock_register, sock_unregister } from '../socket.js';
import { netlink_broadcast, netlink_create, netlink_ops, netlink_register, netlink_unregister } from './af_netlink.js';

export { netlink_broadcast, netlink_register, netlink_unregister } from './af_netlink.js';
export type { NetlinkProtocol } from './af_netlink.js';

/** i.e. `kobject_uevent_net_broadcast` */
function broadcast_uevent({ action, path, sequence, env }: UEvent): void {
	const lines = [`${action}@${path}`, ...Object.entries({ ...env, SEQNUM: sequence }).map(([name, value]) => `${name}=${value}`)];
	netlink_broadcast(Protocol.KObjectUEvent, UEventGroup.Kernel, encodeUTF8(lines.map(line => line + '\0').join('')));
}

/** Sockets between the kernel and programs, which device events are sent to */
export const netlink: Module = new Module({
	name: 'af_netlink',
	description: 'Netlink sockets',
	license: 'LGPL-3.0-or-later',
	init() {
		const ops: ProtoOps = { ...netlink_ops, owner: this };
		sock_register({ family: AddressFamily.Netlink, create: (socket, protocol) => netlink_create(ops, socket, protocol) });
		netlink_register(Protocol.KObjectUEvent, { groups: 32, anyone_receives: true, input() {} });
		uevent_listeners.add(broadcast_uevent);
	},
	exit() {
		uevent_listeners.delete(broadcast_uevent);
		netlink_unregister(Protocol.KObjectUEvent);
		sock_unregister(AddressFamily.Netlink);
	},
});
