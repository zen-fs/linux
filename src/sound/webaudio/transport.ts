// SPDX-License-Identifier: LGPL-3.0-or-later
import * as asound from '@zenfs/linux/uapi/asound';
import { withErrno } from 'kerium';
import { warn } from 'kerium/log';
import { finish_later } from '../../wait.js';
import type { PcmSubstream } from '../core/pcm_native.js';
import { audio_error, close_microphone, open_microphone } from './api.js';
import { pcm_worklet } from './entry.js';
import type { PcmControl, PcmProcessorOptions, PcmTransport, SampleType } from './pcm_worklet.js';

/** The formats that the audio thread can convert */
export const sample_types: Partial<Record<asound.PcmFormat, SampleType>> = {
	[asound.PcmFormat.U8]: 'uint8',
	[asound.PcmFormat.S16_LE]: 'int16',
	[asound.PcmFormat.S24_LE]: 'int24',
	[asound.PcmFormat.S24_3LE]: 'packed24',
	[asound.PcmFormat.S32_LE]: 'int32',
	[asound.PcmFormat.FLOAT_LE]: 'float32',
};

/** Which channel of ALSA each channel of the Web Audio API is, when they aren't in the same order */
const channel_orders: Record<number, number[]> = {
	// The center and the subwoofer are before the surround speakers instead of after them
	6: [0, 1, 4, 5, 2, 3],
};

function make_control(): PcmControl {
	const memory = new SharedArrayBuffer(5 * Int32Array.BYTES_PER_ELEMENT);
	const [run, busy, position, limit, limited] = Array.from({ length: 5 }, (_, i) => new Int32Array(memory, i * Int32Array.BYTES_PER_ELEMENT, 1));
	return { run, busy, position, limit, limited };
}

/** Moves samples between the buffer of a substream and the audio of the browser */
export class AudioTransport {
	protected readonly control = make_control();

	protected context?: AudioContext;
	protected node?: AudioWorkletNode;
	protected gain?: GainNode;
	protected media?: MediaStream;

	/** Whether the substream is started and not paused */
	protected started: boolean = false;
	protected closed: boolean = false;

	/** Tells the times it was started apart, so that a message from before that isn't taken for a new one */
	protected runs: number = 0;

	/** How many frames were moved since the substream was prepared */
	protected elapsed: number = 0;
	/** The position of the audio thread when that was worked out */
	protected last_position: number = 0;

	protected suspending?: ReturnType<typeof setTimeout>;

	public constructor(
		protected readonly substream: PcmSubstream,
		protected volume: number
	) {}

	protected get capture(): boolean {
		return this.substream.stream == asound.PcmStream.Capture;
	}

	/** Set up everything for the configuration that the substream has. This asks for the microphone when it is for one. */
	public async open(): Promise<void> {
		const { rate, channels } = this.substream.open_runtime;

		if (this.capture) {
			const media = await open_microphone(channels);
			if (this.closed) {
				close_microphone(media);
				throw withErrno('EINTR');
			}
			this.media = media;
		}

		try {
			this.context = new AudioContext({ sampleRate: rate });
			finish_later(this.context.suspend(), 'webaudio');
			await this.context.audioWorklet.addModule(pcm_worklet);
		} catch (error) {
			throw audio_error(error);
		}

		if (this.closed) throw withErrno('EINTR');
		try {
			this.connect(this.context, channels);
		} catch (error) {
			throw audio_error(error);
		}
	}

	protected connect(context: AudioContext, channels: number): void {
		const processorOptions: PcmProcessorOptions = { control: this.control, capture: this.capture };
		const node = new AudioWorkletNode(
			context,
			'pcm',
			this.media
				? { numberOfOutputs: 0, channelCount: channels, channelCountMode: 'explicit', processorOptions }
				: { numberOfInputs: 0, outputChannelCount: [channels], processorOptions }
		);
		this.node = node;

		node.port.onmessage = ({ data }: MessageEvent<number>) => {
			if (this.started && data == this.runs) this.substream.period_elapsed();
		};
		node.onprocessorerror = () => {
			warn('webaudio: the audio thread failed');
			this.substream.disconnect();
		};

		if (this.media) {
			context.createMediaStreamSource(this.media).connect(node);
			for (const track of this.media.getTracks()) track.onended = () => this.substream.disconnect();
			return;
		}

		const { destination } = context;
		destination.channelCount = Math.min(channels, destination.maxChannelCount);
		this.gain = new GainNode(context, { gain: this.volume });
		node.connect(this.gain).connect(destination);
	}

	/** Let go of everything. What was played already is still heard. */
	public close(): void {
		if (this.closed) return;
		this.stop();
		this.closed = true;
		clearTimeout(this.suspending);

		if (this.media) close_microphone(this.media);
		if (this.node) this.node.port.onmessage = null;

		const { context } = this;
		if (context) setTimeout(() => finish_later(context.close(), 'webaudio'), this.latency);
	}

	/** How long it takes until what the audio thread was given can be heard, or how long ago it was recorded, in milliseconds */
	public get latency(): number {
		if (this.context?.state != 'running') return 0;
		const { baseLatency, outputLatency = 0 }: Partial<AudioContext> & Pick<AudioContext, 'baseLatency'> = this.context;
		return (this.capture ? baseLatency : baseLatency + outputLatency) * 1000;
	}

	/** Whether it is started but the browser doesn't let it go on yet */
	public get stalled(): boolean {
		return this.started && this.context?.state != 'running';
	}

	/** The browser refuses this until the user did something with the page, and then it has to be tried again */
	public resume(): void {
		if (!this.stalled) return;
		this.context?.resume().catch(error => warn(`webaudio: ${error}`));
	}

	public set_volume(volume: number): void {
		this.volume = volume;
		if (this.gain) this.gain.gain.value = volume;
	}

	public start(): void {
		const { dma_area, format, channels, interleaved, buffer_size, period_size } = this.substream.open_runtime;
		if (this.closed || !this.node) throw withErrno('EIO');

		clearTimeout(this.suspending);
		const position = this.position();
		this.started = true;
		this.resume();

		const transport: PcmTransport = {
			run: ++this.runs,
			area: dma_area,
			type: sample_types[format]!,
			channels: channel_orders[channels] ?? Array.from({ length: channels }, (_, i) => i),
			interleaved,
			buffer_size,
			period_size,
			offset: position % buffer_size,
			period_offset: position % period_size,
		};
		this.node.port.postMessage(transport);
		Atomics.store(this.control.run, 0, this.runs);
	}

	/** Stop, after which the audio thread doesn't touch the buffer anymore */
	public stop(): void {
		if (!this.started) return;
		const { run, busy } = this.control;
		Atomics.store(run, 0, 0);
		while (Atomics.load(busy, 0));

		const { context, latency } = this;
		this.started = false;
		this.suspending = setTimeout(() => finish_later(context?.suspend(), 'webaudio'), latency);
	}

	/** Go back to the start of the buffer. This can only be done while it is stopped. */
	public rewind(): void {
		this.elapsed = this.last_position = 0;
		Atomics.store(this.control.position, 0, 0);
	}

	/** @returns how many frames were moved since the substream was prepared */
	public position(): number {
		const position = Atomics.load(this.control.position, 0);
		this.elapsed += (position - this.last_position) >>> 0;
		this.last_position = position;
		return this.elapsed;
	}

	/** @param limit the position to stop at, if there is one */
	public set_limit(limit: number | undefined): void {
		if (limit !== undefined) Atomics.store(this.control.limit, 0, limit);
		Atomics.store(this.control.limited, 0, limit === undefined ? 0 : 1);
	}
}
