// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What an open PCM substream is set up to do, and how far it is.
 * @see `<linux>/sound/core/pcm_lib.c`
 */
import { Clock } from '@zenfs/linux/uapi/abi';
import * as asound from '@zenfs/linux/uapi/asound';
import { withErrno } from 'kerium';
import { clock_now } from '../../timer.js';
import { WaitQueue } from '../../wait.js';
import { snd_pcm_format_physical_width, snd_pcm_format_set_silence } from './pcm_misc.js';
import type { PcmHwParams } from './pcm_params.js';
import { PcmHwConstraints } from './pcm_params.js';

/** What a driver says a substream can do, i.e. `struct snd_pcm_hardware`. Sizes are in bytes. */
export interface PcmHardware {
	/** `asound.PcmInfoFlag`s */
	info: number;
	formats: readonly asound.PcmFormat[];
	/** The rates there are, if only some between `rate_min` and `rate_max` are possible */
	rates?: readonly number[];
	rate_min: number;
	rate_max: number;
	channels_min: number;
	channels_max: number;
	buffer_bytes_max: number;
	period_bytes_min: number;
	period_bytes_max: number;
	periods_min: number;
	periods_max: number;
}

/** In bytes. Buffers take up whole pages, since those are what programs map. */
const page_size = 4096;

/**
 * An open substream's settings, ring buffer and pointers, i.e. `struct snd_pcm_runtime`.
 * Sizes, thresholds and pointers are in frames. Times are in milliseconds.
 */
export class PcmRuntime {
	public state: asound.PcmState = asound.PcmState.OPEN;

	/** Set by the driver when the substream is opened, along with any more constraints it has */
	public hw?: PcmHardware;
	public readonly constraints = new PcmHwConstraints();

	/** Where to wait for the state or the pointers to change */
	public readonly sleep = new WaitQueue();

	public info: number = 0;
	public access: asound.PcmAccess = asound.PcmAccess.MMAP_INTERLEAVED;
	public format: asound.PcmFormat = asound.PcmFormat.S8;
	public subformat: asound.PcmSubformat = asound.PcmSubformat.STD;
	public channels: number = 0;
	public rate: number = 0;
	public rate_num: number = 0;
	public rate_den: number = 0;
	public period_size: number = 0;
	public periods: number = 0;
	public buffer_size: number = 0;

	public tstamp_mode: asound.PcmTstampMode = asound.PcmTstampMode.NONE;
	public tstamp_type: asound.PcmTstampType = asound.PcmTstampType.GetTimeOfDay;
	public period_step: number = 1;
	public avail_min: number = 0;
	public start_threshold: number = 1;
	public stop_threshold: number = 0;
	public silence_threshold: number = 0;
	public silence_size: number = 0;

	/** Where the pointers start over. Linux makes this as big as a `long` can be, and this is as big as a `number` is exact. */
	public boundary: number = 0;

	/** The ring buffer, which is part of the memory of a program while that has it mapped */
	public dma_area: Uint8Array = new Uint8Array();
	public mapped: boolean = false;

	/** How far the program is */
	public appl_ptr: number = 0;
	/** How far the device was the last time anyone looked */
	public hw_ptr: number = 0;
	/** Where the device was when it was prepared */
	public hw_ptr_base: number = 0;

	/** The most frames that were available since the last time anyone asked */
	public avail_max: number = 0;

	protected silence_start: number = 0;
	protected silence_filled: number = 0;

	public trigger_tstamp: number = 0;
	public tstamp: number = 0;
	public driver_tstamp: number = 0;
	/** How long the device has been going for */
	public audio_tstamp: number = 0;

	public constructor(public readonly stream: asound.PcmStream) {}

	/** The time on the clock that the program chose, i.e. `snd_pcm_gettime` */
	public now(): number {
		return clock_now(this.tstamp_type == asound.PcmTstampType.GetTimeOfDay ? Clock.Realtime : Clock.Monotonic);
	}

	/** Whether the device is moving the hardware pointer, i.e. `snd_pcm_running` */
	public get running(): boolean {
		return this.state == asound.PcmState.RUNNING || (this.state == asound.PcmState.DRAINING && this.stream == asound.PcmStream.Playback);
	}

	/** How many frames can be written, or read for a capture. This is more than the buffer has after it ran under or over. */
	public get avail(): number {
		const { hw_ptr, appl_ptr, boundary } = this;
		const avail = hw_ptr - appl_ptr + (this.stream == asound.PcmStream.Playback ? this.buffer_size : 0);
		return avail < 0 ? avail + boundary : avail >= boundary ? avail - boundary : avail;
	}

	/** How many frames the device can go through before it runs under or over */
	public get hw_avail(): number {
		return this.buffer_size - this.avail;
	}

	/**
	 * How many frames after being prepared the device has to stop at, since there won't be any more for it.
	 * There isn't such a place when the program wants to go on after running under or over.
	 */
	public get limit(): number | undefined {
		if (this.state != asound.PcmState.DRAINING && this.stop_threshold > this.buffer_size) return;
		const elapsed = this.advance(this.hw_ptr, -this.hw_ptr_base);
		return Math.max(0, elapsed + this.hw_avail);
	}

	/** In bytes */
	public get sample_size(): number {
		return snd_pcm_format_physical_width(this.format)! / 8;
	}

	/** In bytes */
	public get frame_size(): number {
		return this.sample_size * this.channels;
	}

	public get interleaved(): boolean {
		return this.access == asound.PcmAccess.RW_INTERLEAVED || this.access == asound.PcmAccess.MMAP_INTERLEAVED;
	}

	/** Use a configuration, with a new buffer and the default software parameters */
	public configure(params: PcmHwParams): void {
		this.access = params.access;
		this.format = params.format;
		this.subformat = params.value(asound.PcmHwParam.Subformat);
		this.channels = params.value(asound.PcmHwParam.Channels);
		this.rate = params.value(asound.PcmHwParam.Rate);
		this.period_size = params.value(asound.PcmHwParam.PeriodSize);
		this.periods = params.value(asound.PcmHwParam.Periods);
		this.buffer_size = params.value(asound.PcmHwParam.BufferSize);
		this.info = params.info;
		this.rate_num = params.rate_num;
		this.rate_den = params.rate_den;

		this.tstamp_mode = asound.PcmTstampMode.NONE;
		this.period_step = 1;
		this.avail_min = this.period_size;
		this.start_threshold = 1;
		this.stop_threshold = this.buffer_size;
		this.silence_threshold = this.silence_size = 0;
		this.boundary = this.buffer_size;
		while (this.boundary * 2 <= Number.MAX_SAFE_INTEGER - this.buffer_size) this.boundary *= 2;

		this.dma_area = this.make_buffer();
	}

	/** @returns memory that other threads can use too, which is what the device can be on */
	public make_buffer(): Uint8Array {
		const size = this.buffer_size * this.frame_size;
		return new Uint8Array(new SharedArrayBuffer(Math.ceil(size / page_size) * page_size), 0, size);
	}

	/** Move a pointer, starting over at the boundary */
	public advance(pointer: number, frames: number): number {
		const moved = pointer + frames;
		return moved < 0 ? moved + this.boundary : moved >= this.boundary ? moved - this.boundary : moved;
	}

	/** Go back to the start of the buffer */
	public reset(): void {
		this.hw_ptr = this.hw_ptr_base = 0;
		this.restart_silence();
	}

	public restart_silence(): void {
		this.silence_start = this.hw_ptr;
		this.silence_filled = 0;
	}

	/** Get the parts of the buffer that some frames are in. Without interleaving, each channel has a part. */
	public areas(start: number, frames: number): Uint8Array[] {
		const { dma_area, sample_size, frame_size, buffer_size } = this;
		if (this.interleaved) return [dma_area.subarray(start * frame_size, (start + frames) * frame_size)];
		return Array.from({ length: this.channels }, (_, channel) => {
			const first = channel * buffer_size;
			return dma_area.subarray((first + start) * sample_size, (first + start + frames) * sample_size);
		});
	}

	/** Forget the silence that is between two places, since it was played or written over */
	protected consume_silence(from: number, to: number): void {
		const frames = this.advance(to, -from);
		if (!frames) return;
		this.silence_filled = Math.max(0, this.silence_filled - frames);
		this.silence_start = to;
	}

	/**
	 * Fill part of the buffer that the program hasn't with silence, i.e. `snd_pcm_playback_silence`.
	 * @param hw_ptr where the device is now, or nothing if it only just started
	 */
	public play_silence(hw_ptr?: number): void {
		if (this.stream != asound.PcmStream.Playback || !this.silence_size) return;
		let frames: number;

		if (this.silence_size < this.boundary) {
			this.consume_silence(this.silence_start, this.appl_ptr);
			const until_silence = this.advance(this.appl_ptr, -(hw_ptr ?? this.hw_ptr)) + this.silence_filled;
			frames = Math.min(this.silence_threshold - until_silence, this.silence_size);
		} else {
			if (hw_ptr === undefined) {
				const written = this.advance(this.appl_ptr, -this.hw_ptr);
				this.silence_filled = written > this.buffer_size ? 0 : written;
				this.silence_start = this.hw_ptr;
			} else this.consume_silence(this.hw_ptr, hw_ptr);

			frames = this.buffer_size - this.silence_filled;
		}

		while (frames > 0) {
			const start = (this.silence_start + this.silence_filled) % this.buffer_size;
			const count = Math.min(frames, this.buffer_size - start);
			for (const area of this.areas(start, count)) snd_pcm_format_set_silence(this.format, area);
			this.silence_filled += count;
			frames -= count;
		}
	}

	/** Note the time if the program wants to know when things happened */
	public update_tstamps(): void {
		if (this.tstamp_mode != asound.PcmTstampMode.ENABLE) return;
		this.driver_tstamp = this.now();
		const elapsed = (this.hw_ptr * 1000) / this.rate;
		if (elapsed == this.audio_tstamp) return;
		this.audio_tstamp = elapsed;
		this.tstamp = this.driver_tstamp;
	}

	/** @throws EPIPE, or whatever else the state means for a program that wants to move data */
	public assert_accessible(): void {
		switch (this.state) {
			case asound.PcmState.PREPARED:
			case asound.PcmState.RUNNING:
			case asound.PcmState.PAUSED:
				return;
			case asound.PcmState.DRAINING:
				if (this.stream == asound.PcmStream.Capture) return;
				break;
			case asound.PcmState.XRUN:
				throw withErrno('EPIPE');
			case asound.PcmState.SUSPENDED:
				throw withErrno('ESTRPIPE');
		}
		throw withErrno('EBADFD');
	}
}
