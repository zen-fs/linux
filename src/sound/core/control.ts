// SPDX-License-Identifier: LGPL-3.0-or-later
import { O_NONBLOCK } from '@zenfs/core/constants';
import type {
	SndCtlCardBytesRequest,
	SndCtlCardInfo,
	SndCtlElemInfo,
	SndCtlElemList,
	SndCtlElements,
	SndCtlElemValue,
	SndCtlTlvRequest,
	SndCtlElemType,
} from '@zenfs/linux/uapi/asound';
import {
	SndControlIoctl,
	SndCtlCardBytesType,
	SndCtlElemAccess,
	SndCtlElemId,
	SndCtlElemIface,
	SndCtlEvent,
	SndCtlEventMask,
	SNDRV_CTL_POWER_D0,
	SNDRV_CTL_VERSION,
} from '@zenfs/linux/uapi/asound';
import { withErrno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import { Device } from '../../device.js';
import type { DeviceFile, DeviceIoctl, FileOperations } from '../../fs/devtmpfs.js';
import { EPOLLIN } from '../../fs/devtmpfs.js';
import type { Process } from '../../process.js';
import { current } from '../../process.js';
import { wait_event } from '../../wait.js';
import type { SoundCard, SoundDevice } from './init.js';
import { snd_register_device, snd_unregister_device, sound_class, SoundDeviceType } from './sound.js';

/** Types of devices with subdevices a program can ask for */
export type SubdeviceType = 'pcm' | 'rawmidi';

/** An open control file, i.e. `struct snd_ctl_file` */
export interface ControlFile {
	readonly card: SoundCard;
	/** Who opened it. Nobody did if this wasn't a process. */
	readonly pid?: number;
	/** Which subdevice the process wants from the next device of each type it opens */
	readonly preferred_subdevice: Partial<Record<SubdeviceType, number>>;
	subscribed: boolean;
	/** What happened to elements since the last read, as `SndCtlEventMask`s */
	readonly events: Map<SoundElement, number>;
}

/** What a driver says about an element, i.e. `struct snd_kcontrol_new`. A boolean is 0 or 1. */
export interface SoundElementInit {
	name: string;
	/** @default SndCtlElemIface.Mixer */
	iface?: SndCtlElemIface;
	/** Tells elements with the same name apart */
	index?: number;
	type: SndCtlElemType.Boolean | SndCtlElemType.Integer;
	/** What the values of an integer can be */
	min?: number;
	max?: number;
	/** Extra data about the values, which starts with a `SndCtlTlvType` and how many bytes follow */
	tlv?: Uint32Array;
	/** @returns the value of each channel */
	get(): number[];
	/** Without this it can only be read */
	put?(values: number[]): void;
}

/** Something about a card that programs can change, like a volume, i.e. `struct snd_kcontrol` */
export class SoundElement {
	/** The only file that can change it, if there is one */
	public owner?: ControlFile;

	public constructor(
		public readonly card: SoundCard,
		public readonly numid: number,
		public readonly init: Readonly<SoundElementInit>
	) {}

	public get id(): SndCtlElemId {
		const { numid, init } = this;
		return Object.assign(new SndCtlElemId(), { numid, name: init.name, iface: init.iface ?? SndCtlElemIface.Mixer, index: init.index ?? 0 });
	}

	/** Whether an id is the one of this element. The number is enough if there is one. */
	public matches({ numid, name, iface, index, device, subdevice }: SndCtlElemId): boolean {
		if (numid) return numid == this.numid;
		const { id } = this;
		return name == id.name && iface == id.iface && index == id.index && !device && !subdevice;
	}

	/** Tell programs that something happened, i.e. `snd_ctl_notify_one` */
	public notify(mask: SndCtlEventMask = SndCtlEventMask.Value): void {
		for (const file of this.card.ctl_files) if (file.subscribed) file.events.set(this, (file.events.get(this) ?? 0) | mask);
		this.card.change_sleep.wake_up();
	}

	/** @param file who is asking */
	public info(file: ControlFile): Partial<Omit<SndCtlElemInfo, 'constructor' | 'value'>> & { value: { min: number; max: number; step: number } } {
		const { type, tlv, put, min = 0, max = 1 } = this.init;
		const access =
			SndCtlElemAccess.Read |
			(put ? SndCtlElemAccess.Write : 0) |
			(tlv ? SndCtlElemAccess.TlvRead : 0) |
			(this.owner ? SndCtlElemAccess.Lock : 0) |
			(this.owner === file ? SndCtlElemAccess.Owner : 0);

		return { id: this.id, type, access, count: this.init.get().length, owner: this.owner?.pid ?? -1, value: { min, max, step: 0 } };
	}

	/** @throws EPERM when only another file can change it */
	public write(file: ControlFile, values: number[]): void {
		const { put, get, min = 0, max = 1 } = this.init;
		if (!put || (this.owner && this.owner !== file)) throw withErrno('EPERM');
		if (values.some(value => value < min || value > max)) throw withErrno('EINVAL');

		const before = get();
		put(values);
		if (get().some((value, i) => value != before[i])) this.notify();
	}
}

/** @throws ENOENT if the card doesn't have it */
function find_element({ card }: ControlFile, id: SndCtlElemId): SoundElement {
	const element = card.elements.find(element => element.matches(id));
	if (!element) throw withErrno('ENOENT');
	return element;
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
	[SndControlIoctl.ProtocolVersion]: () => SNDRV_CTL_VERSION,
	[SndControlIoctl.CardInfo]: ({ card }): Partial<Omit<SndCtlCardInfo, 'constructor'>> => ({
		card: card.number,
		id: card.id,
		driver: card.driver,
		name: card.shortname,
		longname: card.longname,
		mixername: card.mixername,
		components: card.components,
	}),
	[SndControlIoctl.CardBytes]({ card }, { type, data_allocated, wants_data }: SndCtlCardBytesRequest) {
		if (type != SndCtlCardBytesType.Components) throw withErrno('EINVAL');
		const components = encodeUTF8(card.components + '\0');
		if (wants_data && data_allocated < components.byteLength) throw withErrno('ENOMEM');
		return components;
	},
	[SndControlIoctl.ElementList]({ card: { elements } }, { offset, space, pids }: SndCtlElemList): SndCtlElements {
		const ids = elements.slice(offset, offset + space).map(({ id }) => id);
		return { offset, space, pids, used: ids.length, count: elements.length, ids };
	},
	[SndControlIoctl.ElementInfo](control, info: SndCtlElemInfo) {
		const { value, ...rest } = find_element(control, info.id).info(control);
		Object.assign(info.value.integer, value);
		return Object.assign(info, rest);
	},
	[SndControlIoctl.ElementRead](control, value: SndCtlElemValue) {
		const element = find_element(control, value.id);
		value.id = element.id;
		for (const [i, channel] of element.init.get().entries()) value.value.integer[i] = channel;
		return value;
	},
	[SndControlIoctl.ElementWrite](control, value: SndCtlElemValue) {
		const element = find_element(control, value.id);
		const count = element.init.get().length;
		element.write(
			control,
			Array.from({ length: count }, (_, i) => value.value.integer[i])
		);
		value.id = element.id;
		return value;
	},
	[SndControlIoctl.ElementLock](control, id: SndCtlElemId) {
		const element = find_element(control, id);
		if (element.owner) throw withErrno('EBUSY');
		element.owner = control;
	},
	[SndControlIoctl.ElementUnlock](control, id: SndCtlElemId) {
		const element = find_element(control, id);
		if (!element.owner) throw withErrno('EINVAL');
		if (element.owner !== control) throw withErrno('EPERM');
		element.owner = undefined;
	},
	[SndControlIoctl.TlvRead]({ card: { elements } }, { numid, length }: SndCtlTlvRequest) {
		if (!numid || length < 2 * Uint32Array.BYTES_PER_ELEMENT) throw withErrno('EINVAL');
		const element = elements.find(element => element.numid == numid);
		if (!element) throw withErrno('ENOENT');
		const { tlv } = element.init;
		if (!tlv) throw withErrno('ENXIO');
		if (length < tlv.byteLength) throw withErrno('ENOMEM');
		return new Uint8Array(tlv.buffer, tlv.byteOffset, tlv.byteLength);
	},
	[SndControlIoctl.SubscribeEvents](control, subscribe: number) {
		if (subscribe < 0) return +control.subscribed;
		control.subscribed = !!subscribe;
		if (!subscribe) control.events.clear();
		return subscribe;
	},
	[SndControlIoctl.PowerState]: () => SNDRV_CTL_POWER_D0,
});

/** A card's control device */
export class SoundControl implements SoundDevice {
	protected readonly device: Device;

	public constructor(protected readonly card: SoundCard) {
		this.device = new Device({ name: 'controlC' + card.number, class: sound_class, parent: card.device });
	}

	protected release(file: DeviceFile<ControlFile>): void {
		for (const element of this.card.elements) if (element.owner === file.private_data) element.owner = undefined;
		this.card.ctl_files.delete(file.private_data);
		this.card.file_remove(file);
	}

	/** Read as many events as there are, waiting for the first one */
	protected read(file: DeviceFile<ControlFile>, buffer: Uint8Array, nowait: boolean, process?: Process): number | Promise<number> {
		const { events, subscribed } = file.private_data;
		if (!subscribed) throw withErrno('EBADFD');
		if (buffer.byteLength < SndCtlEvent.size) throw withErrno('EINVAL');

		if (!events.size) {
			if (file.flags & O_NONBLOCK) throw withErrno('EAGAIN');
			if (nowait) throw withErrno('ENOTSUP');
			return wait_event(this.card.change_sleep, () => this.card.shutdown || !!events.size, process).then(() => {
				if (this.card.shutdown) throw withErrno('ENODEV');
				return this.read(file, buffer, nowait);
			});
		}

		let length = 0;
		for (const [element, mask] of events) {
			if (length + SndCtlEvent.size > buffer.byteLength) break;
			events.delete(element);
			const event = Object.assign(new SndCtlEvent(), { mask, id: element.id });
			buffer.set(new Uint8Array(event.buffer), length);
			length += SndCtlEvent.size;
		}
		return length;
	}

	protected readonly ops: FileOperations<ControlFile> = {
		stream: true,
		open: file => {
			this.card.file_add(file);
			file.private_data = { card: this.card, pid: current?.pid, preferred_subdevice: {}, subscribed: false, events: new Map() };
			this.card.ctl_files.add(file.private_data);
		},
		release: file => this.release(file),
		read: (file, buffer, start, end, nowait, process) => this.read(file, buffer, nowait, process),
		read_ready: () => true,
		poll: ({ private_data: { events } }) => (events.size ? EPOLLIN : 0),
		poll_wait: ({ private_data: { subscribed } }) => (subscribed ? this.card.change_sleep : undefined),
		ioctl: control_ioctls,
	};

	public register(): void {
		snd_register_device(SoundDeviceType.Control, this.card, undefined, this.ops as FileOperations, this.device);
	}

	public disconnect(): void {
		snd_unregister_device(this.device);
		this.card.change_sleep.wake_up();
	}
}
