// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Media Capture, with cameras that capture a frame when they are told to.
 * This follows the specification, and what Chromium does where that is different.
 */
import { setImmediate } from 'node:timers/promises';

type Range = { min: number; max: number; step?: number };

/** What a camera can do, and what it is doing */
export interface FakeCameraInit {
	label?: string;
	capabilities?: Record<string, Range | string[]>;
	settings?: Record<string, number | string>;
}

/** The layout of a frame, for one pixel or one color sample at a time */
type Sample = (x: number, y: number) => number;

/** A frame with brightness that goes up from left to right, starting at `start` */
export class FakeFrame {
	public readonly format: VideoPixelFormat | null;
	public readonly displayWidth: number;
	public readonly displayHeight: number;
	public closed: boolean = false;
	public readonly start: number;

	public constructor(start: number, width: number, height: number, format: VideoPixelFormat | null = 'I420') {
		this.start = start;
		this.displayWidth = width;
		this.displayHeight = height;
		this.format = format;
	}

	public get visibleRect(): { x: number; y: number; width: number; height: number } {
		return { x: 0, y: 0, width: this.displayWidth, height: this.displayHeight };
	}

	public readonly luma: Sample = (x, y) => (this.start + x + y) & 0xff;
	public readonly blue: Sample = (x, y) => (this.start + 2 * x + y) & 0xff;
	public readonly red: Sample = (x, y) => (this.start + 3 * x + y) & 0xff;

	/** Rows with some space after them, since nothing says that there is none */
	protected planes(format: string): { width: number; height: number; stride: number; samples: Sample[] }[] {
		const { displayWidth: width, displayHeight: height, luma, blue, red } = this;
		const luma_plane = { width, height, stride: width + 8, samples: [luma] };
		const color_plane = (samples: Sample[], x: number, y: number) => ({
			width: width / x,
			height: height / y,
			stride: (width / x) * samples.length + 8,
			samples,
		});

		switch (format) {
			case 'I420':
				return [luma_plane, color_plane([blue], 2, 2), color_plane([red], 2, 2)];
			case 'I422':
				return [luma_plane, color_plane([blue], 2, 1), color_plane([red], 2, 1)];
			case 'I444':
				return [luma_plane, color_plane([blue], 1, 1), color_plane([red], 1, 1)];
			case 'NV12':
				return [luma_plane, color_plane([blue, red], 2, 2)];
			case 'RGBX':
			case 'BGRX':
				return [{ width, height, stride: width * 4, samples: [luma, () => 1, () => 2, () => 255] }];
			default:
				throw new DOMException(`${format} isn't supported`, 'NotSupportedError');
		}
	}

	public allocationSize({ format = this.format! }: VideoFrameCopyToOptions = {}): number {
		return this.planes(format).reduce((total, { stride, height }) => total + stride * height, 0);
	}

	public async copyTo(into: Uint8Array, { format = this.format! }: VideoFrameCopyToOptions = {}): Promise<PlaneLayout[]> {
		if (this.closed) throw new DOMException('The frame is closed', 'InvalidStateError');
		await setImmediate();
		let offset = 0;
		return this.planes(format).map(({ width, height, stride, samples }) => {
			for (let y = 0; y < height; y++)
				for (let x = 0; x < width; x++)
					for (const [i, sample] of samples.entries()) into[offset + y * stride + x * samples.length + i] = sample(x, y);
			const layout = { offset, stride };
			offset += stride * height;
			return layout;
		});
	}

	public close(): void {
		this.closed = true;
	}
}

class FakeTrack extends EventTarget {
	public readonly kind = 'video';
	public readyState: MediaStreamTrackState = 'live';
	public readonly frames = new Set<(frame: FakeFrame) => void>();
	public readonly camera: FakeCamera;
	public readonly movement: boolean;

	public constructor(camera: FakeCamera, movement: boolean) {
		super();
		this.camera = camera;
		this.movement = movement;
		camera.tracks.add(this);
	}

	public stop(): void {
		this.readyState = 'ended';
		this.camera.tracks.delete(this);
	}

	/** The camera went away by itself */
	public end(): void {
		this.stop();
		this.dispatchEvent(new Event('ended'));
	}

	public getCapabilities(): object {
		const { pan, tilt, zoom, ...others } = this.camera.capabilities;
		return this.movement ? { ...others, pan, tilt, zoom } : others;
	}

	public getSettings(): object {
		return { ...this.camera.settings, deviceId: this.camera.id };
	}

	public async applyConstraints({ advanced = [] }: { advanced?: Record<string, number | string>[] }): Promise<void> {
		await setImmediate();
		const { capabilities, settings } = this.camera;
		for (const [name, value] of advanced.flatMap(set => Object.entries(set))) {
			const capability = capabilities[name];
			const works = Array.isArray(capability)
				? capability.includes(value as string)
				: capability && capability.min <= Number(value) && Number(value) <= capability.max;
			if (!works) throw new DOMException(`${name} setting out of range`, 'OverconstrainedError');
			settings[name] = value;
		}
	}
}

export class FakeCamera {
	public readonly id: string;
	public readonly label: string;
	public readonly capabilities: Record<string, Range | string[]>;
	public readonly settings: Record<string, number | string>;
	public readonly tracks = new Set<FakeTrack>();

	/** Something other than the page is using it */
	public in_use: boolean = false;

	/** What it was opened with the last time */
	public constraints?: MediaTrackConstraints;

	public constructor(id: string, { label = 'Fake Camera', capabilities, settings }: FakeCameraInit = {}) {
		this.id = id;
		this.label = label;
		this.capabilities = { width: { min: 1, max: 1280 }, height: { min: 1, max: 720 }, frameRate: { min: 0, max: 30 }, ...capabilities };
		this.settings = { ...settings };
	}

	public get running(): boolean {
		return this.tracks.size > 0;
	}

	/** Capture a frame, and wait until everything that uses it is done @returns the frame */
	public async capture(start: number, format?: VideoPixelFormat | null, width?: number, height?: number): Promise<FakeFrame> {
		const { width: wanted_width, height: wanted_height } = this.constraints ?? {};
		const ideal = (value: ConstrainULong | undefined): number => (value as ConstrainULongRange).ideal!;
		const frame = new FakeFrame(start, width ?? ideal(wanted_width), height ?? ideal(wanted_height), format);
		for (const track of this.tracks) for (const receive of track.frames) receive(frame);
		for (let i = 0; i < 10; i++) await setImmediate();
		return frame;
	}
}

/** What `MediaStreamTrackProcessor` is */
export class FakeTrackProcessor {
	public readonly readable: ReadableStream<FakeFrame>;

	public constructor({ track }: { track: FakeTrack }) {
		let receive: (frame: FakeFrame) => void;
		this.readable = new ReadableStream({
			start(controller) {
				receive = frame => controller.enqueue(frame);
				track.frames.add(receive);
			},
			cancel: () => void track.frames.delete(receive),
		});
	}
}

/** The cameras of a computer, and what the browser lets a page do with them */
export class FakeMediaDevices extends EventTarget {
	public readonly cameras: FakeCamera[] = [];
	public permission: { camera: PermissionState; movement: PermissionState } = { camera: 'prompt', movement: 'prompt' };
	public answer: PermissionState = 'granted';
	public prompts: number = 0;

	/** Set to keep `getUserMedia` from finishing until it resolves */
	public delay?: Promise<void>;

	protected readonly status = Object.assign(new EventTarget(), { state: 'prompt' });

	public readonly permissions = {
		query: ({ name, panTiltZoom }: { name: string; panTiltZoom?: boolean }) => {
			if (name != 'camera') return Promise.reject(new TypeError(name));
			if (panTiltZoom) return Promise.resolve({ state: this.permission.movement });
			this.status.state = this.permission.camera;
			return Promise.resolve(this.status);
		},
	};

	public plug(init?: FakeCameraInit): FakeCamera {
		const camera = new FakeCamera(`camera-${this.cameras.length}`, init);
		this.cameras.push(camera);
		this.dispatchEvent(new Event('devicechange'));
		return camera;
	}

	public unplug(camera: FakeCamera): void {
		this.cameras.splice(this.cameras.indexOf(camera), 1);
		for (const track of [...camera.tracks]) track.end();
		this.dispatchEvent(new Event('devicechange'));
	}

	/** Take the permission back, like in the settings of a browser */
	public revoke(): void {
		this.permission.camera = this.status.state = 'denied';
		for (const camera of this.cameras) for (const track of [...camera.tracks]) track.end();
		this.status.dispatchEvent(new Event('change'));
	}

	public async enumerateDevices(): Promise<object[]> {
		await setImmediate();
		if (this.permission.camera != 'granted') return this.cameras.length ? [{ kind: 'videoinput', deviceId: '', label: '' }] : [];
		return [
			{ kind: 'audioinput', deviceId: 'microphone', label: 'Fake Microphone' },
			...this.cameras.map(({ id, label, capabilities: { width, height, frameRate } }) => ({
				kind: 'videoinput',
				deviceId: id,
				label,
				getCapabilities: () => ({ width, height, frameRate }),
			})),
		];
	}

	public async getUserMedia({ video }: { video: MediaTrackConstraints & { pan?: boolean } }): Promise<{ getVideoTracks(): FakeTrack[] }> {
		await setImmediate();
		const names = video.pan ? (['camera', 'movement'] as const) : (['camera'] as const);
		if (names.some(name => this.permission[name] == 'prompt')) {
			this.prompts++;
			for (const name of names) this.permission[name] = this.answer;
		}
		await this.delay;
		if (names.some(name => this.permission[name] == 'denied')) throw new DOMException('Permission denied', 'NotAllowedError');
		if (!this.cameras.length) throw new DOMException('Requested device not found', 'NotFoundError');

		const { exact } = (video.deviceId ?? {}) as ConstrainDOMStringParameters;
		const camera = exact === undefined ? this.cameras[0] : this.cameras.find(({ id }) => id == exact);
		if (!camera) throw new DOMException('', 'OverconstrainedError');
		if (camera.in_use) throw new DOMException('Could not start video source', 'NotReadableError');

		camera.constraints = video;
		const track = new FakeTrack(camera, !!video.pan);
		return { getVideoTracks: () => [track] };
	}
}
