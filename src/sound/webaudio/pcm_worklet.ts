// SPDX-License-Identifier: LGPL-3.0-or-later
// This runs on the audio thread, which takes the place of the DMA engine of a sound card.
// It can't import anything, so that it works as it is wherever a bundler puts it.

/** How the samples of a format are read and written */
export type SampleType = 'uint8' | 'int16' | 'int24' | 'packed24' | 'int32' | 'float32';

/** What the kernel and the audio thread both keep an eye on. Each has one word of shared memory. */
export interface PcmControl {
	/** Which {@link PcmTransport} to go through, or 0 to not touch any of them */
	run: Int32Array;
	/** Whether the audio thread is in the middle of moving samples */
	busy: Int32Array;
	/** How many frames were moved, which starts over at 2^32 */
	position: Int32Array;
	/** The position to stop at */
	limit: Int32Array;
	/** Whether there is a limit */
	limited: Int32Array;
}

/** A ring buffer to go through, which is sent each time the device is started. Everything is in frames. */
export interface PcmTransport {
	run: number;
	/** Shared memory with the samples */
	area: Uint8Array;
	type: SampleType;
	/** Which channel of the buffer each channel of the audio is in */
	channels: number[];
	interleaved: boolean;
	buffer_size: number;
	period_size: number;
	/** Where in the buffer to start */
	offset: number;
	/** How far into a period that is */
	period_offset: number;
}

export interface PcmProcessorOptions {
	control: PcmControl;
	capture: boolean;
}

// `lib.dom` doesn't have what is only there on the audio thread
declare class AudioWorkletProcessor {
	readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new (options: { processorOptions: PcmProcessorOptions }) => AudioWorkletProcessor): void;

/** Gets to the samples of a buffer by their index. They are between -1 and 1. */
interface Samples {
	get(index: number): number;
	set(index: number, sample: number): void;
}

function integers(array: Uint8Array | Int16Array | Int32Array, bits: number, zero: number = 0): Samples {
	const scale = 2 ** (bits - 1);
	return {
		// Moving the sign to the highest bit gets rid of what is above a sample with less bits than its integer
		get: bits == 24 ? index => ((array[index] << 8) >> 8) / scale : index => (array[index] - zero) / scale,
		set: (index, sample) => void (array[index] = Math.max(-scale, Math.min(scale - 1, Math.round(sample * scale))) + zero),
	};
}

function packed_integers(bytes: Uint8Array): Samples {
	const scale = 2 ** 23;
	return {
		get: index => (((bytes[index * 3] << 8) | (bytes[index * 3 + 1] << 16) | (bytes[index * 3 + 2] << 24)) >> 8) / scale,
		set(index, sample) {
			const integer = Math.max(-scale, Math.min(scale - 1, Math.round(sample * scale)));
			bytes[index * 3] = integer;
			bytes[index * 3 + 1] = integer >> 8;
			bytes[index * 3 + 2] = integer >> 16;
		},
	};
}

function samples_of({ buffer, byteOffset, byteLength }: Uint8Array, type: SampleType): Samples {
	switch (type) {
		case 'uint8':
			return integers(new Uint8Array(buffer, byteOffset, byteLength), 8, 128);
		case 'int16':
			return integers(new Int16Array(buffer, byteOffset, byteLength / 2), 16);
		case 'int24':
			return integers(new Int32Array(buffer, byteOffset, byteLength / 4), 24);
		case 'packed24':
			return packed_integers(new Uint8Array(buffer, byteOffset, byteLength));
		case 'int32':
			return integers(new Int32Array(buffer, byteOffset, byteLength / 4), 32);
		case 'float32': {
			const array = new Float32Array(buffer, byteOffset, byteLength / 4);
			return { get: index => array[index], set: (index, sample) => void (array[index] = sample) };
		}
	}
}

class PcmProcessor extends AudioWorkletProcessor {
	readonly #control: PcmControl;
	readonly #capture: boolean;

	#transport?: PcmTransport;
	#samples?: Samples;

	/** Whether the kernel was told that the limit was reached */
	#at_limit = false;

	public constructor({ processorOptions: { control, capture } }: { processorOptions: PcmProcessorOptions }) {
		super();
		this.#control = control;
		this.#capture = capture;
		this.port.onmessage = ({ data }: MessageEvent<PcmTransport>) => {
			this.#transport = data;
			this.#samples = samples_of(data.area, data.type);
			this.#at_limit = false;
		};
	}

	public process([input]: Float32Array[][], [output]: Float32Array[][]): boolean {
		const { run, busy } = this.#control;

		// The kernel changes `run` and then waits for this not to be busy, so the buffer is still there in between
		Atomics.store(busy, 0, 1);
		try {
			if (this.#transport && Atomics.load(run, 0) == this.#transport.run) this.#move(this.#transport, this.#capture ? input : output);
		} finally {
			Atomics.store(busy, 0, 0);
		}
		return true;
	}

	#move(transport: PcmTransport, audio: Float32Array[]): void {
		const { position, limit, limited } = this.#control;
		const { channels, interleaved, buffer_size, period_size, offset } = transport;

		// A microphone that has nothing to give yet has no channels
		const quantum = audio[0]?.length ?? 128;
		const moved = Atomics.load(position, 0);
		const left = Atomics.load(limited, 0) ? Math.max(0, (Atomics.load(limit, 0) - moved) | 0) : quantum;
		const frames = Math.min(quantum, left);

		const samples = this.#samples!;
		for (const [i, channel] of channels.entries()) {
			const start = interleaved ? channel : channel * buffer_size;
			const step = interleaved ? channels.length : 1;
			const data = audio[i] as Float32Array | undefined;

			for (let i = 0; i < frames; i++) {
				const index = start + ((offset + i) % buffer_size) * step;
				if (this.#capture) samples.set(index, data ? data[i] : 0);
				else if (data) data[i] = samples.get(index);
			}
		}

		transport.offset = (offset + frames) % buffer_size;
		transport.period_offset += frames;
		Atomics.store(position, 0, moved + frames);

		const at_limit = frames < quantum;
		if (transport.period_offset >= period_size || (at_limit && !this.#at_limit)) this.port.postMessage(transport.run);
		transport.period_offset %= period_size;
		this.#at_limit = at_limit;
	}
}

registerProcessor('pcm', PcmProcessor);
