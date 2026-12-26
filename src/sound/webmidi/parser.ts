// SPDX-License-Identifier: LGPL-3.0-or-later

/** How many bytes a message has after its status byte, by status. System messages that aren't here have none. */
function data_length(status: number): number {
	if (status < 0xf0) return status >= 0xc0 && status < 0xe0 ? 1 : 2;
	if (status == 0xf2) return 2;
	return status == 0xf1 || status == 0xf3 ? 1 : 0;
}

/**
 * Cuts a stream of MIDI bytes into complete messages without running status.
 * Bytes that don't belong to a message are left out, the same as `snd_usbmidi_transmit_byte` does.
 */
export class MidiParser {
	/** The message so far. With running status, this is only the status between messages. */
	protected message: number[] = [];

	public constructor(protected readonly send: (message: number[]) => void) {}

	/** Forget the message so far */
	public reset(): void {
		this.message = [];
	}

	public push(byte: number): void {
		// Real-time messages can come in the middle of any other
		if (byte >= 0xf8) {
			this.send([byte]);
			return;
		}

		const in_exclusive = this.message[0] == 0xf0;

		if (byte == 0xf7) {
			const { message } = this;
			this.reset();
			if (in_exclusive) this.send([...message, byte]);
			return;
		}

		if (byte >= 0x80) {
			this.reset();
			if (byte == 0xf6) this.send([byte]);
			else if (byte != 0xf4 && byte != 0xf5) this.message = [byte];
			return;
		}

		if (!this.message.length) return;
		this.message.push(byte);
		if (in_exclusive || this.message.length <= data_length(this.message[0])) return;

		const { message } = this;
		this.message = message[0] < 0xf0 ? [message[0]] : [];
		this.send(message);
	}
}
