// SPDX-License-Identifier: LGPL-3.0-or-later
import { ba2str, BLUETOOTH_VER_4_0, BluetoothAddressType, HciChannel, str2ba, struct_bytes } from '@zenfs/linux/uapi/bluetooth';
import * as mgmt from '@zenfs/linux/uapi/mgmt';
import type { Exception } from 'kerium';
import { warn } from 'kerium/log';
import { encodeUTF8 } from 'utilium';
import type { Discovery, FoundDevice, HciConn, HciDev } from './hci_core.js';
import { hci_devices } from './hci_core.js';
import type { HciMgmtChannel, HciMgmtHandler, HciSock } from './hci_sock.js';
import { HciSockFlag } from './hci_sock.js';
import { join_bytes, mgmt_cmd_complete, mgmt_send_event } from './mgmt_util.js';

/** The version of the interface this follows */
const MGMT_VERSION = 1,
	MGMT_REVISION = 23;

/** What `struct mgmt_ev_ext_index` has for a controller that is configured and on `HCI_VIRTUAL` */
const ext_index = { type: 0, bus: 0 };

/** The company identifier that isn't any company's */
const NO_MANUFACTURER = 0xffff;

/** A controller is on for as long as it is there, and can't be told to do anything else */
const settings = mgmt.Setting.Powered | mgmt.Setting.LowEnergy;

function uint16_list(values: Iterable<number>): Uint8Array {
	return new Uint8Array(Uint16Array.from(values).buffer);
}

function uint32_bytes(value: number): Uint8Array {
	return new Uint8Array(Uint32Array.of(value).buffer);
}

function eir_data(type: number, data: Uint8Array): Uint8Array {
	return join_bytes([1 + data.byteLength, type], data);
}

function eir_name(name?: string): Uint8Array {
	return name ? eir_data(mgmt.EirType.NameComplete, encodeUTF8(name).subarray(0, mgmt.HCI_MAX_NAME_LENGTH)) : new Uint8Array();
}

function mgmt_event(event: number, hdev: HciDev, payload: Uint8Array, flag: HciSockFlag = HciSockFlag.TRUSTED): void {
	mgmt_send_event(event, hdev, HciChannel.Control, payload, flag);
}

export function mgmt_index_added(hdev: HciDev): void {
	mgmt_event(mgmt.Event.IndexAdded, hdev, new Uint8Array(), HciSockFlag.INDEX_EVENTS);
	mgmt_event(mgmt.Event.ExtendedIndexAdded, hdev, Uint8Array.of(ext_index.type, ext_index.bus), HciSockFlag.EXT_INDEX_EVENTS);
}

export function mgmt_index_removed(hdev: HciDev): void {
	mgmt_event(mgmt.Event.IndexRemoved, hdev, new Uint8Array(), HciSockFlag.INDEX_EVENTS);
	mgmt_event(mgmt.Event.ExtendedIndexRemoved, hdev, Uint8Array.of(ext_index.type, ext_index.bus), HciSockFlag.EXT_INDEX_EVENTS);
}

export function mgmt_power_off(hdev: HciDev): void {
	mgmt_event(mgmt.Event.NewSettings, hdev, uint32_bytes(settings & ~mgmt.Setting.Powered), HciSockFlag.SETTING_EVENTS);
}

export function mgmt_device_connected({ hdev, address, type, name }: HciConn): void {
	const eir = eir_name(name);
	const event = { bdaddr: str2ba(address), type, flags: mgmt.DEV_FOUND_INITIATED_CONN, eir_len: eir.byteLength };
	mgmt_event(mgmt.Event.DeviceConnected, hdev, join_bytes(struct_bytes(mgmt.DeviceConnected, event), eir));
}

/** @param error what the link ended with */
export function mgmt_device_disconnected({ hdev, address, type }: HciConn, { code }: Exception): void {
	// The controller being removed says enough about its links
	if (hci_devices.get(hdev.id) !== hdev) return;

	const reason = code == 'ECONNRESET' ? mgmt.DisconnectReason.Unknown : mgmt.DisconnectReason.LocalHost;
	mgmt_event(mgmt.Event.DeviceDisconnected, hdev, struct_bytes(mgmt.DeviceDisconnected, { bdaddr: str2ba(address), type, reason }));
}

/** @param error what connecting failed with */
export function mgmt_connect_failed({ hdev, address, type }: HciConn, { code }: Exception): void {
	// Giving up on connecting isn't a failure
	if (code == 'ECONNABORTED') return;

	const status = code == 'ECONNRESET' ? mgmt.Status.Disconnected : mgmt.Status.ConnectFailed;
	mgmt_event(mgmt.Event.ConnectFailed, hdev, struct_bytes(mgmt.ConnectFailed, { bdaddr: str2ba(address), type, status }));
}

function mgmt_device_found(hdev: HciDev, { address, type, name }: FoundDevice): void {
	const eir = eir_name(name);
	const event = { bdaddr: str2ba(address), type, rssi: mgmt.HCI_RSSI_INVALID, eir_len: eir.byteLength };
	mgmt_event(mgmt.Event.DeviceFound, hdev, join_bytes(struct_bytes(mgmt.DeviceFound, event), eir));
}

export function mgmt_discovering(hdev: HciDev, { type }: Discovery, discovering: boolean): void {
	mgmt_event(mgmt.Event.Discovering, hdev, struct_bytes(mgmt.Discovering, { type, discovering: Number(discovering) }));
}

function read_version(sk: HciSock): void {
	const answer = struct_bytes(mgmt.Version, { version: MGMT_VERSION, revision: MGMT_REVISION });
	mgmt_cmd_complete(sk, mgmt.INDEX_NONE, mgmt.Opcode.ReadVersion, answer);
}

const untrusted_events = [
	mgmt.Event.IndexAdded,
	mgmt.Event.IndexRemoved,
	mgmt.Event.NewSettings,
	mgmt.Event.ExtendedIndexAdded,
	mgmt.Event.ExtendedIndexRemoved,
];

const trusted_events = [
	mgmt.Event.DeviceConnected,
	mgmt.Event.DeviceDisconnected,
	mgmt.Event.ConnectFailed,
	mgmt.Event.DeviceFound,
	mgmt.Event.Discovering,
];

function read_commands(sk: HciSock): void {
	const trusted = sk.flags.has(HciSockFlag.TRUSTED);

	const commands = [...handlers]
		.filter(([, { untrusted }]) => trusted || untrusted)
		.map(([opcode]) => opcode)
		.filter((opcode: mgmt.Opcode) => opcode != mgmt.Opcode.ReadVersion && opcode != mgmt.Opcode.ReadCommands);
	const events = (trusted ? [...untrusted_events, ...trusted_events] : untrusted_events).toSorted((first, second) => first - second);

	const counts = struct_bytes(mgmt.Commands, { num_commands: commands.length, num_events: events.length });
	mgmt_cmd_complete(sk, mgmt.INDEX_NONE, mgmt.Opcode.ReadCommands, join_bytes(counts, uint16_list([...commands, ...events])));
}

function read_index_list(sk: HciSock): void {
	mgmt_cmd_complete(sk, mgmt.INDEX_NONE, mgmt.Opcode.ReadIndexList, uint16_list([hci_devices.size, ...hci_devices.keys()]));
}

/** After this the socket only gets the extended events about controllers */
function read_ext_index_list(sk: HciSock): void {
	sk.flags.add(HciSockFlag.EXT_INDEX_EVENTS);
	sk.flags.delete(HciSockFlag.INDEX_EVENTS);

	const entries = Array.from(hci_devices.keys(), index => struct_bytes(mgmt.ExtendedIndex, { index, ...ext_index }));
	mgmt_cmd_complete(sk, mgmt.INDEX_NONE, mgmt.Opcode.ReadExtendedIndexList, join_bytes(uint16_list([entries.length]), ...entries));
}

interface ControllerInfo {
	bdaddr: number[];
	version: number;
	manufacturer: number;
	supported_settings: number;
	current_settings: number;
}

/** The parts of a controller's information that both commands have */
function controller_info({ address }: HciDev): ControllerInfo {
	return {
		bdaddr: str2ba(address),
		version: BLUETOOTH_VER_4_0,
		manufacturer: NO_MANUFACTURER,
		supported_settings: settings,
		current_settings: settings,
	};
}

function read_controller_info(sk: HciSock, hdev: HciDev): void {
	mgmt_cmd_complete(sk, hdev.id, mgmt.Opcode.ReadInfo, struct_bytes(mgmt.Info, controller_info(hdev)));
}

function read_ext_controller_info(sk: HciSock, hdev: HciDev): void {
	const eir = join_bytes(
		eir_data(mgmt.EirType.Appearance, uint16_list([0])),
		eir_data(mgmt.EirType.NameComplete, new Uint8Array()),
		eir_data(mgmt.EirType.NameShort, new Uint8Array())
	);
	const info = struct_bytes(mgmt.ExtendedInfo, { ...controller_info(hdev), eir_len: eir.byteLength });
	mgmt_cmd_complete(sk, hdev.id, mgmt.Opcode.ReadExtendedInfo, join_bytes(info, eir));
}

function disconnect(sk: HciSock, hdev: HciDev, data: Uint8Array): void {
	const { bdaddr, type } = new mgmt.Address(data.slice().buffer);
	const answer = (status: number): void => mgmt_cmd_complete(sk, hdev.id, mgmt.Opcode.Disconnect, data, status);

	if (type > BluetoothAddressType.LeRandom) return answer(mgmt.Status.InvalidParams);

	const address = ba2str(bdaddr);
	const connection = [...hdev.connections].find(connection => connection.address == address && connection.type == type);
	if (!connection) return answer(mgmt.Status.Disconnected);

	connection.abort();
	answer(mgmt.Status.Success);
}

function get_connections(sk: HciSock, hdev: HciDev): void {
	const connections = [...hdev.connections]
		.filter(({ connected }) => connected)
		.map(({ address, type }) => struct_bytes(mgmt.Address, { bdaddr: str2ba(address), type }));
	mgmt_cmd_complete(sk, hdev.id, mgmt.Opcode.GetConnections, join_bytes(uint16_list([connections.length]), ...connections));
}

async function report_devices(hdev: HciDev, discovery: Discovery, devices: AsyncIterable<FoundDevice>): Promise<void> {
	try {
		for await (const device of devices) {
			if (hdev.discovery !== discovery) return;
			mgmt_device_found(hdev, device);
		}
	} catch (error) {
		if ((error as Exception).code != 'ENODEV') warn(`${hdev.name}: failed to look for devices: ${String(error)}`);
	}

	if (hdev.discovery === discovery) hdev.stop_discovery();
}

/** @param rssi how strong the signal has to be, or `mgmt.HCI_RSSI_INVALID` */
function start_discovery_internal(sk: HciSock, hdev: HciDev, opcode: number, type: mgmt.DiscoveryType, services: string[], rssi: number): void {
	const answer = (status: number): void => mgmt_cmd_complete(sk, hdev.id, opcode, Uint8Array.of(type), status);

	if (hdev.discovery) return answer(mgmt.Status.Busy);
	if (type == mgmt.DiscoveryType.BrEdr || type == mgmt.DiscoveryType.Interleaved) return answer(mgmt.Status.NotSupported);
	if (type != mgmt.DiscoveryType.LowEnergy) return answer(mgmt.Status.InvalidParams);
	if (rssi != mgmt.HCI_RSSI_INVALID) return answer(mgmt.Status.NotSupported);

	let devices: AsyncIterable<FoundDevice>;
	try {
		devices = hdev.driver.discover(services);
	} catch (error) {
		return answer((error as Exception).code == 'EPERM' ? mgmt.Status.Rejected : mgmt.Status.Failed);
	}

	const discovery: Discovery = { type };
	answer(mgmt.Status.Success);
	hdev.start_discovery(discovery);
	void report_devices(hdev, discovery, devices);
}

function start_discovery(sk: HciSock, hdev: HciDev, [type]: Uint8Array): void {
	start_discovery_internal(sk, hdev, mgmt.Opcode.StartDiscovery, type, [], mgmt.HCI_RSSI_INVALID);
}

function read_uuid(bytes: Uint8Array): string {
	const digits = bytes.toReversed().reduce((text, byte) => text + byte.toString(16).padStart(2, '0'), '');
	return digits.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

function start_service_discovery(sk: HciSock, hdev: HciDev, data: Uint8Array): void {
	const { type, rssi, uuid_count } = new mgmt.StartServiceDiscovery(data.slice().buffer);
	const uuids = data.subarray(mgmt.StartServiceDiscovery.size);

	if (!hdev.discovery && uuids.byteLength != uuid_count * 16) {
		mgmt_cmd_complete(sk, hdev.id, mgmt.Opcode.StartServiceDiscovery, Uint8Array.of(type), mgmt.Status.InvalidParams);
		return;
	}

	const services = Array.from({ length: uuid_count }, (_, i) => read_uuid(uuids.subarray(i * 16, (i + 1) * 16)));
	start_discovery_internal(sk, hdev, mgmt.Opcode.StartServiceDiscovery, type, services, rssi);
}

function stop_discovery(sk: HciSock, hdev: HciDev, data: Uint8Array): void {
	const answer = (status: number): void => mgmt_cmd_complete(sk, hdev.id, mgmt.Opcode.StopDiscovery, data, status);

	if (!hdev.discovery) return answer(mgmt.Status.Rejected);
	if (hdev.discovery.type != (data[0] as mgmt.DiscoveryType)) return answer(mgmt.Status.InvalidParams);

	hdev.stop_discovery();
	answer(mgmt.Status.Success);
}

/** Only what can be done or answered with what a driver knows. Anything else is an unknown command. */
const handlers: ReadonlyMap<number, HciMgmtHandler> = new Map<number, HciMgmtHandler>([
	[mgmt.Opcode.ReadVersion, { size: 0, no_hdev: true, untrusted: true, handle: read_version }],
	[mgmt.Opcode.ReadCommands, { size: 0, no_hdev: true, untrusted: true, handle: read_commands }],
	[mgmt.Opcode.ReadIndexList, { size: 0, no_hdev: true, untrusted: true, handle: read_index_list }],
	[mgmt.Opcode.ReadInfo, { size: 0, untrusted: true, handle: read_controller_info }],
	[mgmt.Opcode.Disconnect, { size: mgmt.Address.size, handle: disconnect }],
	[mgmt.Opcode.GetConnections, { size: 0, handle: get_connections }],
	[mgmt.Opcode.StartDiscovery, { size: 1, handle: start_discovery }],
	[mgmt.Opcode.StopDiscovery, { size: 1, handle: stop_discovery }],
	[mgmt.Opcode.StartServiceDiscovery, { size: mgmt.StartServiceDiscovery.size, variable: true, handle: start_service_discovery }],
	[mgmt.Opcode.ReadExtendedIndexList, { size: 0, no_hdev: true, untrusted: true, handle: read_ext_index_list }],
	[mgmt.Opcode.ReadExtendedInfo, { size: 0, untrusted: true, handle: read_ext_controller_info }],
]);

/** The channel management sockets are bound to */
export const mgmt_channel: HciMgmtChannel = { channel: HciChannel.Control, handlers };
