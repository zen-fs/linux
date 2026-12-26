// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/lib/kstrtox.c` */
import { withErrno } from 'kerium';

/**
 * Read a whole number the way C writes them, so it can be octal or hexadecimal.
 * @throws EINVAL when it isn't one, ERANGE when it is less than `min` or more than `max`
 */
export function kstrtoint(text: string, min: number = -(2 ** 31), max: number = 2 ** 31 - 1): number {
	const [, sign, digits] = /^([+-]?)(0x[\da-f]+|\d+)\n?$/i.exec(text) ?? [];
	const value = Number(/^0\d/.test(digits) ? '0o' + digits.slice(1) : digits);
	if (Number.isNaN(value)) throw withErrno('EINVAL');
	const signed = sign == '-' ? -value : value;
	if (signed < min || signed > max) throw withErrno('ERANGE');
	return signed;
}
