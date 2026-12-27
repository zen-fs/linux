// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The ioctls of block devices. Only the ones that mean something without real hardware are here.
 * @see `<linux>/include/uapi/linux/fs.h`
 */
import type { IoctlCodec } from './ioctl.js';
import { _IOC_ANY_SIZE, define_ioctl, int32_codec, uint32_codec } from './ioctl.js';

export enum BlkIoctl {
	/** Make the device read only, or writable again */
	RoSet = 0x125d,
	/** Whether the device is read only */
	RoGet = 0x125e,
	/** How big the device is, in sectors of 512 bytes */
	GetSize = 0x1260,
	/** How big a logical sector is */
	SSzGet = 0x1268,
	/** The smallest size that is good for reading and writing, in bytes */
	IoMin = 0x1278,
	/** The best size for reading and writing in bytes, or 0 when there is none */
	IoOpt = 0x1279,
	/** How far the start of the device is from where a physical sector starts, in bytes */
	AlignOff = 0x127a,
	/** How big a physical sector is */
	PbSzGet = 0x127b,
	/** How big a block is */
	BSzGet = 0x80081270,
	/** How big the device is, in bytes */
	GetSize64 = 0x80081272,
	/** A number that no other disk has had */
	GetDiskSeq = 0x80081280,
}

const uint64_codec: IoctlCodec<number> = {
	size: 8,
	decode: bytes => Number(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0, true)),
	encode(value, into) {
		new DataView(into.buffer, into.byteOffset, into.byteLength).setBigUint64(0, BigInt(value), true);
		return 8;
	},
};

define_ioctl(BlkIoctl.RoSet, { argument: int32_codec });
define_ioctl(BlkIoctl.RoGet, { answer: int32_codec });
define_ioctl(BlkIoctl.GetSize, { answer: uint64_codec });
define_ioctl(BlkIoctl.SSzGet, { answer: int32_codec });
define_ioctl(BlkIoctl.IoMin, { answer: uint32_codec });
define_ioctl(BlkIoctl.IoOpt, { answer: uint32_codec });
define_ioctl(BlkIoctl.AlignOff, { answer: int32_codec });
define_ioctl(BlkIoctl.PbSzGet, { answer: uint32_codec });
define_ioctl(BlkIoctl.GetDiskSeq, { answer: uint64_codec });

// These have the size of a `size_t` in their number, which isn't what they fill
define_ioctl(_IOC_ANY_SIZE(BlkIoctl.BSzGet), { answer: int32_codec, size: 4 });
define_ioctl(_IOC_ANY_SIZE(BlkIoctl.GetSize64), { answer: uint64_codec, size: 8 });
