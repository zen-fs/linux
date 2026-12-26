// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import type { RawMidiOps, RawMidiSubstream } from '../core/rawmidi.js';
import type { MIDIAccessLike, MIDIInputLike, MIDIMessageEventLike, MIDIOutputLike, MIDIPortLike } from './api.js';
import { midi_error, port_errors } from './api.js';
import { MidiParser } from './parser.js';

async function close_port(port: MIDIPortLike): Promise<void> {
	try {
		await port.close();
	} catch (error) {
		// Some browsers refuse to close a port that is gone
		if (port.state == 'connected') throw midi_error(error, port_errors);
	}
}

async function open_port(port: MIDIPortLike): Promise<void> {
	try {
		await port.open();
	} catch (error) {
		throw midi_error(error, port_errors);
	}

	// Opening a port that is gone works, and leaves it waiting to come back
	if (port.connection == 'open') return;
	await close_port(port);
	throw withErrno('ENODEV');
}

/** One MIDI port, as the only substream it is good for */
abstract class PortOps<Port extends MIDIPortLike> implements RawMidiOps {
	/** The port, while it is open */
	protected port?: Port;

	public constructor(
		protected readonly id: string,
		/** The access changes when a page asks for more permissions, and has ports of its own */
		protected readonly get_access: () => MIDIAccessLike | undefined
	) {}

	protected abstract find(access: MIDIAccessLike): Port | undefined;

	public async open(): Promise<void> {
		const access = this.get_access();
		const port = access && this.find(access);
		if (!port) throw withErrno('ENODEV');
		await open_port(port);
		this.port = port;
		this.opened?.(access);
	}

	protected opened?(access: MIDIAccessLike): void;

	/** Does nothing when it is closed already */
	public async close(): Promise<void> {
		const { port } = this;
		if (!port) return;
		this.port = undefined;
		await close_port(port);
	}

	public abstract trigger(substream: RawMidiSubstream, up: boolean): void;
}

export class InputOps extends PortOps<MIDIInputLike> {
	protected listener?: (event: MIDIMessageEventLike) => void;

	protected find(access: MIDIAccessLike): MIDIInputLike | undefined {
		return access.inputs.get(this.id);
	}

	public trigger(substream: RawMidiSubstream, up: boolean): void {
		if (up == !!this.listener || !this.port) return;

		if (this.listener) {
			this.port.removeEventListener('midimessage', this.listener);
			this.listener = undefined;
			return;
		}

		this.listener = ({ data }) => void (data && substream.receive(data));
		this.port.addEventListener('midimessage', this.listener);
	}
}

export class OutputOps extends PortOps<MIDIOutputLike> {
	protected sysex: boolean = false;

	protected readonly parser = new MidiParser(message => {
		try {
			this.port?.send(message);
		} catch (error) {
			throw midi_error(error, port_errors);
		}
	});

	protected find(access: MIDIAccessLike): MIDIOutputLike | undefined {
		return access.outputs.get(this.id);
	}

	protected override opened({ sysexEnabled }: MIDIAccessLike): void {
		this.sysex = sysexEnabled;
		this.parser.reset();
	}

	public trigger(substream: RawMidiSubstream, up: boolean): void {
		if (!up) return;

		for (const byte of substream.transmit_peek(Infinity)) {
			if (byte == 0xf0 && !this.sysex) {
				this.parser.reset();
				throw withErrno('EPERM', 'The page does not have permission to send system exclusive messages');
			}
			this.parser.push(byte);
			substream.transmit_ack(1);
		}
	}

	public drop(): void {
		this.parser.reset();
		try {
			this.port?.clear?.();
		} catch (error) {
			throw midi_error(error, port_errors);
		}
	}
}
