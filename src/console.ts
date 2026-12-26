// SPDX-License-Identifier: LGPL-3.0-or-later
import type { TTY } from './drivers/tty/tty.js';

/**
 * The terminal everything without one of its own goes to, i.e. what `/dev/console` writes reach.
 * The first terminal attached becomes it, the way the first console Linux finds does.
 */
export let console_tty: TTY | null = null;

/**
 * Make a terminal the one `/dev/tty` and `/dev/console` talk to.
 * Attaching one already does this when there isn't one, so this is only needed to change it.
 */
export function set_console(tty: TTY | null): void {
	console_tty = tty;
}
