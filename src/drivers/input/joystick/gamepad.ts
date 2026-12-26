// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Gamepads from the Gamepad API.
 * @see `<linux>/drivers/input/joystick/xpad.c` and `<linux>/Documentation/input/gamepad.rst`
 */
import { BUS_VIRTUAL, FF_RUMBLE } from '@zenfs/linux/uapi/input';
import {
	ABS_BRAKE,
	ABS_HAT0X,
	ABS_HAT0Y,
	ABS_HAT3Y,
	ABS_RX,
	ABS_RY,
	ABS_RZ,
	ABS_X,
	ABS_Y,
	ABS_Z,
	BTN_EAST,
	BTN_JOYSTICK,
	BTN_MODE,
	BTN_NORTH,
	BTN_SELECT,
	BTN_SOUTH,
	BTN_START,
	BTN_THUMBL,
	BTN_THUMBR,
	BTN_TL,
	BTN_TR,
	BTN_TRIGGER_HAPPY,
	BTN_TRIGGER_HAPPY40,
	BTN_WEST,
	BTN_X,
	BTN_Y,
	EV_FF,
	EV_KEY,
} from '@zenfs/linux/uapi/input-event-codes';
import { debug, warn } from 'kerium/log';
import { Device } from '../../../device.js';
import { Module } from '../../../module.js';
import type { PlatformDevice } from '../../base/platform.js';
import { PlatformDriver } from '../../base/platform.js';
import type { RumbleMagnitude } from '../ff-memless.js';
import { input_ff_create_memless } from '../ff-memless.js';
import {
	input_core,
	input_register_device,
	input_report_abs,
	input_report_key,
	input_set_abs_params,
	input_set_capability,
	input_set_timestamp,
	input_sync,
	input_unregister_device,
	InputDev,
} from '../input.js';

/** What `lib.dom` is missing */
interface HapticActuator extends GamepadHapticActuator {
	readonly effects?: readonly GamepadHapticEffectType[];
	/** What browsers have instead of `effects` before it was standardized */
	readonly type?: GamepadHapticEffectType;
}

/** How often to look at gamepads when there are no animation frames, in milliseconds */
const poll_interval = 16;

/** How long a single effect lasts, in milliseconds. Browsers don't allow more than this. */
const max_effect_duration = 5000;

const vendor_microsoft = 0x045e;

/** Where a button goes. The ones that are part of an axis are added up. */
type ButtonTarget = { readonly key: number } | { readonly axis: number; readonly scale: number; readonly digital?: boolean };

const trigger_max = 1023;

/** The buttons of the standard mapping, by index */
const standard_buttons: readonly ButtonTarget[] = [
	{ key: BTN_SOUTH },
	{ key: BTN_EAST },
	{ key: BTN_WEST },
	{ key: BTN_NORTH },
	{ key: BTN_TL },
	{ key: BTN_TR },
	{ axis: ABS_Z, scale: trigger_max },
	{ axis: ABS_RZ, scale: trigger_max },
	{ key: BTN_SELECT },
	{ key: BTN_START },
	{ key: BTN_THUMBL },
	{ key: BTN_THUMBR },
	{ axis: ABS_HAT0Y, scale: -1, digital: true },
	{ axis: ABS_HAT0Y, scale: 1, digital: true },
	{ axis: ABS_HAT0X, scale: -1, digital: true },
	{ axis: ABS_HAT0X, scale: 1, digital: true },
	{ key: BTN_MODE },
];

/** xpad goes by the labels of the buttons, which `BTN_X` and `BTN_Y` have the other way around */
const xpad_buttons: readonly ButtonTarget[] = standard_buttons.with(2, { key: BTN_X }).with(3, { key: BTN_Y });

const standard_axes: readonly number[] = [ABS_X, ABS_Y, ABS_RX, ABS_RY];

function range(first: number, last: number): number[] {
	return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

/** Buttons and axes in the order they come in, the way `hid-input` numbers them */
const extra_buttons: readonly ButtonTarget[] = range(BTN_TRIGGER_HAPPY, BTN_TRIGGER_HAPPY40).map(key => ({ key })),
	generic_buttons: readonly ButtonTarget[] = [...range(BTN_JOYSTICK, BTN_JOYSTICK + 15).map(key => ({ key })), ...extra_buttons],
	generic_axes: readonly number[] = [...range(ABS_X, ABS_BRAKE), ...range(ABS_HAT0X, ABS_HAT3Y)];

export interface GamepadIdentity {
	name: string;
	vendor: number;
	product: number;
}

/**
 * Work out what a gamepad is from its `id`, which every browser writes differently:
 * - Chromium has `<name> (STANDARD GAMEPAD Vendor: 045e Product: 028e)`
 * - Firefox and Safari have `45e-28e-<name>`
 *
 * The vendor and product are 0 when they aren't in there.
 */
export function parse_gamepad_id(id: string): GamepadIdentity {
	const chromium = /^(.*?)\s*\((?:.* )?Vendor: ([\da-f]{4}) Product: ([\da-f]{4})\)$/i.exec(id);
	const dashed = /^()([\da-f]{1,4})-([\da-f]{1,4})-(.*)$/i.exec(id);
	const [, name, vendor, product, dashed_name] = chromium ?? dashed ?? [];
	if (!vendor) return { name: id.replace(/\s*\((?:XInput )?STANDARD GAMEPAD\)$/i, '') || 'Gamepad', vendor: 0, product: 0 };

	return { name: (dashed_name ?? name).trim() || 'Gamepad', vendor: parseInt(vendor, 16), product: parseInt(product, 16) };
}

/** Browsers leave the actuator out, or have null, when the gamepad can't vibrate */
function actuator_of(pad: Gamepad | null | undefined): HapticActuator | null | undefined {
	return pad?.vibrationActuator;
}

function has_rumble(pad: Gamepad): boolean {
	const actuator = actuator_of(pad);
	if (typeof actuator?.playEffect != 'function') return false;
	return actuator.effects ? actuator.effects.includes('dual-rumble') : actuator.type == 'dual-rumble';
}

/** A gamepad that is connected, i.e. `struct usb_xpad` */
class WebGamepad {
	public readonly input: InputDev;

	protected readonly index: number;
	protected readonly buttons: readonly ButtonTarget[];
	protected readonly axes: readonly number[];
	protected timestamp?: number;
	protected rumble_timer?: ReturnType<typeof setTimeout>;
	protected magnitude: RumbleMagnitude = { strong_magnitude: 0, weak_magnitude: 0 };

	public constructor(
		protected readonly controller: GamepadController,
		pad: Gamepad
	) {
		const { name, vendor, product } = parse_gamepad_id(pad.id);
		const standard = pad.mapping == 'standard';
		const known_buttons = vendor == vendor_microsoft ? xpad_buttons : standard_buttons;

		this.index = pad.index;
		this.buttons = (standard ? [...known_buttons, ...extra_buttons] : generic_buttons).slice(0, pad.buttons.length);
		this.axes = (standard ? standard_axes : generic_axes).slice(0, pad.axes.length);

		const input = new InputDev(controller.device);
		this.input = input;
		input.name = name;
		input.phys = `gamepad/input${pad.index}`;
		Object.assign(input.id, { bustype: BUS_VIRTUAL, vendor, product });

		for (const axis of this.axes) input_set_abs_params(input, axis, -32768, 32767, 16, 128);
		for (const target of this.buttons) {
			if ('key' in target) input_set_capability(input, EV_KEY, target.key);
			else if (target.digital) input_set_abs_params(input, target.axis, -1, 1);
			else input_set_abs_params(input, target.axis, 0, target.scale);
		}

		if (has_rumble(pad)) {
			input_set_capability(input, EV_FF, FF_RUMBLE);
			input_ff_create_memless(input, magnitude => this.set_rumble(magnitude));
		}

		input.open = () => controller.open(this);
		input.close = () => controller.close(this);
	}

	/** Report what changed since the last time */
	public poll(pads: (Gamepad | null)[]): void {
		const pad = pads[this.index];
		if (!pad || pad.timestamp === this.timestamp) return;
		this.timestamp = pad.timestamp;

		const { input } = this;
		input_set_timestamp(input, pad.timestamp);

		for (const [i, axis] of this.axes.entries()) {
			const value = pad.axes[i];
			input_report_abs(input, axis, Math.round(value * (value < 0 ? 32768 : 32767)));
		}

		const totals = new Map<number, number>();
		for (const [i, target] of this.buttons.entries()) {
			const { pressed, value } = pad.buttons[i];
			if ('key' in target) input_report_key(input, target.key, pressed);
			else totals.set(target.axis, (totals.get(target.axis) ?? 0) + target.scale * (target.digital ? Number(pressed) : value));
		}
		for (const [axis, value] of totals) input_report_abs(input, axis, Math.round(value));

		input_sync(input);
	}

	protected set_rumble(magnitude: RumbleMagnitude): void {
		const { strong_magnitude, weak_magnitude } = this.magnitude;
		if (magnitude.strong_magnitude == strong_magnitude && magnitude.weak_magnitude == weak_magnitude) return;
		this.magnitude = magnitude;
		this.rumble();
	}

	/** Keep the motors at the current magnitude, one effect after another since each only lasts so long */
	protected rumble(): void {
		clearTimeout(this.rumble_timer);

		const actuator = actuator_of(this.controller.gamepads()[this.index]);
		if (!actuator) return;

		const failed = (error: unknown): void => void debug(`${this.input.device.name}: failed to rumble: ${String(error)}`);
		const { strong_magnitude, weak_magnitude } = this.magnitude;

		if (!strong_magnitude && !weak_magnitude) {
			actuator.reset().catch(failed);
			return;
		}

		this.rumble_timer = setTimeout(() => this.rumble(), max_effect_duration);
		actuator
			.playEffect('dual-rumble', {
				startDelay: 0,
				duration: max_effect_duration,
				strongMagnitude: strong_magnitude / 0xffff,
				weakMagnitude: weak_magnitude / 0xffff,
			})
			.catch(failed);
	}
}

/** Turns the gamepads of a page into input devices */
class GamepadController {
	protected readonly connected = new Map<number, WebGamepad>();

	/** The gamepads something is listening to */
	protected readonly listening = new Set<WebGamepad>();

	protected cancel_poll?: () => void;

	public constructor(public readonly device: Device) {}

	/** @throws SecurityError when the page isn't allowed to use gamepads */
	public start(): void {
		const pads = this.gamepads();
		addEventListener('gamepadconnected', this.on_connect);
		addEventListener('gamepaddisconnected', this.on_disconnect);
		for (const pad of pads) if (pad) this.connect(pad);
	}

	public stop(): void {
		removeEventListener('gamepadconnected', this.on_connect);
		removeEventListener('gamepaddisconnected', this.on_disconnect);
		for (const index of [...this.connected.keys()]) this.disconnect(index);
	}

	public gamepads(): (Gamepad | null)[] {
		return navigator.getGamepads();
	}

	protected readonly on_connect = ({ gamepad }: GamepadEvent): void => this.connect(gamepad);
	protected readonly on_disconnect = ({ gamepad }: GamepadEvent): void => this.disconnect(gamepad.index);

	protected connect(pad: Gamepad): void {
		if (this.connected.has(pad.index)) return;
		const gamepad = new WebGamepad(this, pad);
		input_register_device(gamepad.input);
		this.connected.set(pad.index, gamepad);
	}

	protected disconnect(index: number): void {
		const gamepad = this.connected.get(index);
		if (!gamepad) return;
		this.connected.delete(index);
		input_unregister_device(gamepad.input);
	}

	public open(gamepad: WebGamepad): void {
		this.listening.add(gamepad);
		gamepad.poll(this.gamepads());
		if (!this.cancel_poll) this.schedule();
	}

	public close(gamepad: WebGamepad): void {
		this.listening.delete(gamepad);
		if (this.listening.size) return;
		this.cancel_poll?.();
		this.cancel_poll = undefined;
	}

	protected schedule(): void {
		if ('requestAnimationFrame' in globalThis) {
			const handle = requestAnimationFrame(this.poll);
			this.cancel_poll = () => cancelAnimationFrame(handle);
			return;
		}

		const timer = setTimeout(this.poll, poll_interval);
		this.cancel_poll = () => clearTimeout(timer);
	}

	protected readonly poll = (): void => {
		this.schedule();
		const pads = this.gamepads();
		for (const gamepad of this.listening) gamepad.poll(pads);
	};
}

/** Whether this is a page in a browser with the Gamepad API */
function has_gamepads(): boolean {
	return 'addEventListener' in globalThis && 'getGamepads' in navigator;
}

export let gamepad_driver: PlatformDriver | undefined;

/** The device standing in for the Gamepad API itself, like a port the gamepads are plugged in to */
export let gamepad_device: PlatformDevice | undefined;

const controllers = new WeakMap<Device, GamepadController>();

function probe(device: PlatformDevice): boolean {
	const controller = new GamepadController(device);

	try {
		controller.start();
	} catch (error) {
		controller.stop();
		warn(`gamepad: can't use gamepads on this page: ${String(error)}`);
		return false;
	}

	controllers.set(device, controller);
	return true;
}

function remove(device: PlatformDevice): void {
	controllers.get(device)?.stop();
	controllers.delete(device);
}

/** Gamepads from the Gamepad API */
export const gamepad: Module = new Module({
	name: 'gamepad',
	description: 'Gamepads from the Gamepad API',
	license: 'LGPL-3.0-or-later',
	init() {
		this.use(input_core);

		gamepad_driver = new PlatformDriver({ name: 'gamepad', owner: this, probe, remove });
		gamepad_driver.register();

		gamepad_device = new Device({ name: 'gamepad', bus: gamepad_driver.bus }) as PlatformDevice;
		if (has_gamepads()) gamepad_device.register();
	},
	exit() {
		gamepad_device?.unregister();
		gamepad_driver?.unregister();
		gamepad_device = undefined;
		gamepad_driver = undefined;
	},
});
