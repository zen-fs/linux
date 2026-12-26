// SPDX-License-Identifier: LGPL-3.0-or-later
import { Signal } from '../../signal.js';
import { finish_later } from '../../wait.js';
import type { TTY } from './tty.js';
import { cc, iflags, lflags, oflags } from '@zenfs/linux/uapi/abi';
import { warn } from 'kerium/log';
import { encodeUTF8 } from 'utilium';

/** The characters that raise a signal and what each one raises, like the `__isig` switch */
const signal_chars: [index: number, signal: Signal][] = [
	[cc.VINTR, Signal.INT],
	[cc.VQUIT, Signal.QUIT],
	[cc.VSUSP, Signal.TSTP],
];

/** What can go wrong with a byte on its way in, i.e. `TTY_BREAK` and the like */
export type ReceiveError = 'break' | 'parity' | 'frame' | 'overrun';

/** How much can be waiting to be read before a terminal should hold off, i.e. `N_TTY_BUF_SIZE` less `TTY_THRESHOLD_THROTTLE` */
const throttle_threshold = 4096 - 128;

/**
 * The N_TTY line discipline, i.e. `drivers/tty/n_tty.c`.
 */
export class LineDiscipline {
	/** Input that is ready to be read, i.e. `read_buf` */
	protected buffer: number[] = [];

	/** The line being typed, which isn't readable until it is finished */
	protected line: number[] = [];

	/** Set by the EOF character, so the next read comes up empty instead of waiting */
	protected eof: boolean = false;

	/** When an overrun was last logged, in milliseconds since the epoch */
	protected overrun_time: number = 0;

	public constructor(protected readonly tty: TTY) {}

	public get available(): number {
		return this.buffer.length;
	}

	/** Whether the terminal is handing over whole lines rather than single bytes */
	protected get canonical(): boolean {
		return !!(this.tty.termios.lflag & lflags.ICANON);
	}

	/** Echo bytes back to the terminal, if the terminal is set to echo */
	protected echo(...bytes: number[]): void {
		if (!(this.tty.termios.lflag & lflags.ECHO)) return;
		finish_later(this.tty.write_raw(new Uint8Array(bytes)), `${this.tty.name}: failed to echo`);
	}

	/** Whether there is so much to read that the terminal should hold off, i.e. what `n_tty_check_throttle` works out */
	public get full(): boolean {
		return this.buffer.length > throttle_threshold;
	}

	/** Drop what was typed and signal the foreground, i.e. `isig` */
	protected interrupt(signal: Signal): void {
		this.line = [];
		this.buffer = [];
		this.tty.wake_unthrottle();
		this.tty.signal(signal);
	}

	/** Take bytes as input without looking at them, i.e. `put_tty_queue` */
	protected put(...bytes: number[]): void {
		if (this.canonical) {
			this.line.push(...bytes);
			return;
		}

		this.buffer.push(...bytes);
		this.tty.wake_read();
	}

	/**
	 * Take a byte that didn't arrive properly, i.e. `n_tty_receive_char_flagged`.
	 * @param byte what arrived in its place, if that is known
	 */
	public receive_error(error: ReceiveError, byte?: number): void {
		const { iflag } = this.tty.termios;

		switch (error) {
			case 'break':
				if (iflag & iflags.IGNBRK) return;
				if (iflag & iflags.BRKINT) this.interrupt(Signal.INT);
				else if (iflag & iflags.PARMRK) this.put(0xff, 0, 0);
				else this.put(0);
				return;
			case 'parity':
			case 'frame':
				if (!(iflag & iflags.INPCK)) {
					if (byte !== undefined) this.put(byte);
				} else if (iflag & iflags.IGNPAR) return;
				else if (iflag & iflags.PARMRK) this.put(0xff, 0, byte ?? 0);
				else this.put(0);
				return;
			case 'overrun':
				if (Date.now() - this.overrun_time < 1000) return;
				this.overrun_time = Date.now();
				warn(`${this.tty.name}: input overrun`);
		}
	}

	/** Take bytes that arrived from the terminal, i.e. `n_tty_receive_buf`. */
	public receive(data: Uint8Array): void {
		const { iflag, lflag, cc: chars } = this.tty.termios;

		// A character set to 0 is disabled, i.e. `__DISABLED_CHAR`
		const is_char = (byte: number, index: number): boolean => !!byte && byte == chars[index];

		for (let byte of data) {
			if (iflag & iflags.ISTRIP) byte &= 0x7f;

			// CR and NL are mapped before anything else looks at them
			if (byte == 0x0d) {
				if (iflag & iflags.IGNCR) continue;
				if (iflag & iflags.ICRNL) byte = 0x0a;
			} else if (byte == 0x0a && iflag & iflags.INLCR) {
				byte = 0x0d;
			}

			if (lflag & lflags.ISIG) {
				const raised = signal_chars.find(([index]) => is_char(byte, index));
				if (raised) {
					this.echo(0x5e, 0x40 + byte);
					this.interrupt(raised[1]);
					continue;
				}
			}

			const doubled = byte == 0xff && iflag & iflags.PARMRK;

			if (!this.canonical) {
				if (doubled) this.buffer.push(byte);
				this.buffer.push(byte);
				this.echo(byte);
				continue;
			}

			if (is_char(byte, cc.VERASE)) {
				if (!this.line.pop()) continue;
				if (lflag & lflags.ECHOE) this.echo(0x08, 0x20, 0x08);
				continue;
			}

			if (is_char(byte, cc.VKILL)) {
				for (const _ of this.line) if (lflag & lflags.ECHOE) this.echo(0x08, 0x20, 0x08);
				this.line = [];
				continue;
			}

			if (is_char(byte, cc.VEOF)) {
				if (this.line.length) this.commit();
				else {
					this.eof = true;
					this.tty.wake_read();
				}
				continue;
			}

			if (byte == 0x0a) {
				this.line.push(byte);
				if (lflag & (lflags.ECHO | lflags.ECHONL)) finish_later(this.tty.write(new Uint8Array([0x0a])), `${this.tty.name}: failed to echo`);
				this.commit();
				continue;
			}

			if (doubled) this.line.push(byte);
			this.line.push(byte);
			this.echo(byte);
		}

		// Without ICANON there are no lines to wait for, so everything taken in is published at the
		// end of the block rather than a byte at a time, the way `__receive_buf` does it.
		if (!this.canonical && this.buffer.length) this.tty.wake_read();
	}

	/** Hand the line being typed over to be read, i.e. `n_tty_receive_handle_newline` */
	protected commit(): void {
		this.buffer.push(...this.line);
		this.line = [];
		this.tty.wake_read();
	}

	/**
	 * Fill `buffer` with what is waiting and return how much that was.
	 */
	public read(buffer: Uint8Array): number {
		const count = Math.min(buffer.byteLength, this.buffer.length);

		buffer.set(this.buffer.splice(0, count), 0);
		if (!this.buffer.length) this.eof = false;
		this.tty.wake_unthrottle();

		return count;
	}

	/** Whether the terminal has been ended with the EOF character and has nothing left */
	public get at_eof(): boolean {
		return this.eof && !this.buffer.length;
	}

	/**
	 * Fix up bytes on their way to the terminal, i.e. `do_output_char`.
	 * This is what turns a bare newline into the carriage return and newline a terminal actually needs.
	 */
	public process_output(data: Uint8Array): Uint8Array {
		const { oflag } = this.tty.termios;
		if (!(oflag & oflags.OPOST)) return data;

		const out: number[] = [];

		for (const byte of data) {
			if (byte == 0x0a) {
				if (oflag & oflags.ONLCR) out.push(0x0d, 0x0a);
				else if (oflag & oflags.ONLRET) continue;
				else out.push(byte);
				continue;
			}

			if (byte == 0x0d && oflag & oflags.OCRNL) {
				out.push(0x0a);
				continue;
			}

			out.push(byte);
		}

		return new Uint8Array(out);
	}

	/** Throw away everything typed but not yet read, i.e. `TCIFLUSH` */
	public flush(): void {
		this.buffer = [];
		this.line = [];
		this.eof = false;
		this.tty.wake_unthrottle();
	}

	/** Put text into the input queue as if it had been typed, i.e. `TIOCSTI` */
	public push(text: string): void {
		this.receive(encodeUTF8(text));
	}
}
