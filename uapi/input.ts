// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Input events, and the ioctls of `/dev/input/event*`.
 * @see `<linux>/include/uapi/linux/input.h`
 */
import { withErrno } from 'kerium';
import { struct, types as t, union } from 'memium';
import { long } from './abi.js';
import { ABS_MAX, EV_MAX } from './input-event-codes.js';
import type { EventType } from './input-event-codes.js';
import type { IoctlCodec } from './ioctl.js';
import {
	_IOC,
	_IOC_READ,
	_IOC_WRITE,
	_IOR,
	_IOW,
	bytes_codec,
	define_ioctl,
	int32_codec,
	string_codec,
	struct_codec,
	uint32_codec,
} from './ioctl.js';

/** `struct input_event`, with a 64-bit `long` like everything else in the ABI */
export class InputEvent extends struct('input_event', {
	sec: long,
	usec: long,
	type: t.uint16.$type<EventType>(),
	code: t.uint16,
	value: t.int32,
}) {}

/** `struct input_id` */
export class InputId extends struct('input_id', {
	bustype: t.uint16.$type<InputBus>(),
	vendor: t.uint16,
	product: t.uint16,
	version: t.uint16,
}) {}

export type InputIdFields = Pick<InputId, 'bustype' | 'vendor' | 'product' | 'version'>;

/** `struct input_absinfo` */
export class InputAbsinfo extends struct('input_absinfo', {
	value: t.int32,
	minimum: t.int32,
	maximum: t.int32,
	fuzz: t.int32,
	flat: t.int32,
	resolution: t.int32,
}) {}

export type InputAbsinfoFields = Pick<InputAbsinfo, 'value' | 'minimum' | 'maximum' | 'fuzz' | 'flat' | 'resolution'>;

const ff_trigger = struct('ff_trigger', { button: t.uint16, interval: t.uint16 });
const ff_replay = struct('ff_replay', { length: t.uint16, delay: t.uint16 });
const ff_envelope = struct('ff_envelope', { attack_length: t.uint16, attack_level: t.uint16, fade_length: t.uint16, fade_level: t.uint16 });
const ff_rumble_effect = struct('ff_rumble_effect', { strong_magnitude: t.uint16, weak_magnitude: t.uint16 });

const ff_periodic_effect = struct('ff_periodic_effect', {
	waveform: t.uint16.$type<ForceFeedback>(),
	period: t.uint16,
	magnitude: t.int16,
	offset: t.int16,
	phase: t.uint16,
	envelope: ff_envelope,
	custom_len: t.uint32,
	custom_data: t.uint32,
});

/**
 * `struct ff_effect`, with 32-bit pointers like WebAssembly has.
 * The pointer is the last thing in it, so it only makes the structure bigger on 64-bit platforms.
 */
export class FfEffectAbi extends struct('ff_effect', {
	type: t.uint16.$type<ForceFeedback>(),
	id: t.int16,
	direction: t.uint16,
	trigger: ff_trigger,
	replay: ff_replay,
	u: union('ff_effect.u', { rumble: ff_rumble_effect, periodic: ff_periodic_effect }),
}) {}

/** The size of `struct ff_effect` when pointers are 64 bits wide */
const ff_effect_size_64 = 48;

export interface FfEnvelope {
	/** In milliseconds */
	attack_length: number;
	attack_level: number;
	/** In milliseconds */
	fade_length: number;
	fade_level: number;
}

/** A force feedback effect */
export interface FfEffect {
	type: ForceFeedback;
	/** -1 to upload a new effect */
	id: number;
	/** 0x4000 is 90 degrees, with 0 pointing down */
	direction?: number;
	trigger?: { button: number; interval: number };
	/** When the effect plays, in milliseconds. A `length` of 0 is forever. */
	replay?: { length: number; delay: number };
	/** Only for `FF_RUMBLE` */
	rumble?: { strong_magnitude: number; weak_magnitude: number };
	/** Only for `FF_PERIODIC` */
	periodic?: { waveform: number; period: number; magnitude: number; offset: number; phase: number; envelope?: FfEnvelope };
}

/** Force feedback effects and settings */
export enum ForceFeedback {
	Rumble = 0x50,
	Periodic = 0x51,
	Constant = 0x52,
	Square = 0x58,
	Triangle = 0x59,
	Sine = 0x5a,
	Custom = 0x5d,
	Gain = 0x60,
	AutoCenter = 0x61,
}

export const FF_MAX = 0x7f;

export const FF_EFFECT_MIN = 0x4f,
	FF_EFFECT_MAX = 0x57,
	FF_WAVEFORM_MIN = ForceFeedback.Square,
	FF_WAVEFORM_MAX = ForceFeedback.Custom;

/** What a device is connected with */
export enum InputBus {
	Usb = 0x03,
	Bluetooth = 0x05,
	Virtual = 0x06,
	Amiga = 0x16,
	Host = 0x19,
}

/** Clocks that events can be timed with */
export enum ClockId {
	RealTime = 0,
	Monotonic = 1,
	BootTime = 7,
}

export const EV_VERSION = 0x010001;

export const EVIOCGNAME = (length: number): number => _IOC(_IOC_READ, 'E', 0x06, length);
export const EVIOCGPHYS = (length: number): number => _IOC(_IOC_READ, 'E', 0x07, length);
export const EVIOCGUNIQ = (length: number): number => _IOC(_IOC_READ, 'E', 0x08, length);
export const EVIOCGPROP = (length: number): number => _IOC(_IOC_READ, 'E', 0x09, length);

export const EVIOCGKEY = (length: number): number => _IOC(_IOC_READ, 'E', 0x18, length);
export const EVIOCGLED = (length: number): number => _IOC(_IOC_READ, 'E', 0x19, length);
export const EVIOCGSND = (length: number): number => _IOC(_IOC_READ, 'E', 0x1a, length);
export const EVIOCGSW = (length: number): number => _IOC(_IOC_READ, 'E', 0x1b, length);

export const EVIOCGBIT = (type: number, length: number): number => _IOC(_IOC_READ, 'E', 0x20 + type, length);
export const EVIOCGABS = (axis: number, length: number = InputAbsinfo.size): number => _IOC(_IOC_READ, 'E', 0x40 + axis, length);
export const EVIOCSABS = (axis: number, length: number = InputAbsinfo.size): number => _IOC(_IOC_WRITE, 'E', 0xc0 + axis, length);

/** @param length of the structure, which depends on the size of a pointer */
export const EVIOCSFF = (length: number = FfEffectAbi.size): number => _IOC(_IOC_WRITE, 'E', 0x80, length);

/** The ioctls of an event device that have a fixed size */
export enum EvdevIoctl {
	GetVersion = _IOR('E', 0x01, 4),
	GetId = _IOR('E', 0x02, InputId.size),
	GetRepeat = _IOR('E', 0x03, 8),
	SetRepeat = _IOW('E', 0x03, 8),
	RemoveEffect = _IOW('E', 0x81, 4),
	GetEffectCount = _IOR('E', 0x84, 4),
	Grab = _IOW('E', 0x90, 4),
	Revoke = _IOW('E', 0x91, 4),
	SetClock = _IOW('E', 0xa0, 4),
}

const repeat_codec: IoctlCodec<[delay: number, period: number]> = {
	size: 8,
	decode: bytes => [uint32_codec.decode(bytes), uint32_codec.decode(bytes.subarray(4))],
	encode([delay, period], into) {
		uint32_codec.encode(delay, into);
		uint32_codec.encode(period, into.subarray(4));
		return 8;
	},
};

/** Shorter ones are from before there was a `resolution`, and are cut short */
const absinfo_codec: IoctlCodec<InputAbsinfo, InputAbsinfoFields> = {
	size: 0,
	decode(bytes) {
		const absinfo = new Uint8Array(InputAbsinfo.size);
		absinfo.set(bytes.subarray(0, absinfo.byteLength));
		return struct_codec(InputAbsinfo).decode(absinfo);
	},
	encode(value, into) {
		const absinfo = new Uint8Array(InputAbsinfo.size);
		struct_codec(InputAbsinfo).encode(value, absinfo);
		return bytes_codec.encode(absinfo, into);
	},
};

const ff_effect_codec: IoctlCodec<FfEffect> = {
	size: 0,
	decode(bytes) {
		if (bytes.byteLength != FfEffectAbi.size && bytes.byteLength != ff_effect_size_64) throw withErrno('EINVAL');

		const { type, id, direction, trigger, replay, u } = struct_codec(FfEffectAbi).decode(bytes);
		const effect: FfEffect = {
			type,
			id,
			direction,
			trigger: { button: trigger.button, interval: trigger.interval },
			replay: { length: replay.length, delay: replay.delay },
		};

		if (type == ForceFeedback.Rumble) effect.rumble = { strong_magnitude: u.rumble.strong_magnitude, weak_magnitude: u.rumble.weak_magnitude };

		if (type == ForceFeedback.Periodic) {
			const { waveform, period, magnitude, offset, phase, envelope } = u.periodic;
			const { attack_length, attack_level, fade_length, fade_level } = envelope;
			effect.periodic = { waveform, period, magnitude, offset, phase, envelope: { attack_length, attack_level, fade_length, fade_level } };
		}

		return effect;
	},
	encode({ type, id, direction = 0, trigger, replay, rumble, periodic }, into) {
		if (into.byteLength != FfEffectAbi.size && into.byteLength != ff_effect_size_64) throw withErrno('EINVAL');

		const effect = new FfEffectAbi(into.buffer, into.byteOffset);
		Object.assign(effect, { type, id, direction });
		Object.assign(effect.trigger, trigger);
		Object.assign(effect.replay, replay);
		if (type == ForceFeedback.Rumble) Object.assign(effect.u.rumble, rumble);

		if (type == ForceFeedback.Periodic) {
			const { envelope, ...wave } = periodic!;
			Object.assign(effect.u.periodic, wave);
			Object.assign(effect.u.periodic.envelope, envelope);
		}

		return into.byteLength;
	},
};

const returns = (length: number): number => length;

define_ioctl(EvdevIoctl.GetVersion, { answer: int32_codec });
define_ioctl(EvdevIoctl.GetId, { answer: struct_codec(InputId) });
define_ioctl(EvdevIoctl.GetRepeat, { answer: repeat_codec });
define_ioctl(EvdevIoctl.SetRepeat, { argument: repeat_codec });

for (const command of [EVIOCGNAME(0), EVIOCGPHYS(0), EVIOCGUNIQ(0)]) define_ioctl(command, { answer: string_codec, returns });
for (const command of [EVIOCGPROP(0), EVIOCGKEY(0), EVIOCGLED(0), EVIOCGSND(0), EVIOCGSW(0)]) define_ioctl(command, { answer: bytes_codec, returns });
for (let type = 0; type <= EV_MAX; type++) define_ioctl(EVIOCGBIT(type, 0), { answer: bytes_codec, returns });

for (let axis = 0; axis <= ABS_MAX; axis++) {
	define_ioctl(EVIOCGABS(axis, 0), { answer: absinfo_codec });
	define_ioctl(EVIOCSABS(axis, 0), { argument: absinfo_codec });
}

define_ioctl(EVIOCSFF(0), { argument: ff_effect_codec, answer: ff_effect_codec });
define_ioctl(EvdevIoctl.RemoveEffect, { argument: 'value' });
define_ioctl(EvdevIoctl.GetEffectCount, { answer: int32_codec });
define_ioctl(EvdevIoctl.Grab, { argument: 'value' });
define_ioctl(EvdevIoctl.Revoke, { argument: 'value' });
define_ioctl(EvdevIoctl.SetClock, { argument: int32_codec });
