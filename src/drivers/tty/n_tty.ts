// SPDX-License-Identifier: LGPL-3.0-or-later
/** The N_TTY line discipline. @see `<linux>/drivers/tty/n_tty.c` */
import type { Termios2 } from '@zenfs/linux/uapi/abi';
import { cc, iflags, lflags, oflags, PacketStatus } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import { warn } from 'kerium/log';
import { encodeUTF8 } from 'utilium';
import type { Process } from '../../process.js';
import { Signal } from '../../signal.js';
import { finish_later, wait_event_any } from '../../wait.js';
import type { TTY } from './tty.js';

/** The characters that raise a signal and what each one raises */
const signal_chars: [index: number, signal: Signal][] = [
	[cc.VINTR, Signal.INT],
	[cc.VQUIT, Signal.QUIT],
	[cc.VSUSP, Signal.TSTP],
];

/** What can go wrong with a byte on its way in, i.e. `TTY_BREAK` and the like */
export type ReceiveError = 'break' | 'parity' | 'frame' | 'overrun';

/** How many bytes can be waiting to be read, i.e. `N_TTY_BUF_SIZE` */
const buffer_size = 4096;

/** How little room there can be before a terminal should hold off, i.e. `TTY_THRESHOLD_THROTTLE` */
const throttle_threshold = 128;

/** How much input can be left when a terminal stops holding off, i.e. `TTY_THRESHOLD_UNTHROTTLE` */
export const unthrottle_threshold = 128;

/** How much can be waiting to be echoed before the oldest of it is dropped, i.e. `ECHO_DISCARD_WATERMARK` */
const echo_limit = buffer_size - (256 + 32);

/** Something to do between two characters that are echoed, i.e. `ECHO_OP_*` */
type EchoOperation =
	| { type: 'move_back' }
	/** Remember which column the input started in */
	| { type: 'set_start' }
	| { type: 'control'; byte: number }
	/** @param columns how many came before the tab, since the last tab or the start of the input */
	| { type: 'erase_tab'; columns: number; after_tab: boolean };

/** The character that a control character is shown as after a `^` */
const control_bit = 0x40;

const [backspace, tab, newline, carriage_return, space] = [0x08, 0x09, 0x0a, 0x0d, 0x20];

/** What stands for an EOF character in the buffer, and what a character that is turned off is set to, i.e. `__DISABLED_CHAR` */
const disabled_char = 0;

const is_control = (byte: number): boolean => byte < space || byte == 0x7f;
const is_upper = (byte: number): boolean => (byte >= 0x41 && byte <= 0x5a) || (byte >= 0xc0 && byte <= 0xde && byte != 0xd7);
const is_lower = (byte: number): boolean => (byte >= 0x61 && byte <= 0x7a) || (byte >= 0xdf && byte != 0xf7);
const is_word = (byte: number): boolean => is_upper(byte) || is_lower(byte) || (byte >= 0x30 && byte <= 0x39) || byte == 0x5f;

/** Output after processing */
export interface ProcessedOutput {
	output: Uint8Array;
	/** How many of the bytes to write this is */
	count: number;
}

export class LineDiscipline {
	/** A ring. Positions in it only go up, and wrap around when they are used. */
	protected readonly buffer = new Uint8Array(buffer_size);

	/** Which bytes in the buffer end a line, i.e. `read_flags` */
	protected readonly line_ends = new Uint8Array(buffer_size);

	/** Where the next byte goes, i.e. `read_head` */
	protected head: number = 0;

	/** Where the next read starts, i.e. `read_tail` */
	protected tail: number = 0;

	/** Where the line being typed starts, i.e. `canon_head` */
	protected line_start: number = 0;

	/** Where the bytes that can be read without `ICANON` end, i.e. `commit_head` */
	protected committed: number = 0;

	/** Whether input is handed over a line at a time. This follows `ICANON`. */
	protected canonical: boolean;

	/** Whether the next character is taken as it is, i.e. `lnext` */
	protected literal_next: boolean = false;

	/** Whether what is being erased is echoed after a backslash, for `ECHOPRT` */
	protected erasing: boolean = false;

	protected readonly echoes: (number | EchoOperation)[] = [];

	/** Which column the next character ends up in */
	protected column: number = 0;

	/** Which column the input starts in, i.e. `canon_column` */
	protected start_column: number = 0;

	/** When an overrun was last logged, in milliseconds since the epoch */
	protected overrun_time: number = 0;

	public constructor(protected readonly tty: TTY) {
		this.canonical = this.local(lflags.ICANON);
	}

	protected input(flag: number): boolean {
		return !!(this.tty.termios.iflag & flag);
	}

	protected local(flag: number): boolean {
		return !!(this.tty.termios.lflag & flag);
	}

	/** Whether a byte is one of the special characters. One that is set to 0 is turned off. */
	protected is_char(byte: number, index: number): boolean {
		return byte != disabled_char && byte == this.tty.termios.cc[index];
	}

	/** Whether input is read a line at a time, which it isn't when the other end does the editing */
	protected get reads_lines(): boolean {
		return this.canonical && !this.local(lflags.EXTPROC);
	}

	/** How many bytes are waiting to be read, i.e. `chars_in_buffer` */
	public get available(): number {
		return (this.canonical ? this.line_start : this.committed) - this.tail;
	}

	/** What `FIONREAD` gives, which has no EOF characters in it, i.e. `inq_canon` */
	public get input_queue(): number {
		if (!this.reads_lines) return this.head - this.tail;

		let count = this.line_start - this.tail;
		for (let i = this.tail; i < this.line_start; i++) if (this.is_eof(i)) count--;
		return count;
	}

	protected is_eof(position: number): boolean {
		const index = position % buffer_size;
		return !!this.line_ends[index] && this.buffer[index] == disabled_char;
	}

	/**
	 * Whether there is something to read, i.e. `input_available_p`.
	 * @param minimum how many bytes that takes when they aren't read as lines
	 */
	public readable(minimum: number = 1): boolean {
		return this.reads_lines ? this.line_start != this.tail : this.committed - this.tail >= minimum;
	}

	/** Like `readable`, but only once there is enough for a read to be done, which is what polling is for */
	public get poll_readable(): boolean {
		const { cc: chars } = this.tty.termios;
		return this.readable((!chars[cc.VTIME] && chars[cc.VMIN]) || 1);
	}

	/** Whether there is so much to read that the terminal should hold off, i.e. what `n_tty_check_throttle` works out */
	public get full(): boolean {
		if (this.canonical && this.line_start == this.tail) return false;
		return buffer_size - (this.head - this.tail) < throttle_threshold;
	}

	/** i.e. `reset_buffer_flags` */
	protected reset(): void {
		this.head = this.tail = this.line_start = this.committed = 0;
		this.line_ends.fill(0);
		this.erasing = false;
	}

	/** Let the other end of a pseudo-terminal know that input was thrown away, i.e. `n_tty_packet_mode_flush` */
	protected tell_flushed(): void {
		const { link } = this.tty;
		if (!link?.packet) return;
		this.tty.packet_status |= PacketStatus.FlushRead;
		link.wake_read();
	}

	/** Throw away everything typed but not yet read, i.e. `n_tty_flush_buffer` */
	public flush(): void {
		this.reset();
		this.tell_flushed();
		this.tty.wake_unthrottle();
	}

	protected put(byte: number): void {
		this.buffer[this.head++ % buffer_size] = byte;
	}

	/** End the line being typed, so it can be read, i.e. `n_tty_receive_handle_newline` */
	protected end_line(byte: number): void {
		this.line_ends[this.head % buffer_size] = 1;
		this.put(byte);
		this.line_start = this.head;
		this.tty.wake_read();
	}

	/** Whether a byte is part of the character before it, i.e. `is_continuation` */
	protected is_continuation(byte: number): boolean {
		return (byte & 0xc0) == 0x80 && this.input(iflags.IUTF8);
	}

	/** Echo a character with control characters as they are, i.e. `echo_char_raw` */
	protected echo_raw(...bytes: number[]): void {
		this.echoes.push(...bytes);
	}

	/** i.e. `echo_char` */
	protected echo(byte: number): void {
		const show_control = this.local(lflags.ECHOCTL) && is_control(byte) && byte != tab;
		this.echoes.push(show_control ? { type: 'control', byte } : byte);
	}

	/** Echo a character that is part of a line, i.e. what most of `n_tty_receive_char` is */
	protected echo_input(byte: number): void {
		if (this.line_start == this.head) this.echoes.push({ type: 'set_start' });
		this.echo(byte);
	}

	protected finish_erasing(): void {
		if (!this.erasing) return;
		this.echo_raw(0x2f);
		this.erasing = false;
	}

	/** @returns nothing when there is no room for all of it */
	protected run_echo(operation: EchoOperation, room: number): number[] | undefined {
		switch (operation.type) {
			case 'move_back':
				if (this.column) this.column--;
				return [];
			case 'set_start':
				this.start_column = this.column;
				return [];
			case 'control':
				if (room < 2) return;
				this.column += 2;
				return [0x5e, operation.byte ^ control_bit];
			case 'erase_tab': {
				const { columns, after_tab } = operation;
				const count = 8 - ((after_tab ? columns : columns + this.start_column) & 7);
				if (count > room) return;
				this.column = Math.max(0, this.column - count);
				return Array<number>(count).fill(backspace);
			}
		}
	}

	/** Send as much of what is waiting to be echoed as there is room for, i.e. `process_echoes` */
	public process_echoes(): void {
		if (!this.echoes.length || this.tty.hung_up) return;

		const output: number[] = [];
		const processed = !!(this.tty.termios.oflag & oflags.OPOST);
		let room = this.tty.write_room;
		let done = 0;

		for (const echo of this.echoes) {
			const bytes = typeof echo != 'number' ? this.run_echo(echo, room) : processed ? this.output_char(echo, room) : room ? [echo] : undefined;
			if (!bytes) break;
			output.push(...bytes);
			room -= bytes.length;
			done++;
		}

		this.echoes.splice(0, Math.max(done, this.echoes.length - echo_limit));
		if (output.length) finish_later(this.tty.write_raw(new Uint8Array(output)), `${this.tty.name}: failed to echo`);
	}

	/** Take one character off the end of the line being typed @returns nothing when only part of one is left */
	protected erase_char(word: { seen: boolean } | undefined): number[] | undefined {
		let start = this.head;
		do start--;
		while (this.is_continuation(this.buffer[start % buffer_size]) && start > this.line_start);

		const first = this.buffer[start % buffer_size];
		if (this.is_continuation(first)) return;

		if (word) {
			if (is_word(first)) word.seen = true;
			else if (word.seen) return;
		}

		const erased = Array.from({ length: this.head - start }, (_, i) => this.buffer[(start + i) % buffer_size]);
		this.head = start;
		return erased;
	}

	/** Echo that a tab is gone, which depends on how much of the line is before it */
	protected echo_erased_tab(): void {
		let columns = 0;
		for (let i = this.head - 1; i >= this.line_start; i--) {
			const byte = this.buffer[i % buffer_size];
			if (byte == tab) {
				this.echoes.push({ type: 'erase_tab', columns, after_tab: true });
				return;
			}
			if (is_control(byte)) columns += this.local(lflags.ECHOCTL) ? 2 : 0;
			else if (!this.is_continuation(byte)) columns++;
		}
		this.echoes.push({ type: 'erase_tab', columns, after_tab: false });
	}

	protected echo_erased([first, ...rest]: number[], key: number, by_character: boolean): void {
		if (!this.local(lflags.ECHO)) return;

		if (this.local(lflags.ECHOPRT)) {
			if (!this.erasing) this.echo_raw(0x5c);
			this.erasing = true;
			this.echo(first);
			for (const byte of rest) this.echoes.push(byte, { type: 'move_back' });
			return;
		}

		if (by_character && !this.local(lflags.ECHOE)) this.echo(key);
		else if (first == tab) this.echo_erased_tab();
		else {
			const shown = !is_control(first) ? 1 : this.local(lflags.ECHOCTL) ? 2 : 0;
			for (let i = 0; i < shown; i++) this.echo_raw(backspace, space, backspace);
		}
	}

	/** Take the last character, word or everything off the line being typed, i.e. `eraser` */
	protected erase(key: number): void {
		if (this.head == this.line_start) return;

		const by_character = this.is_char(key, cc.VERASE);
		const word = !by_character && this.is_char(key, cc.VWERASE) ? { seen: false } : undefined;

		if (!by_character && !word) {
			if (!this.local(lflags.ECHO)) {
				this.head = this.line_start;
				return;
			}

			const { ECHOK, ECHOKE, ECHOE } = lflags;
			if (!this.local(ECHOK) || !this.local(ECHOKE) || !this.local(ECHOE)) {
				this.head = this.line_start;
				this.finish_erasing();
				this.echo(key);
				if (this.local(ECHOK)) this.echo_raw(newline);
				return;
			}
		}

		while (this.head > this.line_start) {
			const erased = this.erase_char(word);
			if (!erased) break;
			this.echo_erased(erased, key, by_character);
			if (by_character) break;
		}

		if (this.head == this.line_start && this.local(lflags.ECHO)) this.finish_erasing();
	}

	/** Signal the foreground, and throw away what was typed and written before that, i.e. `isig` */
	protected interrupt(signal: Signal): void {
		this.tty.signal(signal);
		if (this.local(lflags.NOFLSH)) return;

		this.echoes.length = 0;
		finish_later(this.tty.driver.ops.flush_buffer?.(this.tty, false), `${this.tty.name}: failed to flush`);
		this.reset();
		this.tell_flushed();
		this.tty.wake_unthrottle();
	}

	/** Take a byte that didn't arrive properly, i.e. `n_tty_receive_char_flagged` */
	protected receive_flagged(error: ReceiveError, byte?: number): void {
		switch (error) {
			case 'break':
				if (this.input(iflags.IGNBRK)) return;
				if (this.input(iflags.BRKINT)) this.interrupt(Signal.INT);
				else for (const mark of this.input(iflags.PARMRK) ? [0xff, 0, 0] : [0]) this.put(mark);
				return;
			case 'parity':
			case 'frame':
				if (!this.input(iflags.INPCK)) {
					if (byte !== undefined) this.put(byte);
				} else if (this.input(iflags.IGNPAR)) return;
				else for (const mark of this.input(iflags.PARMRK) ? [0xff, 0, byte ?? 0] : [0]) this.put(mark);
				return;
			case 'overrun':
				if (Date.now() - this.overrun_time < 1000) return;
				this.overrun_time = Date.now();
				warn(`${this.tty.name}: input overrun`);
		}
	}

	/** @returns whether the byte only stops or starts output, i.e. `n_tty_receive_char_flow_ctrl` */
	protected receive_flow_control(byte: number): boolean {
		if (this.is_char(byte, cc.VSTART)) this.tty.start();
		else if (this.is_char(byte, cc.VSTOP)) this.tty.stop();
		else return false;
		return true;
	}

	/** @returns whether the byte was one that edits the line or ends it, i.e. `n_tty_receive_char_canon` */
	protected receive_canonical(byte: number): boolean {
		const [extended, echo] = [this.local(lflags.IEXTEN), this.local(lflags.ECHO)];

		if (this.is_char(byte, cc.VERASE) || this.is_char(byte, cc.VKILL) || (extended && this.is_char(byte, cc.VWERASE))) {
			this.erase(byte);
			return true;
		}

		if (extended && this.is_char(byte, cc.VLNEXT)) {
			this.literal_next = true;
			if (!echo) return true;
			this.finish_erasing();
			if (this.local(lflags.ECHOCTL)) this.echo_raw(0x5e, backspace);
			return true;
		}

		if (extended && echo && this.is_char(byte, cc.VREPRINT)) {
			this.finish_erasing();
			this.echo(byte);
			this.echo_raw(newline);
			for (let i = this.line_start; i < this.head; i++) this.echo(this.buffer[i % buffer_size]);
			return true;
		}

		if (byte == newline) {
			if (echo || this.local(lflags.ECHONL)) this.echo_raw(newline);
			this.end_line(byte);
			return true;
		}

		if (this.is_char(byte, cc.VEOF)) {
			this.end_line(disabled_char);
			return true;
		}

		if (this.is_char(byte, cc.VEOL) || (extended && this.is_char(byte, cc.VEOL2))) {
			if (echo) this.echo_input(byte);
			if (byte == 0xff && this.input(iflags.PARMRK)) this.put(byte);
			this.end_line(byte);
			return true;
		}

		return false;
	}

	/**
	 * Take a byte that has no special meaning, i.e. `n_tty_receive_char`.
	 * @param mapped whether it is a newline that arrived as something else
	 */
	protected receive_plain(byte: number, mapped: boolean = false): void {
		if (this.local(lflags.ECHO)) {
			this.finish_erasing();
			if (mapped) this.echo_raw(newline);
			else this.echo_input(byte);
		}
		if (byte == 0xff && this.input(iflags.PARMRK)) this.put(byte);
		this.put(byte);
	}

	protected start_any(): void {
		if (this.input(iflags.IXON) && this.input(iflags.IXANY)) this.tty.start();
	}

	/** i.e. `n_tty_receive_char_special` */
	protected receive_char(byte: number): void {
		if (this.input(iflags.IXON) && this.receive_flow_control(byte)) return;

		if (this.local(lflags.ISIG)) {
			const raised = signal_chars.find(([index]) => this.is_char(byte, index));
			if (raised) {
				this.interrupt(raised[1]);
				if (this.input(iflags.IXON)) this.tty.start();
				if (this.local(lflags.ECHO)) this.echo(byte);
				return;
			}
		}

		this.start_any();

		const mapped = byte == carriage_return && this.input(iflags.ICRNL);
		if (byte == carriage_return) {
			if (this.input(iflags.IGNCR)) return;
			if (mapped) byte = newline;
		} else if (byte == newline && this.input(iflags.INLCR)) byte = carriage_return;

		if (this.canonical && this.receive_canonical(byte)) return;
		this.receive_plain(byte, mapped);
	}

	/** Take bytes there is room for, i.e. `__receive_buf` */
	protected process_input(data: Uint8Array): void {
		const { ISTRIP, IUCLC, IGNCR, ICRNL, INLCR, IXON, PARMRK } = iflags;
		const { ICANON, ISIG, ECHO } = lflags;

		if (!this.literal_next && !this.input(ISTRIP | IUCLC | IGNCR | ICRNL | INLCR | IXON | PARMRK) && !this.local(ICANON | ISIG | ECHO)) {
			for (const byte of data) this.put(byte);
			return;
		}

		for (let byte of data) {
			if (this.input(ISTRIP)) byte &= 0x7f;
			if (this.input(IUCLC) && this.local(lflags.IEXTEN) && is_upper(byte)) byte += space;

			if (this.literal_next) {
				this.start_any();
				this.receive_plain(byte);
				this.literal_next = false;
			} else if (this.local(lflags.EXTPROC)) this.put(byte);
			else this.receive_char(byte);
		}
	}

	/**
	 * How many more bytes can be taken.
	 * While there is no line to read this is never 0, since only more input can end the line. What doesn't fit is dropped.
	 */
	protected make_room(): number {
		const left = buffer_size - (this.head - this.tail);
		const room = (this.input(iflags.PARMRK) ? Math.ceil(left / 3) : left) - 1;
		if (room > 0) return room;
		if (!this.canonical || this.line_start != this.tail) return 0;
		if (room < 0) this.head--;
		return 1;
	}

	/**
	 * Take bytes that arrived from the terminal, i.e. `n_tty_receive_buf2`.
	 * @returns how many there was room for
	 */
	public receive(data: Uint8Array, error?: ReceiveError): number {
		let received = 0;

		while (received < data.byteLength || error) {
			const room = this.make_room();
			if (!room) break;

			if (error) {
				if (this.literal_next) this.literal_next = false;
				this.receive_flagged(error, data[0]);
				received = data.byteLength;
				error = undefined;
			} else {
				const taken = data.subarray(received, received + room);
				this.process_input(taken);
				received += taken.byteLength;
			}

			if (this.local(lflags.ECHO) || this.local(lflags.ECHONL)) this.process_echoes();
			if (this.reads_lines) continue;

			this.committed = this.head;
			if (this.committed != this.tail) this.tty.wake_read();
		}

		return received;
	}

	/** Put text into the input queue as if it had been typed, i.e. `TIOCSTI` */
	public push(text: string): void {
		this.receive(encodeUTF8(text));
	}

	/** Follow a change to the line settings, i.e. `n_tty_set_termios` */
	public set_termios(old: Termios2): void {
		if ((old.lflag ^ this.tty.termios.lflag) & (lflags.ICANON | lflags.EXTPROC)) {
			this.line_ends.fill(0);
			if (!this.local(lflags.ICANON) || this.head == this.tail) this.line_start = this.tail;
			else {
				this.line_ends[(this.head - 1) % buffer_size] = 1;
				this.line_start = this.head;
			}
			this.committed = this.head;
			this.erasing = false;
			this.literal_next = false;
		}

		this.canonical = this.local(lflags.ICANON);
		if (!this.input(iflags.IXON) && old.iflag & iflags.IXON) this.tty.start();
		this.tty.wake_read();
		this.tty.wake_unthrottle();
	}

	/** Take the bytes that are waiting out of the buffer, i.e. `copy_from_read_buf` */
	protected take(buffer: Uint8Array): number {
		const count = Math.min(buffer.byteLength, this.committed - this.tail);
		for (let i = 0; i < count; i++) buffer[i] = this.buffer[this.tail++ % buffer_size];

		const is_end = this.canonical && count == 1 && this.is_char(buffer[0], cc.VEOF);
		return is_end && this.tail == this.committed ? 0 : count;
	}

	/** Take one line out of the buffer, or as much of it as fits, i.e. `canon_copy_from_read_buf` */
	protected take_line(buffer: Uint8Array): number {
		let count = 0;

		while (this.tail < this.line_start) {
			const index = this.tail % buffer_size;
			const ends = !!this.line_ends[index];
			const eof = this.is_eof(this.tail);
			if (count == buffer.byteLength && !eof) break;

			this.line_ends[index] = 0;
			this.tail++;
			if (!eof) buffer[count++] = this.buffer[index];
			if (ends) break;
		}

		return count;
	}

	/**
	 * Read what is waiting, i.e. `n_tty_read`.
	 * @param proc the process that waits when there is nothing to read. Without one this fails instead.
	 * @throws EAGAIN when this would have to wait, and EIO when the other end of a pseudo-terminal is closed
	 */
	public read(buffer: Uint8Array, proc?: Process): number | Promise<number> {
		const { tty } = this;
		if (tty.hung_up || !buffer.byteLength) return 0;

		const [enough, pause] = this.canonical ? [0, 0] : [tty.termios.cc[cc.VMIN], tty.termios.cc[cc.VTIME] * 100];
		const minimum = this.canonical ? 0 : enough || 1;
		let timeout = this.canonical || enough ? -1 : pause;
		let count = 0;

		const has_status = (): boolean => tty.packet && !!tty.link?.packet_status;

		/** @returns whether the read is done */
		const take = (): boolean => {
			while (count < buffer.byteLength) {
				if (has_status()) {
					if (count) return true;
					buffer[count++] = tty.link!.packet_status;
					tty.link!.packet_status = 0;
					return true;
				}

				if (!this.readable()) return false;

				if (this.reads_lines) count += this.take_line(buffer.subarray(count));
				else {
					if (tty.packet && !count) buffer[count++] = PacketStatus.Data;
					count += this.take(buffer.subarray(count));
				}
				tty.wake_unthrottle();

				if (count >= minimum) return true;
				if (enough && pause) timeout = pause;
			}
			return true;
		};

		/** @returns whether there is nothing to wait for anymore */
		const ended = (): boolean => {
			if (tty.other_closed && !count) throw withErrno('EIO');
			return tty.other_closed || tty.hung_up || !timeout;
		};

		if (take() || ended()) return count;
		if (!proc) {
			if (!count) throw withErrno('EAGAIN');
			return count;
		}

		const wait = async (): Promise<number> => {
			const ready = (): boolean => has_status() || this.readable() || tty.other_closed || tty.hung_up;

			do {
				try {
					if (!(await wait_event_any([tty.read_wait], ready, proc, timeout))) return count;
				} catch (error) {
					if (count) return count;
					throw error;
				}
			} while (!take() && !ended());

			return count;
		};
		return wait();
	}

	/** @returns what a character turns into, or nothing when there is no room for it, i.e. `do_output_char` */
	protected output_char(byte: number, room: number): number[] | undefined {
		if (!room) return;
		const { oflag } = this.tty.termios;

		switch (byte) {
			case newline:
				if (oflag & oflags.ONLRET) this.column = 0;
				if (oflag & oflags.ONLCR) {
					if (room < 2) return;
					this.start_column = this.column = 0;
					return [carriage_return, newline];
				}
				this.start_column = this.column;
				return [newline];
			case carriage_return:
				if (oflag & oflags.ONOCR && !this.column) return [];
				if (oflag & oflags.OCRNL) {
					if (oflag & oflags.ONLRET) this.start_column = this.column = 0;
					return [newline];
				}
				this.start_column = this.column = 0;
				return [carriage_return];
			case tab: {
				const count = 8 - (this.column & 7);
				const expands = (oflag & oflags.XTABS) == oflags.XTABS;
				if (expands && room < count) return;
				this.column += count;
				return expands ? Array<number>(count).fill(space) : [tab];
			}
			case backspace:
				if (this.column) this.column--;
				return [byte];
		}

		if (is_control(byte)) return [byte];
		if (oflag & oflags.OLCUC && is_lower(byte)) byte -= space;
		if (!this.is_continuation(byte)) this.column++;
		return [byte];
	}

	/**
	 * Fix up bytes on their way to the terminal, i.e. what `OPOST` turns on.
	 * This is what turns a bare newline into the carriage return and newline a terminal actually needs.
	 * @param room the most bytes this can turn into
	 */
	public process_output(data: Uint8Array, room: number = Infinity): ProcessedOutput {
		if (!(this.tty.termios.oflag & oflags.OPOST)) {
			const output = data.subarray(0, Math.min(data.byteLength, room));
			return { output, count: output.byteLength };
		}

		const output: number[] = [];
		let count = 0;
		for (const byte of data) {
			const bytes = this.output_char(byte, room - output.length);
			if (!bytes) break;
			output.push(...bytes);
			count++;
		}
		return { output: new Uint8Array(output), count };
	}

	/**
	 * Write to the terminal, i.e. `n_tty_write`.
	 * @param proc the process that waits for there to be room. Without one this only writes what there is room for.
	 * @throws EAGAIN when there is no room at all, and EIO when nothing is on the other end
	 */
	public write(data: Uint8Array, proc?: Process): number | Promise<number> {
		const { tty } = this;
		let done = 0;
		/** How much room there was after the last write, which wasn't enough */
		let room = 0;

		const write_some = (): void | Promise<void> => {
			while (true) {
				if (tty.hung_up) throw withErrno('EIO');
				const { output, count } = this.process_output(data.subarray(done), tty.write_room);
				const writing = output.byteLength ? tty.write_raw(output, !proc) : undefined;
				done += count;
				room = tty.write_room;
				if (writing instanceof Promise || !count || done == data.byteLength) return writing;
			}
		};

		this.process_echoes();
		let writing: void | Promise<void>;
		try {
			writing = write_some();
		} catch (error) {
			throw !proc && (error as { code?: string }).code == 'ENOTSUP' ? withErrno('EAGAIN') : error;
		}
		if (!(writing instanceof Promise) && done == data.byteLength) return done;
		if (!(writing instanceof Promise) && !proc) {
			if (!done) throw withErrno('EAGAIN');
			return done;
		}

		const finish = async (): Promise<number> => {
			await writing;

			while (proc && done < data.byteLength) {
				try {
					await wait_event_any([tty.read_wait], () => tty.hung_up || tty.write_room > room, proc);
					await write_some();
				} catch (error) {
					if (done) return done;
					throw error;
				}
			}

			return done;
		};
		return finish();
	}
}
