// SPDX-License-Identifier: LGPL-3.0-or-later
import { O_APPEND, O_NONBLOCK, O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import type { SndRawmidiInfo, SndRawmidiParams, SndRawmidiStatus } from '@zenfs/linux/uapi/asound';
import {
	SNDRV_CTL_IOCTL_RAWMIDI_INFO,
	SNDRV_CTL_IOCTL_RAWMIDI_NEXT_DEVICE,
	SNDRV_CTL_IOCTL_RAWMIDI_PREFER_SUBDEVICE,
	SNDRV_PROTOCOL_VERSION,
	SNDRV_RAWMIDI_FRAMING_DATA_LENGTH,
	SNDRV_RAWMIDI_INFO_DUPLEX,
	SNDRV_RAWMIDI_INFO_INPUT,
	SNDRV_RAWMIDI_INFO_OUTPUT,
	SNDRV_RAWMIDI_IOCTL_DRAIN,
	SNDRV_RAWMIDI_IOCTL_DROP,
	SNDRV_RAWMIDI_IOCTL_INFO,
	SNDRV_RAWMIDI_IOCTL_PARAMS,
	SNDRV_RAWMIDI_IOCTL_PVERSION,
	SNDRV_RAWMIDI_IOCTL_STATUS,
	SNDRV_RAWMIDI_IOCTL_USER_PVERSION,
	SNDRV_RAWMIDI_MODE_CLOCK_MASK,
	SNDRV_RAWMIDI_MODE_CLOCK_MONOTONIC_RAW,
	SNDRV_RAWMIDI_MODE_CLOCK_NONE,
	SNDRV_RAWMIDI_MODE_CLOCK_REALTIME,
	SNDRV_RAWMIDI_MODE_FRAMING_MASK,
	SNDRV_RAWMIDI_MODE_FRAMING_NONE,
	SNDRV_RAWMIDI_MODE_FRAMING_TSTAMP,
	SNDRV_RAWMIDI_VERSION,
	SndRawmidiFramingTstamp,
	SndRawmidiStream,
} from '@zenfs/linux/uapi/asound';
import { withErrno } from 'kerium';
import { warn } from 'kerium/log';
import { pick } from 'utilium';
import { Device } from '../../device.js';
import type { DeviceFile, FileOperations } from '../../fs/devtmpfs.js';
import { EPOLLIN, EPOLLOUT } from '../../fs/devtmpfs.js';
import { current } from '../../process.js';
import { wait_event, wait_event_any, WaitQueue } from '../../wait.js';
import type { ControlFile } from './control.js';
import { snd_ctl_get_preferred_subdevice, snd_ctl_register_ioctl } from './control.js';
import type { SoundCard, SoundDevice } from './init.js';
import { snd_info_file, snd_register_device, snd_unregister_device, sound_class, SoundDeviceType } from './sound.js';

/** How many raw MIDI devices a card can have */
export const SNDRV_RAWMIDI_DEVICES = 8;

/** How long to wait for output to drain altogether, and how long it can go without any progress, in milliseconds */
const drain_timeout = 10_000,
	drain_stall_timeout = 1000;

/** What a driver does for a stream, i.e. `struct snd_rawmidi_ops` */
export interface RawMidiOps {
	open(substream: RawMidiSubstream): void | Promise<void>;
	/** Called once for each `open` that worked. The substream can be disconnected by then. */
	close(substream: RawMidiSubstream): void | Promise<void>;
	/**
	 * Start or stop moving data. An output takes it with `transmit_peek` and `transmit_ack`, and an input gives it to `receive`.
	 * When starting an output fails, so does the write, and what the driver didn't acknowledge is thrown away.
	 */
	trigger(substream: RawMidiSubstream, up: boolean): void;
	/** Throw away data that was acknowledged but isn't played yet */
	drop?(substream: RawMidiSubstream): void;
}

/** The ring buffer of an open substream, i.e. `struct snd_rawmidi_runtime` */
class RawMidiRuntime {
	protected buffer = new Uint8Array(4096);
	protected start: number = 0;

	/** How many bytes are in the buffer */
	public queued: number = 0;

	/** How many bytes have to be available for the substream to be ready */
	public avail_min: number = 1;

	/** How many bytes of input were lost since the last time anyone asked */
	public xruns: number = 0;

	/** Input only, `SNDRV_RAWMIDI_MODE_*` */
	public mode: number = 0;

	public constructor(public readonly stream: SndRawmidiStream) {}

	public get buffer_size(): number {
		return this.buffer.byteLength;
	}

	/** How many bytes can be written, or read for an input */
	public get avail(): number {
		return this.stream == SndRawmidiStream.Input ? this.queued : this.buffer_size - this.queued;
	}

	public get ready(): boolean {
		return this.avail >= this.avail_min;
	}

	public reset(): void {
		this.start = this.queued = 0;
	}

	public resize(size: number): void {
		if (size == this.buffer_size) return;
		this.buffer = new Uint8Array(size);
		this.reset();
	}

	/** @returns how many bytes fit */
	public put(data: Uint8Array): number {
		const count = Math.min(data.byteLength, this.buffer_size - this.queued);
		const end = (this.start + this.queued) % this.buffer_size;
		const first = Math.min(count, this.buffer_size - end);
		this.buffer.set(data.subarray(0, first), end);
		this.buffer.set(data.subarray(first, count), 0);
		this.queued += count;
		return count;
	}

	/** @returns a copy of what is next in the buffer */
	public peek(count: number): Uint8Array {
		const data = new Uint8Array(Math.min(count, this.queued));
		const first = this.buffer.subarray(this.start, this.start + data.byteLength);
		data.set(first);
		data.set(this.buffer.subarray(0, data.byteLength - first.byteLength), first.byteLength);
		return data;
	}

	public skip(count: number): void {
		this.start = (this.start + count) % this.buffer_size;
		this.queued -= count;
	}
}

/** One direction of one of a device's subdevices, i.e. `struct snd_rawmidi_substream` */
export class RawMidiSubstream {
	public runtime?: RawMidiRuntime;

	/** Set while the driver has it open */
	public opened: boolean = false;

	/** Whether programs that open the device with `O_APPEND` share the substream */
	public append: boolean = false;

	/** Whether to send an active sensing message when closing, which makes the instrument silent */
	public active_sensing: boolean = false;

	/** Set once the device is gone */
	public disconnected: boolean = false;

	/** Which process opened it */
	public pid?: number;

	/** How many bytes went through it */
	public bytes: number = 0;

	public use_count: number = 0;

	protected opening?: void | Promise<void>;
	protected closing: boolean = false;

	public constructor(
		public readonly rawmidi: RawMidi,
		public readonly stream: SndRawmidiStream,
		public readonly number: number,
		public readonly name: string,
		protected readonly ops: RawMidiOps
	) {}

	public get busy(): boolean {
		return this.use_count > 0 || this.closing;
	}

	/** Whether someone can open it @param append whether they opened the device with `O_APPEND` */
	public available(append: boolean): boolean {
		if (!this.busy) return true;
		return this.stream == SndRawmidiStream.Output && append && this.append && !this.closing;
	}

	public async open(append: boolean, pid?: number): Promise<void> {
		if (!this.use_count++) {
			this.runtime = new RawMidiRuntime(this.stream);
			this.append = append;
			this.active_sensing = false;
			this.pid = pid;
			this.opening = (async () => {
				await this.ops.open(this);
				this.opened = true;
			})();
		}

		try {
			await this.opening;
		} catch (error) {
			if (!--this.use_count) this.free();
			throw error;
		}
	}

	/** Let go of the substream, after playing what is left if the last user does */
	public async close(): Promise<void> {
		if (--this.use_count) return;
		this.closing = true;

		try {
			await this.finish();
			this.opened = false;
			await this.ops.close(this);
		} finally {
			this.closing = false;
			this.free();
		}
	}

	protected async finish(): Promise<void> {
		if (this.stream == SndRawmidiStream.Input) {
			this.trigger(false);
			return;
		}

		try {
			if (this.active_sensing) this.write(new Uint8Array([0xfe]));
			await this.drain(false);
		} catch (error) {
			warn(`${this.rawmidi.device.name}: output was lost: ${String(error)}`);
		}
	}

	protected free(): void {
		this.runtime = undefined;
		this.opened = this.append = false;
		this.pid = undefined;
		this.rawmidi.open_wait.wake_up();
	}

	/** The runtime of a substream that is known to be open */
	protected get open_runtime(): RawMidiRuntime {
		if (!this.runtime || this.disconnected) throw withErrno('ENODEV');
		return this.runtime;
	}

	public trigger(up: boolean): void {
		if (this.opened && !this.disconnected) this.ops.trigger(this, up);
	}

	/** The device is gone, so nothing goes through anymore */
	public disconnect(): void {
		if (this.opened) this.ops.trigger(this, false);
		this.disconnected = true;
	}

	/**
	 * Take input from the driver, i.e. `snd_rawmidi_receive`.
	 * @returns how many bytes there was room for
	 */
	public receive(data: Uint8Array): number {
		const { runtime } = this;
		if (!this.opened || this.disconnected || !runtime) return 0;

		let count: number;
		if ((runtime.mode & SNDRV_RAWMIDI_MODE_FRAMING_MASK) == SNDRV_RAWMIDI_MODE_FRAMING_TSTAMP) {
			count = this.receive_framed(runtime, data);
		} else {
			count = runtime.put(data);
			this.bytes += data.byteLength;
		}

		runtime.xruns += data.byteLength - count;
		if (count && runtime.ready) this.rawmidi.sleep.wake_up();
		return count;
	}

	/** i.e. `receive_with_tstamp_framing` */
	protected receive_framed(runtime: RawMidiRuntime, data: Uint8Array): number {
		const now = (runtime.mode & SNDRV_RAWMIDI_MODE_CLOCK_MASK) == SNDRV_RAWMIDI_MODE_CLOCK_REALTIME ? Date.now() : performance.now();
		const timed = (runtime.mode & SNDRV_RAWMIDI_MODE_CLOCK_MASK) != SNDRV_RAWMIDI_MODE_CLOCK_NONE;

		let count = 0;
		while (count < data.byteLength && runtime.buffer_size - runtime.queued >= SndRawmidiFramingTstamp.size) {
			const part = data.subarray(count, count + SNDRV_RAWMIDI_FRAMING_DATA_LENGTH);
			const bytes = new Uint8Array(SndRawmidiFramingTstamp.size);
			const frame = new SndRawmidiFramingTstamp(bytes.buffer);
			frame.length = part.byteLength;
			if (timed) {
				frame.tv_sec = BigInt(Math.floor(now / 1000));
				frame.tv_nsec = Math.floor((now % 1000) * 1e6);
			}
			frame.data.set(part);
			runtime.put(bytes);
			count += part.byteLength;
		}
		return count;
	}

	/** What is next to be played, without taking it out of the buffer */
	public transmit_peek(count: number): Uint8Array {
		return this.runtime?.peek(count) ?? new Uint8Array();
	}

	/** Take what the device has been given out of the buffer */
	public transmit_ack(count: number): void {
		if (!this.runtime) return;
		this.runtime.skip(count);
		this.bytes += count;
		this.rawmidi.sleep.wake_up();
	}

	/** @returns as much input as there is, up to `count` bytes */
	public read(count: number): Uint8Array {
		const runtime = this.open_runtime;
		const data = runtime.peek(count);
		runtime.skip(data.byteLength);
		return data;
	}

	/** Whether `count` bytes can be written. With `O_APPEND` they only can be all at once. */
	public can_write(count: number): boolean {
		return this.open_runtime.ready && (!this.append || this.open_runtime.avail >= count);
	}

	/** @returns how many bytes were taken */
	public write(data: Uint8Array): number {
		const runtime = this.open_runtime;
		let written = 0;

		while (written < data.byteLength) {
			const count = runtime.put(data.subarray(written));
			if (!count) break;
			written += count;

			try {
				this.trigger(true);
			} catch (error) {
				written -= runtime.queued;
				runtime.reset();
				if (written > 0) return written;
				throw error;
			}
		}

		return written;
	}

	/** Throw away everything that isn't played yet */
	public drop(): void {
		const runtime = this.open_runtime;
		this.trigger(false);
		if (this.opened) this.ops.drop?.(this);
		runtime.reset();
		this.rawmidi.sleep.wake_up();
	}

	/**
	 * Wait for the device to take the whole buffer, or throw it away for an input.
	 * @throws EIO when the device stops taking it
	 */
	public drain(nowait: boolean): void | Promise<void> {
		const runtime = this.open_runtime;

		if (this.stream == SndRawmidiStream.Input) {
			this.trigger(false);
			runtime.reset();
			return;
		}

		if (!runtime.queued) return;
		if (nowait) throw withErrno('ENOTSUP');
		return this.wait_drained(runtime);
	}

	protected async wait_drained(runtime: RawMidiRuntime): Promise<void> {
		const deadline = Date.now() + drain_timeout;

		while (runtime.queued) {
			const { queued } = runtime;
			const timeout = Math.min(drain_stall_timeout, Math.max(0, deadline - Date.now()));
			const moved = await wait_event_any([this.rawmidi.sleep], () => this.disconnected || runtime.queued != queued, undefined, timeout);

			if (this.disconnected) throw withErrno('ENODEV');
			if (moved) continue;

			this.trigger(false);
			runtime.reset();
			throw withErrno('EIO');
		}
	}

	protected resize(runtime: RawMidiRuntime, { buffer_size, avail_min }: SndRawmidiParams): void {
		if (buffer_size < 32 || buffer_size > 1024 * 1024) throw withErrno('EINVAL');
		if (avail_min < 1 || avail_min > buffer_size) throw withErrno('EINVAL');
		runtime.resize(buffer_size);
		runtime.avail_min = avail_min;
	}

	public async output_params(params: SndRawmidiParams): Promise<void> {
		await this.drain(false);
		if (this.append && this.use_count > 1) throw withErrno('EBUSY');
		this.resize(this.open_runtime, params);
		this.active_sensing = !(params.no_active_sensing & 1);
	}

	public input_params(params: SndRawmidiParams, mode: number): void {
		void this.drain(true);

		const framing = mode & SNDRV_RAWMIDI_MODE_FRAMING_MASK;
		const clock = mode & SNDRV_RAWMIDI_MODE_CLOCK_MASK;
		if (framing == SNDRV_RAWMIDI_MODE_FRAMING_NONE && clock != SNDRV_RAWMIDI_MODE_CLOCK_NONE) throw withErrno('EINVAL');
		if (clock > SNDRV_RAWMIDI_MODE_CLOCK_MONOTONIC_RAW || framing > SNDRV_RAWMIDI_MODE_FRAMING_TSTAMP) throw withErrno('EINVAL');
		if (framing == SNDRV_RAWMIDI_MODE_FRAMING_TSTAMP && params.buffer_size % SndRawmidiFramingTstamp.size) throw withErrno('EINVAL');

		this.resize(this.open_runtime, params);
		this.open_runtime.mode = framing | clock;
	}

	public info(): Partial<Omit<SndRawmidiInfo, 'constructor'>> {
		const { rawmidi, stream } = this;
		const siblings = rawmidi.streams[stream];
		return {
			...pick(rawmidi, 'id', 'name'),
			card: rawmidi.card.number,
			device: rawmidi.number,
			subdevice: this.number,
			stream,
			flags: rawmidi.info_flags,
			subname: this.name,
			subdevices_count: siblings.length,
			subdevices_avail: siblings.filter(substream => !substream.busy).length,
		};
	}

	public status(): Partial<Omit<SndRawmidiStatus, 'constructor'>> {
		const { stream } = this;
		const { avail, xruns } = this.open_runtime;
		if (stream == SndRawmidiStream.Input) this.open_runtime.xruns = 0;
		return { stream, avail, xruns };
	}
}

/** What a file has open on a device, i.e. `struct snd_rawmidi_file` */
export interface RawMidiFile {
	input?: RawMidiSubstream;
	output?: RawMidiSubstream;
	/** The newest version of the protocol the program knows */
	user_pversion: number;
}

/** What a driver says about a subdevice's input or output */
export interface RawMidiSubstreamInit {
	name: string;
	ops: RawMidiOps;
}

export interface RawMidiInit {
	id: string;
	name: string;
	inputs?: readonly RawMidiSubstreamInit[];
	outputs?: readonly RawMidiSubstreamInit[];
}

/** `/dev/snd/midiC<card>D<device>`, i.e. `struct snd_rawmidi` */
export class RawMidi implements SoundDevice {
	public readonly id: string;
	public readonly name: string;
	public readonly info_flags: number;
	public readonly device: Device;

	public readonly streams: Readonly<Record<SndRawmidiStream, readonly RawMidiSubstream[]>>;

	/** Where to wait for a substream to be free */
	public readonly open_wait = new WaitQueue();

	/** Where to wait for data, or room for it */
	public readonly sleep = new WaitQueue();

	/** Make a device for a card. It is registered along with the card. */
	public constructor(
		public readonly card: SoundCard,
		public readonly number: number,
		{ id, name, inputs = [], outputs = [] }: RawMidiInit
	) {
		if (number < 0 || number >= SNDRV_RAWMIDI_DEVICES) throw withErrno('ENOMEM');
		if (snd_rawmidi_search(card, number)) throw withErrno('EBUSY');

		this.id = id;
		this.name = name;

		const substreams = (stream: SndRawmidiStream, inits: readonly RawMidiSubstreamInit[]): RawMidiSubstream[] =>
			inits.map((init, index) => new RawMidiSubstream(this, stream, index, init.name, init.ops));

		this.streams = {
			[SndRawmidiStream.Input]: substreams(SndRawmidiStream.Input, inputs),
			[SndRawmidiStream.Output]: substreams(SndRawmidiStream.Output, outputs),
		};

		this.info_flags =
			(outputs.length ? SNDRV_RAWMIDI_INFO_OUTPUT : 0) |
			(inputs.length ? SNDRV_RAWMIDI_INFO_INPUT : 0) |
			(inputs.length && outputs.length ? SNDRV_RAWMIDI_INFO_DUPLEX : 0);

		this.device = new Device({ name: `midiC${card.number}D${number}`, class: sound_class, parent: card.device });
		card.devices.push(this);
	}

	public register(): void {
		snd_register_device(SoundDeviceType.RawMidi, this.card, this.number, this.ops as FileOperations, this.device);
		this.card.proc_root.children.set(
			'midi' + this.number,
			snd_info_file(() => this.show_info())
		);
	}

	public disconnect(): void {
		for (const substream of Object.values(this.streams).flat()) substream.disconnect();
		snd_unregister_device(this.device);
		this.open_wait.wake_up();
		this.sleep.wake_up();
	}

	/** Find a substream to open, i.e. `assign_substream` @returns nothing if they are all in use */
	protected assign_substream(stream: SndRawmidiStream, subdevice: number | undefined, append: boolean): RawMidiSubstream | undefined {
		const substreams = this.streams[stream];
		if (!substreams.length) throw withErrno('ENXIO');
		if (subdevice === undefined) return substreams.find(substream => substream.available(append));
		if (!substreams[subdevice]) throw withErrno('ENODEV');
		return substreams[subdevice].available(append) ? substreams[subdevice] : undefined;
	}

	/** Find what a file needs @returns nothing if some of it is in use */
	protected assign(file: DeviceFile, subdevice: number | undefined): RawMidiSubstream[] | undefined {
		const wanted: SndRawmidiStream[] = [];
		const wants = (stream: SndRawmidiStream, excluded: number): boolean =>
			file.shared ? this.streams[stream].length > 0 : (file.flags & (O_WRONLY | O_RDWR)) != excluded;

		if (wants(SndRawmidiStream.Input, O_WRONLY)) wanted.push(SndRawmidiStream.Input);
		if (wants(SndRawmidiStream.Output, 0)) wanted.push(SndRawmidiStream.Output);

		const substreams = wanted.map(stream => this.assign_substream(stream, subdevice, !!(file.flags & O_APPEND)));
		return substreams.every(substream => substream !== undefined) ? substreams : undefined;
	}

	protected async open(file: DeviceFile<RawMidiFile>): Promise<void> {
		if (file.flags & O_APPEND && !(file.flags & O_NONBLOCK)) throw withErrno('EINVAL');

		const process = current;
		const subdevice = snd_ctl_get_preferred_subdevice(this.card, 'rawmidi');

		let substreams = this.assign(file, subdevice);
		while (!substreams) {
			if (file.shared || file.flags & O_NONBLOCK) throw withErrno('EBUSY');
			await wait_event(this.open_wait, () => this.card.shutdown || !!this.assign(file, subdevice), process);
			if (this.card.shutdown) throw withErrno('ENODEV');
			substreams = this.assign(file, subdevice);
		}

		const append = !!(file.flags & O_APPEND);
		const results = await Promise.allSettled(substreams.map(substream => substream.open(append, process?.pid)));
		const opened = substreams.filter((_, index) => results[index].status == 'fulfilled');

		try {
			for (const result of results) if (result.status == 'rejected') throw result.reason;
			this.card.file_add(file);
		} catch (error) {
			await Promise.all(opened.map(substream => substream.close()));
			throw error;
		}

		file.private_data = {
			input: substreams.find(({ stream }) => stream == SndRawmidiStream.Input),
			output: substreams.find(({ stream }) => stream == SndRawmidiStream.Output),
			user_pversion: 0,
		};
	}

	protected async release(file: DeviceFile<RawMidiFile>): Promise<void> {
		const { input, output } = file.private_data;
		try {
			await Promise.all([input?.close(), output?.close()]);
		} finally {
			this.card.file_remove(file);
		}
	}

	protected read({ private_data: { input } }: DeviceFile<RawMidiFile>, buffer: Uint8Array): number {
		if (!input) throw withErrno('EIO');
		input.trigger(true);
		if (!input.runtime?.ready) throw withErrno('EAGAIN');

		const data = input.read(buffer.byteLength);
		buffer.set(data);
		return data.byteLength;
	}

	protected write(file: DeviceFile<RawMidiFile>, buffer: Uint8Array, nowait: boolean): number | Promise<number> {
		const { output } = file.private_data;
		if (!output?.runtime) throw withErrno('EIO');
		if (output.append && buffer.byteLength > output.runtime.buffer_size) throw withErrno('EIO');

		if (output.can_write(buffer.byteLength)) return output.write(buffer);
		if (file.flags & O_NONBLOCK) throw withErrno('EAGAIN');
		if (nowait) throw withErrno('ENOTSUP');

		const ready = (): boolean => output.disconnected || output.can_write(buffer.byteLength);
		return wait_event(this.sleep, ready).then(() => output.write(buffer));
	}

	protected poll({ private_data: { input, output } }: DeviceFile<RawMidiFile>): number {
		input?.trigger(true);
		return (input?.runtime?.ready ? EPOLLIN : 0) | (output?.runtime?.ready ? EPOLLOUT : 0);
	}

	/** The substream of a file an ioctl is about @throws EINVAL if the file doesn't have it open */
	protected static substream_of({ private_data }: DeviceFile<RawMidiFile>, stream: number): RawMidiSubstream {
		const substream =
			stream == (SndRawmidiStream.Input as number)
				? private_data.input
				: stream == (SndRawmidiStream.Output as number)
					? private_data.output
					: undefined;
		if (!substream) throw withErrno('EINVAL');
		return substream;
	}

	protected readonly ops: FileOperations<RawMidiFile> = {
		open: file => this.open(file),
		release: file => this.release(file),
		read: (file, buffer) => this.read(file, buffer),
		write: (file, buffer, offset, nowait) => this.write(file, buffer, nowait),
		poll: file => this.poll(file),
		poll_wait: () => this.sleep,
		ioctl: {
			[SNDRV_RAWMIDI_IOCTL_PVERSION]: () => SNDRV_RAWMIDI_VERSION,
			[SNDRV_RAWMIDI_IOCTL_INFO]($, { private_data: { input, output } }, { stream }: SndRawmidiInfo) {
				const substream = [output, input][stream];
				if (stream != 0 && stream != 1) throw withErrno('EINVAL');
				if (!substream) throw withErrno('ENODEV');
				return substream.info();
			},
			[SNDRV_RAWMIDI_IOCTL_USER_PVERSION]: ($, { private_data }, version: number) => void (private_data.user_pversion = version),
			[SNDRV_RAWMIDI_IOCTL_PARAMS]({ nowait }, file, params: SndRawmidiParams) {
				const substream = RawMidi.substream_of(file, params.stream);
				if (substream.stream == SndRawmidiStream.Output) {
					if (nowait && substream.runtime?.queued) throw withErrno('ENOTSUP');
					return substream.output_params(params);
				}
				substream.input_params(params, file.private_data.user_pversion < SNDRV_PROTOCOL_VERSION(2, 0, 2) ? 0 : params.mode);
			},
			[SNDRV_RAWMIDI_IOCTL_STATUS]: ($, file, { stream }: SndRawmidiStatus) => RawMidi.substream_of(file, stream).status(),
			[SNDRV_RAWMIDI_IOCTL_DROP]($, file, stream: number) {
				if (stream != (SndRawmidiStream.Output as number)) throw withErrno('EINVAL');
				RawMidi.substream_of(file, stream).drop();
			},
			[SNDRV_RAWMIDI_IOCTL_DRAIN]: ({ nowait }, file, stream: number) => RawMidi.substream_of(file, stream).drain(nowait),
		},
	};

	/** `/proc/asound/card<n>/midi<n>`, i.e. `snd_rawmidi_proc_info_read` */
	protected show_info(): string {
		let text = this.name + '\n\n';

		for (const { runtime, number, bytes, pid } of this.streams[SndRawmidiStream.Output]) {
			text += `Output ${number}\n  Tx bytes     : ${bytes}\n`;
			if (!runtime) continue;
			text += `  Owner PID    : ${pid ?? 0}\n  Mode         : native\n`;
			text += `  Buffer size  : ${runtime.buffer_size}\n  Avail        : ${runtime.avail}\n`;
		}

		for (const { runtime, number, bytes, pid } of this.streams[SndRawmidiStream.Input]) {
			text += `Input ${number}\n  Rx bytes     : ${bytes}\n`;
			if (!runtime) continue;
			text += `  Owner PID    : ${pid ?? 0}\n`;
			text += `  Buffer size  : ${runtime.buffer_size}\n  Avail        : ${runtime.avail}\n  Overruns     : ${runtime.xruns}\n`;
		}

		return text;
	}
}

export function snd_rawmidi_search(card: SoundCard, number: number): RawMidi | undefined {
	return card.devices.find((device): device is RawMidi => device instanceof RawMidi && device.number == number);
}

snd_ctl_register_ioctl({
	[SNDRV_CTL_IOCTL_RAWMIDI_NEXT_DEVICE]({ card }: ControlFile, previous: number) {
		for (let number = Math.max(previous + 1, 0); number < SNDRV_RAWMIDI_DEVICES; number++) {
			if (snd_rawmidi_search(card, number)) return number;
		}
		return -1;
	},
	[SNDRV_CTL_IOCTL_RAWMIDI_INFO]({ card }: ControlFile, { device, stream, subdevice }: SndRawmidiInfo) {
		const rawmidi = snd_rawmidi_search(card, device);
		if (!rawmidi) throw withErrno('ENXIO');
		if (stream != 0 && stream != 1) throw withErrno('EINVAL');

		const substreams = rawmidi.streams[stream as SndRawmidiStream];
		if (!substreams.length) throw withErrno('ENOENT');
		if (!substreams[subdevice]) throw withErrno('ENXIO');
		return substreams[subdevice].info();
	},
	[SNDRV_CTL_IOCTL_RAWMIDI_PREFER_SUBDEVICE]({ preferred_subdevice }: ControlFile, subdevice: number) {
		preferred_subdevice.rawmidi = subdevice;
	},
});
