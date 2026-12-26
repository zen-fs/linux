// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The input core, which goes between the drivers of input devices and the handlers programs get events from.
 * @see `<linux>/drivers/input/input.c`
 */
import type { InputAbsinfoFields, InputIdFields } from '@zenfs/linux/uapi/input';
import { FF_MAX } from '@zenfs/linux/uapi/input';
import {
	ABS_MAX,
	AbsoluteAxis,
	EV_MAX,
	EventType,
	INPUT_PROP_MAX,
	Key,
	KEY_MAX,
	LED_MAX,
	MSC_MAX,
	REL_MAX,
	REP_MAX,
	RepeatSetting,
	SND_MAX,
	SW_MAX,
	SynchronizationEvent,
} from '@zenfs/linux/uapi/input-event-codes';
import { withErrno } from 'kerium';
import { err, info } from 'kerium/log';
import type { DeviceAttribute, DevT } from '../../device.js';
import { Device } from '../../device.js';
import * as char_dev from '../../fs/char_dev.js';
import { CharDevice } from '../../fs/char_dev.js';
import type { DeviceFile, FileOperations } from '../../fs/devtmpfs.js';
import type { UEventEnv } from '../../kobject.js';
import { Module } from '../../module.js';
import { Class } from '../base/class.js';
import { Bitmap } from './bitmap.js';
import type { FfDevice } from './ff-core.js';
import { input_ff_destroy } from './ff-core.js';

export const input_major = 13;

const max_char_devices = 1024,
	first_dynamic_minor = 256;

/** `/sys/class/input` */
export const input_class = new Class('input', { dev_node: device => ({ name: 'input/' + device.name }) });

/** `struct input_value` */
export interface InputValue {
	type: EventType;
	code: number;
	value: number;
}

/** The bitmap holding the codes a device has of each type, and what sysfs calls it */
const code_bits = {
	[EventType.KEY]: ['keybit', 'key'],
	[EventType.REL]: ['relbit', 'rel'],
	[EventType.ABS]: ['absbit', 'abs'],
	[EventType.MSC]: ['mscbit', 'msc'],
	[EventType.LED]: ['ledbit', 'led'],
	[EventType.SND]: ['sndbit', 'snd'],
	[EventType.FF]: ['ffbit', 'ff'],
	[EventType.SW]: ['swbit', 'sw'],
} as const;

const code_types = [EventType.KEY, EventType.REL, EventType.ABS, EventType.MSC, EventType.LED, EventType.SND, EventType.FF, EventType.SW] as const;

/**
 * The codes a device has of a type of events.
 * For `EV_SYN` this is the types themselves, like `EVIOCGBIT` does it.
 */
export function input_bits(dev: InputDev, type: EventType): Bitmap | undefined {
	if (type == EventType.SYN) return dev.evbit;
	return Object.hasOwn(code_bits, type) ? dev[code_bits[type as keyof typeof code_bits][0]] : undefined;
}

let input_no = 0;

/**
 * A device that has input events, i.e. `struct input_dev`.
 * Describe what it can do before registering it.
 */
export class InputDev {
	/** `/sys/class/input/input<n>` */
	public readonly device: Device;

	public name?: string;
	/** Where the device is attached */
	public phys?: string;
	/** Something that identifies the device, like a serial number */
	public uniq?: string;
	public readonly id: InputIdFields = { bustype: 0 as number, vendor: 0, product: 0, version: 0 };

	public readonly propbit = new Bitmap(INPUT_PROP_MAX + 1);
	public readonly evbit = new Bitmap(EV_MAX + 1);
	public readonly keybit = new Bitmap(KEY_MAX + 1);
	public readonly relbit = new Bitmap(REL_MAX + 1);
	public readonly absbit = new Bitmap(ABS_MAX + 1);
	public readonly mscbit = new Bitmap(MSC_MAX + 1);
	public readonly ledbit = new Bitmap(LED_MAX + 1);
	public readonly sndbit = new Bitmap(SND_MAX + 1);
	public readonly ffbit = new Bitmap(FF_MAX + 1);
	public readonly swbit = new Bitmap(SW_MAX + 1);

	/** The keys that are down */
	public readonly key = new Bitmap(KEY_MAX + 1);
	/** The LEDs that are on */
	public readonly led = new Bitmap(LED_MAX + 1);
	/** The sounds that are playing */
	public readonly snd = new Bitmap(SND_MAX + 1);
	/** The switches that are on */
	public readonly sw = new Bitmap(SW_MAX + 1);

	/** By axis, once there is one */
	public absinfo?: InputAbsinfoFields[];

	/** The autorepeat delay and period, in milliseconds. One that repeats by itself sets these before it is registered. */
	public readonly rep: number[] = [0, 0];

	/** How many events the device has at once at most, if that is more than its axes suggest */
	public hint_events_per_packet: number = 0;

	/** Set by `input_ff_create` */
	public ff?: FfDevice;

	/** Called when something starts listening to the device */
	public open?: () => void | Promise<void>;
	/** Called when nothing is listening to the device anymore */
	public close?: () => void | Promise<void>;
	/** Called for events that are for the device, like turning on an LED */
	public event?: (type: number, code: number, value: number) => void;
	/** Drop everything a file has the device doing, or everything any file has */
	public flush?: (file?: DeviceFile) => void;

	/** The handle that gets all of the events, if one grabbed the device */
	public grab?: InputHandle;

	/** @internal */
	public readonly handles = new Set<InputHandle>();
	/** How many times handles have the device open @internal */
	public users: number = 0;
	/** Whether `event` can be called @internal */
	public ready: boolean = false;
	/** @internal */
	public going_away: boolean = false;
	/** When the current packet happened, on the monotonic clock in milliseconds @internal */
	public timestamp?: number;
	/** What was reported since the last `SYN_REPORT` @internal */
	public values: InputValue[] = [];
	/** Settles when the driver is done opening @internal */
	public opening?: Promise<void>;
	/** Settles when the driver is done closing @internal */
	public closing?: Promise<void>;
	/** @internal */
	public repeat_timer?: ReturnType<typeof setTimeout>;
	/** Whether the core repeats keys, instead of the driver @internal */
	public softrepeat: boolean = false;

	public constructor(parent?: Device) {
		this.device = new Device({
			name: 'input' + input_no++,
			class: input_class,
			parent,
			type: { dev_attrs: {}, uevent: (device, env) => this.uevent(env) },
		});

		const attribute = (show: () => unknown): DeviceAttribute => ({ mode: 0o444, show: () => String(show()) + '\n' });
		const id = (field: keyof InputIdFields): DeviceAttribute => attribute(() => this.id[field].toString(16).padStart(4, '0'));

		this.device.attrs = {
			name: attribute(() => this.name ?? ''),
			phys: attribute(() => this.phys ?? ''),
			uniq: attribute(() => this.uniq ?? ''),
			modalias: attribute(() => this.modalias),
			properties: attribute(() => this.propbit),
		};

		const capabilities: Record<string, DeviceAttribute> = { ev: attribute(() => this.evbit) };
		for (const type of code_types) {
			const [bits, name] = code_bits[type];
			capabilities[name] = attribute(() => this[bits]);
		}

		this.device.groups = {
			id: { bustype: id('bustype'), vendor: id('vendor'), product: id('product'), version: id('version') },
			capabilities,
		};
	}

	/** What udev looks for a module with */
	public get modalias(): string {
		const id = (value: number): string => value.toString(16).toUpperCase().padStart(4, '0');
		const bits = (bitmap: Bitmap, first: number = 0): string =>
			[...bitmap]
				.filter(bit => bit >= first && bit < bitmap.count - 1)
				.map(bit => bit.toString(16).toUpperCase() + ',')
				.join('');

		const { bustype, vendor, product, version } = this.id;
		return (
			`input:b${id(bustype)}v${id(vendor)}p${id(product)}e${id(version)}-e${bits(this.evbit)}` +
			`k${bits(this.keybit, Key.MIN_INTERESTING)}r${bits(this.relbit)}a${bits(this.absbit)}m${bits(this.mscbit)}` +
			`l${bits(this.ledbit)}s${bits(this.sndbit)}f${bits(this.ffbit)}w${bits(this.swbit)}`
		);
	}

	protected uevent(env: UEventEnv): void {
		const { bustype, vendor, product, version } = this.id;
		env.PRODUCT = [bustype, vendor, product, version].map(part => part.toString(16)).join('/');
		if (this.name !== undefined) env.NAME = `"${this.name}"`;
		if (this.phys !== undefined) env.PHYS = `"${this.phys}"`;
		if (this.uniq !== undefined) env.UNIQ = `"${this.uniq}"`;

		env.PROP = String(this.propbit);
		env.EV = String(this.evbit);
		for (const type of code_types) {
			const [bits, name] = code_bits[type];
			if (this.evbit.test(type)) env[name.toUpperCase()] = String(this[bits]);
		}
		env.MODALIAS = this.modalias;
	}
}

/** Which devices a handler is for. Everything that is there has to match. */
export interface InputDeviceId extends Partial<InputIdFields> {
	evbit?: readonly number[];
	keybit?: readonly number[];
	relbit?: readonly number[];
	absbit?: readonly number[];
	propbit?: readonly number[];
}

export function input_match_device_id(dev: InputDev, id: InputDeviceId): boolean {
	for (const field of ['bustype', 'vendor', 'product', 'version'] as const) {
		if (id[field] !== undefined && id[field] !== dev.id[field]) return false;
	}

	for (const field of ['evbit', 'keybit', 'relbit', 'absbit', 'propbit'] as const) {
		if (!(id[field] ?? []).every(bit => dev[field].test(bit))) return false;
	}

	return true;
}

/** Something that does things with the events of devices, i.e. `struct input_handler` */
export interface InputHandler<Handle extends InputHandle = InputHandle> {
	readonly name: string;
	readonly id_table: readonly InputDeviceId[];
	/** Has the last word on whether a device in `id_table` is for the handler */
	match?(dev: InputDev): boolean;
	/** Attach to a device, by registering a handle */
	connect(dev: InputDev): void;
	disconnect(handle: Handle): void;
	/** Take what a device reported, which ends with a `SYN_REPORT`. This has to copy what it keeps. */
	events(handle: Handle, values: readonly InputValue[]): void;
}

/** A handler attached to a device, i.e. `struct input_handle` */
export interface InputHandle {
	readonly name: string;
	readonly dev: InputDev;
	readonly handler: InputHandler;
	/** How many times the handler has the device open. It only gets events while it does. */
	open: number;
}

const input_devices = new Set<InputDev>();
const input_handlers = new Set<InputHandler>();

/** Mark a device as capable of an event */
export function input_set_capability(dev: InputDev, type: EventType, code: number): void {
	if (type != EventType.PWR) {
		const bits = type == EventType.SYN ? undefined : input_bits(dev, type);
		if (!bits || code >= bits.count) throw withErrno('EINVAL', `Invalid input event ${code} of type ${type}`);
		if (type == EventType.ABS) input_alloc_absinfo(dev);
		bits.set(code);
	}

	dev.evbit.set(type);
}

function input_alloc_absinfo(dev: InputDev): InputAbsinfoFields[] {
	dev.absinfo ??= Array.from({ length: ABS_MAX + 1 }, () => ({ value: 0, minimum: 0, maximum: 0, fuzz: 0, flat: 0, resolution: 0 }));
	return dev.absinfo;
}

/**
 * Give a device an axis.
 * @param fuzz changes smaller than this are taken to be noise
 * @param flat how far from the center still counts as the center
 */
export function input_set_abs_params(dev: InputDev, axis: number, minimum: number, maximum: number, fuzz: number = 0, flat: number = 0): void {
	input_set_capability(dev, EventType.ABS, axis);
	Object.assign(input_alloc_absinfo(dev)[axis], { minimum, maximum, fuzz, flat });
}

/**
 * Set when the events that are about to be reported happened.
 * @param timestamp in milliseconds, on the clock of `performance.now()`
 */
export function input_set_timestamp(dev: InputDev, timestamp: number): void {
	dev.timestamp = timestamp;
}

/** When the current packet happened, or the time now when nothing is being reported */
export function input_get_timestamp(dev: InputDev): number {
	return dev.timestamp ?? performance.now();
}

function pass_values(dev: InputDev, values: readonly InputValue[]): void {
	for (const handle of dev.grab ? [dev.grab] : dev.handles) if (handle.open) handle.handler.events(handle, values);

	if (!dev.evbit.test(EventType.REP) || !dev.evbit.test(EventType.KEY)) return;

	for (const { type, code, value } of values) {
		if (type != EventType.KEY || value == 2) continue;
		clearTimeout(dev.repeat_timer);
		if (value && dev.softrepeat && dev.rep[RepeatSetting.PERIOD] && dev.rep[RepeatSetting.DELAY]) {
			dev.repeat_timer = setTimeout(repeat_key, dev.rep[RepeatSetting.DELAY], dev, code);
		}
	}
}

function repeat_key(dev: InputDev, code: number): void {
	if (!dev.key.test(code) || !dev.keybit.test(code)) return;

	input_set_timestamp(dev, performance.now());
	handle_event(dev, EventType.KEY, code, 2);
	handle_event(dev, EventType.SYN, SynchronizationEvent.REPORT, 1);

	if (dev.rep[RepeatSetting.PERIOD]) dev.repeat_timer = setTimeout(repeat_key, dev.rep[RepeatSetting.PERIOD], dev, code);
}

function defuzz_abs_event(value: number, previous: number, fuzz: number): number {
	if (!fuzz) return value;
	const distance = Math.abs(value - previous);
	if (distance < Math.trunc(fuzz / 2)) return previous;
	if (distance < fuzz) return Math.trunc((previous * 3 + value) / 4);
	if (distance < fuzz * 2) return Math.trunc((previous + value) / 2);
	return value;
}

/** Where an event goes, which is nowhere when it doesn't change anything */
interface Disposition {
	handlers?: boolean;
	device?: boolean;
	/** The value handlers get, when that is not the one that was reported */
	value?: number;
}

/** Work out where an event goes, and update the state of the device with it */
function get_disposition(dev: InputDev, type: EventType, code: number, value: number): Disposition {
	switch (type) {
		case EventType.SYN: {
			const sync: SynchronizationEvent = code;
			return {
				handlers: sync == SynchronizationEvent.CONFIG || sync == SynchronizationEvent.REPORT || sync == SynchronizationEvent.MT_REPORT,
				device: sync == SynchronizationEvent.CONFIG,
			};
		}
		case EventType.KEY:
			if (!dev.keybit.test(code)) return {};
			if (value == 2) return { handlers: true };
			if (dev.key.test(code) == !!value) return {};
			dev.key.assign(code, !!value);
			return { handlers: true };
		case EventType.SW:
			if (!dev.swbit.test(code) || dev.sw.test(code) == !!value) return {};
			dev.sw.assign(code, !!value);
			return { handlers: true };
		case EventType.ABS: {
			const axis: AbsoluteAxis = code;
			if (!dev.absbit.test(code) || axis == AbsoluteAxis.MT_SLOT) return {};
			// Without slots, each contact reports all of its axes
			if (axis >= AbsoluteAxis.MT_TOUCH_MAJOR && axis <= AbsoluteAxis.MT_TOOL_Y) return { handlers: true };

			const absinfo = dev.absinfo![code];
			value = defuzz_abs_event(value, absinfo.value, absinfo.fuzz);
			if (absinfo.value == value) return {};
			absinfo.value = value;
			return { handlers: true, value };
		}
		case EventType.REL:
			return { handlers: dev.relbit.test(code) && !!value };
		case EventType.MSC:
			return dev.mscbit.test(code) ? { handlers: true, device: true } : {};
		case EventType.LED:
			if (!dev.ledbit.test(code) || dev.led.test(code) == !!value) return {};
			dev.led.assign(code, !!value);
			return { handlers: true, device: true };
		case EventType.SND:
			if (!dev.sndbit.test(code)) return {};
			dev.snd.assign(code, !!value);
			return { handlers: true, device: true };
		case EventType.REP:
			if (code > REP_MAX || value < 0 || dev.rep[code] == value) return {};
			dev.rep[code] = value;
			return { handlers: true, device: true };
		case EventType.FF:
			return value >= 0 ? { handlers: true, device: true } : {};
		case EventType.PWR:
			return { handlers: true, device: true };
		default:
			return {};
	}
}

function handle_event(dev: InputDev, type: EventType, code: SynchronizationEvent, value: number): void {
	const disposition = get_disposition(dev, type, code, value);

	if (disposition.device && dev.ready) dev.event?.(type, code, value);
	if (!disposition.handlers) return;

	dev.values.push({ type, code, value: disposition.value ?? value });

	const flush = type == EventType.SYN && code == SynchronizationEvent.REPORT;
	if (!flush && dev.values.length < dev.hint_events_per_packet) return;
	if (!flush) dev.values.push({ type: EventType.SYN, code: SynchronizationEvent.REPORT, value: 1 });

	const { values } = dev;
	dev.values = [];
	dev.timestamp ??= performance.now();
	if (values.length > 1) pass_values(dev, values);
	if (flush) dev.timestamp = undefined;
}

/**
 * Report that something happened to a device.
 * Handlers get it with everything else that did once `input_sync` is called.
 */
export function input_event(dev: InputDev, type: EventType, code: number, value: number): void {
	if (!dev.going_away && (type == EventType.SYN || dev.evbit.test(type))) handle_event(dev, type, code, value);
}

export function input_report_key(dev: InputDev, code: number, pressed: boolean): void {
	input_event(dev, EventType.KEY, code, Number(pressed));
}

export function input_report_rel(dev: InputDev, axis: number, value: number): void {
	input_event(dev, EventType.REL, axis, value);
}

export function input_report_abs(dev: InputDev, axis: number, value: number): void {
	input_event(dev, EventType.ABS, axis, value);
}

export function input_report_switch(dev: InputDev, code: number, on: boolean): void {
	input_event(dev, EventType.SW, code, Number(on));
}

/** End a packet of events */
export function input_sync(dev: InputDev): void {
	input_event(dev, EventType.SYN, SynchronizationEvent.REPORT, 0);
}

/** Send an event from a handler, which does nothing while another one has the device grabbed */
export function input_inject_event(handle: InputHandle, type: number, code: number, value: number): void {
	if (!handle.dev.grab || handle.dev.grab === handle) input_event(handle.dev, type, code, value);
}

/**
 * Get every event of a device to one handle only
 * @throws EBUSY when another one already does
 */
export function input_grab_device(handle: InputHandle): void {
	if (handle.dev.grab) throw withErrno('EBUSY');
	handle.dev.grab = handle;
}

export function input_release_device(handle: InputHandle): void {
	if (handle.dev.grab === handle) handle.dev.grab = undefined;
}

/** Tell the hardware about its LEDs, sounds and autorepeat, or turn them off */
function toggle_device(dev: InputDev, activate: boolean): void {
	if (!dev.event || !dev.ready) return;

	for (const [type, active] of [
		[EventType.LED, dev.led],
		[EventType.SND, dev.snd],
	] as const) {
		if (!dev.evbit.test(type)) continue;
		for (const code of input_bits(dev, type)!) if (active.test(code) || activate) dev.event(type, code, Number(activate && active.test(code)));
	}

	if (!activate || !dev.evbit.test(EventType.REP)) return;
	dev.event(EventType.REP, RepeatSetting.PERIOD, dev.rep[RepeatSetting.PERIOD]);
	dev.event(EventType.REP, RepeatSetting.DELAY, dev.rep[RepeatSetting.DELAY]);
}

function device_opened(dev: InputDev): void {
	dev.ready = true;
	toggle_device(dev, true);
}

/** @returns nothing when the device is ready to be used */
function start_device(dev: InputDev): Promise<void> | undefined {
	if (dev.users++) return dev.opening;

	const starting = dev.closing ? dev.closing.then(() => dev.open?.()) : dev.open?.();
	if (!(starting instanceof Promise)) {
		device_opened(dev);
		return;
	}

	const opening = starting
		.then(() => device_opened(dev))
		.finally(() => {
			if (dev.opening === opening) dev.opening = undefined;
		});
	dev.opening = opening;
	return opening;
}

function stop_device(dev: InputDev): void | Promise<void> {
	toggle_device(dev, false);
	dev.ready = false;
	return dev.close?.();
}

/**
 * Start getting events from a device. Every time this succeeds needs an `input_close_device`.
 * @returns nothing when the device is ready to be used
 * @throws ENODEV when the device is gone
 */
export function input_open_device(handle: InputHandle): Promise<void> | undefined {
	const { dev } = handle;
	if (dev.going_away) throw withErrno('ENODEV');

	handle.open++;

	const failed = (error: unknown): never => {
		// The handle is already closed if it was disconnected in the meantime
		if (handle.open) {
			handle.open--;
			dev.users--;
		}
		throw error;
	};

	try {
		return start_device(dev)?.then(() => {
			if (!handle.open) throw withErrno('ENODEV');
		}, failed);
	} catch (error) {
		failed(error);
	}
}

/** Stop getting events from a device. The last one also lets go of a grab. */
export function input_close_device(handle: InputHandle): void {
	const { dev } = handle;

	if (!--handle.open) input_release_device(handle);
	if (--dev.users) return;

	const stopping = dev.opening
		? dev.opening.then(
				() => stop_device(dev),
				() => {}
			)
		: stop_device(dev);
	if (!(stopping instanceof Promise)) return;

	const closing = stopping
		.catch(error => void err(`${dev.device.name}: failed to close: ${String(error)}`))
		.finally(() => {
			if (dev.closing === closing) dev.closing = undefined;
		});
	dev.closing = closing;
}

/** Drop everything a file has the device doing, or everything any file has */
export function input_flush_device(handle: InputHandle, file?: DeviceFile): void {
	handle.dev.flush?.(file);
}

function attach_handler(dev: InputDev, handler: InputHandler): void {
	if (!handler.id_table.some(id => input_match_device_id(dev, id))) return;
	if (handler.match && !handler.match(dev)) return;

	try {
		handler.connect(dev);
	} catch (error) {
		err(`input: failed to attach handler ${handler.name} to device ${dev.device.name}: ${String(error)}`);
	}
}

/** How many events a device has at once, going by what it is capable of */
function estimate_events_per_packet(dev: InputDev): number {
	// The rest is room for the SYN_REPORT, keys and EV_MSC
	return [...dev.absbit].length + [...dev.relbit].length + 8;
}

/** Add a device and attach every handler that wants it */
export function input_register_device(dev: InputDev): void {
	dev.evbit.set(EventType.SYN);
	dev.keybit.assign(Key.RESERVED, false);
	for (const type of code_types) if (!dev.evbit.test(type)) input_bits(dev, type)!.clear();

	dev.hint_events_per_packet = Math.max(dev.hint_events_per_packet, estimate_events_per_packet(dev));

	if (!dev.rep[RepeatSetting.DELAY] && !dev.rep[RepeatSetting.PERIOD]) {
		dev.softrepeat = true;
		dev.rep[RepeatSetting.DELAY] = 250;
		dev.rep[RepeatSetting.PERIOD] = 33;
	}

	dev.device.register();
	info(`input: ${dev.name ?? 'Unspecified device'} as ${dev.device.path}`);

	input_devices.add(dev);
	for (const handler of input_handlers) attach_handler(dev, handler);
}

/** Take away a device. Anything using it finds out, and gets ENODEV from then on. */
export function input_unregister_device(dev: InputDev): void {
	if (!input_devices.delete(dev)) return;

	// Nothing should be left thinking a key is still down
	for (const code of dev.key) input_report_key(dev, code, false);
	input_event(dev, EventType.SYN, SynchronizationEvent.REPORT, 1);

	dev.going_away = true;
	for (const handle of [...dev.handles]) handle.handler.disconnect(handle);
	clearTimeout(dev.repeat_timer);

	dev.device.unregister();
	input_ff_destroy(dev);
}

export function input_register_handler(handler: InputHandler): void {
	input_handlers.add(handler);
	for (const dev of input_devices) attach_handler(dev, handler);
}

export function input_unregister_handler(handler: InputHandler): void {
	input_handlers.delete(handler);
	for (const dev of input_devices) {
		for (const handle of [...dev.handles]) if (handle.handler === handler) handler.disconnect(handle);
	}
}

const minors = new Set<number>();

function get_new_minor(legacy_base: number, legacy_count: number): number {
	for (let minor = legacy_base; minor < legacy_base + legacy_count; minor++) if (!minors.has(minor)) return minor;
	for (let minor = first_dynamic_minor; minor < max_char_devices; minor++) if (!minors.has(minor)) return minor;
	throw withErrno('ENOSPC');
}

export interface InputNodeInit {
	/** What the names of the nodes start with */
	prefix: string;
	/** The minors these always had. There are more once those run out. */
	legacy_base: number;
	legacy_count: number;
	ops: FileOperations;
}

/** A handle that shows itself to programs as `/dev/input/<name>` */
export abstract class InputNode implements InputHandle {
	public open: number = 0;

	/** Whether the device is still there */
	public exist: boolean = true;

	public readonly name: string;
	public readonly devt: DevT;

	protected readonly device: Device;
	protected readonly cdev: CharDevice;

	public constructor(
		public readonly dev: InputDev,
		public readonly handler: InputHandler,
		{ prefix, legacy_base, legacy_count, ops }: InputNodeInit
	) {
		const minor = get_new_minor(legacy_base, legacy_count);

		this.name = prefix + (minor < first_dynamic_minor ? minor - legacy_base : minor);
		this.devt = { major: input_major, minor };
		this.cdev = new CharDevice(ops);
		this.device = new Device({ name: this.name, class: input_class, parent: dev.device, dev_t: this.devt });
	}

	public register(): void {
		minors.add(this.devt.minor);
		this.dev.handles.add(this);

		try {
			this.cdev.add(this.devt, 1);
			this.device.register();
		} catch (error) {
			this.unregister();
			throw error;
		}
	}

	/** Remove the node, waking up whatever is waiting on it first */
	public unregister(): void {
		this.exist = false;
		this.hangup();

		if (this.open) input_flush_device(this);
		while (this.open) input_close_device(this);

		this.device.unregister();
		this.cdev.del();
		this.dev.handles.delete(this);
		minors.delete(this.devt.minor);
	}

	/** Wake up everything waiting for the device */
	protected abstract hangup(): void;
}

/** The input core. Everything that has or uses input devices needs this. */
export const input_core: Module = new Module({
	name: 'input_core',
	description: 'Input core',
	license: 'LGPL-3.0-or-later',
	init() {
		char_dev.register_region({ major: input_major, minor: 0 }, max_char_devices, 'input');
	},
	exit() {
		char_dev.unregister_region({ major: input_major, minor: 0 }, max_char_devices);
	},
});
