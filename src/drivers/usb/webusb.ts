// SPDX-License-Identifier: LGPL-3.0-or-later
/// <reference types="w3c-web-usb" preserve="true" />
import {
	USB_DIR_IN,
	USB_RECIP_MASK,
	USB_TYPE_CLASS,
	USB_TYPE_MASK,
	USB_TYPE_STANDARD,
	USB_TYPE_VENDOR,
	UsbTransferType,
} from '@zenfs/linux/uapi/usb';
import { Errno, withErrno } from 'kerium';
import { err, warn } from 'kerium/log';
import { Device } from '../../device.js';
import { Module } from '../../module.js';
import { wait_for_device } from '../base/dd.js';
import type { PlatformDevice } from '../base/platform.js';
import { PlatformDriver } from '../base/platform.js';
import { usbcore } from './core.js';
import type { UsbDeviceOperations } from './hcd.js';
import { UsbBus } from './hcd.js';
import type { Urb, UrbResult } from './urb.js';
import { usb_giveback_urb, usb_read_descriptors } from './urb.js';
import type { UsbDevice, UsbHostConfig, UsbHostInterface, UsbInterface } from './usb.js';

type ErrnoName = keyof typeof Errno;

/** What each exception means, unless the situation says otherwise */
const exception_errors: Record<string, ErrnoName> = {
	// The device is gone, or nobody picked one
	NotFoundError: 'ENODEV',
	SecurityError: 'EPERM',
	NotAllowedError: 'EPERM',
	// The device isn't in a configuration
	InvalidStateError: 'EHOSTUNREACH',
	InvalidAccessError: 'EINVAL',
	TypeError: 'EINVAL',
	DataError: 'EINVAL',
	AbortError: 'ESHUTDOWN',
	NetworkError: 'EPROTO',
};

function errno_of(error: unknown, overrides: Record<string, ErrnoName> = {}): ErrnoName {
	const { name = '' } = (error ?? {}) as { name?: string };
	return overrides[name] ?? exception_errors[name] ?? 'EIO';
}

/** Wait for a call to WebUSB @throws what Linux would fail with instead of an exception */
async function attempt<T>(call: Promise<T>, overrides?: Record<string, ErrnoName>): Promise<T> {
	try {
		return await call;
	} catch (error) {
		throw withErrno(errno_of(error, overrides), String(error));
	}
}

function status_of(status: USBTransferStatus | undefined): number {
	switch (status) {
		case 'stall':
			return -Errno.EPIPE;
		case 'babble':
			return -Errno.EOVERFLOW;
		default:
			return 0;
	}
}

function bytes_of(data: DataView | null | undefined): Uint8Array<ArrayBuffer> {
	return data ? new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength) : new Uint8Array();
}

/**
 * Where data comes in on an endpoint.
 *
 * WebUSB can't cancel a transfer, so one that was given up on still takes the next data that arrives.
 * That data goes to the next transfer Linux makes, which would have received it.
 */
class InputPipe {
	/** How many transfers WebUSB hasn't finished */
	protected outstanding: number = 0;

	/** What came in without anything waiting for it. A short one ends the transfer it goes to. */
	protected readonly received: { data: Uint8Array<ArrayBuffer>; short: boolean }[] = [];

	protected readonly waiting: Urb[] = [];

	public constructor(
		protected readonly usb: USBDevice,
		protected readonly endpoint: number,
		/** In bytes */
		protected readonly packet_size: number
	) {}

	public submit(urb: Urb): void {
		urb.data = new Uint8Array(urb.length);
		this.waiting.push(urb);
		this.deliver();
		this.request();
	}

	public cancel(urb: Urb): void {
		const index = this.waiting.indexOf(urb);
		if (index < 0) return;
		this.waiting.splice(index, 1);
		urb.data = urb.data.subarray(0, urb.actual_length);
	}

	/** Make sure there is a transfer for everything that is waiting */
	protected request(): void {
		while (this.outstanding < this.waiting.length) {
			const { length, actual_length } = this.waiting[this.outstanding];
			this.outstanding++;
			void this.receive(length - actual_length);
		}
	}

	protected async receive(length: number): Promise<void> {
		let status: number;

		try {
			const result = await this.usb.transferIn(this.endpoint & 0xf, length);
			status = status_of(result.status);
			const data = bytes_of(result.data);
			if (!status) this.received.push({ data, short: data.byteLength < length });
		} catch (error) {
			status = -Errno[errno_of(error)];
		}

		this.outstanding--;

		const [first] = this.waiting;
		if (status && first) {
			this.cancel(first);
			usb_giveback_urb(first, status);
		}

		this.deliver();
		this.request();
	}

	protected deliver(): void {
		while (this.waiting.length && this.received.length) {
			const [urb] = this.waiting;
			const [chunk] = this.received;

			const taken = chunk.data.subarray(0, urb.length - urb.actual_length);
			urb.data.set(taken, urb.actual_length);
			urb.actual_length += taken.byteLength;
			chunk.data = chunk.data.subarray(taken.byteLength);

			let status = 0;
			const partial = urb.length % this.packet_size;
			if (chunk.data.byteLength && partial) {
				// The device sent a bigger packet than there was room for, and what doesn't fit is lost
				status = -Errno.EOVERFLOW;
				chunk.data = chunk.data.subarray(this.packet_size - partial);
			}

			const { short } = chunk;
			if (!chunk.data.byteLength) this.received.shift();
			if (urb.actual_length < urb.length && !short) continue;

			this.cancel(urb);
			usb_giveback_urb(urb, status);
		}
	}
}

/** What became of each packet of an isochronous transfer */
function packet_results<Packet extends { readonly status: USBTransferStatus }>(
	lengths: number[],
	results: readonly Packet[],
	size_of: (packet: Packet) => number
): UrbResult {
	const packets = lengths.map((length, index) => {
		const packet = results.at(index);
		return { length, actual_length: packet ? size_of(packet) : 0, status: status_of(packet?.status) };
	});

	return {
		packets,
		actual_length: packets.reduce((total, { actual_length }) => total + actual_length, 0),
		error_count: packets.filter(({ status }) => status).length,
	};
}

const request_types: Record<number, USBRequestType> = {
	[USB_TYPE_STANDARD]: 'standard',
	[USB_TYPE_CLASS]: 'class',
	[USB_TYPE_VENDOR]: 'vendor',
};

const recipients: USBRecipient[] = ['device', 'interface', 'endpoint', 'other'];

/** Drives a device through its `USBDevice` */
class WebUsbOperations implements UsbDeviceOperations {
	protected readonly pipes = new Map<number, InputPipe>();

	/** Whether the device is open because of us. One the page had open already isn't ours to close. */
	protected opened: boolean = false;

	/** Whether the descriptors came from the device itself */
	protected has_descriptors: boolean = false;

	public constructor(protected readonly usb: USBDevice) {}

	public async open(udev: UsbDevice): Promise<void> {
		if (!this.usb.opened) {
			await attempt(this.usb.open(), { SecurityError: 'EACCES', NetworkError: 'EIO' });
			this.opened = true;
		}

		if (!udev.connected) {
			await this.close();
			throw withErrno('ENODEV');
		}

		this.has_descriptors ||= await usb_read_descriptors(udev);
	}

	public async close(): Promise<void> {
		if (!this.opened) return;
		this.opened = false;
		await attempt(this.usb.close());
	}

	public submit(urb: Urb): void {
		if (urb.type == UsbTransferType.Bulk || urb.type == UsbTransferType.Interrupt) {
			if (urb.receives) this.pipe(urb).submit(urb);
			else this.run(urb, this.send(urb));
			return;
		}

		this.run(urb, urb.type == UsbTransferType.Control ? this.control(urb) : this.isochronous(urb));
	}

	public cancel(urb: Urb): void {
		this.pipes.get(urb.endpoint)?.cancel(urb);
	}

	/** Give a transfer back once WebUSB is done with it, unless nothing waits for it by then */
	protected run(urb: Urb, work: Promise<[status: number, result?: UrbResult]>): void {
		work.then(
			([status, result]) => usb_giveback_urb(urb, status, result),
			error => usb_giveback_urb(urb, -Errno[errno_of(error)])
		);
	}

	protected pipe({ endpoint, usb_device }: Urb): InputPipe {
		let pipe = this.pipes.get(endpoint);
		if (!pipe) this.pipes.set(endpoint, (pipe = new InputPipe(this.usb, endpoint, usb_device.find_endpoint(endpoint)!.wMaxPacketSize)));
		return pipe;
	}

	protected async send({ endpoint, data, usb_device, zero_packet }: Urb): Promise<[status: number, result: UrbResult]> {
		const packet_size = usb_device.find_endpoint(endpoint)!.wMaxPacketSize;
		const { bytesWritten: actual_length, status } = await this.usb.transferOut(endpoint, data);

		const needs_end = zero_packet && data.byteLength && data.byteLength % packet_size == 0;
		if (!needs_end || status_of(status)) return [status_of(status), { actual_length }];

		const end = await this.usb.transferOut(endpoint, new Uint8Array());
		return [status_of(end.status), { actual_length }];
	}

	protected async control({ setup, data, length, usb_device }: Urb): Promise<[status: number, result?: UrbResult]> {
		const { bRequestType, bRequest: request, wValue: value, wIndex: index } = setup!;

		const requestType = request_types[bRequestType & USB_TYPE_MASK];
		const recipient = recipients[bRequestType & USB_RECIP_MASK];
		if (!requestType || !recipient) return [-Errno.EINVAL];

		// WebUSB doesn't ask the device about endpoints it can't find, which is what a device would refuse
		if (recipient == 'endpoint' && !usb_device.find_endpoint(index)) return [-Errno.EPIPE];

		const parameters = { requestType, recipient, request, value, index };

		if (!(bRequestType & USB_DIR_IN)) {
			const { bytesWritten: actual_length, status } = await this.usb.controlTransferOut(parameters, data);
			return [status_of(status), { actual_length }];
		}

		const result = await this.usb.controlTransferIn(parameters, length);
		const received = bytes_of(result.data);
		return [status_of(result.status), { data: received, actual_length: received.byteLength }];
	}

	protected async isochronous(urb: Urb): Promise<[status: number, result: UrbResult]> {
		const lengths = urb.packets.map(({ length }) => length);
		const number = urb.endpoint & 0xf;

		if (!urb.receives) {
			const { packets } = await this.usb.isochronousTransferOut(number, urb.data, lengths);
			return [0, packet_results(lengths, packets, packet => packet.bytesWritten)];
		}

		const { packets } = await this.usb.isochronousTransferIn(number, lengths);
		const data = new Uint8Array(urb.length);

		let offset = 0;
		for (const [index, length] of lengths.entries()) {
			data.set(bytes_of(packets[index]?.data), offset);
			offset += length;
		}

		return [0, { data, ...packet_results(lengths, packets, packet => packet.data?.byteLength ?? 0) }];
	}

	public async claim_interface({ number }: UsbInterface): Promise<void> {
		// Both a protected class and another program having the interface come down to not being able to have it
		await attempt(this.usb.claimInterface(number), { SecurityError: 'EBUSY', NetworkError: 'EBUSY' });
	}

	public async release_interface({ number }: UsbInterface): Promise<void> {
		await attempt(this.usb.releaseInterface(number));
	}

	public async set_configuration(udev: UsbDevice, value: number): Promise<void> {
		this.pipes.clear();
		await attempt(this.usb.selectConfiguration(value));
	}

	public async set_interface({ number, cur_altsetting }: UsbInterface, alternate: number): Promise<void> {
		for (const { bEndpointAddress } of cur_altsetting.endpoints) this.pipes.delete(bEndpointAddress);
		await attempt(this.usb.selectAlternateInterface(number, alternate), { NetworkError: 'EPIPE' });
	}

	public async clear_halt(udev: UsbDevice, address: number): Promise<void> {
		await attempt(this.usb.clearHalt(address & USB_DIR_IN ? 'in' : 'out', address & 0xf));
	}

	public async reset(): Promise<void> {
		this.pipes.clear();
		await attempt(this.usb.reset());
	}
}

const transfer_types = {
	bulk: UsbTransferType.Bulk,
	interrupt: UsbTransferType.Interrupt,
	isochronous: UsbTransferType.Isochronous,
};

function convert_setting(bInterfaceNumber: number, alternate: USBAlternateInterface): UsbHostInterface {
	return {
		bInterfaceNumber,
		bAlternateSetting: alternate.alternateSetting,
		bInterfaceClass: alternate.interfaceClass,
		bInterfaceSubClass: alternate.interfaceSubclass,
		bInterfaceProtocol: alternate.interfaceProtocol,
		string: alternate.interfaceName || undefined,
		endpoints: alternate.endpoints.map(({ endpointNumber, direction, type, packetSize }) => ({
			bEndpointAddress: endpointNumber | (direction == 'in' ? USB_DIR_IN : 0),
			bmAttributes: transfer_types[type],
			wMaxPacketSize: packetSize,
		})),
	};
}

function convert_configuration({ configurationValue, configurationName, interfaces }: USBConfiguration): UsbHostConfig {
	return {
		bConfigurationValue: configurationValue,
		string: configurationName || undefined,
		interfaces: interfaces.map(({ interfaceNumber, alternates }) => alternates.map(alternate => convert_setting(interfaceNumber, alternate))),
	};
}

/** Put a version that was taken apart back into binary-coded decimal */
const version = (major: number, minor: number, subminor: number): number => (major << 8) | (minor << 4) | subminor;

/** The platform device standing in for WebUSB, with everything that was found on it */
class WebUsbController {
	protected readonly bus: UsbBus;
	protected readonly devices = new Map<USBDevice, { udev: UsbDevice; operations: WebUsbOperations }>();

	public constructor(
		protected readonly web_usb: USB,
		device: PlatformDevice
	) {
		this.bus = new UsbBus(device, 'WebUSB Host Controller');
		web_usb.addEventListener('connect', this.on_connect);
		web_usb.addEventListener('disconnect', this.on_disconnect);
	}

	/** Add the devices the page can already use */
	public async scan(): Promise<void> {
		try {
			for (const usb of await this.web_usb.getDevices()) this.add_or_log(usb);
		} catch (error) {
			warn('webusb: can not look for devices: ' + String(error));
		}
	}

	public add(usb: USBDevice): UsbDevice {
		const known = this.devices.get(usb);
		if (known) return known.udev;
		if (this.removed) throw withErrno('ENODEV');

		const operations = new WebUsbOperations(usb);
		const udev = this.bus.connect({
			operations,
			descriptor: {
				bcdUSB: version(usb.usbVersionMajor, usb.usbVersionMinor, usb.usbVersionSubminor),
				bDeviceClass: usb.deviceClass,
				bDeviceSubClass: usb.deviceSubclass,
				bDeviceProtocol: usb.deviceProtocol,
				idVendor: usb.vendorId,
				idProduct: usb.productId,
				bcdDevice: version(usb.deviceVersionMajor, usb.deviceVersionMinor, usb.deviceVersionSubminor),
			},
			configurations: usb.configurations.map(convert_configuration),
			configuration: usb.configuration?.configurationValue,
			manufacturer: usb.manufacturerName ?? undefined,
			product: usb.productName ?? undefined,
			serial: usb.serialNumber ?? undefined,
		});

		this.devices.set(usb, { udev, operations });
		return udev;
	}

	protected add_or_log(usb: USBDevice): void {
		try {
			this.add(usb);
		} catch (error) {
			err('webusb: can not add a device: ' + String(error));
		}
	}

	protected readonly on_connect = ({ device }: USBConnectionEvent): void => this.add_or_log(device);

	protected readonly on_disconnect = ({ device }: USBConnectionEvent): void => {
		const known = this.devices.get(device);
		if (!known) return;
		this.devices.delete(device);
		this.bus.disconnect(known.udev);
	};

	protected removed: boolean = false;

	/** Let go of everything, including devices that are still there */
	public async remove(): Promise<void> {
		this.removed = true;
		this.web_usb.removeEventListener('connect', this.on_connect);
		this.web_usb.removeEventListener('disconnect', this.on_disconnect);
		this.bus.remove();

		const known = [...this.devices.values()];
		this.devices.clear();
		await Promise.allSettled(known.map(({ operations }) => operations.close()));
	}
}

function find_web_usb(): USB | undefined {
	return (globalThis as { navigator?: Partial<Navigator> }).navigator?.usb;
}

let controller: WebUsbController | undefined;

/** The driver, created when the module is loaded since the platform bus does not exist before then. */
export let web_usb_driver: PlatformDriver | undefined;

/** The device standing in for WebUSB itself, like a host controller. There is none when the host doesn't have WebUSB. */
export let web_usb_device: PlatformDevice | undefined;

/**
 * Ask the user for a device, which has to be done while handling something they did, like a click.
 * @param filters which devices to offer. The default is all of them.
 * @throws EPERM without a user gesture, ENODEV when the user picks nothing
 */
export async function request_usb_device(filters: USBDeviceFilter[] = []): Promise<UsbDevice> {
	const web_usb = find_web_usb();
	if (!web_usb || !controller) throw withErrno('ENODEV');

	const usb = await attempt(web_usb.requestDevice({ filters: filters.length ? filters : [{}] }));
	if (!controller) throw withErrno('ENODEV');
	return controller.add(usb);
}

/** The names filters are written with, and what they are for WebUSB */
const filter_fields = {
	idVendor: 'vendorId',
	idProduct: 'productId',
	bInterfaceClass: 'classCode',
	bInterfaceSubClass: 'subclassCode',
	bInterfaceProtocol: 'protocolCode',
} as const;

/**
 * Parse filters separated by spaces, each being attributes separated by commas, e.g. `idVendor=1d6b,idProduct=0002 bInterfaceClass=ff`.
 * The attributes are named and written the way sysfs has them. `serial` can be used too.
 */
export function parse_usb_filters(text: string): USBDeviceFilter[] {
	return text.split(/\s+/).filter(Boolean).map(parse_usb_filter);
}

function parse_usb_filter(text: string): USBDeviceFilter {
	const filter: USBDeviceFilter = {};

	for (const attribute of text.split(',')) {
		const [, name, value] = attribute.match(/^(\w+)=(.+)$/) ?? [];

		if (name == 'serial') {
			filter.serialNumber = value;
			continue;
		}

		if (!Object.hasOwn(filter_fields, name) || !/^[\da-f]{1,4}$/i.test(value)) throw withErrno('EINVAL', `Invalid USB filter: ${text}`);
		filter[filter_fields[name as keyof typeof filter_fields]] = parseInt(value, 16);
	}

	return filter;
}

async function probe(device: PlatformDevice): Promise<boolean> {
	const found = find_web_usb();
	if (!found) return false;

	controller = new WebUsbController(found, device);
	await controller.scan();
	return true;
}

async function remove(): Promise<void> {
	const removing = controller;
	controller = undefined;
	await removing?.remove();
}

/** A USB host controller that gets its devices from WebUSB */
export const web_usb: Module = new Module({
	name: 'webusb',
	description: 'WebUSB host controller',
	license: 'LGPL-3.0-or-later',
	init() {
		this.use(usbcore);
		if (!find_web_usb()) return;

		web_usb_driver = new PlatformDriver({ name: 'webusb', owner: this, probe, remove });
		web_usb_driver.register();

		web_usb_device = new Device({ name: 'webusb', bus: web_usb_driver.bus }) as PlatformDevice;
		web_usb_device.attrs = {
			request: {
				mode: 0o200,
				async store(text, nowait) {
					const filters = parse_usb_filters(text);
					if (nowait) throw withErrno('ENOTSUP');
					await request_usb_device(filters);
				},
			},
		};

		try {
			web_usb_device.register();
		} catch (error) {
			web_usb_driver.unregister();
			web_usb_driver = web_usb_device = undefined;
			throw error;
		}
	},

	async exit() {
		if (!web_usb_device) return;

		web_usb_device.unregister();
		await wait_for_device(web_usb_device);
		web_usb_driver?.unregister();
		web_usb_driver = web_usb_device = undefined;
	},
});
