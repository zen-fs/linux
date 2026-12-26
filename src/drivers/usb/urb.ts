// SPDX-License-Identifier: LGPL-3.0-or-later
import { USB_DIR_IN, UsbConfigDescriptor, UsbDescriptorType, UsbDeviceDescriptor, UsbRequest, UsbTransferType } from '@zenfs/linux/uapi/usb';
import { struct_codec } from '@zenfs/linux/uapi/ioctl';
import { Errno, withErrno } from 'kerium';
import { debug } from 'kerium/log';
import type { UsbDevice, UsbInterface } from './usb.js';

/** The setup packet of a control transfer, i.e. `struct usb_ctrlrequest` without its length */
export interface UsbControlSetup {
	bRequestType: number;
	bRequest: number;
	wValue: number;
	wIndex: number;
}

export interface UrbPacket {
	/** In bytes */
	length: number;
	actual_length: number;
	/** 0, or a negative `errno` */
	status: number;
}

export interface UrbInit {
	type: UsbTransferType;
	/** The address of the endpoint. For a control transfer only the direction means something. */
	endpoint: number;
	setup?: UsbControlSetup;
	/** What to send. This must not be shared memory. */
	data?: Uint8Array<ArrayBuffer>;
	/** How much to receive in bytes. The default is the size of `data`. */
	length?: number;
	/** The size of each packet of an isochronous transfer, in bytes */
	packets?: readonly number[];
	/** Fail with EREMOTEIO when less than `length` is received, i.e. `URB_SHORT_NOT_OK` */
	short_not_ok?: boolean;
	/** End what is sent with an empty packet if the last one is full, i.e. `URB_ZERO_PACKET` */
	zero_packet?: boolean;
	/** Called once, when the transfer is done, failed, or cancelled */
	complete: (urb: Urb) => void;
}

/** A USB transfer, i.e. `struct urb` */
export class Urb {
	/** 0, or a negative `errno` */
	public status: number = 0;

	/** How much was transferred, in bytes */
	public actual_length: number = 0;

	/** How many isochronous packets failed */
	public error_count: number = 0;

	/** What to send, or what was received */
	public data: Uint8Array<ArrayBuffer>;

	public readonly type: UsbTransferType;
	public readonly endpoint: number;
	public readonly setup?: UsbControlSetup;
	public readonly length: number;
	public packets: UrbPacket[];
	public readonly short_not_ok: boolean;
	public readonly zero_packet: boolean;
	public readonly complete: (urb: Urb) => void;

	public constructor(
		public readonly usb_device: UsbDevice,
		init: UrbInit
	) {
		this.type = init.type;
		this.endpoint = init.endpoint;
		this.setup = init.setup;
		this.data = init.data ?? new Uint8Array();
		this.length = init.length ?? this.data.byteLength;
		this.packets = (init.packets ?? []).map(length => ({ length, actual_length: 0, status: 0 }));
		this.short_not_ok = !!init.short_not_ok;
		this.zero_packet = !!init.zero_packet;
		this.complete = init.complete;
	}

	public get receives(): boolean {
		return !!(this.endpoint & USB_DIR_IN);
	}
}

/** What a host controller fills in once a transfer is done */
export interface UrbResult extends Partial<Pick<Urb, 'actual_length' | 'data' | 'packets' | 'error_count'>> {}

/**
 * Start a transfer. `complete` is only called when this doesn't throw.
 * @throws ENODEV when the device is gone, ENOENT when it doesn't have the endpoint right now
 */
export function usb_submit_urb(urb: Urb): void {
	const { usb_device } = urb;
	if (!usb_device.connected) throw withErrno('ENODEV');
	if (urb.type != UsbTransferType.Control && !usb_device.find_endpoint(urb.endpoint)) throw withErrno('ENOENT');

	usb_device.urbs.add(urb);
	usb_device.urbnum++;

	try {
		usb_device.operations.submit(urb);
	} catch (error) {
		usb_device.urbs.delete(urb);
		throw error;
	}
}

/**
 * For host controllers to say a transfer is done, i.e. `usb_hcd_giveback_urb`.
 * This does nothing for one that was cancelled.
 * @param result what else became of the transfer
 */
export function usb_giveback_urb(urb: Urb, status: number, result?: UrbResult): void {
	if (!urb.usb_device.urbs.delete(urb)) return;
	Object.assign(urb, result);

	const is_short = urb.receives && urb.actual_length < urb.length;
	urb.status = !status && urb.short_not_ok && is_short ? -Errno.EREMOTEIO : status;
	urb.complete(urb);
}

/**
 * Cancel a transfer, unless it is done already.
 * @param status what the transfer ends with
 */
export function usb_kill_urb(urb: Urb, status: number = -Errno.ENOENT): void {
	if (!urb.usb_device.urbs.has(urb)) return;
	urb.usb_device.operations.cancel(urb);
	usb_giveback_urb(urb, status);
}

/** Cancel every transfer on the endpoints of an interface, i.e. `usb_disable_interface` */
export function usb_flush_endpoints({ usb_device, cur_altsetting }: UsbInterface): void {
	const addresses = new Set(cur_altsetting.endpoints.map(({ bEndpointAddress }) => bEndpointAddress));

	for (const urb of [...usb_device.urbs]) {
		if (urb.type != UsbTransferType.Control && addresses.has(urb.endpoint)) usb_kill_urb(urb, -Errno.ESHUTDOWN);
	}
}

/** The longest a timer can be, in milliseconds */
const maxTimeout = 0x7fffffff;

/**
 * Do a transfer and wait for it, i.e. `usb_start_wait_urb`.
 * @param timeout in milliseconds, or 0 to wait forever
 * @throws ETIMEDOUT when the time runs out, or what the transfer failed with
 */
export async function usb_transfer(usb_device: UsbDevice, init: Omit<UrbInit, 'complete'>, timeout: number = 0): Promise<Urb> {
	const { promise, resolve } = Promise.withResolvers<Urb>();
	const urb = new Urb(usb_device, { ...init, complete: resolve });
	usb_submit_urb(urb);

	const timer = timeout ? setTimeout(() => usb_kill_urb(urb, -Errno.ETIMEDOUT), Math.min(timeout, maxTimeout)) : undefined;
	await promise;
	clearTimeout(timer);

	if (urb.status) throw withErrno(Errno[-urb.status] as keyof typeof Errno);
	return urb;
}

/**
 * Do a control transfer, i.e. `usb_control_msg`.
 * @param data what to send, or how many bytes to receive
 */
export async function usb_control_msg(
	udev: UsbDevice,
	setup: UsbControlSetup,
	data: Uint8Array<ArrayBuffer> | number,
	timeout?: number
): Promise<Urb> {
	const init = typeof data == 'number' ? { length: data } : { data };
	return await usb_transfer(udev, { type: UsbTransferType.Control, endpoint: setup.bRequestType & USB_DIR_IN, setup, ...init }, timeout);
}

/** How long to wait for a descriptor in milliseconds, i.e. `USB_CTRL_GET_TIMEOUT` */
const descriptorTimeout = 5000;

async function get_descriptor(udev: UsbDevice, type: number, index: number, size: number): Promise<Uint8Array> {
	const setup: UsbControlSetup = { bRequestType: USB_DIR_IN, bRequest: UsbRequest.GetDescriptor, wValue: (type << 8) | index, wIndex: 0 };
	const { data } = await usb_control_msg(udev, setup, size, descriptorTimeout);
	if (data[1] != type) throw withErrno('EINVAL');
	return data;
}

/**
 * Ask a device for its descriptors, for host controllers that couldn't do so before the device was open.
 * The ones there already are kept when the device doesn't answer properly.
 */
export async function usb_read_descriptors(udev: UsbDevice): Promise<boolean> {
	try {
		const device = await get_descriptor(udev, UsbDescriptorType.Device, 0, UsbDeviceDescriptor.size);
		if (device.byteLength != UsbDeviceDescriptor.size) throw withErrno('EINVAL');

		const raw = [device];
		for (let index = 0; index < udev.configurations.length; index++) {
			const start = await get_descriptor(udev, UsbDescriptorType.Configuration, index, UsbConfigDescriptor.size);
			const { wTotalLength } = struct_codec(UsbConfigDescriptor).decode(start);
			raw.push(await get_descriptor(udev, UsbDescriptorType.Configuration, index, wTotalLength));
		}

		udev.raw_descriptors = raw;
		return true;
	} catch (error) {
		debug(`usb ${udev.name}: can't read descriptors: ${String(error)}`);
		return false;
	}
}
