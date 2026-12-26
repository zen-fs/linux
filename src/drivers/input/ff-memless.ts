// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Force feedback for devices that only have motors to turn on and off, so the timing is up to the kernel.
 * @see `<linux>/drivers/input/ff-memless.c`
 */
import type { FfEffect, FfEnvelope } from '@zenfs/linux/uapi/input';
import { ForceFeedback } from '@zenfs/linux/uapi/input';
import { input_ff_create, type FfOperations } from './ff-core.js';
import type { InputDev } from './input.js';

/** How many effects a device can have */
const max_effects = 16;

/** How often an effect is adjusted while it fades, in milliseconds */
const envelope_interval = 50;

/** How fast the motors should turn, up to 0xffff */
export interface RumbleMagnitude {
	strong_magnitude: number;
	weak_magnitude: number;
}

/** The times are all in milliseconds */
interface EffectState {
	effect: FfEffect;
	started: boolean;
	playing: boolean;
	aborting: boolean;
	/** How many more times to play the effect */
	count: number;
	play_at: number;
	stop_at: number;
	/** When the effect was last sent */
	adjusted_at: number;
}

/** Times are whole milliseconds, so an effect that is due now is not already late */
function now_ms(): number {
	return Math.trunc(performance.now());
}

function envelope_of({ periodic }: FfEffect): FfEnvelope | undefined {
	return periodic?.envelope;
}

function reset_times(state: EffectState, now: number): void {
	const { length, delay } = state.effect.replay ?? { length: 0, delay: 0 };
	state.play_at = now + delay;
	state.stop_at = state.play_at + length;
	state.adjusted_at = state.play_at;
}

/** When something has to happen to an effect, which is in the past if nothing does */
function next_time({ effect, playing, play_at, stop_at, adjusted_at }: EffectState): number {
	if (!playing) return play_at;

	const envelope = envelope_of(effect);
	if (envelope?.attack_length && adjusted_at < play_at + envelope.attack_length) return adjusted_at + envelope_interval;
	if (!effect.replay?.length) return play_at;
	if (!envelope?.fade_length) return stop_at;

	const fade_start = stop_at - envelope.fade_length;
	return adjusted_at < fade_start ? fade_start : Math.min(adjusted_at + envelope_interval, stop_at);
}

function apply_envelope({ effect, play_at, stop_at }: EffectState, value: number, now: number): number {
	const envelope = envelope_of(effect);
	let elapsed: number, length: number, level: number;

	if (envelope?.attack_length && now < play_at + envelope.attack_length) {
		elapsed = now - play_at;
		length = envelope.attack_length;
		level = envelope.attack_level;
	} else if (envelope?.fade_length && effect.replay?.length && now > stop_at - envelope.fade_length && now < stop_at) {
		elapsed = stop_at - now;
		length = envelope.fade_length;
		level = envelope.fade_level;
	} else return value;

	level = Math.min(level, 0x7fff);
	return Math.trunc(((value - level) * elapsed) / length) + level;
}

/** @param play what the motors should do from now on, until this is called again */
class MemlessDevice implements FfOperations {
	protected readonly states = new Map<number, EffectState>();
	protected gain: number = 0xffff;
	protected timer?: ReturnType<typeof setTimeout>;

	public constructor(protected readonly play: (magnitude: RumbleMagnitude) => void) {}

	public upload(effect: FfEffect): void {
		const existing = this.states.get(effect.id);
		if (!existing) {
			this.states.set(effect.id, { effect, started: false, playing: false, aborting: false, count: 0, play_at: 0, stop_at: 0, adjusted_at: 0 });
			return;
		}

		existing.effect = effect;
		if (!existing.started) return;

		const now = now_ms();
		existing.playing = false;
		reset_times(existing, now);
		this.schedule(now);
	}

	public erase(id: number): void {
		this.states.delete(id);
	}

	public playback(id: number, count: number): void {
		const state = this.states.get(id);
		if (!state) return;

		const now = now_ms();

		if (count > 0) {
			state.started = true;
			state.count = count;
			reset_times(state, now);
		} else if (state.playing) state.aborting = true;
		else state.started = false;

		this.play_effects(now);
	}

	public set_gain(gain: number): void {
		this.gain = gain;
		for (const state of this.states.values()) state.playing = false;
		this.play_effects(now_ms());
	}

	public destroy(): void {
		clearTimeout(this.timer);
		this.states.clear();
	}

	/** There is only one set of motors, so everything that is playing is added up */
	protected play_effects(now: number): void {
		const total: RumbleMagnitude = { strong_magnitude: 0, weak_magnitude: 0 };
		let changed = false;

		for (const state of this.states.values()) {
			if (!state.started || now < state.play_at) continue;
			changed = true;

			if (state.aborting) {
				state.aborting = state.playing = state.started = false;
				continue;
			}

			if (state.effect.replay?.length && now >= state.stop_at) {
				state.playing = false;
				if (--state.count > 0) reset_times(state, now);
				else state.started = false;
				continue;
			}

			state.playing = true;
			state.adjusted_at = now;
			this.combine(total, state, now);
		}

		if (changed) this.play(total);
		this.schedule(now);
	}

	protected combine(total: RumbleMagnitude, state: EffectState, now: number): void {
		const { rumble, periodic } = state.effect;
		let strong = 0,
			weak = 0;

		if (rumble) {
			strong = Math.trunc((rumble.strong_magnitude * this.gain) / 0xffff);
			weak = Math.trunc((rumble.weak_magnitude * this.gain) / 0xffff);
		} else if (periodic) {
			strong = weak = Math.trunc((apply_envelope(state, Math.abs(periodic.magnitude), now) * this.gain) / 0x7fff);
		}

		total.strong_magnitude = Math.min(total.strong_magnitude + strong, 0xffff);
		total.weak_magnitude = Math.min(total.weak_magnitude + weak, 0xffff);
	}

	protected schedule(now: number): void {
		clearTimeout(this.timer);

		const times = [...this.states.values()].filter(state => state.started).map(next_time);
		const earliest = Math.min(...times.filter(time => time >= now));
		if (earliest != Infinity) this.timer = setTimeout(() => this.play_effects(now_ms()), earliest - now);
	}
}

/**
 * Give a device that is capable of `FF_RUMBLE` force feedback.
 * @param play turn the motors on or off, until this is called again
 */
export function input_ff_create_memless(dev: InputDev, play: (magnitude: RumbleMagnitude) => void): void {
	for (const code of [ForceFeedback.Gain, ForceFeedback.Periodic, ForceFeedback.Sine, ForceFeedback.Triangle, ForceFeedback.Square])
		dev.ffbit.set(code);
	input_ff_create(dev, max_effects, new MemlessDevice(play));
}
