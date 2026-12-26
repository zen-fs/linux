// SPDX-License-Identifier: LGPL-3.0-or-later
import type { SndCtlCardInfo, SndCtlElemList } from '@zenfs/linux/uapi/asound';
import {
	SNDRV_CTL_IOCTL_CARD_INFO,
	SNDRV_CTL_IOCTL_ELEM_LIST,
	SNDRV_CTL_IOCTL_PVERSION,
	SNDRV_CTL_IOCTL_SUBSCRIBE_EVENTS,
	SNDRV_CTL_VERSION,
	sndCtlEventSize,
} from '@zenfs/linux/uapi/asound';
import { withErrno } from 'kerium';
import { Device } from '../../device.js';
import type { DeviceIoctl, FileOperations } from '../../fs/devtmpfs.js';
import { current } from '../../process.js';
import { WaitQueue } from '../../wait.js';
import type { SoundCard, SoundDevice } from './init.js';
import { snd_register_device, snd_unregister_device, sound_class, SoundDeviceType } from './sound.js';

/** Types of devices with subdevices a program can ask for */
export type SubdeviceType = 'rawmidi';

/** An open control file, i.e. `struct snd_ctl_file` */
export interface ControlFile {
	readonly card: SoundCard;
	/** Who opened it. Nobody did if this wasn't a process. */
	readonly pid?: number;
	/** Which subdevice the process wants from the next device of each type it opens */
	readonly preferred_subdevice: Partial<Record<SubdeviceType, number>>;
	subscribed: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ControlIoctl = (control: ControlFile, argument: any) => unknown;

const control_ioctls: Record<number, DeviceIoctl<ControlFile>> = {};

/** Add commands to every card's control device, i.e. `snd_ctl_register_ioctl` */
export function snd_ctl_register_ioctl(ioctls: Record<number, ControlIoctl>): void {
	for (const [command, ioctl] of Object.entries(ioctls)) {
		control_ioctls[Number(command)] = ($, file, argument) => ioctl(file.private_data, argument);
	}
}

/** The subdevice the running process asked for, i.e. `snd_ctl_get_preferred_subdevice` */
export function snd_ctl_get_preferred_subdevice(card: SoundCard, type: SubdeviceType): number | undefined {
	for (const { pid, preferred_subdevice } of card.ctl_files) {
		const subdevice = preferred_subdevice[type] ?? -1;
		if (pid === current?.pid && subdevice != -1) return subdevice;
	}
}

snd_ctl_register_ioctl({
	[SNDRV_CTL_IOCTL_PVERSION]: () => SNDRV_CTL_VERSION,
	[SNDRV_CTL_IOCTL_CARD_INFO]: ({ card }): Partial<Omit<SndCtlCardInfo, 'constructor'>> => ({
		card: card.number,
		id: card.id,
		driver: card.driver,
		name: card.shortname,
		longname: card.longname,
		mixername: card.mixername,
		components: card.components,
	}),
	[SNDRV_CTL_IOCTL_ELEM_LIST]: ($, { offset, space, pids }: SndCtlElemList): Partial<Omit<SndCtlElemList, 'constructor'>> => ({
		offset,
		space,
		pids,
		used: 0,
		count: 0,
	}),
	[SNDRV_CTL_IOCTL_SUBSCRIBE_EVENTS](control, subscribe: number) {
		if (subscribe < 0) return +control.subscribed;
		control.subscribed = !!subscribe;
		return subscribe;
	},
});

/** A card's control device. Cards don't have any elements yet, so there are never any events. */
export class SoundControl implements SoundDevice {
	protected readonly device: Device;

	/** Woken when the card goes away */
	protected readonly change_sleep = new WaitQueue();

	public constructor(protected readonly card: SoundCard) {
		this.device = new Device({ name: 'controlC' + card.number, class: sound_class, parent: card.device });
	}

	protected readonly ops: FileOperations<ControlFile> = {
		open: file => {
			this.card.file_add(file);
			file.private_data = { card: this.card, pid: current?.pid, preferred_subdevice: {}, subscribed: false };
			this.card.ctl_files.add(file.private_data);
		},
		release: file => {
			this.card.ctl_files.delete(file.private_data);
			this.card.file_remove(file);
		},
		read(file, buffer) {
			if (!file.private_data.subscribed) throw withErrno('EBADFD');
			if (buffer.byteLength < sndCtlEventSize) throw withErrno('EINVAL');
			throw withErrno('EAGAIN');
		},
		poll: () => 0,
		poll_wait: file => (file.private_data.subscribed ? this.change_sleep : undefined),
		ioctl: control_ioctls,
	};

	public register(): void {
		snd_register_device(SoundDeviceType.Control, this.card, undefined, this.ops as FileOperations, this.device);
	}

	public disconnect(): void {
		snd_unregister_device(this.device);
		this.change_sleep.wake_up();
	}
}
