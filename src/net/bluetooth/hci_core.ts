// SPDX-License-Identifier: LGPL-3.0-or-later
import { BDADDR_ANY, BluetoothAddressType } from '@zenfs/linux/uapi/bluetooth';
import type { DiscoveryType } from '@zenfs/linux/uapi/mgmt';
import type { Exception } from 'kerium';
import { withErrno } from 'kerium';
import type { DeviceType } from '../../device.js';
import { Device } from '../../device.js';
import { Class } from '../../drivers/base/class.js';
import {
	mgmt_connect_failed,
	mgmt_device_connected,
	mgmt_device_disconnected,
	mgmt_discovering,
	mgmt_index_added,
	mgmt_index_removed,
	mgmt_power_off,
} from './mgmt.js';

/** What a connection's channel is told about, i.e. the parts of `struct l2cap_ops` a link has a say in */
export interface LinkChannel {
	/** The link is up */
	ready(): void;
	/** @param data belongs to the channel from here on */
	recv(data: Uint8Array): void;
	/** The link is gone */
	closed(error: Exception): void;
}

/** A device that can be connected to */
export interface FoundDevice {
	/** As `ba2str` writes it */
	readonly address: string;
	readonly type: BluetoothAddressType;
	readonly name?: string;
}

/** What drives a controller and the links it has. It only has to be able to do LE. */
export interface HciDriver {
	/**
	 * Set up a link. It takes until this settles for the link to be up.
	 * @throws what connecting to the device fails with
	 */
	connect(connection: HciConn): Promise<void>;
	/** Take down a link, which might still be being set up or already be gone. Called once for each. */
	disconnect(connection: HciConn): void;
	/**
	 * Send something over a link that is up.
	 * @param channel the L2CAP channel it is for
	 * @returns once there is room for more, without ever failing
	 */
	send(connection: HciConn, channel: number, data: Uint8Array): Promise<void>;
	/**
	 * Look for devices until there are no more to find.
	 * @param services the UUIDs to look for, where any of them will do, or none to find every device
	 * @throws right away when looking for devices isn't allowed or possible
	 */
	discover(services: readonly string[]): AsyncIterable<FoundDevice>;
	/** Turn the controller off and on again, i.e. `hdev->reset` */
	reset?(): void;
}

/** `/sys/class/bluetooth` */
export let bt_class: Class | undefined;

const bt_host: DeviceType = { name: 'host', dev_attrs: {} };
const bt_link: DeviceType = { name: 'link', dev_attrs: {} };

export function bt_sysfs_init(): void {
	bt_class = new Class('bluetooth');
}

export function bt_sysfs_cleanup(): void {
	bt_class?.dispose();
	bt_class = undefined;
}

/** A link to a device, i.e. `struct hci_conn`. Once it is up it is `/sys/class/bluetooth/<controller>:<handle>`. */
export class HciConn {
	/** Whatever the driver wants to keep with the connection */
	public driver_data?: unknown;

	/** What the device calls itself, for the driver to set */
	public name?: string;

	/** By the number the other end has for them */
	public readonly channels = new Map<number, LinkChannel>();

	protected device?: Device;

	public constructor(
		public readonly hdev: HciDev,
		public readonly handle: number,
		/** As `ba2str` writes it */
		public readonly address: string,
		public readonly type: BluetoothAddressType
	) {}

	/** Whether the link is up */
	public get connected(): boolean {
		return !!this.device;
	}

	/** @internal */
	public async _connect(): Promise<void> {
		try {
			await this.hdev.driver.connect(this);
			if (!this.hdev.connections.has(this)) return;

			const device = new Device({ name: `${this.hdev.name}:${this.handle}`, class: bt_class, type: bt_link, parent: this.hdev.device });
			device.register();
			this.device = device;
			mgmt_device_connected(this);
		} catch (error) {
			this.del(error as Exception);
			return;
		}

		for (const channel of this.channels.values()) channel.ready();
	}

	/** Hand over something that arrived, which is dropped when nothing has the channel open */
	public recv(channel: number, data: Uint8Array): void {
		this.channels.get(channel)?.recv(data);
	}

	/** Let go of a channel, taking down the link after the last one, i.e. `hci_conn_drop` */
	public drop(channel: number): void {
		this.channels.delete(channel);
		if (!this.channels.size) this.del(withErrno('ECONNABORTED'));
	}

	/** End the link or the attempt at one on behalf of the user, i.e. `hci_abort_conn` */
	public abort(): void {
		this.del(withErrno(this.connected ? 'ECONNABORTED' : 'ECONNRESET'));
	}

	/**
	 * The link is gone or has to go, i.e. `hci_conn_del`.
	 * @param error what to tell the channels that are open
	 */
	public del(error: Exception): void {
		if (!this.hdev.connections.delete(this)) return;

		if (this.connected) mgmt_device_disconnected(this, error);
		else mgmt_connect_failed(this, error);

		this.hdev.driver.disconnect(this);
		this.device?.unregister();
		this.device = undefined;

		const channels = [...this.channels.values()];
		this.channels.clear();
		for (const channel of channels) channel.closed(error);
	}
}

/** The lowest number that isn't taken */
function next_free(first: number, taken: Iterable<number>): number {
	const numbers = new Set(taken);
	let next = first;
	while (numbers.has(next)) next++;
	return next;
}

/** Every controller by its id, i.e. `hci_dev_list` */
export const hci_devices: Map<number, HciDev> = new Map();

/** What a controller is looking for, i.e. `struct discovery_state` */
export interface Discovery {
	readonly type: DiscoveryType;
}

/** A controller, i.e. `struct hci_dev` and `/sys/class/bluetooth/hci<n>` */
export class HciDev {
	/** Zero for a controller without a public address */
	public readonly address: string = BDADDR_ANY;

	/** The type `address` has as an identity, see `hci_copy_identity_address` */
	public readonly address_type: BluetoothAddressType = BluetoothAddressType.LeRandom;

	public readonly connections = new Set<HciConn>();

	/** Set while devices are being looked for */
	public discovery?: Discovery;

	/** Whether a management command was used on the controller, i.e. `HCI_MGMT` */
	public managed: boolean = false;

	public readonly id: number = next_free(0, hci_devices.keys());

	public readonly name: string = `hci${this.id}`;

	public readonly device: Device;

	public constructor(
		public readonly driver: HciDriver,
		parent?: Device
	) {
		this.device = new Device({ name: this.name, class: bt_class, type: bt_host, parent });
		this.device.attrs.reset = { mode: 0o200, store: () => driver.reset?.() };
	}

	public register(): void {
		this.device.register();
		hci_devices.set(this.id, this);
		mgmt_index_added(this);
	}

	public start_discovery(discovery: Discovery): void {
		this.discovery = discovery;
		mgmt_discovering(this, discovery, true);
	}

	public stop_discovery(): void {
		const { discovery } = this;
		if (!discovery) return;
		this.discovery = undefined;
		mgmt_discovering(this, discovery, false);
	}

	/** Every connection is closed with ECONNABORTED */
	public unregister(): void {
		if (!hci_devices.delete(this.id)) return;
		this.stop_discovery();
		if (this.managed) mgmt_power_off(this);
		for (const connection of [...this.connections]) connection.del(withErrno('ECONNABORTED'));
		mgmt_index_removed(this);
		this.device.unregister();
	}

	/**
	 * Start connecting to an LE device, i.e. `hci_connect_le_scan`.
	 * @param channel the number of the channel to open
	 * @throws EBUSY when the channel is already open
	 */
	public connect(address: string, type: BluetoothAddressType, channel: number, handlers: LinkChannel): HciConn {
		const existing = [...this.connections].find(connection => connection.address == address && connection.type == type);
		if (existing) throw withErrno('EBUSY');

		const handles = Array.from(this.connections, ({ handle }) => handle);
		const connection = new HciConn(this, next_free(1, handles), address, type);
		connection.channels.set(channel, handlers);
		this.connections.add(connection);
		void connection._connect();
		return connection;
	}
}

/**
 * Find the controller to reach a device through.
 * @param source the address of the controller, or `BDADDR_ANY` for whichever can
 */
export function hci_get_route(destination: string, source: string, source_type: BluetoothAddressType): HciDev | undefined {
	for (const hdev of hci_devices.values()) {
		if (source == BDADDR_ANY ? hdev.address != destination : hdev.address == source && hdev.address_type == source_type) return hdev;
	}
}
