// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * `/dev/input/js*`, the older interface to joysticks and gamepads.
 * @see `<linux>/drivers/input/joydev.c`
 */
import { InputBus } from '@zenfs/linux/uapi/input';
import { ABS_MAX, AbsoluteAxis, Button, EventType, InputProperty, KEY_MAX } from '@zenfs/linux/uapi/input-event-codes';
import type { JsCorr } from '@zenfs/linux/uapi/joystick';
import {
	JoystickIoctl,
	js_axis_count,
	js_button_count,
	JS_VERSION,
	JsCorrection,
	JsEvent,
	JsEventType,
	JSIOCGAXMAP,
	JSIOCGBTNMAP,
	JSIOCGNAME,
	JSIOCSAXMAP,
	JSIOCSBTNMAP,
} from '@zenfs/linux/uapi/joystick';
import { withErrno } from 'kerium';
import type { DeviceFile, DeviceIoctl, FileOperations } from '../../fs/devtmpfs.js';
import { EPOLLERR, EPOLLHUP, EPOLLIN } from '../../fs/devtmpfs.js';
import { Module } from '../../module.js';
import { WaitQueue } from '../../wait.js';
import type { InputDev, InputDeviceId, InputHandler, InputValue } from './input.js';
import {
	input_close_device,
	input_core,
	input_match_device_id,
	input_open_device,
	input_register_handler,
	input_unregister_handler,
	InputNode,
} from './input.js';

/** How many events a client can fall behind before it is told the whole state again */
const buffer_size = 64;

type JsEventFields = Pick<JsEvent, 'time' | 'value' | 'type' | 'number'>;

function correct(value: number, { type, coef }: JsCorr): number {
	if (type != JsCorrection.None && type != JsCorrection.Broken) return 0;

	if (type == JsCorrection.Broken) {
		if (value <= coef[0]) value = (coef[2] * (value - coef[0])) >> 14;
		else value = value < coef[1] ? 0 : (coef[3] * (value - coef[1])) >> 14;
	}

	return Math.max(-32767, Math.min(value, 32767));
}

/** What scales an axis to the range of a joystick */
function default_correction(dev: InputDev, axis: number): JsCorr {
	const { minimum, maximum, fuzz, flat } = dev.absinfo![axis];
	const coef = Array<number>(8).fill(0);
	if (minimum == maximum) return { type: JsCorrection.None, prec: 0, coef };

	const center = Math.trunc((maximum + minimum) / 2);
	coef[0] = center - flat;
	coef[1] = center + flat;

	const reach = Math.trunc((maximum - minimum) / 2) - 2 * flat;
	if (reach) coef[2] = coef[3] = Math.trunc((1 << 29) / reach);

	return { type: JsCorrection.Broken, prec: fuzz, coef };
}

/** An open file, i.e. `struct joydev_client` */
class JoydevClient {
	protected queue: JsEventFields[] = [];
	/** How much of the initial state has been read */
	protected started: number = 0;

	public constructor(public readonly joydev: Joydev) {}

	public get readable(): boolean {
		return this.starting || this.queue.length > 0;
	}

	protected get starting(): boolean {
		return this.started < this.joydev.button_count + this.joydev.axis_count;
	}

	public pass_event(event: JsEventFields): void {
		// Nothing is kept until the whole initial state has been read
		if (this.starting) return;

		this.queue.push(event);
		if (this.queue.length < buffer_size) return;
		this.queue = [];
		this.started = 0;
	}

	public take(): JsEventFields | undefined {
		if (!this.starting) return this.queue.shift();

		const { dev, button_count, button_map, axis_values } = this.joydev;
		const index = this.started++;
		const time = Math.trunc(performance.now());

		if (index < button_count)
			return { time, type: JsEventType.Button | JsEventType.Init, number: index, value: Number(dev.key.test(button_map[index])) };

		const number = index - button_count;
		return { time, type: JsEventType.Axis | JsEventType.Init, number, value: axis_values[number] };
	}
}

/** A device with a `/dev/input/js*`, i.e. `struct joydev` */
class Joydev extends InputNode {
	public readonly wait = new WaitQueue();
	public readonly clients = new Set<JoydevClient>();

	/** The code of each axis and button, by number */
	public readonly axis_map = new Uint8Array(js_axis_count);
	public readonly button_map = new Uint16Array(js_button_count);

	public readonly axis_count: number;
	public readonly button_count: number;

	/** By the number of the axis */
	public corrections: JsCorr[];
	public axis_values: number[];

	/** The number of each axis and button by code, with the codes of buttons starting at `BTN_MISC` */
	protected readonly axis_numbers = new Uint8Array(js_axis_count);
	protected readonly button_numbers = new Uint16Array(js_button_count);

	public constructor(dev: InputDev) {
		super(dev, joydev_handler, { prefix: 'js', legacy_base: 0, legacy_count: 16, ops: { ...joydev_ops, open: file => this.open_client(file) } });

		const axes = [...dev.absbit];
		const codes = [...dev.keybit].filter((code: Button) => code >= Button.MISC);
		const buttons = [...codes.filter((code: Button) => code >= Button.JOYSTICK), ...codes.filter((code: Button) => code < Button.JOYSTICK)];

		this.axis_count = axes.length;
		this.button_count = buttons.length;
		this.set_axis_map(Uint8Array.from(axes));
		this.set_button_map(Uint16Array.from(buttons));

		this.corrections = axes.map(axis => default_correction(dev, axis));
		this.axis_values = axes.map(() => 0);
	}

	protected open_client(file: DeviceFile<JoydevClient>): Promise<void> | undefined {
		const client = new JoydevClient(this);
		file.private_data = client;
		this.clients.add(client);

		const failed = (error: unknown): never => {
			this.clients.delete(client);
			throw error;
		};

		try {
			const opening = input_open_device(this)?.then(() => this.refresh(), failed);
			if (!opening) this.refresh();
			return opening;
		} catch (error) {
			failed(error);
		}
	}

	protected hangup(): void {
		this.wait.wake_up();
	}

	/** Work out where every axis is */
	public refresh(): void {
		this.axis_values = this.corrections.map((correction, i) => correct(this.dev.absinfo![this.axis_map[i]].value, correction));
	}

	public set_axis_map(codes: Uint8Array): void {
		if (codes.subarray(0, this.axis_count).some(code => code > ABS_MAX)) throw withErrno('EINVAL');
		this.axis_map.set(codes.subarray(0, js_axis_count));
		for (let i = 0; i < this.axis_count; i++) this.axis_numbers[this.axis_map[i]] = i;
	}

	public set_button_map(codes: Uint16Array): void {
		if (codes.subarray(0, this.button_count).some(code => code < (Button.MISC as number) || code > KEY_MAX)) throw withErrno('EINVAL');
		this.button_map.set(codes.subarray(0, js_button_count));
		for (let i = 0; i < this.button_count; i++) this.button_numbers[this.button_map[i] - Button.MISC] = i;
	}

	/** @returns nothing when it isn't something a joystick reports */
	public translate({ type, code, value }: InputValue): JsEventFields | undefined {
		const time = Math.trunc(performance.now());

		if (type == EventType.KEY && code >= (Button.MISC as number) && value != 2) {
			return { time, type: JsEventType.Button, number: this.button_numbers[code - Button.MISC], value };
		}

		if (type != EventType.ABS) return;

		const number = this.axis_numbers[code];
		const corrected = correct(value, this.corrections[number]);
		if (corrected == this.axis_values[number]) return;
		this.axis_values[number] = corrected;
		return { time, type: JsEventType.Axis, number, value: corrected };
	}
}

type JoydevIoctl = DeviceIoctl<JoydevClient>;

const joydev_ioctls: Record<number, JoydevIoctl> = {
	[JoystickIoctl.GetVersion]: () => JS_VERSION,
	[JoystickIoctl.GetAxisCount]: ($, { private_data: { joydev } }) => joydev.axis_count,
	[JoystickIoctl.GetButtonCount]: ($, { private_data: { joydev } }) => joydev.button_count,
	[JSIOCGNAME(0)]: ($, { private_data: { joydev } }) => joydev.dev.name ?? '',
	[JoystickIoctl.SetCorrection]($, { private_data: { joydev } }, corrections: JsCorr[]) {
		if (corrections.length < joydev.axis_count) throw withErrno('EFAULT');
		joydev.corrections = structuredClone(corrections.slice(0, joydev.axis_count));
		joydev.refresh();
	},
	[JoystickIoctl.GetCorrection]: ($, { private_data: { joydev } }) => structuredClone(joydev.corrections),
	[JSIOCSAXMAP(0)]: ($, { private_data: { joydev } }, codes: Uint8Array) => joydev.set_axis_map(codes),
	[JSIOCGAXMAP(0)]: ($, { private_data: { joydev } }) => joydev.axis_map.slice(),
	[JSIOCSBTNMAP(0)]: ($, { private_data: { joydev } }, codes: Uint16Array) => joydev.set_button_map(codes),
	[JSIOCGBTNMAP(0)]: ($, { private_data: { joydev } }) => joydev.button_map.slice(),
};

const joydev_ops: FileOperations<JoydevClient> = {
	release({ private_data: client }) {
		client.joydev.clients.delete(client);
		if (client.joydev.exist) input_close_device(client.joydev);
	},
	read({ private_data: client }, buffer, start, end) {
		if (!client.joydev.exist) throw withErrno('ENODEV');
		const count = Math.floor((end - start) / JsEvent.size);
		if (!count) throw withErrno('EINVAL');
		if (!client.readable) throw withErrno('EAGAIN');

		let length = 0;
		while (length < count * JsEvent.size && client.readable) {
			Object.assign(new JsEvent(buffer.buffer, buffer.byteOffset + length), client.take());
			length += JsEvent.size;
		}
		return length;
	},
	poll: ({ private_data: client }) => (client.readable ? EPOLLIN : 0) | (client.joydev.exist ? 0 : EPOLLHUP | EPOLLERR),
	poll_wait: ({ private_data: client }) => client.joydev.wait,
	// Too small a read doesn't wait to fail
	read_ready: ({ private_data: client }, count) => count < JsEvent.size || client.readable,
	ioctl: Object.fromEntries(
		Object.entries(joydev_ioctls).map(([command, op]): [string, JoydevIoctl] => [
			command,
			($, file, argument) => {
				if (!file.private_data.joydev.exist) throw withErrno('ENODEV');
				return op($, file, argument);
			},
		])
	),
};

const accelerometer = (vendor: number, product: number): InputDeviceId => ({ vendor, product, propbit: [InputProperty.ACCELEROMETER] });

/** Things that look like joysticks, but are something else or part of one */
const joydev_blacklist: InputDeviceId[] = [
	{ evbit: [EventType.KEY], keybit: [Button.TOUCH] },
	{ evbit: [EventType.KEY], keybit: [Button.DIGI] },
	...[0x0268, 0x05c4, 0x09cc, 0x0ba0].map(product => accelerometer(0x054c, product)),
	accelerometer(0x20d6, 0xcb17),
	...[0x2006, 0x2007, 0x2009, 0x200e].map(product => accelerometer(0x057e, product)),
];

/** Virtual machines have mice with a position, which would otherwise be taken for a joystick */
function is_absolute_mouse(dev: InputDev): boolean {
	const types = [EventType.SYN, EventType.KEY, EventType.ABS];
	return (
		[types, [...types, EventType.MSC], [...types, EventType.MSC, EventType.REL]].some(expected => dev.evbit.equals(expected)) &&
		dev.absbit.equals([AbsoluteAxis.X, AbsoluteAxis.Y]) &&
		dev.keybit.equals([Button.LEFT, Button.RIGHT, Button.MIDDLE]) &&
		(dev.id.bustype as InputBus) != InputBus.Amiga
	);
}

const joydev_handler: InputHandler<Joydev> = {
	name: 'joydev',
	id_table: [
		...[AbsoluteAxis.X, AbsoluteAxis.Z, AbsoluteAxis.WHEEL, AbsoluteAxis.THROTTLE].map(axis => ({ evbit: [EventType.ABS], absbit: [axis] })),
		...[Button.JOYSTICK, Button.GAMEPAD, Button.TRIGGER_HAPPY].map(button => ({ evbit: [EventType.KEY], keybit: [button] })),
	],
	match: dev => !joydev_blacklist.some(id => input_match_device_id(dev, id)) && !is_absolute_mouse(dev),
	connect: dev => new Joydev(dev).register(),
	disconnect: joydev => joydev.unregister(),
	events(joydev, values) {
		for (const value of values) {
			const event = joydev.translate(value);
			if (!event) continue;
			for (const client of joydev.clients) client.pass_event(event);
			joydev.wait.wake_up();
		}
	},
};

/** `/dev/input/js*` for every input device that is a joystick */
export const joydev: Module = new Module({
	name: 'joydev',
	description: 'Joystick device interfaces',
	license: 'LGPL-3.0-or-later',
	init() {
		this.use(input_core);
		input_register_handler(joydev_handler);
	},
	exit: () => input_unregister_handler(joydev_handler),
});
