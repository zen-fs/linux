// SPDX-License-Identifier: LGPL-3.0-or-later
import { SndCtlEventMask } from '@zenfs/linux/uapi/asound';
import { withErrno } from 'kerium';
import { pick } from 'utilium';
import { Device } from '../../device.js';
import type { DeviceFile, FileOperations } from '../../fs/devtmpfs.js';
import { EPOLLERR, EPOLLHUP } from '../../fs/devtmpfs.js';
import { ProcDir, ProcLink } from '../../fs/procfs.js';
import { WaitQueue } from '../../wait.js';
import type { ControlFile, SoundElementInit } from './control.js';
import { SoundControl, SoundElement } from './control.js';
import { snd_info_file, snd_proc_root, SNDRV_CARDS, sound_class } from './sound.js';

/** Part of a card, i.e. `struct snd_device` */
export interface SoundDevice {
	register(): void;
	/** Take the device away. Files that are open on it stay open until they are released. */
	disconnect(): void;
}

export interface SoundCardInit extends Partial<Pick<SoundCard, 'id' | 'driver' | 'shortname' | 'longname' | 'mixername' | 'components'>> {
	parent?: Device;
	/** Which card to be. The first one that is free by default. */
	number?: number;
}

/** What is left of a file's operations once its card is gone, i.e. `snd_shutdown_f_ops` */
function shutdown_ops({ release, ioctl = {} }: FileOperations): FileOperations {
	const gone = (): never => {
		throw withErrno('ENODEV');
	};

	return {
		release,
		read: gone,
		write: gone,
		poll: () => EPOLLERR | EPOLLHUP,
		ioctl: Object.fromEntries(Object.keys(ioctl).map(command => [command, gone])),
	};
}

/** Every card, by number. One is here from when it is created until it is disconnected. */
const slots = new Map<number, SoundCard>();

/** The cards that are registered, in order */
export function snd_cards(): SoundCard[] {
	return [...slots.values()].filter(card => card.registered).sort((a, b) => a.number - b.number);
}

const reserved_ids = ['version', 'meminfo', 'memdebug', 'detect', 'devices', 'oss', 'cards', 'timers', 'synth', 'pcm', 'seq'];

/** How long a card's id can be */
const id_length = 15;

/** A sound card, i.e. `struct snd_card` */
export class SoundCard {
	public readonly number: number;

	/** What programs can call the card instead of its number. One is made from its name if this isn't set. */
	public id: string = '';
	public driver: string = '';
	public shortname: string = '';
	public longname: string = '';
	public mixername: string = '';
	public components: string = '';

	/** `/sys/class/sound/card<n>` */
	public readonly device: Device;

	public readonly devices: SoundDevice[] = [];

	/** Files open on the card's control device */
	public readonly ctl_files = new Set<ControlFile>();

	/** What programs can change, in the order of their numbers */
	public readonly elements: SoundElement[] = [];

	/** Woken when something happens to an element, or the card goes away */
	public readonly change_sleep = new WaitQueue();

	/** Set once the card is disconnected */
	public shutdown: boolean = false;

	/** `/proc/asound/card<n>` */
	public readonly proc_root: ProcDir;

	protected readonly files = new Set<DeviceFile>();

	/**
	 * @throws ENODEV when there are too many cards
	 * @throws EBUSY when the requested number is taken
	 */
	public constructor(init: SoundCardInit = {}) {
		let number = init.number ?? 0;
		if (init.number === undefined) while (slots.has(number)) number++;
		if (number < 0 || number >= SNDRV_CARDS) throw withErrno('ENODEV', 'There are too many sound cards');
		if (slots.has(number)) throw withErrno('EBUSY');

		this.number = number;
		Object.assign(this, pick(init, 'id', 'driver', 'shortname', 'longname', 'mixername', 'components'));

		this.device = new Device({ name: 'card' + number, class: sound_class, parent: init.parent });
		this.device.attrs = {
			id: { mode: 0o644, show: () => this.id + '\n', store: value => this.rename(value.trimEnd()) },
			number: { mode: 0o444, show: () => this.number + '\n' },
		};

		this.proc_root = new ProcDir({ id: snd_info_file(() => this.id + '\n') });
		this.devices.push(new SoundControl(this));
		slots.set(number, this);
	}

	public get registered(): boolean {
		return this.device.registered;
	}

	/** Give the card something that programs can change, i.e. `snd_ctl_add` @throws EBUSY if it already has one like it */
	public add_element(init: SoundElementInit): SoundElement {
		const element = new SoundElement(this, this.elements.length + 1, init);
		const { id } = element;
		id.numid = 0;
		if (this.elements.some(other => other.matches(id))) throw withErrno('EBUSY');
		this.elements.push(element);
		element.notify(SndCtlEventMask.Add);
		return element;
	}

	/** Make the card and its devices available. It is disconnected if that fails. */
	public register(): void {
		if (this.shutdown) throw withErrno('ENODEV');
		if (this.registered) throw withErrno('EEXIST');

		const name = this.id || this.shortname || this.longname;
		const last_word = name.split(/\s+/).findLast(word => /^[a-z0-9]/i.test(word));
		this.id = this.unique_id(name, this.id || last_word || name);

		try {
			this.device.register();
			for (const device of this.devices) device.register();
		} catch (error) {
			this.disconnect();
			throw error;
		}

		snd_proc_root?.children.set(this.device.name, this.proc_root);
		this.link_id();
	}

	/** Take the card away. Whatever is still open on it fails with ENODEV from here on. */
	public disconnect(): void {
		if (this.shutdown) return;
		this.shutdown = true;

		for (const file of this.files) file.ops = shutdown_ops(file.ops);
		for (const device of this.devices) device.disconnect();

		snd_proc_root?.children.delete(this.id);
		snd_proc_root?.children.delete(this.device.name);
		this.device.unregister();
		slots.delete(this.number);
	}

	/**
	 * Keep track of a file that was opened on one of the card's devices.
	 * @throws ENODEV if the card is gone
	 */
	public file_add(file: DeviceFile): void {
		if (this.shutdown) throw withErrno('ENODEV');
		this.files.add(file);
	}

	public file_remove(file: DeviceFile): void {
		this.files.delete(file);
	}

	protected link_id(): void {
		snd_proc_root?.children.set(this.id, new ProcLink(() => this.device.name));
	}

	/** Change the id from user space, i.e. `id_store` */
	protected rename(id: string): void {
		id = id.slice(0, id_length);
		if (!/^[\w-]+$/.test(id)) throw withErrno('EINVAL');
		if (id == this.id) return;
		if (!this.id_available(id)) throw withErrno('EEXIST');

		snd_proc_root?.children.delete(this.id);
		this.id = id;
		this.link_id();
	}

	protected id_available(id: string): boolean {
		if (reserved_ids.includes(id) || id.startsWith('card')) return false;
		return !snd_cards().some(card => card !== this && card.id == id);
	}

	/**
	 * Make an id, i.e. `snd_card_set_id_no_lock`
	 * @param word the part of the name to make it from
	 */
	protected unique_id(name: string, word: string): string {
		let id = word.replace(/[^a-z0-9]/gi, '');
		if (/^\d/.test(id)) id = (/^[a-z]/i.test(name) ? name[0] : 'D') + id;
		id = id.slice(0, id_length);
		if (!id || id.startsWith('card')) id = 'Default';

		let unique = id;
		for (let i = 1; !this.id_available(unique); i++) {
			const suffix = '_' + i.toString(16).toUpperCase();
			unique = id.slice(0, id_length - suffix.length) + suffix;
		}
		return unique;
	}
}

/** `/proc/asound/cards` */
export function show_cards(): string {
	const cards = snd_cards();
	if (!cards.length) return '--- no soundcards ---\n';

	return cards
		.map(
			({ number, id, driver, shortname, longname }) =>
				`${String(number).padStart(2)} [${id.padEnd(15)}]: ${driver} - ${shortname}\n${' '.repeat(22)}${longname}\n`
		)
		.join('');
}
