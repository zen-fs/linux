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

/** A pixel format, i.e. `v4l2_fourcc` */
export function v4l2_fourcc(code: string): number {
	return [...code].reduce((format, character, i) => format + character.charCodeAt(0) * 2 ** (i * 8), 0);
}

/** `V4L2_PIX_FMT_*`, where the names of the ones with colors are the order of the bytes in memory */
export const V4l2PixelFormat = {
	Yuyv: v4l2_fourcc('YUYV'),
	Nv12: v4l2_fourcc('NV12'),
	Yuv420: v4l2_fourcc('YU12'),
	Bgra: v4l2_fourcc('AR24'),
	Bgrx: v4l2_fourcc('XR24'),
	Rgba: v4l2_fourcc('AB24'),
	Rgbx: v4l2_fourcc('XB24'),
} as const;

export enum V4l2BufferType {
	VideoCapture = 1,
	VideoOutput = 2,
}

export enum V4l2Field {
	Any = 0,
	None = 1,
}

export enum V4l2Memory {
	Mmap = 1,
	UserPointer = 2,
	Overlay = 3,
	DmaBuffer = 4,
}

export enum V4l2Colorspace {
	Default = 0,
	Srgb = 8,
}

export enum V4l2Priority {
	Unset = 0,
	Background = 1,
	Interactive = 2,
	Record = 3,
}

export enum V4l2Capability {
	VideoCapture = 0x00000001,
	ExtendedPixelFormat = 0x00200000,
	ReadWrite = 0x01000000,
	Streaming = 0x04000000,
	DeviceCapabilities = 0x80000000,
}

/** `struct v4l2_capability` */
export class V4l2CapabilityInfo extends struct('v4l2_capability', {
	driver: cstring(16),
	card: cstring(32),
	bus_info: cstring(32),
	version: t.uint32,
	capabilities: t.uint32,
	device_caps: t.uint32,
	reserved: t.uint32(3),
}) {}

/** `struct v4l2_fmtdesc` */
export class V4l2FormatDescription extends struct('v4l2_fmtdesc', {
	index: t.uint32,
	type: t.uint32.$type<V4l2BufferType>(),
	flags: t.uint32,
	description: cstring(32),
	pixelformat: t.uint32,
	mbus_code: t.uint32,
	reserved: t.uint32(3),
}) {}

export const V4L2_PIX_FMT_PRIV_MAGIC = 0xfeedcafe;

/** A `struct v4l2_format` with a `struct v4l2_pix_format` in it */
const format_fields = {
	type: t.uint32.$type<V4l2BufferType>(),
	width: t.uint32,
	height: t.uint32,
	pixelformat: t.uint32,
	field: t.uint32.$type<V4l2Field>(),
	bytesperline: t.uint32,
	sizeimage: t.uint32,
	colorspace: t.uint32.$type<V4l2Colorspace>(),
	priv: t.uint32,
	format_flags: t.uint32,
	ycbcr_enc: t.uint32,
	quantization: t.uint32,
	xfer_func: t.uint32,
	__raw_data: t.uint8(152),
};

/** `struct v4l2_format`, for video capture */
export class V4l2Format extends struct('v4l2_format', format_fields) {}

export enum V4l2FrameSizeType {
	Discrete = 1,
	Continuous = 2,
	Stepwise = 3,
}

/** `struct v4l2_frmsizeenum`, for discrete sizes */
export class V4l2FrameSize extends struct('v4l2_frmsizeenum', {
	index: t.uint32,
	pixel_format: t.uint32,
	type: t.uint32.$type<V4l2FrameSizeType>(),
	width: t.uint32,
	height: t.uint32,
	__stepwise: t.uint32(4),
	reserved: t.uint32(2),
}) {}

export enum V4l2FrameIntervalType {
	Discrete = 1,
	Continuous = 2,
	Stepwise = 3,
}

/** `struct v4l2_frmivalenum`, for discrete intervals in seconds */
export class V4l2FrameInterval extends struct('v4l2_frmivalenum', {
	index: t.uint32,
	pixel_format: t.uint32,
	width: t.uint32,
	height: t.uint32,
	type: t.uint32.$type<V4l2FrameIntervalType>(),
	numerator: t.uint32,
	denominator: t.uint32,
	__stepwise: t.uint32(4),
	reserved: t.uint32(2),
}) {}

/** The time each frame takes can be set, i.e. `V4L2_CAP_TIMEPERFRAME` */
export const V4L2_CAP_TIMEPERFRAME = 0x1000;

/** A `struct v4l2_streamparm` with a `struct v4l2_captureparm` in it */
export class V4l2StreamParameters extends struct('v4l2_streamparm', {
	type: t.uint32.$type<V4l2BufferType>(),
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

export enum V4l2InputType {
	Tuner = 1,
	Camera = 2,
	Touch = 3,
}

/** `struct v4l2_input` */
export class V4l2Input extends struct('v4l2_input', {
	index: t.uint32,
	name: cstring(32),
	type: t.uint32.$type<V4l2InputType>(),
	audioset: t.uint32,
	tuner: t.uint32,
	std: t.uint64,
	status: t.uint32,
	capabilities: t.uint32,
	reserved: t.uint32(3),
}) {}

export enum V4l2BufferCapability {
	Mmap = 1 << 0,
	UserPointer = 1 << 1,
	OrphanedBuffers = 1 << 4,
	MaxBuffers = 1 << 7,
}

/** `struct v4l2_requestbuffers` */
export class V4l2RequestBuffers extends struct('v4l2_requestbuffers', {
	count: t.uint32,
	type: t.uint32.$type<V4l2BufferType>(),
	memory: t.uint32.$type<V4l2Memory>(),
	capabilities: t.uint32,
	flags: t.uint8,
	reserved: t.uint8(3),
}) {}

/** `struct v4l2_create_buffers` */
export class V4l2CreateBuffers extends struct('v4l2_create_buffers', {
	index: t.uint32,
	count: t.uint32,
	memory: t.uint32.$type<V4l2Memory>(),
	...format_fields,
	capabilities: t.uint32,
	flags: t.uint32,
	max_num_buffers: t.uint32,
	reserved: t.uint32(5),
}) {}

export enum V4l2BufferFlag {
	Mapped = 0x00000001,
	Queued = 0x00000002,
	Done = 0x00000004,
	Error = 0x00000040,
	Prepared = 0x00000400,
	TimestampMonotonic = 0x00002000,
}

/** `struct v4l2_buffer` */
export class V4l2Buffer extends struct('v4l2_buffer', {
	index: t.uint32,
	type: t.uint32.$type<V4l2BufferType>(),
	bytesused: t.uint32,
	flags: t.uint32,
	field: t.uint32.$type<V4l2Field>(),
	/** With `usec`, when the frame was captured, on the monotonic clock */
	sec: long,
	usec: long,
	timecode: t.uint32(4),
	sequence: t.uint32,
	memory: t.uint32.$type<V4l2Memory>(),
	/** What to pass to `mmap`, or the address of the buffer for `V4l2Memory.UserPointer` */
	m: ulong,
	length: t.uint32,
	reserved2: t.uint32,
	request_fd: t.int32,
}) {}

/** What `VIDIOC_QBUF` takes */
export interface V4l2QueuedBuffer extends Pick<V4l2Buffer, 'index' | 'type' | 'memory'>, Partial<Pick<V4l2Buffer, 'm' | 'length'>> {
	/**
	 * The buffer itself, for `V4l2Memory.UserPointer`. It is used until it is dequeued, so it has to be shared with the program.
	 * There is none when the program doesn't have that memory.
	 */
	data?: Uint8Array;
}

/** `struct v4l2_control` */
export class V4l2Control extends struct('v4l2_control', { id: t.uint32, value: t.int32 }) {}

export enum V4l2ControlType {
	Integer = 1,
	Boolean = 2,
	Menu = 3,
	Button = 4,
	Integer64 = 5,
	Class = 6,
}

export enum V4l2ControlFlag {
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

export const V4L2_CTRL_ID_MASK = 0x0fffffff;

/** The class of a control, i.e. `V4L2_CTRL_ID2WHICH` */
export function v4l2_control_class(id: number): number {
	return id & 0x0fff0000;
}

/** The classes of controls, as the control that stands for each of them */
export enum V4l2ControlClass {
	User = 0x00980001,
	Camera = 0x009a0001,
}

/** `V4L2_CID_*` */
export enum V4l2ControlId {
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

/** The values of {@link V4l2ControlId.ExposureAuto} */
export enum V4l2ExposureAuto {
	Auto = 0,
	Manual = 1,
	ShutterPriority = 2,
	AperturePriority = 3,
}

/** `struct v4l2_queryctrl` */
export class V4l2QueryControl extends struct('v4l2_queryctrl', {
	id: t.uint32,
	type: t.uint32.$type<V4l2ControlType>(),
	name: cstring(32),
	minimum: t.int32,
	maximum: t.int32,
	step: t.int32,
	default_value: t.int32,
	flags: t.uint32,
	reserved: t.uint32(2),
}) {}

/** `struct v4l2_query_ext_ctrl` */
export class V4l2QueryExtendedControl extends struct('v4l2_query_ext_ctrl', {
	id: t.uint32,
	type: t.uint32.$type<V4l2ControlType>(),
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
export class V4l2QueryMenu extends struct(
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
export enum V4l2ControlWhich {
	Current = 0,
	Default = 0x0f000000,
	Request = 0x0f010000,
	Minimum = 0x0f020000,
	Maximum = 0x0f030000,
}

export const V4L2_CID_MAX_CTRLS = 1024;

/** `struct v4l2_ext_controls` */
export class V4l2ExtendedControlsAbi extends struct('v4l2_ext_controls', {
	which: t.uint32,
	count: t.uint32,
	error_idx: t.uint32,
	request_fd: t.int32,
	reserved: t.uint32,
	controls: t.uint32,
}) {}

/** `struct v4l2_ext_control`, for controls that are 32-bit numbers */
export class V4l2ExtendedControlAbi extends struct(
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
export interface V4l2ExtendedControls {
	/** A class of controls, or one of {@link V4l2ControlWhich} */
	which: number;
	/** Which control was wrong, or how many there are if nothing was changed */
	error_idx?: number;
	controls: { id: number; value: number }[];
}

export enum V4l2EventType {
	All = 0,
	Control = 3,
}

export enum V4l2EventControlChange {
	Value = 1 << 0,
	Flags = 1 << 1,
	Range = 1 << 2,
}

/** A `struct v4l2_event` with a `struct v4l2_event_ctrl` in it */
export class V4l2Event extends struct('v4l2_event', {
	type: t.uint32.$type<V4l2EventType>(),
	__pad: t.uint32,
	changes: t.uint32,
	control_type: t.uint32.$type<V4l2ControlType>(),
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

export enum V4l2EventSubscriptionFlag {
	SendInitial = 1 << 0,
	AllowFeedback = 1 << 1,
}

/** `struct v4l2_event_subscription` */
export class V4l2EventSubscription extends struct('v4l2_event_subscription', {
	type: t.uint32.$type<V4l2EventType>(),
	id: t.uint32,
	flags: t.uint32,
	reserved: t.uint32(5),
}) {}

export enum VideoIoctl {
	QueryCapabilities = _IOR('V', 0, V4l2CapabilityInfo.size),
	EnumerateFormats = _IOWR('V', 2, V4l2FormatDescription.size),
	GetFormat = _IOWR('V', 4, V4l2Format.size),
	SetFormat = _IOWR('V', 5, V4l2Format.size),
	RequestBuffers = _IOWR('V', 8, V4l2RequestBuffers.size),
	QueryBuffer = _IOWR('V', 9, V4l2Buffer.size),
	QueueBuffer = _IOWR('V', 15, V4l2Buffer.size),
	DequeueBuffer = _IOWR('V', 17, V4l2Buffer.size),
	StreamOn = _IOW('V', 18, 4),
	StreamOff = _IOW('V', 19, 4),
	GetParameters = _IOWR('V', 21, V4l2StreamParameters.size),
	SetParameters = _IOWR('V', 22, V4l2StreamParameters.size),
	EnumerateInputs = _IOWR('V', 26, V4l2Input.size),
	GetControl = _IOWR('V', 27, V4l2Control.size),
	SetControl = _IOWR('V', 28, V4l2Control.size),
	QueryControl = _IOWR('V', 36, V4l2QueryControl.size),
	QueryMenu = _IOWR('V', 37, V4l2QueryMenu.size),
	GetInput = _IOR('V', 38, 4),
	SetInput = _IOWR('V', 39, 4),
	TryFormat = _IOWR('V', 64, V4l2Format.size),
	GetPriority = _IOR('V', 67, 4),
	SetPriority = _IOW('V', 68, 4),
	GetExtendedControls = _IOWR('V', 71, V4l2ExtendedControlsAbi.size),
	SetExtendedControls = _IOWR('V', 72, V4l2ExtendedControlsAbi.size),
	TryExtendedControls = _IOWR('V', 73, V4l2ExtendedControlsAbi.size),
	EnumerateFrameSizes = _IOWR('V', 74, V4l2FrameSize.size),
	EnumerateFrameIntervals = _IOWR('V', 75, V4l2FrameInterval.size),
	DequeueEvent = _IOR('V', 89, V4l2Event.size),
	SubscribeEvent = _IOW('V', 90, V4l2EventSubscription.size),
	UnsubscribeEvent = _IOW('V', 91, V4l2EventSubscription.size),
	CreateBuffers = _IOWR('V', 92, V4l2CreateBuffers.size),
	QueryExtendedControl = _IOWR('V', 103, V4l2QueryExtendedControl.size),
}

/** The list of controls right after the structure that has a pointer to it */
const extended_controls_codec: IoctlCodec<V4l2ExtendedControls> = {
	size: V4l2ExtendedControlsAbi.size,
	decode(bytes) {
		const { which, count, error_idx } = struct_codec(V4l2ExtendedControlsAbi).decode(bytes);
		const controls = Array.from({ length: count }, (_, i) => {
			const at = V4l2ExtendedControlsAbi.size + i * V4l2ExtendedControlAbi.size;
			return pick(struct_codec(V4l2ExtendedControlAbi).decode(bytes.subarray(at)), 'id', 'value');
		});
		return { which, error_idx, controls };
	},
	encode({ which, error_idx, controls }, into) {
		const size = V4l2ExtendedControlsAbi.size + controls.length * V4l2ExtendedControlAbi.size;
		if (size > into.byteLength) throw withErrno('ENOMEM');
		struct_codec(V4l2ExtendedControlsAbi).encode({ which, error_idx, count: controls.length }, into);
		for (const [i, control] of controls.entries())
			struct_codec(V4l2ExtendedControlAbi).encode(control, into.subarray(V4l2ExtendedControlsAbi.size + i * V4l2ExtendedControlAbi.size));
		return size;
	},
};

function read_extended_controls(pointer: number, memory: GuestMemory): V4l2ExtendedControlsAbi {
	const header = struct_codec(V4l2ExtendedControlsAbi).decode(memory.read(pointer, V4l2ExtendedControlsAbi.size));
	if (header.count > V4L2_CID_MAX_CTRLS) throw withErrno('EINVAL');
	if (header.count && !header.controls) throw withErrno('EFAULT');
	return header;
}

function gather_extended_controls(pointer: number, memory: GuestMemory): V4l2ExtendedControls {
	const { which, count, controls } = read_extended_controls(pointer, memory);
	return {
		which,
		controls: Array.from({ length: count }, (_, i) => {
			const control = memory.read(controls + i * V4l2ExtendedControlAbi.size, V4l2ExtendedControlAbi.size);
			return pick(struct_codec(V4l2ExtendedControlAbi).decode(control), 'id', 'value');
		}),
	};
}

function scatter_extended_controls(pointer: number, answer: Uint8Array, memory: GuestMemory): void {
	const { controls } = read_extended_controls(pointer, memory);
	const list = answer.subarray(V4l2ExtendedControlsAbi.size);
	if (list.byteLength) memory.write(controls, list);
	const header = answer.slice(0, V4l2ExtendedControlsAbi.size);
	new V4l2ExtendedControlsAbi(header.buffer, header.byteOffset).controls = controls;
	memory.write(pointer, header);
}

function gather_buffer(pointer: number, memory: GuestMemory): V4l2QueuedBuffer {
	const buffer: V4l2QueuedBuffer = pick(
		struct_codec(V4l2Buffer).decode(memory.read(pointer, V4l2Buffer.size)),
		'index',
		'type',
		'memory',
		'm',
		'length'
	);
	if (buffer.memory != V4l2Memory.UserPointer || !buffer.m) return buffer;

	try {
		buffer.data = memory.range(buffer.m, buffer.length!);
	} catch {
		// Which error comes first is up to the driver
	}
	return buffer;
}

define_ioctl(VideoIoctl.QueryCapabilities, { answer: struct_codec(V4l2CapabilityInfo) });
define_ioctl(VideoIoctl.EnumerateFormats, { argument: struct_codec(V4l2FormatDescription), answer: struct_codec(V4l2FormatDescription) });
define_ioctl(VideoIoctl.GetFormat, { argument: struct_codec(V4l2Format), answer: struct_codec(V4l2Format) });
define_ioctl(VideoIoctl.SetFormat, { argument: struct_codec(V4l2Format), answer: struct_codec(V4l2Format) });
define_ioctl(VideoIoctl.TryFormat, { argument: struct_codec(V4l2Format), answer: struct_codec(V4l2Format) });
define_ioctl(VideoIoctl.EnumerateFrameSizes, { argument: struct_codec(V4l2FrameSize), answer: struct_codec(V4l2FrameSize) });
define_ioctl(VideoIoctl.EnumerateFrameIntervals, { argument: struct_codec(V4l2FrameInterval), answer: struct_codec(V4l2FrameInterval) });
define_ioctl(VideoIoctl.GetParameters, { argument: struct_codec(V4l2StreamParameters), answer: struct_codec(V4l2StreamParameters) });
define_ioctl(VideoIoctl.SetParameters, { argument: struct_codec(V4l2StreamParameters), answer: struct_codec(V4l2StreamParameters) });
define_ioctl(VideoIoctl.EnumerateInputs, { argument: struct_codec(V4l2Input), answer: struct_codec(V4l2Input) });
define_ioctl(VideoIoctl.GetInput, { answer: uint32_codec });
define_ioctl(VideoIoctl.SetInput, { argument: uint32_codec, answer: uint32_codec });
define_ioctl(VideoIoctl.GetPriority, { answer: uint32_codec });
define_ioctl(VideoIoctl.SetPriority, { argument: uint32_codec });

define_ioctl(VideoIoctl.RequestBuffers, { argument: struct_codec(V4l2RequestBuffers), answer: struct_codec(V4l2RequestBuffers) });
define_ioctl(VideoIoctl.CreateBuffers, { argument: struct_codec(V4l2CreateBuffers), answer: struct_codec(V4l2CreateBuffers) });
define_ioctl(VideoIoctl.QueryBuffer, { argument: struct_codec(V4l2Buffer), answer: struct_codec(V4l2Buffer) });
define_ioctl(VideoIoctl.QueueBuffer, {
	argument: struct_codec(V4l2Buffer),
	answer: struct_codec(V4l2Buffer),
	pointers: { gather: gather_buffer, scatter: (pointer, answer, memory) => memory.write(pointer, answer) },
});
define_ioctl(VideoIoctl.DequeueBuffer, { argument: struct_codec(V4l2Buffer), answer: struct_codec(V4l2Buffer) });
define_ioctl(VideoIoctl.StreamOn, { argument: int32_codec });
define_ioctl(VideoIoctl.StreamOff, { argument: int32_codec });

define_ioctl(VideoIoctl.QueryControl, { argument: struct_codec(V4l2QueryControl), answer: struct_codec(V4l2QueryControl) });
define_ioctl(VideoIoctl.QueryExtendedControl, {
	argument: struct_codec(V4l2QueryExtendedControl),
	answer: struct_codec(V4l2QueryExtendedControl),
});
define_ioctl(VideoIoctl.QueryMenu, { argument: struct_codec(V4l2QueryMenu), answer: struct_codec(V4l2QueryMenu) });
define_ioctl(VideoIoctl.GetControl, { argument: struct_codec(V4l2Control), answer: struct_codec(V4l2Control) });
define_ioctl(VideoIoctl.SetControl, { argument: struct_codec(V4l2Control), answer: struct_codec(V4l2Control) });

for (const command of [VideoIoctl.GetExtendedControls, VideoIoctl.SetExtendedControls, VideoIoctl.TryExtendedControls])
	define_ioctl(command, {
		argument: extended_controls_codec,
		answer: extended_controls_codec,
		pointers: { gather: gather_extended_controls, scatter: scatter_extended_controls },
	});

define_ioctl(VideoIoctl.SubscribeEvent, { argument: struct_codec(V4l2EventSubscription) });
define_ioctl(VideoIoctl.UnsubscribeEvent, { argument: struct_codec(V4l2EventSubscription) });
define_ioctl(VideoIoctl.DequeueEvent, { answer: struct_codec(V4l2Event) });
