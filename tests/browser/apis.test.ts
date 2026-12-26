// SPDX-License-Identifier: LGPL-3.0-or-later
// What the drivers make of the APIs the browser really has, which other tests put fakes in place of.
import { fs } from '@zenfs/core';
import { init, set_thread_factory } from '@zenfs/linux';
import assert from 'node:assert/strict';
import { before, test } from 'node:test';

const apis: Record<string, boolean> = {
	gamepad: 'getGamepads' in navigator,
	webaudio: 'AudioContext' in globalThis,
	webbattery: 'getBattery' in navigator,
	webbluetooth: 'bluetooth' in navigator,
	webcam: 'mediaDevices' in navigator,
	// Browsers can have the API without a GPU to use, which has a device but no driver
	webgpu: !!(await (navigator as Partial<Navigator>).gpu?.requestAdapter()),
	webhid: 'hid' in navigator,
	webmidi: 'requestMIDIAccess' in navigator,
	websensor: 'Accelerometer' in globalThis,
	webserial: 'serial' in navigator,
	webusb: 'usb' in navigator,
};

const platform = '/sys/bus/platform/devices';

before(async () => {
	fs.mkdirSync('/bin');
	for (const file of ['/bin/node', '/bin/init']) fs.writeFileSync(file, 'init', { mode: 0o755 });
	set_thread_factory(() => ({ post() {}, terminate() {}, onMessage() {}, onExit() {}, onError() {} }));
	await init({ quiet: true });
});

for (const [name, available] of Object.entries(apis)) {
	test(`${name} is ${available ? 'bound to its driver' : 'not there'}`, () => {
		assert.equal(fs.existsSync(`${platform}/${name}/driver`), available);
		if (available) assert.equal(fs.readlinkSync(`${platform}/${name}/driver`).split('/').at(-1), name);
	});
}
