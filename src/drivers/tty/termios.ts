// SPDX-License-Identifier: LGPL-3.0-or-later
// The flags and characters are uapi, so they live in the ABI and are re-exported here.
// @see `<linux>/include/uapi/asm-generic/termbits.h`
import type { Termios2 } from '@zenfs/linux/uapi/abi';
import { baud_bits, cflags, iflags, lflags, oflags } from '@zenfs/linux/uapi/abi';

/**
 * What a terminal starts out as, i.e. `tty_std_termios`.
 * Canonical input with echo, and NL turned into CR-NL on the way out.
 */
export const default_termios: Termios2 = {
	iflag: iflags.ICRNL | iflags.IXON,
	oflag: oflags.OPOST | oflags.ONLCR,
	cflag: baud_bits.get(38400)! | cflags.CS8 | cflags.CREAD | cflags.HUPCL,
	lflag: lflags.ISIG | lflags.ICANON | lflags.ECHO | lflags.ECHOE | lflags.ECHOK | lflags.ECHOCTL | lflags.ECHOKE | lflags.IEXTEN,
	// `INIT_C_CC`: INTR ^C, QUIT ^\, ERASE DEL, KILL ^U, EOF ^D, MIN 1, START ^Q, STOP ^S, SUSP ^Z, REPRINT ^R, DISCARD ^O, WERASE ^W, LNEXT ^V
	cc: [0x03, 0x1c, 0x7f, 0x15, 0x04, 0, 1, 0, 0x11, 0x13, 0x1a, 0, 0x12, 0x0f, 0x17, 0x16, 0, 0, 0],
	ispeed: 38400,
	ospeed: 38400,
};

/** What a terminal that takes UTF-8 starts out as, which is what the ones the host has do */
export const utf8_termios: Termios2 = { ...default_termios, iflag: default_termios.iflag | iflags.IUTF8 };

/** Line settings with no processing at all, which is what a full-screen program wants */
export const raw_termios: Termios2 = {
	iflag: 0,
	oflag: 0,
	cflag: default_termios.cflag,
	lflag: 0,
	cc: default_termios.cc,
	ispeed: default_termios.ispeed,
	ospeed: default_termios.ospeed,
};

/** How far the input speed is above the output speed in `cflag`, i.e. `IBSHIFT` */
const input_shift = 16;

const speeds = new Map([...baud_bits].map(([speed, bits]) => [bits, speed]));

/** The output speed in baud, i.e. `tty_termios_baud_rate`. 0 means to hang up. */
export function termios_baud_rate({ cflag, ospeed }: Termios2): number {
	const bits = cflag & cflags.CBAUD;
	return bits == cflags.BOTHER ? ospeed : (speeds.get(bits) ?? 0);
}

/** The input speed in baud, i.e. `tty_termios_input_baud_rate` */
export function termios_input_baud_rate(termios: Termios2): number {
	const bits = (termios.cflag >>> input_shift) & cflags.CBAUD;
	if (!bits) return termios_baud_rate(termios);
	return bits == cflags.BOTHER ? termios.ispeed : (speeds.get(bits) ?? 0);
}

/** Use one speed in both directions, i.e. `tty_termios_encode_baud_rate` */
export function encode_baud_rate(termios: Termios2, speed: number): void {
	termios.ispeed = termios.ospeed = speed;
	termios.cflag = ((termios.cflag & ~(cflags.CBAUD | cflags.CIBAUD)) | (baud_bits.get(speed) ?? cflags.BOTHER)) >>> 0;
}

/** The control flags that don't depend on the hardware */
const software_cflags = cflags.HUPCL | cflags.CREAD | cflags.CLOCAL;

/** Go back to the hardware settings from before, i.e. `tty_termios_copy_hw` */
export function termios_copy_hw(termios: Termios2, old: Termios2): void {
	termios.cflag = ((termios.cflag & software_cflags) | (old.cflag & ~software_cflags)) >>> 0;
	termios.ispeed = old.ispeed;
	termios.ospeed = old.ospeed;
}
