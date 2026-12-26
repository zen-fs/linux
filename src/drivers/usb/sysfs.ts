// SPDX-License-Identifier: LGPL-3.0-or-later
import { USB_DIR_IN, USB_ENDPOINT_XFERTYPE_MASK, UsbDeviceDescriptor, UsbTransferType } from '@zenfs/linux/uapi/usb';
import { withErrno } from 'kerium';
import type { DeviceAttribute } from '../../device.js';
import { usb_set_configuration } from './message.js';
import type { UsbDevice, UsbHostEndpoint, UsbInterface } from './usb.js';

export const hex = (value: number, digits: number = 2): string => value.toString(16).padStart(digits, '0');

/** `%03d` */
export const padded = (value: number): string => String(value).padStart(3, '0');

function read_only(show: () => string | number): DeviceAttribute {
	return { mode: 0o444, show: () => show() + '\n' };
}

/** The size of the biggest configuration descriptor there can be, in bytes */
const maxConfigurationSize = 65535;

async function store_configuration(udev: UsbDevice, text: string, nowait: boolean): Promise<void> {
	const value = Number(text);
	if (!text.trim() || !Number.isInteger(value) || value < -1 || value > 255) throw withErrno('EINVAL');
	if (nowait) throw withErrno('ENOTSUP');
	await udev.locked(() => usb_set_configuration(udev, value));
}

/** What `sysfs.c` has for a device, except what the host controller has no way to know */
export function device_attributes(udev: UsbDevice): Record<string, DeviceAttribute> {
	const { descriptor, usb_bus, configurations } = udev;

	const attributes: Record<string, DeviceAttribute> = {
		configuration: { mode: 0o444, show: () => (udev.configuration?.string ? udev.configuration.string + '\n' : '') },
		bNumInterfaces: {
			mode: 0o444,
			show: () => (udev.configuration ? String(udev.configuration.interfaces.length).padStart(2) + '\n' : ''),
		},
		bConfigurationValue: {
			mode: 0o644,
			show: () => (udev.configuration ? udev.configuration.bConfigurationValue + '\n' : ''),
			store: (text, nowait) => store_configuration(udev, text, nowait),
		},
		urbnum: read_only(() => udev.urbnum),
		idVendor: read_only(() => hex(descriptor.idVendor, 4)),
		idProduct: read_only(() => hex(descriptor.idProduct, 4)),
		bcdDevice: read_only(() => hex(descriptor.bcdDevice, 4)),
		bDeviceClass: read_only(() => hex(descriptor.bDeviceClass)),
		bDeviceSubClass: read_only(() => hex(descriptor.bDeviceSubClass)),
		bDeviceProtocol: read_only(() => hex(descriptor.bDeviceProtocol)),
		bNumConfigurations: read_only(() => configurations.length),
		busnum: read_only(() => usb_bus.busnum),
		devnum: read_only(() => udev.devnum),
		devpath: read_only(() => udev.devpath),
		version: read_only(() => (descriptor.bcdUSB >> 8).toString(16).padStart(2) + '.' + hex(descriptor.bcdUSB & 0xff)),
		descriptors: { mode: 0o444, size: UsbDeviceDescriptor.size + maxConfigurationSize, show: () => usb_descriptors(udev) },
	};

	for (const name of ['manufacturer', 'product', 'serial'] as const) {
		const text = udev[name];
		if (text) attributes[name] = read_only(() => text);
	}

	return attributes;
}

/** The device descriptor and the configurations after it */
export function usb_descriptors({ raw_descriptors }: UsbDevice): Uint8Array {
	const bytes = new Uint8Array(raw_descriptors.reduce((total, { byteLength }) => total + byteLength, 0));

	let offset = 0;
	for (const descriptor of raw_descriptors) {
		bytes.set(descriptor, offset);
		offset += descriptor.byteLength;
	}

	return bytes;
}

export function modalias({ usb_device, cur_altsetting }: UsbInterface): string {
	const { idVendor, idProduct, bcdDevice, bDeviceClass, bDeviceSubClass, bDeviceProtocol } = usb_device.descriptor;
	const { bInterfaceClass, bInterfaceSubClass, bInterfaceProtocol, bInterfaceNumber } = cur_altsetting;
	const upper = (value: number, digits?: number): string => hex(value, digits).toUpperCase();

	return (
		`usb:v${upper(idVendor, 4)}p${upper(idProduct, 4)}d${upper(bcdDevice, 4)}` +
		`dc${upper(bDeviceClass)}dsc${upper(bDeviceSubClass)}dp${upper(bDeviceProtocol)}` +
		`ic${upper(bInterfaceClass)}isc${upper(bInterfaceSubClass)}ip${upper(bInterfaceProtocol)}in${upper(bInterfaceNumber)}`
	);
}

export function interface_attributes(usb_interface: UsbInterface): Record<string, DeviceAttribute> {
	return {
		bInterfaceNumber: read_only(() => hex(usb_interface.number)),
		bAlternateSetting: read_only(() => String(usb_interface.cur_altsetting.bAlternateSetting).padStart(2)),
		bNumEndpoints: read_only(() => hex(usb_interface.cur_altsetting.endpoints.length)),
		bInterfaceClass: read_only(() => hex(usb_interface.cur_altsetting.bInterfaceClass)),
		bInterfaceSubClass: read_only(() => hex(usb_interface.cur_altsetting.bInterfaceSubClass)),
		bInterfaceProtocol: read_only(() => hex(usb_interface.cur_altsetting.bInterfaceProtocol)),
		modalias: read_only(() => modalias(usb_interface)),
	};
}

const transfer_type_names = {
	[UsbTransferType.Control]: 'Control',
	[UsbTransferType.Isochronous]: 'Isoc',
	[UsbTransferType.Bulk]: 'Bulk',
	[UsbTransferType.Interrupt]: 'Interrupt',
};

export function endpoint_attributes({ bEndpointAddress, bmAttributes, wMaxPacketSize }: UsbHostEndpoint): Record<string, DeviceAttribute> {
	const type = (bmAttributes & USB_ENDPOINT_XFERTYPE_MASK) as UsbTransferType;

	const attributes: Record<string, DeviceAttribute> = {
		bEndpointAddress: read_only(() => hex(bEndpointAddress)),
		type: read_only(() => transfer_type_names[type]),
		direction: read_only(() => (type == UsbTransferType.Control ? 'both' : bEndpointAddress & USB_DIR_IN ? 'in' : 'out')),
	};

	if (wMaxPacketSize) attributes.wMaxPacketSize = read_only(() => hex(wMaxPacketSize & 0x7ff, 4));
	return attributes;
}
