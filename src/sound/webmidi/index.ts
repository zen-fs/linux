// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import { warn } from 'kerium/log';
import { Device } from '../../device.js';
import type { PlatformDevice } from '../../drivers/base/platform.js';
import { PlatformDriver } from '../../drivers/base/platform.js';
import { Module } from '../../module.js';
import { SoundCard } from '../core/init.js';
import { RawMidi } from '../core/rawmidi.js';
import { snd } from '../index.js';
import type { MIDIAccessLike, MIDINavigator, MIDIOptionsLike, MIDIPortLike } from './api.js';
import { access_errors, midi_error } from './api.js';
import { InputOps, OutputOps } from './port.js';

export type * from './api.js';

/**
 * How long to wait after a port shows up for the rest of its instrument, in milliseconds.
 * A USB hub waits this long too, i.e. `HUB_DEBOUNCE_STABLE`.
 */
const settle_time = 100;

/** An instrument that has a card */
interface Instrument {
	card: SoundCard;
	/** The ids of its ports */
	ports: string[];
	/** Close its ports, whether or not anything still has the card open */
	close(): void;
}

const instruments = new Set<Instrument>();

let access: MIDIAccessLike | undefined;

let settling: ReturnType<typeof setTimeout> | undefined;

/** The driver, created when the module is loaded since the platform bus does not exist before then. */
export let web_midi_driver: PlatformDriver | undefined;

/** The device standing in for the Web MIDI API itself, which the cards hang off */
export let web_midi_device: PlatformDevice | undefined;

function midi_navigator(): MIDINavigator {
	return navigator as Navigator & MIDINavigator;
}

function add_instrument(input: MIDIPortLike | undefined, output: MIDIPortLike | undefined): void {
	const { name, manufacturer } = (input ?? output)!;
	const shortname = name || 'MIDI';

	const input_ops = input && new InputOps(input.id, () => access);
	const output_ops = output && new OutputOps(output.id, () => access);

	const card = new SoundCard({
		parent: web_midi_device,
		driver: 'Web-MIDI',
		shortname,
		longname: manufacturer ? `${manufacturer} ${shortname}` : shortname,
	});

	new RawMidi(card, 0, {
		id: 'Web MIDI',
		name: shortname,
		inputs: input_ops && [{ name: shortname, ops: input_ops }],
		outputs: output_ops && [{ name: shortname, ops: output_ops }],
	});

	card.register();

	instruments.add({
		card,
		ports: [input, output].flatMap(port => port?.id ?? []),
		close() {
			for (const ops of [input_ops, output_ops]) ops?.close().catch(error => warn(`webmidi: ${shortname}: failed to close: ${error}`));
		},
	});
}

function remove_instrument(instrument: Instrument): void {
	instruments.delete(instrument);
	instrument.card.disconnect();
	instrument.close();
}

function connected<Port extends MIDIPortLike>(ports: ReadonlyMap<string, Port>): Port[] {
	return [...ports.values()].filter(port => port.state == 'connected');
}

/** The ports that are connected but aren't part of a card */
function new_ports(): { inputs: MIDIPortLike[]; outputs: MIDIPortLike[] } {
	const known = new Set([...instruments].flatMap(({ ports }) => ports));
	return {
		inputs: access ? connected(access.inputs).filter(({ id }) => !known.has(id)) : [],
		outputs: access ? connected(access.outputs).filter(({ id }) => !known.has(id)) : [],
	};
}

/** Make cards for the ports that don't have one, with an input and an output on the same card if they look like one instrument */
function plug(): void {
	const { inputs, outputs } = new_ports();

	const pairs: [input: MIDIPortLike | undefined, output: MIDIPortLike | undefined][] = inputs.map(input => {
		const index = outputs.findIndex(({ name, manufacturer }) => name === input.name && manufacturer === input.manufacturer);
		return [input, index < 0 ? undefined : outputs.splice(index, 1)[0]];
	});

	for (const [input, output] of [...pairs, ...outputs.map(output => [undefined, output] as const)]) {
		try {
			add_instrument(input, output);
		} catch (error) {
			warn(`webmidi: ${(input ?? output)?.name}: ${String(error)}`);
		}
	}
}

/** Remove the cards of ports that went away */
function unplug(): void {
	const present = new Set(access && [...connected(access.inputs), ...connected(access.outputs)].map(({ id }) => id));
	for (const instrument of [...instruments]) {
		if (!instrument.ports.every(id => present.has(id))) remove_instrument(instrument);
	}
}

/** This is also called when a port is opened or closed */
function on_state_change(): void {
	unplug();

	const { inputs, outputs } = new_ports();
	if (!inputs.length && !outputs.length) return;
	clearTimeout(settling);
	settling = setTimeout(plug, settle_time);
}

/** Use what the browser gave us, unless we already have more than that */
function attach(granted: MIDIAccessLike): void {
	if (!access || granted.sysexEnabled || !access.sysexEnabled) {
		access?.removeEventListener('statechange', on_state_change);
		access = granted;
		access.addEventListener('statechange', on_state_change);
	}

	clearTimeout(settling);
	unplug();
	plug();
}

async function is_granted(sysex: boolean): Promise<boolean> {
	try {
		const status = await midi_navigator().permissions?.query({ name: 'midi', sysex });
		return status?.state == 'granted';
	} catch {
		// The browser doesn't know about the permission
		return false;
	}
}

/**
 * Ask for access to MIDI instruments, which then get sound cards.
 * The browser may only allow this in response to something the user did, like a click.
 * @param options `sysex` asks for permission to send and receive system exclusive messages
 * @throws ENODEV when the browser doesn't have the Web MIDI API, or the driver isn't loaded
 * @throws EACCES when the user or the browser refuses
 */
export async function request_midi_access(options: MIDIOptionsLike = {}): Promise<void> {
	const host = midi_navigator();
	const device = web_midi_device;
	if (!host.requestMIDIAccess || !device?.driver) throw withErrno('ENODEV');

	let granted: MIDIAccessLike;
	try {
		granted = await host.requestMIDIAccess({ sysex: !!options.sysex });
	} catch (error) {
		throw midi_error(error, access_errors);
	}

	if (web_midi_device !== device || !device.driver) throw withErrno('ENODEV');
	attach(granted);
}

/** Write an empty line or `sysex` to this to call `request_midi_access` */
async function store_request(value: string, nowait: boolean): Promise<void> {
	const option = value.trim();
	if (option && option != 'sysex') throw withErrno('EINVAL');
	if (nowait) throw withErrno('ENOTSUP');
	await request_midi_access({ sysex: option == 'sysex' });
}

/** This takes the device even without permission, since that can still be requested */
async function probe(): Promise<boolean> {
	const sysex = await is_granted(true);
	if (!sysex && !(await is_granted(false))) return true;

	try {
		await request_midi_access({ sysex });
	} catch (error) {
		warn(`webmidi: ${String(error)}`);
	}

	return true;
}

function remove(): void {
	clearTimeout(settling);
	access?.removeEventListener('statechange', on_state_change);
	for (const instrument of [...instruments]) remove_instrument(instrument);
	access = undefined;
}

function unregister(): void {
	web_midi_device?.unregister();
	web_midi_driver?.unregister();
	web_midi_device = undefined;
	web_midi_driver = undefined;
}

/** Sound cards for instruments the Web MIDI API gives access to */
export const web_midi: Module = new Module({
	name: 'snd_webmidi',
	description: 'Raw MIDI devices backed by the Web MIDI API',
	license: 'LGPL-3.0-or-later',
	init() {
		web_midi.use(snd);

		try {
			web_midi_driver = new PlatformDriver({ name: 'webmidi', probe, remove, owner: web_midi });
			web_midi_driver.register();

			if (!midi_navigator().requestMIDIAccess) return;

			web_midi_device = new Device({ name: 'webmidi', bus: web_midi_driver.bus }) as PlatformDevice;
			web_midi_device.attrs = { request: { mode: 0o200, store: store_request } };
			web_midi_device.register();
		} catch (error) {
			unregister();
			throw error;
		}
	},
	exit: unregister,
});
