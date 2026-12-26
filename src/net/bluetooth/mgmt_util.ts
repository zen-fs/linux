// SPDX-License-Identifier: LGPL-3.0-or-later
import type { HciChannel } from '@zenfs/linux/uapi/bluetooth';
import { struct_bytes } from '@zenfs/linux/uapi/bluetooth';
import { MGMT_INDEX_NONE, MgmtCommandComplete, MgmtCommandStatus, MgmtEvent, MgmtHeader, MgmtStatus } from '@zenfs/linux/uapi/mgmt';
import type { HciDev } from './hci_core.js';
import type { HciSock, HciSockFlag } from './hci_sock.js';
import { hci_send_to_channel } from './hci_sock.js';

export function join_bytes(...parts: Iterable<number>[]): Uint8Array {
	return Uint8Array.from(parts.flatMap(part => [...part]));
}

function mgmt_packet(opcode: number, index: number, payload: Uint8Array): Uint8Array {
	return join_bytes(struct_bytes(MgmtHeader, { opcode, index, len: payload.byteLength }), payload);
}

/** Tell every socket on a channel that has a flag about something */
export function mgmt_send_event(event: number, hdev: HciDev | undefined, channel: HciChannel, payload: Uint8Array, flag: HciSockFlag): void {
	hci_send_to_channel(channel, mgmt_packet(event, hdev?.id ?? MGMT_INDEX_NONE, payload), flag);
}

/** Answer a command with only a status */
export function mgmt_cmd_status(sk: HciSock, index: number, opcode: number, status: number): void {
	sk.queue_receive(mgmt_packet(MgmtEvent.CommandStatus, index, struct_bytes(MgmtCommandStatus, { opcode, status })));
}

export function mgmt_cmd_complete(sk: HciSock, index: number, opcode: number, answer: Uint8Array, status: number = MgmtStatus.Success): void {
	const complete = struct_bytes(MgmtCommandComplete, { opcode, status });
	sk.queue_receive(mgmt_packet(MgmtEvent.CommandComplete, index, join_bytes(complete, answer)));
}
