// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What goes over a Bluetooth management socket.
 * Every packet starts with a {@link MgmtHeader}, and a structure can be followed by a list.
 * @see `<linux>/include/net/bluetooth/mgmt.h`
 */
import { packed, struct, types as t } from 'memium';

export const MGMT_INDEX_NONE = 0xffff;

export const MGMT_STATUS_SUCCESS = 0x00,
	MGMT_STATUS_UNKNOWN_COMMAND = 0x01,
	MGMT_STATUS_NOT_CONNECTED = 0x02,
	MGMT_STATUS_FAILED = 0x03,
	MGMT_STATUS_CONNECT_FAILED = 0x04,
	MGMT_STATUS_BUSY = 0x0a,
	MGMT_STATUS_REJECTED = 0x0b,
	MGMT_STATUS_NOT_SUPPORTED = 0x0c,
	MGMT_STATUS_INVALID_PARAMS = 0x0d,
	MGMT_STATUS_DISCONNECTED = 0x0e,
	MGMT_STATUS_INVALID_INDEX = 0x11,
	MGMT_STATUS_PERMISSION_DENIED = 0x14;

export const MGMT_OP_READ_VERSION = 0x0001,
	MGMT_OP_READ_COMMANDS = 0x0002,
	MGMT_OP_READ_INDEX_LIST = 0x0003,
	MGMT_OP_READ_INFO = 0x0004,
	MGMT_OP_DISCONNECT = 0x0014,
	MGMT_OP_GET_CONNECTIONS = 0x0015,
	MGMT_OP_START_DISCOVERY = 0x0023,
	MGMT_OP_STOP_DISCOVERY = 0x0024,
	MGMT_OP_START_SERVICE_DISCOVERY = 0x003a,
	MGMT_OP_READ_EXT_INDEX_LIST = 0x003c,
	MGMT_OP_READ_EXT_INFO = 0x0042;

export const MGMT_EV_CMD_COMPLETE = 0x0001,
	MGMT_EV_CMD_STATUS = 0x0002,
	MGMT_EV_INDEX_ADDED = 0x0004,
	MGMT_EV_INDEX_REMOVED = 0x0005,
	MGMT_EV_NEW_SETTINGS = 0x0006,
	MGMT_EV_DEVICE_CONNECTED = 0x000b,
	MGMT_EV_DEVICE_DISCONNECTED = 0x000c,
	MGMT_EV_CONNECT_FAILED = 0x000d,
	MGMT_EV_DEVICE_FOUND = 0x0012,
	MGMT_EV_DISCOVERING = 0x0013,
	MGMT_EV_EXT_INDEX_ADDED = 0x0020,
	MGMT_EV_EXT_INDEX_REMOVED = 0x0021;

export const MGMT_SETTING_POWERED = 1 << 0,
	MGMT_SETTING_LE = 1 << 9;

export const MGMT_DEV_DISCONN_UNKNOWN = 0,
	MGMT_DEV_DISCONN_LOCAL_HOST = 2;

export const MGMT_DEV_FOUND_INITIATED_CONN = 1 << 3;

/** What to discover, which is a bit for each `BDADDR_*` */
export const DISCOV_TYPE_BREDR = 1,
	DISCOV_TYPE_LE = 6,
	DISCOV_TYPE_INTERLEAVED = 7;

/** The signal strength when it isn't known or doesn't matter */
export const HCI_RSSI_INVALID = 127;

export const EIR_NAME_SHORT = 0x08,
	EIR_NAME_COMPLETE = 0x09,
	EIR_APPEARANCE = 0x19;

export const HCI_MAX_NAME_LENGTH = 248,
	HCI_MAX_SHORT_NAME_LENGTH = 10;

export class MgmtHeader extends struct('mgmt_hdr', { opcode: t.uint16, index: t.uint16, len: t.uint16 }, packed) {}

/** Followed by what the command answers with */
export class MgmtCommandComplete extends struct('mgmt_ev_cmd_complete', { opcode: t.uint16, status: t.uint8 }, packed) {}

export class MgmtCommandStatus extends struct('mgmt_ev_cmd_status', { opcode: t.uint16, status: t.uint8 }, packed) {}

/** The device a command or event is about, i.e. `struct mgmt_addr_info` */
export class MgmtAddress extends struct('mgmt_addr_info', { bdaddr: t.uint8(6), type: t.uint8 }, packed) {}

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

export class MgmtDeviceDisconnected extends struct('mgmt_ev_device_disconnected', { bdaddr: t.uint8(6), type: t.uint8, reason: t.uint8 }, packed) {}

export class MgmtConnectFailed extends struct('mgmt_ev_connect_failed', { bdaddr: t.uint8(6), type: t.uint8, status: t.uint8 }, packed) {}

/** Followed by EIR data */
export class MgmtDeviceFound extends struct(
	'mgmt_ev_device_found',
	{ bdaddr: t.uint8(6), type: t.uint8, rssi: t.int8, flags: t.uint32, eir_len: t.uint16 },
	packed
) {}

export class MgmtDiscovering extends struct('mgmt_ev_discovering', { type: t.uint8, discovering: t.uint8 }, packed) {}
