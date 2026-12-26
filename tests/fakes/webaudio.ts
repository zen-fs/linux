// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The Web Audio API and microphones, with a clock that only moves when it is told to.
 * What runs on the audio thread is the real script.
 */
import type { PcmProcessorOptions } from '@zenfs/linux/sound/webaudio/pcm_worklet';
import { setImmediate } from 'node:timers/promises';

/** How many frames are rendered at once */
export const quantum = 128;

type Channels = Float32Array[];

/** One end of a `MessageChannel` that delivers messages before anything else runs */
class FakePort {
	public onmessage: ((event: { data: unknown }) => void) | null = null;
	public other?: FakePort;

	public postMessage(message: unknown): void {
		const data = structuredClone(message);
		queueMicrotask(() => this.other?.onmessage?.({ data }));
	}
}

type Processor = new (options: { processorOptions: PcmProcessorOptions }) => { process(inputs: Channels[], outputs: Channels[]): boolean };

const processors = new Map<string, Processor>();

/** The port that the next processor gets, since its constructor can't be given one */
let next_port: FakePort;

class FakeProcessor {
	public readonly port: FakePort = next_port;
}

/** What a page has to do with sound, which there is one of at a time */
export class FakeAudio extends EventTarget {
	public readonly contexts: FakeContext[] = [];

	/** Whether the user did something with the page */
	public activated = true;

	/** Whether there is a microphone, what the user says about it, and how often they were asked */
	public microphone = { present: true, answer: 'granted' as 'granted' | 'denied', prompts: 0, error: '' };
	/** Resolves once the user is supposed to answer */
	public answering: Promise<void> = Promise.resolve();
	public readonly tracks: FakeTrack[] = [];

	/** What the microphone hears at each frame */
	public hears = (frame: number): number => (frame % 100) / 128;

	/** What came out of the speakers, by channel */
	public heard: number[][] = [];

	/** Where the script of the audio thread can't be loaded from */
	public missing_script = false;

	readonly #saved = new Map<object, Record<string, PropertyDescriptor | undefined>>();

	/** Take the place of the real thing */
	public install(mediaDevices: boolean = true): void {
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const audio = this;

		class AudioContext extends FakeContext {
			public constructor(options: AudioContextOptions) {
				super(audio, options);
			}
		}

		const globals = {
			AudioContext,
			AudioWorkletNode: FakeWorkletNode,
			GainNode: FakeGain,
			addEventListener: this.addEventListener.bind(this),
			removeEventListener: this.removeEventListener.bind(this),
		};

		this.#replace(globalThis, globals);
		this.#replace(navigator, { mediaDevices: mediaDevices ? { getUserMedia: this.getUserMedia.bind(this) } : undefined });
	}

	#replace(target: object, values: Record<string, unknown>): void {
		this.#saved.set(target, Object.fromEntries(Object.keys(values).map(name => [name, Object.getOwnPropertyDescriptor(target, name)])));
		for (const [name, value] of Object.entries(values)) Object.defineProperty(target, name, { value, configurable: true, writable: true });
	}

	public uninstall(): void {
		for (const [target, descriptors] of this.#saved) {
			for (const [name, descriptor] of Object.entries(descriptors)) {
				if (descriptor) Object.defineProperty(target, name, descriptor);
				else Reflect.deleteProperty(target, name);
			}
		}
		this.#saved.clear();
	}

	public async getUserMedia({ audio }: MediaStreamConstraints): Promise<FakeStream> {
		const { microphone } = this;
		microphone.prompts++;
		await this.answering;
		if (!microphone.present) throw new DOMException('Not found', 'NotFoundError');
		if (microphone.answer == 'denied') throw new DOMException('Denied', 'NotAllowedError');
		if (microphone.error) throw new DOMException('Failed', microphone.error);
		const track = new FakeTrack((audio as MediaTrackConstraints).channelCount as number);
		this.tracks.push(track);
		return new FakeStream(track);
	}

	/** Click on the page */
	public click(): void {
		this.activated = true;
		this.dispatchEvent(new Event('mousedown'));
	}

	/** Let every context that is running go on for a while @param count how many times to render */
	public render(count: number = 1): void {
		for (let i = 0; i < count; i++) for (const context of this.contexts) context.render();
	}

	/** Render until something is done */
	public async until<T>(work: Promise<T>): Promise<T> {
		let done = false;
		const finished = (): void => void (done = true);
		work.then(finished, finished);
		while (!done) {
			this.render();
			await setImmediate();
		}
		return await work;
	}

	/** How many contexts are doing something */
	public get running(): number {
		return this.contexts.filter(({ state }) => state == 'running').length;
	}
}

class FakeTrack {
	public stopped = false;
	public onended: (() => void) | null = null;
	public readonly channels: number;

	public constructor(channels: number) {
		this.channels = channels;
	}

	public stop(): void {
		this.stopped = true;
	}

	/** Unplug the microphone */
	public unplug(): void {
		this.stopped = true;
		this.onended?.();
	}
}

class FakeStream {
	readonly #track: FakeTrack;

	public constructor(track: FakeTrack) {
		this.#track = track;
	}

	public getTracks(): FakeTrack[] {
		return [this.#track];
	}
}

class FakeNode {
	public readonly targets: FakeNode[] = [];

	public connect(target: FakeNode): FakeNode {
		this.targets.push(target);
		return target;
	}

	/** Take what another node rendered and pass it on */
	public receive(channels: Channels): void {
		for (const target of this.targets) target.receive(channels);
	}
}

class FakeGain extends FakeNode {
	public readonly gain: { value: number };

	public constructor(context: FakeContext, { gain = 1 }: GainOptions = {}) {
		super();
		this.gain = { value: gain };
	}

	public override receive(channels: Channels): void {
		super.receive(channels.map(channel => channel.map(sample => sample * this.gain.value)));
	}
}

class FakeDestination extends FakeNode {
	public readonly maxChannelCount = 8;
	public channelCount = 2;
	readonly #audio: FakeAudio;

	public constructor(audio: FakeAudio) {
		super();
		this.#audio = audio;
	}

	public override receive(channels: Channels): void {
		for (const [i, channel] of channels.entries()) {
			this.#audio.heard[i] ??= [];
			this.#audio.heard[i].push(...channel);
		}
	}
}

class FakeWorkletNode extends FakeNode {
	public onprocessorerror: (() => void) | null = null;
	public readonly port = new FakePort();
	readonly #processor: InstanceType<Processor>;
	readonly #channels: number;
	#input: Channels = [];

	public constructor(context: FakeContext, name: string, options: AudioWorkletNodeOptions) {
		super();
		const Processor = processors.get(name);
		if (!Processor || !context.loaded) throw new DOMException(`There is no ${name}`, 'InvalidStateError');
		next_port = new FakePort();
		next_port.other = this.port;
		this.port.other = next_port;
		this.#processor = new Processor(options as { processorOptions: PcmProcessorOptions });
		this.#channels = options.numberOfOutputs === 0 ? 0 : (options.outputChannelCount?.[0] ?? 2);
		context.worklets.push(this);
	}

	public override receive(channels: Channels): void {
		this.#input = channels;
	}

	public render(): void {
		const output = Array.from({ length: this.#channels }, () => new Float32Array(quantum));
		this.#processor.process([this.#input], [output]);
		if (this.#channels) super.receive(output);
	}
}

class FakeContext {
	public state: AudioContextState = 'suspended';
	public loaded = false;
	public frame = 0;
	public readonly sampleRate: number;
	public readonly baseLatency = 0.01;
	public readonly outputLatency = 0.03;
	public readonly destination: FakeDestination;
	public readonly worklets: FakeWorkletNode[] = [];
	readonly #audio: FakeAudio;
	readonly #sources: (() => void)[] = [];

	public constructor(audio: FakeAudio, { sampleRate = 48000 }: AudioContextOptions = {}) {
		this.sampleRate = sampleRate;
		this.destination = new FakeDestination(audio);
		this.#audio = audio;
		audio.contexts.push(this);
	}

	public readonly audioWorklet = {
		addModule: async (url: URL): Promise<void> => {
			if (this.#audio.missing_script) throw new DOMException('Not found', 'AbortError');
			Object.assign(globalThis, {
				AudioWorkletProcessor: FakeProcessor,
				registerProcessor: (name: string, processor: Processor) => void processors.set(name, processor),
			});
			await import(url.href);
			this.loaded = true;
		},
	};

	/** Without the user having done anything, this doesn't settle */
	public resume(): Promise<void> {
		if (!this.#audio.activated) return new Promise(() => {});
		if (this.state == 'closed') return Promise.reject(new DOMException('Closed', 'InvalidStateError'));
		this.state = 'running';
		return Promise.resolve();
	}

	public suspend(): Promise<void> {
		if (this.state != 'closed') this.state = 'suspended';
		return Promise.resolve();
	}

	public close(): Promise<void> {
		this.state = 'closed';
		return Promise.resolve();
	}

	public createMediaStreamSource(stream: FakeStream): FakeNode {
		const node = new FakeNode();
		const [track] = stream.getTracks();
		this.#sources.push(() => {
			const samples = Float32Array.from({ length: quantum }, (_, i) => this.#audio.hears(this.frame + i));
			node.receive(track.stopped ? [] : Array.from({ length: track.channels }, () => samples));
		});
		return node;
	}

	public render(): void {
		if (this.state != 'running') return;
		for (const render of this.#sources) render();
		for (const worklet of this.worklets) worklet.render();
		this.frame += quantum;
	}
}
