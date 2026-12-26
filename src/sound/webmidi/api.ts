// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Errno } from 'kerium';
import { withErrno } from 'kerium';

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
