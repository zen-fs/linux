// SPDX-License-Identifier: LGPL-3.0-or-later
import { AddressFamily } from '@zenfs/linux/uapi/socket';
import { Module } from '../../module.js';
import type { ProtoOps } from '../socket.js';
import { sock_register, sock_unregister } from '../socket.js';
import { unix_create, unix_ops } from './af_unix.js';

/** Sockets between processes */
export const unix: Module = new Module({
	name: 'unix',
	description: 'Unix domain sockets',
	license: 'LGPL-3.0-or-later',
	init() {
		const ops: ProtoOps = { ...unix_ops, owner: this };
		sock_register({ family: AddressFamily.Unix, create: (socket, protocol) => unix_create(ops, socket, protocol) });
	},
	exit: () => sock_unregister(AddressFamily.Unix),
});
