// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * USB descriptors, and the ioctls of the device nodes in `/dev/bus/usb`.
 * The structures have the layout they have for programs with 32-bit pointers.
 * @see `<linux>/include/uapi/linux/usb/ch9.h`
 * @see `<linux>/include/uapi/linux/usbdevice_fs.h`
 */
import { withErrno } from 'kerium';
import { packed, struct, types as t } from 'memium';
import { cstring } from './abi.js';
import type { GuestMemory, IoctlCodec } from './ioctl.js';
import {
	_IO,
	_IOC,
	_IOC_DIR,
	_IOC_READ,
	_IOC_SIZE,
	_IOC_WRITE,
	_IOR,
	_IOW,
	_IOWR,
	bytes_codec,
	define_ioctl,
	struct_codec,
	uint32_codec,
} from './ioctl.js';

/** The direction bit of an endpoint address and of `bRequestType` */
export const USB_DIR_IN = 0x80;

/** The kind of a control request */
export enum UsbRequestType {
	Standard = 0x00,
	Class = 0x20,
	Vendor = 0x40,
}

export const USB_TYPE_MASK = 0x60;

/** What a control request is for */
export enum UsbRecipient {
	Device = 0x00,
	Interface = 0x01,
	Endpoint = 0x02,
	Other = 0x03,
}

export const USB_RECIP_MASK = 0x1f;

/** Standard requests */
export enum UsbRequest {
	GetStatus = 0x00,
	GetDescriptor = 0x06,
	GetConfiguration = 0x08,
}

/** Descriptor types */
export enum UsbDescriptorType {
	Device = 0x01,
	Configuration = 0x02,
	String = 0x03,
	Interface = 0x04,
	Endpoint = 0x05,
}

/** Device and interface classes */
export enum UsbClass {
	Printer = 0x07,
	Hub = 0x09,
	VendorSpecific = 0xff,
}

/** The low bits of an endpoint's `bmAttributes`, i.e. `USB_ENDPOINT_XFER_*` */
export enum UsbTransferType {
	Control = 0,
	Isochronous = 1,
	Bulk = 2,
	Interrupt = 3,
}

export const USB_ENDPOINT_XFERTYPE_MASK = 0x03;

/** `struct usb_device_descriptor` */
export class UsbDeviceDescriptor extends struct(
	'usb_device_descriptor',
	{
		bLength: t.uint8,
		bDescriptorType: t.uint8.$type<UsbDescriptorType>(),
		bcdUSB: t.uint16,
		bDeviceClass: t.uint8.$type<UsbClass>(),
		bDeviceSubClass: t.uint8,
		bDeviceProtocol: t.uint8,
		bMaxPacketSize0: t.uint8,
		idVendor: t.uint16,
		idProduct: t.uint16,
		bcdDevice: t.uint16,
		iManufacturer: t.uint8,
		iProduct: t.uint8,
		iSerialNumber: t.uint8,
		bNumConfigurations: t.uint8,
	},
	packed
) {}

/** `struct usb_config_descriptor` */
export class UsbConfigDescriptor extends struct(
	'usb_config_descriptor',
	{
		bLength: t.uint8,
		bDescriptorType: t.uint8.$type<UsbDescriptorType>(),
		wTotalLength: t.uint16,
		bNumInterfaces: t.uint8,
		bConfigurationValue: t.uint8,
		iConfiguration: t.uint8,
		bmAttributes: t.uint8,
		bMaxPower: t.uint8,
	},
	packed
) {}

/** `struct usb_interface_descriptor` */
export class UsbInterfaceDescriptor extends struct(
	'usb_interface_descriptor',
	{
		bLength: t.uint8,
		bDescriptorType: t.uint8.$type<UsbDescriptorType>(),
		bInterfaceNumber: t.uint8,
		bAlternateSetting: t.uint8,
		bNumEndpoints: t.uint8,
		bInterfaceClass: t.uint8.$type<UsbClass>(),
		bInterfaceSubClass: t.uint8,
		bInterfaceProtocol: t.uint8,
		iInterface: t.uint8,
	},
	packed
) {}

/** `struct usb_endpoint_descriptor`, without the two fields only audio endpoints have */
export class UsbEndpointDescriptor extends struct(
	'usb_endpoint_descriptor',
	{
		bLength: t.uint8,
		bDescriptorType: t.uint8.$type<UsbDescriptorType>(),
		bEndpointAddress: t.uint8,
		bmAttributes: t.uint8,
		wMaxPacketSize: t.uint16,
		bInterval: t.uint8,
	},
	packed
) {}

export enum UsbfsUrbType {
	Isochronous = 0,
	Interrupt = 1,
	Control = 2,
	Bulk = 3,
}

/** Flags of an URB */
export enum UsbfsUrbFlag {
	ShortNotOk = 0x01,
	IsoAsap = 0x02,
	BulkContinuation = 0x04,
	NoFsbr = 0x20,
	ZeroPacket = 0x40,
	NoInterrupt = 0x80,
}

/** What `UsbfsCommand.GetCapabilities` can answer with */
export enum UsbfsCapability {
	ZeroPacket = 0x01,
	BulkContinuation = 0x02,
	NoPacketSizeLimit = 0x04,
	BulkScatterGather = 0x08,
	ReapAfterDisconnect = 0x10,
	Mmap = 0x20,
	DropPrivileges = 0x40,
	ConnectInfoEx = 0x80,
	Suspend = 0x100,
}

/** When to disconnect a driver */
export enum UsbfsDisconnectClaimFlag {
	IfDriver = 0x01,
	ExceptDriver = 0x02,
}

/** `struct usbdevfs_ctrltransfer` */
export class UsbfsControlTransfer extends struct('usbdevfs_ctrltransfer', {
	bRequestType: t.uint8,
	bRequest: t.uint8,
	wValue: t.uint16,
	wIndex: t.uint16,
	wLength: t.uint16,
	timeout: t.uint32,
	data: t.uint32,
}) {}

/** `struct usbdevfs_bulktransfer` */
export class UsbfsBulkTransfer extends struct('usbdevfs_bulktransfer', {
	ep: t.uint32,
	len: t.uint32,
	timeout: t.uint32,
	data: t.uint32,
}) {}

/** `struct usbdevfs_setinterface` */
export class UsbfsSetInterface extends struct('usbdevfs_setinterface', { interface: t.uint32, altsetting: t.uint32 }) {}

/** `struct usbdevfs_disconnectsignal` */
export class UsbfsDisconnectSignal extends struct('usbdevfs_disconnectsignal', { signr: t.uint32, context: t.uint32 }) {}

/** `struct usbdevfs_getdriver` */
export class UsbfsGetDriver extends struct('usbdevfs_getdriver', { interface: t.uint32, driver: cstring(256) }) {}

/** `struct usbdevfs_connectinfo` */
export class UsbfsConnectInfo extends struct('usbdevfs_connectinfo', { devnum: t.uint32, slow: t.uint8 }) {}

/** `struct usbdevfs_conninfo_ex` */
export class UsbfsConnectInfoEx extends struct('usbdevfs_conninfo_ex', {
	size: t.uint32,
	busnum: t.uint32,
	devnum: t.uint32,
	speed: t.uint32,
	num_ports: t.uint8,
	ports: t.uint8(7).align(1),
}) {}

/** `struct usbdevfs_iso_packet_desc` */
export class UsbfsIsoPacket extends struct('usbdevfs_iso_packet_desc', {
	length: t.uint32,
	actual_length: t.uint32,
	status: t.int32,
}) {}

/** `struct usbdevfs_urb`, which {@link UsbfsIsoPacket}s follow for an isochronous transfer */
export class UsbfsUrb extends struct('usbdevfs_urb', {
	type: t.uint8.$type<UsbfsUrbType>(),
	endpoint: t.uint8,
	status: t.int32,
	flags: t.uint32,
	/** `buffer`, which every structure here already has as a property */
	user_buffer: t.uint32,
	buffer_length: t.int32,
	actual_length: t.int32,
	start_frame: t.int32,
	/** `stream_id` for bulk transfers */
	number_of_packets: t.int32,
	error_count: t.int32,
	signr: t.uint32,
	usercontext: t.uint32,
}) {}

/** `struct usbdevfs_ioctl` */
export class UsbfsIoctl extends struct('usbdevfs_ioctl', { ifno: t.int32, ioctl_code: t.int32, data: t.uint32 }) {}

/** `struct usbdevfs_disconnect_claim` */
export class UsbfsDisconnectClaim extends struct('usbdevfs_disconnect_claim', {
	interface: t.uint32,
	flags: t.uint32,
	driver: cstring(256),
}) {}

/** The ioctls of a USB device */
export enum UsbfsCommand {
	Control = _IOWR('U', 0, UsbfsControlTransfer.size),
	Bulk = _IOWR('U', 2, UsbfsBulkTransfer.size),
	ResetEndpoint = _IOR('U', 3, 4),
	SetInterface = _IOR('U', 4, UsbfsSetInterface.size),
	SetConfiguration = _IOR('U', 5, 4),
	GetDriver = _IOW('U', 8, UsbfsGetDriver.size),
	SubmitUrb = _IOR('U', 10, UsbfsUrb.size),
	DiscardUrb = _IO('U', 11),
	ReapUrb = _IOW('U', 12, 4),
	ReapUrbNoDelay = _IOW('U', 13, 4),
	DisconnectSignal = _IOR('U', 14, UsbfsDisconnectSignal.size),
	ClaimInterface = _IOR('U', 15, 4),
	ReleaseInterface = _IOR('U', 16, 4),
	ConnectInfo = _IOW('U', 17, UsbfsConnectInfo.size),
	Ioctl = _IOWR('U', 18, UsbfsIoctl.size),
	Reset = _IO('U', 20),
	ClearHalt = _IOR('U', 21, 4),
	Disconnect = _IO('U', 22),
	Connect = _IO('U', 23),
	GetCapabilities = _IOR('U', 26, 4),
	DisconnectClaim = _IOR('U', 27, UsbfsDisconnectClaim.size),
	DropPrivileges = _IOW('U', 30, 4),
	GetSpeed = _IO('U', 31),
}

/** @param length how much of {@link UsbfsConnectInfoEx} there is room for, in bytes */
export const USBDEVFS_CONNINFO_EX = (length: number): number => _IOC(_IOC_READ, 'U', 32, length);

/** What `USBDEVFS_CONTROL` takes. `data` is what to send, for a request that sends something. */
export interface UsbfsControlRequest extends Pick<UsbfsControlTransfer, 'bRequestType' | 'bRequest' | 'wValue' | 'wIndex' | 'wLength'> {
	/** In milliseconds, or 0 to wait forever */
	timeout: number;
	data?: Uint8Array;
}

/** What `USBDEVFS_BULK` takes. `data` is what to send, for an `OUT` endpoint. */
export interface UsbfsBulkRequest {
	ep: number;
	len: number;
	/** In milliseconds, or 0 to wait forever */
	timeout: number;
	data?: Uint8Array;
}

/** What `USBDEVFS_IOCTL` takes. `data` is what the command takes, if it takes anything. */
export interface UsbfsIoctlRequest {
	ifno: number;
	ioctl_code: number;
	data?: Uint8Array;
}

/** What a command that can both return a number and fill a buffer answers with */
export interface UsbfsResult {
	/** What the ioctl returns, e.g. how many bytes were transferred */
	value: number;
	data: Uint8Array;
}

/** What `USBDEVFS_SUBMITURB` takes */
export interface UsbfsUrbRequest {
	/** What `USBDEVFS_REAPURB` tells the request apart by, and what `USBDEVFS_DISCARDURB` takes. This is its address, for programs with those. */
	address: number;
	type: UsbfsUrbType;
	endpoint: number;
	flags?: number;
	/** What to send. For a control transfer this starts with the 8 byte setup packet, whichever way the data goes. */
	buffer?: Uint8Array;
	/** The size of the buffer in bytes, including the setup packet. The default is the size of `buffer`. */
	buffer_length?: number;
	/** The size of each packet of an isochronous transfer, in bytes */
	packets?: number[];
	/** The signal to send once the transfer is done */
	signr?: number;
	usercontext?: number;
}

/** What `USBDEVFS_REAPURB` answers with */
export interface UsbfsReapedUrb {
	address: number;
	/** 0, or a negative `errno` */
	status: number;
	/** In bytes */
	actual_length: number;
	error_count: number;
	usercontext: number;
	packets: { actual_length: number; status: number }[];
	/** What was received */
	data: Uint8Array;
}

const result_codec: IoctlCodec<UsbfsResult> = {
	size: 4,
	decode: bytes => ({ value: uint32_codec.decode(bytes), data: bytes.subarray(4) }),
	encode({ value, data }, into) {
		if (data.byteLength + 4 > into.byteLength) throw withErrno('ENOMEM');
		uint32_codec.encode(value, into);
		into.set(data, 4);
		return data.byteLength + 4;
	},
};

/** What comes before the packets and the data of a {@link UsbfsReapedUrb} */
class ReapedHeader extends struct('usbfs_reaped_header', {
	address: t.uint32,
	status: t.int32,
	actual_length: t.uint32,
	error_count: t.uint32,
	usercontext: t.uint32,
	number_of_packets: t.uint32,
}) {}

class ReapedPacket extends struct('usbfs_reaped_packet', { actual_length: t.uint32, status: t.int32 }) {}

const reaped_codec: IoctlCodec<UsbfsReapedUrb> = {
	size: ReapedHeader.size,
	decode(bytes) {
		const { address, status, actual_length, error_count, usercontext, number_of_packets } = struct_codec(ReapedHeader).decode(bytes);

		const packets = Array.from({ length: number_of_packets }, (_, index) => {
			const packet = struct_codec(ReapedPacket).decode(bytes.subarray(ReapedHeader.size + index * ReapedPacket.size));
			return { actual_length: packet.actual_length, status: packet.status };
		});

		const data = bytes.subarray(ReapedHeader.size + number_of_packets * ReapedPacket.size);
		return { address, status, actual_length, error_count, usercontext, packets, data };
	},
	encode({ packets, data, ...header }, into) {
		const start = ReapedHeader.size + packets.length * ReapedPacket.size;
		if (start + data.byteLength > into.byteLength) throw withErrno('ENOMEM');

		struct_codec(ReapedHeader).encode({ ...header, number_of_packets: packets.length }, into);
		for (const [index, packet] of packets.entries())
			struct_codec(ReapedPacket).encode(packet, into.subarray(ReapedHeader.size + index * ReapedPacket.size));

		into.set(data, start);
		return start + data.byteLength;
	},
};

function gather_control(pointer: number, memory: GuestMemory): UsbfsControlRequest {
	const { bRequestType, bRequest, wValue, wIndex, wLength, timeout, data } = struct_codec(UsbfsControlTransfer).decode(
		memory.read(pointer, UsbfsControlTransfer.size)
	);
	const sent = bRequestType & USB_DIR_IN ? undefined : memory.read(data, wLength);
	return { bRequestType, bRequest, wValue, wIndex, wLength, timeout, data: sent };
}

function gather_bulk(pointer: number, memory: GuestMemory): UsbfsBulkRequest {
	const { ep, len, timeout, data } = struct_codec(UsbfsBulkTransfer).decode(memory.read(pointer, UsbfsBulkTransfer.size));
	return { ep, len, timeout, data: ep & USB_DIR_IN ? undefined : memory.read(data, len) };
}

const setupSize = 8;

function read_urb(pointer: number, memory: GuestMemory): UsbfsUrb {
	return struct_codec(UsbfsUrb).decode(memory.read(pointer, UsbfsUrb.size));
}

function gather_urb(pointer: number, memory: GuestMemory): UsbfsUrbRequest {
	const { type, endpoint, flags, user_buffer, buffer_length, number_of_packets, signr, usercontext } = read_urb(pointer, memory);
	const request: UsbfsUrbRequest = { address: pointer, type, endpoint, flags, buffer_length, signr, usercontext };
	if (buffer_length > 0 && !user_buffer) throw withErrno('EINVAL');

	if (type == UsbfsUrbType.Isochronous) {
		// The kernel refuses more than this, so there is no need to read them all
		request.packets = Array.from({ length: Math.min(Math.max(number_of_packets, 0), 129) }, (_, index) => {
			const packet = memory.read(pointer + UsbfsUrb.size + index * UsbfsIsoPacket.size, UsbfsIsoPacket.size);
			return struct_codec(UsbfsIsoPacket).decode(packet).length;
		});
		request.buffer_length = request.packets.reduce((total, length) => total + length, 0);
	}

	if (type == UsbfsUrbType.Control) {
		const receives = buffer_length >= setupSize && memory.read(user_buffer, 1)[0] & USB_DIR_IN;
		request.buffer = memory.read(user_buffer, receives ? setupSize : buffer_length);
	} else if (!(endpoint & USB_DIR_IN)) request.buffer = memory.read(user_buffer, request.buffer_length!);

	return request;
}

function bytes_of(structure: ArrayBufferView): Uint8Array {
	return new Uint8Array(structure.buffer, structure.byteOffset, structure.byteLength);
}

function scatter_urb(pointer: number, answer: Uint8Array, memory: GuestMemory): void {
	const { address, status, actual_length, error_count, packets, data } = reaped_codec.decode(answer.slice());

	const urb = read_urb(address, memory);
	if (data.byteLength) memory.write(urb.user_buffer + (urb.type == UsbfsUrbType.Control ? setupSize : 0), data);

	Object.assign(urb, { status, actual_length, error_count });
	memory.write(address, bytes_of(urb));

	for (const [index, packet] of packets.entries()) {
		const at = address + UsbfsUrb.size + index * UsbfsIsoPacket.size;
		const descriptor = struct_codec(UsbfsIsoPacket).decode(memory.read(at, UsbfsIsoPacket.size));
		memory.write(at, bytes_of(Object.assign(descriptor, packet)));
	}

	const bytes = new Uint8Array(uint32_codec.size);
	uint32_codec.encode(address, bytes);
	memory.write(pointer, bytes);
}

/** @returns where the `data` pointer of a structure that ends with one goes */
function data_pointer(pointer: number, size: number, memory: GuestMemory): number {
	return uint32_codec.decode(memory.read(pointer + size - 4, 4));
}

/** Take the data of a {@link UsbfsResult} to where a structure that ends with a pointer says */
function scatter_result(size: number) {
	return (pointer: number, answer: Uint8Array, memory: GuestMemory): void => {
		const { data } = result_codec.decode(answer.slice());
		if (data.byteLength) memory.write(data_pointer(pointer, size, memory), data);
	};
}

const returns = (length: number, { value }: UsbfsResult): number => value;

define_ioctl(UsbfsCommand.Control, {
	answer: result_codec,
	returns,
	pointers: { gather: gather_control, scatter: scatter_result(UsbfsControlTransfer.size) },
});

define_ioctl(UsbfsCommand.Bulk, {
	answer: result_codec,
	returns,
	pointers: { gather: gather_bulk, scatter: scatter_result(UsbfsBulkTransfer.size) },
});

define_ioctl(UsbfsCommand.Ioctl, {
	answer: result_codec,
	returns,
	pointers: {
		gather(pointer, memory): UsbfsIoctlRequest {
			const { ifno, ioctl_code, data } = struct_codec(UsbfsIoctl).decode(memory.read(pointer, UsbfsIoctl.size));
			const takes_data = _IOC_DIR(ioctl_code) & _IOC_WRITE;
			return { ifno, ioctl_code: ioctl_code >>> 0, data: takes_data ? memory.read(data, _IOC_SIZE(ioctl_code)) : undefined };
		},
		scatter: scatter_result(UsbfsIoctl.size),
	},
});

define_ioctl(UsbfsCommand.SubmitUrb, { pointers: { gather: gather_urb, scatter() {} } });
define_ioctl(UsbfsCommand.DiscardUrb, { argument: 'value' });

for (const command of [UsbfsCommand.ReapUrb, UsbfsCommand.ReapUrbNoDelay])
	define_ioctl(command, { answer: reaped_codec, pointers: { gather: () => undefined, scatter: scatter_urb } });

define_ioctl(UsbfsCommand.SetConfiguration, { argument: uint32_codec });
define_ioctl(UsbfsCommand.ClaimInterface, { argument: uint32_codec });
define_ioctl(UsbfsCommand.ReleaseInterface, { argument: uint32_codec });
define_ioctl(UsbfsCommand.ClearHalt, { argument: uint32_codec });
define_ioctl(UsbfsCommand.DropPrivileges, { argument: uint32_codec });
define_ioctl(UsbfsCommand.GetCapabilities, { answer: uint32_codec });
define_ioctl(UsbfsCommand.SetInterface, { argument: struct_codec(UsbfsSetInterface) });
define_ioctl(UsbfsCommand.DisconnectSignal, { argument: struct_codec(UsbfsDisconnectSignal) });
define_ioctl(UsbfsCommand.GetDriver, { argument: struct_codec(UsbfsGetDriver), answer: struct_codec(UsbfsGetDriver) });
define_ioctl(UsbfsCommand.ConnectInfo, { answer: struct_codec(UsbfsConnectInfo) });
define_ioctl(UsbfsCommand.DisconnectClaim, { argument: struct_codec(UsbfsDisconnectClaim) });

define_ioctl<never, Uint8Array>(USBDEVFS_CONNINFO_EX(0), { answer: bytes_codec });
