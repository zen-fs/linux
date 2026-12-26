// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_APPEND, O_NONBLOCK, O_RDONLY, O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import type { RawMidiOps } from '@zenfs/linux';
import { EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLOUT, RawMidi, request_midi_access, snd, SoundCard, wait_for_device_probe, web_midi } from '@zenfs/linux';
import * as asound from '@zenfs/linux/uapi/asound';
import { gather_ioctl, ioctl_layout } from '@zenfs/linux/uapi/ioctl';
import { Errno } from 'kerium';
import { decodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, suite, test } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { boot, make_memory, make_process, region_of, syscall } from './common.ts';

interface Hardware {
	id: string;
	name: string;
	manufacturer: string;
	type: 'input' | 'output';
	connected: boolean;
	/** Something other than the page is using it */
	in_use: boolean;
	sent: number[][];
	cleared: number;
}

/** Whether these bytes are one complete message, which is all `send` takes */
function is_message(data: number[]): boolean {
	const [status, ...rest] = data;
	if (status == 0xf0) return rest.pop() == 0xf7 && rest.every(byte => byte < 0x80);
	if (!(status >= 0x80) || !rest.every(byte => byte < 0x80)) return false;
	if (status >= 0xf4) return !rest.length;
	const length = status == 0xf1 || status == 0xf3 || (status >= 0xc0 && status < 0xe0) ? 1 : 2;
	return rest.length == length;
}

/** The MIDI system of a computer, and what the browser lets a page do with it */
class FakeMidi {
	public readonly hardware = new Map<string, Hardware>();
	public readonly accesses: FakeAccess[] = [];
	public permission = { midi: 'prompt', sysex: 'prompt' };
	public answer: 'granted' | 'denied' = 'granted';
	public prompts = 0;

	public readonly permissions = {
		query: ({ sysex }: { sysex: boolean }) => Promise.resolve({ state: sysex ? this.permission.sysex : this.permission.midi }),
	};

	public async requestMIDIAccess({ sysex = false } = {}): Promise<FakeAccess> {
		const names = sysex ? (['midi', 'sysex'] as const) : (['midi'] as const);
		if (names.some(name => this.permission[name] == 'prompt')) {
			this.prompts++;
			await setImmediate();
			for (const name of names) this.permission[name] = this.answer;
		}
		if (names.some(name => this.permission[name] == 'denied')) throw new DOMException('Denied', 'NotAllowedError');
		await setImmediate();
		const access = new FakeAccess(this, sysex);
		this.accesses.push(access);
		return access;
	}

	public plug(type: Hardware['type'], name: string, manufacturer = 'Acme', id = `${type}-${name}`): Hardware {
		const hardware = { id, name, manufacturer, type, connected: true, in_use: false, sent: [], cleared: 0 };
		this.hardware.set(id, hardware);
		for (const access of this.accesses) access.add(hardware, true);
		return hardware;
	}

	public unplug(hardware: Hardware): void {
		hardware.connected = false;
		for (const access of this.accesses) {
			const port = access.port(hardware.id);
			if (port.connection == 'open') port.connection = 'pending';
			access.dispatchEvent(new Event('statechange'));
		}
	}

	public play(hardware: Hardware, ...bytes: number[]): void {
		for (const access of this.accesses) {
			if (bytes[0] == 0xf0 && !access.sysexEnabled) continue;
			const port = access.port(hardware.id);
			if (port.connection != 'open') continue;
			for (const listener of port.listeners) listener({ data: new Uint8Array(bytes) });
		}
	}

	/** How many ports the page has open */
	public get open_ports(): number {
		return this.accesses.flatMap(access => [...access.inputs.values(), ...access.outputs.values()]).filter(port => port.connection == 'open')
			.length;
	}
}

class FakeAccess extends EventTarget {
	public readonly inputs = new Map<string, FakePort>();
	public readonly outputs = new Map<string, FakePort>();
	public readonly sysexEnabled: boolean;

	public constructor(midi: FakeMidi, sysex: boolean) {
		super();
		this.sysexEnabled = sysex;
		for (const hardware of midi.hardware.values()) if (hardware.connected) this.add(hardware, false);
	}

	public add(hardware: Hardware, notify: boolean): void {
		this[hardware.type == 'input' ? 'inputs' : 'outputs'].set(hardware.id, new FakePort(this, hardware));
		if (notify) this.dispatchEvent(new Event('statechange'));
	}

	public port(id: string): FakePort {
		return (this.inputs.get(id) ?? this.outputs.get(id))!;
	}
}

class FakePort {
	public connection: 'open' | 'closed' | 'pending' = 'closed';
	readonly #access: FakeAccess;
	readonly #hardware: Hardware;

	public readonly listeners = new Set<(event: Pick<MIDIMessageEvent, 'data'>) => void>();

	public constructor(access: FakeAccess, hardware: Hardware) {
		this.#access = access;
		this.#hardware = hardware;
	}

	public get id(): string {
		return this.#hardware.id;
	}

	public get name(): string {
		return this.#hardware.name;
	}

	public get manufacturer(): string {
		return this.#hardware.manufacturer;
	}

	public get state(): 'connected' | 'disconnected' {
		return this.#hardware.connected ? 'connected' : 'disconnected';
	}

	#change(connection: this['connection']): void {
		if (this.connection == connection) return;
		this.connection = connection;
		queueMicrotask(() => this.#access.dispatchEvent(new Event('statechange')));
	}

	public async open(): Promise<this> {
		await setImmediate();
		if (this.state == 'disconnected') {
			this.#change('pending');
			return this;
		}
		if (this.#hardware.in_use) throw new DOMException('In use', 'NotAllowedError');
		this.#change('open');
		return this;
	}

	public async close(): Promise<this> {
		await setImmediate();
		if (this.state == 'disconnected') throw new DOMException('Disconnected', 'InvalidStateError');
		this.#change('closed');
		return this;
	}

	public addEventListener(type: 'midimessage', listener: (event: Pick<MIDIMessageEvent, 'data'>) => void): void {
		this.listeners.add(listener);
		if (this.connection == 'closed') void this.open();
	}

	public removeEventListener(type: 'midimessage', listener: (event: Pick<MIDIMessageEvent, 'data'>) => void): void {
		this.listeners.delete(listener);
	}

	public send(data: number[]): void {
		if (!is_message(data)) throw new TypeError('Invalid message');
		if (data[0] == 0xf0 && !this.#access.sysexEnabled) throw new DOMException('No sysex', 'NotAllowedError');
		if (this.state == 'disconnected') throw new DOMException('Disconnected', 'InvalidStateError');
		this.#hardware.sent.push(data);
	}

	public clear(): void {
		this.#hardware.cleared++;
	}
}

let midi: FakeMidi;

/** Load the driver with whatever `midi` has */
async function load(): Promise<void> {
	Object.defineProperties(navigator, {
		requestMIDIAccess: { value: midi.requestMIDIAccess.bind(midi), configurable: true },
		permissions: { value: midi.permissions, configurable: true },
	});
	await web_midi.init();
	await wait_for_device_probe();
}

async function unload(): Promise<void> {
	if (web_midi.state == 'live') await web_midi.dispose();
	for (const name of ['requestMIDIAccess', 'permissions']) Reflect.deleteProperty(navigator, name);
}

const midi_path = '/dev/snd/midiC0D0',
	control_path = '/dev/snd/controlC0',
	request_path = '/sys/devices/platform/webmidi/request';

const nodes = (): string[] => (fs.existsSync('/dev/snd') ? fs.readdirSync('/dev/snd').sort() : []);

const settled = (): Promise<void> => setTimeout(150);

type Process = ReturnType<typeof make_process>;

const open = (proc: Process, flags: number, path = midi_path): Promise<number> => syscall(proc, 'open', path, flags, 0);
const write = (proc: Process, fd: number, ...bytes: number[]): Promise<number> => syscall(proc, 'write', fd, new Uint8Array(bytes), -1);
const ioctl = (proc: Process, fd: number, command: number, argument?: unknown): Promise<number> => syscall(proc, 'ioctl', fd, command, argument);

async function read(proc: Process, fd: number, count = 100): Promise<number[]> {
	const length = await syscall(proc, 'read', fd, count, -1);
	assert.ok(length >= 0, `read failed: ${length}`);
	return [...region_of(proc)];
}

function answer<T>(proc: Process, command: number): T {
	const { answer } = ioctl_layout(command)!;
	return (answer as { decode(bytes: Uint8Array): T }).decode(region_of(proc));
}

before(async () => {
	await boot();
	await snd.init();
});

after(() => snd.dispose());

suite('ABI', () => {
	test('ioctl numbers', () => {
		const numbers = [
			[asound.SndControlIoctl.ProtocolVersion, 0x80045500],
			[asound.SndControlIoctl.CardInfo, 0x81785501],
			[asound.SndControlIoctl.ElementList, 0xc0485510],
			[asound.SndControlIoctl.SubscribeEvents, 0xc0045516],
			[asound.SndControlIoctl.RawmidiNextDevice, 0xc0045540],
			[asound.SndControlIoctl.RawmidiInfo, 0xc10c5541],
			[asound.SndControlIoctl.RawmidiPreferSubdevice, 0x40045542],
			[asound.SndRawmidiIoctl.ProtocolVersion, 0x80045700],
			[asound.SndRawmidiIoctl.Info, 0x810c5701],
			[asound.SndRawmidiIoctl.UserProtocolVersion, 0x40045702],
			[asound.SndRawmidiIoctl.Parameters, 0xc0205710],
			[asound.SndRawmidiIoctl.Status, 0xc0305720],
			[asound.SndRawmidiIoctl.Drop, 0x40045730],
			[asound.SndRawmidiIoctl.Drain, 0x40045731],
			[asound.SNDRV_CTL_VERSION, 0x2000a],
			[asound.SNDRV_RAWMIDI_VERSION, 0x20005],
		];
		for (const [actual, expected] of numbers) assert.equal(actual, expected);
	});

	/** From compiling Linux's header with `clang --target=wasm32` */
	const layouts = [
		[asound.SndCtlCardInfo, 376, { id: 8, driver: 24, name: 40, longname: 72, mixername: 168, components: 248 }],
		[asound.SndCtlElemList, 72, { used: 8, pids: 16 }],
		[asound.SndRawmidiInfo, 268, { flags: 16, id: 20, name: 84, subname: 164, subdevices_count: 196, tied_device: 204 }],
		[asound.SndRawmidiParams, 32, { buffer_size: 4, avail_min: 8, mode: 16, reserved: 20 }],
		[asound.SndRawmidiStatus, 48, { tstamp_sec: 8, avail: 24, xruns: 28, reserved: 32 }],
		[asound.SndRawmidiFramingTstamp, 32, { length: 1, tv_nsec: 4, tv_sec: 8, data: 16 }],
	] as const;

	for (const [Struct, size, offsets] of layouts) {
		test(Struct.name, () => {
			assert.equal(Struct.size, size);
			const actual = Struct.fields.filter(({ name }) => name in offsets).map(({ name, offset }) => [name, offset]);
			assert.deepEqual(Object.fromEntries(actual), offsets);
		});
	}
});

test('the info ioctl passes its stream from WebAssembly', () => {
	const memory = make_memory();
	const info = new Uint8Array(asound.SndRawmidiInfo.size).fill(1);
	memory.write(16, info);
	assert.deepEqual(gather_ioctl(asound.SndRawmidiIoctl.Info, 16, memory), info);
});

suite('Permission', () => {
	beforeEach(() => void (midi = new FakeMidi()));
	afterEach(unload);

	test('is not prompted for at boot', async () => {
		midi.plug('input', 'Keys');
		await load();
		assert.equal(midi.prompts, 0);
		assert.deepEqual(nodes(), []);
		assert.equal(fs.readFileSync('/proc/asound/cards', 'utf8'), '--- no soundcards ---\n');
	});

	test('that was granted before is used at boot', async () => {
		midi.permission = { midi: 'granted', sysex: 'granted' };
		midi.plug('input', 'Keys');
		await load();
		assert.equal(midi.prompts, 0);
		assert.equal(midi.accesses[0].sysexEnabled, true);
		assert.deepEqual(nodes(), ['controlC0', 'midiC0D0']);
	});

	test('can be requested, more than once', async () => {
		midi.plug('input', 'Keys');
		const output = midi.plug('output', 'Keys');
		await load();
		await request_midi_access();
		assert.deepEqual(nodes(), ['controlC0', 'midiC0D0']);

		const proc = make_process();
		const fd = await open(proc, O_WRONLY);
		assert.equal(await write(proc, fd, 0xf0, 1, 0xf7), -Errno.EPERM);
		assert.equal(await write(proc, fd, 0x90, 1, 2, 0xf0, 1, 0xf7), 3);
		await syscall(proc, 'close', fd);

		await request_midi_access({ sysex: true });
		await request_midi_access();
		assert.deepEqual(nodes(), ['controlC0', 'midiC0D0']);

		const upgraded = await open(proc, O_WRONLY);
		assert.equal(await write(proc, upgraded, 0xf0, 1, 0xf7), 3);
		assert.deepEqual(output.sent, [
			[0x90, 1, 2],
			[0xf0, 1, 0xf7],
		]);
		proc.exit();
		await proc.exited;
		assert.equal(midi.open_ports, 0);
	});

	test('can be requested through sysfs', async () => {
		midi.plug('input', 'Keys');
		await load();
		assert.throws(() => fs.writeFileSync(request_path, '\n'), { code: 'ENOTSUP' });
		await assert.rejects(fs.promises.writeFile(request_path, 'nonsense'), { code: 'EINVAL' });
		assert.equal(midi.prompts, 0);
		await fs.promises.writeFile(request_path, 'sysex\n');
		assert.equal(midi.accesses[0].sysexEnabled, true);
		assert.deepEqual(nodes(), ['controlC0', 'midiC0D0']);
	});

	test('can be refused', async () => {
		midi.answer = 'denied';
		await load();
		await assert.rejects(request_midi_access(), { code: 'EACCES' });
		await assert.rejects(fs.promises.writeFile(request_path, '\n'), { code: 'EACCES' });
	});

	test('that comes after the module is gone is not used', async () => {
		midi.plug('input', 'Keys');
		await load();
		const requesting = request_midi_access();
		await web_midi.dispose();
		await assert.rejects(requesting, { code: 'ENODEV' });
		assert.deepEqual(nodes(), []);
	});
});

test('a host without the API', async () => {
	Object.defineProperty(navigator, 'requestMIDIAccess', { value: undefined, configurable: true });
	await web_midi.init();
	assert.equal(fs.existsSync('/sys/devices/platform/webmidi'), false);
	await assert.rejects(request_midi_access(), { code: 'ENODEV' });
	await web_midi.dispose();
});

suite('Instruments', () => {
	let input: Hardware, output: Hardware;

	beforeEach(async () => {
		midi = new FakeMidi();
		midi.permission = { midi: 'granted', sysex: 'granted' };
		input = midi.plug('input', 'Acme Keys 49');
		output = midi.plug('output', 'Acme Keys 49');
		await load();
	});

	afterEach(async () => {
		await unload();
		await setImmediate();
		assert.deepEqual(nodes(), []);
	});

	test('sysfs and procfs', () => {
		assert.equal(fs.statSync(midi_path).rdev, (116 << 20) | 8);
		assert.equal(fs.statSync(control_path).rdev, 116 << 20);
		assert.equal(fs.readFileSync('/sys/class/sound/card0/id', 'utf8'), 'A49\n');
		assert.equal(fs.readFileSync('/sys/class/sound/card0/number', 'utf8'), '0\n');
		assert.equal(fs.realpathSync('/sys/class/sound/midiC0D0'), '/sys/devices/platform/webmidi/sound/card0/midiC0D0');
		assert.equal(
			fs.readFileSync('/proc/asound/cards', 'utf8'),
			' 0 [A49            ]: Web-MIDI - Acme Keys 49\n                      Acme Acme Keys 49\n'
		);
		assert.equal(fs.readFileSync('/proc/asound/devices', 'utf8'), '  0: [ 0]   : control\n  8: [ 0- 0]: raw midi\n');
		assert.match(fs.readFileSync('/proc/asound/version', 'utf8'), /^Advanced Linux Sound Architecture Driver Version k/);
		assert.match(fs.readFileSync('/proc/asound/A49/midi0', 'utf8'), /^Acme Keys 49\n\nOutput 0\n {2}Tx bytes {5}: 0\nInput 0\n/);

		fs.writeFileSync('/sys/class/sound/card0/id', 'Piano\n');
		assert.equal(fs.readFileSync('/proc/asound/Piano/id', 'utf8'), 'Piano\n');
		assert.equal(fs.existsSync('/proc/asound/A49'), false);
		assert.throws(() => fs.writeFileSync('/sys/class/sound/card0/id', 'a b'), { code: 'EINVAL' });
		assert.throws(() => fs.writeFileSync('/sys/class/sound/card0/id', 'cards'), { code: 'EEXIST' });
	});

	test('what `amidi -l` asks', async () => {
		const proc = make_process();
		const fd = await open(proc, O_RDONLY, control_path);

		await ioctl(proc, fd, asound.SndControlIoctl.ProtocolVersion);
		assert.equal(answer(proc, asound.SndControlIoctl.ProtocolVersion), 0x2000a);

		assert.equal(await ioctl(proc, fd, asound.SndControlIoctl.CardInfo), 0);
		const card = answer<asound.SndCtlCardInfo>(proc, asound.SndControlIoctl.CardInfo);
		assert.deepEqual([card.card, card.id, card.driver, card.name], [0, 'A49', 'Web-MIDI', 'Acme Keys 49']);

		for (const [previous, next] of [
			[-1, 0],
			[0, -1],
		]) {
			assert.equal(await ioctl(proc, fd, asound.SndControlIoctl.RawmidiNextDevice, previous), 0);
			assert.equal(answer(proc, asound.SndControlIoctl.RawmidiNextDevice), next);
		}

		const ask = (fields: object): Promise<number> =>
			ioctl(proc, fd, asound.SndControlIoctl.RawmidiInfo, { device: 0, subdevice: 0, stream: 1, ...fields });
		assert.equal(await ask({}), 0);
		const info = answer<asound.SndRawmidiInfo>(proc, asound.SndControlIoctl.RawmidiInfo);
		assert.deepEqual([info.stream, info.flags, info.name, info.subdevices_count, info.subdevices_avail], [1, 7, 'Acme Keys 49', 1, 1]);
		assert.equal(await ask({ device: 1 }), -Errno.ENXIO);
		assert.equal(await ask({ subdevice: 1 }), -Errno.ENXIO);
		assert.equal(await ask({ stream: 2 }), -Errno.EINVAL);

		assert.equal(await ioctl(proc, fd, asound.SndControlIoctl.ElementList, { offset: 0, space: 4, pids: 64 }), 0);
		const list = answer<asound.SndCtlElemList>(proc, asound.SndControlIoctl.ElementList);
		assert.deepEqual([list.space, list.used, list.count, list.pids], [4, 0, 0, 64]);

		assert.equal(await syscall(proc, 'read', fd, 100, -1), -Errno.EBADFD);
		await ioctl(proc, fd, asound.SndControlIoctl.SubscribeEvents, 1);
		const reading = syscall(proc, 'read', fd, 100, -1);
		midi.unplug(input);
		assert.equal(await reading, -Errno.ENODEV);
		assert.equal(await ioctl(proc, fd, asound.SndControlIoctl.ProtocolVersion), -Errno.ENODEV);
		proc.exit();
	});

	test('output is cut into messages', async () => {
		const proc = make_process();
		const fd = await open(proc, O_WRONLY);
		assert.equal(await write(proc, fd, 5, 0x90, 60, 100, 62), 5);
		assert.equal(await write(proc, fd, 0xf8, 101, 0xc1, 7, 8), 5);
		assert.equal(await write(proc, fd, 0xf0, 1, 2), 3);
		assert.equal(await write(proc, fd, 3, 0xfe, 4), 3);
		assert.deepEqual(output.sent.splice(0), [[0x90, 60, 100], [0xf8], [0x90, 62, 101], [0xc1, 7], [0xc1, 8], [0xfe]]);
		assert.equal(await write(proc, fd, 0xf7, 9, 0xf2, 1, 2, 3, 0xf3, 4, 0xf6, 0xf5, 0xf7, 0xf1, 0xf0, 1, 0x80, 1, 2), 17);
		assert.deepEqual(output.sent.splice(0), [[0xf0, 1, 2, 3, 4, 0xf7], [0xf2, 1, 2], [0xf3, 4], [0xf6], [0x80, 1, 2]]);

		const large = new Array<number>(10_000).fill(1);
		assert.equal(await write(proc, fd, 0xf0, ...large, 0xf7), 10_002);
		assert.equal(output.sent[0].length, 10_002);
		proc.exit();
	});

	test('dropping and draining output', async () => {
		const proc = make_process();
		const fd = await open(proc, O_WRONLY);
		await write(proc, fd, 0x90, 1);
		assert.equal(await ioctl(proc, fd, asound.SndRawmidiIoctl.Drop, 0), 0);
		assert.equal(output.cleared, 1);
		await write(proc, fd, 2, 0x90, 3, 4);
		assert.deepEqual(output.sent, [[0x90, 3, 4]]);
		assert.equal(await ioctl(proc, fd, asound.SndRawmidiIoctl.Drain, 0), 0);
		assert.equal(output.cleared, 1);
		assert.equal(await ioctl(proc, fd, asound.SndRawmidiIoctl.Drain, 1), -Errno.EINVAL);
		assert.equal(await ioctl(proc, fd, asound.SndRawmidiIoctl.Drop, 1), -Errno.EINVAL);

		await ioctl(proc, fd, asound.SndRawmidiIoctl.Parameters, { stream: 0, buffer_size: 64, avail_min: 1, no_active_sensing: 0 });
		await syscall(proc, 'close', fd);
		assert.deepEqual(output.sent.at(-1), [0xfe]);
		proc.exit();
	});

	test('input', async () => {
		const proc = make_process();
		const fd = await open(proc, O_RDONLY | O_NONBLOCK);
		midi.play(input, 0x90, 9, 9);
		assert.equal(await syscall(proc, 'read', fd, 10, -1), -Errno.EAGAIN);
		midi.play(input, 0x90, 1, 2);
		midi.play(input, 0xf0, 1, 0xf7);
		assert.deepEqual(await read(proc, fd, 4), [0x90, 1, 2, 0xf0]);
		assert.deepEqual(await read(proc, fd), [1, 0xf7]);

		const params = { stream: 1, buffer_size: 32, avail_min: 4, mode: 0 };
		assert.equal(await ioctl(proc, fd, asound.SndRawmidiIoctl.Parameters, { ...params, buffer_size: 31 }), -Errno.EINVAL);
		assert.equal(await ioctl(proc, fd, asound.SndRawmidiIoctl.Parameters, { ...params, avail_min: 33 }), -Errno.EINVAL);
		assert.equal(await ioctl(proc, fd, asound.SndRawmidiIoctl.Parameters, params), 0);

		assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLIN }], 0), 0);
		midi.play(input, 0xc0, 1);
		assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLIN }], 0), 0);
		for (let i = 0; i < 11; i++) midi.play(input, 0x90, i, 1);
		assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLIN }], 0), 1);

		for (const xruns of [3, 0]) {
			assert.equal(await ioctl(proc, fd, asound.SndRawmidiIoctl.Status, { stream: 1 }), 0);
			const status = answer<asound.SndRawmidiStatus>(proc, asound.SndRawmidiIoctl.Status);
			assert.deepEqual([status.stream, status.avail, status.xruns], [1, 32, xruns]);
		}
		assert.equal(await ioctl(proc, fd, asound.SndRawmidiIoctl.Status, { stream: 0 }), -Errno.EINVAL);
		assert.equal((await read(proc, fd)).length, 32);
		proc.exit();
	});

	test('input with timestamps', async () => {
		const proc = make_process();
		const fd = await open(proc, O_RDONLY);
		const params = { stream: 1, buffer_size: 64, avail_min: 1, mode: 1 | (1 << 3) };
		await ioctl(proc, fd, asound.SndRawmidiIoctl.UserProtocolVersion, asound.SNDRV_RAWMIDI_VERSION);
		assert.equal(await ioctl(proc, fd, asound.SndRawmidiIoctl.Parameters, params), 0);
		const reading = read(proc, fd);
		await setImmediate();
		midi.play(input, 0x90, 1, 2);
		const frame = new asound.SndRawmidiFramingTstamp(new Uint8Array(await reading).buffer);
		assert.deepEqual([frame.frame_type, frame.length, ...frame.data.subarray(0, 4)], [0, 3, 0x90, 1, 2, 0]);
		assert.ok(Math.abs(Number(frame.tv_sec) - Date.now() / 1000) < 5);
		proc.exit();
	});

	test('one user at a time for each direction', async () => {
		const [first, second] = [make_process(), make_process()];
		const reader = await open(first, O_RDONLY);
		assert.equal(await open(second, O_RDWR | O_NONBLOCK), -Errno.EBUSY);
		assert.ok((await open(second, O_WRONLY | O_NONBLOCK)) >= 0);
		assert.equal(await open(second, O_WRONLY | O_APPEND), -Errno.EINVAL);

		const waiting = open(second, O_RDONLY);
		await setImmediate();
		await syscall(first, 'close', reader);
		assert.ok((await waiting) >= 0);
		first.exit();
		second.exit();
		await second.exited;
		assert.equal(midi.open_ports, 0);
	});

	test('sharing output with `O_APPEND`', async () => {
		const [first, second] = [make_process(), make_process()];
		const flags = O_WRONLY | O_APPEND | O_NONBLOCK;
		const [one, two] = await Promise.all([open(first, flags), open(second, flags)]);
		assert.ok(one >= 0 && two >= 0);
		assert.equal(await open(second, O_WRONLY | O_NONBLOCK), -Errno.EBUSY);
		const params = { stream: 0, buffer_size: 64, avail_min: 1, no_active_sensing: 1 };
		assert.equal(await ioctl(first, one, asound.SndRawmidiIoctl.Parameters, params), -Errno.EBUSY);
		assert.equal(await syscall(first, 'write', one, new Uint8Array(5000), -1), -Errno.EIO);
		await write(first, one, 0x90, 1, 2);
		await syscall(first, 'close', one);
		await write(second, two, 0x91, 1, 2);
		assert.deepEqual(output.sent, [
			[0x90, 1, 2],
			[0x91, 1, 2],
		]);
		first.exit();
		second.exit();
	});

	test('a port something else is using', async () => {
		input.in_use = true;
		const proc = make_process();
		assert.equal(await open(proc, O_RDWR), -Errno.EBUSY);
		assert.equal(midi.open_ports, 0);
		input.in_use = false;
		assert.ok((await open(proc, O_RDWR | O_NONBLOCK)) >= 0);
		proc.exit();
	});

	test('unplugging and plugging back in', async () => {
		const proc = make_process();
		const fd = await open(proc, O_RDWR);
		assert.equal(await syscall(proc, 'poll', [{ fd, events: EPOLLIN | EPOLLOUT }], 0), 1);
		const readers = [syscall(proc, 'read', fd, 10, -1), syscall(proc, 'read', fd, 10, -1)];
		const waiting = open(make_process(), O_RDONLY);
		await setImmediate();

		midi.unplug(input);
		midi.unplug(output);
		assert.deepEqual(await Promise.all(readers), [-Errno.ENODEV, -Errno.ENODEV]);
		assert.equal(await waiting, -Errno.ENODEV);
		assert.deepEqual(nodes(), []);
		assert.equal(await syscall(proc, 'poll', [{ fd, events: 0 }], 0), 1);
		assert.equal(new Uint16Array(region_of(proc).buffer)[0], EPOLLERR | EPOLLHUP);
		assert.equal(await write(proc, fd, 0x90, 1, 2), -Errno.ENODEV);
		assert.equal(await ioctl(proc, fd, asound.SndRawmidiIoctl.ProtocolVersion), -Errno.ENODEV);

		midi.plug('input', 'Acme Keys 49');
		await setTimeout(20);
		midi.plug('output', 'Acme Keys 49');
		await settled();
		assert.deepEqual(nodes(), ['controlC0', 'midiC0D0']);
		assert.equal(await write(proc, fd, 0x90, 1, 2), -Errno.ENODEV);

		const again = await open(proc, O_RDWR);
		assert.equal(await syscall(proc, 'close', fd), 0);
		assert.equal(await write(proc, again, 0x90, 1, 2), 3);
		proc.exit();
		await proc.exited;
	});

	test('unplugging while a port is being opened', async () => {
		const proc = make_process();
		const opening = open(proc, O_RDWR);
		midi.unplug(output);
		assert.equal(await opening, -Errno.ENODEV);
		await settled();
		// Half of it is still there
		assert.deepEqual(nodes(), ['controlC0', 'midiC0D0']);
		assert.equal(await open(proc, O_WRONLY), -Errno.ENXIO);
		proc.exit();
	});

	test('several instruments', async () => {
		midi.plug('output', 'Synth', 'Other');
		midi.plug('input', 'Synth', 'Acme');
		midi.plug('input', 'Acme Keys 49', 'Acme', 'second-input');
		midi.plug('output', 'Acme Keys 49', 'Acme', 'second-output');
		for (let i = 0; i < 6; i++) midi.plug('input', 'Many ' + i);
		await settled();
		const ids = fs.readdirSync('/sys/class/sound').filter(name => name.startsWith('card'));
		assert.equal(ids.length, 8);
		assert.match(fs.readFileSync('/proc/asound/cards', 'utf8'), /\[Synth +\][^]*\[A49_1 +\]/);
	});

	test('calls from the page', async () => {
		assert.throws(() => fs.writeFileSync(midi_path, 'a'), { code: 'EAGAIN' });
		await fs.promises.writeFile(midi_path, new Uint8Array([0x90, 1, 2]));
		fs.writeFileSync(midi_path, new Uint8Array([3, 4]));
		assert.deepEqual(output.sent, [
			[0x90, 1, 2],
			[0x90, 3, 4],
		]);

		const fd = fs.openSync(midi_path, 'r');
		assert.throws(() => fs.readSync(fd, new Uint8Array(3)), { code: 'EAGAIN' });
		midi.play(input, 0x80, 1, 2);
		const buffer = new Uint8Array(3);
		assert.equal(fs.readSync(fd, buffer), 3);
		assert.deepEqual([...buffer], [0x80, 1, 2]);
		fs.closeSync(fd);
	});

	test('calls from the page for a port with one direction', async () => {
		const synth = midi.plug('output', 'Synth');
		await settled();
		await fs.promises.writeFile('/dev/snd/midiC1D0', new Uint8Array([0xc0, 1]));
		assert.deepEqual(synth.sent, [[0xc0, 1]]);
	});

	test('unloading the module', async () => {
		const proc = make_process();
		const fd = await open(proc, O_RDWR);
		const reading = syscall(proc, 'read', fd, 10, -1);
		await setImmediate();
		await web_midi.dispose();
		assert.equal(await reading, -Errno.ENODEV);
		assert.deepEqual(nodes(), []);
		await setTimeout(5);
		assert.equal(midi.open_ports, 0);
		midi.plug('input', 'Late');
		await settled();
		assert.deepEqual(nodes(), []);
		await syscall(proc, 'close', fd);
		proc.exit();
	});
});

suite('A driver that plays slowly', () => {
	let card: SoundCard, rawmidi: RawMidi;

	const ops: RawMidiOps = { open() {}, close() {}, trigger() {} };

	beforeEach(() => {
		card = new SoundCard({ shortname: 'Slow' });
		rawmidi = new RawMidi(card, 0, { id: 'slow', name: 'Slow', outputs: [{ name: 'Slow', ops }] });
		card.register();
	});

	afterEach(() => card.disconnect());

	test('writes wait for room and closing waits for the rest', async () => {
		const proc = make_process();
		const fd = await open(proc, O_WRONLY);
		await ioctl(proc, fd, asound.SndRawmidiIoctl.Parameters, { stream: 0, buffer_size: 32, avail_min: 1, no_active_sensing: 1 });
		assert.equal(await syscall(proc, 'write', fd, new Uint8Array(40), -1), 32);
		const writing = write(proc, fd, 1);
		await setImmediate();

		const [substream] = rawmidi.streams[asound.SndRawmidiStream.Output];
		substream.transmit_ack(20);
		assert.equal(await writing, 1);
		await ioctl(proc, fd, asound.SndRawmidiIoctl.Status, { stream: 0 });
		assert.equal(answer<asound.SndRawmidiStatus>(proc, asound.SndRawmidiIoctl.Status).avail, 19);

		const closing = syscall(proc, 'close', fd);
		await setImmediate();
		assert.deepEqual([...substream.transmit_peek(100)], [...new Array<number>(12).fill(0), 1]);
		assert.equal(await open(proc, O_WRONLY | O_NONBLOCK), -Errno.EBUSY);
		substream.transmit_ack(13);
		assert.equal(await closing, 0);
		assert.ok((await open(proc, O_WRONLY | O_NONBLOCK)) >= 0);
		proc.exit();
		await proc.exited;
	});

	test('draining fails when nothing moves', async () => {
		const proc = make_process();
		const fd = await open(proc, O_WRONLY);
		await write(proc, fd, 1, 2, 3);
		assert.equal(await ioctl(proc, fd, asound.SndRawmidiIoctl.Drain, 0), -Errno.EIO);
		proc.exit();
	});

	test('its card can be the only one with its number', () => {
		assert.throws(() => new SoundCard({ number: 0 }), { code: 'EBUSY' });
		assert.throws(() => new SoundCard({ number: 8 }), { code: 'ENODEV' });
		assert.equal(decodeUTF8(new Uint8Array(fs.readFileSync('/proc/asound/card0/id'))), 'Slow\n');
	});
});
