// SPDX-License-Identifier: LGPL-3.0-or-later
import * as v4l2 from '@zenfs/linux/uapi/videodev2';
import { withErrno } from 'kerium';
import { warn } from 'kerium/log';
import type { Device } from '../../../device.js';
import { ktime_get } from '../../../timer.js';
import type { VideoControl } from '../v4l2-core/ctrls.js';
import { VideoControlHandler } from '../v4l2-core/ctrls.js';
import type { FrameInterval, FrameSize, PixelFormat } from '../v4l2-core/dev.js';
import { VideoDevice } from '../v4l2-core/dev.js';
import type { CameraCapabilities, CameraSettings } from './api.js';
import { camera_error, camera_permission, movement_constraints } from './api.js';
import { camera_controls, control_constraints, control_value } from './controls.js';
import { bytes_per_line, image_size, pixel_formats, read_frame } from './convert.js';
import { track_frames } from './frames.js';

/** Browsers only say how big frames can be, and scale them to any size below that */
const common_sizes: readonly FrameSize[] = [
	{ width: 160, height: 120 },
	{ width: 176, height: 144 },
	{ width: 320, height: 180 },
	{ width: 320, height: 240 },
	{ width: 352, height: 288 },
	{ width: 640, height: 360 },
	{ width: 640, height: 480 },
	{ width: 800, height: 600 },
	{ width: 960, height: 540 },
	{ width: 1280, height: 720 },
	{ width: 1280, height: 960 },
	{ width: 1600, height: 1200 },
	{ width: 1920, height: 1080 },
	{ width: 2560, height: 1440 },
	{ width: 3840, height: 2160 },
];

/** In frames per second, with the fastest first */
const common_rates = [120, 60, 50, 30, 25, 24, 20, 15, 10, 5];

const default_size: FrameSize = { width: 640, height: 480 };

/** What cameras are taken to be able to do until the browser says otherwise */
const default_limits = { width: 1280, height: 720, frameRate: 30 };

/** How many pixels are in only one of two images in the same corner */
function size_difference(a: FrameSize, b: FrameSize): number {
	const shared = Math.min(a.width, b.width) * Math.min(a.height, b.height);
	return a.width * a.height + b.width * b.height - 2 * shared;
}

/** The one with the lowest distance */
function closest<T>(list: readonly T[], distance: (entry: T) => number): T {
	return list.reduce((best, entry) => (distance(entry) < distance(best) ? entry : best));
}

/** What the browser says about a camera, which it says more of once it was used */
export interface CameraDetails {
	capabilities: CameraCapabilities;
	settings: CameraSettings;
}

/** A camera that the page can use, which only runs while something streams from its device */
export class Camera {
	public readonly device: VideoDevice;

	protected readonly controls: VideoControlHandler;
	protected capabilities: CameraCapabilities = {};
	protected format: PixelFormat;
	protected interval?: FrameInterval;

	/** Aborted when streaming stops */
	protected running?: AbortController;

	/** Set while the camera is running */
	protected track?: MediaStreamTrack;

	/** @param details if the camera was used already */
	public constructor(
		protected readonly info: MediaDeviceInfo,
		parent: Device,
		bus_info: string,
		details?: CameraDetails
	) {
		this.controls = new VideoControlHandler({ get: control => this.get_control(control), apply: controls => this.apply(controls) });
		if ('getCapabilities' in info) this.capabilities = (info as InputDeviceInfo).getCapabilities();
		if (details) this.learn(details);
		this.format = this.try_format({ ...default_size, pixelformat: pixel_formats[0] });

		this.device = new VideoDevice({
			parent,
			driver: 'webcam',
			name: info.label || 'Camera',
			bus_info,
			controls: this.controls,
			ops: {
				formats: () => pixel_formats,
				sizes: () => this.sizes(),
				intervals: () => this.intervals(),
				get_format: () => this.format,
				try_format: wanted => this.try_format(wanted),
				set_format: format => void (this.format = format),
				get_interval: () => this.interval ?? this.default_interval(),
				set_interval: wanted => this.set_interval(wanted),
			},
			queue: {
				queue_setup: () => this.format.sizeimage,
				start_streaming: () => this.start(),
				stop_streaming: () => this.stop(),
			},
		});
	}

	public learn({ capabilities, settings }: CameraDetails): void {
		this.capabilities = { ...this.capabilities, ...capabilities };
		for (const control of camera_controls(capabilities, settings)) this.controls.add(control);
	}

	protected sizes(): FrameSize[] {
		const limit = (name: 'width' | 'height'): number => Math.floor((this.capabilities[name]?.max ?? default_limits[name]) / 2) * 2;
		const largest: FrameSize = { width: limit('width'), height: limit('height') };
		const smaller = common_sizes.filter(({ width, height }) => width <= largest.width && height <= largest.height);
		return smaller.some(size => !size_difference(size, largest)) ? smaller : [...smaller, largest];
	}

	protected intervals(): FrameInterval[] {
		const { max = default_limits.frameRate } = this.capabilities.frameRate ?? {};
		const fastest = Math.max(1, Math.round(max));
		return [...new Set([fastest, ...common_rates.filter(rate => rate <= fastest)])].map(rate => ({ numerator: 1, denominator: rate }));
	}

	protected default_interval(): FrameInterval {
		return closest(this.intervals(), ({ denominator }) => Math.abs(denominator - default_limits.frameRate));
	}

	protected set_interval({ numerator, denominator }: FrameInterval): void {
		const wanted = numerator / denominator;
		if (!numerator || !denominator) this.interval = undefined;
		else this.interval = closest(this.intervals(), interval => Math.abs(interval.numerator / interval.denominator - wanted));
	}

	protected try_format({ width, height, pixelformat }: Pick<PixelFormat, 'width' | 'height' | 'pixelformat'>): PixelFormat {
		if (!pixel_formats.includes(pixelformat)) pixelformat = pixel_formats[0];
		const size = closest(this.sizes(), size => size_difference(size, { width, height }));
		return {
			...size,
			pixelformat,
			bytesperline: bytes_per_line(pixelformat, size),
			sizeimage: image_size(pixelformat, size),
			colorspace: v4l2.Colorspace.Srgb,
		};
	}

	protected get_control(control: VideoControl): number | undefined {
		return this.track && control_value(control, this.capabilities, this.track.getSettings());
	}

	/** Controls that are set while the camera isn't running are applied once it does */
	protected async apply(controls: readonly VideoControl[]): Promise<void> {
		try {
			await this.track?.applyConstraints({ advanced: [control_constraints(controls, this.capabilities)] });
		} catch (error) {
			throw camera_error(error);
		}
	}

	protected async open(): Promise<MediaStreamTrack> {
		const { width, height } = this.format;
		const { numerator, denominator } = this.interval ?? this.default_interval();
		const can_move = (await camera_permission(true))?.state == 'granted';

		try {
			const stream = await navigator.mediaDevices.getUserMedia({
				video: {
					deviceId: { exact: this.info.deviceId },
					width: { ideal: width },
					height: { ideal: height },
					frameRate: { ideal: denominator / numerator },
					...(can_move && movement_constraints),
				},
			});
			return stream.getVideoTracks()[0];
		} catch (error) {
			// The only thing that has to match is which camera it is
			if ((error as Error).name == 'OverconstrainedError') throw withErrno('ENODEV');
			throw camera_error(error);
		}
	}

	protected async start(): Promise<void> {
		const running = new AbortController();
		const { signal } = running;
		this.running = running;

		const track = await this.open();
		if (signal.aborted) {
			track.stop();
			throw withErrno('ENODEV');
		}

		this.track = track;
		track.addEventListener('ended', () => this.device.queue.error(), { signal });
		this.learn({ capabilities: track.getCapabilities(), settings: track.getSettings() });

		try {
			await this.controls.restore();
		} catch (error) {
			warn(`webcam: ${this.device.name}: failed to restore controls: ${String(error)}`);
		}

		if (!signal.aborted) void this.capture(track, signal);
	}

	protected stop(): void {
		this.running?.abort();
		this.track?.stop();
		this.running = this.track = undefined;
	}

	protected async capture(track: MediaStreamTrack, signal: AbortSignal): Promise<void> {
		const { format } = this;
		const { queue, name } = this.device;
		let captured = 0;

		try {
			for await (const source of track_frames(track, signal)) {
				const timestamp = ktime_get();
				const sequence = captured++;
				const buffer = queue.next();
				if (!buffer) continue;

				const data = await read_frame(source, format.pixelformat, format);
				if (signal.aborted) return;
				queue.finish(buffer, { data, sequence, timestamp });
			}
		} catch (error) {
			if (!signal.aborted) warn(`webcam: ${name}: failed to capture: ${String(error)}`);
		}

		if (!signal.aborted) queue.error();
	}
}
