// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/media/v4l2-core/v4l2-dev.c` */
import type { V4l2Colorspace } from '@zenfs/linux/uapi/videodev2';
import { V4l2Priority } from '@zenfs/linux/uapi/videodev2';
import { withErrno } from 'kerium';
import { pick } from 'utilium';
import { Device } from '../../../device.js';
import * as char_dev from '../../../fs/char_dev.js';
import type { DeviceFile, FileOperations } from '../../../fs/devtmpfs.js';
import { EPOLLERR, EPOLLHUP, EPOLLPRI } from '../../../fs/devtmpfs.js';
import { WaitQueue } from '../../../wait.js';
import { Class } from '../../base/class.js';
import type { VideoQueueOps } from '../common/videobuf2.js';
import { VideoQueue } from '../common/videobuf2.js';
import type { VideoControlHandler } from './ctrls.js';
import { VideoEventQueue } from './event.js';
import { video_devdata, video_ioctls } from './ioctl.js';

export const video_major = 81;

/** How many video devices there can be */
export const VIDEO_NUM_DEVICES = 256;

/** `/sys/class/video4linux` */
export const video_class = new Class('video4linux');

export interface FrameSize {
	/** In pixels */
	width: number;
	/** In pixels */
	height: number;
}

/** A number of seconds */
export interface FrameInterval {
	numerator: number;
	denominator: number;
}

/** How frames are laid out, i.e. `struct v4l2_pix_format` */
export interface PixelFormat extends FrameSize {
	/** One of `V4l2PixelFormat` */
	pixelformat: number;
	/** The distance between rows of the first plane in bytes */
	bytesperline: number;
	/** In bytes */
	sizeimage: number;
	colorspace: V4l2Colorspace;
}

/** What a capture driver does, i.e. the parts of `struct v4l2_ioctl_ops` that aren't the same for all of them */
export interface VideoCaptureOps {
	/** The formats that frames can have, with the best one first */
	formats(this: void): readonly number[];
	/** The sizes that frames of any format can have */
	sizes(this: void): readonly FrameSize[];
	/** The intervals that there can be between frames of a size */
	intervals(this: void, size: FrameSize): readonly FrameInterval[];
	get_format(this: void): PixelFormat;
	/** @returns the closest format there is */
	try_format(this: void, wanted: Pick<PixelFormat, 'width' | 'height' | 'pixelformat'>): PixelFormat;
	/** @param format one that `try_format` gave */
	set_format(this: void, format: PixelFormat): void;
	get_interval(this: void): FrameInterval;
	/** Use the closest interval there is, or the default one for one that isn't a positive number */
	set_interval(this: void, wanted: FrameInterval): void;
}

export interface VideoDeviceInit {
	parent?: Device;
	/** The name of the driver */
	driver: string;
	/** The name of the device */
	name: string;
	/** Where the device is, which no other has */
	bus_info: string;
	ops: VideoCaptureOps;
	queue: VideoQueueOps;
	controls: VideoControlHandler;
}

/** A file that is open on a video device, i.e. `struct v4l2_fh` */
export interface VideoFile {
	readonly device: VideoDevice;
	readonly events: VideoEventQueue;
	priority: V4l2Priority;
}

/** Every device by number, from when it is registered until nothing has it open anymore */
const video_devices = new Map<number, VideoDevice>();

/** `/dev/video<n>`, i.e. `struct video_device` */
export class VideoDevice {
	/** Only set once it is registered */
	public number: number = -1;

	public registered: boolean = false;

	public readonly driver!: string;
	public readonly name!: string;
	public readonly bus_info!: string;
	public readonly ops!: VideoCaptureOps;
	public readonly controls!: VideoControlHandler;
	public readonly queue: VideoQueue;

	/** Woken for frames, events, and when the device goes away */
	public readonly sleep = new WaitQueue();

	public readonly files = new Set<VideoFile>();

	protected readonly parent?: Device;
	protected device?: Device;

	public constructor(init: VideoDeviceInit) {
		Object.assign(this, pick(init, 'parent', 'driver', 'name', 'bus_info', 'ops', 'controls'));
		this.queue = new VideoQueue(init.queue, this.sleep);
	}

	/** i.e. `v4l2_prio_max` */
	public get priority(): V4l2Priority {
		return Math.max(V4l2Priority.Unset, ...[...this.files].map(({ priority }) => priority));
	}

	/** @throws ENFILE when there are too many devices */
	public register(): void {
		if (this.registered) throw withErrno('EEXIST');

		let number = 0;
		while (video_devices.has(number)) number++;
		if (number >= VIDEO_NUM_DEVICES) throw withErrno('ENFILE');

		this.device = new Device({ name: 'video' + number, class: video_class, parent: this.parent, dev_t: { major: video_major, minor: number } });
		this.device.attrs = {
			name: { mode: 0o444, show: () => this.name + '\n' },
			index: { mode: 0o444, show: () => '0\n' },
		};

		this.number = number;
		this.registered = true;
		video_devices.set(number, this);

		try {
			this.device.register();
		} catch (error) {
			this.registered = false;
			video_devices.delete(number);
			throw error;
		}
	}

	/** Take the device away. Files that are open stay open, but everything about them fails with `ENODEV`. */
	public unregister(): void {
		if (!this.registered) return;
		this.registered = false;
		this.device?.unregister();
		this.queue.release();
		this.sleep.wake_up();
		this.free();
	}

	/** Let others have the number */
	protected free(): void {
		if (!this.registered && !this.files.size) video_devices.delete(this.number);
	}

	public open(file: DeviceFile<VideoFile>): void {
		if (!this.registered) throw withErrno('ENODEV');
		file.private_data = { device: this, events: new VideoEventQueue(this.sleep), priority: V4l2Priority.Interactive };
		this.files.add(file.private_data);
		this.controls.files.add(file.private_data.events);
	}

	public release(file: DeviceFile<VideoFile>): void {
		if (!this.queue.is_owned_by_other(file)) this.queue.release();
		this.files.delete(file.private_data);
		this.controls.files.delete(file.private_data.events);
		this.free();
	}
}

const v4l2_fops: FileOperations<VideoFile> = {
	open(file) {
		const device = video_devices.get(file.devt.minor);
		if (!device) throw withErrno('ENODEV');
		device.open(file);
	},
	release: file => file.private_data.device.release(file),
	read_ready: file => !file.private_data.device.registered || file.private_data.device.queue.read_ready(file),
	read: (file, buffer) => video_devdata(file).queue.read(file, buffer),
	mmap: (file, area) => video_devdata(file).queue.mmap(area),
	poll(file, events) {
		const { device, events: queue } = file.private_data;
		if (!device.registered) return EPOLLERR | EPOLLHUP | EPOLLPRI;
		return device.queue.poll(file, events) | (queue.pending ? EPOLLPRI : 0);
	},
	poll_wait: file => file.private_data.device.sleep,
	stream: true,
	ioctl: video_ioctls,
};

export function videodev_init(): void {
	char_dev.register(video_major, 'video4linux', v4l2_fops as FileOperations);
}

export function videodev_exit(): void {
	char_dev.unregister(video_major, 'video4linux');
}
