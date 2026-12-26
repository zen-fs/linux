// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import type { Device } from '../../device.js';
import { Class } from '../../drivers/base/class.js';
import * as char_dev from '../../fs/char_dev.js';
import type { FileOperations } from '../../fs/devtmpfs.js';
import { proc_root, ProcDir, type ProcFile } from '../../fs/procfs.js';
import { init_uts } from '../../uts.js';
import type { SoundCard } from './init.js';

/** `/sys/class/sound` */
export const sound_class = new Class('sound', { dev_node: device => ({ name: 'snd/' + device.name }) });

export const snd_major = 116;

/** How many cards there can be. Each has 32 minors. */
export const SNDRV_CARDS = 8;

/** The first minor of each type of device within a card's, i.e. `SNDRV_DEVICE_TYPE_*` */
export enum SoundDeviceType {
	Control = 0,
	RawMidi = 8,
	PcmPlayback = 16,
	PcmCapture = 24,
}

const type_names: Record<SoundDeviceType, string> = {
	[SoundDeviceType.Control]: 'control',
	[SoundDeviceType.RawMidi]: 'raw midi',
	[SoundDeviceType.PcmPlayback]: 'digital audio playback',
	[SoundDeviceType.PcmCapture]: 'digital audio capture',
};

/** i.e. `struct snd_minor` */
interface SoundMinor {
	type: SoundDeviceType;
	card: SoundCard;
	index?: number;
	ops: FileOperations;
}

const snd_minors = new Map<number, SoundMinor>();

/**
 * Give a device its number and register it, i.e. `snd_register_device`.
 * @param index which of the card's devices of this type it is, if there can be more than one
 * @throws EBUSY if there already is such a device
 */
export function snd_register_device(type: SoundDeviceType, card: SoundCard, index: number | undefined, ops: FileOperations, device: Device): void {
	const minor = (card.number << 5) | (type + (index ?? 0));
	if (snd_minors.has(minor)) throw withErrno('EBUSY');

	device.dev_t = { major: snd_major, minor };
	device.register();
	snd_minors.set(minor, { type, card, index, ops });
}

export function snd_unregister_device(device: Device): void {
	if (device.dev_t) snd_minors.delete(device.dev_t.minor);
	device.unregister();
}

const snd_fops: FileOperations = {
	open(file) {
		const minor = snd_minors.get(file.devt.minor);
		if (!minor) throw withErrno('ENODEV');

		file.ops = minor.ops;
		return minor.ops.open?.(file);
	},
};

function show_devices(): string {
	let text = '';
	for (const [minor, { type, card, index }] of [...snd_minors].sort(([a], [b]) => a - b)) {
		const device = index === undefined ? ']   ' : `-${String(index).padStart(2)}]`;
		text += `${String(minor).padStart(3)}: [${String(card.number).padStart(2)}${device}: ${type_names[type]}\n`;
	}
	return text;
}

/** `/proc/asound`, which exists while the `snd` module is loaded */
export let snd_proc_root: ProcDir | undefined;

export function snd_info_file(show: () => string): ProcFile {
	return { mode: 0o444, show };
}

/** i.e. `alsa_sound_init` */
export function alsa_sound_init(show_cards: () => string, show_pcms: () => string): void {
	char_dev.register(snd_major, 'alsa', snd_fops);

	snd_proc_root = new ProcDir({
		cards: snd_info_file(show_cards),
		devices: snd_info_file(show_devices),
		pcm: snd_info_file(show_pcms),
		version: snd_info_file(() => `Advanced Linux Sound Architecture Driver Version k${init_uts.release}.\n`),
	});
	proc_root.children.set('asound', snd_proc_root);
}

export function alsa_sound_exit(): void {
	proc_root.children.delete('asound');
	snd_proc_root = undefined;
	char_dev.unregister(snd_major, 'alsa');
}
