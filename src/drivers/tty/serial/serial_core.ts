// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Termios2 } from '@zenfs/linux/uapi/abi';
import { baud_bits, cflags } from '@zenfs/linux/uapi/abi';
import type { SerialCounts } from '@zenfs/linux/uapi/serial';
import { modem_lines } from '@zenfs/linux/uapi/serial';
import { withErrno } from 'kerium';
import { warn } from 'kerium/log';
import type { Device } from '../../../device.js';
import type { Process } from '../../../process.js';
import { wait_event_any, WaitQueue, watch_interrupts } from '../../../wait.js';
import { console_tty, set_console } from '../console.js';
import type { ReceiveError } from '../n_tty.js';
import { default_termios, termios_baud_rate } from '../termios.js';
import type { TTY, TTYDriverInit, TTYIoctl, TTYOperations } from '../tty.js';
import { TTYDriver, TtyIoctl } from '../tty.js';

/** How much output a port holds, i.e. `UART_XMIT_SIZE` */
export const uart_xmit_size = 4096;

/** What a serial line starts out as: 9600 baud, 8 data bits, no parity and 1 stop bit */
export const serial_termios: Termios2 = {
	...default_termios,
	cflag: baud_bits.get(9600)! | cflags.CS8 | cflags.CREAD | cflags.HUPCL | cflags.CLOCAL,
	ispeed: 9600,
	ospeed: 9600,
};

/** Which count goes with which error, i.e. what a driver's receive interrupt adds to */
const error_counts = { break: 'brk', parity: 'parity', frame: 'frame', overrun: 'overrun' } as const satisfies Record<
	ReceiveError,
	keyof SerialCounts
>;

/** The modem lines that come from the other end, and what counts their changes */
const input_lines: [line: number, count: 'cts' | 'dsr' | 'rng' | 'dcd'][] = [
	[modem_lines.CTS, 'cts'],
	[modem_lines.DSR, 'dsr'],
	[modem_lines.RNG, 'rng'],
	[modem_lines.CAR, 'dcd'],
];

/**
 * A serial port, i.e. `struct uart_port` and the `struct uart_ops` a driver has for it.
 * Everything but `write`, `wait_until_sent`, `flush_buffer` and `abort` is only called one at a time.
 */
export abstract class UartPort {
	/** The terminal for this port. Only set while the port is part of a driver. */
	public tty?: TTY;

	/** The modem lines we raised, i.e. `uport->mctrl` */
	public mctrl: number = 0;

	/** The modem lines the other end had raised when last looked at */
	protected input_status?: number;

	public readonly icount: SerialCounts = {
		...{ cts: 0, dsr: 0, rng: 0, dcd: 0, rx: 0, tx: 0 },
		...{ frame: 0, overrun: 0, parity: 0, brk: 0, buf_overrun: 0 },
	};

	/** How long closing the port waits for output to be sent, in milliseconds */
	public closing_wait: number = 30_000;

	/** Whether the hardware is running, i.e. `tty_port_initialized` */
	public initialized: boolean = false;

	/** Whether the port was removed, i.e. `UPF_DEAD` */
	public dead: boolean = false;

	/** Whatever is waiting for the port to stop */
	protected readonly stop_wait = new WaitQueue();

	/** The last operation in line for the port, i.e. `port->mutex` */
	protected queue: Promise<unknown> = Promise.resolve();

	/** How many operations hold the port or are in line for it */
	protected holders: number = 0;

	/** Start the hardware with the settings last given to `set_termios` */
	protected abstract startup(): Promise<void>;

	/** Stop the hardware. Output that wasn't sent yet is lost. */
	protected abstract shutdown(): Promise<void>;

	/**
	 * Use new line settings. This comes before `startup` as well.
	 * Settings the hardware can't do have to be corrected in `termios`.
	 */
	protected abstract set_termios(termios: Termios2, old: Termios2, nowait: boolean): void | Promise<void>;

	/** Make the lines we can change match `mctrl` */
	protected abstract set_mctrl(mctrl: number): Promise<void>;

	/** @returns the lines the other end has raised */
	protected abstract get_mctrl(): Promise<number>;

	protected abstract break_ctl(active: boolean): Promise<void>;

	/** How much was written but not sent */
	public abstract readonly chars_in_buffer: number;

	public abstract write(data: Uint8Array, nowait: boolean): void | Promise<void>;
	public abstract wait_until_sent(nowait: boolean): void | Promise<void>;
	public abstract flush_buffer(nowait: boolean): void | Promise<void>;

	/** Make everything that is still waiting on the hardware give up, since it is gone */
	protected abstract abort(): void;

	/** Do something once nothing else is using the port */
	protected exclusive<T>(work: () => T | Promise<T>): Promise<T> {
		this.holders++;
		const result = this.queue.then(work).finally(() => this.holders--);
		this.queue = result.catch(() => {});
		return result;
	}

	/** Like `exclusive`, for work that needs the hardware to be running */
	protected running<T>(work: () => T | Promise<T>): Promise<T> {
		return this.exclusive(() => {
			this.assert_running();
			return work();
		});
	}

	/** @throws EIO like anything that finds `TTY_IO_ERROR` set */
	protected assert_running(): void {
		if (this.dead || !this.initialized) throw withErrno('EIO');
	}

	protected get takes_input(): boolean {
		return !this.dead && !!this.tty && !!(this.tty.termios.cflag & cflags.CREAD);
	}

	/** Take input, i.e. `tty_insert_flip_string` */
	protected receive(data: Uint8Array): void {
		this.icount.rx += data.byteLength;
		if (this.takes_input) this.tty!.receive(data);
	}

	/** Take an input error, i.e. `uart_insert_char` with a flag */
	protected receive_error(error: ReceiveError): void {
		this.icount[error_counts[error]]++;
		if (this.takes_input) this.tty!.receive_error(error);
	}

	/** Raise and lower lines, i.e. `uart_update_mctrl` */
	protected async update_mctrl(set: number, clear: number): Promise<void> {
		const old = this.mctrl;
		this.mctrl = (old & ~clear) | set;
		if (this.mctrl == old) return;

		try {
			await this.set_mctrl(this.mctrl);
		} catch (error) {
			this.mctrl = old;
			throw error;
		}
	}

	/** Raise or lower DTR and RTS along with the port, which not every port can do, i.e. `uart_port_dtr_rts` */
	protected async dtr_rts(active: boolean): Promise<void> {
		const lines = modem_lines.DTR | modem_lines.RTS;
		this.mctrl = active ? this.mctrl | lines : this.mctrl & ~lines;

		try {
			await this.set_mctrl(this.mctrl);
		} catch (error) {
			warn(`${this.tty?.name}: failed to ${active ? 'raise' : 'lower'} DTR and RTS: ${String(error)}`);
		}
	}

	/** Look at the lines from the other end, and count the ones that changed */
	protected async update_status(): Promise<number> {
		const status = await this.get_mctrl();
		const changed = this.input_status === undefined ? 0 : this.input_status ^ status;
		this.input_status = status;

		for (const [line, count] of input_lines) {
			// Only the start of a ring counts
			if (changed & line && (line != modem_lines.RNG || status & line)) this.icount[count]++;
		}

		return status;
	}

	/** i.e. `uart_open` */
	public open(tty: TTY): Promise<void> {
		return this.exclusive(async () => {
			if (this.dead) throw withErrno('ENXIO');
			if (this.initialized) return;

			await this.set_termios(tty.termios, tty.termios, false);
			await this.startup();
			this.initialized = true;
			this.input_status = undefined;

			await this.dtr_rts(!!termios_baud_rate(tty.termios));
			if (this.dead) throw withErrno('EIO');
		});
	}

	/** i.e. `uart_close`. This does nothing until the last close. */
	public close(tty: TTY): void | Promise<void> {
		if (tty.count) return;
		return this.exclusive(async () => {
			if (tty.count || this.dead) return;
			await this.stop();
			tty.ldisc.flush();
		});
	}

	/** Stop the hardware, if it is running */
	protected async stop(): Promise<void> {
		if (!this.initialized) return;

		if (!this.dead) {
			await this.finish_output();
			if (this.tty && this.tty.termios.cflag & cflags.HUPCL) await this.dtr_rts(false);
		}

		this.initialized = false;
		this.stop_wait.wake_up();
		await this.shutdown();
	}

	/** Give output `closing_wait` to be sent, and throw away what is left after that */
	protected async finish_output(sending: () => void | Promise<void> = () => this.wait_until_sent(false)): Promise<void> {
		const timer = setTimeout(() => {
			warn(`${this.tty?.name}: output is stuck, dropping ${this.chars_in_buffer} bytes`);
			void this.flush_buffer(false);
		}, this.closing_wait);

		try {
			await sending();
		} catch (error) {
			warn(`${this.tty?.name}: failed to send everything: ${String(error)}`);
		} finally {
			clearTimeout(timer);
		}
	}

	/** Take the port away from whoever is using it, i.e. the last half of `serial_core_remove_one_port` */
	public remove(): Promise<void> {
		this.dead = true;
		this.tty?.hangup();
		this.stop_wait.wake_up();
		this.abort();
		return this.exclusive(() => this.stop());
	}

	/** i.e. `uart_set_termios` */
	public change_termios(tty: TTY, old: Termios2, nowait: boolean): void | Promise<void> {
		const { termios } = tty;

		if (nowait) {
			if (this.holders) throw withErrno('ENOTSUP');
			if (!this.initialized) return;
			if (!termios_baud_rate(termios) != !termios_baud_rate(old)) throw withErrno('ENOTSUP');
			return this.set_termios(termios, old, true);
		}

		return this.exclusive(async () => {
			if (this.dead) throw withErrno('EIO');
			// The next open uses these
			if (!this.initialized) return;

			await this.set_termios(termios, old, false);

			const speed = termios_baud_rate(termios);
			if (!speed != !termios_baud_rate(old)) await this.dtr_rts(!!speed);
		});
	}

	/** i.e. `uart_tiocmget` */
	public tiocmget(): Promise<number> {
		return this.running(async () => this.mctrl | (await this.update_status()));
	}

	/** i.e. `uart_tiocmset` */
	public tiocmset(set: number, clear: number): Promise<void> {
		return this.running(() => this.update_mctrl(set, clear));
	}

	/** i.e. `uart_break_ctl` */
	public send_break(active: boolean): Promise<void> {
		return this.running(() => this.break_ctl(active));
	}

	/** How often `wait_modem_status` looks at the lines, in milliseconds */
	public status_interval: number = 20;

	/**
	 * Wait for one of the lines from the other end to change, i.e. `uart_wait_modem_status`.
	 * Ports don't say when that happens, so this keeps looking and misses anything shorter than `status_interval`.
	 * @throws EINTR when a signal for `proc` arrives first
	 */
	public async wait_modem_status(lines: number, proc?: Process): Promise<void> {
		const interrupted = proc && watch_interrupts(proc);
		const queues = proc ? [this.stop_wait, proc.sigwait] : [this.stop_wait];
		const watched = input_lines.filter(([line]) => lines & line);
		await this.tiocmget();
		const before = { ...this.icount };

		while (!watched.some(([, count]) => this.icount[count] != before[count])) {
			await wait_event_any(queues, () => !this.initialized || !!interrupted?.(), undefined, this.status_interval);
			if (interrupted?.()) throw withErrno('EINTR');
			await this.tiocmget();
		}
	}
}

const ports = new WeakMap<TTY, UartPort>();

/** The port a terminal is for, i.e. `tty->driver_data` */
export function uart_port_of(tty: TTY): UartPort {
	const port = ports.get(tty);
	if (!port) throw withErrno('ENXIO');
	return port;
}

/** Asking a port anything takes a while */
function waiting_port_of(tty: TTY, nowait: boolean): UartPort {
	if (nowait) throw withErrno('ENOTSUP');
	return uart_port_of(tty);
}

const uart_ioctls: Record<number, TTYIoctl> = {
	[TtyIoctl.WaitModemLines]: ({ nowait, process }, tty, lines: number) => waiting_port_of(tty, nowait).wait_modem_status(lines, process),
};

/** i.e. `uart_ops` in `serial_core.c` */
const uart_ops: TTYOperations = {
	open: tty => uart_port_of(tty).open(tty),
	close: tty => uart_port_of(tty).close(tty),
	write: (tty, data, nowait) => uart_port_of(tty).write(data, nowait),
	set_termios: (tty, old, nowait) => uart_port_of(tty).change_termios(tty, old, nowait),
	write_room: tty => Math.max(0, uart_xmit_size - uart_port_of(tty).chars_in_buffer),
	chars_in_buffer: tty => uart_port_of(tty).chars_in_buffer,
	wait_until_sent: (tty, nowait) => uart_port_of(tty).wait_until_sent(nowait),
	flush_buffer: (tty, nowait) => uart_port_of(tty).flush_buffer(nowait),
	break_ctl: (tty, active, nowait) => waiting_port_of(tty, nowait).send_break(active),
	tiocmget: (tty, nowait) => waiting_port_of(tty, nowait).tiocmget(),
	tiocmset: (tty, set, clear, nowait) => waiting_port_of(tty, nowait).tiocmset(set, clear),
	get_serial: tty => ({
		line: tty.index,
		xmit_fifo_size: uart_xmit_size,
		// In hundredths of a second
		closing_wait: uart_port_of(tty).closing_wait / 10,
	}),
	get_icount: tty => ({ ...uart_port_of(tty).icount }),
	ioctl: uart_ioctls,
};

/** A driver for serial ports, i.e. `struct uart_driver`. Each port added to it gets a terminal. */
export class UartDriver extends TTYDriver {
	public constructor(init: Omit<TTYDriverInit, 'ops' | 'type' | 'init_termios'>) {
		super({ ...init, type: 'serial', init_termios: serial_termios, ops: uart_ops });
	}

	/** @throws ENOSPC when every line has a port */
	public free_line(): number {
		for (let index = 0; index < this.lines; index++) if (!this.ttys.has(index)) return index;
		throw withErrno('ENOSPC', `${this.name}: no free lines`);
	}

	/**
	 * Give a port the first free line, i.e. `uart_add_one_port`.
	 * @param parent the device the port is on
	 */
	public add_one_port(port: UartPort, parent?: Device): TTY {
		const index = this.free_line();
		const tty = this.line(index);
		ports.set(tty, port);
		port.tty = tty;

		try {
			tty.register(undefined, parent);
		} catch (error) {
			this.ttys.delete(index);
			port.tty = undefined;
			throw error;
		}

		return tty;
	}

	/**
	 * Hang up a port and take its terminal away, i.e. `uart_remove_one_port`.
	 * @returns once the hardware has stopped
	 */
	public remove_one_port(port: UartPort): Promise<void> {
		const { tty } = port;
		if (tty && console_tty === tty) set_console(null);

		const removing = port.remove();

		if (tty) {
			tty.unregister();
			this.ttys.delete(tty.index);
		}

		return removing;
	}
}
