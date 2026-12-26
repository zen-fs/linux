// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The ioctls of serial lines.
 * @see `<linux>/include/uapi/linux/serial.h`
 */
import { struct, types as t } from 'memium';
import { define_ioctl, int32_codec, struct_codec } from './ioctl.js';

export const TCSBRK = 0x5409,
	TIOCMGET = 0x5415,
	TIOCMBIS = 0x5416,
	TIOCMBIC = 0x5417,
	TIOCMSET = 0x5418,
	TIOCGSERIAL = 0x541e,
	TCSBRKP = 0x5425,
	TIOCSBRK = 0x5427,
	TIOCCBRK = 0x5428,
	TIOCMIWAIT = 0x545c,
	TIOCGICOUNT = 0x545d;

/** The modem lines, i.e. `TIOCM_*` */
export const modem_lines = {
	/** Data terminal ready, which is ours */
	DTR: 0x002,
	/** Request to send, which is ours */
	RTS: 0x004,
	/** Clear to send */
	CTS: 0x020,
	/** Carrier detect */
	CAR: 0x040,
	/** Ring indicator */
	RNG: 0x080,
	/** Data set ready */
	DSR: 0x100,
} as const;

/** `struct serial_struct`, with the pointer and `long` a wasm32 program has in it */
export class SerialStruct extends struct('serial_struct', {
	type: t.int32,
	line: t.int32,
	port: t.uint32,
	irq: t.int32,
	flags: t.int32,
	xmit_fifo_size: t.int32,
	custom_divisor: t.int32,
	baud_base: t.int32,
	close_delay: t.uint16,
	io_type: t.uint8,
	reserved_char: t.uint8,
	hub6: t.int32,
	closing_wait: t.uint16,
	closing_wait2: t.uint16,
	iomem_base: t.uint32,
	iomem_reg_shift: t.uint16,
	port_high: t.uint32,
	iomap_base: t.uint32,
}) {}

/** `struct serial_icounter_struct` */
export class SerialIcounter extends struct('serial_icounter_struct', {
	cts: t.int32,
	dsr: t.int32,
	rng: t.int32,
	dcd: t.int32,
	rx: t.int32,
	tx: t.int32,
	frame: t.int32,
	overrun: t.int32,
	parity: t.int32,
	brk: t.int32,
	buf_overrun: t.int32,
	reserved: t.int32(9),
}) {}

export type SerialInfo = Partial<Omit<SerialStruct, 'constructor'>>;
export type SerialCounts = Pick<SerialIcounter, 'cts' | 'dsr' | 'rng' | 'dcd' | 'rx' | 'tx' | 'frame' | 'overrun' | 'parity' | 'brk' | 'buf_overrun'>;

define_ioctl(TCSBRK, { argument: 'value' });
define_ioctl(TCSBRKP, { argument: 'value' });
define_ioctl(TIOCMGET, { answer: int32_codec });
define_ioctl(TIOCMBIS, { argument: int32_codec });
define_ioctl(TIOCMBIC, { argument: int32_codec });
define_ioctl(TIOCMSET, { argument: int32_codec });
define_ioctl(TIOCMIWAIT, { argument: 'value' });
define_ioctl(TIOCGSERIAL, { answer: struct_codec(SerialStruct) });
define_ioctl(TIOCGICOUNT, { answer: struct_codec(SerialIcounter) });
