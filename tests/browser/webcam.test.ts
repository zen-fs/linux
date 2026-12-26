// SPDX-License-Identifier: LGPL-3.0-or-later
// Frames of a real `MediaStreamTrack`, which come from a canvas instead of a camera.
import { fs } from '@zenfs/core';
import { O_RDWR } from '@zenfs/core/constants';
import { request_camera_access, videodev, webcam } from '@zenfs/linux';
import { V4l2PixelFormat, VideoIoctl } from '@zenfs/linux/uapi/videodev2';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { boot, make_process, region_of, syscall } from '../common.ts';

const canvas = document.createElement('canvas');
let drawing: ReturnType<typeof setInterval>;
let track: MediaStreamTrack;

/** Red on the left, and blue on the right */
function draw(): void {
	const context = canvas.getContext('2d')!;
	context.fillStyle = '#f00';
	context.fillRect(0, 0, canvas.width / 2, canvas.height);
	context.fillStyle = '#00f';
	context.fillRect(canvas.width / 2, 0, canvas.width / 2, canvas.height);
}

function getUserMedia(): Promise<MediaStream> {
	const stream = canvas.captureStream();
	[track] = stream.getVideoTracks();
	const settings = track.getSettings();
	track.getSettings = () => ({ ...settings, deviceId: 'canvas' });
	track.getCapabilities = () => ({ width: { max: 1280 }, height: { max: 720 } });
	return Promise.resolve(stream);
}

before(async () => {
	Object.assign(canvas, { width: 320, height: 240 });
	draw();
	drawing = setInterval(draw, 20);

	const devices = Object.assign(new EventTarget(), {
		getUserMedia,
		enumerateDevices: () => Promise.resolve([{ kind: 'videoinput', deviceId: 'canvas', label: 'Canvas' }]),
	});
	Object.defineProperty(navigator, 'mediaDevices', { value: devices, configurable: true });

	await boot();
	await videodev.init();
	await webcam.init();
	await request_camera_access();
});

after(async () => {
	clearInterval(drawing);
	await webcam.dispose();
	await videodev.dispose();
	Reflect.deleteProperty(navigator, 'mediaDevices');
});

/** Colors that went through a lossy conversion are only about the same */
function assert_close(actual: Uint8Array, expected: number[]): void {
	assert.ok(
		expected.every((value, i) => Math.abs(actual[i] - value) <= 12),
		`${actual.join(' ')} is not ${expected.join(' ')}`
	);
}

// The canvas has the first size already, and has to be scaled and cropped for the second one
for (const [width, height] of [
	[320, 240],
	[640, 360],
])
	for (const [name, left, right] of [
		['Bgrx', [0, 0, 255, 255], [255, 0, 0, 255]],
		['Rgbx', [255, 0, 0, 255], [0, 0, 255, 255]],
		['Yuyv', [81, 90, 81, 240], [41, 240, 41, 110]],
	] as const)
		test(`${name} at ${width}x${height}`, async () => {
			const proc = make_process();
			const fd = await syscall(proc, 'open', '/dev/video0', O_RDWR, 0);
			const pixelformat = V4l2PixelFormat[name];
			assert.equal(await syscall(proc, 'ioctl', fd, VideoIoctl.SetFormat, { type: 1, width, height, pixelformat }), 0);

			const size = width * height * (name == 'Yuyv' ? 2 : 4);
			assert.equal(await syscall(proc, 'read', fd, size, -1), size);
			const row = region_of(proc).subarray(size / 2, size / 2 + size / height);
			assert_close(row.subarray(16, 20), [...left]);
			assert_close(row.subarray(row.byteLength - 16, row.byteLength - 12), [...right]);
			assert.equal(track.readyState, 'live');
			proc.exit();
			assert.equal(track.readyState, 'ended');
			assert.ok(fs.existsSync('/dev/video0'));
		});
