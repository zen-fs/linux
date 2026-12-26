// SPDX-License-Identifier: LGPL-3.0-or-later
import { Module } from '../module.js';
import { show_cards } from './core/init.js';
import { alsa_sound_exit, alsa_sound_init } from './core/sound.js';

export * from './core/control.js';
export * from './core/init.js';
export * from './core/rawmidi.js';
export * from './core/sound.js';

/** The part of ALSA that every sound driver needs */
export const snd: Module = new Module({
	name: 'snd',
	description: 'Advanced Linux Sound Architecture driver for soundcards.',
	license: 'LGPL-3.0-or-later',
	init: () => alsa_sound_init(show_cards),
	exit: alsa_sound_exit,
});
