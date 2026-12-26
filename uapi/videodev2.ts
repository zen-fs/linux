// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Video for Linux, with 32-bit pointers and a 64-bit `long` like WALI programs have.
 * Only what video capture with a single plane needs is here.
 * @see `<linux>/include/uapi/linux/videodev2.h`
 */
import { withErrno } from 'kerium';
import { packed, struct, types as t } from 'memium';
import { pick } from 'utilium';
import { cstring, long, ulong } from './abi.js';
import type { GuestMemory, IoctlCodec } from './ioctl.js';
import { _IOR, _IOW, _IOWR, define_ioctl, int32_codec, struct_codec, uint32_codec } from './ioctl.js';

export const VIDEO_MAX_FRAME = 32;

/** A pixel format, i.e. `fourcc` */
export function fourcc(code: string): number {
	return [...code].reduce((format, character, i) => format + character.charCodeAt(0) * 2 ** (i * 8), 0);
}

/** `V4L2_PIX_FMT_*`, where the names of the ones with colors are the order of the bytes in memory */
export const PixelFormat = {
	Yuyv: fourcc('YUYV'),
	Nv12: fourcc('NV12'),
	Yuv420: fourcc('YU12'),
	Bgra: fourcc('AR24'),
	Bgrx: fourcc('XR24'),
	Rgba: fourcc('AB24'),
	Rgbx: fourcc('XB24'),
} as const;

export enum BufferType {
	VideoCapture = 1,
	VideoOutput = 2,
}

export enum Field {
	Any = 0,
	None = 1,
}

export enum Memory {
	Mmap = 1,
	UserPointer = 2,
	Overlay = 3,
	DmaBuffer = 4,
}

export enum Colorspace {
	Default = 0,
	Srgb = 8,
}

export enum Priority {
	Unset = 0,
	Background = 1,
	Interactive = 2,
	Record = 3,
}

export enum Capability {
	VideoCapture = 0x00000001,
	ExtendedPixelFormat = 0x00200000,
	ReadWrite = 0x01000000,
	Streaming = 0x04000000,
	DeviceCapabilities = 0x80000000,
}

/** `struct v4l2_capability` */
export class CapabilityInfo extends struct('v4l2_capability', {
	driver: cstring(16),
	card: cstring(32),
	bus_info: cstring(32),
	version: t.uint32,
	capabilities: t.uint32,
	device_caps: t.uint32,
	reserved: t.uint32(3),
}) {}

/** `struct v4l2_fmtdesc` */
export class FormatDescription extends struct('v4l2_fmtdesc', {
	index: t.uint32,
	type: t.uint32.$type<BufferType>(),
	flags: t.uint32,
	description: cstring(32),
	pixelformat: t.uint32,
	mbus_code: t.uint32,
	reserved: t.uint32(3),
}) {}

export const PIX_FMT_PRIV_MAGIC = 0xfeedcafe;

/** A `struct v4l2_format` with a `struct v4l2_pix_format` in it */
const format_fields = {
	type: t.uint32.$type<BufferType>(),
	width: t.uint32,
	height: t.uint32,
	pixelformat: t.uint32,
	field: t.uint32.$type<Field>(),
	bytesperline: t.uint32,
	sizeimage: t.uint32,
	colorspace: t.uint32.$type<Colorspace>(),
	priv: t.uint32,
	format_flags: t.uint32,
	ycbcr_enc: t.uint32,
	quantization: t.uint32,
	xfer_func: t.uint32,
	__raw_data: t.uint8(152),
};

/** `struct v4l2_format`, for video capture */
export class Format extends struct('v4l2_format', format_fields) {}

export enum FrameSizeType {
	Discrete = 1,
	Continuous = 2,
	Stepwise = 3,
}

/** `struct v4l2_frmsizeenum`, for discrete sizes */
export class FrameSize extends struct('v4l2_frmsizeenum', {
	index: t.uint32,
	pixel_format: t.uint32,
	type: t.uint32.$type<FrameSizeType>(),
	width: t.uint32,
	height: t.uint32,
	__stepwise: t.uint32(4),
	reserved: t.uint32(2),
}) {}

export enum FrameIntervalType {
	Discrete = 1,
	Continuous = 2,
	Stepwise = 3,
}

/** `struct v4l2_frmivalenum`, for discrete intervals in seconds */
export class FrameInterval extends struct('v4l2_frmivalenum', {
	index: t.uint32,
	pixel_format: t.uint32,
	width: t.uint32,
	height: t.uint32,
	type: t.uint32.$type<FrameIntervalType>(),
	numerator: t.uint32,
	denominator: t.uint32,
	__stepwise: t.uint32(4),
	reserved: t.uint32(2),
}) {}

/** The time each frame takes can be set, i.e. `CAP_TIMEPERFRAME` */
export const CAP_TIMEPERFRAME = 0x1000;

/** A `struct v4l2_streamparm` with a `struct v4l2_captureparm` in it */
export class StreamParameters extends struct('v4l2_streamparm', {
	type: t.uint32.$type<BufferType>(),
	capability: t.uint32,
	capturemode: t.uint32,
	/** With `denominator`, how long a frame takes in seconds */
	numerator: t.uint32,
	denominator: t.uint32,
	extendedmode: t.uint32,
	readbuffers: t.uint32,
	reserved: t.uint32(4),
	__raw_data: t.uint8(160),
}) {}

export enum InputType {
	Tuner = 1,
	Camera = 2,
	Touch = 3,
}

/** `struct v4l2_input` */
export class Input extends struct('v4l2_input', {
	index: t.uint32,
	name: cstring(32),
	type: t.uint32.$type<InputType>(),
	audioset: t.uint32,
	tuner: t.uint32,
	std: t.uint64,
	status: t.uint32,
	capabilities: t.uint32,
	reserved: t.uint32(3),
}) {}

export enum BufferCapability {
	Mmap = 1 << 0,
	UserPointer = 1 << 1,
	OrphanedBuffers = 1 << 4,
	MaxBuffers = 1 << 7,
}

/** `struct v4l2_requestbuffers` */
export class RequestBuffers extends struct('v4l2_requestbuffers', {
	count: t.uint32,
	type: t.uint32.$type<BufferType>(),
	memory: t.uint32.$type<Memory>(),
	capabilities: t.uint32,
	flags: t.uint8,
	reserved: t.uint8(3),
}) {}

/** `struct v4l2_create_buffers` */
export class CreateBuffers extends struct('v4l2_create_buffers', {
	index: t.uint32,
	count: t.uint32,
	memory: t.uint32.$type<Memory>(),
	...format_fields,
	capabilities: t.uint32,
	flags: t.uint32,
	max_num_buffers: t.uint32,
	reserved: t.uint32(5),
}) {}

export enum BufferFlag {
	Mapped = 0x00000001,
	Queued = 0x00000002,
	Done = 0x00000004,
	Error = 0x00000040,
	Prepared = 0x00000400,
	TimestampMonotonic = 0x00002000,
}

/** `struct v4l2_buffer` */
export class Buffer extends struct('v4l2_buffer', {
	index: t.uint32,
	type: t.uint32.$type<BufferType>(),
	bytesused: t.uint32,
	flags: t.uint32,
	field: t.uint32.$type<Field>(),
	/** With `usec`, when the frame was captured, on the monotonic clock */
	sec: long,
	usec: long,
	timecode: t.uint32(4),
	sequence: t.uint32,
	memory: t.uint32.$type<Memory>(),
	/** What to pass to `mmap`, or the address of the buffer for `Memory.UserPointer` */
	m: ulong,
	length: t.uint32,
	reserved2: t.uint32,
	request_fd: t.int32,
}) {}

/** What `VIDIOC_QBUF` takes */
export interface QueuedBuffer extends Pick<Buffer, 'index' | 'type' | 'memory'>, Partial<Pick<Buffer, 'm' | 'length'>> {
	/**
	 * The buffer itself, for `Memory.UserPointer`. It is used until it is dequeued, so it has to be shared with the program.
	 * There is none when the program doesn't have that memory.
	 */
	data?: Uint8Array;
}

/** `struct v4l2_control` */
export class Control extends struct('v4l2_control', { id: t.uint32, value: t.int32 }) {}

export enum ControlType {
	Integer = 1,
	Boolean = 2,
	Menu = 3,
	Button = 4,
	Integer64 = 5,
	Class = 6,
}

export enum ControlFlag {
	Disabled = 0x0001,
	Grabbed = 0x0002,
	ReadOnly = 0x0004,
	Update = 0x0008,
	Inactive = 0x0010,
	Slider = 0x0020,
	WriteOnly = 0x0040,
	Volatile = 0x0080,
	NextCompound = 0x40000000,
	NextControl = 0x80000000,
}

export const CTRL_ID_MASK = 0x0fffffff;

/** The class of a control, i.e. `V4L2_CTRL_ID2WHICH` */
export function control_class(id: number): number {
	return id & 0x0fff0000;
}

/** The classes of controls, as the control that stands for each of them */
export enum ControlClass {
	User = 0x00980001,
	Camera = 0x009a0001,
}

/** `V4L2_CID_*` */
export enum ControlId {
	Brightness = 0x00980900,
	Contrast = 0x00980901,
	Saturation = 0x00980902,
	AutoWhiteBalance = 0x0098090c,
	WhiteBalanceTemperature = 0x0098091a,
	Sharpness = 0x0098091b,
	ExposureAuto = 0x009a0901,
	ExposureAbsolute = 0x009a0902,
	PanAbsolute = 0x009a0908,
	TiltAbsolute = 0x009a0909,
	FocusAbsolute = 0x009a090a,
	FocusAuto = 0x009a090c,
	ZoomAbsolute = 0x009a090d,
}

/** The values of {@link ControlId.ExposureAuto} */
export enum ExposureAuto {
	Auto = 0,
	Manual = 1,
	ShutterPriority = 2,
	AperturePriority = 3,
}

/** `struct v4l2_queryctrl` */
export class QueryControl extends struct('v4l2_queryctrl', {
	id: t.uint32,
	type: t.uint32.$type<ControlType>(),
	name: cstring(32),
	minimum: t.int32,
	maximum: t.int32,
	step: t.int32,
	default_value: t.int32,
	flags: t.uint32,
	reserved: t.uint32(2),
}) {}

/** `struct v4l2_query_ext_ctrl` */
export class QueryExtendedControl extends struct('v4l2_query_ext_ctrl', {
	id: t.uint32,
	type: t.uint32.$type<ControlType>(),
	name: cstring(32),
	minimum: long,
	maximum: long,
	step: ulong,
	default_value: long,
	flags: t.uint32,
	elem_size: t.uint32,
	elems: t.uint32,
	nr_of_dims: t.uint32,
	dims: t.uint32(4),
	reserved: t.uint32(32),
}) {}

/** `struct v4l2_querymenu`, for menus with names */
export class QueryMenu extends struct(
	'v4l2_querymenu',
	{
		id: t.uint32,
		index: t.uint32,
		name: cstring(32),
		reserved: t.uint32,
	},
	packed
) {}

/** Values of `which` that aren't a class of controls, i.e. `V4L2_CTRL_WHICH_*` */
export enum ControlWhich {
	Current = 0,
	Default = 0x0f000000,
	Request = 0x0f010000,
	Minimum = 0x0f020000,
	Maximum = 0x0f030000,
}

export const CID_MAX_CTRLS = 1024;

/** `struct v4l2_ext_controls` */
export class ExtendedControlsAbi extends struct('v4l2_ext_controls', {
	which: t.uint32,
	count: t.uint32,
	error_idx: t.uint32,
	request_fd: t.int32,
	reserved: t.uint32,
	controls: t.uint32,
}) {}

/** `struct v4l2_ext_control`, for controls that are 32-bit numbers */
export class ExtendedControlAbi extends struct(
	'v4l2_ext_control',
	{
		id: t.uint32,
		size: t.uint32,
		reserved2: t.uint32,
		value: t.int32,
		__value_high: t.int32,
	},
	packed
) {}

/** What the `*_EXT_CTRLS` ioctls take, and answer with even when they fail */
export interface ExtendedControls {
	/** A class of controls, or one of {@link ControlWhich} */
	which: number;
	/** Which control was wrong, or how many there are if nothing was changed */
	error_idx?: number;
	controls: { id: number; value: number }[];
}

export enum EventType {
	All = 0,
	Control = 3,
}

export enum EventControlChange {
	Value = 1 << 0,
	Flags = 1 << 1,
	Range = 1 << 2,
}

/** A `struct v4l2_event` with a `struct v4l2_event_ctrl` in it */
export class Event extends struct('v4l2_event', {
	type: t.uint32.$type<EventType>(),
	__pad: t.uint32,
	changes: t.uint32,
	control_type: t.uint32.$type<ControlType>(),
	value: long,
	flags: t.uint32,
	minimum: t.int32,
	maximum: t.int32,
	step: t.int32,
	default_value: t.int32,
	__data: t.uint8(28),
	pending: t.uint32,
	sequence: t.uint32,
	/** With `nsec`, when it happened, on the monotonic clock */
	sec: long,
	nsec: long,
	id: t.uint32,
	reserved: t.uint32(8),
}) {}

export enum EventSubscriptionFlag {
	SendInitial = 1 << 0,
	AllowFeedback = 1 << 1,
}

/** The sizes of structures that ioctls have the same names as */
const sizes = {
	RequestBuffers: RequestBuffers.size,
	QueryControl: QueryControl.size,
	QueryMenu: QueryMenu.size,
	CreateBuffers: CreateBuffers.size,
	QueryExtendedControl: QueryExtendedControl.size,
};

/** `struct v4l2_event_subscription` */
export class EventSubscription extends struct('v4l2_event_subscription', {
	type: t.uint32.$type<EventType>(),
	id: t.uint32,
	flags: t.uint32,
	reserved: t.uint32(5),
}) {}

export enum Ioctl {
	QueryCapabilities = _IOR('V', 0, CapabilityInfo.size),
	EnumerateFormats = _IOWR('V', 2, FormatDescription.size),
	GetFormat = _IOWR('V', 4, Format.size),
	SetFormat = _IOWR('V', 5, Format.size),
	RequestBuffers = _IOWR('V', 8, sizes.RequestBuffers),
	QueryBuffer = _IOWR('V', 9, Buffer.size),
	QueueBuffer = _IOWR('V', 15, Buffer.size),
	DequeueBuffer = _IOWR('V', 17, Buffer.size),
	StreamOn = _IOW('V', 18, 4),
	StreamOff = _IOW('V', 19, 4),
	GetParameters = _IOWR('V', 21, StreamParameters.size),
	SetParameters = _IOWR('V', 22, StreamParameters.size),
	EnumerateInputs = _IOWR('V', 26, Input.size),
	GetControl = _IOWR('V', 27, Control.size),
	SetControl = _IOWR('V', 28, Control.size),
	QueryControl = _IOWR('V', 36, sizes.QueryControl),
	QueryMenu = _IOWR('V', 37, sizes.QueryMenu),
	GetInput = _IOR('V', 38, 4),
	SetInput = _IOWR('V', 39, 4),
	TryFormat = _IOWR('V', 64, Format.size),
	GetPriority = _IOR('V', 67, 4),
	SetPriority = _IOW('V', 68, 4),
	GetExtendedControls = _IOWR('V', 71, ExtendedControlsAbi.size),
	SetExtendedControls = _IOWR('V', 72, ExtendedControlsAbi.size),
	TryExtendedControls = _IOWR('V', 73, ExtendedControlsAbi.size),
	EnumerateFrameSizes = _IOWR('V', 74, FrameSize.size),
	EnumerateFrameIntervals = _IOWR('V', 75, FrameInterval.size),
	DequeueEvent = _IOR('V', 89, Event.size),
	SubscribeEvent = _IOW('V', 90, EventSubscription.size),
	UnsubscribeEvent = _IOW('V', 91, EventSubscription.size),
	CreateBuffers = _IOWR('V', 92, sizes.CreateBuffers),
	QueryExtendedControl = _IOWR('V', 103, sizes.QueryExtendedControl),
}

/** The list of controls right after the structure that has a pointer to it */
const extended_controls_codec: IoctlCodec<ExtendedControls> = {
	size: ExtendedControlsAbi.size,
	decode(bytes) {
		const { which, count, error_idx } = struct_codec(ExtendedControlsAbi).decode(bytes);
		const controls = Array.from({ length: count }, (_, i) => {
			const at = ExtendedControlsAbi.size + i * ExtendedControlAbi.size;
			return pick(struct_codec(ExtendedControlAbi).decode(bytes.subarray(at)), 'id', 'value');
		});
		return { which, error_idx, controls };
	},
	encode({ which, error_idx, controls }, into) {
		const size = ExtendedControlsAbi.size + controls.length * ExtendedControlAbi.size;
		if (size > into.byteLength) throw withErrno('ENOMEM');
		struct_codec(ExtendedControlsAbi).encode({ which, error_idx, count: controls.length }, into);
		for (const [i, control] of controls.entries())
			struct_codec(ExtendedControlAbi).encode(control, into.subarray(ExtendedControlsAbi.size + i * ExtendedControlAbi.size));
		return size;
	},
};

function read_extended_controls(pointer: number, memory: GuestMemory): ExtendedControlsAbi {
	const header = struct_codec(ExtendedControlsAbi).decode(memory.read(pointer, ExtendedControlsAbi.size));
	if (header.count > CID_MAX_CTRLS) throw withErrno('EINVAL');
	if (header.count && !header.controls) throw withErrno('EFAULT');
	return header;
}

function gather_extended_controls(pointer: number, memory: GuestMemory): ExtendedControls {
	const { which, count, controls } = read_extended_controls(pointer, memory);
	return {
		which,
		controls: Array.from({ length: count }, (_, i) => {
			const control = memory.read(controls + i * ExtendedControlAbi.size, ExtendedControlAbi.size);
			return pick(struct_codec(ExtendedControlAbi).decode(control), 'id', 'value');
		}),
	};
}

function scatter_extended_controls(pointer: number, answer: Uint8Array, memory: GuestMemory): void {
	const { controls } = read_extended_controls(pointer, memory);
	const list = answer.subarray(ExtendedControlsAbi.size);
	if (list.byteLength) memory.write(controls, list);
	const header = answer.slice(0, ExtendedControlsAbi.size);
	new ExtendedControlsAbi(header.buffer, header.byteOffset).controls = controls;
	memory.write(pointer, header);
}

function gather_buffer(pointer: number, memory: GuestMemory): QueuedBuffer {
	const buffer: QueuedBuffer = pick(struct_codec(Buffer).decode(memory.read(pointer, Buffer.size)), 'index', 'type', 'memory', 'm', 'length');
	if (buffer.memory != Memory.UserPointer || !buffer.m) return buffer;

	try {
		buffer.data = memory.range(buffer.m, buffer.length!);
	} catch {
		// Which error comes first is up to the driver
	}
	return buffer;
}

define_ioctl(Ioctl.QueryCapabilities, { answer: struct_codec(CapabilityInfo) });
define_ioctl(Ioctl.EnumerateFormats, { argument: struct_codec(FormatDescription), answer: struct_codec(FormatDescription) });
define_ioctl(Ioctl.GetFormat, { argument: struct_codec(Format), answer: struct_codec(Format) });
define_ioctl(Ioctl.SetFormat, { argument: struct_codec(Format), answer: struct_codec(Format) });
define_ioctl(Ioctl.TryFormat, { argument: struct_codec(Format), answer: struct_codec(Format) });
define_ioctl(Ioctl.EnumerateFrameSizes, { argument: struct_codec(FrameSize), answer: struct_codec(FrameSize) });
define_ioctl(Ioctl.EnumerateFrameIntervals, { argument: struct_codec(FrameInterval), answer: struct_codec(FrameInterval) });
define_ioctl(Ioctl.GetParameters, { argument: struct_codec(StreamParameters), answer: struct_codec(StreamParameters) });
define_ioctl(Ioctl.SetParameters, { argument: struct_codec(StreamParameters), answer: struct_codec(StreamParameters) });
define_ioctl(Ioctl.EnumerateInputs, { argument: struct_codec(Input), answer: struct_codec(Input) });
define_ioctl(Ioctl.GetInput, { answer: uint32_codec });
define_ioctl(Ioctl.SetInput, { argument: uint32_codec, answer: uint32_codec });
define_ioctl(Ioctl.GetPriority, { answer: uint32_codec });
define_ioctl(Ioctl.SetPriority, { argument: uint32_codec });

define_ioctl(Ioctl.RequestBuffers, { argument: struct_codec(RequestBuffers), answer: struct_codec(RequestBuffers) });
define_ioctl(Ioctl.CreateBuffers, { argument: struct_codec(CreateBuffers), answer: struct_codec(CreateBuffers) });
define_ioctl(Ioctl.QueryBuffer, { argument: struct_codec(Buffer), answer: struct_codec(Buffer) });
define_ioctl(Ioctl.QueueBuffer, {
	argument: struct_codec(Buffer),
	answer: struct_codec(Buffer),
	pointers: { gather: gather_buffer, scatter: (pointer, answer, memory) => memory.write(pointer, answer) },
});
define_ioctl(Ioctl.DequeueBuffer, { argument: struct_codec(Buffer), answer: struct_codec(Buffer) });
define_ioctl(Ioctl.StreamOn, { argument: int32_codec });
define_ioctl(Ioctl.StreamOff, { argument: int32_codec });

define_ioctl(Ioctl.QueryControl, { argument: struct_codec(QueryControl), answer: struct_codec(QueryControl) });
define_ioctl(Ioctl.QueryExtendedControl, {
	argument: struct_codec(QueryExtendedControl),
	answer: struct_codec(QueryExtendedControl),
});
define_ioctl(Ioctl.QueryMenu, { argument: struct_codec(QueryMenu), answer: struct_codec(QueryMenu) });
define_ioctl(Ioctl.GetControl, { argument: struct_codec(Control), answer: struct_codec(Control) });
define_ioctl(Ioctl.SetControl, { argument: struct_codec(Control), answer: struct_codec(Control) });

for (const command of [Ioctl.GetExtendedControls, Ioctl.SetExtendedControls, Ioctl.TryExtendedControls])
	define_ioctl(command, {
		argument: extended_controls_codec,
		answer: extended_controls_codec,
		pointers: { gather: gather_extended_controls, scatter: scatter_extended_controls },
	});

define_ioctl(Ioctl.SubscribeEvent, { argument: struct_codec(EventSubscription) });
define_ioctl(Ioctl.UnsubscribeEvent, { argument: struct_codec(EventSubscription) });
define_ioctl(Ioctl.DequeueEvent, { answer: struct_codec(Event) });
