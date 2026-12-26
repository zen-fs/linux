// SPDX-License-Identifier: LGPL-3.0-or-later
import {
	USB_CLASS_HUB,
	USB_DIR_IN,
	USB_DT_CONFIG,
	USB_DT_DEVICE,
	USB_DT_STRING,
	USB_REQ_GET_CONFIGURATION,
	USB_REQ_GET_DESCRIPTOR,
	USB_REQ_GET_STATUS,
	UsbTransferType,
} from '@zenfs/linux/uapi/usb';
import { Errno, withErrno } from 'kerium';
import type { Device } from '../../device.js';
import { init_uts } from '../../uts.js';
import type { Urb } from './urb.js';
import { usb_giveback_urb, usb_kill_urb } from './urb.js';
import type { UsbDeviceInit } from './usb.js';
import { usbBusDevices, UsbDevice, type UsbInterface } from './usb.js';

/**
 * What a host controller does for a device, i.e. the parts of `struct hc_driver` that make sense here.
 * These throw what Linux would fail with.
 */
export interface UsbDeviceOperations {
	/** Get ready for the rest of these. A device isn't open until something uses it. */
	open?(udev: UsbDevice): Promise<void>;
	/** Undo `open`, which ends every claim. */
	close?(udev: UsbDevice): Promise<void>;
	/** Start a transfer, and call `usb_giveback_urb` once it is done. That can be before this returns. */
	submit(urb: Urb): void;
	/** Forget about a transfer. Nothing has to be given back. */
	cancel(urb: Urb): void;
	/** @throws EBUSY when something outside of Linux has the interface, or doesn't let us have it */
	claim_interface?(usb_interface: UsbInterface): Promise<void>;
	release_interface?(usb_interface: UsbInterface): Promise<void>;
	set_configuration(udev: UsbDevice, value: number): Promise<void>;
	/** @throws EPIPE when the device refuses */
	set_interface(usb_interface: UsbInterface, alternate: number): Promise<void>;
	clear_halt(udev: UsbDevice, address: number): Promise<void>;
	reset(udev: UsbDevice): Promise<void>;
}

/** The highest number a bus can have, i.e. `USB_MAXBUS` */
export const usbMaxBus = 64;

/** Every bus, by number */
export const usb_buses = new Map<number, UsbBus>();

export type UsbNotifier = (action: 'add' | 'remove', udev: UsbDevice) => void;

/** Told about every device that comes and goes, i.e. `usb_register_notify` */
export const usb_notifiers = new Set<UsbNotifier>();

function first_free(taken: { has(value: number): boolean }): number {
	let value = 1;
	while (taken.has(value)) value++;
	return value;
}

/** A bus and the controller that runs it, i.e. `struct usb_bus` and `struct usb_hcd` */
export class UsbBus {
	public readonly busnum: number = first_free(usb_buses);

	/** Every device on the bus, by device number */
	public readonly devices = new Map<number, UsbDevice>();

	public readonly root_hub: UsbDevice;

	protected last_devnum: number = 1;

	/**
	 * Add a bus and its root hub, i.e. `usb_add_hcd`.
	 * @param controller the device that runs the bus
	 * @param description what the controller is called
	 */
	public constructor(
		protected readonly controller: Device,
		description: string
	) {
		if (this.busnum > usbMaxBus) throw withErrno('E2BIG');

		const [major, minor] = init_uts.release.split('.').map(part => parseInt(part) || 0);

		this.root_hub = new UsbDevice(this, {
			devnum: 1,
			parent: controller,
			operations: root_hub_operations,
			descriptor: {
				bcdUSB: 0x0200,
				bDeviceClass: USB_CLASS_HUB,
				bDeviceSubClass: 0,
				bDeviceProtocol: 0,
				bMaxPacketSize0: 64,
				idVendor: 0x1d6b,
				idProduct: 0x0002,
				bcdDevice: (to_bcd(major) << 8) | to_bcd(minor),
				iManufacturer: 3,
				iProduct: 2,
				iSerialNumber: 1,
			},
			configurations: [
				{
					bConfigurationValue: 1,
					bmAttributes: 0xe0,
					interfaces: [
						[
							{
								bInterfaceNumber: 0,
								bAlternateSetting: 0,
								bInterfaceClass: USB_CLASS_HUB,
								bInterfaceSubClass: 0,
								bInterfaceProtocol: 0,
								endpoints: [{ bEndpointAddress: 0x81, bmAttributes: UsbTransferType.Interrupt, wMaxPacketSize: 4, bInterval: 12 }],
							},
						],
					],
				},
			],
			configuration: 1,
			manufacturer: `${init_uts.sysname} ${init_uts.release} ${controller.name}`,
			product: description,
			serial: controller.name,
		});

		usb_buses.set(this.busnum, this);

		try {
			this.add(this.root_hub);
		} catch (error) {
			usb_buses.delete(this.busnum);
			throw error;
		}
	}

	protected add(udev: UsbDevice): void {
		this.devices.set(udev.devnum, udev);

		try {
			udev.register();
		} catch (error) {
			this.devices.delete(udev.devnum);
			throw error;
		}

		for (const notifier of usb_notifiers) notifier('add', udev);
	}

	/** Device numbers are only used again once the rest have been, i.e. `choose_devnum` */
	protected choose_devnum(): number {
		for (let tried = 1; tried < usbBusDevices; tried++) {
			const devnum = ((this.last_devnum - 1 + tried) % (usbBusDevices - 1)) + 1;
			if (this.devices.has(devnum)) continue;
			this.last_devnum = devnum;
			return devnum;
		}

		throw withErrno('ENOTCONN', 'There is no device number left on the bus');
	}

	/** Add a device to the first free port of the root hub, i.e. `usb_new_device` */
	public connect(init: Omit<UsbDeviceInit, 'portnum' | 'devnum' | 'parent'>): UsbDevice {
		const ports = new Set([...this.devices.values()].map(({ portnum }) => portnum));
		const udev = new UsbDevice(this, { ...init, portnum: first_free(ports), devnum: this.choose_devnum(), parent: this.root_hub });
		this.add(udev);
		return udev;
	}

	/** Remove a device that isn't there anymore, i.e. `usb_disconnect` */
	public disconnect(udev: UsbDevice): void {
		if (!udev.connected) return;
		udev.connected = false;

		for (const urb of [...udev.urbs]) usb_kill_urb(urb, -Errno.ESHUTDOWN);
		udev.unregister();
		for (const notifier of usb_notifiers) notifier('remove', udev);
		this.devices.delete(udev.devnum);
	}

	/** Remove the bus and everything on it, i.e. `usb_remove_hcd` */
	public remove(): void {
		for (const udev of [...this.devices.values()].reverse()) this.disconnect(udev);
		usb_buses.delete(this.busnum);
	}
}

/** `bin2bcd` */
function to_bcd(value: number): number {
	return (Math.floor(value / 10) << 4) | (value % 10);
}

/** What a root hub says to a request, i.e. `rh_call_control` @returns nothing when it doesn't know the request */
function root_hub_answer({ raw_descriptors, manufacturer, product, serial }: UsbDevice, request: number, value: number): Uint8Array | undefined {
	if (request == USB_REQ_GET_STATUS) return new Uint8Array([1, 0]);
	if (request == USB_REQ_GET_CONFIGURATION) return new Uint8Array([1]);
	if (request != USB_REQ_GET_DESCRIPTOR) return;

	const index = value & 0xff;
	switch (value >> 8) {
		case USB_DT_DEVICE:
			return raw_descriptors[0];
		case USB_DT_CONFIG:
			return raw_descriptors[1];
		case USB_DT_STRING: {
			if (!index) return new Uint8Array([4, USB_DT_STRING, 0x09, 0x04]);
			const text = [serial, product, manufacturer][index - 1];
			if (text === undefined) return;
			const units = Array.from(text.slice(0, 126), unit => unit.charCodeAt(0));
			return new Uint8Array([units.length * 2 + 2, USB_DT_STRING, ...units.flatMap(unit => [unit & 0xff, unit >> 8])]);
		}
	}
}

/** A root hub has no hardware behind it, so it answers for itself */
const root_hub_operations: UsbDeviceOperations = {
	submit(urb) {
		// A change on one of the ports, which is what this waits for, never comes
		if (urb.type != UsbTransferType.Control) return;

		const { bRequestType, bRequest, wValue } = urb.setup!;
		const answer = bRequestType == USB_DIR_IN ? root_hub_answer(urb.usb_device, bRequest, wValue) : undefined;
		if (!answer) {
			usb_giveback_urb(urb, -Errno.EPIPE);
			return;
		}

		const data = answer.slice(0, urb.length);
		usb_giveback_urb(urb, 0, { data, actual_length: data.byteLength });
	},
	cancel() {},
	async set_configuration() {},
	async set_interface() {},
	async clear_halt() {},
	reset: () => Promise.reject(withErrno('EISDIR')),
};
