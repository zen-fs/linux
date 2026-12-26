// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/media/v4l2-core/v4l2-ioctl.c` */
import type {
	V4l2Control,
	V4l2CreateBuffers,
	V4l2EventSubscription,
	V4l2ExtendedControls,
	V4l2Format,
	V4l2FormatDescription,
	V4l2FrameInterval,
	V4l2FrameSize,
	V4l2Input,
	V4l2QueryControl,
	V4l2QueryMenu,
	V4l2QueuedBuffer,
	V4l2RequestBuffers,
	V4l2StreamParameters,
} from '@zenfs/linux/uapi/videodev2';
import {
	V4L2_CAP_TIMEPERFRAME,
	V4L2_PIX_FMT_PRIV_MAGIC,
	V4l2BufferCapability,
	V4l2BufferType,
	V4l2Capability,
	V4l2ControlType,
	V4l2Field,
	V4l2FrameIntervalType,
	V4l2FrameSizeType,
	V4l2InputType,
	V4l2PixelFormat,
	V4l2Priority,
	VIDEO_MAX_FRAME,
	VideoIoctl,
} from '@zenfs/linux/uapi/videodev2';
import { withErrno } from 'kerium';
import { pick } from 'utilium';
import type { DeviceFile, DeviceIoctl, DeviceIoctlContext } from '../../../fs/devtmpfs.js';
import { init_uts } from '../../../uts.js';
import { interruptible } from '../../../wait.js';
import type { FrameSize, PixelFormat, VideoDevice, VideoFile } from './dev.js';

type Fields<T> = Partial<Omit<T, 'constructor'>>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type VideoIoctlHandler = (device: VideoDevice, argument: any, file: DeviceFile<VideoFile>, context: DeviceIoctlContext) => unknown;

/** The device of a file that something is done with @throws ENODEV when it is gone */
export function video_devdata({ private_data: { device } }: DeviceFile<VideoFile>): VideoDevice {
	if (!device.registered) throw withErrno('ENODEV');
	return device;
}

/** What the table of ioctls says about each, i.e. `INFO_FL_*` */
enum IoctlFlag {
	/** This fails when a file with a higher priority is open */
	Priority = 1,
	/** This waits until streaming has started, or failed to */
	Queue = 2,
	/** Only the file that allocated the buffers can use this */
	Owner = 4,
}

function video_ioctl(handler: VideoIoctlHandler, flags: number = 0): DeviceIoctl<VideoFile> {
	const run = (context: DeviceIoctlContext, file: DeviceFile<VideoFile>, argument: unknown): unknown => {
		const device = video_devdata(file);
		if (flags & IoctlFlag.Priority && file.private_data.priority < device.priority) throw withErrno('EBUSY');
		if (flags & IoctlFlag.Owner && device.queue.is_owned_by_other(file)) throw withErrno('EBUSY');
		return handler(device, argument, file, context);
	};

	return (context, file, argument: unknown) => {
		const { starting } = file.private_data.device.queue;
		if (!starting || !(flags & IoctlFlag.Queue)) return run(context, file, argument);
		if (context.nowait) throw withErrno('ENOTSUP');
		return interruptible(starting, context.process).then(() => run(context, file, argument));
	};
}

function assert_capture(type: V4l2BufferType): void {
	if (type != V4l2BufferType.VideoCapture) throw withErrno('EINVAL');
}

/** One of a list @throws EINVAL when it isn't that long */
function item<T>(list: readonly T[], index: number): T {
	if (index >= list.length) throw withErrno('EINVAL');
	return list[index];
}

function assert_pixel_format({ ops }: VideoDevice, pixelformat: number): void {
	if (!ops.formats().includes(pixelformat)) throw withErrno('EINVAL');
}

/** i.e. `v4l_fill_fmtdesc` */
const descriptions: Record<number, string> = {
	[V4l2PixelFormat.Yuyv]: 'YUYV 4:2:2',
	[V4l2PixelFormat.Nv12]: 'Y/UV 4:2:0',
	[V4l2PixelFormat.Yuv420]: 'Planar YUV 4:2:0',
	[V4l2PixelFormat.Bgra]: '32-bit BGRA 8-8-8-8',
	[V4l2PixelFormat.Bgrx]: '32-bit BGRX 8-8-8-8',
	[V4l2PixelFormat.Rgba]: '32-bit RGBA 8-8-8-8',
	[V4l2PixelFormat.Rgbx]: '32-bit RGBX 8-8-8-8',
};

function format_fields(format: PixelFormat): Fields<V4l2Format> {
	return {
		type: V4l2BufferType.VideoCapture,
		...pick(format, 'width', 'height', 'pixelformat', 'bytesperline', 'sizeimage', 'colorspace'),
		field: V4l2Field.None,
		priv: V4L2_PIX_FMT_PRIV_MAGIC,
	};
}

/** i.e. `KERNEL_VERSION` of the running kernel */
function kernel_version(): number {
	const [major = 0, minor = 0, patch = 0] = init_uts.release.split('.').map(part => parseInt(part) || 0);
	return (major << 16) | (minor << 8) | Math.min(patch, 255);
}

function parameters_of({ ops }: VideoDevice): Fields<V4l2StreamParameters> {
	return { type: V4l2BufferType.VideoCapture, capability: V4L2_CAP_TIMEPERFRAME, readbuffers: 2, ...ops.get_interval() };
}

const buffer_capabilities = V4l2BufferCapability.Mmap | V4l2BufferCapability.UserPointer | V4l2BufferCapability.OrphanedBuffers;

export const video_ioctls: Record<number, DeviceIoctl<VideoFile>> = {
	[VideoIoctl.QueryCapabilities]: video_ioctl(({ driver, name, bus_info }) => {
		const device_caps = V4l2Capability.VideoCapture | V4l2Capability.Streaming | V4l2Capability.ReadWrite | V4l2Capability.ExtendedPixelFormat;
		return {
			...{ driver, card: name, bus_info, device_caps },
			version: kernel_version(),
			capabilities: (device_caps | V4l2Capability.DeviceCapabilities) >>> 0,
		};
	}),

	// Formats
	[VideoIoctl.EnumerateFormats]: video_ioctl(({ ops }, { index, type }: V4l2FormatDescription): Fields<V4l2FormatDescription> => {
		assert_capture(type);
		const pixelformat = item(ops.formats(), index);
		return { index, type, pixelformat, description: descriptions[pixelformat] };
	}),
	[VideoIoctl.GetFormat]: video_ioctl(({ ops }, { type }: V4l2Format) => {
		assert_capture(type);
		return format_fields(ops.get_format());
	}),
	[VideoIoctl.TryFormat]: video_ioctl(({ ops }, wanted: V4l2Format) => {
		assert_capture(wanted.type);
		return format_fields(ops.try_format(wanted));
	}),
	[VideoIoctl.SetFormat]: video_ioctl(({ ops, queue }, wanted: V4l2Format) => {
		assert_capture(wanted.type);
		const format = ops.try_format(wanted);
		if (queue.busy) throw withErrno('EBUSY');
		ops.set_format(format);
		return format_fields(format);
	}, IoctlFlag.Priority),
	[VideoIoctl.EnumerateFrameSizes]: video_ioctl((device, { index, pixel_format }: V4l2FrameSize): Fields<V4l2FrameSize> => {
		assert_pixel_format(device, pixel_format);
		return { index, pixel_format, type: V4l2FrameSizeType.Discrete, ...item(device.ops.sizes(), index) };
	}),
	[VideoIoctl.EnumerateFrameIntervals]: video_ioctl((device, argument: V4l2FrameInterval): Fields<V4l2FrameInterval> => {
		const { index, pixel_format, width, height } = argument;
		const { ops } = device;
		assert_pixel_format(device, pixel_format);
		const matches = (size: FrameSize): boolean => size.width == width && size.height == height;
		if (!ops.sizes().some(matches)) throw withErrno('EINVAL');
		const interval = item(ops.intervals({ width, height }), index);
		return { index, pixel_format, width, height, type: V4l2FrameIntervalType.Discrete, ...interval };
	}),
	[VideoIoctl.GetParameters]: video_ioctl((device, { type }: V4l2StreamParameters) => {
		assert_capture(type);
		return parameters_of(device);
	}),
	[VideoIoctl.SetParameters]: video_ioctl((device, { type, numerator, denominator }: V4l2StreamParameters) => {
		assert_capture(type);
		if (device.queue.streaming) throw withErrno('EBUSY');
		device.ops.set_interval({ numerator, denominator });
		return parameters_of(device);
	}, IoctlFlag.Priority | IoctlFlag.Queue),

	// Inputs, of which there is only one
	[VideoIoctl.EnumerateInputs]: video_ioctl((device, { index }: V4l2Input): Fields<V4l2Input> => {
		if (index) throw withErrno('EINVAL');
		return { index, name: 'Camera 1', type: V4l2InputType.Camera };
	}),
	[VideoIoctl.GetInput]: video_ioctl(() => 0),
	[VideoIoctl.SetInput]: video_ioctl(({ queue }, input: number) => {
		if (queue.busy) throw withErrno('EBUSY');
		if (input) throw withErrno('EINVAL');
		return input;
	}, IoctlFlag.Priority),

	// Streaming
	[VideoIoctl.RequestBuffers]: video_ioctl(({ queue }, { count, type, memory }: V4l2RequestBuffers, file): Fields<V4l2RequestBuffers> => {
		queue.verify_memory(memory, type);
		if (queue.is_owned_by_other(file)) throw withErrno('EBUSY');
		const allocated = queue.request(count, memory);
		queue.owner = allocated ? file : undefined;
		return { count: allocated, type, memory, capabilities: buffer_capabilities };
	}, IoctlFlag.Priority | IoctlFlag.Queue),
	[VideoIoctl.CreateBuffers]: video_ioctl(({ queue }, argument: V4l2CreateBuffers, file): Fields<V4l2CreateBuffers> => {
		const { count, memory, type, sizeimage } = argument;
		queue.verify_memory(memory, type);
		const index = queue.length;
		const answer = {
			...pick(argument, 'width', 'height', 'pixelformat', 'field', 'bytesperline', 'colorspace', 'ycbcr_enc', 'quantization', 'xfer_func'),
			...{ index, count, memory, type, sizeimage },
			priv: V4L2_PIX_FMT_PRIV_MAGIC,
			capabilities: buffer_capabilities | V4l2BufferCapability.MaxBuffers,
			max_num_buffers: VIDEO_MAX_FRAME,
		};
		if (!count) return answer;

		if (queue.is_owned_by_other(file)) throw withErrno('EBUSY');
		answer.count = queue.create(count, memory, sizeimage);
		queue.owner = file;
		return answer;
	}, IoctlFlag.Priority | IoctlFlag.Queue),
	[VideoIoctl.QueryBuffer]: video_ioctl(({ queue }, { index, type }: V4l2QueuedBuffer) => queue.query(index, type), IoctlFlag.Queue),
	[VideoIoctl.QueueBuffer]: video_ioctl(({ queue }, buffer: V4l2QueuedBuffer) => queue.queue(buffer), IoctlFlag.Queue | IoctlFlag.Owner),
	[VideoIoctl.DequeueBuffer]: video_ioctl(
		({ queue }, { type }: V4l2QueuedBuffer, file, context) => queue.dequeue(type, context, file.flags),
		IoctlFlag.Queue | IoctlFlag.Owner
	),
	[VideoIoctl.StreamOn]: video_ioctl(
		({ queue }, type: V4l2BufferType, file, context) => queue.stream_on(type, context),
		IoctlFlag.Priority | IoctlFlag.Queue | IoctlFlag.Owner
	),
	[VideoIoctl.StreamOff]: video_ioctl(
		({ queue }, type: V4l2BufferType) => queue.stream_off(type),
		IoctlFlag.Priority | IoctlFlag.Queue | IoctlFlag.Owner
	),

	// Controls
	[VideoIoctl.QueryControl]: video_ioctl(({ controls }, { id }: V4l2QueryControl): Fields<V4l2QueryControl> => {
		const control = controls.query(id);
		const common = pick(control, 'id', 'type', 'name', 'flags');
		return control.type == V4l2ControlType.Class ? common : { ...common, ...pick(control, 'minimum', 'maximum', 'step', 'default_value') };
	}),
	[VideoIoctl.QueryExtendedControl]: video_ioctl(({ controls }, { id }: V4l2QueryControl) => controls.query(id)),
	[VideoIoctl.QueryMenu]: video_ioctl(({ controls }, { id, index }: V4l2QueryMenu): Fields<V4l2QueryMenu> => {
		return { id, index, name: controls.query_menu(id, index) };
	}),
	[VideoIoctl.GetControl]: video_ioctl(({ controls }, { id }: V4l2Control): Fields<V4l2Control> => ({ id, value: controls.get(id) })),
	[VideoIoctl.SetControl]: video_ioctl(async ({ controls }, { id, value }: V4l2Control, file, { nowait }): Promise<Fields<V4l2Control>> => {
		if (nowait) throw withErrno('ENOTSUP');
		return { id, value: await controls.set(id, value, file.private_data.events) };
	}, IoctlFlag.Priority),
	[VideoIoctl.GetExtendedControls]: video_ioctl(({ controls }, request: V4l2ExtendedControls) => controls.get_all(request)),
	[VideoIoctl.TryExtendedControls]: video_ioctl(({ controls }, request: V4l2ExtendedControls) => controls.try_all(request)),
	[VideoIoctl.SetExtendedControls]: video_ioctl(({ controls }, request: V4l2ExtendedControls, file, { nowait }) => {
		if (nowait) throw withErrno('ENOTSUP');
		return controls.set_all(request, file.private_data.events);
	}, IoctlFlag.Priority),

	// Events
	[VideoIoctl.SubscribeEvent]: video_ioctl(({ controls }, subscription: V4l2EventSubscription, { private_data: { events } }) =>
		controls.subscribe(events, subscription)
	),
	[VideoIoctl.UnsubscribeEvent]: video_ioctl((device, subscription: V4l2EventSubscription, { private_data: { events } }) =>
		events.unsubscribe(subscription)
	),
	[VideoIoctl.DequeueEvent]: video_ioctl((device, argument, { flags, private_data: { events } }, context) =>
		events.dequeue(context, flags, () => device.registered)
	),

	[VideoIoctl.GetPriority]: video_ioctl(({ priority }) => priority),
	[VideoIoctl.SetPriority]: video_ioctl((device, priority: V4l2Priority, { private_data }) => {
		if (!(priority in V4l2Priority) || priority == V4l2Priority.Unset) throw withErrno('EINVAL');
		private_data.priority = priority;
	}, IoctlFlag.Priority),
};
