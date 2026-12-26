// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The ALSA control, PCM and raw MIDI interfaces.
 * `size_t` and pointers are 4 bytes, `snd_pcm_uframes_t` is 8, and a `struct timespec` is 16.
 * @see `<linux>/include/uapi/sound/asound.h`
 */
import { withErrno } from 'kerium';
import { struct, types as t, union } from 'memium';
import { cstring, long, ulong } from './abi.js';
import type { GuestMemory, IoctlCodec } from './ioctl.js';
import { _IO, _IOR, _IOW, _IOWR, bytes_codec, define_ioctl, int32_codec, struct_codec } from './ioctl.js';

export const PROTOCOL_VERSION = (major: number, minor: number, subminor: number): number => (major << 16) | (minor << 8) | subminor;

export const CTL_VERSION = PROTOCOL_VERSION(2, 0, 10),
	PCM_VERSION = PROTOCOL_VERSION(2, 0, 18),
	RAWMIDI_VERSION = PROTOCOL_VERSION(2, 0, 5);

/** `struct snd_ctl_card_info` */
export class CtlCardInfo extends struct('snd_ctl_card_info', {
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

/** What a program can ask for more of than there is room for in {@link CtlCardInfo}, i.e. `SND_CTL_CARD_BTYPE_*` */
export enum CtlCardBytesType {
	Components = 1,
}

/** `struct snd_ctl_card_bytes` */
export class CtlCardBytes extends struct('snd_ctl_card_bytes', {
	type: t.uint32.$type<CtlCardBytesType>(),
	data_allocated: t.uint32,
	data_len: t.uint32,
	reserved: t.uint32,
	data: ulong,
}) {}

export enum CtlElemType {
	None = 0,
	Boolean = 1,
	Integer = 2,
	Enumerated = 3,
	Bytes = 4,
	Iec958 = 5,
	Integer64 = 6,
}

/** What an element is part of */
export enum CtlElemIface {
	Card = 0,
	Hwdep = 1,
	Mixer = 2,
	Pcm = 3,
	Rawmidi = 4,
	Timer = 5,
	Sequencer = 6,
}

export enum CtlElemAccess {
	Read = 1 << 0,
	Write = 1 << 1,
	Volatile = 1 << 2,
	TlvRead = 1 << 4,
	TlvWrite = 1 << 5,
	TlvCommand = 1 << 6,
	Inactive = 1 << 8,
	/** Only one file can write to it */
	Lock = 1 << 9,
	/** That file is the one that asks */
	Owner = 1 << 10,
}

/** `struct snd_ctl_elem_id` */
export class CtlElemId extends struct('snd_ctl_elem_id', {
	/** 0 when the rest says which element it is */
	numid: t.uint32,
	iface: t.int32.$type<CtlElemIface>(),
	device: t.uint32,
	subdevice: t.uint32,
	name: cstring(44),
	index: t.uint32,
}) {}

/** `struct snd_ctl_elem_info` */
export class CtlElemInfo extends struct('snd_ctl_elem_info', {
	id: CtlElemId,
	type: t.int32.$type<CtlElemType>(),
	access: t.uint32,
	/** How many values it has */
	count: t.uint32,
	owner: t.int32,
	value: union('snd_ctl_elem_info.value', {
		integer: struct('snd_ctl_elem_info.value.integer', { min: long, max: long, step: long }),
		reserved: t.uint8(128),
	}),
	reserved: t.uint8(64).align(1),
}) {}

/** `struct snd_ctl_elem_value` */
export class CtlElemValue extends struct('snd_ctl_elem_value', {
	id: CtlElemId,
	indirect: t.uint32,
	value: union('snd_ctl_elem_value.value', { integer: long(128), bytes: t.uint8(512) }),
	reserved: t.uint8(128).align(1),
}) {}

/** `struct snd_ctl_tlv`, which the data follows */
export class CtlTlv extends struct('snd_ctl_tlv', { numid: t.uint32, length: t.uint32 }) {}

/** What the first word of an element's extra data says it is */
export enum CtlTlvType {
	/** The lowest volume and the size of a step, in hundredths of a decibel */
	DbScale = 1,
}

/** Set along with the size of a step when the lowest value is silent, i.e. `TLV_DB_SCALE_MUTE` */
export const TLV_DB_SCALE_MUTE = 0x10000;

/** What happened to an element, i.e. `SNDRV_CTL_EVENT_MASK_*` */
export enum CtlEventMask {
	Value = 1 << 0,
	Info = 1 << 1,
	Add = 1 << 2,
	Tlv = 1 << 3,
}

/** `struct snd_ctl_event`, what reading a control device gives. The only type is `SNDRV_CTL_EVENT_ELEM`. */
export class CtlEvent extends struct('snd_ctl_event', { type: t.int32, mask: t.uint32, id: CtlElemId }) {}

/** `struct snd_ctl_elem_list` */
export class CtlElemList extends struct('snd_ctl_elem_list', {
	offset: t.uint32,
	space: t.uint32,
	used: t.uint32,
	count: t.uint32,
	pids: t.uint32,
	reserved: t.uint8(50).align(1),
}) {}

/** `CTL_POWER_D0`, the only power state */
export const CTL_POWER_D0 = 0;

export enum PcmStream {
	Playback = 0,
	Capture = 1,
}

export enum PcmClass {
	Generic = 0,
	Multi = 1,
	Modem = 2,
	Digitizer = 3,
}

/** How the samples are laid out, and how a program gets to them */
export enum PcmAccess {
	MMAP_INTERLEAVED = 0,
	MMAP_NONINTERLEAVED = 1,
	MMAP_COMPLEX = 2,
	RW_INTERLEAVED = 3,
	RW_NONINTERLEAVED = 4,
}

export enum PcmFormat {
	S8 = 0,
	U8 = 1,
	S16_LE = 2,
	S16_BE = 3,
	U16_LE = 4,
	U16_BE = 5,
	/** The low 3 bytes of 4 */
	S24_LE = 6,
	S24_BE = 7,
	U24_LE = 8,
	U24_BE = 9,
	S32_LE = 10,
	S32_BE = 11,
	U32_LE = 12,
	U32_BE = 13,
	FLOAT_LE = 14,
	FLOAT_BE = 15,
	FLOAT64_LE = 16,
	FLOAT64_BE = 17,
	IEC958_SUBFRAME_LE = 18,
	IEC958_SUBFRAME_BE = 19,
	MU_LAW = 20,
	A_LAW = 21,
	IMA_ADPCM = 22,
	MPEG = 23,
	GSM = 24,
	S20_LE = 25,
	S20_BE = 26,
	U20_LE = 27,
	U20_BE = 28,
	SPECIAL = 31,
	S24_3LE = 32,
	S24_3BE = 33,
	U24_3LE = 34,
	U24_3BE = 35,
	S20_3LE = 36,
	S20_3BE = 37,
	U20_3LE = 38,
	U20_3BE = 39,
	S18_3LE = 40,
	S18_3BE = 41,
	U18_3LE = 42,
	U18_3BE = 43,
	G723_24 = 44,
	G723_24_1B = 45,
	G723_40 = 46,
	G723_40_1B = 47,
	DSD_U8 = 48,
	DSD_U16_LE = 49,
	DSD_U32_LE = 50,
	DSD_U16_BE = 51,
	DSD_U32_BE = 52,
}

export enum PcmSubformat {
	STD = 0,
	MSBITS_MAX = 1,
	MSBITS_20 = 2,
	MSBITS_24 = 3,
}

/** What a PCM device can do */
export enum PcmInfoFlag {
	Mmap = 0x1,
	MmapValid = 0x2,
	Batch = 0x10,
	/** There is nothing to hear after the last sample, so it doesn't need silence behind it */
	PerfectDrain = 0x40,
	Interleaved = 0x100,
	Noninterleaved = 0x200,
	BlockTransfer = 0x10000,
	Resume = 0x40000,
	Pause = 0x80000,
	/** The pointers can't be mapped, so programs have to use `PcmIoctl.SyncPtr` */
	ExplicitSync = 0x10000000,
}

export enum PcmState {
	OPEN = 0,
	SETUP = 1,
	PREPARED = 2,
	RUNNING = 3,
	XRUN = 4,
	DRAINING = 5,
	PAUSED = 6,
	SUSPENDED = 7,
	DISCONNECTED = 8,
}

/** What part of a PCM device to map */
export enum PcmMmapOffset {
	Data = 0,
	StatusOld = 0x80000000,
	ControlOld = 0x81000000,
	StatusNew = 0x82000000,
	ControlNew = 0x83000000,
}

/** `struct snd_pcm_info` */
export class PcmInfo extends struct('snd_pcm_info', {
	device: t.uint32,
	subdevice: t.uint32,
	stream: t.int32.$type<PcmStream>(),
	card: t.int32,
	id: cstring(64),
	name: cstring(80),
	subname: cstring(32),
	dev_class: t.int32.$type<PcmClass>(),
	dev_subclass: t.int32,
	subdevices_count: t.uint32,
	subdevices_avail: t.uint32,
	pad1: t.uint8(16).align(1),
	reserved: t.uint8(64).align(1),
}) {}

/** The parameters of the hardware. Those up to `Subformat` are masks, and the rest are intervals. */
export enum PcmHwParam {
	Access = 0,
	Format = 1,
	Subformat = 2,
	SampleBits = 8,
	FrameBits = 9,
	Channels = 10,
	Rate = 11,
	/** In microseconds */
	PeriodTime = 12,
	/** In frames */
	PeriodSize = 13,
	PeriodBytes = 14,
	/** How many periods are in the buffer */
	Periods = 15,
	/** In microseconds */
	BufferTime = 16,
	/** In frames */
	BufferSize = 17,
	BufferBytes = 18,
	/** In microseconds */
	TickTime = 19,
}

/** How many words are in a `struct snd_mask` */
export const mask_words = 8;

/** What is special about a `struct snd_interval` */
export enum IntervalFlag {
	/** The minimum isn't part of it */
	OpenMin = 1 << 0,
	/** The maximum isn't part of it */
	OpenMax = 1 << 1,
	Integer = 1 << 2,
	Empty = 1 << 3,
}

/** `struct snd_pcm_hw_params` */
export class PcmHwParams extends struct('snd_pcm_hw_params', {
	flags: t.uint32,
	/** 3 of `struct snd_mask` */
	masks: t.uint32(3 * mask_words),
	mres: t.uint32(5 * mask_words),
	/** 12 of `struct snd_interval`, with a minimum, a maximum and a {@link IntervalFlag} each */
	intervals: t.uint32(12 * 3),
	ires: t.uint32(9 * 3),
	rmask: t.uint32,
	cmask: t.uint32,
	info: t.uint32,
	msbits: t.uint32,
	rate_num: t.uint32,
	rate_den: t.uint32,
	fifo_size: ulong,
	sync: t.uint8(16).align(1),
	reserved: t.uint8(48).align(1),
}) {}

/** Whether to keep track of when things happened */
export enum PcmTstampMode {
	NONE = 0,
	ENABLE = 1,
}

/** The clock that timestamps are from */
export enum PcmTstampType {
	GetTimeOfDay = 0,
	Monotonic = 1,
	MonotonicRaw = 2,
}

/** `struct snd_pcm_sw_params` */
export class PcmSwParams extends struct('snd_pcm_sw_params', {
	tstamp_mode: t.int32.$type<PcmTstampMode>(),
	period_step: t.uint32,
	sleep_min: t.uint32,
	avail_min: ulong,
	xfer_align: ulong,
	start_threshold: ulong,
	stop_threshold: ulong,
	silence_threshold: ulong,
	silence_size: ulong,
	boundary: ulong,
	proto: t.uint32,
	tstamp_type: t.uint32.$type<PcmTstampType>(),
	reserved: t.uint8(56).align(1),
}) {}

/** `struct snd_pcm_channel_info` */
export class PcmChannelInfo extends struct('snd_pcm_channel_info', {
	channel: t.uint32,
	/** What to map, in bytes */
	offset: long,
	/** Where the first sample is, in bits */
	first: t.uint32,
	/** How far apart samples are, in bits */
	step: t.uint32,
}) {}

/** What `audio_tstamp` is, i.e. `SNDRV_PCM_AUDIO_TSTAMP_TYPE_*` */
export enum PcmAudioTstampType {
	Compat = 0,
	Default = 1,
}

/** `struct snd_pcm_status` */
export class PcmStatus extends struct('snd_pcm_status', {
	state: t.int32.$type<PcmState>(),
	trigger_tstamp_sec: long,
	trigger_tstamp_nsec: long,
	tstamp_sec: long,
	tstamp_nsec: long,
	appl_ptr: ulong,
	hw_ptr: ulong,
	delay: long,
	avail: ulong,
	avail_max: ulong,
	overrange: ulong,
	suspended_state: t.int32.$type<PcmState>(),
	audio_tstamp_data: t.uint32,
	audio_tstamp_sec: long,
	audio_tstamp_nsec: long,
	driver_tstamp_sec: long,
	driver_tstamp_nsec: long,
	audio_tstamp_accuracy: t.uint32,
	reserved: t.uint8(20).align(1),
}) {}

/** What {@link PcmSyncPtr} is for. Without `Appl` or `AvailMin`, those are set instead of read. */
export enum PcmSyncPtrFlag {
	/** Find out where the hardware is first */
	Hwsync = 1 << 0,
	Appl = 1 << 1,
	AvailMin = 1 << 2,
}

/** `struct snd_pcm_sync_ptr`, with a `struct snd_pcm_mmap_status` and a `struct snd_pcm_mmap_control` in it */
export class PcmSyncPtr extends struct('snd_pcm_sync_ptr', {
	flags: t.uint32,
	state: t.int32.align(8).$type<PcmState>(),
	hw_ptr: ulong,
	tstamp_sec: long,
	tstamp_nsec: long,
	suspended_state: t.int32.$type<PcmState>(),
	audio_tstamp_sec: long,
	audio_tstamp_nsec: long,
	__status_pad: t.uint8(8).align(1),
	appl_ptr: ulong,
	avail_min: ulong,
	__control_pad: t.uint8(48).align(1),
}) {}

/** `struct snd_xferi` and `struct snd_xfern`, which only differ in what the pointer is to */
export class Xfer extends struct('snd_xfer', { result: long, buf: t.uint32, frames: ulong }) {}

/** What `PcmIoctl.WriteiFrames` and `PcmIoctl.ReadiFrames` take */
export interface PcmTransfer {
	frames: number;
	/** What to write, or where to read to. This can be longer than it has to be. Writing nothing writes silence. */
	data?: Uint8Array;
}

/** What `PcmIoctl.WritenFrames` and `PcmIoctl.ReadnFrames` take */
export interface PcmChannelTransfer {
	frames: number;
	/** The same as {@link PcmTransfer.data} for each channel. There can be more of these than there are channels. */
	channels: readonly (Uint8Array | undefined)[];
}

export enum RawmidiStream {
	Output = 0,
	Input = 1,
}

/** What a raw MIDI device can do */
export enum RawmidiInfoFlag {
	Output = 0x01,
	Input = 0x02,
	Duplex = 0x04,
}

/** `struct snd_rawmidi_info` */
export class RawmidiInfo extends struct('snd_rawmidi_info', {
	device: t.uint32,
	subdevice: t.uint32,
	stream: t.int32.$type<RawmidiStream>(),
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

/** How input is framed */
export enum RawmidiFraming {
	None = 0 << 0,
	Timestamp = 1 << 0,
}

/** The clock that timestamps are from */
export enum RawmidiClock {
	None = 0 << 3,
	RealTime = 1 << 3,
	Monotonic = 2 << 3,
	MonotonicRaw = 3 << 3,
}

export const RAWMIDI_MODE_FRAMING_MASK = 7 << 0,
	RAWMIDI_MODE_CLOCK_MASK = 7 << 3;

export const RAWMIDI_FRAMING_DATA_LENGTH = 16;

/** `struct snd_rawmidi_framing_tstamp`, what a read gives when input is framed */
export class RawmidiFramingTstamp extends struct('snd_rawmidi_framing_tstamp', {
	frame_type: t.uint8,
	/** How many bytes of `data` are used */
	length: t.uint8,
	reserved: t.uint8(2).align(1),
	tv_nsec: t.uint32,
	tv_sec: t.uint64,
	data: t.uint8(RAWMIDI_FRAMING_DATA_LENGTH).align(1),
}) {}

/** `struct snd_rawmidi_params` */
export class RawmidiParams extends struct('snd_rawmidi_params', {
	stream: t.int32.$type<RawmidiStream>(),
	buffer_size: t.uint32,
	avail_min: t.uint32,
	/** A bit field, of which only the lowest bit is used */
	no_active_sensing: t.uint32,
	mode: t.uint32,
	reserved: t.uint8(12).align(1),
}) {}

/** `struct snd_rawmidi_status` */
export class RawmidiStatus extends struct('snd_rawmidi_status', {
	stream: t.int32.$type<RawmidiStream>(),
	pad1: t.uint32,
	tstamp_sec: long,
	tstamp_nsec: long,
	avail: t.uint32,
	xruns: t.uint32,
	reserved: t.uint8(16).align(1),
}) {}

/** The sizes of structures that ioctls have the same names as */
const sizes = { PcmInfo: PcmInfo.size, RawmidiInfo: RawmidiInfo.size };

/** The ioctls of a control device */
export enum CtlIoctl {
	ProtocolVersion = _IOR('U', 0x00, 4),
	CardInfo = _IOR('U', 0x01, CtlCardInfo.size),
	CardBytes = _IOWR('U', 0x02, CtlCardBytes.size),
	ElementList = _IOWR('U', 0x10, CtlElemList.size),
	ElementInfo = _IOWR('U', 0x11, CtlElemInfo.size),
	ElementRead = _IOWR('U', 0x12, CtlElemValue.size),
	ElementWrite = _IOWR('U', 0x13, CtlElemValue.size),
	ElementLock = _IOW('U', 0x14, CtlElemId.size),
	ElementUnlock = _IOW('U', 0x15, CtlElemId.size),
	SubscribeEvents = _IOWR('U', 0x16, 4),
	TlvRead = _IOWR('U', 0x1a, CtlTlv.size),
	PcmNextDevice = _IOR('U', 0x30, 4),
	PcmInfo = _IOWR('U', 0x31, sizes.PcmInfo),
	PcmPreferSubdevice = _IOW('U', 0x32, 4),
	RawmidiNextDevice = _IOWR('U', 0x40, 4),
	RawmidiInfo = _IOWR('U', 0x41, sizes.RawmidiInfo),
	RawmidiPreferSubdevice = _IOW('U', 0x42, 4),
	PowerState = _IOR('U', 0xd1, 4),
}

/** The ioctls of a PCM device */
export enum PcmIoctl {
	ProtocolVersion = _IOR('A', 0x00, 4),
	Info = _IOR('A', 0x01, PcmInfo.size),
	Tstamp = _IOW('A', 0x02, 4),
	TstampType = _IOW('A', 0x03, 4),
	UserProtocolVersion = _IOW('A', 0x04, 4),
	HwRefine = _IOWR('A', 0x10, PcmHwParams.size),
	HwParams = _IOWR('A', 0x11, PcmHwParams.size),
	HwFree = _IO('A', 0x12),
	SwParams = _IOWR('A', 0x13, PcmSwParams.size),
	Status = _IOR('A', 0x20, PcmStatus.size),
	Delay = _IOR('A', 0x21, 8),
	Hwsync = _IO('A', 0x22),
	SyncPtr = _IOWR('A', 0x23, PcmSyncPtr.size),
	StatusExt = _IOWR('A', 0x24, PcmStatus.size),
	ChannelInfo = _IOR('A', 0x32, PcmChannelInfo.size),
	Prepare = _IO('A', 0x40),
	Reset = _IO('A', 0x41),
	Start = _IO('A', 0x42),
	Drop = _IO('A', 0x43),
	Drain = _IO('A', 0x44),
	Pause = _IOW('A', 0x45, 4),
	Rewind = _IOW('A', 0x46, 8),
	Resume = _IO('A', 0x47),
	Xrun = _IO('A', 0x48),
	Forward = _IOW('A', 0x49, 8),
	WriteiFrames = _IOW('A', 0x50, Xfer.size),
	ReadiFrames = _IOR('A', 0x51, Xfer.size),
	WritenFrames = _IOW('A', 0x52, Xfer.size),
	ReadnFrames = _IOR('A', 0x53, Xfer.size),
	Link = _IOW('A', 0x60, 4),
	Unlink = _IO('A', 0x61),
}

/** The ioctls of a raw MIDI device */
export enum RawmidiIoctl {
	ProtocolVersion = _IOR('W', 0x00, 4),
	Info = _IOR('W', 0x01, RawmidiInfo.size),
	UserProtocolVersion = _IOW('W', 0x02, 4),
	Parameters = _IOWR('W', 0x10, RawmidiParams.size),
	Status = _IOWR('W', 0x20, RawmidiStatus.size),
	Drop = _IOW('W', 0x30, 4),
	Drain = _IOW('W', 0x31, 4),
}

/** What `CtlIoctl.ElementList` answers with */
export interface CtlElements extends Pick<CtlElemList, 'offset' | 'space' | 'used' | 'count' | 'pids'> {
	ids: readonly CtlElemId[];
}

const elements_codec: IoctlCodec<CtlElements> = {
	size: CtlElemList.size,
	decode(bytes) {
		const { offset, space, used, count, pids } = struct_codec(CtlElemList).decode(bytes);
		const ids = Array.from({ length: used }, (_, i) => struct_codec(CtlElemId).decode(bytes.subarray(CtlElemList.size + i * CtlElemId.size)));
		return { offset, space, used, count, pids, ids };
	},
	encode({ ids, ...list }, into) {
		if (CtlElemList.size + ids.length * CtlElemId.size > into.byteLength) throw withErrno('ENOMEM');
		struct_codec(CtlElemList).encode(list, into);
		for (const [i, id] of ids.entries()) struct_codec(CtlElemId).encode(id, into.subarray(CtlElemList.size + i * CtlElemId.size));
		return CtlElemList.size + ids.length * CtlElemId.size;
	},
};

/** What `CtlIoctl.CardBytes` takes */
export interface CtlCardBytesRequest extends Pick<CtlCardBytes, 'type' | 'data_allocated'> {
	/** Whether to answer with the data and not only with how long it is */
	wants_data: boolean;
}

/** What `CtlIoctl.TlvRead` takes */
export type CtlTlvRequest = Pick<CtlTlv, 'numid' | 'length'>;

const long_codec: IoctlCodec<number> = {
	size: 8,
	decode: bytes => Number(new DataView(bytes.buffer, bytes.byteOffset, 8).getBigInt64(0, true)),
	encode(value, into) {
		new DataView(into.buffer, into.byteOffset, 8).setBigInt64(0, BigInt(value), true);
		return 8;
	},
};

/** The most channels a transfer that isn't interleaved can have */
const max_channels = 128;

const pointer_size = 4;

function bytes_of(structure: ArrayBufferView): Uint8Array {
	return new Uint8Array(structure.buffer, structure.byteOffset, structure.byteLength);
}

/** Where the memory a pointer is to is. Null pointers don't have any. */
function memory_at(pointer: number, memory: GuestMemory): Uint8Array | undefined {
	return pointer ? memory.view(pointer) : undefined;
}

function gather_transfer(pointer: number, memory: GuestMemory): PcmTransfer {
	const { buf, frames } = struct_codec(Xfer).decode(memory.read(pointer, Xfer.size));
	return { frames, data: memory_at(buf, memory) };
}

function gather_channels(pointer: number, memory: GuestMemory): PcmChannelTransfer {
	const { buf, frames } = struct_codec(Xfer).decode(memory.read(pointer, Xfer.size));
	const { buffer, byteOffset, byteLength } = memory.view(buf);
	const pointers = new DataView(buffer, byteOffset, Math.min(byteLength, max_channels * pointer_size));
	const count = Math.floor(pointers.byteLength / pointer_size);
	return { frames, channels: Array.from({ length: count }, (_, i) => memory_at(pointers.getUint32(i * pointer_size, true), memory)) };
}

const scatter_start = (pointer: number, answer: Uint8Array, memory: GuestMemory): void => memory.write(pointer, answer);

define_ioctl(CtlIoctl.ProtocolVersion, { answer: int32_codec });
define_ioctl(CtlIoctl.CardInfo, { answer: struct_codec(CtlCardInfo) });
define_ioctl<CtlCardBytesRequest, Uint8Array>(CtlIoctl.CardBytes, {
	answer: bytes_codec,
	pointers: {
		gather(pointer, memory): CtlCardBytesRequest {
			const { type, data_allocated, data } = struct_codec(CtlCardBytes).decode(memory.read(pointer, CtlCardBytes.size));
			return { type, data_allocated, wants_data: !!data && !!data_allocated };
		},
		scatter(pointer, answer, memory) {
			const request = struct_codec(CtlCardBytes).decode(memory.read(pointer, CtlCardBytes.size));
			if (request.data && request.data_allocated) memory.write(request.data, answer);
			memory.write(pointer, bytes_of(Object.assign(request, { data_len: answer.byteLength })));
		},
	},
});
define_ioctl(CtlIoctl.ElementList, {
	argument: struct_codec(CtlElemList),
	answer: elements_codec,
	pointers: {
		gather: (pointer, memory) => struct_codec(CtlElemList).decode(memory.read(pointer, CtlElemList.size)),
		scatter(pointer, answer, memory) {
			const list = struct_codec(CtlElemList).decode(memory.read(pointer, CtlElemList.size));
			const { used, count } = struct_codec(CtlElemList).decode(answer);
			if (used) memory.write(list.pids, answer.subarray(CtlElemList.size));
			memory.write(pointer, bytes_of(Object.assign(list, { used, count })));
		},
	},
});
define_ioctl(CtlIoctl.ElementInfo, { argument: struct_codec(CtlElemInfo), answer: struct_codec(CtlElemInfo) });
define_ioctl(CtlIoctl.ElementRead, { argument: struct_codec(CtlElemValue), answer: struct_codec(CtlElemValue) });
define_ioctl(CtlIoctl.ElementWrite, { argument: struct_codec(CtlElemValue), answer: struct_codec(CtlElemValue) });
define_ioctl(CtlIoctl.ElementLock, { argument: struct_codec(CtlElemId) });
define_ioctl(CtlIoctl.ElementUnlock, { argument: struct_codec(CtlElemId) });
define_ioctl<CtlTlvRequest, Uint8Array>(CtlIoctl.TlvRead, {
	answer: bytes_codec,
	pointers: {
		gather(pointer, memory): CtlTlvRequest {
			const { numid, length } = struct_codec(CtlTlv).decode(memory.read(pointer, CtlTlv.size));
			return { numid, length };
		},
		scatter: (pointer, answer, memory) => memory.write(pointer + CtlTlv.size, answer),
	},
});
define_ioctl(CtlIoctl.PcmNextDevice, { argument: int32_codec, answer: int32_codec });
define_ioctl(CtlIoctl.PcmInfo, { argument: struct_codec(PcmInfo), answer: struct_codec(PcmInfo) });
define_ioctl(CtlIoctl.PcmPreferSubdevice, { argument: int32_codec });
define_ioctl(CtlIoctl.PowerState, { answer: int32_codec });
define_ioctl(CtlIoctl.SubscribeEvents, { argument: int32_codec, answer: int32_codec });
define_ioctl(CtlIoctl.RawmidiNextDevice, { argument: int32_codec, answer: int32_codec });
define_ioctl(CtlIoctl.RawmidiInfo, { argument: struct_codec(RawmidiInfo), answer: struct_codec(RawmidiInfo) });
define_ioctl(CtlIoctl.RawmidiPreferSubdevice, { argument: int32_codec });

define_ioctl(RawmidiIoctl.ProtocolVersion, { answer: int32_codec });
define_ioctl(RawmidiIoctl.Info, { argument: struct_codec(RawmidiInfo), answer: struct_codec(RawmidiInfo) });
define_ioctl(RawmidiIoctl.UserProtocolVersion, { argument: int32_codec });
define_ioctl(RawmidiIoctl.Parameters, { argument: struct_codec(RawmidiParams) });
define_ioctl(RawmidiIoctl.Status, { argument: struct_codec(RawmidiStatus), answer: struct_codec(RawmidiStatus) });
define_ioctl(RawmidiIoctl.Drop, { argument: int32_codec });
define_ioctl(RawmidiIoctl.Drain, { argument: int32_codec });

define_ioctl(PcmIoctl.ProtocolVersion, { answer: int32_codec });
define_ioctl(PcmIoctl.Info, { answer: struct_codec(PcmInfo) });
define_ioctl(PcmIoctl.Tstamp, { argument: int32_codec });
define_ioctl(PcmIoctl.TstampType, { argument: int32_codec });
define_ioctl(PcmIoctl.UserProtocolVersion, { argument: int32_codec });
define_ioctl(PcmIoctl.HwRefine, { argument: struct_codec(PcmHwParams), answer: struct_codec(PcmHwParams) });
define_ioctl(PcmIoctl.HwParams, { argument: struct_codec(PcmHwParams), answer: struct_codec(PcmHwParams) });
define_ioctl(PcmIoctl.SwParams, { argument: struct_codec(PcmSwParams), answer: struct_codec(PcmSwParams) });
define_ioctl(PcmIoctl.Status, { answer: struct_codec(PcmStatus) });
define_ioctl(PcmIoctl.StatusExt, { argument: struct_codec(PcmStatus), answer: struct_codec(PcmStatus) });
define_ioctl(PcmIoctl.Delay, { answer: long_codec });
define_ioctl(PcmIoctl.SyncPtr, { argument: struct_codec(PcmSyncPtr), answer: struct_codec(PcmSyncPtr) });
define_ioctl(PcmIoctl.ChannelInfo, { argument: struct_codec(PcmChannelInfo), answer: struct_codec(PcmChannelInfo) });
define_ioctl(PcmIoctl.Pause, { argument: 'value' });
define_ioctl(PcmIoctl.Rewind, { argument: long_codec, answer: long_codec });
define_ioctl(PcmIoctl.Forward, { argument: long_codec, answer: long_codec });
define_ioctl(PcmIoctl.Link, { argument: 'value' });

for (const command of [PcmIoctl.WriteiFrames, PcmIoctl.ReadiFrames])
	define_ioctl<PcmTransfer, number>(command, { answer: long_codec, pointers: { gather: gather_transfer, scatter: scatter_start } });

for (const command of [PcmIoctl.WritenFrames, PcmIoctl.ReadnFrames])
	define_ioctl<PcmChannelTransfer, number>(command, { answer: long_codec, pointers: { gather: gather_channels, scatter: scatter_start } });
