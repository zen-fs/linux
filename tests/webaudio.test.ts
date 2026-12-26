// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_APPEND, O_NONBLOCK, O_RDONLY, O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import {
	EPOLLERR,
	EPOLLHUP,
	EPOLLIN,
	EPOLLOUT,
	Pcm,
	PcmTrigger,
	request_microphone_access,
	Signal,
	snd,
	SoundCard,
	wait_for_device_probe,
	web_audio,
} from '@zenfs/linux';
import type { PcmOps } from '@zenfs/linux';
import { MapFlag } from '@zenfs/linux/uapi/abi';
import * as asound from '@zenfs/linux/uapi/asound';
import { gather_ioctl, ioctl_layout, scatter_ioctl } from '@zenfs/linux/uapi/ioctl';
import { Errno } from 'kerium';
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, suite, test } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { boot, make_memory, make_process, region_of, syscall } from './common.ts';
import { FakeAudio, quantum } from './fakes/webaudio.ts';
import type { Call } from './guest/wasm.ts';
import { assemble, run_program } from './guest/wasm.ts';

const { SndControlIoctl: Control, SndPcmIoctl: Ioctl, SndPcmState: State, SndPcmFormat: Format, SndPcmAccess: Access, SndPcmHwParam: Param } = asound;

const playback_path = '/dev/snd/pcmC0D0p',
	capture_path = '/dev/snd/pcmC0D0c',
	control_path = '/dev/snd/controlC0',
	request_path = '/sys/devices/platform/webaudio/request';

type Process = ReturnType<typeof make_process>;

const open = (proc: Process, path: string, flags: number = O_RDWR): Promise<number> => syscall(proc, 'open', path, flags, 0);
const ioctl = (proc: Process, fd: number, command: number, argument?: unknown): Promise<number> => syscall(proc, 'ioctl', fd, command, argument);

function answer<T>(proc: Process, command: number): T {
	const { answer } = ioctl_layout(command)!;
	return (answer as { decode(bytes: Uint8Array): T }).decode(region_of(proc));
}

/** Make an ioctl that has to work @returns what it answered with */
async function ask<T>(proc: Process, fd: number, command: number, argument?: unknown): Promise<T> {
	assert.equal(await ioctl(proc, fd, command, argument), 0);
	return answer<T>(proc, command);
}

const uint_max = 0xffffffff;

type Range = number | [min: number, max: number];

/** What a program asks for. Parameters that are left out can be anything. */
function hw_params(wanted: Partial<Record<asound.SndPcmHwParam, Range>> = {}): asound.SndPcmHwParams {
	const params = new asound.SndPcmHwParams();
	params.masks = new Uint32Array(24).fill(uint_max);
	params.intervals = Uint32Array.from({ length: 36 }, (_, i) => (i % 3 == 1 ? uint_max : 0));
	params.rmask = uint_max;

	for (const [key, range] of Object.entries(wanted)) {
		const param = Number(key);
		if (param <= asound.SndPcmHwParam.Subformat) {
			for (let i = 0; i < 8; i++) params.masks[param * 8 + i] = i == (range as number) >> 5 ? 1 << ((range as number) & 31) : 0;
			continue;
		}
		const [min, max] = typeof range == 'number' ? [range, range] : range;
		params.intervals.set([min, max, 0], (param - asound.SndPcmHwParam.SampleBits) * 3);
	}
	return params;
}

const interval = ({ intervals }: asound.SndPcmHwParams, param: asound.SndPcmHwParam): number[] =>
	Array.from(intervals.slice((param - asound.SndPcmHwParam.SampleBits) * 3).subarray(0, 3));

const formats_of = ({ masks }: asound.SndPcmHwParams): number[] =>
	Array.from({ length: 64 }, (_, i) => i).filter(format => masks[8 + (format >> 5)] & (1 << (format & 31)));

/** One channel of 16 bits, with 4 periods of 256 frames */
const small = {
	[Param.Access]: Access.RW_INTERLEAVED,
	[Param.Format]: Format.S16_LE,
	[Param.Channels]: 1,
	[Param.Rate]: 48000,
	[Param.PeriodSize]: 256,
	[Param.BufferSize]: 1024,
};

async function setup(proc: Process, fd: number, params: Parameters<typeof hw_params>[0] = small): Promise<void> {
	assert.equal(await ioctl(proc, fd, Ioctl.HwParams, hw_params(params)), 0);
	assert.equal(await ioctl(proc, fd, Ioctl.Prepare), 0);
}

const boundary = (size: number): number => {
	let boundary = size;
	while (boundary * 2 <= Number.MAX_SAFE_INTEGER - size) boundary *= 2;
	return boundary;
};

const sw_params = (params: object = {}): object => ({
	tstamp_mode: 0,
	period_step: 1,
	avail_min: 256,
	start_threshold: 1,
	stop_threshold: 1024,
	silence_threshold: 0,
	silence_size: 0,
	proto: asound.SNDRV_PCM_VERSION,
	tstamp_type: 1,
	...params,
});

/** Samples of 16 bits that count up from a number */
const counting = (count: number, start: number = 1): Uint8Array => new Uint8Array(Int16Array.from({ length: count }, (_, i) => start + i).buffer);

const write = (proc: Process, fd: number, data: Uint8Array): Promise<number> => syscall(proc, 'write', fd, data, -1);

/** Make a transfer @returns how many frames went through, or what went wrong */
async function transfer(proc: Process, fd: number, command: number, argument: object): Promise<number> {
	const result = await ioctl(proc, fd, command, argument);
	return result < 0 ? result : answer<number>(proc, command);
}

const state = async (proc: Process, fd: number): Promise<asound.SndPcmState> => (await ask<asound.SndPcmStatus>(proc, fd, Ioctl.Status)).state;

let audio: FakeAudio;

async function load(mediaDevices?: boolean): Promise<void> {
	audio.install(mediaDevices);
	await web_audio.init();
	await wait_for_device_probe();
}

/** What was heard in one channel as 16 bit samples, without silence */
const sounds = (channel: number = 0): number[] => (audio.heard[channel] ?? []).map(sample => Math.round(sample * 32768)).filter(Boolean);

const counted = (count: number, start: number = 1): number[] => Array.from({ length: count }, (_, i) => start + i);

before(async () => {
	await boot();
	await snd.init();
});

after(() => snd.dispose());

suite('ABI', () => {
	/** From compiling the header of alsa-lib for WALI */
	test('ioctl numbers', () => {
		const numbers = {
			ProtocolVersion: 0x80044100,
			Info: 0x81204101,
			Tstamp: 0x40044102,
			TstampType: 0x40044103,
			UserProtocolVersion: 0x40044104,
			HwRefine: 0xc2604110,
			HwParams: 0xc2604111,
			HwFree: 0x4112,
			SwParams: 0xc0884113,
			Status: 0x80984120,
			Delay: 0x80084121,
			Hwsync: 0x4122,
			SyncPtr: 0xc0884123,
			StatusExt: 0xc0984124,
			ChannelInfo: 0x80184132,
			Prepare: 0x4140,
			Reset: 0x4141,
			Start: 0x4142,
			Drop: 0x4143,
			Drain: 0x4144,
			Pause: 0x40044145,
			Rewind: 0x40084146,
			Resume: 0x4147,
			Xrun: 0x4148,
			Forward: 0x40084149,
			WriteiFrames: 0x40184150,
			ReadiFrames: 0x80184151,
			WritenFrames: 0x40184152,
			ReadnFrames: 0x80184153,
			Link: 0x40044160,
			Unlink: 0x4161,
		};
		for (const [name, number] of Object.entries(numbers)) assert.equal(asound.SndPcmIoctl[name as keyof typeof numbers], number, name);

		const control = {
			CardBytes: 0xc0185502,
			ElementInfo: 0xc1105511,
			ElementRead: 0xc4c85512,
			ElementWrite: 0xc4c85513,
			ElementLock: 0x40405514,
			ElementUnlock: 0x40405515,
			TlvRead: 0xc008551a,
			PcmNextDevice: 0x80045530,
			PcmInfo: 0xc1205531,
			PcmPreferSubdevice: 0x40045532,
			PowerState: 0x800455d1,
		};
		for (const [name, number] of Object.entries(control)) assert.equal(asound.SndControlIoctl[name as keyof typeof control], number, name);
	});

	const layouts = [
		[asound.SndPcmInfo, 288, { dev_class: 192, subdevices_avail: 204 }],
		[asound.SndPcmHwParams, 608, { intervals: 260, rmask: 512, rate_den: 532, fifo_size: 536, sync: 544 }],
		[asound.SndPcmSwParams, 136, { sleep_min: 8, avail_min: 16, boundary: 64, proto: 72, tstamp_type: 76 }],
		[asound.SndPcmChannelInfo, 24, { offset: 8, first: 16 }],
		[
			asound.SndPcmStatus,
			152,
			{ trigger_tstamp_sec: 8, tstamp_sec: 24, appl_ptr: 40, overrange: 80, suspended_state: 88, audio_tstamp_data: 92, audio_tstamp_sec: 96 },
		],
		[asound.SndPcmStatus, 152, { driver_tstamp_sec: 112, audio_tstamp_accuracy: 128 }],
		[asound.SndPcmSyncPtr, 136, { state: 8, hw_ptr: 16, tstamp_sec: 24, suspended_state: 40, audio_tstamp_sec: 48, appl_ptr: 72, avail_min: 80 }],
		[asound.SndXfer, 24, { buf: 8, frames: 16 }],
		[asound.SndCtlElemId, 64, { name: 16, index: 60 }],
		[asound.SndCtlElemInfo, 272, { type: 64, owner: 76, value: 80 }],
		[asound.SndCtlElemValue, 1224, { indirect: 64, value: 72, reserved: 1096 }],
		[asound.SndCtlEvent, 72, { mask: 4, id: 8 }],
	] as const;

	for (const [Struct, size, offsets] of layouts) {
		test(`${Struct.name} with ${Object.keys(offsets)[0]}`, () => {
			assert.equal(Struct.size, size);
			const actual = Struct.fields.filter(({ name }) => name in offsets).map(({ name, offset }) => [name, offset]);
			assert.deepEqual(Object.fromEntries(actual), offsets);
		});
	}

	test('transfers with pointers', () => {
		const memory = make_memory();
		const words = new DataView(memory.bytes.buffer);
		words.setUint32(208, 100, true);
		words.setBigUint64(216, 5n, true);
		const transfer = gather_ioctl(Ioctl.WriteiFrames, 200, memory) as asound.SndPcmTransfer;
		assert.equal(transfer.frames, 5);
		memory.bytes[100] = 42;
		assert.equal(transfer.data![0], 42);

		words.setUint32(100, 300, true);
		words.setUint32(104, 0, true);
		words.setUint32(108, 5000, true);
		const { channels } = gather_ioctl(Ioctl.WritenFrames, 200, memory) as asound.SndPcmChannelTransfer;
		assert.deepEqual([channels[0]!.byteOffset, channels[1], channels[2]!.byteLength], [300, undefined, 0]);
	});

	test('lists of elements with pointers', () => {
		const memory = make_memory();
		const words = new Uint32Array(memory.bytes.buffer);
		words.set([1, 8, 0, 0, 512], 4);
		const { offset, space } = gather_ioctl(Control.ElementList, 16, memory) as asound.SndCtlElemList;
		assert.deepEqual([offset, space], [1, 8]);

		const id = Object.assign(new asound.SndCtlElemId(), { numid: 2, name: 'Volume' });
		const encoded = new Uint8Array(1024);
		const { encode } = ioctl_layout(Control.ElementList)!.answer!;
		const length = encode({ offset, space, pids: 512, used: 1, count: 2, ids: [id] } as never, encoded);
		scatter_ioctl(Control.ElementList, 16, encoded.subarray(0, length), memory);
		assert.deepEqual([...words.subarray(4, 9)], [1, 8, 1, 2, 512]);
		assert.equal(new asound.SndCtlElemId(memory.bytes.buffer, 512).name, 'Volume');
	});
});

suite('Card', () => {
	beforeEach(async () => {
		audio = new FakeAudio();
		await load();
	});

	afterEach(async () => {
		if (web_audio.state == 'live') await web_audio.dispose();
		audio.uninstall();
	});

	test('sysfs and procfs', () => {
		assert.deepEqual(fs.readdirSync('/dev/snd').sort(), ['controlC0', 'pcmC0D0c', 'pcmC0D0p']);
		assert.equal(fs.statSync(playback_path).rdev, (116 << 20) | 16);
		assert.equal(fs.statSync(capture_path).rdev, (116 << 20) | 24);
		assert.equal(fs.realpathSync('/sys/class/sound/pcmC0D0p'), '/sys/devices/platform/webaudio/sound/card0/pcmC0D0p');
		assert.equal(fs.readFileSync('/sys/class/sound/pcmC0D0p/pcm_class', 'utf8'), 'generic\n');
		assert.equal(fs.readFileSync('/proc/asound/pcm', 'utf8'), '00-00: Web Audio : Web Audio : playback 8 : capture 8\n');
		assert.equal(
			fs.readFileSync('/proc/asound/devices', 'utf8'),
			'  0: [ 0]   : control\n 16: [ 0- 0]: digital audio playback\n 24: [ 0- 0]: digital audio capture\n'
		);
		assert.match(fs.readFileSync('/proc/asound/WebAudio/pcm0c/info', 'utf8'), /^card: 0\ndevice: 0\nsubdevice: 0\nstream: CAPTURE\n/);
		assert.equal(fs.readFileSync('/proc/asound/card0/pcm0p/sub7/hw_params', 'utf8'), 'closed\n');
	});

	test('what `aplay -l` asks', async () => {
		const proc = make_process();
		const fd = await open(proc, control_path);

		for (const [previous, next] of [
			[-1, 0],
			[0, -1],
		])
			assert.equal(await ask(proc, fd, Control.PcmNextDevice, previous), next);

		const info = { device: 0, subdevice: 7, stream: 1 };
		const { id, name, subname, subdevices_count, subdevices_avail } = await ask<asound.SndPcmInfo>(proc, fd, Control.PcmInfo, info);
		assert.deepEqual([id, name, subname, subdevices_count, subdevices_avail], ['Web Audio', 'Web Audio', 'subdevice #7', 8, 8]);
		assert.equal(await ioctl(proc, fd, Control.PcmInfo, { ...info, device: 1 }), -Errno.ENXIO);
		assert.equal(await ioctl(proc, fd, Control.PcmInfo, { ...info, subdevice: 8 }), -Errno.ENXIO);
		assert.equal(await ioctl(proc, fd, Control.PcmInfo, { ...info, stream: 2 }), -Errno.EINVAL);
		assert.equal(await ask(proc, fd, Control.PowerState), 0);

		await ioctl(proc, fd, Control.PcmPreferSubdevice, 3);
		const pcm = await open(proc, playback_path);
		assert.equal((await ask<asound.SndPcmInfo>(proc, pcm, Ioctl.Info)).subdevice, 3);
		assert.equal(await open(proc, playback_path, O_WRONLY | O_NONBLOCK), -Errno.EBUSY);
		proc.exit();
	});

	test('the master volume', async () => {
		const [proc, other] = [make_process(), make_process()];
		const [fd, listening] = [await open(proc, control_path), await open(other, control_path)];
		assert.equal(await ioctl(other, listening, Control.SubscribeEvents, 1), 0);
		assert.equal(await syscall(other, 'poll', [{ fd: listening, events: EPOLLIN }], 0), 0);

		const list = await ask<asound.SndCtlElements>(proc, fd, Control.ElementList, { offset: 0, space: 1, pids: 0 });
		assert.deepEqual([list.used, list.count, list.ids[0].name, list.ids[0].iface], [1, 2, 'Master Playback Volume', 2]);

		const by_name = Object.assign(new asound.SndCtlElemId(), { iface: 2, name: 'Master Playback Switch' });
		const info = await ask<asound.SndCtlElemInfo>(proc, fd, Control.ElementInfo, Object.assign(new asound.SndCtlElemInfo(), { id: by_name }));
		assert.deepEqual([info.id.numid, info.type, info.count, info.value.integer.max, info.owner], [2, 1, 1, 1, -1]);

		const value = (numid: number, first: number): asound.SndCtlElemValue => {
			const value = new asound.SndCtlElemValue();
			value.id.numid = numid;
			value.value.integer[0] = first;
			return value;
		};

		const pcm = await open(proc, playback_path);
		await setup(proc, pcm);
		await write(proc, pcm, counting(8, 1024));
		await audio.until(ioctl(proc, pcm, Ioctl.Drain));
		assert.deepEqual(sounds(), counted(8, 1024));

		for (const [numid, first, heard] of [
			[1, 44, 102],
			[1, 0, 0],
			[1, 64, 1024],
			[2, 0, 0],
			[2, 1, 1024],
		]) {
			assert.equal(await ioctl(proc, fd, Control.ElementWrite, value(numid, first)), 0);
			assert.equal((await ask<asound.SndCtlElemValue>(proc, fd, Control.ElementRead, value(numid, 0))).value.integer[0], first);
			audio.heard = [];
			await ioctl(proc, pcm, Ioctl.Prepare);
			await write(proc, pcm, counting(1, 1024));
			await audio.until(ioctl(proc, pcm, Ioctl.Drain));
			assert.deepEqual(sounds(), heard ? [heard] : []);
		}

		assert.equal(await syscall(other, 'read', listening, 200, -1), 144);
		const [first, second] = [0, 72].map(offset => new asound.SndCtlEvent(region_of(other).buffer, offset));
		assert.deepEqual([first.type, first.mask, first.id.numid, second.id.numid], [0, 1, 1, 2]);

		assert.equal(await ioctl(proc, fd, Control.ElementWrite, value(1, 65)), -Errno.EINVAL);
		assert.equal(await ioctl(proc, fd, Control.ElementWrite, value(3, 1)), -Errno.ENOENT);
		assert.equal(await ioctl(other, listening, Control.ElementLock, by_name), 0);
		assert.equal(await ioctl(proc, fd, Control.ElementLock, by_name), -Errno.EBUSY);
		assert.equal(await ioctl(proc, fd, Control.ElementUnlock, by_name), -Errno.EPERM);
		assert.equal(await ioctl(proc, fd, Control.ElementWrite, value(2, 0)), -Errno.EPERM);
		other.exit();
		await other.exited;
		assert.equal(await ioctl(proc, fd, Control.ElementWrite, value(2, 1)), 0);

		assert.equal(await ioctl(proc, fd, Control.TlvRead, { numid: 1, length: 15 }), -Errno.ENOMEM);
		assert.equal(await ioctl(proc, fd, Control.TlvRead, { numid: 2, length: 16 }), -Errno.ENXIO);
		await ask(proc, fd, Control.TlvRead, { numid: 1, length: 16 });
		assert.deepEqual([...new Int32Array(region_of(proc).buffer)], [1, 8, -6400, 0x10064]);
		proc.exit();
	});

	test('waiting for events', async () => {
		const proc = make_process();
		const fd = await open(proc, control_path);
		await ioctl(proc, fd, Control.SubscribeEvents, 1);
		const interrupted = syscall(proc, 'read', fd, 72, -1);
		await setImmediate();
		proc.set_action(Signal.USR1, { handler: 1, flags: 0, restorer: 0, mask: 0n });
		proc.kill(Signal.USR1);
		assert.equal(await interrupted, -Errno.EINTR);

		const reading = syscall(proc, 'read', fd, 72, -1);
		await web_audio.dispose();
		assert.equal(await reading, -Errno.ENODEV);
		proc.exit();
	});
});

test('a host without the API', async () => {
	audio = new FakeAudio();
	audio.install();
	Reflect.deleteProperty(globalThis, 'AudioContext');
	await web_audio.init();
	assert.equal(fs.existsSync('/sys/devices/platform/webaudio'), false);
	await assert.rejects(request_microphone_access(), { code: 'ENODEV' });
	await web_audio.dispose();
	audio.uninstall();
});

test('a page that can not use microphones', async () => {
	audio = new FakeAudio();
	await load(false);
	assert.deepEqual(fs.readdirSync('/dev/snd').sort(), ['controlC0', 'pcmC0D0p']);
	const proc = make_process();
	const fd = await open(proc, control_path);
	assert.equal(await ioctl(proc, fd, Control.PcmInfo, { device: 0, subdevice: 0, stream: 1 }), -Errno.ENOENT);
	proc.exit();
	await assert.rejects(request_microphone_access(), { code: 'ENODEV' });
	await web_audio.dispose();
	audio.uninstall();
});

suite('Streams', () => {
	let proc: Process;
	let fd: number;

	beforeEach(async () => {
		audio = new FakeAudio();
		await load();
		proc = make_process();
		fd = await open(proc, playback_path);
		assert.ok(fd >= 0);
	});

	afterEach(async () => {
		proc.exit();
		await proc.exited;
		if (web_audio.state == 'live') await web_audio.dispose();
		await setTimeout(60);
		assert.ok(audio.contexts.every(({ state }) => state == 'closed'));
		assert.ok(audio.tracks.every(({ stopped }) => stopped));
		audio.uninstall();
	});

	suite('Refinement', () => {
		const refine = (params: Parameters<typeof hw_params>[0]): Promise<asound.SndPcmHwParams> => ask(proc, fd, Ioctl.HwRefine, hw_params(params));

		test('everything there is', async () => {
			const params = await refine({});
			assert.deepEqual([...params.masks.slice(0, 1), ...params.masks.slice(16, 17)], [0b11011, 0b11]);
			assert.deepEqual(formats_of(params), [Format.U8, Format.S16_LE, Format.S24_LE, Format.S32_LE, Format.FLOAT_LE, Format.S24_3LE]);
			assert.deepEqual(interval(params, Param.SampleBits), [8, 32, 4]);
			assert.deepEqual(interval(params, Param.FrameBits), [8, 192, 4]);
			assert.deepEqual(interval(params, Param.Channels), [1, 6, 4]);
			assert.deepEqual(interval(params, Param.Rate), [8000, 96000, 0]);
			assert.deepEqual(interval(params, Param.PeriodSize), [128, 524288, 4]);
			assert.deepEqual(interval(params, Param.PeriodTime), [1333, 65536000, 1]);
			assert.deepEqual(interval(params, Param.BufferSize), [256, 1048576, 4]);
			assert.deepEqual(interval(params, Param.Periods), [2, 1024, 0]);
			assert.deepEqual([params.rmask, params.msbits, params.rate_den], [0, 0, 0]);
			assert.ok(params.cmask & (1 << Param.Rate));
			assert.ok(params.info & asound.SndPcmInfoFlag.Mmap);
		});

		test('parameters follow from others', async () => {
			const params = await refine({
				[Param.Format]: Format.S16_LE,
				[Param.Channels]: 2,
				[Param.Rate]: 44100,
				[Param.PeriodTime]: [10000, 20000],
			});
			assert.deepEqual(interval(params, Param.SampleBits), [16, 16, 4]);
			assert.deepEqual(interval(params, Param.FrameBits), [32, 32, 4]);
			assert.deepEqual(interval(params, Param.PeriodSize), [441, 882, 4]);
			assert.deepEqual(interval(params, Param.PeriodBytes), [1764, 3528, 4]);
			assert.deepEqual([params.msbits, params.rate_num, params.rate_den], [16, 44100, 1]);
		});

		test('bounds that are not integers are open', async () => {
			const params = await refine({ [Param.Rate]: 44100, [Param.PeriodSize]: 1000 });
			assert.deepEqual(interval(params, Param.PeriodTime), [22675, 22676, 3]);
		});

		test('formats follow from the size of a sample', async () => {
			assert.deepEqual(formats_of(await refine({ [Param.SampleBits]: 24 })), [Format.S24_3LE]);
			const { masks, msbits } = await refine({ [Param.Format]: Format.FLOAT_LE });
			assert.deepEqual([masks[16], msbits], [1 << asound.SndPcmSubformat.STD, 32]);
		});

		test('only some numbers of channels', async () => {
			assert.deepEqual(interval(await refine({ [Param.Channels]: [3, 5] }), Param.Channels), [4, 4, 4]);
			assert.equal(await ioctl(proc, fd, Ioctl.HwRefine, hw_params({ [Param.Channels]: 5 })), -Errno.EINVAL);
		});

		test('what is not possible', async () => {
			for (const params of [
				{ [Param.Format]: Format.S16_BE },
				{ [Param.Rate]: 192000 },
				{ [Param.PeriodSize]: 64 },
				{ [Param.Access]: Access.MMAP_COMPLEX },
				{ [Param.BufferSize]: 256, [Param.PeriodSize]: 256 },
			])
				assert.equal(await ioctl(proc, fd, Ioctl.HwRefine, hw_params(params)), -Errno.EINVAL);
			assert.equal(audio.contexts.length, 0);
		});

		test('only what was requested changes', async () => {
			const params = hw_params();
			params.rmask = 1 << Param.Rate;
			const refined = await ask<asound.SndPcmHwParams>(proc, fd, Ioctl.HwRefine, params);
			assert.deepEqual(interval(refined, Param.Rate), [8000, 96000, 0]);
			assert.deepEqual([refined.masks[0], refined.masks[8]], [uint_max, uint_max]);
			assert.equal(refined.cmask & ((1 << Param.Access) | (1 << Param.Format)), 0);
		});

		test('one configuration is chosen', async () => {
			const params = await ask<asound.SndPcmHwParams>(proc, fd, Ioctl.HwParams, hw_params({ [Param.Rate]: [44100, 48000] }));
			assert.equal(params.masks[0], 1 << Access.MMAP_INTERLEAVED);
			assert.deepEqual(formats_of(params), [Format.U8]);
			assert.deepEqual(interval(params, Param.Channels), [1, 1, 4]);
			assert.deepEqual(interval(params, Param.Rate), [44100, 44100, 4]);
			assert.deepEqual(interval(params, Param.PeriodSize), [128, 128, 4]);
			assert.deepEqual(interval(params, Param.BufferSize), [131072, 131072, 4]);
			assert.equal(audio.contexts[0].sampleRate, 44100);
			assert.match(
				fs.readFileSync('/proc/asound/card0/pcm0p/sub0/hw_params', 'utf8'),
				/^access: MMAP_INTERLEAVED\nformat: U8\nsubformat: STD\n/
			);
		});
	});

	suite('States', () => {
		test('from being opened to being closed', async () => {
			assert.equal(await ask(proc, fd, Ioctl.ProtocolVersion), 0x20012);
			assert.equal(await state(proc, fd), State.OPEN);
			for (const command of [Ioctl.Prepare, Ioctl.Start, Ioctl.Drop, Ioctl.Drain, Ioctl.HwFree, Ioctl.Hwsync, Ioctl.Reset])
				assert.equal(await ioctl(proc, fd, command), -Errno.EBADFD);
			assert.equal(await ioctl(proc, fd, Ioctl.SwParams, sw_params()), -Errno.EBADFD);
			assert.equal(await write(proc, fd, counting(1)), -Errno.EBADFD);
			assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLOUT }], 0), 1);

			assert.equal(await ioctl(proc, fd, Ioctl.HwParams, hw_params(small)), 0);
			assert.equal(await state(proc, fd), State.SETUP);
			assert.equal(await write(proc, fd, counting(1)), -Errno.EBADFD);
			assert.equal(await ioctl(proc, fd, Ioctl.Prepare), 0);
			assert.equal(await state(proc, fd), State.PREPARED);
			assert.equal(await ioctl(proc, fd, Ioctl.Start), -Errno.EPIPE);
			assert.equal(audio.running, 0);

			assert.equal(await write(proc, fd, counting(1024)), 2048);
			assert.equal(await state(proc, fd), State.RUNNING);
			assert.equal(await ioctl(proc, fd, Ioctl.Prepare), -Errno.EBUSY);
			assert.equal(await ioctl(proc, fd, Ioctl.HwFree), -Errno.EBADFD);
			assert.equal(await ioctl(proc, fd, Ioctl.HwParams, hw_params(small)), -Errno.EBADFD);
			assert.equal(audio.running, 1);

			assert.equal(await ioctl(proc, fd, Ioctl.Drop), 0);
			assert.equal(await state(proc, fd), State.SETUP);
			assert.equal(await ioctl(proc, fd, Ioctl.HwFree), 0);
			assert.equal(await state(proc, fd), State.OPEN);
			assert.equal(await ioctl(proc, fd, Ioctl.Resume), -Errno.EBADFD);
			assert.equal(await ioctl(proc, fd, 0x41ff), -Errno.ENOTTY);
			assert.equal(await syscall(proc, 'lseek', fd, 0, 0), -Errno.ESPIPE);
		});

		test('pausing', async () => {
			await setup(proc, fd);
			await write(proc, fd, counting(1024));
			assert.equal(await ioctl(proc, fd, Ioctl.Pause, 0), -Errno.EBADFD);
			audio.render(1);
			assert.equal(await ioctl(proc, fd, Ioctl.Pause, 1), 0);
			assert.equal(await state(proc, fd), State.PAUSED);
			audio.render(4);
			assert.equal(sounds().length, quantum);
			assert.equal(await ioctl(proc, fd, Ioctl.Pause, 0), 0);
			await setImmediate();
			await audio.until(ioctl(proc, fd, Ioctl.Drain));
			assert.deepEqual(sounds(), counted(1024));
		});

		test('programs that know when to start', async () => {
			await setup(proc, fd);
			const params = await ask<asound.SndPcmSwParams>(proc, fd, Ioctl.SwParams, sw_params({ start_threshold: 512 }));
			assert.equal(params.boundary, boundary(1024));
			await write(proc, fd, counting(511));
			assert.equal(await state(proc, fd), State.PREPARED);
			await write(proc, fd, counting(1));
			assert.equal(await state(proc, fd), State.RUNNING);

			for (const wrong of [{ avail_min: 0 }, { tstamp_mode: 2 }, { tstamp_type: 3 }, { silence_size: 1 }, { silence_threshold: 1025 }])
				assert.equal(await ioctl(proc, fd, Ioctl.SwParams, sw_params(wrong)), -Errno.EINVAL);
		});

		test('running under', async () => {
			await setup(proc, fd);
			await write(proc, fd, counting(300));
			audio.render(2);
			await setImmediate();
			assert.equal(await state(proc, fd), State.RUNNING);
			audio.render(2);
			await setImmediate();

			const status = await ask<asound.SndPcmStatus>(proc, fd, Ioctl.Status);
			assert.deepEqual([status.state, status.hw_ptr, status.avail], [State.XRUN, 300, 1024]);
			assert.deepEqual(sounds(), counted(300));
			assert.equal(await write(proc, fd, counting(1)), -Errno.EPIPE);
			assert.equal(await transfer(proc, fd, Ioctl.WriteiFrames, { frames: 1, data: counting(1) }), -Errno.EPIPE);
			assert.equal(await ioctl(proc, fd, Ioctl.Delay), -Errno.EPIPE);
			assert.equal(await ioctl(proc, fd, Ioctl.Hwsync), -Errno.EPIPE);
			assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLOUT }], 0), 1);
			assert.equal(new DataView(region_of(proc).buffer).getUint16(0, true), EPOLLOUT | EPOLLERR);

			assert.equal(await ioctl(proc, fd, Ioctl.Prepare), 0);
			audio.heard = [];
			await write(proc, fd, counting(10));
			await audio.until(ioctl(proc, fd, Ioctl.Drain));
			assert.deepEqual(sounds(), counted(10));
		});

		test('going on after running under', async () => {
			await setup(proc, fd);
			const forever = { stop_threshold: boundary(1024), silence_size: boundary(1024) };
			assert.equal(await ioctl(proc, fd, Ioctl.SwParams, sw_params(forever)), 0);
			await write(proc, fd, counting(200));
			for (let i = 0; i < 20; i++) {
				audio.render(1);
				await setImmediate();
			}
			const status = await ask<asound.SndPcmStatus>(proc, fd, Ioctl.Status);
			assert.deepEqual([status.state, status.hw_ptr], [State.RUNNING, 20 * quantum]);
			assert.deepEqual(sounds(), counted(200));
		});

		test('silence before running under', async () => {
			await setup(proc, fd);
			await write(proc, fd, counting(1024));
			await ioctl(proc, fd, Ioctl.Drop);
			await ioctl(proc, fd, Ioctl.Prepare);
			const params = { stop_threshold: boundary(1024), silence_threshold: 512, silence_size: 512 };
			assert.equal(await ioctl(proc, fd, Ioctl.SwParams, sw_params(params)), 0);
			await write(proc, fd, counting(100));
			audio.render(4);
			await setImmediate();
			assert.deepEqual(sounds(), counted(100));
		});

		test('causing it to run under', async () => {
			await setup(proc, fd);
			assert.equal(await ioctl(proc, fd, Ioctl.Xrun), -Errno.EBADFD);
			await write(proc, fd, counting(300));
			assert.equal(await ioctl(proc, fd, Ioctl.Xrun), 0);
			assert.equal(await state(proc, fd), State.XRUN);
			assert.equal(await ioctl(proc, fd, Ioctl.Xrun), 0);
		});

		test('draining', async () => {
			await setup(proc, fd);
			assert.equal(await ioctl(proc, fd, Ioctl.Drain), 0);
			assert.equal(await state(proc, fd), State.SETUP);

			await ioctl(proc, fd, Ioctl.Prepare);
			await ioctl(proc, fd, Ioctl.SwParams, sw_params({ start_threshold: 1024 }));
			await write(proc, fd, counting(700));
			const draining = ioctl(proc, fd, Ioctl.Drain);
			await setImmediate();
			assert.match(fs.readFileSync('/proc/asound/card0/pcm0p/sub0/status', 'utf8'), /^state: DRAINING\nowner_pid {3}: \d+\n/);
			assert.equal(await audio.until(draining), 0);
			assert.equal(await state(proc, fd), State.SETUP);
			assert.deepEqual(sounds(), counted(700));
		});

		test('the context only runs while it is used', async () => {
			await setup(proc, fd);
			assert.equal(audio.running, 0);
			await write(proc, fd, counting(100));
			assert.equal(audio.running, 1);
			await audio.until(ioctl(proc, fd, Ioctl.Drain));
			assert.equal(audio.running, 1);
			await setTimeout(80);
			assert.equal(audio.running, 0);
		});

		test('a page that was not used yet', async () => {
			audio.activated = false;
			await setup(proc, fd);
			await write(proc, fd, counting(1024));
			const writing = write(proc, fd, counting(1024, 2000));
			let done = false;
			void writing.then(() => (done = true));
			await setTimeout(250);
			assert.equal(done, false);
			assert.match(fs.readFileSync('/proc/asound/card0/pcm0p/sub0/status', 'utf8'), /^state: RUNNING\n[^]*hw_ptr {6}: 0\n/);

			audio.click();
			assert.equal(await audio.until(writing), 2048);
			await audio.until(ioctl(proc, fd, Ioctl.Drain));
			assert.deepEqual(sounds(), [...counted(1024), ...counted(1024, 2000)]);
		});

		test('a device that stops making progress', async () => {
			await setup(proc, fd);
			await write(proc, fd, counting(1024));
			assert.equal(await write(proc, fd, counting(10)), -Errno.EIO);
			assert.equal(await ioctl(proc, fd, Ioctl.Drain), -Errno.EIO);
			assert.equal(await state(proc, fd), State.SETUP);
		});
	});

	suite('Transfers', () => {
		test('more than there is room for', async () => {
			await setup(proc, fd);
			assert.equal(await audio.until(write(proc, fd, counting(5000))), 10_000);
			await audio.until(ioctl(proc, fd, Ioctl.Drain));
			assert.deepEqual(sounds(), counted(5000));
			assert.equal(await write(proc, fd, new Uint8Array(3)), -Errno.EINVAL);
		});

		test('without waiting', async () => {
			await syscall(proc, 'close', fd);
			fd = await open(proc, playback_path, O_WRONLY | O_NONBLOCK);
			await setup(proc, fd);
			assert.equal(await transfer(proc, fd, Ioctl.WriteiFrames, { frames: 2000, data: counting(2000) }), 1024);
			assert.equal(await transfer(proc, fd, Ioctl.WriteiFrames, { frames: 1, data: counting(1) }), -Errno.EAGAIN);
			assert.equal(await write(proc, fd, counting(1)), -Errno.EAGAIN);

			assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLOUT }], 0), 0);
			audio.render(1);
			await setImmediate();
			assert.equal(await write(proc, fd, counting(200, 1025)), 2 * quantum);
			const polling = syscall(proc, 'poll', [{ fd, events: EPOLLOUT }], -1);
			assert.equal(await audio.until(polling), 1);

			assert.equal(await ioctl(proc, fd, Ioctl.Drain), -Errno.EAGAIN);
			const drained = syscall(proc, 'poll', [{ fd, events: EPOLLOUT }], -1);
			assert.equal(await audio.until(drained), 1);
			assert.equal(await state(proc, fd), State.SETUP);
			assert.deepEqual(sounds(), counted(1024 + quantum));
		});

		test('interrupted', async () => {
			await setup(proc, fd);
			await write(proc, fd, counting(1024));
			proc.set_action(Signal.USR1, { handler: 1, flags: 0, restorer: 0, mask: 0n });

			for (const start of [
				() => ioctl(proc, fd, Ioctl.WriteiFrames, { frames: 10, data: counting(10) }),
				() => write(proc, fd, counting(10)),
				() => ioctl(proc, fd, Ioctl.Drain),
			]) {
				const waiting = start();
				await setImmediate();
				proc.kill(Signal.USR1);
				assert.equal(await waiting, -Errno.EINTR);
			}
		});

		test('silence and bad memory', async () => {
			await setup(proc, fd, { ...small, [Param.Format]: Format.U8 });
			assert.equal(await transfer(proc, fd, Ioctl.WriteiFrames, { frames: 10 }), 10);
			assert.equal(await transfer(proc, fd, Ioctl.WriteiFrames, { frames: 10, data: new Uint8Array(9) }), -Errno.EFAULT);
			assert.equal(await transfer(proc, fd, Ioctl.WriteiFrames, { frames: 0 }), 0);
			await audio.until(ioctl(proc, fd, Ioctl.Drain));
			assert.deepEqual(sounds(), []);
		});

		test('channels of their own', async () => {
			await setup(proc, fd, { ...small, [Param.Access]: Access.RW_NONINTERLEAVED, [Param.Channels]: 2 });
			const channels = [counting(1500), undefined, counting(1)];
			assert.equal(await transfer(proc, fd, Ioctl.WriteiFrames, { frames: 1, data: counting(2) }), -Errno.EINVAL);
			assert.equal(await transfer(proc, fd, Ioctl.WritenFrames, { frames: 1, channels: [counting(1)] }), -Errno.EFAULT);
			assert.equal(await audio.until(transfer(proc, fd, Ioctl.WritenFrames, { frames: 1500, channels })), 1500);
			await audio.until(ioctl(proc, fd, Ioctl.Drain));
			assert.deepEqual([sounds(0), sounds(1)], [counted(1500), []]);
		});

		test('surround sound', async () => {
			await setup(proc, fd, { ...small, [Param.Channels]: 6 });
			await write(proc, fd, counting(6));
			await audio.until(ioctl(proc, fd, Ioctl.Drain));
			// Left, right, center, subwoofer, surround left, surround right
			assert.deepEqual(
				audio.heard.map((_, i) => sounds(i)),
				[[1], [2], [5], [6], [3], [4]]
			);
			assert.equal(audio.contexts[0].destination.channelCount, 6);
		});

		const half: Record<string, Uint8Array> = {
			U8: new Uint8Array([0xc0, 0x40]),
			S16_LE: new Uint8Array(new Int16Array([0x4000, -0x4000]).buffer),
			S24_LE: new Uint8Array(new Int32Array([0x400000, 0xffc00000]).buffer),
			S24_3LE: new Uint8Array([0, 0, 0x40, 0, 0, 0xc0]),
			S32_LE: new Uint8Array(new Int32Array([0x40000000, -0x40000000]).buffer),
			FLOAT_LE: new Uint8Array(new Float32Array([0.5, -0.5]).buffer),
		};

		for (const [name, data] of Object.entries(half)) {
			test(name, async () => {
				const format = { [Param.Format]: Format[name as keyof typeof Format] };
				await setup(proc, fd, { ...small, ...format });
				await write(proc, fd, data);
				await audio.until(ioctl(proc, fd, Ioctl.Drain));
				assert.deepEqual(audio.heard[0].filter(Boolean), [0.5, -0.5]);

				audio.hears = frame => [0.5, -0.5, 0, 0.25][frame % 4];
				const capture = await open(proc, capture_path, O_RDONLY);
				await setup(proc, capture, { ...small, ...format });
				assert.equal(await audio.until(syscall(proc, 'read', capture, data.byteLength, -1)), data.byteLength);
				assert.deepEqual(
					region_of(proc).slice(0, data.byteLength),
					name == 'S24_LE' ? new Uint8Array(new Int32Array([0x400000, -0x400000]).buffer) : data
				);
			});
		}
	});

	suite('Pointers', () => {
		test('what a program can find out', async () => {
			await setup(proc, fd);
			await ioctl(proc, fd, Ioctl.SwParams, sw_params({ tstamp_mode: 1 }));
			await write(proc, fd, counting(1024));
			audio.render(2);

			const status = await ask<asound.SndPcmStatus>(proc, fd, Ioctl.StatusExt, { audio_tstamp_data: 1 });
			const latency = 0.04 * 48000;
			assert.deepEqual([status.hw_ptr, status.appl_ptr, status.avail, status.delay], [256, 1024, 256, 768 + latency]);
			assert.deepEqual([status.audio_tstamp_data, status.audio_tstamp_nsec], [0x30001, 5333333]);
			const now = (performance.timeOrigin + performance.now()) / 1000;
			assert.ok(Math.abs(now - status.tstamp_sec) < 5 && Math.abs(now - status.trigger_tstamp_sec) < 5);
			assert.equal(await ask(proc, fd, Ioctl.Delay), 768 + latency);
			assert.deepEqual(await ask<asound.SndPcmStatus>(proc, fd, Ioctl.Status).then(({ avail_max }) => avail_max), 256);
		});

		test('going back and forward', async () => {
			await setup(proc, fd);
			await ioctl(proc, fd, Ioctl.SwParams, sw_params({ start_threshold: 2000 }));
			await write(proc, fd, counting(500));
			assert.equal(await ask(proc, fd, Ioctl.Rewind, 200), 200);
			await write(proc, fd, counting(50, 5000));
			assert.equal(await ask(proc, fd, Ioctl.Forward, 100), 100);
			assert.equal(await ask(proc, fd, Ioctl.Forward, 5000), 1024 - 450);
			assert.equal(await ask(proc, fd, Ioctl.Rewind, 5000), 1024);
			assert.equal(await ask(proc, fd, Ioctl.Forward, 450), 450);
			await audio.until(ioctl(proc, fd, Ioctl.Drain));
			assert.deepEqual(sounds(), [...counted(300), ...counted(50, 5000), ...counted(100, 351)]);
		});

		test('exchanging them', async () => {
			await setup(proc, fd);
			const { Hwsync, Appl, AvailMin } = asound.SndPcmSyncPtrFlag;
			let sync = await ask<asound.SndPcmSyncPtr>(proc, fd, Ioctl.SyncPtr, { flags: Appl | AvailMin });
			assert.deepEqual([sync.state, sync.hw_ptr, sync.appl_ptr, sync.avail_min], [State.PREPARED, 0, 0, 256]);
			sync = await ask(proc, fd, Ioctl.SyncPtr, { flags: 0, appl_ptr: 600, avail_min: 10 });
			assert.deepEqual([sync.appl_ptr, sync.avail_min], [600, 10]);
			assert.equal(await ioctl(proc, fd, Ioctl.Start), 0);
			audio.render(1);
			sync = await ask(proc, fd, Ioctl.SyncPtr, { flags: Hwsync | Appl | AvailMin });
			assert.deepEqual([sync.state, sync.hw_ptr], [State.RUNNING, quantum]);
			assert.equal(await ioctl(proc, fd, Ioctl.SyncPtr, { flags: 0, appl_ptr: 2 ** 60, avail_min: 1 }), -Errno.EINVAL);
		});

		test('starting over while running', async () => {
			await setup(proc, fd);
			const forever = { stop_threshold: boundary(1024), silence_size: boundary(1024) };
			assert.equal(await ioctl(proc, fd, Ioctl.SwParams, sw_params(forever)), 0);
			await audio.until(write(proc, fd, counting(3000)));
			assert.equal(await ioctl(proc, fd, Ioctl.Reset), 0);
			const { hw_ptr, appl_ptr } = await ask<asound.SndPcmSyncPtr>(proc, fd, Ioctl.SyncPtr, { flags: 6 });
			assert.ok(hw_ptr < 1024 && appl_ptr == hw_ptr);
			audio.heard = [];
			assert.equal(await write(proc, fd, counting(500)), 1000);
			await audio.until(ioctl(proc, fd, Ioctl.Drain));
			assert.deepEqual(sounds(), counted(500));
		});

		test('where channels are', async () => {
			assert.equal(await ioctl(proc, fd, Ioctl.ChannelInfo, { channel: 0 }), -Errno.EBADFD);
			await setup(proc, fd, { ...small, [Param.Channels]: 2 });
			const { first, step, offset } = await ask<asound.SndPcmChannelInfo>(proc, fd, Ioctl.ChannelInfo, { channel: 1 });
			assert.deepEqual([first, step, offset], [16, 32, 0]);
			assert.equal(await ioctl(proc, fd, Ioctl.ChannelInfo, { channel: 2 }), -Errno.EINVAL);
			await setup(proc, fd, { ...small, [Param.Access]: Access.MMAP_NONINTERLEAVED, [Param.Channels]: 2 });
			const separate = await ask<asound.SndPcmChannelInfo>(proc, fd, Ioctl.ChannelInfo, { channel: 1 });
			assert.deepEqual([separate.first, separate.step], [1024 * 16, 16]);
		});
	});

	suite('Sharing', () => {
		test('several programs at once', async () => {
			const descriptors = [fd];
			for (let i = 1; i < 8; i++) descriptors.push(await open(proc, playback_path));
			assert.ok(descriptors.every(descriptor => descriptor >= 0));
			assert.equal(await open(proc, playback_path, O_WRONLY | O_NONBLOCK), -Errno.EBUSY);

			const other = make_process();
			const waiting = open(other, playback_path);
			await setImmediate();
			await syscall(proc, 'close', descriptors[4]);
			const got = await waiting;
			assert.equal((await ask<asound.SndPcmInfo>(other, got, Ioctl.Info)).subdevice, 4);
			other.exit();
			await other.exited;
		});

		test('one substream with `O_APPEND`', async () => {
			assert.equal(await open(proc, playback_path, O_WRONLY | O_APPEND), -Errno.EINVAL);
			const control = await open(proc, control_path);
			await ioctl(proc, control, Control.PcmPreferSubdevice, 1);
			assert.equal(await open(proc, playback_path, O_WRONLY | O_APPEND), -Errno.EBADFD);
			await ioctl(proc, control, Control.PcmPreferSubdevice, 0);
			const shared = await open(proc, playback_path, O_WRONLY | O_APPEND);
			await setup(proc, fd);
			assert.equal(await state(proc, shared), State.PREPARED);
			await syscall(proc, 'close', shared);
			assert.equal(await state(proc, fd), State.PREPARED);
		});

		test('linked streams', async () => {
			const capture = await open(proc, capture_path, O_RDONLY);
			await setup(proc, fd);
			assert.equal(await ioctl(proc, fd, Ioctl.Link, capture), -Errno.EBADFD);
			await setup(proc, capture);
			assert.equal(await ioctl(proc, fd, Ioctl.Link, 1), -Errno.EBADFD);
			assert.equal(await ioctl(proc, fd, Ioctl.Link, 99), -Errno.EBADFD);
			assert.equal(await ioctl(proc, fd, Ioctl.Link, fd), -Errno.EINVAL);
			assert.equal(await ioctl(proc, fd, Ioctl.Link, capture), 0);
			assert.equal(await ioctl(proc, fd, Ioctl.Link, capture), -Errno.EALREADY);

			assert.equal(await ioctl(proc, capture, Ioctl.Start), -Errno.EPIPE);
			await write(proc, fd, counting(1024));
			assert.deepEqual([await state(proc, fd), await state(proc, capture)], [State.RUNNING, State.RUNNING]);
			assert.equal(await ioctl(proc, capture, Ioctl.Drop), 0);
			assert.deepEqual([await state(proc, fd), await state(proc, capture)], [State.SETUP, State.SETUP]);

			assert.equal(await ioctl(proc, fd, Ioctl.Unlink), 0);
			assert.equal(await ioctl(proc, fd, Ioctl.Unlink), -Errno.EALREADY);
			await ioctl(proc, fd, Ioctl.Prepare);
			assert.equal(await state(proc, capture), State.SETUP);
		});

		test('the card going away', async () => {
			await setup(proc, fd);
			await write(proc, fd, counting(1024));
			const writing = ioctl(proc, fd, Ioctl.WriteiFrames, { frames: 10, data: counting(10) });
			await setImmediate();
			await web_audio.dispose();
			assert.equal(await writing, -Errno.EBADFD);
			assert.equal(await ioctl(proc, fd, Ioctl.Status), -Errno.ENODEV);
			assert.equal(await write(proc, fd, counting(1)), -Errno.ENODEV);
			await syscall(proc, 'poll', [{ fd, events: 0 }], 0);
			assert.equal(new DataView(region_of(proc).buffer).getUint16(0, true), EPOLLERR | EPOLLHUP);
			assert.equal(fs.existsSync('/dev/snd'), false);
		});
	});

	suite('Capture', () => {
		let capture: number;
		const heard = (count: number, start: number = 0): number[] => Array.from({ length: count }, (_, i) => ((start + i) % 100) * 256);
		const samples = (): number[] => Array.from(new Int16Array(region_of(proc).buffer));

		beforeEach(async () => {
			capture = await open(proc, capture_path, O_RDONLY);
			assert.ok(capture >= 0);
		});

		test('the microphone is only asked for when it is used', async () => {
			assert.equal(audio.microphone.prompts, 0);
			await ask(proc, capture, Ioctl.HwRefine, hw_params());
			assert.equal(audio.microphone.prompts, 0);
			await setup(proc, capture);
			assert.equal(audio.microphone.prompts, 1);
			assert.equal(audio.tracks[0].stopped, false);
			await ioctl(proc, capture, Ioctl.HwFree);
			assert.equal(audio.tracks[0].stopped, true);
		});

		test('reading starts it', async () => {
			await setup(proc, capture);
			assert.equal(await syscall(proc, 'poll', [{ fd: capture, events: EPOLLIN }], 0), 0);
			assert.equal(await audio.until(syscall(proc, 'read', capture, 4000, -1)), 4000);
			assert.deepEqual(samples(), heard(2000));
			assert.equal(await state(proc, capture), State.RUNNING);
			assert.equal(await write(proc, capture, counting(1)), -Errno.EBADF);
		});

		test('into the memory of a program', async () => {
			await setup(proc, capture, { ...small, [Param.Access]: Access.RW_NONINTERLEAVED, [Param.Channels]: 2 });
			const channels = [0, 1].map(() => new Uint8Array(new SharedArrayBuffer(600)));
			assert.equal(await audio.until(transfer(proc, capture, Ioctl.ReadnFrames, { frames: 300, channels })), 300);
			for (const { buffer } of channels) assert.deepEqual(Array.from(new Int16Array(buffer)), heard(300));
			assert.equal(await transfer(proc, capture, Ioctl.ReadnFrames, { frames: 300, channels: [undefined, undefined] }), -Errno.EINVAL);
		});

		test('running over', async () => {
			await setup(proc, capture);
			await ioctl(proc, capture, Ioctl.Start);
			audio.render(9);
			await setImmediate();
			const status = await ask<asound.SndPcmStatus>(proc, capture, Ioctl.Status);
			assert.deepEqual([status.state, status.avail], [State.XRUN, 1024]);
			assert.equal(await syscall(proc, 'read', capture, 2, -1), -Errno.EPIPE);
			await ioctl(proc, capture, Ioctl.Prepare);
			assert.equal(await audio.until(syscall(proc, 'read', capture, 2, -1)), 2);
		});

		test('draining leaves what was recorded', async () => {
			await setup(proc, capture);
			await ioctl(proc, capture, Ioctl.Start);
			audio.render(3);
			await setImmediate();
			await ioctl(proc, capture, Ioctl.Hwsync);
			assert.equal(await ioctl(proc, capture, Ioctl.Drain), 0);
			assert.equal(await state(proc, capture), State.DRAINING);
			assert.equal(await syscall(proc, 'read', capture, 2000, -1), 3 * quantum * 2);
			assert.equal(await state(proc, capture), State.SETUP);
		});

		test('refused, missing and in use', async () => {
			for (const [change, errno] of [
				[{ answer: 'denied' }, Errno.EACCES],
				[{ answer: 'granted', present: false }, Errno.ENODEV],
				[{ present: true, error: 'NotReadableError' }, Errno.EBUSY],
				[{ error: 'AbortError' }, Errno.EIO],
			] as const) {
				Object.assign(audio.microphone, change);
				assert.equal(await ioctl(proc, capture, Ioctl.HwParams, hw_params(small)), -errno);
				assert.equal(await state(proc, capture), State.OPEN);
			}
			assert.equal(audio.contexts.length, 0);
			audio.microphone.error = '';
			await setup(proc, capture);
		});

		test('answering after giving up', async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			audio.answering = promise;
			const asking = ioctl(proc, capture, Ioctl.HwParams, hw_params(small));
			await setImmediate();
			proc.set_action(Signal.USR1, { handler: 1, flags: 0, restorer: 0, mask: 0n });
			proc.kill(Signal.USR1);
			assert.equal(await asking, -Errno.EINTR);
			resolve();
			await setImmediate();
			assert.equal(audio.tracks[0].stopped, true);
			assert.equal(audio.contexts.length, 0);
		});

		test('unplugged', async () => {
			await setup(proc, capture);
			const reading = syscall(proc, 'read', capture, 2, -1);
			await setImmediate();
			audio.tracks[0].unplug();
			assert.equal(await reading, -Errno.EBADFD);
			assert.equal(await ioctl(proc, capture, Ioctl.Prepare), -Errno.EBADFD);
			await syscall(proc, 'close', capture);
			capture = await open(proc, capture_path, O_RDONLY);
			await setup(proc, capture);
		});

		test('requesting it', async () => {
			await request_microphone_access();
			assert.throws(() => fs.writeFileSync(request_path, '\n'), { code: 'ENOTSUP' });
			await assert.rejects(fs.promises.writeFile(request_path, 'nonsense'), { code: 'EINVAL' });
			await fs.promises.writeFile(request_path, '\n');
			assert.deepEqual([audio.microphone.prompts, audio.tracks.length], [2, 2]);
			audio.microphone.answer = 'denied';
			await assert.rejects(request_microphone_access(), { code: 'EACCES' });
		});
	});

	test('a script that can not be loaded', async () => {
		audio.missing_script = true;
		assert.equal(await ioctl(proc, fd, Ioctl.HwParams, hw_params(small)), -Errno.EIO);
		assert.equal(await state(proc, fd), State.OPEN);
	});

	suite('Mapping', () => {
		const page = 65536;
		const map = (length: number, offset: number = 0, flags: number = MapFlag.Shared): Call => ({
			name: 'SYS_mmap',
			args: [0, length, 3, flags, pcm, BigInt(offset)],
		});
		const command = (request: number, pointer: number = 0): Call => ({ name: 'SYS_ioctl', args: [pcm, request | 0, pointer] });
		const pcm = 3,
			path = 200,
			sync = 300,
			params = 512,
			sound = 2048;

		/** What the program starts with in its memory */
		function memory(name: string, access: asound.SndPcmAccess, appl_ptr: number): Uint8Array {
			const data = new Uint8Array(8192);
			data.set(new TextEncoder().encode(name), path);
			data.set(new Uint8Array(hw_params({ ...small, [Param.Access]: access }).buffer), params);
			data.set(new TextEncoder().encode('/sound'), 280);
			new asound.SndPcmSyncPtr(data.buffer, sync).appl_ptr = appl_ptr;
			new asound.SndPcmSyncPtr(data.buffer, sync).avail_min = 1;
			data.set(counting(1024), sound);
			return data;
		}

		async function run(calls: Call[], data: Uint8Array): Promise<{ results: number[]; memory: Uint8Array }> {
			const memory = await audio.until(run_program(assemble(calls, data, 8192)));
			return { results: Array.from(new BigInt64Array(memory.buffer, 0, calls.length), Number), memory };
		}

		test('playing out of the memory of a program', async () => {
			fs.writeFileSync('/sound', counting(1000));
			const { results } = await run(
				[
					{ name: 'SYS_open', args: [path, O_RDWR, 0] },
					map(4096),
					command(Ioctl.HwParams, params),
					map(4096, asound.SndPcmMmapOffset.StatusOld),
					map(4096, asound.SndPcmMmapOffset.ControlNew),
					map(8192),
					map(4096, 0, MapFlag.Private),
					map(4096),
					map(4096),
					command(Ioctl.HwFree),
					command(Ioctl.Prepare),
					{ name: 'SYS_open', args: [280, O_RDONLY, 0] },
					{ name: 'SYS_read', args: [4, page, 2000] },
					command(Ioctl.SyncPtr, sync),
					command(Ioctl.Start),
					command(Ioctl.Drain),
					{ name: 'SYS_munmap', args: [page, 4096] },
					command(Ioctl.HwFree),
				],
				memory(playback_path, Access.MMAP_INTERLEAVED, 1000)
			);
			assert.deepEqual(results, [
				...[pcm, -Errno.EBADFD, 0, -Errno.ENXIO, -Errno.ENXIO, -Errno.EINVAL, -Errno.EINVAL, page, -Errno.EBUSY],
				...[-Errno.EBADFD, 0, 4, 2000, 0, 0, 0, 0, 0],
			]);
			assert.deepEqual(sounds(), counted(1000));
		});

		test('programs that write instead', async () => {
			const { results } = await run(
				[{ name: 'SYS_open', args: [path, O_RDWR, 0] }, command(Ioctl.HwParams, params), map(4096)],
				memory(playback_path, Access.RW_INTERLEAVED, 0)
			);
			assert.deepEqual(results, [pcm, 0, -Errno.EINVAL]);
		});

		test('recording into the memory of a program', async () => {
			const data = memory(capture_path, Access.MMAP_INTERLEAVED, 0);
			new DataView(data.buffer).setInt32(160, pcm, true);
			new DataView(data.buffer).setUint16(164, EPOLLIN, true);

			const { results, memory: written } = await run(
				[
					{ name: 'SYS_open', args: [path, O_RDWR, 0] },
					command(Ioctl.HwParams, params),
					map(4096),
					command(Ioctl.Prepare),
					command(Ioctl.Start),
					{ name: 'SYS_poll', args: [160, 1, -1] },
					{ name: 'SYS_open', args: [280, 0o1102, 0o644] },
					{ name: 'SYS_write', args: [4, page, 400] },
					{ name: 'SYS_pread64', args: [4, 4096, 400, 0n] },
				],
				data
			);
			assert.deepEqual(results, [pcm, 0, page, 0, 0, 1, 4, 400, 400]);
			assert.deepEqual(
				Array.from(new Int16Array(written.buffer, 4096, 200)),
				Array.from({ length: 200 }, (_, i) => (i % 100) * 256)
			);
		});
	});
});

test('drivers that fail', async () => {
	const card = new SoundCard({ shortname: 'Broken' });
	const triggers: PcmTrigger[] = [];
	const ops: PcmOps = {
		open({ open_runtime: runtime }) {
			runtime.hw = {
				info: asound.SndPcmInfoFlag.Interleaved,
				formats: [Format.S16_LE],
				rates: [44100, 48000],
				rate_min: 44100,
				rate_max: 48000,
				channels_min: 1,
				channels_max: 1,
				buffer_bytes_max: 2048,
				period_bytes_min: 256,
				period_bytes_max: 1024,
				periods_min: 2,
				periods_max: 8,
			};
		},
		close() {},
		prepare() {},
		trigger(substream, command) {
			triggers.push(command);
			if (command == PcmTrigger.Start) throw Object.assign(new Error('Broken'), { errno: Errno.EIO, code: 'EIO' });
		},
		pointer: () => 0,
	};
	new Pcm(card, 1, { id: 'Broken', name: 'Broken', playback: { count: 1, ops } });
	assert.throws(() => new Pcm(card, 1, { id: 'Again', name: 'Again' }), { code: 'EBUSY' });
	card.register();

	const proc = make_process();
	const fd = await open(proc, '/dev/snd/pcmC0D1p');
	const { intervals } = await ask<asound.SndPcmHwParams>(proc, fd, Ioctl.HwRefine, hw_params({ [Param.Rate]: [45000, 96000] }));
	assert.equal(intervals[9], 48000);
	await setup(proc, fd);
	assert.equal(await write(proc, fd, counting(10)), 20);
	assert.equal(await ioctl(proc, fd, Ioctl.Start), -Errno.EIO);
	assert.deepEqual(triggers, [PcmTrigger.Start, PcmTrigger.Stop, PcmTrigger.Start, PcmTrigger.Stop]);
	assert.equal(await state(proc, fd), State.PREPARED);
	assert.equal(await ioctl(proc, fd, Ioctl.Pause, 1), -Errno.ENOSYS);
	proc.exit();
	await proc.exited;
	card.disconnect();
});
