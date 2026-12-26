// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Exception } from 'kerium';
import { withErrno } from 'kerium';

export function web_error_name(error: unknown): string | undefined {
	return (error as { name?: string } | undefined)?.name;
}

/** Turn what a call other than a GATT operation failed with into an errno */
export function web_errno(error: unknown): Exception {
	const message = String(error);

	switch (web_error_name(error)) {
		case 'SecurityError':
			return withErrno('EPERM', message);
		case 'NotFoundError':
			return withErrno('ENODEV', message);
		case 'NetworkError':
			return withErrno('EHOSTDOWN', message);
		case 'AbortError':
			return withErrno('ECONNABORTED', message);
		case 'TypeError':
			return withErrno('EINVAL', message);
		default:
			return withErrno('EIO', message);
	}
}
