// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import { console_tty, set_console } from '../../console.js';
import { current } from '../../process.js';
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
		// A process that opens `/dev/tty` gets its own terminal, i.e. `tty_open_current_tty`
		redirect({ index }, file) {
			if (index || file.shared) return console_tty ?? undefined;
			if (file.private_data) return file.private_data;
			if (!current) return console_tty ?? undefined;
			if (!current.tty) throw withErrno('ENXIO');
			return current.tty;
		},
		winsize: () => console_tty?.winsize,
		active: () => console_tty?.name,
	},
});
