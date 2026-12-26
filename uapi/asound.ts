// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The ALSA control and raw MIDI interfaces.
 * `size_t` and pointers are 4 bytes, and a `struct timespec` is 16.
 * @see `<linux>/include/uapi/sound/asound.h`
 */
import { struct, types as t } from 'memium';
import { cstring, long } from './abi.js';
import { _IOR, _IOW, _IOWR, define_ioctl, int32_codec, struct_codec } from './ioctl.js';

export const SNDRV_PROTOCOL_VERSION = (major: number, minor: number, subminor: number): number => (major << 16) | (minor << 8) | subminor;

export const SNDRV_CTL_VERSION = SNDRV_PROTOCOL_VERSION(2, 0, 10),
	SNDRV_RAWMIDI_VERSION = SNDRV_PROTOCOL_VERSION(2, 0, 5);

/** `struct snd_ctl_card_info` */
export class SndCtlCardInfo extends struct('snd_ctl_card_info', {
	card: t.int32,
	pad: t.int32,
	id: cstring(16),
	driver: cstring(16),
	name: cstring(32),
	longname: cstring(80),
	reserved: t.uint8(16).align(1),
	mixername: cstring(80),
	components: cstring(128),
}) {}

/** `struct snd_ctl_elem_list` */
export class SndCtlElemList extends struct('snd_ctl_elem_list', {
	offset: t.uint32,
	space: t.uint32,
	used: t.uint32,
	count: t.uint32,
	pids: t.uint32,
	reserved: t.uint8(50).align(1),
}) {}

/** How big a `struct snd_ctl_event` is, in bytes */
export const sndCtlEventSize = 72;

export enum SndRawmidiStream {
	Output = 0,
	Input = 1,
}

export const SNDRV_RAWMIDI_INFO_OUTPUT = 0x01,
	SNDRV_RAWMIDI_INFO_INPUT = 0x02,
	SNDRV_RAWMIDI_INFO_DUPLEX = 0x04;

/** `struct snd_rawmidi_info` */
export class SndRawmidiInfo extends struct('snd_rawmidi_info', {
	device: t.uint32,
	subdevice: t.uint32,
	stream: t.int32,
	card: t.int32,
	flags: t.uint32,
	id: cstring(64),
	name: cstring(80),
	subname: cstring(32),
	subdevices_count: t.uint32,
	subdevices_avail: t.uint32,
	tied_device: t.int32,
	reserved: t.uint8(60).align(1),
}) {}

export const SNDRV_RAWMIDI_MODE_FRAMING_MASK = 7 << 0,
	SNDRV_RAWMIDI_MODE_FRAMING_NONE = 0 << 0,
	SNDRV_RAWMIDI_MODE_FRAMING_TSTAMP = 1 << 0,
	SNDRV_RAWMIDI_MODE_CLOCK_MASK = 7 << 3,
	SNDRV_RAWMIDI_MODE_CLOCK_NONE = 0 << 3,
	SNDRV_RAWMIDI_MODE_CLOCK_REALTIME = 1 << 3,
	SNDRV_RAWMIDI_MODE_CLOCK_MONOTONIC = 2 << 3,
	SNDRV_RAWMIDI_MODE_CLOCK_MONOTONIC_RAW = 3 << 3;

export const SNDRV_RAWMIDI_FRAMING_DATA_LENGTH = 16;

/** `struct snd_rawmidi_framing_tstamp`, what a read gives when input is framed */
export class SndRawmidiFramingTstamp extends struct('snd_rawmidi_framing_tstamp', {
	frame_type: t.uint8,
	/** How many bytes of `data` are used */
	length: t.uint8,
	reserved: t.uint8(2).align(1),
	tv_nsec: t.uint32,
	tv_sec: t.uint64,
	data: t.uint8(SNDRV_RAWMIDI_FRAMING_DATA_LENGTH).align(1),
}) {}

/** `struct snd_rawmidi_params` */
export class SndRawmidiParams extends struct('snd_rawmidi_params', {
	stream: t.int32,
	buffer_size: t.uint32,
	avail_min: t.uint32,
	/** A bit field, of which only the lowest bit is used */
	no_active_sensing: t.uint32,
	mode: t.uint32,
	reserved: t.uint8(12).align(1),
}) {}

/** `struct snd_rawmidi_status` */
export class SndRawmidiStatus extends struct('snd_rawmidi_status', {
	stream: t.int32,
	pad1: t.uint32,
	tstamp_sec: long,
	tstamp_nsec: long,
	avail: t.uint32,
	xruns: t.uint32,
	reserved: t.uint8(16).align(1),
}) {}

export const SNDRV_CTL_IOCTL_PVERSION = _IOR('U', 0x00, 4),
	SNDRV_CTL_IOCTL_CARD_INFO = _IOR('U', 0x01, SndCtlCardInfo.size),
	SNDRV_CTL_IOCTL_ELEM_LIST = _IOWR('U', 0x10, SndCtlElemList.size),
	SNDRV_CTL_IOCTL_SUBSCRIBE_EVENTS = _IOWR('U', 0x16, 4),
	SNDRV_CTL_IOCTL_RAWMIDI_NEXT_DEVICE = _IOWR('U', 0x40, 4),
	SNDRV_CTL_IOCTL_RAWMIDI_INFO = _IOWR('U', 0x41, SndRawmidiInfo.size),
	SNDRV_CTL_IOCTL_RAWMIDI_PREFER_SUBDEVICE = _IOW('U', 0x42, 4);

export const SNDRV_RAWMIDI_IOCTL_PVERSION = _IOR('W', 0x00, 4),
	SNDRV_RAWMIDI_IOCTL_INFO = _IOR('W', 0x01, SndRawmidiInfo.size),
	SNDRV_RAWMIDI_IOCTL_USER_PVERSION = _IOW('W', 0x02, 4),
	SNDRV_RAWMIDI_IOCTL_PARAMS = _IOWR('W', 0x10, SndRawmidiParams.size),
	SNDRV_RAWMIDI_IOCTL_STATUS = _IOWR('W', 0x20, SndRawmidiStatus.size),
	SNDRV_RAWMIDI_IOCTL_DROP = _IOW('W', 0x30, 4),
	SNDRV_RAWMIDI_IOCTL_DRAIN = _IOW('W', 0x31, 4);

define_ioctl(SNDRV_CTL_IOCTL_PVERSION, { answer: int32_codec });
define_ioctl(SNDRV_CTL_IOCTL_CARD_INFO, { answer: struct_codec(SndCtlCardInfo) });
define_ioctl(SNDRV_CTL_IOCTL_ELEM_LIST, { argument: struct_codec(SndCtlElemList), answer: struct_codec(SndCtlElemList) });
define_ioctl(SNDRV_CTL_IOCTL_SUBSCRIBE_EVENTS, { argument: int32_codec, answer: int32_codec });
define_ioctl(SNDRV_CTL_IOCTL_RAWMIDI_NEXT_DEVICE, { argument: int32_codec, answer: int32_codec });
define_ioctl(SNDRV_CTL_IOCTL_RAWMIDI_INFO, { argument: struct_codec(SndRawmidiInfo), answer: struct_codec(SndRawmidiInfo) });
define_ioctl(SNDRV_CTL_IOCTL_RAWMIDI_PREFER_SUBDEVICE, { argument: int32_codec });

define_ioctl(SNDRV_RAWMIDI_IOCTL_PVERSION, { answer: int32_codec });
define_ioctl(SNDRV_RAWMIDI_IOCTL_INFO, { argument: struct_codec(SndRawmidiInfo), answer: struct_codec(SndRawmidiInfo) });
define_ioctl(SNDRV_RAWMIDI_IOCTL_USER_PVERSION, { argument: int32_codec });
define_ioctl(SNDRV_RAWMIDI_IOCTL_PARAMS, { argument: struct_codec(SndRawmidiParams) });
define_ioctl(SNDRV_RAWMIDI_IOCTL_STATUS, { argument: struct_codec(SndRawmidiStatus), answer: struct_codec(SndRawmidiStatus) });
define_ioctl(SNDRV_RAWMIDI_IOCTL_DROP, { argument: int32_codec });
define_ioctl(SNDRV_RAWMIDI_IOCTL_DRAIN, { argument: int32_codec });
