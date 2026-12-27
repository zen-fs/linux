// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_NONBLOCK, O_RDONLY, O_RDWR } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import {
	EPOLLERR,
	EPOLLHUP,
	EPOLLIN,
	EPOLLOUT,
	evdev,
	gamepad,
	input_core,
	input_event,
	input_register_device,
	input_report_abs,
	input_report_key,
	input_set_abs_params,
	input_set_capability,
	input_set_timestamp,
	input_sync,
	input_unregister_device,
	InputDev,
	joydev,
	parse_gamepad_id,
	uevent_listeners,
	wait_for_device_probe,
	type UEventEnv,
} from '@zenfs/linux';
import * as input from '@zenfs/linux/uapi/input';
import * as codes from '@zenfs/linux/uapi/input-event-codes';
import * as js from '@zenfs/linux/uapi/joystick';
import type { GuestMemory } from '@zenfs/linux/uapi/ioctl';
import { gather_ioctl, scatter_ioctl } from '@zenfs/linux/uapi/ioctl';
import { Errno, withErrno } from 'kerium';
import { boot_time } from '@zenfs/linux/timer';
import assert from 'node:assert/strict';
import { after, before, suite, test } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { decodeUTF8 } from 'utilium';
import { boot, make_memory, make_process, region_of, syscall } from './common.ts';

interface Effect {
	type: string;
	duration: number;
	strong: number;
	weak: number;
}

/** Behaves like the specification: one effect at a time, none that is invalid, and none while hidden */
class FakeActuator {
	readonly effects = ['dual-rumble'];
	readonly played: Effect[] = [];
	resets = 0;
	hidden = false;
	#playing?: PromiseWithResolvers<string>;

	async #stop(): Promise<void> {
		if (this.hidden) throw new DOMException('hidden', 'InvalidStateError');
		this.#playing?.resolve('preempted');
		this.#playing = undefined;
	}

	async playEffect(type: string, params: { startDelay: number; duration: number; strongMagnitude: number; weakMagnitude: number }) {
		const { duration, startDelay, strongMagnitude: strong, weakMagnitude: weak } = params;
		if ([strong, weak].some(magnitude => !(magnitude >= 0 && magnitude <= 1)) || duration + startDelay > 5000)
			throw new TypeError('invalid effect');
		await this.#stop();
		if (!this.effects.includes(type)) throw new DOMException('unsupported', 'NotSupportedError');
		this.played.push({ type, duration, strong, weak });
		this.#playing = Promise.withResolvers();
		return await this.#playing.promise;
	}

	async reset() {
		await this.#stop();
		this.resets++;
		return 'complete';
	}
}

interface FakePad extends Omit<Gamepad, 'vibrationActuator'> {
	axes: number[];
	buttons: { pressed: boolean; touched: boolean; value: number }[];
	timestamp: number;
	vibrationActuator: FakeActuator | null;
}

/** The part of a window that gamepads are in. They are only revealed once a button was pressed. */
class FakeWindow extends EventTarget {
	readonly pads: (FakePad | null)[] = [];
	frames = new Map<number, () => void>();
	polls = 0;
	#next_frame = 1;

	readonly navigator = {
		getGamepads: (): (FakePad | null)[] => {
			this.polls++;
			return this.pads.map(pad => pad && { ...pad, axes: [...pad.axes], buttons: pad.buttons.map(button => ({ ...button })) });
		},
	};

	requestAnimationFrame = (callback: () => void): number => {
		this.frames.set(this.#next_frame, callback);
		return this.#next_frame++;
	};

	cancelAnimationFrame = (handle: number): void => void this.frames.delete(handle);

	/** Do what the browser does before it paints */
	frame(): void {
		const callbacks = [...this.frames.values()];
		this.frames.clear();
		for (const callback of callbacks) callback();
	}

	connect(index: number, init: Partial<FakePad> = {}): FakePad {
		const pad: FakePad = {
			id: 'Fake pad (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)',
			index,
			mapping: 'standard',
			connected: true,
			timestamp: performance.now(),
			axes: [0, 0, 0, 0],
			buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })),
			vibrationActuator: new FakeActuator(),
			...init,
		};
		while (this.pads.length < index) this.pads.push(null);
		this.pads[index] = pad;
		this.dispatchEvent(Object.assign(new Event('gamepadconnected'), { gamepad: pad }));
		return pad;
	}

	disconnect(index: number): void {
		const pad = this.pads[index];
		this.pads[index] = null;
		this.dispatchEvent(Object.assign(new Event('gamepaddisconnected'), { gamepad: pad }));
	}
}

const page = new FakeWindow();

function press(pad: FakePad, index: number, value: number = 1): void {
	pad.buttons[index] = { pressed: value > 0, touched: value > 0, value };
	pad.timestamp += 1;
}

before(async () => {
	await boot();

	for (const name of ['navigator', 'requestAnimationFrame', 'cancelAnimationFrame'] as const) {
		Object.defineProperty(globalThis, name, { configurable: true, value: page[name] });
	}
	Object.assign(globalThis, {
		addEventListener: page.addEventListener.bind(page),
		removeEventListener: page.removeEventListener.bind(page),
	});

	for (const module of [input_core, evdev, joydev, gamepad]) await module.init();
	await wait_for_device_probe();
});

type Event3 = [type: number, code: number, value: number];

function events_of(bytes: Uint8Array): input.InputEvent[] {
	return Array.from({ length: bytes.byteLength / 24 }, (_, i) => new input.InputEvent(bytes.buffer, bytes.byteOffset + i * 24));
}

async function read_events(proc: Process, fd: number, count: number = 64): Promise<Event3[]> {
	const length = await syscall(proc, 'read', fd, count * 24, -1);
	assert.ok(length >= 0, `read failed: ${length}`);
	return events_of(region_of(proc)).map(({ type, code, value }) => [type, code, value]);
}

async function read_js(proc: Process, fd: number, count: number = 64): Promise<Event3[]> {
	const length = await syscall(proc, 'read', fd, count * 8, -1);
	assert.ok(length >= 0, `read failed: ${length}`);
	const { buffer } = region_of(proc);
	return Array.from({ length: length / 8 }, (_, i) => {
		const { type, number, value } = new js.JsEvent(buffer, i * 8);
		return [type, number, value];
	});
}

const { EventType, Button, AbsoluteAxis } = codes;

const sync: Event3 = [EventType.SYN, codes.SynchronizationEvent.REPORT, 0];

/** A device with a few keys and an axis @returns it, and the path of its node */
function make_input(setup: (dev: InputDev) => void = () => {}): { dev: InputDev; path: string } {
	const dev = new InputDev();
	dev.name = 'Test device';
	for (const key of [codes.Key.A, codes.Key.B]) input_set_capability(dev, EventType.KEY, key);
	input_set_abs_params(dev, AbsoluteAxis.MISC, 0, 1000, 10);
	setup(dev);
	input_register_device(dev);
	const node = fs.readdirSync(`/sys/class/input/${dev.device.name}`).find(name => name.startsWith('event'))!;
	return { dev, path: '/dev/input/' + node };
}

function node_of(index: number, kind: string): string {
	const [device] = fs
		.readdirSync('/sys/devices/platform/gamepad/input')
		.filter(name => fs.readFileSync(`/sys/class/input/${name}/phys`, 'utf8') == `gamepad/input${index}\n`);
	return '/dev/input/' + fs.readdirSync(`/sys/class/input/${device}`).find(name => name.startsWith(kind))!;
}

suite('The ABI', () => {
	// What a C program including the headers prints on x86-64
	test('ioctl numbers', () => {
		assert.equal(input.EvdevIoctl.GetVersion, 0x80044501);
		assert.equal(input.EvdevIoctl.GetId, 0x80084502);
		assert.equal(input.EvdevIoctl.GetRepeat, 0x80084503);
		assert.equal(input.EvdevIoctl.SetRepeat, 0x40084503);
		assert.equal(input.EVIOCGNAME(256), 0x81004506);
		assert.equal(input.EVIOCGPHYS(1), 0x80014507);
		assert.equal(input.EVIOCGUNIQ(1), 0x80014508);
		assert.equal(input.EVIOCGPROP(8), 0x80084509);
		assert.equal(input.EVIOCGKEY(96), 0x80604518);
		assert.equal(input.EVIOCGLED(8), 0x80084519);
		assert.equal(input.EVIOCGSND(8), 0x8008451a);
		assert.equal(input.EVIOCGSW(8), 0x8008451b);
		assert.equal(input.EVIOCGBIT(EventType.KEY, 96), 0x80604521);
		assert.equal(input.EVIOCGABS(AbsoluteAxis.RZ), 0x80184545);
		assert.equal(input.EVIOCSABS(codes.ABS_MAX), 0x401845ff);
		assert.equal(input.EVIOCSFF(48), 0x40304580);
		assert.equal(input.EvdevIoctl.RemoveEffect, 0x40044581);
		assert.equal(input.EvdevIoctl.GetEffectCount, 0x80044584);
		assert.equal(input.EvdevIoctl.Grab, 0x40044590);
		assert.equal(input.EvdevIoctl.Revoke, 0x40044591);
		assert.equal(input.EvdevIoctl.SetClock, 0x400445a0);

		assert.equal(js.JoystickIoctl.GetVersion, 0x80046a01);
		assert.equal(js.JoystickIoctl.GetAxisCount, 0x80016a11);
		assert.equal(js.JoystickIoctl.GetButtonCount, 0x80016a12);
		assert.equal(js.JSIOCGNAME(128), 0x80806a13);
		assert.equal(js.JoystickIoctl.SetCorrection, 0x40246a21);
		assert.equal(js.JoystickIoctl.GetCorrection, 0x80246a22);
		assert.equal(js.JSIOCSAXMAP(), 0x40406a31);
		assert.equal(js.JSIOCGAXMAP(), 0x80406a32);
		assert.equal(js.JSIOCSBTNMAP(), 0x44006a33);
		assert.equal(js.JSIOCGBTNMAP(), 0x84006a34);
	});

	test('structures', () => {
		const offsets = (struct: { fields: readonly { name: string; offset: number }[] }) =>
			Object.fromEntries(struct.fields.map(({ name, offset }) => [name, offset]));

		assert.equal(input.InputEvent.size, 24);
		assert.deepEqual(offsets(input.InputEvent), { sec: 0, usec: 8, type: 16, code: 18, value: 20 });
		assert.equal(input.InputId.size, 8);
		assert.equal(input.InputAbsinfo.size, 24);
		assert.equal(input.FfEffectAbi.size, 44);
		assert.deepEqual(offsets(input.FfEffectAbi), { type: 0, id: 2, direction: 4, trigger: 6, replay: 10, u: 16 });
		assert.equal(js.JsEvent.size, 8);
		assert.equal(js.JsCorrAbi.size, 36);
		assert.deepEqual(offsets(js.JsCorrAbi), { coef: 0, prec: 32, type: 34 });
	});
});

suite('The input core', () => {
	test('drops what changes nothing and frames the rest', async () => {
		const { dev, path } = make_input(dev => input_set_capability(dev, EventType.REL, codes.RelativeAxis.X));
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDONLY | O_NONBLOCK, 0);

		input_report_key(dev, codes.Key.A, false);
		input_report_key(dev, codes.Key.C, true);
		input_event(dev, EventType.REL, codes.RelativeAxis.X, 0);
		input_report_abs(dev, AbsoluteAxis.MISC, 3);
		input_sync(dev);
		assert.equal(await syscall(proc, 'read', fd, 24, -1), -Errno.EAGAIN);

		input_report_key(dev, codes.Key.A, true);
		input_report_abs(dev, AbsoluteAxis.MISC, 500);
		assert.equal(await syscall(proc, 'read', fd, 24, -1), -Errno.EAGAIN);
		input_sync(dev);
		assert.deepEqual(await read_events(proc, fd), [[EventType.KEY, codes.Key.A, 1], [EventType.ABS, AbsoluteAxis.MISC, 500], sync]);

		// Within twice the fuzz it is averaged
		input_report_abs(dev, AbsoluteAxis.MISC, 516);
		input_sync(dev);
		assert.deepEqual(await read_events(proc, fd), [[EventType.ABS, AbsoluteAxis.MISC, 508], sync]);
		input_unregister_device(dev);
	});

	test('sysfs and uevents', () => {
		const events: UEventEnv[] = [];
		const listener = ({ path, env }: { path: string; env: UEventEnv }) => {
			// udev reads these when it gets the event
			if (/input\d+$/.test(path) && env.ACTION == 'add') events.push({ ...env, key: fs.readFileSync(`/sys${path}/capabilities/key`, 'utf8') });
		};
		uevent_listeners.add(listener);

		const { dev } = make_input(dev => {
			Object.assign(dev.id, { bustype: 3, vendor: 0x45e, product: 0x28e, version: 0x110 });
			dev.phys = 'somewhere';
			input_set_capability(dev, EventType.KEY, Button.SOUTH);
			dev.propbit.set(codes.InputProperty.DIRECT);
			// Bits of a type the device doesn't have are cleared
			dev.ledbit.set(1);
		});
		uevent_listeners.delete(listener);
		const node = fs.readdirSync(`/sys/class/input/${dev.device.name}`).find(name => name.startsWith('event'))!;
		assert.doesNotMatch(fs.readFileSync(`/sys/class/input/${node}/uevent`, 'utf8'), /NAME="/);

		const attribute = (name: string) => fs.readFileSync(`/sys/class/input/${dev.device.name}/${name}`, 'utf8');
		assert.equal(attribute('name'), 'Test device\n');
		assert.equal(attribute('phys'), 'somewhere\n');
		assert.equal(attribute('uniq'), '\n');
		assert.equal(attribute('properties'), '2\n');
		assert.equal(attribute('id/bustype'), '0003\n');
		assert.equal(attribute('id/vendor'), '045e\n');
		assert.equal(attribute('id/product'), '028e\n');
		assert.equal(attribute('id/version'), '0110\n');
		assert.equal(attribute('capabilities/ev'), 'b\n');
		assert.equal(attribute('capabilities/key'), '1000000000000 0 0 0 1000040000000\n');
		assert.equal(attribute('capabilities/abs'), '10000000000\n');
		assert.equal(attribute('capabilities/led'), '0\n');
		assert.equal(attribute('modalias'), 'input:b0003v045Ep028Ee0110-e0,1,3,k130,ra28,mlsfw\n');

		const [env] = events;
		assert.equal(env.PRODUCT, '3/45e/28e/110');
		assert.equal(env.NAME, '"Test device"');
		assert.equal(env.PHYS, '"somewhere"');
		assert.equal(env.KEY + '\n', env.key);
		assert.equal(env.LED, undefined);
		assert.equal(env.DEVTYPE, undefined);
		assert.equal(env.MODALIAS + '\n', attribute('modalias'));
		input_unregister_device(dev);
		assert.ok(!fs.existsSync(`/sys/class/input/${dev.device.name}`));
	});

	test('autorepeat', async () => {
		const { dev, path } = make_input(dev => dev.evbit.set(EventType.REP));
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);
		await syscall(proc, 'ioctl', fd, input.EvdevIoctl.GetRepeat, undefined);
		assert.deepEqual([...new Uint32Array(region_of(proc).buffer)], [250, 33]);
		assert.equal(await syscall(proc, 'ioctl', fd, input.EvdevIoctl.SetRepeat, new Uint8Array(new Uint32Array([10, 5]).buffer)), 0);

		input_report_key(dev, codes.Key.A, true);
		input_sync(dev);
		await read_events(proc, fd);
		assert.deepEqual((await read_events(proc, fd))[0], [EventType.KEY, codes.Key.A, 2]);
		input_report_key(dev, codes.Key.A, false);
		input_sync(dev);
		await setTimeout(10);
		assert.deepEqual((await read_events(proc, fd)).at(-2), [EventType.KEY, codes.Key.A, 0]);
		await setTimeout(20);
		assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLIN }], 0), 0);
		input_unregister_device(dev);
	});

	test('drivers that open and close slowly', async () => {
		const log: string[] = [];
		const { dev, path } = make_input(dev => {
			input_set_capability(dev, EventType.LED, codes.Led.CAPSL);
			dev.open = () => setImmediate().then(() => void log.push('open'));
			dev.close = () => setImmediate().then(() => void log.push('close'));
			dev.event = (type, code, value) => void log.push(`led ${value}`);
		});
		const proc = make_process();

		const [first, second] = await Promise.all([1, 2].map(() => syscall(proc, 'open', path, O_RDWR, 0)));
		assert.deepEqual(log.splice(0), ['open', 'led 0']);
		await syscall(proc, 'write', first, new Uint8Array(event_bytes(EventType.LED, codes.Led.CAPSL, 1)), -1);
		await syscall(proc, 'close', first);
		await syscall(proc, 'close', second);
		await syscall(proc, 'close', await syscall(proc, 'open', path, O_RDWR, 0));
		await setTimeout(5);
		assert.deepEqual(log, ['led 1', 'led 0', 'close', 'open', 'led 1', 'led 0', 'close']);

		dev.open = () => setImmediate().then(() => Promise.reject(withErrno('EIO')));
		assert.deepEqual(await Promise.all([1, 2].map(() => syscall(proc, 'open', path, O_RDWR, 0))), [-Errno.EIO, -Errno.EIO]);
		assert.equal(dev.users, 0);

		const { promise, resolve } = Promise.withResolvers<void>();
		dev.open = () => promise;
		const opening = syscall(proc, 'open', path, O_RDWR, 0);
		await setImmediate();
		input_unregister_device(dev);
		resolve();
		assert.equal(await opening, -Errno.ENODEV);
	});
});

function event_bytes(type: number, code: number, value: number): ArrayBuffer {
	const event = new input.InputEvent(new ArrayBuffer(24));
	Object.assign(event, { type, code, value });
	return event.buffer as ArrayBuffer;
}

suite('evdev', () => {
	test('reads that are too small fail without waiting', async () => {
		const { dev, path } = make_input();
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDONLY, 0);
		assert.equal(await syscall(proc, 'read', fd, 23, -1), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'read', fd, 0, -1), 0);
		const polling = await syscall(proc, 'open', path, O_RDONLY | O_NONBLOCK, 0);
		assert.equal(await syscall(proc, 'read', polling, 0, -1), -Errno.EAGAIN);
		input_unregister_device(dev);
	});

	test('a reader keeps waiting when another takes what it was woken for', async () => {
		const { dev, path } = make_input();
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDONLY, 0);
		const reads = [0, 1].map(() => syscall(proc, 'read', fd, 240, -1));
		await setImmediate();
		input_report_key(dev, codes.Key.A, true);
		input_sync(dev);
		assert.equal(await Promise.race(reads), 48);
		input_report_key(dev, codes.Key.A, false);
		input_sync(dev);
		assert.deepEqual(await Promise.all(reads), [48, 48]);
		input_unregister_device(dev);
	});

	test('partial reads are whole events, and too small ones fail', async () => {
		const { dev, path } = make_input();
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDONLY, 0);
		input_set_timestamp(dev, 1234.5678);
		input_report_key(dev, codes.Key.A, true);
		input_report_key(dev, codes.Key.B, true);
		input_sync(dev);

		assert.equal(await syscall(proc, 'read', fd, 23, -1), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'read', fd, 60, -1), 48);
		const [event] = events_of(region_of(proc));
		assert.ok(Math.abs(event.sec * 1000 + event.usec / 1000 - (performance.timeOrigin + 1234.5678)) < 0.01);
		assert.deepEqual(await read_events(proc, fd), [sync]);
		input_unregister_device(dev);
	});

	test('SYN_DROPPED when a client falls behind', async () => {
		const { dev, path } = make_input();
		const proc = make_process();
		const slow = await syscall(proc, 'open', path, O_RDONLY, 0);
		for (let i = 0; i < 70; i++) {
			input_report_key(dev, codes.Key.A, i % 2 == 0);
			input_sync(dev);
		}
		const events = await read_events(proc, slow, 128);
		assert.deepEqual(events[0], [EventType.SYN, codes.SynchronizationEvent.DROPPED, 0]);
		assert.ok(events.length < 128);
		assert.deepEqual(events.slice(-2), [[EventType.KEY, codes.Key.A, 0], sync]);
		input_unregister_device(dev);
	});

	test('ioctls', async () => {
		const { dev, path } = make_input(dev => {
			Object.assign(dev.id, { bustype: 5, vendor: 1, product: 2, version: 3 });
		});
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);
		const ioctl = async (command: number, argument?: unknown): Promise<[number, Uint8Array]> => {
			const result = await syscall(proc, 'ioctl', fd, command, argument);
			return [result, region_of(proc)];
		};

		assert.deepEqual(new Int32Array((await ioctl(input.EvdevIoctl.GetVersion))[1].buffer)[0], 0x010001);
		assert.deepEqual([...new Uint16Array((await ioctl(input.EvdevIoctl.GetId))[1].buffer)], [5, 1, 2, 3]);

		const [length, name] = await ioctl(input.EVIOCGNAME(256));
		assert.equal(length, 12);
		assert.equal(decodeUTF8(name), 'Test device\0');
		assert.equal((await ioctl(input.EVIOCGNAME(4)))[0], 4);
		assert.equal((await ioctl(input.EVIOCGPHYS(4)))[0], -Errno.ENOENT);

		assert.equal((await ioctl(input.EVIOCGBIT(0, 4)))[0], 4);
		assert.deepEqual([...(await ioctl(input.EVIOCGBIT(0, 32)))[1]], [0b1011, 0, 0, 0, 0, 0, 0, 0]);
		const [key_length, keys] = await ioctl(input.EVIOCGBIT(EventType.KEY, 512));
		assert.equal(key_length, 96);
		assert.equal(keys[codes.Key.A >> 3], 1 << (codes.Key.A & 7));
		assert.equal((await ioctl(input.EVIOCGBIT(EventType.REP, 8)))[0], -Errno.EINVAL);

		const absinfo = async (axis: number) => [...new Int32Array((await ioctl(input.EVIOCGABS(axis)))[1].buffer)];
		assert.deepEqual(await absinfo(AbsoluteAxis.MISC), [0, 0, 1000, 10, 0, 0]);
		assert.deepEqual(await absinfo(AbsoluteAxis.X), [0, 0, 0, 0, 0, 0]);
		const changed = new Uint8Array(new Int32Array([5, 1, 2, 3, 4, 9]).buffer);
		assert.equal((await ioctl(input.EVIOCSABS(AbsoluteAxis.MISC), changed))[0], 0);
		assert.deepEqual(await absinfo(AbsoluteAxis.MISC), [5, 1, 2, 3, 4, 9]);
		assert.equal((await ioctl(input.EVIOCSABS(AbsoluteAxis.MISC, 20), changed.subarray(0, 20)))[0], 0);
		assert.deepEqual(await absinfo(AbsoluteAxis.MISC), [5, 1, 2, 3, 4, 0]);
		assert.equal((await ioctl(input.EVIOCGABS(AbsoluteAxis.MISC, 20)))[1].byteLength, 20);

		assert.equal((await ioctl(input.EvdevIoctl.GetRepeat))[0], -Errno.ENOSYS);
		assert.deepEqual([...(await ioctl(input.EvdevIoctl.GetEffectCount))[1]], [0, 0, 0, 0]);
		assert.equal((await ioctl(input.EVIOCSFF(), { type: input.ForceFeedback.Rumble, id: -1 }))[0], -Errno.ENOSYS);
		assert.equal((await ioctl(input.EvdevIoctl.SetClock, 9))[0], -Errno.EINVAL);

		input_report_key(dev, codes.Key.A, true);
		input_report_abs(dev, AbsoluteAxis.MISC, 700);
		input_sync(dev);
		// Getting the state leaves only the events that aren't part of it
		assert.equal((await ioctl(input.EVIOCGKEY(96)))[1][codes.Key.A >> 3], 1 << (codes.Key.A & 7));
		assert.deepEqual(await read_events(proc, fd), [[EventType.ABS, AbsoluteAxis.MISC, 700], sync]);

		assert.equal(fs.ioctlSync<number, Record<number, () => number>>(path, input.EvdevIoctl.GetVersion), 0x010001);
		input_unregister_device(dev);
	});

	test('the monotonic clock', async () => {
		const { dev, path } = make_input();
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDONLY, 0);
		input_report_key(dev, codes.Key.A, true);
		input_sync(dev);
		await syscall(proc, 'ioctl', fd, input.EvdevIoctl.SetClock, input.ClockId.Monotonic);
		input_set_timestamp(dev, 2500);
		input_report_key(dev, codes.Key.A, false);
		input_sync(dev);
		await syscall(proc, 'read', fd, 240, -1);
		const [dropped, event] = events_of(region_of(proc));
		assert.equal(dropped.code, codes.SynchronizationEvent.DROPPED);
		assert.equal(event.code, codes.Key.A);
		assert.ok(Math.abs(event.sec * 1000 + event.usec / 1000 - (2500 - boot_time)) < 0.01);
		input_unregister_device(dev);
	});

	test('grabbing and revoking', async () => {
		const { dev, path } = make_input();
		const proc = make_process();
		const [first, second] = [await syscall(proc, 'open', path, O_RDWR | O_NONBLOCK, 0), await syscall(proc, 'open', path, O_RDWR, 0)];

		assert.equal(await syscall(proc, 'ioctl', first, input.EvdevIoctl.Grab, 0), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'ioctl', first, input.EvdevIoctl.Grab, 1), 0);
		assert.equal(await syscall(proc, 'ioctl', second, input.EvdevIoctl.Grab, 1), -Errno.EBUSY);
		input_report_key(dev, codes.Key.A, true);
		input_sync(dev);
		assert.equal((await read_events(proc, first)).length, 2);

		const reading = syscall(proc, 'read', second, 240, -1);
		await setImmediate();
		assert.equal(await syscall(proc, 'ioctl', first, input.EvdevIoctl.Revoke, 0), 0);
		assert.equal(await syscall(proc, 'read', first, 240, -1), -Errno.ENODEV);
		assert.equal(await syscall(proc, 'ioctl', first, input.EvdevIoctl.GetVersion, undefined), -Errno.ENODEV);

		// Closing a client leaves what others have alone
		assert.equal(await syscall(proc, 'ioctl', second, input.EvdevIoctl.Grab, 1), 0);
		await syscall(proc, 'close', first);
		assert.equal(await syscall(proc, 'ioctl', second, input.EvdevIoctl.Grab, 0), 0);
		input_report_key(dev, codes.Key.A, false);
		input_sync(dev);
		assert.equal(await reading, 48);
		input_unregister_device(dev);
	});

	test('unplugging wakes up every reader', async () => {
		const { dev, path } = make_input();
		const proc = make_process();
		const fds = [await syscall(proc, 'open', path, O_RDWR, 0), await syscall(proc, 'open', path, O_RDWR, 0)];
		const reads = fds.map(fd => syscall(proc, 'read', fd, 240, -1));
		await setImmediate();
		input_unregister_device(dev);
		assert.deepEqual(await Promise.all(reads), [-Errno.ENODEV, -Errno.ENODEV]);

		await syscall(proc, 'poll', [{ fd: fds[0], events: EPOLLIN | EPOLLOUT }], 0);
		assert.equal(new Uint16Array(region_of(proc).buffer)[0], EPOLLERR | EPOLLHUP);
		assert.equal(await syscall(proc, 'write', fds[0], new Uint8Array(24), -1), -Errno.ENODEV);
		assert.ok(!fs.existsSync(path));
		proc.exit();
		assert.equal(dev.users, 0);
	});
});

suite('Gamepad IDs', () => {
	for (const [id, name, vendor, product] of [
		['Xbox 360 Controller (STANDARD GAMEPAD Vendor: 045e Product: 028e)', 'Xbox 360 Controller', 0x45e, 0x28e],
		['Logitech (Pro) (Vendor: 046d Product: C216)', 'Logitech (Pro)', 0x46d, 0xc216],
		['Xbox 360 Controller (XInput STANDARD GAMEPAD)', 'Xbox 360 Controller', 0, 0],
		['045e-028e-Microsoft X-Box 360 pad', 'Microsoft X-Box 360 pad', 0x45e, 0x28e],
		['54c-5c4-Wireless-Controller', 'Wireless-Controller', 0x54c, 0x5c4],
		['xinput', 'xinput', 0, 0],
		['', 'Gamepad', 0, 0],
	] as const) {
		test(id || '(nothing)', () => assert.deepEqual(parse_gamepad_id(id), { name, vendor, product }));
	}
});

suite('Gamepads', () => {
	test('are only polled while they are open', async () => {
		const pad = page.connect(0);
		const proc = make_process();
		const polls = page.polls;
		assert.equal(page.frames.size, 0);

		const fd = await syscall(proc, 'open', node_of(0, 'event'), O_RDONLY, 0);
		assert.equal(page.polls, polls + 1);
		assert.equal(page.frames.size, 1);

		const reading = read_events(proc, fd);
		await setImmediate();
		page.frame();
		press(pad, 0);
		pad.axes[0] = -1;
		pad.axes[3] = 1;
		page.frame();
		assert.deepEqual(await reading, [
			[EventType.ABS, AbsoluteAxis.X, -32768],
			[EventType.ABS, AbsoluteAxis.RY, 32767],
			[EventType.KEY, Button.SOUTH, 1],
			sync,
		]);

		// Without a new timestamp there is nothing to look at
		pad.axes[0] = 0;
		page.frame();
		assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLIN }], 0), 0);

		await syscall(proc, 'close', fd);
		assert.equal(page.frames.size, 0);
		page.disconnect(0);
	});

	test('report the standard mapping like Linux', async () => {
		const expected: [index: number, type: number, code: number, value: number][] = [
			[0, EventType.KEY, Button.SOUTH, 1],
			[1, EventType.KEY, Button.EAST, 1],
			[2, EventType.KEY, Button.WEST, 1],
			[3, EventType.KEY, Button.NORTH, 1],
			[4, EventType.KEY, Button.TL, 1],
			[5, EventType.KEY, Button.TR, 1],
			[6, EventType.ABS, AbsoluteAxis.Z, 1023],
			[7, EventType.ABS, AbsoluteAxis.RZ, 1023],
			[8, EventType.KEY, Button.SELECT, 1],
			[9, EventType.KEY, Button.START, 1],
			[10, EventType.KEY, Button.THUMBL, 1],
			[11, EventType.KEY, Button.THUMBR, 1],
			[12, EventType.ABS, AbsoluteAxis.HAT0Y, -1],
			[13, EventType.ABS, AbsoluteAxis.HAT0Y, 1],
			[14, EventType.ABS, AbsoluteAxis.HAT0X, -1],
			[15, EventType.ABS, AbsoluteAxis.HAT0X, 1],
			[16, EventType.KEY, Button.MODE, 1],
		];
		const pad = page.connect(0);
		const proc = make_process();
		const fd = await syscall(proc, 'open', node_of(0, 'event'), O_RDONLY, 0);
		for (const [index, ...event] of expected) {
			press(pad, index);
			page.frame();
			assert.deepEqual(await read_events(proc, fd), [event, sync]);
			press(pad, index, 0);
			page.frame();
			await read_events(proc, fd);
		}
		page.disconnect(0);

		const xbox = page.connect(0, { id: '045e-02ea-Xbox' });
		const xbox_fd = await syscall(proc, 'open', node_of(0, 'event'), O_RDONLY, 0);
		press(xbox, 2);
		page.frame();
		assert.deepEqual(await read_events(proc, xbox_fd), [[EventType.KEY, Button.X, 1], sync]);
		page.disconnect(0);
	});

	test('report other mappings in order', async () => {
		const pad = page.connect(1, {
			mapping: '',
			axes: Array(12).fill(0),
			buttons: Array(18).fill({ pressed: false, value: 0 }),
			vibrationActuator: null,
		});
		const proc = make_process();
		const fd = await syscall(proc, 'open', node_of(1, 'event'), O_RDONLY, 0);
		press(pad, 1);
		press(pad, 16);
		pad.axes[2] = 1;
		pad.axes[11] = 1;
		page.frame();
		assert.deepEqual(await read_events(proc, fd), [
			[EventType.ABS, AbsoluteAxis.Z, 32767],
			[EventType.ABS, AbsoluteAxis.HAT0X, 32767],
			[EventType.KEY, Button.THUMB, 1],
			[EventType.KEY, Button.TRIGGER_HAPPY, 1],
			sync,
		]);
		await syscall(proc, 'ioctl', fd, input.EvdevIoctl.GetEffectCount, undefined);
		assert.equal(region_of(proc)[0], 0);
		page.disconnect(1);
	});

	test('unplugging while something is held down', async () => {
		const pad = page.connect(0);
		const proc = make_process();
		const path = node_of(0, 'js');
		const fd = await syscall(proc, 'open', path, O_RDONLY, 0);
		await read_js(proc, fd);
		const reading = syscall(proc, 'read', fd, 80, -1);
		await setImmediate();
		press(pad, 0);
		page.disconnect(0);
		assert.equal(await reading, -Errno.ENODEV);
		assert.equal(page.frames.size, 0);
		assert.ok(!fs.existsSync(path));
		page.connect(0);
		assert.ok(fs.existsSync(node_of(0, 'js')));
		page.disconnect(0);
	});
});

suite('Pages', () => {
	test('that may not use gamepads have none', async () => {
		const driver = '/sys/bus/platform/drivers/gamepad';
		page.connect(0);
		fs.writeFileSync(driver + '/unbind', 'gamepad');
		assert.ok(!fs.existsSync('/dev/input/js0'));

		const { getGamepads } = page.navigator;
		page.navigator.getGamepads = () => {
			throw new DOMException('not allowed', 'SecurityError');
		};
		fs.writeFileSync(driver + '/bind', 'gamepad');
		assert.ok(!fs.existsSync(driver + '/gamepad'));
		page.navigator.getGamepads = getGamepads;

		// Gamepads that are already there are found, and their events aren't handled twice
		fs.writeFileSync(driver + '/bind', 'gamepad');
		page.connect(0);
		assert.deepEqual(fs.readdirSync('/dev/input'), ['event0', 'js0']);
		page.disconnect(0);
	});

	test('can use the files directly, without waiting', () => {
		page.connect(0);
		const fd = fs.openSync(node_of(0, 'event'), 'r');
		assert.throws(() => fs.readSync(fd, new Uint8Array(24)), { code: 'EAGAIN' });
		assert.equal(page.frames.size, 1);
		page.disconnect(0);
		assert.equal(page.frames.size, 0);
		assert.throws(() => fs.readSync(fd, new Uint8Array(24)));
	});
});

suite('joydev', () => {
	test('describes the state first', async () => {
		const pad = page.connect(0);
		press(pad, 1);
		pad.axes[0] = 1;
		const proc = make_process();
		const fd = await syscall(proc, 'open', node_of(0, 'js'), O_RDONLY | O_NONBLOCK, 0);
		assert.equal(await syscall(proc, 'read', fd, 7, -1), -Errno.EINVAL);

		const initial = [...(await read_js(proc, fd, 5)), ...(await read_js(proc, fd))];
		// 11 buttons, then both sticks, the triggers and the d-pad
		assert.equal(initial.length, 11 + 8);
		assert.deepEqual(initial[1], [js.JsEventType.Button | js.JsEventType.Init, 1, 1]);
		assert.deepEqual(initial[11], [js.JsEventType.Axis | js.JsEventType.Init, 0, 32767]);
		// A trigger that isn't pressed is all the way at one end
		assert.deepEqual(initial[13], [js.JsEventType.Axis | js.JsEventType.Init, 2, -32767]);
		assert.equal(await syscall(proc, 'read', fd, 80, -1), -Errno.EAGAIN);

		press(pad, 1, 0);
		press(pad, 15);
		pad.axes[0] = 0.001;
		page.frame();
		assert.deepEqual(await read_js(proc, fd), [
			[js.JsEventType.Axis, 0, 0],
			[js.JsEventType.Button, 1, 0],
			[js.JsEventType.Axis, 6, 32767],
		]);
		page.disconnect(0);
	});

	test('ioctls', async () => {
		page.connect(0);
		const proc = make_process();
		const fd = await syscall(proc, 'open', node_of(0, 'js'), O_RDONLY, 0);
		const ioctl = async (command: number, argument?: unknown): Promise<[number, Uint8Array]> => [
			await syscall(proc, 'ioctl', fd, command, argument),
			region_of(proc),
		];

		assert.equal(new Uint32Array((await ioctl(js.JoystickIoctl.GetVersion))[1].buffer)[0], 0x020100);
		assert.deepEqual([...(await ioctl(js.JoystickIoctl.GetAxisCount))[1]], [8]);
		assert.deepEqual([...(await ioctl(js.JoystickIoctl.GetButtonCount))[1]], [11]);
		assert.equal(decodeUTF8((await ioctl(js.JSIOCGNAME(128)))[1]), 'Fake pad\0');

		const [length, axes] = await ioctl(js.JSIOCGAXMAP());
		assert.equal(length, 64);
		assert.deepEqual([...axes.subarray(0, 8)], [0, 1, 2, 3, 4, 5, 16, 17]);
		const [button_length, buttons] = await ioctl(js.JSIOCGBTNMAP());
		assert.equal(button_length, 1024);
		assert.deepEqual([...new Uint16Array(buttons.buffer, 0, 3)], [Button.SOUTH, Button.EAST, Button.NORTH]);

		axes.set([1, 0]);
		assert.equal((await ioctl(js.JSIOCSAXMAP(), axes))[0], 0);
		assert.deepEqual([...(await ioctl(js.JSIOCGAXMAP(2)))[1]], [1, 0]);
		assert.equal((await ioctl(js.JSIOCSAXMAP(1), new Uint8Array([64])))[0], -Errno.EINVAL);
		assert.equal((await ioctl(js.JSIOCSBTNMAP(2), new Uint8Array([1, 0])))[0], -Errno.EINVAL);
		assert.equal((await ioctl(js.JSIOCSBTNMAP(3), new Uint8Array(3)))[0], -Errno.EINVAL);

		// There is one correction per axis, even though the number only has room for one
		const [, corrections] = await ioctl(js.JoystickIoctl.GetCorrection);
		assert.equal(corrections.byteLength, 8 * 36);
		assert.deepEqual([...new Int32Array(corrections.buffer, 0, 4)], [-128, 128, 16513, 16513]);
		assert.equal((await ioctl(js.JoystickIoctl.SetCorrection, corrections))[0], 0);

		const memory: GuestMemory = make_memory(4096);
		assert.equal((gather_ioctl(js.JoystickIoctl.SetCorrection, 0x100, memory) as Uint8Array).byteLength, 64 * 36);
		scatter_ioctl(js.JoystickIoctl.GetCorrection, 0x100, corrections, memory);
		assert.deepEqual(memory.read(0x100, corrections.byteLength), corrections);
		page.disconnect(0);
	});

	test('leaves other devices alone', () => {
		const { dev } = make_input();
		assert.ok(!fs.readdirSync(`/sys/class/input/${dev.device.name}`).some(name => name.startsWith('js')));
		input_unregister_device(dev);

		const touchscreen = make_input(dev => {
			input_set_abs_params(dev, AbsoluteAxis.X, 0, 100);
			input_set_capability(dev, EventType.KEY, Button.TOUCH);
		});
		assert.ok(!fs.readdirSync(`/sys/class/input/${touchscreen.dev.device.name}`).some(name => name.startsWith('js')));
		input_unregister_device(touchscreen.dev);
	});
});

suite('Rumble', () => {
	async function setup() {
		const actuator = new FakeActuator();
		page.connect(0, { vibrationActuator: actuator });
		const proc = make_process();
		const path = node_of(0, 'event');
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);
		const play = (id: number, count: number) => syscall(proc, 'write', fd, new Uint8Array(event_bytes(EventType.FF, id, count)), -1);
		return { actuator, proc, path, fd, play };
	}

	/** `struct ff_effect` for a rumble */
	function rumble(size: number, strong: number, weak: number, length: number, id: number = -1): Uint8Array {
		const bytes = new Uint8Array(size);
		const effect = new input.FfEffectAbi(bytes.buffer);
		Object.assign(effect, { type: input.ForceFeedback.Rumble, id });
		effect.replay.length = length;
		Object.assign(effect.u.rumble, { strong_magnitude: strong, weak_magnitude: weak });
		return bytes;
	}

	test('plays for as long as the effect is', async () => {
		const { actuator, proc, fd, play } = await setup();
		await syscall(proc, 'ioctl', fd, input.EvdevIoctl.GetEffectCount, undefined);
		assert.equal(region_of(proc)[0], 16);
		await syscall(proc, 'ioctl', fd, input.EVIOCGBIT(EventType.FF, 16), undefined);
		assert.equal(region_of(proc)[input.ForceFeedback.Rumble >> 3] & 1, 1);

		assert.equal(await syscall(proc, 'ioctl', fd, input.EVIOCSFF(48), rumble(48, 0xffff, 0, 200)), 0);
		assert.equal(new Int16Array(region_of(proc).buffer)[1], 0);
		assert.equal(await syscall(proc, 'ioctl', fd, input.EVIOCSFF(44), rumble(44, 0, 0xffff, 0)), 0);
		assert.equal(new Int16Array(region_of(proc).buffer)[1], 1);
		assert.equal(await syscall(proc, 'ioctl', fd, input.EVIOCSFF(40), rumble(44, 0, 0, 0).subarray(0, 40)), -Errno.EINVAL);

		await play(0, 1);
		await setImmediate();
		assert.deepEqual(actuator.played.splice(0), [{ type: 'dual-rumble', duration: 5000, strong: 1, weak: 0 }]);
		await play(1, 1);
		await setImmediate();
		assert.deepEqual(actuator.played.splice(0), [{ type: 'dual-rumble', duration: 5000, strong: 1, weak: 1 }]);
		await setTimeout(400);
		assert.equal(actuator.resets, 0);
		assert.deepEqual(actuator.played.splice(0), [{ type: 'dual-rumble', duration: 5000, strong: 0, weak: 1 }]);

		await play(1, 0);
		await setImmediate();
		assert.equal(actuator.resets, 1);
		page.disconnect(0);
	});

	test('effects belong to a file and stop with it', async () => {
		const { actuator, proc, path, fd, play } = await setup();
		await syscall(proc, 'ioctl', fd, input.EVIOCSFF(44), rumble(44, 0x8000, 0, 0));
		await play(0, 1);

		const other = await syscall(proc, 'open', path, O_RDWR, 0);
		assert.equal(await syscall(proc, 'ioctl', other, input.EvdevIoctl.RemoveEffect, 0), -Errno.EACCES);
		assert.equal(await syscall(proc, 'ioctl', other, input.EVIOCSFF(44), rumble(44, 0, 0, 0, 0)), -Errno.EACCES);
		assert.equal(await syscall(proc, 'ioctl', other, input.EvdevIoctl.RemoveEffect, 7), -Errno.EINVAL);
		await syscall(proc, 'close', other);
		assert.equal(actuator.resets, 0);
		await syscall(proc, 'close', fd);
		await setImmediate();
		assert.equal(actuator.resets, 1);
		page.disconnect(0);
	});

	test('gain, repeats, waves and no more than 16 effects', async () => {
		const { actuator, proc, fd, play } = await setup();
		await syscall(proc, 'ioctl', fd, input.EVIOCSFF(44), rumble(44, 0xffff, 0, 10));
		await play(input.ForceFeedback.Gain, 0x8000);
		await play(0, 3);
		await setTimeout(300);
		assert.equal(actuator.played.length, 3);
		assert.ok(actuator.played.every(({ strong }) => Math.abs(strong - 0.5) < 0.001));
		assert.equal(actuator.resets, 3);

		await play(input.ForceFeedback.Gain, 0xffff);
		const wave = {
			type: input.ForceFeedback.Periodic,
			id: -1,
			periodic: { waveform: input.ForceFeedback.Sine, period: 50, magnitude: 0x7fff, offset: 0, phase: 0 },
		} satisfies input.FfEffect;
		assert.equal(await syscall(proc, 'ioctl', fd, input.EVIOCSFF(), wave), 0);
		await play(1, 1);
		await setImmediate();
		assert.deepEqual(actuator.played.at(-1), { type: 'dual-rumble', duration: 5000, strong: 1, weak: 1 });

		for (let i = 2; i < 16; i++) await syscall(proc, 'ioctl', fd, input.EVIOCSFF(), wave);
		assert.equal(await syscall(proc, 'ioctl', fd, input.EVIOCSFF(), wave), -Errno.ENOSPC);
		assert.equal(await syscall(proc, 'ioctl', fd, input.EVIOCSFF(), { ...wave, type: input.ForceFeedback.Constant }), -Errno.EINVAL);
		page.disconnect(0);
	});

	test('a hidden page does not break anything', async () => {
		const { actuator, proc, fd, play } = await setup();
		await syscall(proc, 'ioctl', fd, input.EVIOCSFF(44), rumble(44, 1, 1, 0));
		actuator.hidden = true;
		assert.equal(await play(0, 1), 24);
		assert.equal(await play(0, 0), 24);
		await setImmediate();
		page.disconnect(0);
	});
});

after(async () => {
	page.connect(0);
	page.connect(2);
	const proc = make_process();
	const fd = await syscall(proc, 'open', node_of(2, 'event'), O_RDONLY, 0);
	const reading = syscall(proc, 'read', fd, 24, -1);
	await setImmediate();
	for (const module of [gamepad, joydev, evdev, input_core]) await module.dispose();
	assert.equal(await reading, -Errno.ENODEV);
	assert.deepEqual(fs.readdirSync('/sys/class/input'), []);
	assert.equal(page.frames.size, 0);
	page.connect(3);
	assert.deepEqual(fs.readdirSync('/sys/class/input'), []);
	assert.doesNotMatch(fs.readFileSync('/proc/devices', 'utf8'), /input/);
});
