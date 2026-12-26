// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_NONBLOCK, O_RDWR } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import {
	EPOLLERR,
	EPOLLHUP,
	EPOLLIN,
	EPOLLPRI,
	request_camera_access,
	Signal,
	video_class,
	videodev,
	wait_for_device_probe,
	webcam,
} from '@zenfs/linux';
import { MapFlag } from '@zenfs/linux/uapi/abi';
import { gather_ioctl, ioctl_layout, scatter_ioctl } from '@zenfs/linux/uapi/ioctl';
import * as uapi from '@zenfs/linux/uapi/videodev2';
import { V4l2BufferFlag, V4l2ControlId, V4l2Memory, V4l2PixelFormat, VideoIoctl } from '@zenfs/linux/uapi/videodev2';
import { Errno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, suite, test } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { boot, make_memory, make_process, region_of, syscall } from './common.ts';
import type { FakeCamera, FakeCameraInit } from './fakes/media_devices.ts';
import { FakeMediaDevices, FakeTrackProcessor } from './fakes/media_devices.ts';
import type { Call } from './guest/wasm.ts';
import { assemble, start_program } from './guest/wasm.ts';

const node = '/dev/video0';
const request_path = '/sys/devices/platform/webcam/request';
const capture = 1;

let media: FakeMediaDevices;

const provide = (target: object, name: string, value: unknown): void => void Object.defineProperty(target, name, { value, configurable: true });
const globals = [
	[navigator, 'mediaDevices'],
	[navigator, 'permissions'],
	[globalThis, 'MediaStreamTrackProcessor'],
] as const;
const originals = globals.map(([target, name]) => Object.getOwnPropertyDescriptor(target, name));

before(boot);
after(() => {
	for (const [i, [target, name]] of globals.entries()) {
		Reflect.deleteProperty(target, name);
		if (originals[i]) Object.defineProperty(target, name, originals[i]);
	}
});

async function load(): Promise<void> {
	provide(navigator, 'mediaDevices', media);
	provide(navigator, 'permissions', media.permissions);
	provide(globalThis, 'MediaStreamTrackProcessor', FakeTrackProcessor);
	await videodev.init();
	await webcam.init();
	await wait_for_device_probe();
}

async function unload(): Promise<void> {
	if (webcam.state == 'live') await webcam.dispose();
	if (videodev.state == 'live') await videodev.dispose();
}

/** Wait for things that happen on their own */
async function settle(): Promise<void> {
	for (let i = 0; i < 20; i++) await setImmediate();
}

const nodes = (): string[] => fs.readdirSync('/dev').filter(name => name.startsWith('video'));

const open = (proc: Process, flags: number = O_RDWR): Promise<number> => syscall(proc, 'open', node, flags, 0);

/** Make an ioctl @returns its answer */
async function ask<T = never>(proc: Process, fd: number, command: VideoIoctl, argument?: object | number): Promise<T> {
	assert.equal(await syscall(proc, 'ioctl', fd, command, argument), 0, VideoIoctl[command]);
	return ioctl_layout(command)?.answer?.decode(region_of(proc)) as T;
}

/** Make an ioctl that fails @returns how */
async function fail(proc: Process, fd: number, command: VideoIoctl, argument?: object | number): Promise<string> {
	return Errno[-(await syscall(proc, 'ioctl', fd, command, argument))];
}

const buffer_of = (index: number, extra: object = {}): object => ({ index, type: capture, memory: V4l2Memory.Mmap, ...extra });

async function poll(proc: Process, fd: number, events: number, timeout: number): Promise<number> {
	await syscall(proc, 'poll', [{ fd, events }], timeout);
	return new Uint16Array(region_of(proc).buffer)[0];
}

/** Get ready to stream small YUYV frames, with everything queued */
async function start(proc: Process, flags?: number, pixelformat: number = V4l2PixelFormat.Yuyv): Promise<number> {
	const fd = await open(proc, flags);
	await ask(proc, fd, VideoIoctl.SetFormat, { type: capture, width: 160, height: 120, pixelformat });
	await ask(proc, fd, VideoIoctl.RequestBuffers, { count: 2, type: capture, memory: V4l2Memory.Mmap });
	for (const index of [0, 1]) await ask(proc, fd, VideoIoctl.QueueBuffer, buffer_of(index));
	await ask(proc, fd, VideoIoctl.StreamOn, capture);
	return fd;
}

/** The first pixels of a YUYV frame */
function yuyv_start(start: number): number[] {
	return [start, start, start + 1, start, start + 2, start + 2, start + 3, start + 3];
}

suite('Layouts', () => {
	/** What the compiler says about `linux/videodev2.h` for WALI */
	const commands: [VideoIoctl, number][] = [
		[VideoIoctl.QueryCapabilities, 0x80685600],
		[VideoIoctl.EnumerateFormats, 0xc0405602],
		[VideoIoctl.GetFormat, 0xc0cc5604],
		[VideoIoctl.SetFormat, 0xc0cc5605],
		[VideoIoctl.RequestBuffers, 0xc0145608],
		[VideoIoctl.QueryBuffer, 0xc0585609],
		[VideoIoctl.QueueBuffer, 0xc058560f],
		[VideoIoctl.DequeueBuffer, 0xc0585611],
		[VideoIoctl.StreamOn, 0x40045612],
		[VideoIoctl.StreamOff, 0x40045613],
		[VideoIoctl.GetParameters, 0xc0cc5615],
		[VideoIoctl.SetParameters, 0xc0cc5616],
		[VideoIoctl.EnumerateInputs, 0xc050561a],
		[VideoIoctl.GetControl, 0xc008561b],
		[VideoIoctl.SetControl, 0xc008561c],
		[VideoIoctl.QueryControl, 0xc0445624],
		[VideoIoctl.QueryMenu, 0xc02c5625],
		[VideoIoctl.GetInput, 0x80045626],
		[VideoIoctl.SetInput, 0xc0045627],
		[VideoIoctl.TryFormat, 0xc0cc5640],
		[VideoIoctl.GetPriority, 0x80045643],
		[VideoIoctl.SetPriority, 0x40045644],
		[VideoIoctl.GetExtendedControls, 0xc0185647],
		[VideoIoctl.SetExtendedControls, 0xc0185648],
		[VideoIoctl.TryExtendedControls, 0xc0185649],
		[VideoIoctl.EnumerateFrameSizes, 0xc02c564a],
		[VideoIoctl.EnumerateFrameIntervals, 0xc034564b],
		[VideoIoctl.DequeueEvent, 0x80885659],
		[VideoIoctl.SubscribeEvent, 0x4020565a],
		[VideoIoctl.UnsubscribeEvent, 0x4020565b],
		[VideoIoctl.CreateBuffers, 0xc0f8565c],
		[VideoIoctl.QueryExtendedControl, 0xc0e85667],
	];

	test('ioctl numbers', () => {
		for (const [command, number] of commands) assert.equal(command.toString(16), number.toString(16), VideoIoctl[command]);
	});

	test('fields', () => {
		const offset_of = (struct: { new (buffer: ArrayBuffer): object; readonly size: number }, field: string): number => {
			const bytes = new Uint8Array(struct.size);
			Object.assign(new struct(bytes.buffer), { [field]: field == 'std' ? 1n : 1 });
			return bytes.indexOf(1);
		};
		assert.deepEqual(
			['sec', 'timecode', 'memory', 'm', 'length', 'request_fd'].map(field => offset_of(uapi.V4l2Buffer, field)),
			[24, -1, 60, 64, 72, 80]
		);
		assert.equal(offset_of(uapi.V4l2Input, 'std'), 48);
		assert.deepEqual(
			['changes', 'pending', 'sec', 'id'].map(field => offset_of(uapi.V4l2Event, field)),
			[8, 72, 80, 96]
		);
		assert.deepEqual(
			['type', 'capabilities'].map(field => offset_of(uapi.V4l2CreateBuffers, field)),
			[12, 216]
		);
	});
});

suite('Permission', () => {
	beforeEach(() => void (media = new FakeMediaDevices()));
	afterEach(unload);

	test('that the page has gives it cameras from the start', async () => {
		media.permission.camera = 'granted';
		media.plug();
		media.plug({ label: 'Another' });
		await load();
		assert.deepEqual(nodes(), ['video0', 'video1']);
		assert.equal(media.prompts, 0);
		assert.equal(media.cameras[0].constraints, undefined);
		assert.equal(fs.readFileSync('/sys/class/video4linux/video1/name', 'utf8'), 'Another\n');
		assert.equal(fs.readFileSync('/sys/class/video4linux/video1/index', 'utf8'), '0\n');
		assert.equal(fs.readFileSync('/sys/class/video4linux/video1/dev', 'utf8'), '81:1\n');
		assert.equal(fs.realpathSync('/sys/class/video4linux/video0'), '/sys/devices/platform/webcam/video4linux/video0');
	});

	test('has to be requested otherwise', async () => {
		const camera = media.plug({ capabilities: { zoom: { min: 1, max: 4, step: 0.1 } } });
		await load();
		assert.deepEqual(nodes(), []);
		await request_camera_access();
		assert.deepEqual(nodes(), ['video0']);
		assert.equal(camera.running, false);
		assert.equal(media.permission.movement, 'prompt');
		await request_camera_access({ movement: true });
		assert.equal(media.prompts, 2);
		const proc = make_process();
		const { maximum } = await ask<uapi.V4l2QueryControl>(proc, await open(proc), VideoIoctl.QueryControl, { id: V4l2ControlId.ZoomAbsolute });
		assert.equal(maximum, 40);
		proc.exit();
	});

	test('can be requested through sysfs', async () => {
		media.plug();
		await load();
		assert.throws(() => fs.writeFileSync(request_path, '\n'), { code: 'ENOTSUP' });
		await assert.rejects(fs.promises.writeFile(request_path, 'nonsense'), { code: 'EINVAL' });
		await fs.promises.writeFile(request_path, 'movement\n');
		assert.deepEqual([media.permission.movement, nodes()], ['granted', ['video0']]);
	});

	test('can be refused, or there can be no camera', async () => {
		await load();
		await assert.rejects(request_camera_access(), { code: 'ENODEV' });
		media.plug();
		media.permission.camera = 'denied';
		await assert.rejects(request_camera_access(), { code: 'EACCES' });
		assert.deepEqual(nodes(), []);
	});

	test('that is taken back takes the cameras away', async () => {
		media.permission.camera = 'granted';
		media.plug();
		await load();
		const proc = make_process();
		const fd = await start(proc);
		const waiting = syscall(proc, 'ioctl', fd, VideoIoctl.DequeueBuffer, buffer_of(0));
		media.revoke();
		assert.equal(await waiting, -Errno.EIO);
		await settle();
		assert.deepEqual(nodes(), []);
		assert.equal(await fail(proc, fd, VideoIoctl.QueryCapabilities), 'ENODEV');
		proc.exit();
	});

	test('that comes after the module is gone is not used', async () => {
		media.plug();
		await load();
		const requesting = request_camera_access();
		await unload();
		await assert.rejects(requesting, { code: 'ENODEV' });
		assert.deepEqual([nodes(), media.cameras[0].running], [[], false]);
	});

	test('a host without the API', async () => {
		provide(navigator, 'mediaDevices', undefined);
		await videodev.init();
		await webcam.init();
		assert.equal(fs.existsSync('/sys/devices/platform/webcam'), false);
		await assert.rejects(request_camera_access(), { code: 'ENODEV' });
	});
});

suite('Cameras', () => {
	let camera: FakeCamera;
	let proc: Process;

	const automatic: FakeCameraInit = {
		label: 'Fake Camera',
		capabilities: {
			brightness: { min: -64, max: 64, step: 1 },
			exposureMode: ['manual', 'continuous'],
			exposureTime: { min: 10, max: 100, step: 5 },
			focusMode: ['continuous'],
			focusDistance: { min: 0, max: 2, step: 0.01 },
		},
		settings: { brightness: 0, exposureMode: 'continuous', exposureTime: 50, focusMode: 'continuous', focusDistance: 0.5 },
	};

	beforeEach(async () => {
		media = new FakeMediaDevices();
		media.permission.camera = 'granted';
		camera = media.plug(automatic);
		await load();
		proc = make_process();
	});

	afterEach(async () => {
		proc.exit();
		await settle();
		assert.equal(camera.running, false);
		await unload();
		assert.deepEqual([nodes(), [...video_class.children.keys()]], [[], []]);
	});

	test('capabilities and inputs', async () => {
		const fd = await open(proc);
		const info = await ask<uapi.V4l2CapabilityInfo>(proc, fd, VideoIoctl.QueryCapabilities);
		assert.deepEqual([info.driver, info.card, info.bus_info], ['webcam', 'Fake Camera', 'platform:webcam-000']);
		assert.deepEqual([info.capabilities, info.device_caps], [0x85200001, 0x05200001]);

		const input = await ask<uapi.V4l2Input>(proc, fd, VideoIoctl.EnumerateInputs, { index: 0 });
		assert.deepEqual([input.name, input.type], ['Camera 1', uapi.V4l2InputType.Camera]);
		assert.equal(await fail(proc, fd, VideoIoctl.EnumerateInputs, { index: 1 }), 'EINVAL');
		await ask(proc, fd, VideoIoctl.GetInput);
		await ask(proc, fd, VideoIoctl.SetInput, 0);
		assert.equal(await fail(proc, fd, VideoIoctl.SetInput, 1), 'EINVAL');
		assert.equal(await syscall(proc, 'ioctl', fd, 0x5678, undefined), -Errno.ENOTTY);
		assert.equal(await syscall(proc, 'write', fd, new Uint8Array(4), -1), -Errno.EINVAL);
	});

	test('formats', async () => {
		const fd = await open(proc);
		const formats: string[] = [];
		for (let index = 0; ; index++) {
			const result = await syscall(proc, 'ioctl', fd, VideoIoctl.EnumerateFormats, { index, type: capture });
			if (result) {
				assert.equal(result, -Errno.EINVAL);
				break;
			}
			const { pixelformat, description } = ioctl_layout(VideoIoctl.EnumerateFormats)!.answer!.decode(
				region_of(proc)
			) as uapi.V4l2FormatDescription;
			formats.push(String.fromCharCode(...new Uint8Array(new Uint32Array([pixelformat]).buffer)) + ' ' + description);
		}
		assert.deepEqual(formats.slice(0, 4), ['YUYV YUYV 4:2:2', 'NV12 Y/UV 4:2:0', 'YU12 Planar YUV 4:2:0', 'XR24 32-bit BGRX 8-8-8-8']);
		assert.equal(await fail(proc, fd, VideoIoctl.EnumerateFormats, { index: 0, type: 2 }), 'EINVAL');

		const get = async (): Promise<number[]> => {
			const format = await ask<uapi.V4l2Format>(proc, fd, VideoIoctl.GetFormat, { type: capture });
			return [format.width, format.height, format.pixelformat, format.bytesperline, format.sizeimage, format.field, format.colorspace];
		};
		assert.deepEqual(await get(), [640, 480, V4l2PixelFormat.Yuyv, 1280, 614400, 1, 8]);

		const wanted = { type: capture, width: 1300, height: 700, pixelformat: V4l2PixelFormat.Nv12 };
		const tried = await ask<uapi.V4l2Format>(proc, fd, VideoIoctl.TryFormat, wanted);
		assert.deepEqual([tried.width, tried.height, tried.bytesperline, tried.sizeimage, tried.priv], [1280, 720, 1280, 1382400, 0xfeedcafe]);
		assert.equal((await get())[0], 640);
		await ask(proc, fd, VideoIoctl.SetFormat, { ...wanted, pixelformat: uapi.v4l2_fourcc('MJPG') });
		assert.deepEqual((await get()).slice(0, 3), [1280, 720, V4l2PixelFormat.Yuyv]);
		assert.equal(await fail(proc, fd, VideoIoctl.SetFormat, { ...wanted, type: 9 }), 'EINVAL');
	});

	test('sizes and intervals', async () => {
		const fd = await open(proc);
		const pixel_format = V4l2PixelFormat.Yuyv;
		const size = await ask<uapi.V4l2FrameSize>(proc, fd, VideoIoctl.EnumerateFrameSizes, { index: 0, pixel_format });
		assert.deepEqual([size.type, size.width, size.height], [1, 160, 120]);
		assert.equal(await fail(proc, fd, VideoIoctl.EnumerateFrameSizes, { index: 99, pixel_format }), 'EINVAL');
		assert.equal(await fail(proc, fd, VideoIoctl.EnumerateFrameSizes, { index: 0, pixel_format: 1 }), 'EINVAL');

		const argument = { index: 0, pixel_format, width: 160, height: 120 };
		const interval = await ask<uapi.V4l2FrameInterval>(proc, fd, VideoIoctl.EnumerateFrameIntervals, argument);
		assert.deepEqual([interval.type, interval.numerator, interval.denominator], [1, 1, 30]);
		assert.equal(await fail(proc, fd, VideoIoctl.EnumerateFrameIntervals, { ...argument, width: 161 }), 'EINVAL');

		const set = async (numerator: number, denominator: number): Promise<number[]> => {
			const answer = await ask<uapi.V4l2StreamParameters>(proc, fd, VideoIoctl.SetParameters, { type: capture, numerator, denominator });
			return [answer.numerator, answer.denominator];
		};
		assert.deepEqual(await set(1, 14), [1, 15]);
		assert.deepEqual(await set(0, 0), [1, 30]);
		assert.deepEqual(await set(2, 20), [1, 10]);
		const parameters = await ask<uapi.V4l2StreamParameters>(proc, fd, VideoIoctl.GetParameters, { type: capture });
		assert.deepEqual([parameters.capability, parameters.denominator], [uapi.V4L2_CAP_TIMEPERFRAME, 10]);

		await ask(proc, fd, VideoIoctl.RequestBuffers, { count: 2, type: capture, memory: V4l2Memory.Mmap });
		await ask(proc, fd, VideoIoctl.StreamOn, capture);
		assert.deepEqual(camera.constraints?.frameRate, { ideal: 10 });
		assert.equal(await fail(proc, fd, VideoIoctl.SetParameters, { type: capture, numerator: 1, denominator: 5 }), 'EBUSY');
	});

	test('buffers', async () => {
		const fd = await open(proc);
		const request = (count: number, memory: number = V4l2Memory.Mmap, type: number = capture): object => ({ count, memory, type });
		const { count, capabilities } = await ask<uapi.V4l2RequestBuffers>(proc, fd, VideoIoctl.RequestBuffers, request(1));
		assert.deepEqual([count, capabilities], [2, 0x13]);
		assert.equal((await ask<uapi.V4l2RequestBuffers>(proc, fd, VideoIoctl.RequestBuffers, request(100))).count, 32);
		assert.equal((await ask<uapi.V4l2RequestBuffers>(proc, fd, VideoIoctl.RequestBuffers, request(3))).count, 3);
		assert.equal(await fail(proc, fd, VideoIoctl.RequestBuffers, request(3, V4l2Memory.DmaBuffer)), 'EINVAL');
		assert.equal(await fail(proc, fd, VideoIoctl.RequestBuffers, request(3, V4l2Memory.Mmap, 2)), 'EINVAL');

		const buffer = await ask<uapi.V4l2Buffer>(proc, fd, VideoIoctl.QueryBuffer, { index: 2, type: capture });
		assert.deepEqual([buffer.length, buffer.m, buffer.flags, buffer.memory], [614400, 0x10000, V4l2BufferFlag.TimestampMonotonic, 1]);
		assert.equal(await fail(proc, fd, VideoIoctl.QueryBuffer, { index: 3, type: capture }), 'EINVAL');
		assert.equal(await fail(proc, fd, VideoIoctl.SetFormat, { type: capture, width: 160, height: 120, pixelformat: 0 }), 'EBUSY');

		const added = await ask<uapi.V4l2CreateBuffers>(proc, fd, VideoIoctl.CreateBuffers, { ...request(40), sizeimage: 700000 });
		assert.deepEqual([added.index, added.count, added.max_num_buffers, added.sizeimage], [3, 29, 32, 700000]);
		assert.equal(await fail(proc, fd, VideoIoctl.CreateBuffers, { ...request(1), sizeimage: 700000 }), 'ENOBUFS');
		await ask(proc, fd, VideoIoctl.RequestBuffers, request(2));
		assert.equal(await fail(proc, fd, VideoIoctl.CreateBuffers, { ...request(1), sizeimage: 100 }), 'EINVAL');

		const other = make_process();
		const other_fd = await open(other);
		assert.equal(await fail(other, other_fd, VideoIoctl.RequestBuffers, request(2)), 'EBUSY');
		assert.equal(await fail(other, other_fd, VideoIoctl.StreamOn, capture), 'EBUSY');
		assert.equal(await syscall(other, 'read', other_fd, 10, -1), -Errno.EBUSY);
		await ask(proc, fd, VideoIoctl.RequestBuffers, request(0));
		await ask(other, other_fd, VideoIoctl.RequestBuffers, request(2));
		other.exit();
	});

	test('streaming', async () => {
		const fd = await open(proc);
		assert.equal(await fail(proc, fd, VideoIoctl.StreamOn, capture), 'EINVAL');
		assert.equal(await fail(proc, fd, VideoIoctl.DequeueBuffer, buffer_of(0)), 'EINVAL');
		await syscall(proc, 'close', fd);

		const streaming = await start(proc);
		assert.equal(camera.running, true);
		assert.deepEqual([camera.constraints?.width, camera.constraints?.height], [{ ideal: 160 }, { ideal: 120 }]);
		assert.equal(await fail(proc, streaming, VideoIoctl.QueueBuffer, buffer_of(0)), 'EINVAL');
		assert.equal(await fail(proc, streaming, VideoIoctl.QueueBuffer, buffer_of(0, { memory: V4l2Memory.UserPointer })), 'EINVAL');
		assert.equal(await fail(proc, streaming, VideoIoctl.RequestBuffers, { count: 2, type: capture, memory: 1 }), 'EBUSY');
		assert.equal(await syscall(proc, 'read', streaming, 10, -1), -Errno.EBUSY);

		const waiting = syscall(proc, 'ioctl', streaming, VideoIoctl.DequeueBuffer, buffer_of(0));
		const now = performance.timeOrigin + performance.now();
		const frame = await camera.capture(10);
		assert.equal(await waiting, 0);
		assert.equal(frame.closed, true);
		const buffer = ioctl_layout(VideoIoctl.DequeueBuffer)!.answer!.decode(region_of(proc)) as uapi.V4l2Buffer;
		assert.deepEqual([buffer.index, buffer.bytesused, buffer.sequence, buffer.field], [0, 38400, 0, 1]);
		assert.equal(buffer.flags, V4l2BufferFlag.TimestampMonotonic);
		assert.ok(Math.abs(buffer.sec * 1000 + buffer.usec / 1000 - now) < 1000);

		// Two more frames than there are buffers for
		for (const start of [20, 30, 40]) await camera.capture(start);
		assert.equal((await ask<uapi.V4l2Buffer>(proc, streaming, VideoIoctl.DequeueBuffer, buffer_of(0))).sequence, 1);
		await ask(proc, streaming, VideoIoctl.QueueBuffer, buffer_of(1));
		await camera.capture(50);
		const { index, sequence } = await ask<uapi.V4l2Buffer>(proc, streaming, VideoIoctl.DequeueBuffer, buffer_of(0));
		assert.deepEqual([index, sequence], [1, 4]);

		await ask(proc, streaming, VideoIoctl.StreamOff, capture);
		assert.equal(camera.running, false);
		assert.equal(await fail(proc, streaming, VideoIoctl.DequeueBuffer, buffer_of(0)), 'EINVAL');
	});

	test('polling and not blocking', async () => {
		const fd = await start(proc, O_RDWR | O_NONBLOCK);
		assert.equal(await fail(proc, fd, VideoIoctl.DequeueBuffer, buffer_of(0)), 'EAGAIN');
		assert.equal(await poll(proc, fd, EPOLLIN, 0), 0);
		const polling = poll(proc, fd, EPOLLIN, -1);
		await camera.capture(1);
		assert.equal(await polling, EPOLLIN);
		await ask(proc, fd, VideoIoctl.DequeueBuffer, buffer_of(0));
		await ask(proc, fd, VideoIoctl.StreamOff, capture);
		assert.equal(await poll(proc, fd, EPOLLIN, 0), EPOLLERR);
	});

	test('a signal interrupts waiting', async () => {
		const fd = await start(proc);
		proc.set_action(Signal.USR1, { handler: 5, flags: 0, restorer: 0, mask: 0n });
		const waiting = syscall(proc, 'ioctl', fd, VideoIoctl.DequeueBuffer, buffer_of(0));
		await setImmediate();
		proc.kill(Signal.USR1);
		assert.equal(await waiting, -Errno.EINTR);
		await camera.capture(1);
		await ask(proc, fd, VideoIoctl.DequeueBuffer, buffer_of(0));
	});

	test('memory of the program', async () => {
		const fd = await open(proc);
		const size = 160 * 120 * 2;
		await ask(proc, fd, VideoIoctl.SetFormat, { type: capture, width: 160, height: 120, pixelformat: V4l2PixelFormat.Yuyv });
		await ask(proc, fd, VideoIoctl.RequestBuffers, { count: 2, type: capture, memory: V4l2Memory.UserPointer });

		const memory = make_memory(size + 4096);
		assert.throws(() => gather_ioctl(VideoIoctl.QueueBuffer, 0, memory), { code: 'EFAULT' });

		const at = 8;
		const describe = (m: number, length: number): unknown => {
			const buffer = new uapi.V4l2Buffer(memory.bytes.buffer, at);
			Object.assign(buffer, { index: 0, type: capture, memory: V4l2Memory.UserPointer, m, length });
			return gather_ioctl(VideoIoctl.QueueBuffer, at, memory);
		};
		assert.equal(await fail(proc, fd, VideoIoctl.QueueBuffer, describe(4096, size - 1) as object), 'EINVAL');
		assert.equal(await fail(proc, fd, VideoIoctl.QueueBuffer, describe(0, size) as object), 'EFAULT');
		assert.equal(await syscall(proc, 'ioctl', fd, VideoIoctl.QueueBuffer, describe(4096, size)), 0);
		scatter_ioctl(VideoIoctl.QueueBuffer, at, region_of(proc), memory);
		assert.equal(new uapi.V4l2Buffer(memory.bytes.buffer, at).flags & V4l2BufferFlag.Queued, V4l2BufferFlag.Queued);

		await ask(proc, fd, VideoIoctl.StreamOn, capture);
		await camera.capture(7);
		const { m, length } = await ask<uapi.V4l2Buffer>(proc, fd, VideoIoctl.DequeueBuffer, buffer_of(0, { memory: 2 }));
		assert.deepEqual([m, length], [4096, size]);
		assert.deepEqual([...memory.bytes.subarray(4096, 4104)], yuyv_start(7));
	});

	test('reading', async () => {
		const fd = await open(proc);
		await ask(proc, fd, VideoIoctl.SetFormat, { type: capture, width: 160, height: 120, pixelformat: V4l2PixelFormat.Yuyv });
		const reading = syscall(proc, 'read', fd, 8, -1);
		await settle();
		assert.equal(camera.running, true);
		assert.equal(await fail(proc, fd, VideoIoctl.RequestBuffers, { count: 2, type: capture, memory: 1 }), 'EBUSY');
		await camera.capture(3);
		assert.equal(await reading, 8);
		assert.deepEqual([...region_of(proc)], yuyv_start(3));
		assert.equal(await syscall(proc, 'read', fd, 100000, -1), 38392);

		for (const start of [60, 70]) await camera.capture(start);
		assert.equal(await syscall(proc, 'read', fd, 100000, -1), 38400);
		assert.equal(region_of(proc)[0], 60);
	});

	test('reading without blocking, and polling to read', async () => {
		const fd = await open(proc, O_RDWR | O_NONBLOCK);
		assert.equal(await syscall(proc, 'read', fd, 8, -1), -Errno.EAGAIN);
		await settle();
		assert.equal(camera.running, true);
		await syscall(proc, 'close', fd);
		assert.equal(camera.running, false);

		const polled = await open(proc);
		assert.equal(await poll(proc, polled, EPOLLPRI, 0), 0);
		assert.equal(camera.running, false);
		const polling = poll(proc, polled, EPOLLIN, -1);
		await settle();
		await camera.capture(5);
		assert.equal(await polling, EPOLLIN);
		assert.equal(await syscall(proc, 'read', polled, 1, -1), 1);
		assert.equal(region_of(proc)[0], 5);
	});

	test('a camera that can not be opened', async () => {
		const fd = await open(proc);
		await ask(proc, fd, VideoIoctl.RequestBuffers, { count: 2, type: capture, memory: V4l2Memory.Mmap });
		camera.in_use = true;
		assert.equal(await fail(proc, fd, VideoIoctl.StreamOn, capture), 'EBUSY');
		media.permission.camera = 'denied';
		assert.equal(await fail(proc, fd, VideoIoctl.StreamOn, capture), 'EACCES');
		await ask(proc, fd, VideoIoctl.RequestBuffers, { count: 0, type: capture, memory: V4l2Memory.Mmap });
		assert.equal(await syscall(proc, 'read', fd, 8, -1), -Errno.EACCES);
		assert.equal(await poll(proc, fd, EPOLLIN, -1), EPOLLERR);

		media.permission.camera = 'granted';
		camera.in_use = false;
		await ask(proc, fd, VideoIoctl.RequestBuffers, { count: 2, type: capture, memory: V4l2Memory.Mmap });
		await ask(proc, fd, VideoIoctl.StreamOn, capture);
	});

	test('closing while the browser is still asking', async () => {
		const fd = await open(proc);
		await ask(proc, fd, VideoIoctl.RequestBuffers, { count: 2, type: capture, memory: V4l2Memory.Mmap });
		const { promise, resolve } = Promise.withResolvers<void>();
		media.delay = promise;
		const starting = syscall(proc, 'ioctl', fd, VideoIoctl.StreamOn, capture);
		await settle();
		await syscall(proc, 'close', fd);
		resolve();
		assert.equal(await starting, -Errno.ENODEV);
		await settle();
		assert.equal(camera.running, false);
	});

	test('unplugging', async () => {
		const fd = await start(proc);
		const waiting = syscall(proc, 'ioctl', fd, VideoIoctl.DequeueBuffer, buffer_of(0));
		media.unplug(camera);
		assert.equal(await waiting, -Errno.EIO);
		await settle();
		assert.deepEqual(nodes(), []);
		assert.equal(await fail(proc, fd, VideoIoctl.QueryCapabilities), 'ENODEV');
		assert.equal(await syscall(proc, 'read', fd, 8, -1), -Errno.ENODEV);
		assert.equal(await poll(proc, fd, EPOLLIN, -1), EPOLLERR | EPOLLHUP);

		media.plug({ label: 'Next' });
		await settle();
		assert.deepEqual(nodes(), ['video1']);
		await syscall(proc, 'close', fd);
	});

	test('calls from the page', async () => {
		const { ioctl, ioctlSync } = fs as unknown as {
			ioctl: (path: string, command: number, argument?: unknown) => Promise<unknown>;
			ioctlSync: (path: string, command: number, argument?: unknown) => Record<string, unknown>;
		};
		assert.equal(ioctlSync(node, VideoIoctl.QueryCapabilities).card, 'Fake Camera');
		ioctlSync(node, VideoIoctl.SetFormat, { type: capture, width: 160, height: 120, pixelformat: V4l2PixelFormat.Yuyv });
		ioctlSync(node, VideoIoctl.RequestBuffers, { count: 2, type: capture, memory: V4l2Memory.Mmap });
		ioctlSync(node, VideoIoctl.QueueBuffer, buffer_of(0));

		// Starting takes a while, which synchronous calls can't wait for
		assert.throws(() => ioctlSync(node, VideoIoctl.StreamOn, capture), { code: 'ENOTSUP' });
		assert.equal(camera.running, false);
		await ioctl(node, VideoIoctl.StreamOn, capture);
		assert.throws(() => ioctlSync(node, VideoIoctl.DequeueBuffer, buffer_of(0)), { code: 'ENOTSUP' });
		await camera.capture(4);
		assert.equal(ioctlSync(node, VideoIoctl.DequeueBuffer, buffer_of(0)).bytesused, 38400);
		ioctlSync(node, VideoIoctl.StreamOff, capture);
	});

	suite('Controls', () => {
		/** The controls are only known once the camera was used */
		beforeEach(() => request_camera_access());

		test('listing', async () => {
			const fd = await open(proc);
			const found: string[] = [];
			for (let id = 0; ;) {
				const result = await syscall(proc, 'ioctl', fd, VideoIoctl.QueryControl, { id: (id | 0x80000000) >>> 0 });
				if (result) break;
				const control = ioctl_layout(VideoIoctl.QueryControl)!.answer!.decode(region_of(proc)) as uapi.V4l2QueryControl;
				const { name, type, minimum, maximum, step, default_value, flags } = control;
				found.push([name, type, minimum, maximum, step, default_value, flags.toString(16)].join(' '));
				id = control.id;
			}
			assert.deepEqual(found, [
				'User Controls 6 0 0 0 0 44',
				'Brightness 1 -64 64 1 0 20',
				'Camera Controls 6 0 0 0 0 44',
				'Auto Exposure 3 0 1 1 0 8',
				'Exposure Time, Absolute 1 10 100 5 50 90',
				'Focus, Absolute 1 0 200 1 50 0',
			]);

			const id = V4l2ControlId.ExposureAuto;
			assert.equal((await ask<uapi.V4l2QueryMenu>(proc, fd, VideoIoctl.QueryMenu, { id, index: 1 })).name, 'Manual Mode');
			assert.equal(await fail(proc, fd, VideoIoctl.QueryMenu, { id, index: 2 }), 'EINVAL');
			const extended = await ask<uapi.V4l2QueryExtendedControl>(proc, fd, VideoIoctl.QueryExtendedControl, { id: V4l2ControlId.Brightness });
			assert.deepEqual([extended.minimum, extended.elems, extended.elem_size], [-64, 1, 4]);
			assert.equal(await fail(proc, fd, VideoIoctl.QueryControl, { id: V4l2ControlId.Contrast }), 'EINVAL');
		});

		test('getting and setting', async () => {
			const fd = await open(proc);
			const id = V4l2ControlId.Brightness;
			assert.equal((await ask<uapi.V4l2Control>(proc, fd, VideoIoctl.GetControl, { id })).value, 0);
			assert.equal((await ask<uapi.V4l2Control>(proc, fd, VideoIoctl.SetControl, { id, value: 1000 })).value, 64);
			assert.equal(await fail(proc, fd, VideoIoctl.SetControl, { id: V4l2ControlId.ExposureAuto, value: 3 }), 'ERANGE');
			assert.equal(await fail(proc, fd, VideoIoctl.SetControl, { id: uapi.V4l2ControlClass.User, value: 3 }), 'EACCES');
			assert.equal(await fail(proc, fd, VideoIoctl.GetControl, { id: V4l2ControlId.Contrast }), 'EINVAL');
			assert.equal(camera.settings.brightness, 0);

			await syscall(proc, 'close', fd);
			const streaming = await start(proc);
			assert.equal(camera.settings.brightness, 64);
			await ask(proc, streaming, VideoIoctl.SetControl, { id, value: -5 });
			assert.equal(camera.settings.brightness, -5);
			camera.settings.brightness = 6;
			assert.equal((await ask<uapi.V4l2Control>(proc, streaming, VideoIoctl.GetControl, { id })).value, 6);

			// The current value stays when it stops being automatic
			camera.settings.exposureTime = 70;
			await ask(proc, streaming, VideoIoctl.SetControl, { id: V4l2ControlId.ExposureAuto, value: 1 });
			assert.deepEqual([camera.settings.exposureMode, camera.settings.exposureTime], ['manual', 70]);
			await ask(proc, streaming, VideoIoctl.SetControl, { id: V4l2ControlId.FocusAbsolute, value: 125 });
			assert.equal(camera.settings.focusDistance, 1.25);
			const { flags } = await ask<uapi.V4l2QueryControl>(proc, streaming, VideoIoctl.QueryControl, { id: V4l2ControlId.ExposureAbsolute });
			assert.equal(flags, 0);
		});

		test('several at once', async () => {
			const fd = await start(proc);
			const controls = [
				{ id: V4l2ControlId.ExposureAuto, value: 1 },
				{ id: V4l2ControlId.ExposureAbsolute, value: 33 },
			];
			const tried = await ask<uapi.V4l2ExtendedControls>(proc, fd, VideoIoctl.TryExtendedControls, { which: 0, controls });
			assert.deepEqual([tried.error_idx, tried.controls[1].value, camera.settings.exposureTime], [2, 35, 50]);
			const set = await ask<uapi.V4l2ExtendedControls>(proc, fd, VideoIoctl.SetExtendedControls, { which: 0x9a0000, controls });
			assert.equal(set.controls[1].value, 35);
			assert.deepEqual([camera.settings.exposureMode, camera.settings.exposureTime], ['manual', 35]);
			const defaults = { which: uapi.V4l2ControlWhich.Default, controls };
			assert.equal((await ask<uapi.V4l2ExtendedControls>(proc, fd, VideoIoctl.GetExtendedControls, defaults)).controls[1].value, 50);

			// Failing still says which one was wrong
			const wrong = [controls[0], { id: V4l2ControlId.Contrast, value: 1 }];
			const error_index = async (command: VideoIoctl): Promise<number | undefined> => {
				assert.equal(await fail(proc, fd, command, { which: 0, controls: wrong }), 'EINVAL');
				return (ioctl_layout(command)!.answer!.decode(region_of(proc)) as uapi.V4l2ExtendedControls).error_idx;
			};
			assert.equal(await error_index(VideoIoctl.TryExtendedControls), 1);
			assert.equal(await error_index(VideoIoctl.SetExtendedControls), 2);
			assert.equal(await error_index(VideoIoctl.GetExtendedControls), 2);
			assert.equal(await fail(proc, fd, VideoIoctl.GetExtendedControls, { which: 0x980000, controls }), 'EINVAL');
			assert.equal(await fail(proc, fd, VideoIoctl.GetExtendedControls, { which: 0x990000, controls: [] }), 'EINVAL');
		});

		test('pointers to several', async () => {
			const memory = make_memory();
			const header = Object.assign(new uapi.V4l2ExtendedControlsAbi(memory.bytes.buffer, 8), { which: 0, count: 1, controls: 100 });
			const view = new DataView(memory.bytes.buffer);
			view.setUint32(100, V4l2ControlId.Brightness, true);
			view.setInt32(112, -7, true);
			const request = gather_ioctl(VideoIoctl.SetExtendedControls, 8, memory);
			assert.deepEqual(request, { which: 0, controls: [{ id: V4l2ControlId.Brightness, value: -7 }] });

			const fd = await open(proc);
			(request as uapi.V4l2ExtendedControls).controls[0].value = -99;
			await ask(proc, fd, VideoIoctl.SetExtendedControls, request as object);
			scatter_ioctl(VideoIoctl.SetExtendedControls, 8, region_of(proc), memory);
			assert.deepEqual([view.getInt32(112, true), header.controls, header.count, header.error_idx], [-64, 100, 1, 1]);
			header.count = 5000;
			assert.throws(() => gather_ioctl(VideoIoctl.SetExtendedControls, 8, memory), { code: 'EINVAL' });
		});

		test('events', async () => {
			const fd = await open(proc);
			const id = V4l2ControlId.Brightness;
			const nonblocking = await open(proc, O_RDWR | O_NONBLOCK);
			const subscribe = { type: uapi.V4l2EventType.Control, id, flags: uapi.V4l2EventSubscriptionFlag.SendInitial };
			await ask(proc, nonblocking, VideoIoctl.SubscribeEvent, subscribe);
			await ask(proc, fd, VideoIoctl.SubscribeEvent, { ...subscribe, flags: 0 });
			assert.equal(await fail(proc, fd, VideoIoctl.SubscribeEvent, { ...subscribe, id: 5 }), 'EINVAL');
			assert.equal(await poll(proc, nonblocking, EPOLLPRI, -1), EPOLLPRI);

			const initial = await ask<uapi.V4l2Event>(proc, nonblocking, VideoIoctl.DequeueEvent);
			assert.deepEqual([initial.id, initial.changes, initial.value, initial.minimum, initial.pending], [id, 3, 0, -64, 0]);
			assert.equal(await fail(proc, nonblocking, VideoIoctl.DequeueEvent), 'ENOENT');

			await ask(proc, fd, VideoIoctl.SetControl, { id, value: 9 });
			assert.deepEqual((await ask<uapi.V4l2Event>(proc, nonblocking, VideoIoctl.DequeueEvent)).value, 9);

			const waiting = syscall(proc, 'ioctl', fd, VideoIoctl.DequeueEvent, undefined);
			await setTimeout(1);
			await ask(proc, nonblocking, VideoIoctl.SetControl, { id, value: 10 });
			assert.equal(await waiting, 0);

			await ask(proc, fd, VideoIoctl.UnsubscribeEvent, { type: 0, id: 0, flags: 0 });
			await ask(proc, nonblocking, VideoIoctl.SetControl, { id, value: 11 });
			assert.equal(await poll(proc, fd, EPOLLPRI, 0), 0);
		});

		test('priorities', async () => {
			const fd = await open(proc);
			const other = await open(proc);
			await ask(proc, other, VideoIoctl.SetPriority, uapi.V4l2Priority.Record);
			assert.equal(await fail(proc, fd, VideoIoctl.SetControl, { id: V4l2ControlId.Brightness, value: 1 }), 'EBUSY');
			assert.equal(await fail(proc, other, VideoIoctl.SetPriority, 9), 'EINVAL');
			await syscall(proc, 'close', other);
			await ask(proc, fd, VideoIoctl.SetControl, { id: V4l2ControlId.Brightness, value: 1 });
		});
	});

	suite('Pixels', () => {
		/** Capture one frame and take the memory of it */
		async function pixels(pixelformat: number, format: VideoPixelFormat | null): Promise<Uint8Array> {
			const fd = await open(proc);
			await ask(proc, fd, VideoIoctl.SetFormat, { type: capture, width: 160, height: 120, pixelformat });
			const { sizeimage } = await ask<uapi.V4l2Format>(proc, fd, VideoIoctl.GetFormat, { type: capture });
			const reading = syscall(proc, 'read', fd, sizeimage + 1, -1);
			await settle();
			await camera.capture(0, format);
			assert.equal(await reading, sizeimage);
			const data = region_of(proc);
			await syscall(proc, 'close', fd);
			return data;
		}

		const planes = { blue: 160 * 120, red: 160 * 120 * 1.25 };

		test('with colors in planes', async () => {
			// Colors are at 2x + y and 3x + y, with x and y counted in samples
			for (const [format, x, y] of [
				['I420', 1, 1],
				['NV12', 1, 1],
				['I422', 1, 2],
				['I444', 2, 2],
			] as const) {
				const planar = await pixels(V4l2PixelFormat.Yuv420, format);
				assert.deepEqual([planar[1], planar[160], planar[161]], [1, 1, 2], format);
				assert.deepEqual([planar[planes.blue + 1], planar[planes.blue + 80]], [2 * x, y], format);
				assert.deepEqual([planar[planes.red + 1], planar[planes.red + 80]], [3 * x, y], format);

				const interleaved = await pixels(V4l2PixelFormat.Nv12, format);
				assert.deepEqual([...interleaved.subarray(planes.blue + 2, planes.blue + 4)], [2 * x, 3 * x], format);
				assert.equal(interleaved[planes.blue + 160], y, format);

				const packed = await pixels(V4l2PixelFormat.Yuyv, format);
				assert.deepEqual([...packed.subarray(4, 8)], [2, 2 * x, 3, 3 * x], format);
				assert.deepEqual([...packed.subarray(640, 644)], [2, y, 3, y], format);
			}
		});

		test('converted by the browser', async () => {
			assert.deepEqual([...(await pixels(V4l2PixelFormat.Bgrx, 'I420')).subarray(4, 8)], [1, 1, 2, 255]);
			assert.deepEqual([...(await pixels(V4l2PixelFormat.Rgbx, 'RGBX')).subarray(4, 8)], [1, 1, 2, 255]);
		});
	});

	suite('Programs', () => {
		const wasm_page = 65536;
		const size = 160 * 120 * 2;
		const mapped_size = Math.ceil(size / 4096) * 4096;
		const [format_at, request_at, buffer_at, type_at, user_at] = [256, 480, 512, 608, 704];

		function memory_with(memory: V4l2Memory): Uint8Array {
			const data = new Uint8Array(1024);
			data.set(encodeUTF8(node), 200);
			const fields = { type: capture, width: 160, height: 120, pixelformat: V4l2PixelFormat.Yuyv };
			Object.assign(new uapi.V4l2Format(data.buffer, format_at), fields);
			Object.assign(new uapi.V4l2RequestBuffers(data.buffer, request_at), { count: 2, type: capture, memory });
			Object.assign(new uapi.V4l2Buffer(data.buffer, buffer_at), { index: 1, type: capture, memory, m: wasm_page, length: mapped_size });
			new Uint32Array(data.buffer)[type_at / 4] = capture;
			Object.assign(new uapi.V4l2Buffer(data.buffer, user_at), { index: 0, type: capture, memory });
			return data;
		}

		const ioctl = (command: VideoIoctl, pointer: number): Call => ({ name: 'SYS_ioctl', args: [3, command, pointer] });
		const map = (flags: number, fd: number, offset: number): Call => ({
			name: 'SYS_mmap',
			args: [0, mapped_size, 3, flags, fd, BigInt(offset)],
		});

		async function run(calls: Call[], memory: V4l2Memory): Promise<{ results: number[]; memory: Uint8Array }> {
			const program = assemble(calls, memory_with(memory), wasm_page + mapped_size);
			const { proc: running, output } = await start_program(program);
			while (running.code === undefined) {
				if (camera.running) await camera.capture(9);
				await setTimeout(5);
			}
			assert.equal(await running.exited, 0);
			const result = new Uint8Array(output);
			return { results: Array.from(new BigInt64Array(result.buffer, 0, calls.length), Number), memory: result };
		}

		test('that map buffers', async () => {
			const { results, memory } = await run(
				[
					{ name: 'SYS_open', args: [200, O_RDWR, 0] },
					ioctl(VideoIoctl.SetFormat, format_at),
					ioctl(VideoIoctl.RequestBuffers, request_at),
					map(MapFlag.Private, 3, 1 << 15),
					map(MapFlag.Shared, 3, 9 << 15),
					map(MapFlag.Shared, 3, 1 << 15),
					ioctl(VideoIoctl.QueueBuffer, buffer_at),
					ioctl(VideoIoctl.StreamOn, type_at),
					ioctl(VideoIoctl.DequeueBuffer, buffer_at),
					ioctl(VideoIoctl.QueryCapabilities, 0),
				],
				V4l2Memory.Mmap
			);
			assert.deepEqual(results, [3, 0, 0, -Errno.EINVAL, -Errno.EINVAL, wasm_page, 0, 0, 0, -Errno.EFAULT]);
			const { index, flags, bytesused } = new uapi.V4l2Buffer(memory.buffer, buffer_at);
			assert.deepEqual([index, flags & V4l2BufferFlag.Mapped, bytesused], [1, 1, size]);
			assert.deepEqual([...memory.subarray(wasm_page, wasm_page + 8)], yuyv_start(9));
		});

		test('that map a buffer after it was filled', async () => {
			const { results, memory } = await run(
				[
					{ name: 'SYS_open', args: [200, O_RDWR, 0] },
					ioctl(VideoIoctl.SetFormat, format_at),
					ioctl(VideoIoctl.RequestBuffers, request_at),
					ioctl(VideoIoctl.QueueBuffer, buffer_at),
					ioctl(VideoIoctl.StreamOn, type_at),
					ioctl(VideoIoctl.DequeueBuffer, buffer_at),
					map(MapFlag.Shared, 3, 1 << 15),
				],
				V4l2Memory.Mmap
			);
			assert.deepEqual(results, [3, 0, 0, 0, 0, 0, wasm_page]);
			assert.deepEqual([...memory.subarray(wasm_page, wasm_page + 8)], yuyv_start(9));
		});

		test('that use memory of their own', async () => {
			const { results, memory } = await run(
				[
					{ name: 'SYS_open', args: [200, O_RDWR, 0] },
					ioctl(VideoIoctl.SetFormat, format_at),
					ioctl(VideoIoctl.RequestBuffers, request_at),
					map(MapFlag.Private | MapFlag.Anonymous, -1, 0),
					ioctl(VideoIoctl.QueueBuffer, buffer_at),
					ioctl(VideoIoctl.StreamOn, type_at),
					ioctl(VideoIoctl.DequeueBuffer, user_at),
				],
				V4l2Memory.UserPointer
			);
			assert.deepEqual(results, [3, 0, 0, wasm_page, 0, 0, 0]);
			const { index, m } = new uapi.V4l2Buffer(memory.buffer, user_at);
			assert.deepEqual([index, m], [1, wasm_page]);
			assert.deepEqual([...memory.subarray(wasm_page, wasm_page + 8)], yuyv_start(9));
		});
	});
});
