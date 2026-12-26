// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/include/uapi/linux/iio/buffer.h` and `events.h` */
import { _IOR, _IOWR, define_ioctl, int32_codec } from './ioctl.js';

/** The ioctls of an IIO device */
export enum IioIoctl {
	GetEventDescriptor = _IOR('i', 0x90, 4),
	GetBufferDescriptor = _IOWR('i', 0x91, 4),
}

define_ioctl(IioIoctl.GetEventDescriptor, { answer: int32_codec });
define_ioctl(IioIoctl.GetBufferDescriptor, { argument: int32_codec, answer: int32_codec });
