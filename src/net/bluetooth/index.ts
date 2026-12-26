// SPDX-License-Identifier: LGPL-3.0-or-later
import { BluetoothProtocol } from '@zenfs/linux/uapi/bluetooth';
import { AddressFamily } from '@zenfs/linux/uapi/socket';
import { Module } from '../../module.js';
import type { ProtoOps } from '../socket.js';
import { sock_register, sock_unregister } from '../socket.js';
import { bt_sock_create, bt_sock_register, bt_sock_unregister } from './af_bluetooth.js';
import { bt_sysfs_cleanup, bt_sysfs_init } from './hci_core.js';
import { hci_mgmt_chan_register, hci_mgmt_chan_unregister, hci_sock_create, hci_sock_ops } from './hci_sock.js';
import { l2cap_sock_create, l2cap_sock_ops } from './l2cap.js';
import { mgmt_channel } from './mgmt.js';

export { HciConn, HciDev } from './hci_core.js';
export type { Discovery, FoundDevice, HciDriver, LinkChannel } from './hci_core.js';

/** Bluetooth sockets, and what controllers are registered with */
export const bluetooth: Module = new Module({
	name: 'bluetooth',
	description: 'Bluetooth Core',
	license: 'LGPL-3.0-or-later',
	init() {
		const ops: ProtoOps = { ...l2cap_sock_ops, owner: this };
		const hci_ops: ProtoOps = { ...hci_sock_ops, owner: this };

		sock_register({ family: AddressFamily.Bluetooth, create: bt_sock_create });
		bt_sock_register(BluetoothProtocol.L2cap, {
			family: AddressFamily.Bluetooth,
			create: (socket, protocol) => l2cap_sock_create(ops, socket, protocol),
		});
		bt_sock_register(BluetoothProtocol.Hci, {
			family: AddressFamily.Bluetooth,
			create: (socket, protocol) => hci_sock_create(hci_ops, socket, protocol),
		});
		hci_mgmt_chan_register(mgmt_channel);
		bt_sysfs_init();
	},
	exit() {
		hci_mgmt_chan_unregister(mgmt_channel);
		bt_sock_unregister(BluetoothProtocol.Hci);
		bt_sock_unregister(BluetoothProtocol.L2cap);
		sock_unregister(AddressFamily.Bluetooth);
		bt_sysfs_cleanup();
	},
});
