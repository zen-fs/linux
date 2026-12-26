// SPDX-License-Identifier: LGPL-3.0-or-later
import { SndCtlElemType, SndCtlTlvType, SndPcmHwParam, SndPcmInfoFlag, SndPcmStream, TLV_DB_SCALE_MUTE } from '@zenfs/linux/uapi/asound';
import { withErrno } from 'kerium';
import { Device } from '../../device.js';
import type { PlatformDevice } from '../../drivers/base/platform.js';
import { PlatformDriver } from '../../drivers/base/platform.js';
import { Module } from '../../module.js';
import { SoundCard } from '../core/init.js';
import { Pcm } from '../core/pcm.js';
import type { PcmHardware } from '../core/pcm_lib.js';
import type { PcmOps, PcmSubstream } from '../core/pcm_native.js';
import { PcmTrigger } from '../core/pcm_native.js';
import { snd } from '../index.js';
import { close_microphone, open_microphone } from './api.js';
import { AudioTransport, sample_types } from './transport.js';

/** How many programs can play or record at once. The browser mixes them. */
const substream_count = 8;

/** How many frames the audio thread moves at once, which no period can be shorter than */
const render_quantum = 128;

/** The highest volume, which leaves samples as they are. Each step below it is a decibel, except for the last one, which is silent. */
const volume_max = 64;

const playback_channels = [1, 2, 4, 6];

const common_hardware = {
	info:
		SndPcmInfoFlag.Mmap |
		SndPcmInfoFlag.MmapValid |
		SndPcmInfoFlag.Interleaved |
		SndPcmInfoFlag.Noninterleaved |
		SndPcmInfoFlag.BlockTransfer |
		SndPcmInfoFlag.Pause |
		SndPcmInfoFlag.PerfectDrain |
		SndPcmInfoFlag.ExplicitSync,
	formats: Object.keys(sample_types).map(Number),
	// What every browser has to support
	rate_min: 8000,
	rate_max: 96000,
	channels_min: 1,
	buffer_bytes_max: 1024 * 1024,
	period_bytes_min: render_quantum,
	period_bytes_max: 512 * 1024,
	periods_min: 2,
	periods_max: 1024,
};

const hardware: Record<SndPcmStream, PcmHardware> = {
	[SndPcmStream.Playback]: { ...common_hardware, channels_max: Math.max(...playback_channels) },
	[SndPcmStream.Capture]: { ...common_hardware, channels_max: 2 },
};

/** The driver, created when the module is loaded since the platform bus does not exist before then. */
export let web_audio_driver: PlatformDriver | undefined;

/** The device standing in for the Web Audio API itself, which the card hangs off */
export let web_audio_device: PlatformDevice | undefined;

let card: SoundCard | undefined;

const transports = new Map<PcmSubstream, AudioTransport>();

const master = { volume: volume_max, on: true };

/** What to multiply samples by */
function master_gain(): number {
	return master.on && master.volume ? 10 ** ((master.volume - volume_max) / 20) : 0;
}

function update_volume(): void {
	for (const transport of transports.values()) transport.set_volume(master_gain());
}

/** @throws EBADFD if the substream has no configuration */
function transport_of(substream: PcmSubstream): AudioTransport {
	const transport = transports.get(substream);
	if (!transport) throw withErrno('EBADFD');
	return transport;
}

function close_transport(substream: PcmSubstream): void {
	transports.get(substream)?.close();
	transports.delete(substream);
}

const pcm_ops: PcmOps = {
	open({ open_runtime: runtime, stream }) {
		runtime.hw = hardware[stream];
		runtime.constraints.minmax(SndPcmHwParam.PeriodSize, render_quantum);
		if (stream == SndPcmStream.Playback) runtime.constraints.list(SndPcmHwParam.Channels, playback_channels);
	},
	close: close_transport,
	async hw_params(substream) {
		const transport = new AudioTransport(substream, master_gain());
		transports.set(substream, transport);
		await transport.open();
	},
	hw_free: close_transport,
	prepare: substream => transport_of(substream).rewind(),
	trigger(substream, command) {
		const transport = transport_of(substream);
		if (command == PcmTrigger.Start || command == PcmTrigger.PauseRelease) transport.start();
		else transport.stop();
	},
	pointer: substream => transport_of(substream).position(),
	ack: substream => transports.get(substream)?.set_limit(substream.open_runtime.limit),
	delay: substream => Math.round((transport_of(substream).latency * substream.open_runtime.rate) / 1000),
	stalled: substream => transport_of(substream).stalled,
};

/** What the browser takes as the user doing something with the page, which lets audio start */
const gestures = ['keydown', 'mousedown', 'pointerup', 'touchend'] as const;

function on_gesture(): void {
	for (const transport of transports.values()) transport.resume();
}

/**
 * Ask for the microphone, so that programs can record without the user having to answer then.
 * Browsers that only allow it once ask again.
 * @throws ENODEV when there is no microphone, or the driver isn't loaded
 * @throws EACCES when the user or the browser refuses
 */
export async function request_microphone_access(): Promise<void> {
	if (!web_audio_device?.driver) throw withErrno('ENODEV');
	close_microphone(await open_microphone(1));
}

/** Write an empty line to this to call `request_microphone_access` */
async function store_request(value: string, nowait: boolean): Promise<void> {
	if (value.trim()) throw withErrno('EINVAL');
	if (nowait) throw withErrno('ENOTSUP');
	await request_microphone_access();
}

function probe(device: PlatformDevice): boolean {
	const name = 'Web Audio';
	card = new SoundCard({ parent: device, id: 'WebAudio', driver: 'Web-Audio', shortname: name, longname: name, mixername: name });

	const streams = { count: substream_count, ops: pcm_ops };
	const has_microphone = !!(navigator as Partial<Navigator>).mediaDevices;
	new Pcm(card, 0, { id: name, name, playback: streams, capture: has_microphone ? streams : undefined });

	card.add_element({
		name: 'Master Playback Volume',
		type: SndCtlElemType.Integer,
		max: volume_max,
		tlv: new Uint32Array([SndCtlTlvType.DbScale, 8, -volume_max * 100, 100 | TLV_DB_SCALE_MUTE]),
		get: () => [master.volume],
		put([volume]) {
			master.volume = volume;
			update_volume();
		},
	});
	card.add_element({
		name: 'Master Playback Switch',
		type: SndCtlElemType.Boolean,
		get: () => [+master.on],
		put([on]) {
			master.on = !!on;
			update_volume();
		},
	});

	card.register();
	for (const gesture of gestures) addEventListener(gesture, on_gesture, { capture: true, passive: true });
	return true;
}

function remove(): void {
	for (const gesture of gestures) removeEventListener(gesture, on_gesture, { capture: true });
	card?.disconnect();
	card = undefined;
	for (const substream of [...transports.keys()]) close_transport(substream);
}

function unregister(): void {
	web_audio_device?.unregister();
	web_audio_driver?.unregister();
	web_audio_device = undefined;
	web_audio_driver = undefined;
}

/** A sound card that plays and records with the Web Audio API */
export const web_audio: Module = new Module({
	name: 'snd_webaudio',
	description: 'PCM device backed by the Web Audio API',
	license: 'LGPL-3.0-or-later',
	init() {
		web_audio.use(snd);

		try {
			web_audio_driver = new PlatformDriver({ name: 'webaudio', probe, remove, owner: web_audio });
			web_audio_driver.register();

			if (!('AudioContext' in globalThis)) return;

			web_audio_device = new Device({ name: 'webaudio', bus: web_audio_driver.bus }) as PlatformDevice;
			web_audio_device.attrs = { request: { mode: 0o200, store: store_request } };
			web_audio_device.register();
		} catch (error) {
			unregister();
			throw error;
		}
	},
	exit: unregister,
});
