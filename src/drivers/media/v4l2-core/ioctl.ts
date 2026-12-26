// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/media/v4l2-core/v4l2-ioctl.c` */
import * as v4l2 from '@zenfs/linux/uapi/videodev2';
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

function assert_capture(type: v4l2.BufferType): void {
	if (type != v4l2.BufferType.VideoCapture) throw withErrno('EINVAL');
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
	[v4l2.PixelFormat.Yuyv]: 'YUYV 4:2:2',
	[v4l2.PixelFormat.Nv12]: 'Y/UV 4:2:0',
	[v4l2.PixelFormat.Yuv420]: 'Planar YUV 4:2:0',
	[v4l2.PixelFormat.Bgra]: '32-bit BGRA 8-8-8-8',
	[v4l2.PixelFormat.Bgrx]: '32-bit BGRX 8-8-8-8',
	[v4l2.PixelFormat.Rgba]: '32-bit RGBA 8-8-8-8',
	[v4l2.PixelFormat.Rgbx]: '32-bit RGBX 8-8-8-8',
};

function format_fields(format: PixelFormat): Fields<v4l2.Format> {
	return {
		type: v4l2.BufferType.VideoCapture,
		...pick(format, 'width', 'height', 'pixelformat', 'bytesperline', 'sizeimage', 'colorspace'),
		field: v4l2.Field.None,
		priv: v4l2.PIX_FMT_PRIV_MAGIC,
	};
}

/** i.e. `KERNEL_VERSION` of the running kernel */
function kernel_version(): number {
	const [major = 0, minor = 0, patch = 0] = init_uts.release.split('.').map(part => parseInt(part) || 0);
	return (major << 16) | (minor << 8) | Math.min(patch, 255);
}

function parameters_of({ ops }: VideoDevice): Fields<v4l2.StreamParameters> {
	return { type: v4l2.BufferType.VideoCapture, capability: v4l2.CAP_TIMEPERFRAME, readbuffers: 2, ...ops.get_interval() };
}

const buffer_capabilities = v4l2.BufferCapability.Mmap | v4l2.BufferCapability.UserPointer | v4l2.BufferCapability.OrphanedBuffers;

export const video_ioctls: Record<number, DeviceIoctl<VideoFile>> = {
	[v4l2.Ioctl.QueryCapabilities]: video_ioctl(({ driver, name, bus_info }) => {
		const device_caps =
			v4l2.Capability.VideoCapture | v4l2.Capability.Streaming | v4l2.Capability.ReadWrite | v4l2.Capability.ExtendedPixelFormat;
		return {
			...{ driver, card: name, bus_info, device_caps },
			version: kernel_version(),
			capabilities: (device_caps | v4l2.Capability.DeviceCapabilities) >>> 0,
		};
	}),

	// Formats
	[v4l2.Ioctl.EnumerateFormats]: video_ioctl(({ ops }, { index, type }: v4l2.FormatDescription): Fields<v4l2.FormatDescription> => {
		assert_capture(type);
		const pixelformat = item(ops.formats(), index);
		return { index, type, pixelformat, description: descriptions[pixelformat] };
	}),
	[v4l2.Ioctl.GetFormat]: video_ioctl(({ ops }, { type }: v4l2.Format) => {
		assert_capture(type);
		return format_fields(ops.get_format());
	}),
	[v4l2.Ioctl.TryFormat]: video_ioctl(({ ops }, wanted: v4l2.Format) => {
		assert_capture(wanted.type);
		return format_fields(ops.try_format(wanted));
	}),
	[v4l2.Ioctl.SetFormat]: video_ioctl(({ ops, queue }, wanted: v4l2.Format) => {
		assert_capture(wanted.type);
		const format = ops.try_format(wanted);
		if (queue.busy) throw withErrno('EBUSY');
		ops.set_format(format);
		return format_fields(format);
	}, IoctlFlag.Priority),
	[v4l2.Ioctl.EnumerateFrameSizes]: video_ioctl((device, { index, pixel_format }: v4l2.FrameSize): Fields<v4l2.FrameSize> => {
		assert_pixel_format(device, pixel_format);
		return { index, pixel_format, type: v4l2.FrameSizeType.Discrete, ...item(device.ops.sizes(), index) };
	}),
	[v4l2.Ioctl.EnumerateFrameIntervals]: video_ioctl((device, argument: v4l2.FrameInterval): Fields<v4l2.FrameInterval> => {
		const { index, pixel_format, width, height } = argument;
		const { ops } = device;
		assert_pixel_format(device, pixel_format);
		const matches = (size: FrameSize): boolean => size.width == width && size.height == height;
		if (!ops.sizes().some(matches)) throw withErrno('EINVAL');
		const interval = item(ops.intervals({ width, height }), index);
		return { index, pixel_format, width, height, type: v4l2.FrameIntervalType.Discrete, ...interval };
	}),
	[v4l2.Ioctl.GetParameters]: video_ioctl((device, { type }: v4l2.StreamParameters) => {
		assert_capture(type);
		return parameters_of(device);
	}),
	[v4l2.Ioctl.SetParameters]: video_ioctl((device, { type, numerator, denominator }: v4l2.StreamParameters) => {
		assert_capture(type);
		if (device.queue.streaming) throw withErrno('EBUSY');
		device.ops.set_interval({ numerator, denominator });
		return parameters_of(device);
	}, IoctlFlag.Priority | IoctlFlag.Queue),

	// Inputs, of which there is only one
	[v4l2.Ioctl.EnumerateInputs]: video_ioctl((device, { index }: v4l2.Input): Fields<v4l2.Input> => {
		if (index) throw withErrno('EINVAL');
		return { index, name: 'Camera 1', type: v4l2.InputType.Camera };
	}),
	[v4l2.Ioctl.GetInput]: video_ioctl(() => 0),
	[v4l2.Ioctl.SetInput]: video_ioctl(({ queue }, input: number) => {
		if (queue.busy) throw withErrno('EBUSY');
		if (input) throw withErrno('EINVAL');
		return input;
	}, IoctlFlag.Priority),

	// Streaming
	[v4l2.Ioctl.RequestBuffers]: video_ioctl(({ queue }, { count, type, memory }: v4l2.RequestBuffersArgs, file): Fields<v4l2.RequestBuffersArgs> => {
		queue.verify_memory(memory, type);
		if (queue.is_owned_by_other(file)) throw withErrno('EBUSY');
		const allocated = queue.request(count, memory);
		queue.owner = allocated ? file : undefined;
		return { count: allocated, type, memory, capabilities: buffer_capabilities };
	}, IoctlFlag.Priority | IoctlFlag.Queue),
	[v4l2.Ioctl.CreateBuffers]: video_ioctl(({ queue }, argument: v4l2.CreateBuffersArgs, file): Fields<v4l2.CreateBuffersArgs> => {
		const { count, memory, type, sizeimage } = argument;
		queue.verify_memory(memory, type);
		const index = queue.length;
		const answer = {
			...pick(argument, 'width', 'height', 'pixelformat', 'field', 'bytesperline', 'colorspace', 'ycbcr_enc', 'quantization', 'xfer_func'),
			...{ index, count, memory, type, sizeimage },
			priv: v4l2.PIX_FMT_PRIV_MAGIC,
			capabilities: buffer_capabilities | v4l2.BufferCapability.MaxBuffers,
			max_num_buffers: v4l2.VIDEO_MAX_FRAME,
		};
		if (!count) return answer;

		if (queue.is_owned_by_other(file)) throw withErrno('EBUSY');
		answer.count = queue.create(count, memory, sizeimage);
		queue.owner = file;
		return answer;
	}, IoctlFlag.Priority | IoctlFlag.Queue),
	[v4l2.Ioctl.QueryBuffer]: video_ioctl(({ queue }, { index, type }: v4l2.QueuedBuffer) => queue.query(index, type), IoctlFlag.Queue),
	[v4l2.Ioctl.QueueBuffer]: video_ioctl(({ queue }, buffer: v4l2.QueuedBuffer) => queue.queue(buffer), IoctlFlag.Queue | IoctlFlag.Owner),
	[v4l2.Ioctl.DequeueBuffer]: video_ioctl(
		({ queue }, { type }: v4l2.QueuedBuffer, file, context) => queue.dequeue(type, context, file.flags),
		IoctlFlag.Queue | IoctlFlag.Owner
	),
	[v4l2.Ioctl.StreamOn]: video_ioctl(
		({ queue }, type: v4l2.BufferType, file, context) => queue.stream_on(type, context),
		IoctlFlag.Priority | IoctlFlag.Queue | IoctlFlag.Owner
	),
	[v4l2.Ioctl.StreamOff]: video_ioctl(
		({ queue }, type: v4l2.BufferType) => queue.stream_off(type),
		IoctlFlag.Priority | IoctlFlag.Queue | IoctlFlag.Owner
	),

	// Controls
	[v4l2.Ioctl.QueryControl]: video_ioctl(({ controls }, { id }: v4l2.QueryControlArgs): Fields<v4l2.QueryControlArgs> => {
		const control = controls.query(id);
		const common = pick(control, 'id', 'type', 'name', 'flags');
		return control.type == v4l2.ControlType.Class ? common : { ...common, ...pick(control, 'minimum', 'maximum', 'step', 'default_value') };
	}),
	[v4l2.Ioctl.QueryExtendedControl]: video_ioctl(({ controls }, { id }: v4l2.QueryControlArgs) => controls.query(id)),
	[v4l2.Ioctl.QueryMenu]: video_ioctl(({ controls }, { id, index }: v4l2.QueryMenuArgs): Fields<v4l2.QueryMenuArgs> => {
		return { id, index, name: controls.query_menu(id, index) };
	}),
	[v4l2.Ioctl.GetControl]: video_ioctl(({ controls }, { id }: v4l2.Control): Fields<v4l2.Control> => ({ id, value: controls.get(id) })),
	[v4l2.Ioctl.SetControl]: video_ioctl(async ({ controls }, { id, value }: v4l2.Control, file, { nowait }): Promise<Fields<v4l2.Control>> => {
		if (nowait) throw withErrno('ENOTSUP');
		return { id, value: await controls.set(id, value, file.private_data.events) };
	}, IoctlFlag.Priority),
	[v4l2.Ioctl.GetExtendedControls]: video_ioctl(({ controls }, request: v4l2.ExtendedControls) => controls.get_all(request)),
	[v4l2.Ioctl.TryExtendedControls]: video_ioctl(({ controls }, request: v4l2.ExtendedControls) => controls.try_all(request)),
	[v4l2.Ioctl.SetExtendedControls]: video_ioctl(({ controls }, request: v4l2.ExtendedControls, file, { nowait }) => {
		if (nowait) throw withErrno('ENOTSUP');
		return controls.set_all(request, file.private_data.events);
	}, IoctlFlag.Priority),

	// Events
	[v4l2.Ioctl.SubscribeEvent]: video_ioctl(({ controls }, subscription: v4l2.EventSubscription, { private_data: { events } }) =>
		controls.subscribe(events, subscription)
	),
	[v4l2.Ioctl.UnsubscribeEvent]: video_ioctl((device, subscription: v4l2.EventSubscription, { private_data: { events } }) =>
		events.unsubscribe(subscription)
	),
	[v4l2.Ioctl.DequeueEvent]: video_ioctl((device, argument, { flags, private_data: { events } }, context) =>
		events.dequeue(context, flags, () => device.registered)
	),

	[v4l2.Ioctl.GetPriority]: video_ioctl(({ priority }) => priority),
	[v4l2.Ioctl.SetPriority]: video_ioctl((device, priority: v4l2.Priority, { private_data }) => {
		if (!(priority in v4l2.Priority) || priority == v4l2.Priority.Unset) throw withErrno('EINVAL');
		private_data.priority = priority;
	}, IoctlFlag.Priority),
};
