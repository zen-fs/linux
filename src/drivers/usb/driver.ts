// SPDX-License-Identifier: LGPL-3.0-or-later
import { USB_CLASS_HUB, USB_CLASS_VENDOR_SPEC } from '@zenfs/linux/uapi/usb';
import { withErrno } from 'kerium';
import { pick } from 'utilium';
import type { Device } from '../../device.js';
import type { UEventEnv } from '../../kobject.js';
import { BusType } from '../base/bus.js';
import { wait_for_device } from '../base/dd.js';
import type { DeviceDriverInit } from '../base/driver.js';
import { DeviceDriver } from '../base/driver.js';
import { usb_disable_device, usb_enable_device, usb_set_interface } from './message.js';
import { usb_flush_endpoints } from './urb.js';
import { UsbDevice, UsbInterface } from './usb.js';

/** `/sys/bus/usb`, which both devices and their interfaces are on */
export let usb_bus_type: BusType;

/** Interface drivers never match devices, and the other way around */
function usb_device_match(device: Device, driver: Readonly<DeviceDriver>): boolean {
	if (device instanceof UsbDevice) return driver === usb_generic_driver;
	return device instanceof UsbInterface && driver instanceof UsbDriver && !!usb_match_id(device, driver.id_table);
}

function usb_uevent(device: Device, env: UEventEnv): void {
	const udev = device instanceof UsbInterface ? device.usb_device : device;
	if (!(udev instanceof UsbDevice)) return;

	const { idVendor, idProduct, bcdDevice, bDeviceClass, bDeviceSubClass, bDeviceProtocol } = udev.descriptor;
	env.PRODUCT = [idVendor, idProduct, bcdDevice].map(value => value.toString(16)).join('/');
	env.TYPE = [bDeviceClass, bDeviceSubClass, bDeviceProtocol].join('/');
}

/** @internal */
export function usb_bus_init(): void {
	usb_bus_type = new BusType('usb');
	usb_bus_type.match = usb_device_match;
	usb_bus_type.dev_uevent = usb_uevent;
}

/**
 * What a driver can be bound to, given `undefined` matches anything, i.e. `struct usb_device_id`.
 */
export interface UsbDeviceId {
	idVendor?: number;
	idProduct?: number;
	/** The lowest and highest `bcdDevice` */
	bcdDevice_lo?: number;
	bcdDevice_hi?: number;
	bDeviceClass?: number;
	bDeviceSubClass?: number;
	bDeviceProtocol?: number;
	bInterfaceClass?: number;
	bInterfaceSubClass?: number;
	bInterfaceProtocol?: number;
	bInterfaceNumber?: number;
	/** For the driver to use */
	driver_info?: unknown;
}

const device_id_fields = ['idVendor', 'idProduct', 'bDeviceClass', 'bDeviceSubClass', 'bDeviceProtocol'] as const;
const interface_id_fields = ['bInterfaceClass', 'bInterfaceSubClass', 'bInterfaceProtocol', 'bInterfaceNumber'] as const;

/** `usb_match_one_id` */
export function usb_match_one_id({ usb_device, cur_altsetting }: UsbInterface, id: UsbDeviceId): boolean {
	const { descriptor } = usb_device;
	const { bcdDevice_lo = 0, bcdDevice_hi = Infinity } = id;

	if (device_id_fields.some(field => id[field] !== undefined && id[field] != descriptor[field])) return false;
	if (descriptor.bcdDevice < bcdDevice_lo || descriptor.bcdDevice > bcdDevice_hi) return false;

	// What the interfaces of a vendor specific device say means nothing without knowing the vendor
	const checks_interface = interface_id_fields.some(field => id[field] !== undefined);
	if (descriptor.bDeviceClass == USB_CLASS_VENDOR_SPEC && id.idVendor === undefined && checks_interface) return false;

	return interface_id_fields.every(field => id[field] === undefined || id[field] == cur_altsetting[field]);
}

/** Find the first entry of a driver's `id_table` that matches an interface */
export function usb_match_id(usb_interface: UsbInterface, id_table: readonly UsbDeviceId[] = []): UsbDeviceId | undefined {
	return id_table.find(id => usb_match_one_id(usb_interface, id));
}

/** `struct usb_driver` */
export interface UsbDriverInit extends Omit<DeviceDriverInit<UsbInterface>, 'bus' | 'probe' | 'remove'> {
	/** What the driver can be bound to. A driver without one is only bound to interfaces it claims. */
	id_table?: readonly UsbDeviceId[];

	/**
	 * Start driving an interface, which can already be used for transfers.
	 * @returns whether the driver took the interface
	 */
	probe?: (usb_interface: UsbInterface, id: UsbDeviceId) => boolean | Promise<boolean>;

	/** Stop driving an interface. Its transfers are already cancelled. */
	disconnect?: (usb_interface: UsbInterface) => void | Promise<void>;

	/** Don't send uevents when the driver claims and releases interfaces */
	uevent_suppress?: boolean;

	/**
	 * Commands programs send with `USBDEVFS_IOCTL`
	 * @returns what to answer with, if the command has an answer
	 */
	ioctl?: (usb_interface: UsbInterface, command: number, data?: Uint8Array) => Uint8Array | void | Promise<Uint8Array | void>;
}

/**
 * A driver for USB interfaces.
 * The device is kept usable and the interface is claimed for as long as the driver is bound to it.
 */
export class UsbDriver extends DeviceDriver<UsbInterface> {
	public readonly id_table?: readonly UsbDeviceId[];
	public readonly ioctl?: UsbDriverInit['ioctl'];
	public readonly uevent_suppress?: boolean;

	protected readonly _probe?: UsbDriverInit['probe'];
	protected readonly _disconnect?: UsbDriverInit['disconnect'];

	public constructor({ probe, disconnect, ...init }: UsbDriverInit) {
		super({ ...init, bus: usb_bus_type });
		Object.assign(this, pick(init, 'id_table', 'ioctl', 'uevent_suppress'));
		this._probe = probe;
		this._disconnect = disconnect;
	}

	/** `usb_probe_interface` */
	public override async probe(usb_interface: UsbInterface): Promise<boolean> {
		const id = usb_match_id(usb_interface, this.id_table);
		if (!id) return false;

		await claim_hardware(usb_interface);

		let accepted = false;
		try {
			accepted = (await this._probe?.(usb_interface, id)) ?? true;
		} finally {
			if (!accepted) await release_hardware(usb_interface);
		}
		return accepted;
	}

	/** `usb_unbind_interface` */
	public override async remove(usb_interface: UsbInterface): Promise<void> {
		usb_flush_endpoints(usb_interface);

		try {
			await this._disconnect?.(usb_interface);
		} finally {
			delete usb_interface.driver_data;
			await release_hardware(usb_interface);
		}
	}
}

async function claim_hardware(usb_interface: UsbInterface): Promise<void> {
	const { usb_device } = usb_interface;
	await usb_device.resume();

	try {
		await usb_device.operations.claim_interface?.(usb_interface);
	} catch (error) {
		await usb_device.suspend();
		throw error;
	}

	usb_interface.claimed = true;
}

async function release_hardware(usb_interface: UsbInterface): Promise<void> {
	if (!usb_interface.claimed) return;
	usb_interface.claimed = false;

	const { usb_device, cur_altsetting, altsettings } = usb_interface;

	try {
		if (!usb_device.connected) return;
		// Not every device can go back, and the next driver can still pick a setting itself
		if (cur_altsetting.bAlternateSetting) await usb_set_interface(usb_interface, altsettings[0].bAlternateSetting).catch(() => {});
		await usb_device.operations.release_interface?.(usb_interface);
	} finally {
		await usb_device.suspend();
	}
}

function quietly(driver: DeviceDriver, { kobject }: UsbInterface, change: () => void): void {
	if (!kobject || !(driver instanceof UsbDriver) || !driver.uevent_suppress) {
		change();
		return;
	}

	kobject.uevent_suppress = true;
	try {
		change();
	} finally {
		kobject.uevent_suppress = false;
	}
}

/**
 * Bind a driver to an interface without probing it, i.e. `usb_driver_claim_interface`.
 * @throws EBUSY when the interface has a driver, or something outside of Linux is using it
 */
export async function usb_driver_claim_interface(driver: UsbDriver, usb_interface: UsbInterface, data?: unknown): Promise<void> {
	await wait_for_device(usb_interface);
	if (!usb_interface.registered) throw withErrno('ENODEV');
	quietly(driver, usb_interface, () => usb_interface.bind_driver(driver));
	usb_interface.driver_data = data;

	try {
		await claim_hardware(usb_interface);
	} catch (error) {
		await usb_driver_release_interface(driver, usb_interface);
		throw error;
	}

	if (usb_interface.driver === driver) return;
	await release_hardware(usb_interface);
	throw withErrno('ENODEV');
}

/** Unbind a driver from an interface, i.e. `usb_driver_release_interface` */
export async function usb_driver_release_interface(driver: DeviceDriver, usb_interface: UsbInterface): Promise<void> {
	if (usb_interface.driver !== driver) return;
	quietly(driver, usb_interface, () => usb_interface.release_driver());
	await wait_for_device(usb_interface);
}

/** Drives every USB device, by giving drivers its interfaces */
export let usb_generic_driver: DeviceDriver<UsbDevice>;

/** Binds to root hubs, which have nothing to drive: devices show up on them by themselves */
export let hub_driver: UsbDriver;

/** @internal */
export function usb_driver_init(): void {
	usb_generic_driver = new DeviceDriver<UsbDevice>({
		name: 'usb',
		mod_name: 'usbcore',
		bus: usb_bus_type,
		probe(udev) {
			usb_enable_device(udev);
			return true;
		},
		remove: usb_disable_device,
	});
	usb_generic_driver.register();

	hub_driver = new UsbDriver({
		name: 'hub',
		mod_name: 'usbcore',
		id_table: [{ bDeviceClass: USB_CLASS_HUB }],
		probe: ({ usb_device }) => !usb_device.portnum,
	});
	hub_driver.register();
}
