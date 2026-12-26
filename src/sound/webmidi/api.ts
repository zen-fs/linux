// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Errno } from 'kerium';
import { withErrno } from 'kerium';

/*
 * The parts of the Web MIDI API this driver uses.
 * See https://www.w3.org/TR/webmidi/
 */

export interface MIDIPortLike {
	readonly id: string;
	readonly manufacturer: string | null;
	readonly name: string | null;
	readonly state: 'connected' | 'disconnected';
	readonly connection: 'open' | 'closed' | 'pending';
	open(): Promise<unknown>;
	close(): Promise<unknown>;
}

export interface MIDIMessageEventLike {
	readonly data: Uint8Array | null;
}

export interface MIDIInputLike extends MIDIPortLike {
	addEventListener(type: 'midimessage', listener: (event: MIDIMessageEventLike) => void): void;
	removeEventListener(type: 'midimessage', listener: (event: MIDIMessageEventLike) => void): void;
}

export interface MIDIOutputLike extends MIDIPortLike {
	send(data: number[]): void;
	/** Not every browser has this */
	clear?(): void;
}

export interface MIDIAccessLike {
	readonly inputs: ReadonlyMap<string, MIDIInputLike>;
	readonly outputs: ReadonlyMap<string, MIDIOutputLike>;
	readonly sysexEnabled: boolean;
	addEventListener(type: 'statechange', listener: () => void): void;
	removeEventListener(type: 'statechange', listener: () => void): void;
}

export interface MIDIOptionsLike {
	sysex?: boolean;
}

export interface MIDINavigator {
	requestMIDIAccess?(options?: MIDIOptionsLike): Promise<MIDIAccessLike>;
	readonly permissions?: {
		query(descriptor: { name: 'midi'; sysex: boolean }): Promise<{ readonly state: string }>;
	};
}

/** What the exceptions of `requestMIDIAccess` mean */
export const access_errors: Record<string, keyof typeof Errno> = {
	SecurityError: 'EPERM',
	NotAllowedError: 'EACCES',
	NotSupportedError: 'ENODEV',
	AbortError: 'EINTR',
	InvalidStateError: 'EIO',
};

/** What the exceptions of a port mean */
export const port_errors: Record<string, keyof typeof Errno> = {
	// This is how opening a port that something else is using fails
	NotAllowedError: 'EBUSY',
	InvalidAccessError: 'EBUSY',
	InvalidStateError: 'ENODEV',
	TypeError: 'EINVAL',
};

export function midi_error(error: unknown, codes: Record<string, keyof typeof Errno>): Error {
	const { name, message } = error as Error;
	return withErrno(codes[name] ?? 'EIO', message);
}
