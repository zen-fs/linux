// SPDX-License-Identifier: LGPL-3.0-or-later
/// <reference types="web-bluetooth" preserve="true" />
import { BluetoothAddressType, L2CAP_CID_ATT } from '@zenfs/linux/uapi/bluetooth';
import { withErrno } from 'kerium';
import { warn } from 'kerium/log';
import { encodeUTF8 } from 'utilium';
import { Device } from '../../device.js';
import { Module } from '../../module.js';
import type { FoundDevice, HciConn, HciDriver } from '../../net/bluetooth/index.js';
import { bluetooth as bluetooth_core, HciDev } from '../../net/bluetooth/index.js';
import type { PlatformDevice } from '../base/platform.js';
import { PlatformDriver } from '../base/platform.js';
import { AttServer } from './att.js';
import { GattDatabase } from './gatt.js';
import { web_errno } from './errors.js';

/** A device the page may connect to */
export interface BluetoothPeer {
	/** What to connect a socket to, along with a type of `BDADDR_LE_RANDOM` */
	readonly address: string;
	device: BluetoothDevice;
	readonly database: GattDatabase;
}

/** By address */
const peers = new Map<string, BluetoothPeer>();

/**
 * Make up an address for a device, since Web Bluetooth only has an identifier.
 * It is the same for as long as the browser keeps the identifier.
 * The top two bits are set, which is what makes it a static random address.
 */
export function address_of_id(id: string): string {
	// FNV-1a, folded from 64 to 48 bits
	let hash = 0xcbf29ce484222325n;
	for (const byte of encodeUTF8(id)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
	const bits = BigInt.asUintN(48, hash ^ (hash >> 48n)) | (3n << 46n);

	return bits.toString(16).match(/../g)!.join(':');
}

/** Remember a device, unless it is already known */
function add_peer(device: BluetoothDevice): BluetoothPeer {
	const address = address_of_id(device.id);

	const existing = peers.get(address);
	if (!existing) {
		const peer: BluetoothPeer = { address, device, database: new GattDatabase() };
		peers.set(address, peer);
		return peer;
	}

	if (existing.device.id != device.id) throw withErrno('EEXIST', `${address} is already the address of another device`);
	if (!existing.device.gatt?.connected) existing.device = device;
	return existing;
}

/** A connection to a device by way of its `BluetoothRemoteGATTServer` */
class GattLink {
	public readonly server: AttServer;

	protected closed: boolean = false;

	/** Whether the page was connected before this, in which case it stays connected */
	protected readonly shared: boolean;

	protected readonly device: BluetoothDevice;

	public constructor(
		protected readonly connection: HciConn,
		protected readonly peer: BluetoothPeer,
		protected readonly gatt: BluetoothRemoteGATTServer
	) {
		this.device = peer.device;
		this.shared = gatt.connected;
		this.server = new AttServer(
			peer.database,
			data => connection.recv(L2CAP_CID_ATT, data),
			() => connection.del(withErrno('ETIMEDOUT'))
		);
	}

	protected readonly disconnected = (): void => this.connection.del(withErrno('ECONNRESET'));

	public async open(): Promise<void> {
		try {
			await this.gatt.connect();
			if (this.closed) return;
			this.device.addEventListener('gattserverdisconnected', this.disconnected);
			await this.peer.database.update(this.gatt);
		} catch (error) {
			throw web_errno(error);
		}
	}

	public close(): void {
		this.closed = true;
		this.device.removeEventListener('gattserverdisconnected', this.disconnected);
		this.server.close(this.shared && this.gatt.connected);
		if (!this.shared) this.gatt.disconnect();
	}
}

/** Every service the Bluetooth SIG has or could still give a number, which a page can only use after asking for it */
const assigned_services = Array.from({ length: 0x100 }, (_, i) => 0x1800 + i);

function found({ address, device }: BluetoothPeer): FoundDevice {
	return { address, type: BluetoothAddressType.LeRandom, name: device.name };
}

/** Find the devices the page can already use, and then have the user pick one */
async function* find_devices(services: readonly string[]): AsyncGenerator<FoundDevice> {
	// The browser doesn't say which services a device it already knows advertises
	if (!services.length) yield* Array.from(peers.values(), found);

	const wanted: RequestDeviceOptions = services.length
		? { filters: services.map(service => ({ services: [service] })) }
		: { acceptAllDevices: true };
	yield found(await request_bluetooth_device({ ...wanted, optionalServices: assigned_services }));
}

const hci_driver: HciDriver = {
	discover(services) {
		if (navigator.userActivation?.isActive === false) throw withErrno('EPERM');
		return find_devices(services);
	},
	async connect(connection) {
		const peer = peers.get(connection.address);

		// This is what a device that doesn't advertise looks like
		if (!peer?.device.gatt || connection.type != BluetoothAddressType.LeRandom) throw withErrno('EHOSTDOWN');

		connection.name = peer.device.name;
		const link = new GattLink(connection, peer, peer.device.gatt);
		connection.driver_data = link;
		await link.open();
	},
	disconnect: ({ driver_data }) => (driver_data as GattLink | undefined)?.close(),
	send: ({ driver_data }, channel, data) => (driver_data as GattLink).server.receive(data),
};

/** The controller, while the browser has one to use */
let hdev: HciDev | undefined;

/** The browser's Web Bluetooth, while the driver is using it */
let web: Bluetooth | undefined;

/**
 * Ask the user for a device. This only works in response to something they did, like a click.
 * @throws EPERM when it wasn't, and ENODEV when they don't pick one
 */
export async function request_bluetooth_device(options: RequestDeviceOptions): Promise<BluetoothPeer> {
	const bluetooth = web;
	if (!bluetooth) throw withErrno('ENODEV', 'There is no Web Bluetooth API, or its driver is not loaded');

	let device: BluetoothDevice;
	try {
		device = await bluetooth.requestDevice(options);
	} catch (error) {
		throw web_errno(error);
	}

	if (web !== bluetooth) throw withErrno('ENODEV');
	return add_peer(device);
}

function parse_uuid(text: string): BluetoothServiceUUID {
	return /^([0-9a-f]{4}|[0-9a-f]{8})$/i.test(text) ? parseInt(text, 16) : text.toLowerCase();
}

/** Read what is written to the `request` attribute */
function parse_request(text: string): RequestDeviceOptions {
	const services: BluetoothServiceUUID[] = [];
	const optionalServices: BluetoothServiceUUID[] = [];

	for (const word of text.split(/\s+/).filter(Boolean)) {
		const optional = word.startsWith('optional=');
		(optional ? optionalServices : services).push(parse_uuid(optional ? word.slice('optional='.length) : word));
	}

	if (!services.length) return { acceptAllDevices: true, optionalServices };
	return { filters: services.map(service => ({ services: [service] })), optionalServices };
}

/** Have a controller for as long as there is one the browser can use */
function set_available(available: boolean): void {
	if (available == !!hdev || !web_bluetooth_device) return;

	if (!available) {
		hdev?.unregister();
		hdev = undefined;
		return;
	}

	const controller = new HciDev(hci_driver, web_bluetooth_device);
	controller.register();
	hdev = controller;
}

const availability_changed = (event: Event): void => set_available((event as Event & { value: boolean }).value);

/** The driver, created when the module is loaded since the platform bus does not exist before then. */
export let web_bluetooth_driver: PlatformDriver | undefined;

/** The device standing in for the Web Bluetooth API itself, which the controller hangs off */
export let web_bluetooth_device: PlatformDevice | undefined;

async function probe(): Promise<boolean> {
	const { bluetooth } = navigator;
	if (!bluetooth) return false;

	web = bluetooth;

	let changed = false;
	web.addEventListener('availabilitychanged', () => (changed = true), { once: true });
	web.addEventListener('availabilitychanged', availability_changed);

	try {
		const available = await web.getAvailability();
		if (!changed) set_available(available);
	} catch (error) {
		remove();
		throw web_errno(error);
	}

	try {
		for (const device of (await web.getDevices?.()) ?? []) add_peer(device);
	} catch (error) {
		warn(`webbluetooth: failed to find the devices the page can use: ${String(error)}`);
	}

	return true;
}

function remove(): void {
	web?.removeEventListener('availabilitychanged', availability_changed);
	web = undefined;
	set_available(false);
	peers.clear();
}

/** A Bluetooth controller backed by the Web Bluetooth API */
export const web_bluetooth: Module = new Module({
	name: 'webbluetooth',
	description: 'Bluetooth controller backed by the Web Bluetooth API',
	license: 'LGPL-3.0-or-later',
	init() {
		this.use(bluetooth_core);

		web_bluetooth_driver = new PlatformDriver({ name: 'webbluetooth', probe, remove });
		web_bluetooth_driver.register();

		if (!navigator.bluetooth) return;

		web_bluetooth_device = new Device({ name: 'webbluetooth', bus: web_bluetooth_driver.bus }) as PlatformDevice;
		web_bluetooth_device.attrs = {
			request: {
				mode: 0o200,
				async store(text, nowait) {
					if (nowait) throw withErrno('ENOTSUP');
					await request_bluetooth_device(parse_request(text));
				},
			},
		};
		web_bluetooth_device.register();
	},
	exit() {
		web_bluetooth_device?.unregister();
		web_bluetooth_driver?.unregister();
		web_bluetooth_device = undefined;
		web_bluetooth_driver = undefined;
	},
});
