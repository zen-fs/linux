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
export const DIR_IN = 0x80;

/** The kind of a control request */
export enum RequestType {
	Standard = 0x00,
	Class = 0x20,
	Vendor = 0x40,
}

export const TYPE_MASK = 0x60;

/** What a control request is for */
export enum Recipient {
	Device = 0x00,
	Interface = 0x01,
	Endpoint = 0x02,
	Other = 0x03,
}

export const RECIP_MASK = 0x1f;

/** Standard requests */
export enum Request {
	GetStatus = 0x00,
	GetDescriptor = 0x06,
	GetConfiguration = 0x08,
}

/** Descriptor types */
export enum DescriptorType {
	Device = 0x01,
	Configuration = 0x02,
	String = 0x03,
	Interface = 0x04,
	Endpoint = 0x05,
}

/** Device and interface classes */
export enum Class {
	Printer = 0x07,
	Hub = 0x09,
	VendorSpecific = 0xff,
}

/** The low bits of an endpoint's `bmAttributes`, i.e. `USB_ENDPOINT_XFER_*` */
export enum TransferType {
	Control = 0,
	Isochronous = 1,
	Bulk = 2,
	Interrupt = 3,
}

export const ENDPOINT_XFERTYPE_MASK = 0x03;

/** `struct usb_device_descriptor` */
export class DeviceDescriptor extends struct(
	'usb_device_descriptor',
	{
		bLength: t.uint8,
		bDescriptorType: t.uint8.$type<DescriptorType>(),
		bcdUSB: t.uint16,
		bDeviceClass: t.uint8.$type<Class>(),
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
export class ConfigDescriptor extends struct(
	'usb_config_descriptor',
	{
		bLength: t.uint8,
		bDescriptorType: t.uint8.$type<DescriptorType>(),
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
export class InterfaceDescriptor extends struct(
	'usb_interface_descriptor',
	{
		bLength: t.uint8,
		bDescriptorType: t.uint8.$type<DescriptorType>(),
		bInterfaceNumber: t.uint8,
		bAlternateSetting: t.uint8,
		bNumEndpoints: t.uint8,
		bInterfaceClass: t.uint8.$type<Class>(),
		bInterfaceSubClass: t.uint8,
		bInterfaceProtocol: t.uint8,
		iInterface: t.uint8,
	},
	packed
) {}

/** `struct usb_endpoint_descriptor`, without the two fields only audio endpoints have */
export class EndpointDescriptor extends struct(
	'usb_endpoint_descriptor',
	{
		bLength: t.uint8,
		bDescriptorType: t.uint8.$type<DescriptorType>(),
		bEndpointAddress: t.uint8,
		bmAttributes: t.uint8,
		wMaxPacketSize: t.uint16,
		bInterval: t.uint8,
	},
	packed
) {}

export enum UrbType {
	Isochronous = 0,
	Interrupt = 1,
	Control = 2,
	Bulk = 3,
}

/** Flags of an URB */
export enum UrbFlag {
	ShortNotOk = 0x01,
	IsoAsap = 0x02,
	BulkContinuation = 0x04,
	NoFsbr = 0x20,
	ZeroPacket = 0x40,
	NoInterrupt = 0x80,
}

/** What `Ioctl.GetCapabilities` can answer with */
export enum Capability {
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
export enum DisconnectClaimFlag {
	IfDriver = 0x01,
	ExceptDriver = 0x02,
}

/** `struct usbdevfs_ctrltransfer` */
export class ControlTransfer extends struct('usbdevfs_ctrltransfer', {
	bRequestType: t.uint8,
	bRequest: t.uint8,
	wValue: t.uint16,
	wIndex: t.uint16,
	wLength: t.uint16,
	timeout: t.uint32,
	data: t.uint32,
}) {}

/** `struct usbdevfs_bulktransfer` */
export class BulkTransfer extends struct('usbdevfs_bulktransfer', {
	ep: t.uint32,
	len: t.uint32,
	timeout: t.uint32,
	data: t.uint32,
}) {}

/** `struct usbdevfs_setinterface` */
export class SetInterfaceArgs extends struct('usbdevfs_setinterface', { interface: t.uint32, altsetting: t.uint32 }) {}

/** `struct usbdevfs_disconnectsignal` */
export class DisconnectSignalArgs extends struct('usbdevfs_disconnectsignal', { signr: t.uint32, context: t.uint32 }) {}

/** `struct usbdevfs_getdriver` */
export class GetDriverArgs extends struct('usbdevfs_getdriver', { interface: t.uint32, driver: cstring(256) }) {}

/** `struct usbdevfs_connectinfo` */
export class ConnectInfoArgs extends struct('usbdevfs_connectinfo', { devnum: t.uint32, slow: t.uint8 }) {}

/** `struct usbdevfs_conninfo_ex` */
export class ConnectInfoEx extends struct('usbdevfs_conninfo_ex', {
	size: t.uint32,
	busnum: t.uint32,
	devnum: t.uint32,
	speed: t.uint32,
	num_ports: t.uint8,
	ports: t.uint8(7).align(1),
}) {}

/** `struct usbdevfs_iso_packet_desc` */
export class IsoPacket extends struct('usbdevfs_iso_packet_desc', {
	length: t.uint32,
	actual_length: t.uint32,
	status: t.int32,
}) {}

/** `struct usbdevfs_urb`, which {@link IsoPacket}s follow for an isochronous transfer */
export class Urb extends struct('usbdevfs_urb', {
	type: t.uint8.$type<UrbType>(),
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
export class DriverIoctl extends struct('usbdevfs_ioctl', { ifno: t.int32, ioctl_code: t.int32, data: t.uint32 }) {}

/** `struct usbdevfs_disconnect_claim` */
export class DisconnectClaimArgs extends struct('usbdevfs_disconnect_claim', {
	interface: t.uint32,
	flags: t.uint32,
	driver: cstring(256),
}) {}

/** The ioctls of a USB device */
export enum Ioctl {
	Control = _IOWR('U', 0, ControlTransfer.size),
	Bulk = _IOWR('U', 2, BulkTransfer.size),
	ResetEndpoint = _IOR('U', 3, 4),
	SetInterface = _IOR('U', 4, SetInterfaceArgs.size),
	SetConfiguration = _IOR('U', 5, 4),
	GetDriver = _IOW('U', 8, GetDriverArgs.size),
	SubmitUrb = _IOR('U', 10, Urb.size),
	DiscardUrb = _IO('U', 11),
	ReapUrb = _IOW('U', 12, 4),
	ReapUrbNoDelay = _IOW('U', 13, 4),
	DisconnectSignal = _IOR('U', 14, DisconnectSignalArgs.size),
	ClaimInterface = _IOR('U', 15, 4),
	ReleaseInterface = _IOR('U', 16, 4),
	ConnectInfo = _IOW('U', 17, ConnectInfoArgs.size),
	Ioctl = _IOWR('U', 18, DriverIoctl.size),
	Reset = _IO('U', 20),
	ClearHalt = _IOR('U', 21, 4),
	Disconnect = _IO('U', 22),
	Connect = _IO('U', 23),
	GetCapabilities = _IOR('U', 26, 4),
	DisconnectClaim = _IOR('U', 27, DisconnectClaimArgs.size),
	DropPrivileges = _IOW('U', 30, 4),
	GetSpeed = _IO('U', 31),
}

/** @param length how much of {@link ConnectInfoEx} there is room for, in bytes */
export const CONNINFO_EX = (length: number): number => _IOC(_IOC_READ, 'U', 32, length);

/** What `USBDEVFS_CONTROL` takes. `data` is what to send, for a request that sends something. */
export interface ControlRequest extends Pick<ControlTransfer, 'bRequestType' | 'bRequest' | 'wValue' | 'wIndex' | 'wLength'> {
	/** In milliseconds, or 0 to wait forever */
	timeout: number;
	data?: Uint8Array;
}

/** What `USBDEVFS_BULK` takes. `data` is what to send, for an `OUT` endpoint. */
export interface BulkRequest {
	ep: number;
	len: number;
	/** In milliseconds, or 0 to wait forever */
	timeout: number;
	data?: Uint8Array;
}

/** What `USBDEVFS_IOCTL` takes. `data` is what the command takes, if it takes anything. */
export interface DriverIoctlRequest {
	ifno: number;
	ioctl_code: number;
	data?: Uint8Array;
}

/** What a command that can both return a number and fill a buffer answers with */
export interface Result {
	/** What the ioctl returns, e.g. how many bytes were transferred */
	value: number;
	data: Uint8Array;
}

/** What `USBDEVFS_SUBMITURB` takes */
export interface UrbRequest {
	/** What `USBDEVFS_REAPURB` tells the request apart by, and what `USBDEVFS_DISCARDURB` takes. This is its address, for programs with those. */
	address: number;
	type: UrbType;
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
export interface ReapedUrb {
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

const result_codec: IoctlCodec<Result> = {
	size: 4,
	decode: bytes => ({ value: uint32_codec.decode(bytes), data: bytes.subarray(4) }),
	encode({ value, data }, into) {
		if (data.byteLength + 4 > into.byteLength) throw withErrno('ENOMEM');
		uint32_codec.encode(value, into);
		into.set(data, 4);
		return data.byteLength + 4;
	},
};

/** What comes before the packets and the data of a {@link ReapedUrb} */
class ReapedHeader extends struct('usbfs_reaped_header', {
	address: t.uint32,
	status: t.int32,
	actual_length: t.uint32,
	error_count: t.uint32,
	usercontext: t.uint32,
	number_of_packets: t.uint32,
}) {}

class ReapedPacket extends struct('usbfs_reaped_packet', { actual_length: t.uint32, status: t.int32 }) {}

const reaped_codec: IoctlCodec<ReapedUrb> = {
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

function gather_control(pointer: number, memory: GuestMemory): ControlRequest {
	const { bRequestType, bRequest, wValue, wIndex, wLength, timeout, data } = struct_codec(ControlTransfer).decode(
		memory.read(pointer, ControlTransfer.size)
	);
	const sent = bRequestType & DIR_IN ? undefined : memory.read(data, wLength);
	return { bRequestType, bRequest, wValue, wIndex, wLength, timeout, data: sent };
}

function gather_bulk(pointer: number, memory: GuestMemory): BulkRequest {
	const { ep, len, timeout, data } = struct_codec(BulkTransfer).decode(memory.read(pointer, BulkTransfer.size));
	return { ep, len, timeout, data: ep & DIR_IN ? undefined : memory.read(data, len) };
}

const setupSize = 8;

function read_urb(pointer: number, memory: GuestMemory): Urb {
	return struct_codec(Urb).decode(memory.read(pointer, Urb.size));
}

function gather_urb(pointer: number, memory: GuestMemory): UrbRequest {
	const { type, endpoint, flags, user_buffer, buffer_length, number_of_packets, signr, usercontext } = read_urb(pointer, memory);
	const request: UrbRequest = { address: pointer, type, endpoint, flags, buffer_length, signr, usercontext };
	if (buffer_length > 0 && !user_buffer) throw withErrno('EINVAL');

	if (type == UrbType.Isochronous) {
		// The kernel refuses more than this, so there is no need to read them all
		request.packets = Array.from({ length: Math.min(Math.max(number_of_packets, 0), 129) }, (_, index) => {
			const packet = memory.read(pointer + Urb.size + index * IsoPacket.size, IsoPacket.size);
			return struct_codec(IsoPacket).decode(packet).length;
		});
		request.buffer_length = request.packets.reduce((total, length) => total + length, 0);
	}

	if (type == UrbType.Control) {
		const receives = buffer_length >= setupSize && memory.read(user_buffer, 1)[0] & DIR_IN;
		request.buffer = memory.read(user_buffer, receives ? setupSize : buffer_length);
	} else if (!(endpoint & DIR_IN)) request.buffer = memory.read(user_buffer, request.buffer_length!);

	return request;
}

function bytes_of(structure: ArrayBufferView): Uint8Array {
	return new Uint8Array(structure.buffer, structure.byteOffset, structure.byteLength);
}

function scatter_urb(pointer: number, answer: Uint8Array, memory: GuestMemory): void {
	const { address, status, actual_length, error_count, packets, data } = reaped_codec.decode(answer.slice());

	const urb = read_urb(address, memory);
	if (data.byteLength) memory.write(urb.user_buffer + (urb.type == UrbType.Control ? setupSize : 0), data);

	Object.assign(urb, { status, actual_length, error_count });
	memory.write(address, bytes_of(urb));

	for (const [index, packet] of packets.entries()) {
		const at = address + Urb.size + index * IsoPacket.size;
		const descriptor = struct_codec(IsoPacket).decode(memory.read(at, IsoPacket.size));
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

/** Take the data of a {@link Result} to where a structure that ends with a pointer says */
function scatter_result(size: number) {
	return (pointer: number, answer: Uint8Array, memory: GuestMemory): void => {
		const { data } = result_codec.decode(answer.slice());
		if (data.byteLength) memory.write(data_pointer(pointer, size, memory), data);
	};
}

const returns = (length: number, { value }: Result): number => value;

define_ioctl(Ioctl.Control, {
	answer: result_codec,
	returns,
	pointers: { gather: gather_control, scatter: scatter_result(ControlTransfer.size) },
});

define_ioctl(Ioctl.Bulk, {
	answer: result_codec,
	returns,
	pointers: { gather: gather_bulk, scatter: scatter_result(BulkTransfer.size) },
});

define_ioctl(Ioctl.Ioctl, {
	answer: result_codec,
	returns,
	pointers: {
		gather(pointer, memory): DriverIoctlRequest {
			const { ifno, ioctl_code, data } = struct_codec(DriverIoctl).decode(memory.read(pointer, DriverIoctl.size));
			const takes_data = _IOC_DIR(ioctl_code) & _IOC_WRITE;
			return { ifno, ioctl_code: ioctl_code >>> 0, data: takes_data ? memory.read(data, _IOC_SIZE(ioctl_code)) : undefined };
		},
		scatter: scatter_result(DriverIoctl.size),
	},
});

define_ioctl(Ioctl.SubmitUrb, { pointers: { gather: gather_urb, scatter() {} } });
define_ioctl(Ioctl.DiscardUrb, { argument: 'value' });

for (const command of [Ioctl.ReapUrb, Ioctl.ReapUrbNoDelay])
	define_ioctl(command, { answer: reaped_codec, pointers: { gather: () => undefined, scatter: scatter_urb } });

define_ioctl(Ioctl.SetConfiguration, { argument: uint32_codec });
define_ioctl(Ioctl.ClaimInterface, { argument: uint32_codec });
define_ioctl(Ioctl.ReleaseInterface, { argument: uint32_codec });
define_ioctl(Ioctl.ClearHalt, { argument: uint32_codec });
define_ioctl(Ioctl.DropPrivileges, { argument: uint32_codec });
define_ioctl(Ioctl.GetCapabilities, { answer: uint32_codec });
define_ioctl(Ioctl.SetInterface, { argument: struct_codec(SetInterfaceArgs) });
define_ioctl(Ioctl.DisconnectSignal, { argument: struct_codec(DisconnectSignalArgs) });
define_ioctl(Ioctl.GetDriver, { argument: struct_codec(GetDriverArgs), answer: struct_codec(GetDriverArgs) });
define_ioctl(Ioctl.ConnectInfo, { answer: struct_codec(ConnectInfoArgs) });
define_ioctl(Ioctl.DisconnectClaim, { argument: struct_codec(DisconnectClaimArgs) });

define_ioctl<never, Uint8Array>(CONNINFO_EX(0), { answer: bytes_codec });
