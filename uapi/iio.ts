// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/include/uapi/linux/iio/buffer.h` and `events.h` */
import { _IOR, _IOWR, define_ioctl, int32_codec } from './ioctl.js';

export const IIO_GET_EVENT_FD_IOCTL = _IOR('i', 0x90, 4),
	IIO_BUFFER_GET_FD_IOCTL = _IOWR('i', 0x91, 4);

define_ioctl(IIO_GET_EVENT_FD_IOCTL, { answer: int32_codec });
define_ioctl(IIO_BUFFER_GET_FD_IOCTL, { argument: int32_codec, answer: int32_codec });
