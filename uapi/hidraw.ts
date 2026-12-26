// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * @see `<linux>/include/uapi/linux/hid.h`
 * @see `<linux>/include/uapi/linux/hidraw.h`
 */
import { withErrno } from 'kerium';
import { struct, types as t } from 'memium';
import type { IoctlCodec } from './ioctl.js';
import { _IOC, _IOC_READ, _IOC_WRITE, _IOR, _IOW, bytes_codec, define_ioctl, string_codec, struct_codec, uint32_codec } from './ioctl.js';

/** From `<linux>/include/uapi/linux/input.h` */
export const BUS_USB = 0x03;

export const HID_INPUT_REPORT = 0,
	HID_OUTPUT_REPORT = 1,
	HID_FEATURE_REPORT = 2;

export type HidReportType = typeof HID_INPUT_REPORT | typeof HID_OUTPUT_REPORT | typeof HID_FEATURE_REPORT;

export const HID_REQ_GET_REPORT = 0x01,
	HID_REQ_SET_REPORT = 0x09;

export type HidClassRequest = typeof HID_REQ_GET_REPORT | typeof HID_REQ_SET_REPORT;

/** In bytes */
export const HID_MAX_DESCRIPTOR_SIZE = 4096;

export const HIDRAW_MAX_DEVICES = 64;

/** How many reports the queue of each open file has slots for. One is always left empty. */
export const HIDRAW_BUFFER_SIZE = 64;

/** `struct hidraw_report_descriptor` */
export class HidrawReportDescriptor extends struct('hidraw_report_descriptor', {
	size: t.uint32,
	value: t.uint8(HID_MAX_DESCRIPTOR_SIZE).align(1),
}) {}

/** `struct hidraw_devinfo` */
export class HidrawDevinfo extends struct('hidraw_devinfo', {
	bustype: t.uint32,
	vendor: t.int16,
	product: t.int16,
}) {}

export const HIDIOCGRDESCSIZE = _IOR('H', 0x01, 4),
	HIDIOCGRDESC = _IOR('H', 0x02, HidrawReportDescriptor.size),
	HIDIOCGRAWINFO = _IOR('H', 0x03, HidrawDevinfo.size),
	HIDIOCREVOKE = _IOW('H', 0x0d, 4);

/** @param length in bytes */
export const HIDIOCGRAWNAME = (length: number): number => _IOC(_IOC_READ, 'H', 0x04, length);
/** @param length in bytes */
export const HIDIOCGRAWPHYS = (length: number): number => _IOC(_IOC_READ, 'H', 0x05, length);
/** @param length in bytes, with the report number */
export const HIDIOCSFEATURE = (length: number): number => _IOC(_IOC_WRITE | _IOC_READ, 'H', 0x06, length);
/** @param length in bytes, with the report number */
export const HIDIOCGFEATURE = (length: number): number => _IOC(_IOC_WRITE | _IOC_READ, 'H', 0x07, length);
/** @param length in bytes */
export const HIDIOCGRAWUNIQ = (length: number): number => _IOC(_IOC_READ, 'H', 0x08, length);
/** @param length in bytes, with the report number */
export const HIDIOCSINPUT = (length: number): number => _IOC(_IOC_WRITE | _IOC_READ, 'H', 0x09, length);
/** @param length in bytes, with the report number */
export const HIDIOCGINPUT = (length: number): number => _IOC(_IOC_WRITE | _IOC_READ, 'H', 0x0a, length);
/** @param length in bytes, with the report number */
export const HIDIOCSOUTPUT = (length: number): number => _IOC(_IOC_WRITE | _IOC_READ, 'H', 0x0b, length);
/** @param length in bytes, with the report number */
export const HIDIOCGOUTPUT = (length: number): number => _IOC(_IOC_WRITE | _IOC_READ, 'H', 0x0c, length);

/** What `HIDIOCGRDESC` takes and answers with. Only `size` matters in the argument. */
export interface HidrawDescriptorFields {
	/** How many bytes there is room for */
	size: number;
	value?: Uint8Array;
}

const descriptor_codec: IoctlCodec<HidrawDescriptorFields> = {
	size: HidrawReportDescriptor.size,
	decode(bytes) {
		if (bytes.byteLength < 4) throw withErrno('EINVAL');
		const size = uint32_codec.decode(bytes);
		return { size, value: bytes.slice(4, 4 + size) };
	},
	encode({ size, value = new Uint8Array() }, into) {
		return uint32_codec.encode(size, into) + bytes_codec.encode(value, into.subarray(4));
	},
};

const returns = (length: number): number => length;

define_ioctl(HIDIOCGRDESCSIZE, { answer: uint32_codec });
define_ioctl(HIDIOCGRDESC, { argument: descriptor_codec, answer: descriptor_codec });
define_ioctl(HIDIOCGRAWINFO, { answer: struct_codec(HidrawDevinfo) });
define_ioctl(HIDIOCREVOKE, { argument: 'value' });

for (const command of [HIDIOCGRAWNAME, HIDIOCGRAWPHYS, HIDIOCGRAWUNIQ]) define_ioctl(command(0), { answer: string_codec, returns });
for (const command of [HIDIOCSFEATURE, HIDIOCSINPUT, HIDIOCSOUTPUT]) define_ioctl(command(0), { argument: bytes_codec });
for (const command of [HIDIOCGFEATURE, HIDIOCGINPUT, HIDIOCGOUTPUT])
	define_ioctl(command(0), { argument: bytes_codec, answer: bytes_codec, returns });
