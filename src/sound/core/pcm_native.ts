// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What programs do with PCM substreams.
 * @see `<linux>/sound/core/pcm_native.c`
 */
import { O_NONBLOCK } from '@zenfs/core/constants';
import type {
	SndPcmChannelInfo,
	SndPcmChannelTransfer,
	SndPcmHwParams,
	SndPcmInfo,
	SndPcmStatus,
	SndPcmSwParams,
	SndPcmSyncPtr,
	SndPcmTransfer,
} from '@zenfs/linux/uapi/asound';
import {
	SndPcmAccess,
	SndPcmAudioTstampType,
	SndPcmClass,
	SndPcmHwParam,
	SndPcmInfoFlag,
	SndPcmIoctl,
	SndPcmMmapOffset,
	SndPcmState,
	SndPcmStream,
	SndPcmSyncPtrFlag,
	SndPcmTstampMode,
	SndPcmTstampType,
	SNDRV_PCM_VERSION,
	SNDRV_PROTOCOL_VERSION,
} from '@zenfs/linux/uapi/asound';
import { withErrno } from 'kerium';
import type { DeviceFile, DeviceIoctl, DeviceIoctlContext, DeviceMapping, FileOperations } from '../../fs/devtmpfs.js';
import { EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLOUT } from '../../fs/devtmpfs.js';
import { DeviceHandle, fget } from '../../fs/file.js';
import type { Process } from '../../process.js';
import { timespec_of } from '../../timer.js';
import { interruptible, wait_event_any } from '../../wait.js';
import type { Pcm } from './pcm.js';
import { PcmRuntime } from './pcm_lib.js';
import { snd_pcm_format_set_silence } from './pcm_misc.js';
import { fixup_params, PcmHwParams } from './pcm_params.js';

export enum PcmTrigger {
	Stop = 0,
	Start = 1,
	PausePush = 3,
	PauseRelease = 4,
}

/** What a driver does for a stream, i.e. `struct snd_pcm_ops` */
export interface PcmOps {
	/** This has to set `runtime.hw`, and can add constraints */
	open(substream: PcmSubstream): void | Promise<void>;
	/** Called once for each `open` that worked. The substream can be disconnected by then. */
	close(substream: PcmSubstream): void | Promise<void>;
	/** Get ready for the configuration that the runtime has now. If this fails or is interrupted, `hw_free` is called. */
	hw_params?(substream: PcmSubstream): void | Promise<void>;
	/** This can be called more than once for each `hw_params` */
	hw_free?(substream: PcmSubstream): void;
	/** Go back to the start of the buffer */
	prepare(substream: PcmSubstream): void;
	/** Start or stop going through `runtime.dma_area`, which can be a different one each time it is started */
	trigger(substream: PcmSubstream, command: PcmTrigger): void;
	/** @returns how many frames the device went through since it was prepared */
	pointer(substream: PcmSubstream): number;
	/** Called when `runtime.limit` may have changed */
	ack?(substream: PcmSubstream): void;
	/** @returns how many frames are between the pointer and what can be heard right now */
	delay?(substream: PcmSubstream): number;
	/** Whether the device can't go on until something else happens, so that waiting for it isn't given up on */
	stalled?(substream: PcmSubstream): boolean;
}

/** Something that is done to every linked substream, i.e. `struct action_ops` */
interface Action {
	/** @throws if it can't be done, before anything is */
	check(substream: PcmSubstream): void;
	run(substream: PcmSubstream): void;
	undo?(substream: PcmSubstream): void;
	done(substream: PcmSubstream): void;
}

/** Copies between the buffer and a program, whose frames start at `offset` */
type CopyFrames = (area_start: number, offset: number, frames: number) => void;

/** How to wait during a transfer */
interface TransferOptions {
	/** Whether the caller can't wait at all, no matter what the file was opened with */
	nowait: boolean;
	process?: Process;
}

const start_action: Action = {
	check({ open_runtime: runtime, configuring, stream }) {
		if (runtime.state != SndPcmState.PREPARED || configuring) throw withErrno('EBADFD');
		if (stream == SndPcmStream.Playback && runtime.hw_avail <= 0) throw withErrno('EPIPE');
	},
	run: substream => substream.trigger(PcmTrigger.Start),
	undo: substream => substream.trigger(PcmTrigger.Stop),
	done: substream => substream.started(SndPcmState.RUNNING),
};

function stop_action(state: SndPcmState): Action {
	return {
		check({ open_runtime: runtime }) {
			if (runtime.state == SndPcmState.OPEN) throw withErrno('EBADFD');
		},
		run(substream) {
			if (substream.open_runtime.running) substream.trigger(PcmTrigger.Stop);
		},
		done: substream => substream.stopped(state),
	};
}

function pause_action(push: boolean): Action {
	const command = push ? PcmTrigger.PausePush : PcmTrigger.PauseRelease;
	const opposite = push ? PcmTrigger.PauseRelease : PcmTrigger.PausePush;

	return {
		check({ open_runtime: runtime }) {
			if (!(runtime.info & SndPcmInfoFlag.Pause)) throw withErrno('ENOSYS');
			if (runtime.state != (push ? SndPcmState.RUNNING : SndPcmState.PAUSED)) throw withErrno('EBADFD');
		},
		run: substream => substream.trigger(command),
		undo: substream => substream.trigger(opposite),
		done: substream => substream.stopped(push ? SndPcmState.PAUSED : SndPcmState.RUNNING),
	};
}

const reset_action: Action = {
	check({ open_runtime: { state } }) {
		if (![SndPcmState.RUNNING, SndPcmState.PREPARED, SndPcmState.PAUSED].includes(state)) throw withErrno('EBADFD');
	},
	run: substream => substream.reset_pointers(),
	done({ open_runtime: runtime }) {
		runtime.appl_ptr = runtime.hw_ptr;
		runtime.play_silence();
	},
};

const prepare_action: Action = {
	check({ open_runtime: { state, running }, transfers }) {
		if (state == SndPcmState.OPEN || state == SndPcmState.DISCONNECTED) throw withErrno('EBADFD');
		if (running || transfers) throw withErrno('EBUSY');
	},
	run(substream) {
		substream.ops.prepare(substream);
		substream.open_runtime.reset();
	},
	done({ open_runtime: runtime }) {
		runtime.appl_ptr = runtime.hw_ptr;
		runtime.state = SndPcmState.PREPARED;
	},
};

const drain_action: Action = {
	check({ open_runtime: { state } }) {
		if (state == SndPcmState.OPEN || state == SndPcmState.DISCONNECTED) throw withErrno('EBADFD');
	},
	run(substream) {
		const runtime = substream.open_runtime;

		if (substream.stream == SndPcmStream.Capture) {
			if (runtime.state != SndPcmState.RUNNING) return;
			substream.trigger(PcmTrigger.Stop);
			substream.stopped(runtime.avail ? SndPcmState.DRAINING : SndPcmState.SETUP);
			return;
		}

		switch (runtime.state) {
			case SndPcmState.PREPARED:
				if (runtime.avail >= runtime.buffer_size) {
					runtime.state = SndPcmState.SETUP;
					return;
				}
				substream.trigger(PcmTrigger.Start);
				substream.started(SndPcmState.DRAINING);
				return;
			case SndPcmState.RUNNING:
				runtime.state = SndPcmState.DRAINING;
				substream.ops.ack?.(substream);
				return;
			case SndPcmState.XRUN:
				runtime.state = SndPcmState.SETUP;
		}
	},
	done() {},
};

/** The least time to wait for a device to do something, in milliseconds */
const wait_timeout = 100;

/** One of the things a stream can play or record at once, i.e. `struct snd_pcm_substream` */
export class PcmSubstream {
	public runtime?: PcmRuntime;

	/** Every substream that starts and stops along with this one, which it is one of */
	public group: Set<PcmSubstream> = new Set([this]);

	/** Which process opened it */
	public pid?: number;

	public use_count: number = 0;

	/** Set while the driver has it open */
	protected opened: boolean = false;

	/** Whether transfers don't wait, which changes when it is prepared */
	protected nonblock: boolean = false;

	/** Set while the driver is getting ready for a configuration */
	public configuring: boolean = false;

	/** How many transfers are going on. The buffer has to stay the same during those. */
	public transfers: number = 0;

	public constructor(
		public readonly pcm: Pcm,
		public readonly stream: SndPcmStream,
		public readonly number: number,
		public readonly ops: PcmOps
	) {}

	public get name(): string {
		return `subdevice #${this.number}`;
	}

	/** The runtime of a substream that is known to be open */
	public get open_runtime(): PcmRuntime {
		if (!this.runtime) throw withErrno('ENXIO');
		return this.runtime;
	}

	public async open(flags: number, process?: Process): Promise<void> {
		const runtime = new PcmRuntime(this.stream);
		this.runtime = runtime;
		this.use_count = 1;
		this.nonblock = !!(flags & O_NONBLOCK);
		this.pid = process?.pid;

		try {
			await this.ops.open(this);
			this.opened = true;
			this.complete_constraints(runtime);
		} catch (error) {
			await this.close();
			throw error;
		}
	}

	/** Add what the driver said to the constraints, i.e. `snd_pcm_hw_constraints_complete` */
	protected complete_constraints({ hw, constraints }: PcmRuntime): void {
		if (!hw) throw withErrno('EINVAL', 'The driver did not say what the hardware can do');
		const mmap = !!(hw.info & SndPcmInfoFlag.Mmap);

		const accesses: SndPcmAccess[] = [];
		if (hw.info & SndPcmInfoFlag.Interleaved) {
			accesses.push(SndPcmAccess.RW_INTERLEAVED);
			if (mmap) accesses.push(SndPcmAccess.MMAP_INTERLEAVED);
		}
		if (hw.info & SndPcmInfoFlag.Noninterleaved) {
			accesses.push(SndPcmAccess.RW_NONINTERLEAVED);
			if (mmap) accesses.push(SndPcmAccess.MMAP_NONINTERLEAVED);
		}

		constraints.mask(SndPcmHwParam.Access, accesses);
		constraints.mask(SndPcmHwParam.Format, hw.formats);
		constraints.subformats();
		constraints.minmax(SndPcmHwParam.Channels, hw.channels_min, hw.channels_max);
		constraints.minmax(SndPcmHwParam.Rate, hw.rate_min, hw.rate_max);
		constraints.minmax(SndPcmHwParam.PeriodBytes, hw.period_bytes_min, hw.period_bytes_max);
		constraints.minmax(SndPcmHwParam.Periods, hw.periods_min, hw.periods_max);
		constraints.minmax(SndPcmHwParam.BufferBytes, hw.period_bytes_min, hw.buffer_bytes_max);
		if (hw.rates) constraints.list(SndPcmHwParam.Rate, hw.rates);
		constraints.integer(SndPcmHwParam.PeriodSize);
	}

	/** Let go of the substream, i.e. `snd_pcm_release_substream` */
	public async close(): Promise<void> {
		if (--this.use_count > 0) return;

		try {
			if (this.group.size > 1) this.unlink();

			const { state } = this.open_runtime;
			if (state != SndPcmState.OPEN && state != SndPcmState.DISCONNECTED) this.drop();
			if (state != SndPcmState.OPEN) this.ops.hw_free?.(this);

			if (this.opened) await this.ops.close(this);
		} finally {
			this.opened = false;
			this.runtime = undefined;
			this.pid = undefined;
			this.pcm.open_wait.wake_up();
		}
	}

	/** The device is gone, so nothing goes through anymore */
	public disconnect(): void {
		const { runtime } = this;
		if (!runtime) return;
		if (runtime.running) this.trigger(PcmTrigger.Stop);
		runtime.state = SndPcmState.DISCONNECTED;
		runtime.sleep.wake_up();
	}

	public trigger(command: PcmTrigger): void {
		this.ops.trigger(this, command);
	}

	/** Do something to every linked substream, or none of them, i.e. `snd_pcm_action` */
	protected act(action: Action): void {
		const substreams = [...this.group];
		for (const substream of substreams) action.check(substream);

		for (const [i, substream] of substreams.entries()) {
			try {
				action.run(substream);
			} catch (error) {
				for (const affected of substreams.slice(0, i + 1)) action.undo?.(affected);
				throw error;
			}
		}

		for (const substream of substreams) action.done(substream);
	}

	/** Note that the device started */
	public started(state: SndPcmState): void {
		const runtime = this.open_runtime;
		runtime.trigger_tstamp = runtime.now();
		runtime.state = state;
		this.ops.ack?.(this);
		runtime.play_silence();
	}

	/** Note that the device stopped, or that it was paused or resumed */
	public stopped(state: SndPcmState): void {
		const runtime = this.open_runtime;
		if (runtime.state != state) runtime.trigger_tstamp = runtime.now();
		runtime.state = state;
		runtime.sleep.wake_up();
	}

	public start(): void {
		this.act(start_action);
	}

	/** Stop every linked substream, i.e. `snd_pcm_stop` */
	public stop(state: SndPcmState): void {
		this.act(stop_action(state));
	}

	/** Stop because the program or the device didn't keep up, i.e. `__snd_pcm_xrun` */
	public xrun(): void {
		this.open_runtime.update_tstamps();
		this.stop(SndPcmState.XRUN);
	}

	public pause(push: boolean): void {
		this.act(pause_action(push));
	}

	/** Look at where the device is, i.e. `snd_pcm_update_hw_ptr`. This can stop the substream. */
	public update_hw_ptr(): void {
		const runtime = this.open_runtime;
		const hw_ptr = runtime.advance(runtime.hw_ptr_base, this.ops.pointer(this));

		if (hw_ptr != runtime.hw_ptr) {
			runtime.play_silence(hw_ptr);
			runtime.hw_ptr = hw_ptr;
		}

		runtime.update_tstamps();
		this.update_state();
	}

	/** Stop if the substream ran under or over or is done draining, and wake up whoever waits, i.e. `snd_pcm_update_state` */
	protected update_state(): void {
		const runtime = this.open_runtime;
		const { avail } = runtime;
		runtime.avail_max = Math.max(runtime.avail_max, avail);

		if (runtime.state == SndPcmState.DRAINING) {
			if (avail >= runtime.buffer_size) this.drain_done();
		} else if (avail >= runtime.stop_threshold) this.xrun();

		runtime.sleep.wake_up();
	}

	/** Only this substream is done, no matter what it is linked with */
	protected drain_done(): void {
		const action = stop_action(SndPcmState.SETUP);
		action.run(this);
		action.done(this);
	}

	/** For drivers to call when the device went through a period, or got to the limit, i.e. `snd_pcm_period_elapsed` */
	public period_elapsed(): void {
		if (this.runtime?.running) this.update_hw_ptr();
	}

	/** Start over from where the device is, i.e. `snd_pcm_do_reset` */
	public reset_pointers(): void {
		const runtime = this.open_runtime;
		if (runtime.running) this.update_hw_ptr();
		const elapsed = runtime.advance(runtime.hw_ptr, -runtime.hw_ptr_base);
		runtime.hw_ptr %= runtime.buffer_size;
		runtime.hw_ptr_base = runtime.advance(runtime.hw_ptr, -elapsed);
		runtime.restart_silence();
	}

	/** @throws EBUSY while the buffer is being replaced */
	protected assert_configured(): PcmRuntime {
		if (this.configuring) throw withErrno('EBUSY');
		return this.open_runtime;
	}

	/** @throws EBADFD unless it can be given another configuration, which can't be done while it is running or mapped */
	protected assert_configurable(check_mmap: boolean): PcmRuntime {
		if (this.configuring || this.transfers) throw withErrno('EBUSY');
		const runtime = this.open_runtime;
		if (runtime.state > SndPcmState.PREPARED || (check_mmap && runtime.mapped)) throw withErrno('EBADFD');
		return runtime;
	}

	/** Remove what isn't possible from a set of configurations, i.e. `snd_pcm_hw_refine_user` */
	public hw_refine(source: SndPcmHwParams): SndPcmHwParams {
		const { constraints, hw } = this.assert_configurable(false);
		const params = new PcmHwParams(source);
		constraints.refine(params);
		fixup_params(params, hw!.info);
		return params.to_struct();
	}

	/** Choose one of a set of configurations and use it, i.e. `snd_pcm_hw_params` */
	public async hw_params(source: SndPcmHwParams, process?: Process): Promise<SndPcmHwParams> {
		const runtime = this.assert_configurable(true);
		const params = new PcmHwParams(source);
		this.configuring = true;

		try {
			params.rmask = ~0;
			runtime.constraints.refine(params);
			runtime.constraints.choose(params);
			fixup_params(params, runtime.hw!.info);

			this.ops.hw_free?.(this);
			runtime.state = SndPcmState.OPEN;
			runtime.configure(params);
			await interruptible(Promise.resolve(this.ops.hw_params?.(this)), process);

			// The type doesn't know that this can change while waiting
			if ((runtime.state as SndPcmState) == SndPcmState.DISCONNECTED) throw withErrno('ENODEV');
			runtime.state = SndPcmState.SETUP;
		} catch (error) {
			if (runtime.state != SndPcmState.DISCONNECTED) runtime.state = SndPcmState.OPEN;
			this.ops.hw_free?.(this);
			throw error;
		} finally {
			this.configuring = false;
		}

		return params.to_struct();
	}

	public hw_free(): void {
		const runtime = this.assert_configurable(true);
		if (runtime.state == SndPcmState.OPEN) throw withErrno('EBADFD');
		this.ops.hw_free?.(this);
		runtime.state = SndPcmState.OPEN;
	}

	/** Change when the substream starts and stops, i.e. `snd_pcm_sw_params` */
	public sw_params(params: SndPcmSwParams): SndPcmSwParams {
		const runtime = this.open_runtime;
		if (runtime.state == SndPcmState.OPEN) throw withErrno('EBADFD');

		const { tstamp_mode, tstamp_type, proto, avail_min, silence_size, silence_threshold } = params;
		const has_type = proto >= SNDRV_PROTOCOL_VERSION(2, 0, 12);
		if (!(tstamp_mode in SndPcmTstampMode) || (has_type && !(tstamp_type in SndPcmTstampType)) || !avail_min) throw withErrno('EINVAL');

		if (silence_size >= runtime.boundary) {
			if (silence_threshold) throw withErrno('EINVAL');
		} else if (silence_size > silence_threshold || silence_threshold > runtime.buffer_size) throw withErrno('EINVAL');

		runtime.tstamp_mode = tstamp_mode;
		if (has_type) runtime.tstamp_type = tstamp_type;
		runtime.period_step = params.period_step;
		runtime.avail_min = avail_min;
		runtime.start_threshold = params.start_threshold;
		runtime.stop_threshold = params.stop_threshold;
		runtime.silence_threshold = silence_threshold;
		runtime.silence_size = silence_size;
		params.boundary = runtime.boundary;
		this.ops.ack?.(this);

		if (!runtime.running) return params;
		runtime.play_silence();
		this.update_state();
		this.assert_not_xrun();
		return params;
	}

	/** @throws EPIPE if the substream ran under or over just now */
	protected assert_not_xrun(): void {
		if (this.open_runtime.state == SndPcmState.XRUN) throw withErrno('EPIPE');
	}

	public prepare(flags: number): void {
		const runtime = this.assert_configured();
		if (runtime.state == SndPcmState.PAUSED) this.stop(SndPcmState.SETUP);
		this.act(prepare_action);
		this.nonblock = !!(flags & O_NONBLOCK);
	}

	public reset(): void {
		this.assert_configured();
		this.act(reset_action);
		for (const substream of this.group) substream.ops.ack?.(substream);
	}

	public drop(): void {
		const { state } = this.open_runtime;
		if (state == SndPcmState.OPEN || state == SndPcmState.DISCONNECTED) throw withErrno('EBADFD');
		this.stop(SndPcmState.SETUP);
	}

	/** Find out where the device is, i.e. `do_pcm_hwsync` @throws EPIPE if it ran under or over */
	public hwsync(): void {
		const runtime = this.assert_configured();
		if (runtime.running) {
			this.update_hw_ptr();
			this.assert_not_xrun();
			return;
		}
		runtime.assert_accessible();
	}

	/** Play what is left, or stop recording and leave what is there to read, i.e. `snd_pcm_drain` */
	public drain(flags: number, { nowait, process }: TransferOptions): void | Promise<void> {
		const runtime = this.open_runtime;
		if (runtime.state == SndPcmState.OPEN) throw withErrno('EBADFD');
		const nonblock = !!(flags & O_NONBLOCK);
		if (nowait && !nonblock && this.stream == SndPcmStream.Playback && runtime.hw_avail > 0) throw withErrno('ENOTSUP');

		if (runtime.state == SndPcmState.PAUSED) this.pause(false);
		for (const substream of this.group) if (substream.runtime?.running) substream.update_hw_ptr();

		this.act(drain_action);
		if (nonblock) throw withErrno('EAGAIN');
		if (this.draining()) return this.wait_drained(process);
	}

	/** Find a linked substream that isn't done draining */
	protected draining(): PcmSubstream | undefined {
		return [...this.group].find(({ stream, runtime }) => stream == SndPcmStream.Playback && runtime?.state == SndPcmState.DRAINING);
	}

	protected async wait_drained(process?: Process): Promise<void> {
		for (let substream = this.draining(); substream; substream = this.draining()) {
			const runtime = substream.open_runtime;
			if (await substream.wait_while(() => runtime.state == SndPcmState.DRAINING, process)) continue;
			this.stop(SndPcmState.SETUP);
			throw withErrno('EIO');
		}
		if (this.open_runtime.state == SndPcmState.DISCONNECTED) throw withErrno('ENODEV');
	}

	/** Sleep until something is no longer the case @returns false if the device stopped making progress first */
	protected async wait_while(condition: () => boolean, process?: Process): Promise<boolean> {
		const runtime = this.open_runtime;
		const timeout = Math.max(wait_timeout, (runtime.buffer_size * 1100) / runtime.rate);

		while (true) {
			const { hw_ptr } = runtime;
			if (await wait_event_any([runtime.sleep], () => !condition(), process, timeout)) return true;
			this.period_elapsed();
			if (runtime.hw_ptr != hw_ptr || runtime.state == SndPcmState.PAUSED || this.ops.stalled?.(this)) continue;
			return !condition();
		}
	}

	/** Move the program's pointer, i.e. `pcm_lib_apply_appl_ptr` */
	protected set_appl_ptr(appl_ptr: number): void {
		const runtime = this.open_runtime;
		if (runtime.appl_ptr == appl_ptr) return;
		if (appl_ptr < 0 || appl_ptr >= runtime.boundary) throw withErrno('EINVAL');
		runtime.appl_ptr = appl_ptr;
		this.ops.ack?.(this);
	}

	/** Move the program's pointer as far back or forward as it can go @returns how many frames that was */
	public seek(frames: number, forward: boolean): number {
		if (!frames) return 0;
		this.hwsync();
		const runtime = this.open_runtime;
		const count = Math.min(frames, forward ? runtime.avail : runtime.hw_avail);
		if (count <= 0) return 0;
		this.set_appl_ptr(runtime.advance(runtime.appl_ptr, forward ? count : -count));
		return count;
	}

	/** Copy frames that are next to each other in the memory of a program, i.e. `snd_pcm_lib_write` and `snd_pcm_lib_read` */
	public transfer_interleaved({ frames, data }: SndPcmTransfer, options: TransferOptions): number | Promise<number> {
		const { access, channels, state } = this.assert_configured();
		if (state == SndPcmState.OPEN) throw withErrno('EBADFD');
		if (access != SndPcmAccess.RW_INTERLEAVED && channels > 1) throw withErrno('EINVAL');
		return this.transfer(frames, [data], options);
	}

	/** Copy frames that a program has a buffer for each channel of, i.e. `snd_pcm_lib_writev` and `snd_pcm_lib_readv` */
	public transfer_noninterleaved({ frames, channels: buffers }: SndPcmChannelTransfer, options: TransferOptions): number | Promise<number> {
		const { access, channels, state } = this.assert_configured();
		if (state == SndPcmState.OPEN) throw withErrno('EBADFD');
		if (access != SndPcmAccess.RW_NONINTERLEAVED) throw withErrno('EINVAL');
		if (buffers.length < channels) throw withErrno('EFAULT');
		return this.transfer(frames, buffers.slice(0, channels), options);
	}

	/** @param buffers where each area of the ring buffer is copied from or to */
	protected transfer(size: number, buffers: readonly (Uint8Array | undefined)[], options: TransferOptions): number | Promise<number> {
		const runtime = this.open_runtime;
		const playback = this.stream == SndPcmStream.Playback;
		if (!playback && buffers.every(buffer => !buffer)) throw withErrno('EINVAL');

		const copy: CopyFrames = (area_start, offset, frames) => {
			for (const [i, area] of runtime.areas(area_start, frames).entries()) {
				const buffer = buffers[i];
				if (!buffer) {
					if (playback) snd_pcm_format_set_silence(runtime.format, area);
					continue;
				}

				const start = (offset * area.byteLength) / frames;
				const part = buffer.subarray(start, start + area.byteLength);
				if (part.byteLength < area.byteLength) throw withErrno('EFAULT');
				if (playback) area.set(part);
				else part.set(area);
			}
		};

		return this.run_transfer(size, copy, options);
	}

	/** @returns how many frames were transferred. Anything that goes wrong after the first one ends the transfer early instead. */
	protected run_transfer(size: number, copy: CopyFrames, { nowait, process }: TransferOptions): number | Promise<number> {
		if (!size) return 0;
		const runtime = this.open_runtime;
		runtime.assert_accessible();
		if (runtime.state == SndPcmState.RUNNING) this.update_hw_ptr();

		const waits = !this.nonblock;
		if (nowait && waits && runtime.avail < size) throw withErrno('ENOTSUP');

		const capture = this.stream == SndPcmStream.Capture;
		if (capture && runtime.state == SndPcmState.PREPARED && size >= runtime.start_threshold) this.start();

		let count = 0;
		const copy_available = (): void => {
			runtime.assert_accessible();

			while (count < size && runtime.avail) {
				const start = runtime.appl_ptr % runtime.buffer_size;
				const frames = Math.min(size - count, runtime.avail, runtime.buffer_size - start);
				copy(start, count, frames);
				this.set_appl_ptr(runtime.advance(runtime.appl_ptr, frames));
				count += frames;
				if (!capture && runtime.state == SndPcmState.PREPARED && runtime.hw_avail >= runtime.start_threshold) this.start();
			}

			// There won't be any more
			if (capture && runtime.state == SndPcmState.DRAINING && !runtime.avail) this.drain_done();
		};

		const finish = (): number => {
			if (count && runtime.running) this.update_state();
			return count;
		};

		try {
			copy_available();
		} catch (error) {
			if (!count) throw error;
			return count;
		}

		if (count == size || (capture && runtime.state == SndPcmState.SETUP)) return finish();
		if (waits) return this.wait_transfer(size, () => count, copy_available, process).then(finish);
		if (!count) throw withErrno('EAGAIN');
		return finish();
	}

	/** Go on with a transfer whenever the device has made some progress */
	protected async wait_transfer(size: number, count: () => number, copy_available: () => void, process?: Process): Promise<void> {
		const runtime = this.open_runtime;
		const moving = (): boolean => [SndPcmState.PREPARED, SndPcmState.RUNNING, SndPcmState.PAUSED].includes(runtime.state);
		this.transfers++;

		try {
			while (count() < size) {
				const enough = Math.max(1, Math.min(size - count(), runtime.avail_min));
				if (!(await this.wait_while(() => moving() && runtime.avail < enough, process))) throw withErrno('EIO');
				if (this.stream == SndPcmStream.Playback && runtime.state == SndPcmState.DRAINING) throw withErrno('EPIPE');
				copy_available();
				if (runtime.state == SndPcmState.SETUP) return;
			}
		} catch (error) {
			if (!count()) throw error;
		} finally {
			this.transfers--;
		}
	}

	/** What `read` and `write` do, which only take whole frames */
	public transfer_bytes(data: Uint8Array, options: TransferOptions): number | Promise<number> {
		const { state, frame_size } = this.assert_configured();
		if (state == SndPcmState.OPEN || state == SndPcmState.DISCONNECTED) throw withErrno('EBADFD');
		if (data.byteLength % frame_size) throw withErrno('EINVAL');
		const count = this.transfer_interleaved({ frames: data.byteLength / frame_size, data }, options);
		return typeof count == 'number' ? count * frame_size : count.then(frames => frames * frame_size);
	}

	public poll(): number {
		const runtime = this.open_runtime;
		const capture = this.stream == SndPcmStream.Capture;
		const ready = capture ? EPOLLIN : EPOLLOUT;

		switch (runtime.state) {
			case SndPcmState.PREPARED:
			case SndPcmState.RUNNING:
			case SndPcmState.PAUSED:
				return runtime.avail >= runtime.avail_min ? ready : 0;
			case SndPcmState.DRAINING:
				if (!capture) return 0;
				return runtime.avail ? ready : ready | EPOLLERR;
			case SndPcmState.DISCONNECTED:
				return ready | EPOLLERR | EPOLLHUP;
			default:
				return ready | EPOLLERR;
		}
	}

	/**
	 * Use the memory of a program as the ring buffer, i.e. `snd_pcm_mmap`.
	 * Nothing else can be mapped, so programs use `SndPcmIoctl.SyncPtr` for the pointers.
	 */
	public mmap({ memory, offset, shared }: DeviceMapping): () => void {
		const runtime = this.assert_configured();
		if (runtime.state == SndPcmState.DISCONNECTED) throw withErrno('EBADFD');
		if (offset >= (SndPcmMmapOffset.StatusOld as number)) throw withErrno('ENXIO');

		if (runtime.state == SndPcmState.OPEN) throw withErrno('EBADFD');
		if (!(runtime.info & SndPcmInfoFlag.Mmap)) throw withErrno('ENXIO');
		if (runtime.access == SndPcmAccess.RW_INTERLEAVED || runtime.access == SndPcmAccess.RW_NONINTERLEAVED) throw withErrno('EINVAL');

		// The buffer can only be in one place, so it is all or nothing
		const size = runtime.dma_area.buffer.byteLength;
		if (runtime.mapped) throw withErrno('EBUSY');
		if (!shared || offset || memory.byteLength != size) throw withErrno('EINVAL');

		this.replace_buffer(memory.subarray(0, runtime.dma_area.byteLength));
		runtime.mapped = true;

		return () => {
			runtime.mapped = false;
			if (this.runtime === runtime) this.replace_buffer(runtime.make_buffer());
		};
	}

	/** Move the ring buffer while the device isn't using it */
	protected replace_buffer(area: Uint8Array): void {
		const runtime = this.open_runtime;
		const { running } = runtime;
		if (running) this.trigger(PcmTrigger.PausePush);
		area.set(runtime.dma_area);
		runtime.dma_area = area;
		if (running) this.trigger(PcmTrigger.PauseRelease);
	}

	/** Have another substream start and stop along with this one, i.e. `snd_pcm_link` */
	public link(other: PcmSubstream): void {
		if (other === this) throw withErrno('EINVAL');
		const { state } = this.open_runtime;
		if (state == SndPcmState.OPEN || state != other.open_runtime.state) throw withErrno('EBADFD');
		if (other.group.size > 1) throw withErrno('EALREADY');
		this.group.add(other);
		other.group = this.group;
	}

	public unlink(): void {
		if (this.group.size < 2) throw withErrno('EALREADY');
		for (const { runtime } of this.group) runtime?.sleep.wake_up();
		this.group.delete(this);
		this.group = new Set([this]);
	}

	public info(): Partial<Omit<SndPcmInfo, 'constructor'>> {
		const { pcm, stream } = this;
		const siblings = pcm.streams[stream];
		return {
			card: pcm.card.number,
			device: pcm.number,
			subdevice: this.number,
			stream,
			id: pcm.id,
			name: pcm.name,
			subname: this.name,
			dev_class: SndPcmClass.Generic,
			subdevices_count: siblings.length,
			subdevices_avail: siblings.filter(({ use_count }) => !use_count).length,
		};
	}

	/** How long it takes until what is written now can be heard, or how long ago what is read now was recorded, in frames */
	public delay(): number {
		const runtime = this.open_runtime;
		const waiting = this.stream == SndPcmStream.Playback ? runtime.hw_avail : runtime.avail;
		return waiting + (this.ops.delay?.(this) ?? 0);
	}

	/** @param requested the `audio_tstamp_data` of the program, if it can ask for a type of timestamp */
	public status(requested: number = 0): Partial<Omit<SndPcmStatus, 'constructor'>> {
		const runtime = this.open_runtime;
		if (runtime.state == SndPcmState.OPEN) return { state: runtime.state, audio_tstamp_data: requested };
		if (runtime.running) this.update_hw_ptr();

		const { state, running, appl_ptr, hw_ptr, avail, avail_max } = runtime;
		const enabled = runtime.tstamp_mode == SndPcmTstampMode.ENABLE;
		const trigger = timespec_of(runtime.trigger_tstamp);
		const now = timespec_of(!enabled ? 0 : running ? runtime.tstamp : runtime.now());
		const driver = timespec_of(enabled && running ? runtime.driver_tstamp : 0);
		const audio = timespec_of(enabled && running ? runtime.audio_tstamp : 0);
		runtime.avail_max = 0;

		// A report says that it is valid, and then which type it is
		const reports = enabled && running && (requested & 0xf) != (SndPcmAudioTstampType.Compat as number);
		const report = reports ? ((SndPcmAudioTstampType.Default << 1) | 1) << 16 : 0;

		return {
			state,
			trigger_tstamp_sec: trigger.sec,
			trigger_tstamp_nsec: trigger.nsec,
			tstamp_sec: now.sec,
			tstamp_nsec: now.nsec,
			appl_ptr,
			hw_ptr,
			delay: running ? this.delay() : 0,
			avail,
			avail_max,
			audio_tstamp_data: (requested & 0xffff) | report,
			audio_tstamp_sec: audio.sec,
			audio_tstamp_nsec: audio.nsec,
			driver_tstamp_sec: driver.sec,
			driver_tstamp_nsec: driver.nsec,
		};
	}

	/** Exchange pointers with a program, i.e. `snd_pcm_sync_ptr` */
	public sync_ptr({ flags, appl_ptr, avail_min }: SndPcmSyncPtr): Partial<Omit<SndPcmSyncPtr, 'constructor'>> {
		const runtime = this.open_runtime;
		if (flags & SndPcmSyncPtrFlag.Hwsync) this.hwsync();
		if (!(flags & SndPcmSyncPtrFlag.Appl)) this.set_appl_ptr(appl_ptr);
		if (!(flags & SndPcmSyncPtrFlag.AvailMin)) runtime.avail_min = avail_min;

		const tstamp = timespec_of(runtime.tstamp);
		const audio_tstamp = timespec_of(runtime.audio_tstamp);
		return {
			flags,
			state: runtime.state,
			hw_ptr: runtime.hw_ptr,
			tstamp_sec: tstamp.sec,
			tstamp_nsec: tstamp.nsec,
			audio_tstamp_sec: audio_tstamp.sec,
			audio_tstamp_nsec: audio_tstamp.nsec,
			appl_ptr: runtime.appl_ptr,
			avail_min: runtime.avail_min,
		};
	}

	/** Where the samples of a channel are in the ring buffer */
	public channel_info({ channel }: SndPcmChannelInfo): Partial<Omit<SndPcmChannelInfo, 'constructor'>> {
		const { state, channels, info, sample_size, frame_size, buffer_size, interleaved } = this.open_runtime;
		if (state == SndPcmState.OPEN) throw withErrno('EBADFD');
		if (channel >= channels) throw withErrno('EINVAL');
		if (!(info & SndPcmInfoFlag.Mmap)) return { channel, offset: -1 };

		const first = channel * sample_size * 8;
		return interleaved ? { channel, first, step: frame_size * 8 } : { channel, first: first * buffer_size, step: sample_size * 8 };
	}
}

/** What a file has open on a device, i.e. `struct snd_pcm_file` */
export interface PcmFile {
	substream: PcmSubstream;
	/** The newest version of the protocol the program knows */
	user_pversion: number;
}

/** Find the substream that a descriptor has open @throws EBADFD if it isn't one of a PCM device */
function substream_of_descriptor({ process }: DeviceIoctlContext, fd: number): PcmSubstream {
	if (!process?.context.descriptors.has(fd)) throw withErrno('EBADFD');
	const handle = fget(process.context, fd);
	if (!(handle instanceof DeviceHandle) || handle.file.ops.ioctl !== pcm_ioctls) throw withErrno('EBADFD');
	return (handle.file.private_data as PcmFile).substream;
}

/** An ioctl of a substream that isn't disconnected */
function pcm_ioctl<Argument>(
	run: (substream: PcmSubstream, argument: Argument, context: DeviceIoctlContext, file: DeviceFile<PcmFile>) => unknown
): DeviceIoctl<PcmFile> {
	return (context, file, argument: Argument) => {
		const { substream } = file.private_data;
		if (substream.open_runtime.state == SndPcmState.DISCONNECTED) throw withErrno('EBADFD');
		return run(substream, argument, context, file);
	};
}

/** Which way frames go is up to the stream and not the command */
const transfer_interleaved = pcm_ioctl((substream, transfer: SndPcmTransfer, context) => substream.transfer_interleaved(transfer, context));

const transfer_noninterleaved = pcm_ioctl((substream, transfer: SndPcmChannelTransfer, context) =>
	substream.transfer_noninterleaved(transfer, context)
);

const pcm_ioctls: Record<number, DeviceIoctl<PcmFile>> = {
	[SndPcmIoctl.ProtocolVersion]: pcm_ioctl(() => SNDRV_PCM_VERSION),
	[SndPcmIoctl.Info]: pcm_ioctl(substream => substream.info()),
	[SndPcmIoctl.Tstamp]: pcm_ioctl(() => {}),
	[SndPcmIoctl.TstampType]: pcm_ioctl(({ open_runtime }, type: number) => {
		if (!(type in SndPcmTstampType)) throw withErrno('EINVAL');
		open_runtime.tstamp_type = type;
	}),
	[SndPcmIoctl.UserProtocolVersion]: pcm_ioctl((_, version: number, $, file) => void (file.private_data.user_pversion = version)),
	[SndPcmIoctl.HwRefine]: pcm_ioctl((substream, params: SndPcmHwParams) => substream.hw_refine(params)),
	[SndPcmIoctl.HwParams]: pcm_ioctl((substream, params: SndPcmHwParams, { nowait, process }) => {
		if (nowait) throw withErrno('ENOTSUP');
		return substream.hw_params(params, process);
	}),
	[SndPcmIoctl.HwFree]: pcm_ioctl(substream => substream.hw_free()),
	[SndPcmIoctl.SwParams]: pcm_ioctl((substream, params: SndPcmSwParams) => substream.sw_params(params)),
	[SndPcmIoctl.Status]: pcm_ioctl(substream => substream.status()),
	[SndPcmIoctl.StatusExt]: pcm_ioctl((substream, { audio_tstamp_data }: SndPcmStatus) => substream.status(audio_tstamp_data)),
	[SndPcmIoctl.Delay]: pcm_ioctl(substream => {
		substream.hwsync();
		return substream.delay();
	}),
	[SndPcmIoctl.Hwsync]: pcm_ioctl(substream => substream.hwsync()),
	[SndPcmIoctl.SyncPtr]: pcm_ioctl((substream, sync: SndPcmSyncPtr) => substream.sync_ptr(sync)),
	[SndPcmIoctl.ChannelInfo]: pcm_ioctl((substream, info: SndPcmChannelInfo) => substream.channel_info(info)),
	[SndPcmIoctl.Prepare]: pcm_ioctl((substream, _, $, { flags }) => substream.prepare(flags)),
	[SndPcmIoctl.Reset]: pcm_ioctl(substream => substream.reset()),
	[SndPcmIoctl.Start]: pcm_ioctl(substream => substream.start()),
	[SndPcmIoctl.Drop]: pcm_ioctl(substream => substream.drop()),
	[SndPcmIoctl.Drain]: pcm_ioctl((substream, _, context, { flags }) => substream.drain(flags, context)),
	[SndPcmIoctl.Pause]: pcm_ioctl((substream, push: number) => substream.pause(!!push)),
	[SndPcmIoctl.Resume]: pcm_ioctl(() => {
		throw withErrno('EBADFD');
	}),
	[SndPcmIoctl.Xrun]: pcm_ioctl(substream => {
		const { state } = substream.open_runtime;
		if (state == SndPcmState.XRUN) return;
		if (state != SndPcmState.RUNNING) throw withErrno('EBADFD');
		substream.xrun();
	}),
	[SndPcmIoctl.Rewind]: pcm_ioctl((substream, frames: number) => substream.seek(frames, false)),
	[SndPcmIoctl.Forward]: pcm_ioctl((substream, frames: number) => substream.seek(frames, true)),
	[SndPcmIoctl.WriteiFrames]: transfer_interleaved,
	[SndPcmIoctl.ReadiFrames]: transfer_interleaved,
	[SndPcmIoctl.WritenFrames]: transfer_noninterleaved,
	[SndPcmIoctl.ReadnFrames]: transfer_noninterleaved,
	[SndPcmIoctl.Link]: pcm_ioctl((substream, fd: number, context) => substream.link(substream_of_descriptor(context, fd))),
	[SndPcmIoctl.Unlink]: pcm_ioctl(substream => substream.unlink()),
};

/** What files on a PCM device do once a substream is assigned to them, i.e. `snd_pcm_f_ops` */
export const pcm_file_ops: Omit<FileOperations<PcmFile>, 'open' | 'release'> = {
	stream: true,
	read(file, buffer, start, end, nowait, process) {
		const { substream } = file.private_data;
		if (substream.stream != SndPcmStream.Capture) throw withErrno('EINVAL');
		return substream.transfer_bytes(buffer, { nowait, process });
	},
	write(file, buffer, offset, nowait, process) {
		const { substream } = file.private_data;
		if (substream.stream != SndPcmStream.Playback) throw withErrno('EINVAL');
		return substream.transfer_bytes(buffer, { nowait, process });
	},
	// Transfers wait by themselves, since they can start the device or do part of what was asked for first
	read_ready: () => true,
	write_ready: () => true,
	poll: ({ private_data: { substream } }) => substream.poll(),
	poll_wait: ({ private_data: { substream } }) => substream.open_runtime.sleep,
	mmap: ({ private_data: { substream } }, area) => substream.mmap(area),
	ioctl: pcm_ioctls,
};
