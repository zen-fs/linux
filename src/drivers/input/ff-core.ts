// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Force feedback for input devices.
 * @see `<linux>/drivers/input/ff-core.c`
 */
import type { FfEffect } from '@zenfs/linux/uapi/input';
import { FF_EFFECT_MAX, FF_EFFECT_MIN, FF_WAVEFORM_MAX, FF_WAVEFORM_MIN, ForceFeedback } from '@zenfs/linux/uapi/input';
import { EventType } from '@zenfs/linux/uapi/input-event-codes';
import { withErrno } from 'kerium';
import type { DeviceFile } from '../../fs/devtmpfs.js';
import type { InputDev } from './input.js';

/** What a driver does with effects */
export interface FfOperations {
	/** @param previous the effect this one replaces */
	upload(effect: FfEffect, previous?: FfEffect): void;
	erase?(id: number): void;
	/** @param count how many times to play the effect, or 0 to stop it */
	playback(id: number, count: number): void;
	/** @param gain up to 0xffff */
	set_gain?(gain: number): void;
	/** @param magnitude up to 0xffff */
	set_autocenter?(magnitude: number): void;
	destroy?(): void;
}

/** The force feedback part of an input device, i.e. `struct ff_device` */
export interface FfDevice {
	readonly max_effects: number;
	readonly ops: FfOperations;
	/** By ID, along with the file that uploaded each and is the only one that can change it */
	readonly effects: Map<number, { effect: FfEffect; owner: DeviceFile }>;
}

function ff_device(dev: InputDev): FfDevice {
	if (!dev.ff) throw withErrno('ENOSYS');
	return dev.ff;
}

function check_effect_access(ff: FfDevice, id: number, file: DeviceFile): void {
	const entry = ff.effects.get(id);
	if (!entry) throw withErrno('EINVAL');
	if (entry.owner !== file) throw withErrno('EACCES');
}

/**
 * Upload an effect, or change one that was uploaded before.
 * @returns the ID of the effect
 * @throws ENOSPC when the device has no room for another
 */
export function input_ff_upload(dev: InputDev, effect: FfEffect, file: DeviceFile): number {
	const ff = ff_device(dev);
	const { type, rumble, periodic } = effect;
	const code: number = type;

	if (code < FF_EFFECT_MIN || code > FF_EFFECT_MAX || !dev.ffbit.test(type)) throw withErrno('EINVAL');
	if (type == ForceFeedback.Rumble && !rumble) throw withErrno('EINVAL');

	if (type == ForceFeedback.Periodic) {
		const waveform: number = periodic?.waveform ?? 0;
		if (waveform < (FF_WAVEFORM_MIN as number) || waveform > (FF_WAVEFORM_MAX as number) || !dev.ffbit.test(waveform)) throw withErrno('EINVAL');
	}

	let { id } = effect;
	if (id == -1) {
		id = 0;
		while (ff.effects.has(id)) id++;
		if (id >= ff.max_effects) throw withErrno('ENOSPC');
	} else check_effect_access(ff, id, file);

	const previous = ff.effects.get(id)?.effect;
	if (previous && (previous.type != type || previous.periodic?.waveform !== periodic?.waveform)) throw withErrno('EINVAL');

	const uploaded = { ...structuredClone(effect), id };
	ff.ops.upload(uploaded, previous);
	ff.effects.set(id, { effect: uploaded, owner: file });
	return id;
}

/** Stop an effect and forget about it */
export function input_ff_erase(dev: InputDev, id: number, file: DeviceFile): void {
	const ff = ff_device(dev);
	check_effect_access(ff, id, file);
	erase_effect(ff, id);
}

function erase_effect(ff: FfDevice, id: number): void {
	ff.ops.playback(id, 0);
	ff.ops.erase?.(id);
	ff.effects.delete(id);
}

/** Erase every effect a file uploaded, or all of them */
function input_ff_flush(ff: FfDevice, file?: DeviceFile): void {
	for (const [id, { owner }] of ff.effects) if (!file || owner === file) erase_effect(ff, id);
}

function input_ff_event(dev: InputDev, ff: FfDevice, type: EventType, code: ForceFeedback, value: number): void {
	if (type != EventType.FF) return;

	switch (code) {
		case ForceFeedback.Gain:
			if (dev.ffbit.test(ForceFeedback.Gain) && value <= 0xffff) ff.ops.set_gain?.(value);
			break;
		case ForceFeedback.AutoCenter:
			if (dev.ffbit.test(ForceFeedback.AutoCenter) && value <= 0xffff) ff.ops.set_autocenter?.(value);
			break;
		default:
			if (ff.effects.has(code)) ff.ops.playback(code, value);
	}
}

/** Give a device force feedback, of the kinds it was marked as capable of */
export function input_ff_create(dev: InputDev, max_effects: number, ops: FfOperations): void {
	if (max_effects < 1 || max_effects > (ForceFeedback.Gain as number)) throw withErrno('EINVAL');

	const ff: FfDevice = { max_effects, ops, effects: new Map() };
	dev.ff = ff;
	dev.flush = file => input_ff_flush(ff, file);
	dev.event = (type, code, value) => input_ff_event(dev, ff, type, code, value);
	dev.evbit.set(EventType.FF);
}

export function input_ff_destroy(dev: InputDev): void {
	dev.ff?.ops.destroy?.();
	dev.ff = undefined;
}
