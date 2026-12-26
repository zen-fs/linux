// SPDX-License-Identifier: LGPL-3.0-or-later
import { Module } from '../module.js';
import { show_cards } from './core/init.js';
import { show_pcms } from './core/pcm.js';
import { alsa_sound_exit, alsa_sound_init } from './core/sound.js';

export * from './core/control.js';
export * from './core/init.js';
export * from './core/pcm.js';
export { PcmRuntime } from './core/pcm_lib.js';
export type { PcmHardware } from './core/pcm_lib.js';
export { PcmSubstream, PcmTrigger } from './core/pcm_native.js';
export type { PcmFile, PcmOps } from './core/pcm_native.js';
export { PcmHwConstraints, PcmHwParams } from './core/pcm_params.js';
export * from './core/rawmidi.js';
export * from './core/sound.js';

/** The part of ALSA that every sound driver needs */
export const snd: Module = new Module({
	name: 'snd',
	description: 'Advanced Linux Sound Architecture driver for soundcards.',
	license: 'LGPL-3.0-or-later',
	init: () => alsa_sound_init(show_cards, show_pcms),
	exit: alsa_sound_exit,
});
