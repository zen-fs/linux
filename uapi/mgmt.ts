// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What goes over a Bluetooth management socket.
 * Every packet starts with a {@link MgmtHeader}, and a structure can be followed by a list.
 * @see `<linux>/include/net/bluetooth/mgmt.h`
 */
import { packed, struct, types as t } from 'memium';
import type { BluetoothAddressType } from './bluetooth.js';

export const MGMT_INDEX_NONE = 0xffff;

/** What a command ended with */
export enum MgmtStatus {
	Success = 0x00,
	UnknownCommand = 0x01,
	NotConnected = 0x02,
	Failed = 0x03,
	ConnectFailed = 0x04,
	Busy = 0x0a,
	Rejected = 0x0b,
	NotSupported = 0x0c,
	InvalidParams = 0x0d,
	Disconnected = 0x0e,
	InvalidIndex = 0x11,
	PermissionDenied = 0x14,
}

/** Commands */
export enum MgmtOpcode {
	ReadVersion = 0x0001,
	ReadCommands = 0x0002,
	ReadIndexList = 0x0003,
	ReadInfo = 0x0004,
	Disconnect = 0x0014,
	GetConnections = 0x0015,
	StartDiscovery = 0x0023,
	StopDiscovery = 0x0024,
	StartServiceDiscovery = 0x003a,
	ReadExtendedIndexList = 0x003c,
	ReadExtendedInfo = 0x0042,
}

/** Events */
export enum MgmtEvent {
	CommandComplete = 0x0001,
	CommandStatus = 0x0002,
	IndexAdded = 0x0004,
	IndexRemoved = 0x0005,
	NewSettings = 0x0006,
	DeviceConnected = 0x000b,
	DeviceDisconnected = 0x000c,
	ConnectFailed = 0x000d,
	DeviceFound = 0x0012,
	Discovering = 0x0013,
	ExtendedIndexAdded = 0x0020,
	ExtendedIndexRemoved = 0x0021,
}

/** Settings of a controller */
export enum MgmtSetting {
	Powered = 1 << 0,
	LowEnergy = 1 << 9,
}

/** Why a device was disconnected */
export enum MgmtDisconnectReason {
	Unknown = 0,
	LocalHost = 2,
}

export const MGMT_DEV_FOUND_INITIATED_CONN = 1 << 3;

/** Which devices to look for */
export enum DiscoveryType {
	BrEdr = 1,
	LowEnergy = 6,
	Interleaved = 7,
}

/** The signal strength when it isn't known or doesn't matter */
export const HCI_RSSI_INVALID = 127;

/** Types of extended inquiry response data */
export enum EirType {
	NameShort = 0x08,
	NameComplete = 0x09,
	Appearance = 0x19,
}

export const HCI_MAX_NAME_LENGTH = 248,
	HCI_MAX_SHORT_NAME_LENGTH = 10;

export class MgmtHeader extends struct('mgmt_hdr', { opcode: t.uint16, index: t.uint16, len: t.uint16 }, packed) {}

/** Followed by what the command answers with */
export class MgmtCommandComplete extends struct(
	'mgmt_ev_cmd_complete',
	{ opcode: t.uint16.$type<MgmtOpcode>(), status: t.uint8.$type<MgmtStatus>() },
	packed
) {}

export class MgmtCommandStatus extends struct(
	'mgmt_ev_cmd_status',
	{ opcode: t.uint16.$type<MgmtOpcode>(), status: t.uint8.$type<MgmtStatus>() },
	packed
) {}

/** The device a command or event is about, i.e. `struct mgmt_addr_info` */
export class MgmtAddress extends struct('mgmt_addr_info', { bdaddr: t.uint8(6), type: t.uint8.$type<BluetoothAddressType>() }, packed) {}

export class MgmtVersion extends struct('mgmt_rp_read_version', { version: t.uint8, revision: t.uint16 }, packed) {}

/** Followed by the opcode of each command, and then of each event */
export class MgmtCommands extends struct('mgmt_rp_read_commands', { num_commands: t.uint16, num_events: t.uint16 }, packed) {}

export class MgmtInfo extends struct(
	'mgmt_rp_read_info',
	{
		bdaddr: t.uint8(6),
		version: t.uint8,
		manufacturer: t.uint16,
		supported_settings: t.uint32,
		current_settings: t.uint32,
		dev_class: t.uint8(3),
		name: t.uint8(HCI_MAX_NAME_LENGTH + 1),
		short_name: t.uint8(HCI_MAX_SHORT_NAME_LENGTH + 1),
	},
	packed
) {}

/** Followed by EIR data */
export class MgmtExtendedInfo extends struct(
	'mgmt_rp_read_ext_info',
	{
		bdaddr: t.uint8(6),
		version: t.uint8,
		manufacturer: t.uint16,
		supported_settings: t.uint32,
		current_settings: t.uint32,
		eir_len: t.uint16,
	},
	packed
) {}

/** One controller in the answer to `MGMT_OP_READ_EXT_INDEX_LIST` */
export class MgmtExtendedIndex extends struct('mgmt_rp_read_ext_index_list_entry', { index: t.uint16, type: t.uint8, bus: t.uint8 }, packed) {}

/** Followed by the 16 bytes of each UUID */
export class MgmtStartServiceDiscovery extends struct(
	'mgmt_cp_start_service_discovery',
	{ type: t.uint8, rssi: t.int8, uuid_count: t.uint16 },
	packed
) {}

/** Followed by EIR data */
export class MgmtDeviceConnected extends struct(
	'mgmt_ev_device_connected',
	{ bdaddr: t.uint8(6), type: t.uint8, flags: t.uint32, eir_len: t.uint16 },
	packed
) {}

export class MgmtDeviceDisconnected extends struct(
	'mgmt_ev_device_disconnected',
	{ bdaddr: t.uint8(6), type: t.uint8.$type<BluetoothAddressType>(), reason: t.uint8.$type<MgmtDisconnectReason>() },
	packed
) {}

export class MgmtConnectFailed extends struct(
	'mgmt_ev_connect_failed',
	{ bdaddr: t.uint8(6), type: t.uint8.$type<BluetoothAddressType>(), status: t.uint8.$type<MgmtStatus>() },
	packed
) {}

/** Followed by EIR data */
export class MgmtDeviceFound extends struct(
	'mgmt_ev_device_found',
	{ bdaddr: t.uint8(6), type: t.uint8, rssi: t.int8, flags: t.uint32, eir_len: t.uint16 },
	packed
) {}

export class MgmtDiscovering extends struct('mgmt_ev_discovering', { type: t.uint8.$type<DiscoveryType>(), discovering: t.uint8 }, packed) {}
