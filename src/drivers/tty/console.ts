// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import { console_tty, set_console } from '../../console.js';
import { TTYDriver } from './tty.js';

export { console_tty, set_console };

/**
 * The driver behind `/dev/tty` (5:0) and `/dev/console` (5:1), i.e. `tty_std_driver`.
 */
export const console_driver = new TTYDriver({
	name: 'tty',
	major: 5,
	minor_start: 0,
	lines: 2,
	type: 'system',
	ops: {
		write(tty, data, nowait) {
			if (!console_tty) throw withErrno('ENXIO', 'There is no console');
			return console_tty.write_raw(data, nowait);
		},
		redirect: () => console_tty ?? undefined,
		winsize: () => console_tty?.winsize,
		active: () => console_tty?.name,
	},
});
