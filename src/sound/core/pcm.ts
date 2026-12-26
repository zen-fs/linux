// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * PCM devices, which play and record samples.
 * @see `<linux>/sound/core/pcm.c`
 */
import { O_APPEND, O_NONBLOCK } from '@zenfs/core/constants';
import type { SndPcmInfo } from '@zenfs/linux/uapi/asound';
import { SndControlIoctl, SndPcmAccess, SndPcmFormat, SndPcmState, SndPcmStream, SndPcmSubformat, SndPcmTstampMode } from '@zenfs/linux/uapi/asound';
import { withErrno } from 'kerium';
import { Device } from '../../device.js';
import type { DeviceFile, FileOperations } from '../../fs/devtmpfs.js';
import { ProcDir } from '../../fs/procfs.js';
import { current } from '../../process.js';
import { wait_event, WaitQueue } from '../../wait.js';
import type { ControlFile } from './control.js';
import { snd_ctl_get_preferred_subdevice, snd_ctl_register_ioctl } from './control.js';
import type { SoundCard, SoundDevice } from './init.js';
import { snd_cards } from './init.js';
import type { PcmRuntime } from './pcm_lib.js';
import type { PcmFile, PcmOps } from './pcm_native.js';
import { pcm_file_ops, PcmSubstream } from './pcm_native.js';
import { snd_info_file, snd_register_device, snd_unregister_device, sound_class, SoundDeviceType } from './sound.js';

/** How many PCM devices a card can have */
export const SNDRV_PCM_DEVICES = 8;

/** What a driver says about one direction of a device */
export interface PcmStreamInit {
	/** How many substreams there are, which can each be used by a different program */
	count: number;
	ops: PcmOps;
}

export interface PcmInit {
	id: string;
	name: string;
	playback?: PcmStreamInit;
	capture?: PcmStreamInit;
}

const stream_letters: Record<SndPcmStream, string> = { [SndPcmStream.Playback]: 'p', [SndPcmStream.Capture]: 'c' };

const device_types: Record<SndPcmStream, SoundDeviceType> = {
	[SndPcmStream.Playback]: SoundDeviceType.PcmPlayback,
	[SndPcmStream.Capture]: SoundDeviceType.PcmCapture,
};

/** `/dev/snd/pcmC<card>D<device>p` and `/dev/snd/pcmC<card>D<device>c`, i.e. `struct snd_pcm` */
export class Pcm implements SoundDevice {
	public readonly id: string;
	public readonly name: string;

	public readonly streams: Readonly<Record<SndPcmStream, readonly PcmSubstream[]>>;

	/** Where to wait for a substream to be free */
	public readonly open_wait = new WaitQueue();

	/** The devices of the streams that have any substreams */
	protected readonly devices = new Map<SndPcmStream, Device>();

	/** Make a device for a card. It is registered along with the card. */
	public constructor(
		public readonly card: SoundCard,
		public readonly number: number,
		{ id, name, playback, capture }: PcmInit
	) {
		if (number < 0 || number >= SNDRV_PCM_DEVICES) throw withErrno('ENOMEM');
		if (snd_pcm_search(card, number)) throw withErrno('EBUSY');

		this.id = id;
		this.name = name;

		const substreams = (stream: SndPcmStream, init?: PcmStreamInit): PcmSubstream[] => {
			if (!init) return [];
			const device = new Device({ name: `pcmC${card.number}D${number}${stream_letters[stream]}`, class: sound_class, parent: card.device });
			device.attrs = { pcm_class: { mode: 0o444, show: () => 'generic\n' } };
			this.devices.set(stream, device);
			return Array.from({ length: init.count }, (_, i) => new PcmSubstream(this, stream, i, init.ops));
		};

		this.streams = {
			[SndPcmStream.Playback]: substreams(SndPcmStream.Playback, playback),
			[SndPcmStream.Capture]: substreams(SndPcmStream.Capture, capture),
		};

		card.devices.push(this);
	}

	public register(): void {
		for (const [stream, device] of this.devices) {
			const ops: FileOperations<PcmFile> = {
				...pcm_file_ops,
				open: file => this.open(file, stream),
				release: file => this.release(file),
			};
			snd_register_device(device_types[stream], this.card, this.number, ops as FileOperations, device);
			this.card.proc_root.children.set(`pcm${this.number}${stream_letters[stream]}`, this.proc_dir(stream));
		}
	}

	public disconnect(): void {
		for (const substream of Object.values(this.streams).flat()) substream.disconnect();
		for (const device of this.devices.values()) snd_unregister_device(device);
		this.open_wait.wake_up();
	}

	/** Find a substream to open @returns nothing if they are all in use */
	protected assign_substream(stream: SndPcmStream, subdevice?: number): PcmSubstream | undefined {
		return this.streams[stream].find(
			({ use_count, runtime, number }) => !use_count && !runtime && (subdevice === undefined || number == subdevice)
		);
	}

	/** Find a substream that is open already, for programs that share it with `O_APPEND` */
	protected shared_substream(stream: SndPcmStream, subdevice?: number): PcmSubstream {
		const substreams = this.streams[stream];
		if (subdevice === undefined && substreams.length > 1) throw withErrno('EINVAL');
		const substream = substreams[subdevice ?? 0];
		if (!substream) throw withErrno('ENODEV');
		if (!substream.use_count) throw withErrno('EBADFD');
		return substream;
	}

	protected async open(file: DeviceFile<PcmFile>, stream: SndPcmStream): Promise<void> {
		const process = current;
		const subdevice = snd_ctl_get_preferred_subdevice(this.card, 'pcm');

		if (file.flags & O_APPEND) {
			const substream = this.shared_substream(stream, subdevice);
			this.card.file_add(file);
			substream.use_count++;
			file.private_data = { substream, user_pversion: 0 };
			return;
		}

		let substream = this.assign_substream(stream, subdevice);
		while (!substream) {
			if (file.shared || file.flags & O_NONBLOCK) throw withErrno('EBUSY');
			await wait_event(this.open_wait, () => this.card.shutdown || !!this.assign_substream(stream, subdevice), process);
			substream = this.assign_substream(stream, subdevice);
		}

		this.card.file_add(file);
		try {
			await substream.open(file.flags, process);
		} catch (error) {
			this.card.file_remove(file);
			throw error;
		}
		file.private_data = { substream, user_pversion: 0 };
	}

	protected async release(file: DeviceFile<PcmFile>): Promise<void> {
		try {
			await file.private_data.substream.close();
		} finally {
			this.card.file_remove(file);
		}
	}

	/** `/proc/asound/card<n>/pcm<n>p` and `/proc/asound/card<n>/pcm<n>c` */
	protected proc_dir(stream: SndPcmStream): ProcDir {
		const substreams = this.streams[stream];
		const root = new ProcDir({ info: snd_info_file(() => show_info(substreams[0])) });

		for (const substream of substreams) {
			const show = (show_open: (runtime: PcmRuntime) => string) =>
				snd_info_file(() => {
					const { runtime } = substream;
					return !runtime ? 'closed\n' : runtime.state == SndPcmState.OPEN ? 'no setup\n' : show_open(runtime);
				});

			root.children.set(
				'sub' + substream.number,
				new ProcDir({
					info: snd_info_file(() => show_info(substream)),
					hw_params: show(show_hw_params),
					sw_params: show(show_sw_params),
					status: show(() => show_status(substream)),
				})
			);
		}

		return root;
	}
}

function show_info(substream: PcmSubstream): string {
	const info = substream.info();
	return [
		`card: ${info.card}`,
		`device: ${info.device}`,
		`subdevice: ${info.subdevice}`,
		`stream: ${SndPcmStream[substream.stream].toUpperCase()}`,
		`id: ${info.id}`,
		`name: ${info.name}`,
		`subname: ${info.subname}`,
		`class: ${info.dev_class}`,
		`subclass: 0`,
		`subdevices_count: ${info.subdevices_count}`,
		`subdevices_avail: ${info.subdevices_avail}\n`,
	].join('\n');
}

function show_hw_params(runtime: PcmRuntime): string {
	return [
		`access: ${SndPcmAccess[runtime.access]}`,
		`format: ${SndPcmFormat[runtime.format]}`,
		`subformat: ${SndPcmSubformat[runtime.subformat]}`,
		`channels: ${runtime.channels}`,
		`rate: ${runtime.rate} (${runtime.rate_num}/${runtime.rate_den})`,
		`period_size: ${runtime.period_size}`,
		`buffer_size: ${runtime.buffer_size}\n`,
	].join('\n');
}

function show_sw_params(runtime: PcmRuntime): string {
	return [
		`tstamp_mode: ${SndPcmTstampMode[runtime.tstamp_mode]}`,
		`period_step: ${runtime.period_step}`,
		`avail_min: ${runtime.avail_min}`,
		`start_threshold: ${runtime.start_threshold}`,
		`stop_threshold: ${runtime.stop_threshold}`,
		`silence_threshold: ${runtime.silence_threshold}`,
		`silence_size: ${runtime.silence_size}`,
		`boundary: ${runtime.boundary}\n`,
	].join('\n');
}

function show_status(substream: PcmSubstream): string {
	const status = substream.status();
	const time = (seconds: number = 0, nanoseconds: number = 0): string => `${seconds}.${String(nanoseconds).padStart(9, '0')}`;
	return [
		`state: ${SndPcmState[status.state!]}`,
		`owner_pid   : ${substream.pid ?? 0}`,
		`trigger_time: ${time(status.trigger_tstamp_sec, status.trigger_tstamp_nsec)}`,
		`tstamp      : ${time(status.tstamp_sec, status.tstamp_nsec)}`,
		`delay       : ${status.delay}`,
		`avail       : ${status.avail}`,
		`avail_max   : ${status.avail_max}`,
		'-----',
		`hw_ptr      : ${status.hw_ptr}`,
		`appl_ptr    : ${status.appl_ptr}\n`,
	].join('\n');
}

/** The PCM devices of a card, in order */
function snd_pcms(card: SoundCard): Pcm[] {
	return card.devices.filter(device => device instanceof Pcm).sort((a, b) => a.number - b.number);
}

export function snd_pcm_search(card: SoundCard, number: number): Pcm | undefined {
	return snd_pcms(card).find(pcm => pcm.number == number);
}

/** `/proc/asound/pcm` */
export function show_pcms(): string {
	return snd_cards()
		.flatMap(snd_pcms)
		.map(({ card, number, id, name, streams }) => {
			const count = (stream: SndPcmStream, label: string): string => (streams[stream].length ? ` : ${label} ${streams[stream].length}` : '');
			const place = [card.number, number].map(part => String(part).padStart(2, '0')).join('-');
			return `${place}: ${id} : ${name}${count(SndPcmStream.Playback, 'playback')}${count(SndPcmStream.Capture, 'capture')}\n`;
		})
		.join('');
}

snd_ctl_register_ioctl({
	[SndControlIoctl.PcmNextDevice]: ({ card }: ControlFile, previous: number) =>
		snd_pcms(card).find(({ number }) => number > previous)?.number ?? -1,
	[SndControlIoctl.PcmInfo]({ card }: ControlFile, { device, stream, subdevice }: SndPcmInfo) {
		if (!(stream in SndPcmStream)) throw withErrno('EINVAL');
		const pcm = snd_pcm_search(card, device);
		if (!pcm) throw withErrno('ENXIO');

		const substreams = pcm.streams[stream];
		if (!substreams.length) throw withErrno('ENOENT');
		if (!substreams[subdevice]) throw withErrno('ENXIO');
		return substreams[subdevice].info();
	},
	[SndControlIoctl.PcmPreferSubdevice]({ preferred_subdevice }: ControlFile, subdevice: number) {
		preferred_subdevice.pcm = subdevice;
	},
});
