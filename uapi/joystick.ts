// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The ioctls and events of `/dev/input/js*`.
 * @see `<linux>/include/uapi/linux/joystick.h`
 */
import { withErrno } from 'kerium';
import { struct, types as t } from 'memium';
import { ABS_MAX, BTN_MISC, KEY_MAX } from './input-event-codes.js';
import type { IoctlCodec } from './ioctl.js';
import { _IOC, _IOC_READ, _IOC_WRITE, _IOR, _IOW, bytes_codec, define_ioctl, string_codec, uint32_codec } from './ioctl.js';

export const JS_VERSION = 0x020100;

/** The kinds of events. `JS_EVENT_INIT` is added to the ones describing the initial state. */
export const JS_EVENT_BUTTON = 0x01,
	JS_EVENT_AXIS = 0x02,
	JS_EVENT_INIT = 0x80;

/** `struct js_event` */
export class JsEvent extends struct('js_event', {
	/** In milliseconds */
	time: t.uint32,
	value: t.int16,
	type: t.uint8,
	number: t.uint8,
}) {}

export const JS_CORR_NONE = 0x00,
	JS_CORR_BROKEN = 0x01;

/** `struct js_corr` */
export class JsCorrAbi extends struct('js_corr', {
	coef: t.int32(8),
	prec: t.int16,
	type: t.uint16,
}) {}

/** How the value of an axis is corrected */
export interface JsCorr {
	/** One of `JS_CORR_*` */
	type: number;
	prec: number;
	/** The edges of the center, then the slopes on both sides of it */
	coef: number[];
}

/** How many axes and buttons a map has room for */
export const js_axis_count = ABS_MAX + 1,
	js_button_count = KEY_MAX - BTN_MISC + 1;

export const JSIOCGVERSION = _IOR('j', 0x01, 4);
export const JSIOCGAXES = _IOR('j', 0x11, 1);
export const JSIOCGBUTTONS = _IOR('j', 0x12, 1);
export const JSIOCGNAME = (length: number): number => _IOC(_IOC_READ, 'j', 0x13, length);

/** These have the size of one correction, but are about every axis of the joystick */
export const JSIOCSCORR = _IOW('j', 0x21, JsCorrAbi.size),
	JSIOCGCORR = _IOR('j', 0x22, JsCorrAbi.size);

export const JSIOCSAXMAP = (length: number = js_axis_count): number => _IOC(_IOC_WRITE, 'j', 0x31, length);
export const JSIOCGAXMAP = (length: number = js_axis_count): number => _IOC(_IOC_READ, 'j', 0x32, length);
export const JSIOCSBTNMAP = (length: number = js_button_count * 2): number => _IOC(_IOC_WRITE, 'j', 0x33, length);
export const JSIOCGBTNMAP = (length: number = js_button_count * 2): number => _IOC(_IOC_READ, 'j', 0x34, length);

const uint8_codec: IoctlCodec<number> = {
	size: 1,
	decode: ([value]) => value,
	encode(value, into) {
		into[0] = value;
		return 1;
	},
};

const corr_codec: IoctlCodec<JsCorr[]> = {
	size: 0,
	decode(bytes) {
		const copy = bytes.slice();
		return Array.from({ length: Math.floor(copy.byteLength / JsCorrAbi.size) }, (_, i) => {
			const { type, prec, coef } = new JsCorrAbi(copy.buffer, i * JsCorrAbi.size);
			return { type, prec, coef: Array.from(coef) };
		});
	},
	encode(values, into) {
		for (const [i, { type, prec, coef }] of values.entries()) {
			const corr = new JsCorrAbi(into.buffer, into.byteOffset + i * JsCorrAbi.size);
			Object.assign(corr, { type, prec });
			for (const [index, value] of coef.entries()) corr.coef[index] = value;
		}
		return values.length * JsCorrAbi.size;
	},
};

const button_map_codec: IoctlCodec<Uint16Array> = {
	size: 0,
	decode(bytes) {
		if (bytes.byteLength % 2) throw withErrno('EINVAL');
		return new Uint16Array(bytes.slice().buffer);
	},
	encode: (map, into) => bytes_codec.encode(new Uint8Array(map.buffer, map.byteOffset, map.byteLength), into),
};

const returns = (length: number): number => length;

define_ioctl(JSIOCGVERSION, { answer: uint32_codec });
define_ioctl(JSIOCGAXES, { answer: uint8_codec });
define_ioctl(JSIOCGBUTTONS, { answer: uint8_codec });
define_ioctl(JSIOCGNAME(0), { answer: string_codec, returns });
define_ioctl(JSIOCSCORR, { argument: corr_codec, size: JsCorrAbi.size * js_axis_count });
define_ioctl(JSIOCGCORR, { answer: corr_codec, size: JsCorrAbi.size * js_axis_count });
define_ioctl(JSIOCSAXMAP(0), { argument: bytes_codec });
define_ioctl(JSIOCGAXMAP(0), { answer: bytes_codec, returns });
define_ioctl(JSIOCSBTNMAP(0), { argument: button_map_codec });
define_ioctl(JSIOCGBTNMAP(0), { answer: button_map_codec, returns });
