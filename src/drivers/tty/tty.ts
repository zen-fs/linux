// SPDX-License-Identifier: LGPL-3.0-or-later
import { O_NOCTTY, O_NONBLOCK, O_WRONLY } from '@zenfs/core/constants';
import type { IoctlContext, IoctlOps } from '@zenfs/core/internal/ioctl';
import type { Termios, Termios2 } from '@zenfs/linux/uapi/abi';
import { cc, cflags, FlowAction, iflags, lflags, oflags, tcflush } from '@zenfs/linux/uapi/abi';
import type { SerialCounts, SerialInfo } from '@zenfs/linux/uapi/serial';
import { modem_lines } from '@zenfs/linux/uapi/serial';
import { withErrno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import { Device, type DevNode } from '../../device.js';
import * as char_dev from '../../fs/char_dev.js';
import { CharDevice } from '../../fs/char_dev.js';
import type { DeviceFile, DeviceIoctlContext, FileOperations } from '../../fs/devtmpfs.js';
import { EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLOUT, EPOLLPRI } from '../../fs/devtmpfs.js';
import type { Module } from '../../module.js';
import { Cap, capable, require_capable } from '../../capability.js';
import type { Process } from '../../process.js';
import { current, is_orphaned_pgrp, kill_pgrp, process_group, processes } from '../../process.js';
import { Signal } from '../../signal.js';
import { interruptible, wait_event, wait_event_any, WaitQueue } from '../../wait.js';
import { Class } from '../base/class.js';
import type { ReceiveError } from './n_tty.js';
import { LineDiscipline, unthrottle_threshold } from './n_tty.js';
import { default_termios, termios_baud_rate, termios_copy_hw, termios_input_baud_rate } from './termios.js';

/** What a tty is driving, i.e. `enum tty_driver_type` */
export type TTYDriverType = 'system' | 'console' | 'serial' | 'pty';

/** How big the terminal is, i.e. `struct winsize` */
export interface WinSize {
	rows: number;
	cols: number;
	/** In pixels, or 0 when nothing knows */
	xpixel?: number;
	/** In pixels, or 0 when nothing knows */
	ypixel?: number;
}

/** `/sys/class/tty`. Terminals are world writable, the way they are on Linux. */
export const tty_class = new Class('tty', { dev_node: (): DevNode => ({ mode: 0o666 }) });

/**
 * One of a terminal's ioctls. Like {@link DeviceIoctl} except that the terminal has already been
 * worked out from the device file, redirect and all, so a driver never sees a minor.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TTYIoctl = (context: DeviceIoctlContext, tty: TTY, ...args: any[]) => any;

/**
 * What a tty driver has to do to move bytes, i.e. `struct tty_operations`.
 * `nowait` means the same as it does for {@link FileOperations}.
 */
export interface TTYOperations {
	/** Send bytes to the terminal. They have already been through output processing. */
	write(tty: TTY, data: Uint8Array, nowait: boolean): void | Promise<void>;
	/** Called every time the terminal is opened. `tty.count` is 1 for the first. */
	open?(tty: TTY): void | Promise<void>;
	/** Called for every `open` that worked. `tty.count` is 0 for the last. */
	close?(tty: TTY): void | Promise<void>;
	/**
	 * Called after the line settings change, e.g. when something turns off echo. They are changed back if this fails.
	 * Settings the hardware can't do have to be corrected in `tty.termios`. Without this none of its settings can change.
	 */
	set_termios?(tty: TTY, old: Termios2, nowait: boolean): void | Promise<void>;
	/** How many bytes can be written right now. Without this there is always room. */
	write_room?(tty: TTY): number;
	/** How many bytes were written but not sent. Without this output is never held back. */
	chars_in_buffer?(tty: TTY): number;
	/** Wait for everything written to be sent */
	wait_until_sent?(tty: TTY, nowait: boolean): void | Promise<void>;
	/** Throw away everything written but not sent */
	flush_buffer?(tty: TTY, nowait: boolean): void | Promise<void>;
	/** Start or stop sending a break */
	break_ctl?(tty: TTY, active: boolean, nowait: boolean): void | Promise<void>;
	/** @returns the modem lines that are raised, as `modem_lines` */
	tiocmget?(tty: TTY, nowait: boolean): number | Promise<number>;
	/** Raise and lower modem lines */
	tiocmset?(tty: TTY, set: number, clear: number, nowait: boolean): void | Promise<void>;
	get_serial?(tty: TTY): SerialInfo;
	get_icount?(tty: TTY): SerialCounts;
	winsize?(tty: TTY): WinSize | undefined;
	/** Take a new size and signal whatever has to know, instead of only the foreground */
	resize?(tty: TTY, size: WinSize): void;
	/** Called when output is stopped with ^S or something like it */
	stop?(tty: TTY): void;
	/** Called when output goes on after that */
	start?(tty: TTY): void;
	/** Hang up on everything that has the terminal open, and leave it so that it can be opened again */
	vhangup?(tty: TTY): void;
	show_fdinfo?(tty: TTY): string;
	/**
	 * The terminal this one's output ends up on, which is only interesting for a tty that
	 * redirects somewhere else. Providing it is what gives the tty an `active` attribute,
	 * the way only `/dev/console` and `/dev/tty0` have one on Linux.
	 */
	active?(tty: TTY): string | undefined;
	ioctl?: Record<number, TTYIoctl>;
	/**
	 * The terminal a device file really refers to, for a driver that stands in for another terminal.
	 * This is what `/dev/console` is: a name for whichever terminal is the console.
	 */
	redirect?(tty: TTY, file: TTYFile): TTY | undefined;
	/** Stop driving the terminal and let go of whatever it is attached to */
	shutdown?(tty: TTY): void;
}

/** An open file of a terminal. `private_data` is the terminal it opened, and isn't there before that. */
export type TTYFile = Omit<DeviceFile<TTY | undefined>, 'ops'>;

/** One terminal, i.e. `struct tty_struct`. */
export class TTY {
	/** The line discipline, i.e. `tty->ldisc`. Only N_TTY exists. */
	public readonly ldisc: LineDiscipline;

	public termios: Termios2;

	/** The device in sysfs, only set while the tty is registered */
	public device?: Device;

	/** The process group that the terminal is in front of, i.e. `tty->ctrl.pgrp` */
	public foreground?: number;

	/** The session that the terminal controls, i.e. `tty->ctrl.session` */
	public session?: number;

	/** The other end of a pseudo-terminal */
	public link?: TTY;

	/** Whether nothing has the other end of a pseudo-terminal open anymore, i.e. `TTY_OTHER_CLOSED` */
	public other_closed: boolean = false;

	/** Whether what is read starts with a byte that says what it is, for the master of a pseudo-terminal */
	public packet: boolean = false;

	/** What the other end hears about in packet mode, as `PacketStatus` */
	public packet_status: number = 0;

	/** Whether only a privileged process can open the terminal again, i.e. `TTY_EXCLUSIVE` */
	public exclusive: boolean = false;

	public constructor(
		public readonly driver: TTYDriver,
		/** Which line of the driver this is, i.e. `tty->index` */
		public readonly index: number
	) {
		this.termios = { ...driver.init_termios };
		this.ldisc = new LineDiscipline(this);
	}

	/** What this line is called, e.g. `ttyS0` for line 0 of a driver named `ttyS`. */
	public get name(): string {
		return this.driver.name + (this.driver.name_base + this.index);
	}

	public get dev_t(): { major: number; minor: number } {
		return { major: this.driver.major, minor: this.driver.minor_start + this.index };
	}

	/** What `TIOCSWINSZ` was told, for a terminal whose driver can't work its own size out */
	#win_size?: WinSize;

	/** How big the terminal is. Terminals that can't say are 80x24, except for pseudo-terminals, which have no size until they get one. */
	public get winsize(): WinSize {
		const unknown = this.driver.type == 'pty' ? { rows: 0, cols: 0 } : { rows: 24, cols: 80 };
		return this.driver.ops.winsize?.(this) ?? this.#win_size ?? unknown;
	}

	/**
	 * Tell the terminal how big it is, i.e. `TIOCSWINSZ`.
	 * A driver that knows its own size keeps reporting that, since it is the one that can tell.
	 */
	public set winsize(size: WinSize) {
		this.#win_size = size;
	}

	/** Bytes that have been read from the terminal and are waiting to be handed over */
	public get available(): number {
		return this.ldisc.available;
	}

	/** Whatever is waiting for input to arrive or output to be sent, i.e. `tty->read_wait` and `tty->write_wait` */
	public readonly read_wait = new WaitQueue();

	/** Whether a read would come back with something, i.e. `input_available_p` */
	public get readable(): boolean {
		return this.ldisc.readable();
	}

	/**
	 * Wait for input to arrive, i.e. `add_wait_queue(&tty->read_wait, ...)`.
	 * @returns a function that stops waiting, i.e. `remove_wait_queue`
	 */
	public wait_read(waiter: () => void): () => void {
		return this.read_wait.wait_with(waiter);
	}

	/**
	 * Let whatever is waiting know there is input to be read,
	 * i.e. `wake_up_interruptible_poll(&tty->read_wait, EPOLLIN)`.
	 * The line discipline is what decides when that is, since only it knows whether a line is finished.
	 */
	public wake_read(): void {
		this.read_wait.wake_up();
	}

	/** Let whatever is waiting know there is room for output, i.e. `tty_wakeup` */
	public wake_write(): void {
		this.read_wait.wake_up();
	}

	/** What a driver that is holding off input waits on */
	protected readonly unthrottle_wait = new WaitQueue();

	/**
	 * Carry on with input that there was no room for, i.e. `n_tty_check_unthrottle`.
	 * @internal
	 */
	public wake_unthrottle(): void {
		this.flush_input();
		this.unthrottle_wait.wake_up();
		this.link?.wake_write();
	}

	/**
	 * Hold off while there is too much input nobody has read, i.e. `tty_throttle`.
	 * @param keep_waiting checked every time something is read, or `wake_unthrottle` is called
	 */
	public async throttle(keep_waiting: () => boolean): Promise<void> {
		if (!this.ldisc.full && !this.pending.length) return;
		await wait_event(this.unthrottle_wait, () => (!this.pending.length && this.available <= unthrottle_threshold) || !keep_waiting());
	}

	/** Whether the terminal went away while it was open. Files that have it open are of no more use. */
	public hung_up: boolean = false;

	/** Whatever is waiting for a break to be over, unless the terminal hangs up first */
	protected readonly break_wait = new WaitQueue();

	/**
	 * Cut off everything that has the terminal open, i.e. `tty_hangup`.
	 * Whoever drives the terminal has to stop on its own.
	 */
	public hangup(): void {
		if (this.hung_up) return;
		this.hung_up = true;

		const leader = processes.get(this.session ?? 0);
		if (leader) {
			leader.old_foreground = this.foreground;
			leader.kill(Signal.HUP);
			leader.kill(Signal.CONT);
		}
		this.clear_session();

		this.pending.length = 0;
		this.packet_status = 0;
		this.ldisc.flush();
		this.break_wait.wake_up();
		this.read_wait.wake_up();
	}

	/** The leader of the session and everything in the foreground */
	protected hangup_targets(): Set<Process> {
		const leader = processes.get(this.session ?? 0);
		return new Set([...(leader ? [leader] : []), ...(this.foreground === undefined ? [] : process_group(this.foreground))]);
	}

	/** Stop controlling a session, i.e. `session_clear_tty` */
	public clear_session(): void {
		for (const proc of processes.values()) if (proc.tty === this && proc.sid == this.session) proc.tty = null;
		this.session = undefined;
		this.foreground = undefined;
	}

	/**
	 * Hang up on everything in the foreground because the leader of the session left it, i.e. `disassociate_ctty`.
	 * @param exiting whether that is because the leader exited
	 */
	public leave_session(session: number, exiting: boolean): void {
		if (this.session != session) return;

		const targets = this.hangup_targets();
		this.clear_session();
		for (const proc of targets) {
			proc.kill(Signal.HUP);
			if (!exiting || this.driver.type != 'pty') proc.kill(Signal.CONT);
		}
	}

	/** Become the controlling terminal of a session, i.e. `proc_set_tty` */
	public set_session(leader: Process): void {
		leader.tty = this;
		this.session = leader.sid;
		this.foreground = leader.pgid;
	}

	/**
	 * Stop a process that uses the terminal from the background, i.e. `__tty_check_change`.
	 * @param signal `TTIN` for reading, and `TTOU` for anything else
	 * @throws EINTR if it was signaled, and EIO if there is nothing that could continue it
	 */
	public check_change(proc: Process | undefined, signal: Signal): void {
		if (!proc || proc.tty !== this || this.foreground === undefined || proc.pgid == this.foreground) return;

		if (proc.is_ignored(signal)) {
			if (signal == Signal.TTIN) throw withErrno('EIO');
			return;
		}
		if (is_orphaned_pgrp(proc.pgid)) throw withErrno('EIO');

		kill_pgrp(proc.pgid, signal);
		throw withErrno('EINTR');
	}

	/**
	 * Take bytes from the terminal.
	 * Call this from whatever is driving the tty when the user types something.
	 */
	public receive(data: Uint8Array | string): void {
		this.pending.push({ data: typeof data == 'string' ? encodeUTF8(data) : data });
		this.flush_input();
	}

	/**
	 * Take a byte that didn't arrive properly.
	 * @param byte what arrived in its place, if that is known
	 */
	public receive_error(error: ReceiveError, byte?: number): void {
		this.pending.push({ data: new Uint8Array(byte === undefined ? [] : [byte]), error });
		this.flush_input();
	}

	/** Input that the line discipline has no room for yet, i.e. the flip buffers of `tty->port` */
	protected readonly pending: { data: Uint8Array; error?: ReceiveError }[] = [];

	protected flushing: boolean = false;

	/** How many bytes the line discipline has no room for yet */
	public get pending_input(): number {
		return this.pending.reduce((total, { data }) => total + data.byteLength, 0);
	}

	/** Throw away input that the line discipline has no room for yet, i.e. `tty_buffer_flush` */
	public drop_pending(): void {
		this.pending.length = 0;
	}

	/** Give the line discipline as much of the input as it takes, i.e. `flush_to_ldisc` */
	protected flush_input(): void {
		if (this.flushing) return;
		this.flushing = true;

		try {
			while (this.pending.length) {
				const [{ data, error }] = this.pending;
				const received = this.ldisc.receive(data, error);
				if (received < data.byteLength) {
					this.pending[0] = { data: data.subarray(received), error };
					return;
				}
				this.pending.shift();
			}
		} finally {
			this.flushing = false;
		}
	}

	/** Whether output is stopped, i.e. `tty->flow.stopped` */
	public stopped: boolean = false;

	/** Whether only `TCXONC` can start output again, i.e. `tty->flow.tco_stopped` */
	public held: boolean = false;

	/** Stop output, i.e. `stop_tty` */
	public stop(): void {
		if (this.stopped) return;
		this.stopped = true;
		this.driver.ops.stop?.(this);
	}

	/** Go on with output that was stopped, i.e. `start_tty` */
	public start(): void {
		if (!this.stopped || this.held) return;
		this.stopped = false;
		this.driver.ops.start?.(this);
		this.ldisc.process_echoes();
		this.wake_write();
	}

	/** Send a character ahead of everything else, i.e. `tty_send_xchar` */
	public send_char(byte: number, nowait: boolean): void | Promise<void> {
		return this.write_raw(new Uint8Array([byte]), nowait);
	}

	/** How many bytes can be written right now, i.e. `tty_write_room` */
	public get write_room(): number {
		if (this.stopped) return 0;
		return this.driver.ops.write_room?.(this) ?? Infinity;
	}

	/** How many open files refer to the terminal, i.e. `tty->count` */
	public count: number = 0;

	/** Set while the driver is closing the terminal, which has to finish before it can be opened again */
	protected closing?: Promise<void>;

	/** Start using the terminal, i.e. the `open` half of `tty_operations` */
	public open(): void | Promise<void> {
		if (this.closing) return this.closing.then(() => this.open());
		if (this.exclusive && this.count && current && !capable(current, Cap.SYS_ADMIN)) throw withErrno('EBUSY');

		this.count++;

		try {
			const opening = this.driver.ops.open?.(this);
			if (!(opening instanceof Promise)) return;

			return opening.catch(error => {
				this.count--;
				throw error;
			});
		} catch (error) {
			this.count--;
			throw error;
		}
	}

	/** Stop using the terminal */
	public close(): void | Promise<void> {
		this.count--;
		if (!this.count) this.exclusive = false;
		if (this.hung_up) return;

		const closing = this.driver.ops.close?.(this);
		if (!(closing instanceof Promise)) return;

		const settled = closing
			.catch(() => {})
			.then(() => {
				if (this.closing === settled) this.closing = undefined;
			});
		this.closing = settled;
		return closing;
	}

	/**
	 * Signal whatever the terminal is in front of, like what `__isig` and `TIOCSWINSZ` do.
	 * @returns whether there was anything to signal
	 */
	public signal(signal: Signal): boolean {
		return this.foreground !== undefined && kill_pgrp(this.foreground, signal);
	}

	/** Send bytes to the terminal, after output processing. This doesn't care whether output is stopped. */
	public write(data: Uint8Array, nowait: boolean = false): void | Promise<void> {
		return this.write_raw(this.ldisc.process_output(data).output, nowait);
	}

	/** Send bytes to the terminal without output processing, e.g. for echoing */
	public write_raw(data: Uint8Array, nowait: boolean = false): void | Promise<void> {
		if (this.hung_up) throw withErrno('EIO');
		if (this.breaking) {
			if (nowait) throw withErrno('ENOTSUP');
			return this.breaking.then(() => this.write_raw(data));
		}

		return this.driver.ops.write(this, data, nowait);
	}

	/** How many bytes were written but not sent, i.e. `tty_chars_in_buffer` */
	public get chars_in_buffer(): number {
		return this.driver.ops.chars_in_buffer?.(this) ?? 0;
	}

	/** Wait for everything written to be sent, i.e. `tty_wait_until_sent` */
	public wait_until_sent(nowait: boolean = false): void | Promise<void> {
		return this.driver.ops.wait_until_sent?.(this, nowait);
	}

	/** Set while a break is being sent, which nothing can be written during */
	protected breaking?: Promise<void>;

	/**
	 * Send a break, once everything written is sent. A signal for `proc` cuts either short.
	 * @param duration in milliseconds
	 */
	public async send_break(duration: number, proc?: Process): Promise<void> {
		await interruptible(Promise.resolve(this.wait_until_sent()), proc);
		while (this.breaking) await this.breaking;
		if (this.hung_up) throw withErrno('EIO');

		const { ops } = this.driver;
		if (!ops.break_ctl) return;

		const { promise, resolve } = Promise.withResolvers<void>();
		this.breaking = promise;

		try {
			await ops.break_ctl(this, true, false);

			try {
				await wait_event_any([this.break_wait], () => this.hung_up, proc, duration);
			} finally {
				if (!this.hung_up) await ops.break_ctl(this, false, false);
			}

			if (this.hung_up) throw withErrno('EIO');
		} finally {
			this.breaking = undefined;
			resolve();
		}
	}

	/** Change the line settings, i.e. `TCSETS`. The speeds follow what `cflag` says, unless that is `BOTHER`. */
	public set_termios(termios: Partial<Termios2>, nowait: boolean = false): void | Promise<void> {
		const old = this.termios;
		const changed = { ...old, ...termios };
		[changed.ispeed, changed.ospeed] = [termios_input_baud_rate(changed), termios_baud_rate(changed)];
		if (!this.driver.ops.set_termios) termios_copy_hw(changed, old);
		this.termios = changed;

		const restore = (error: unknown): never => {
			if (this.termios === changed) this.termios = old;
			throw error;
		};

		try {
			const setting = this.driver.ops.set_termios?.(this, old, nowait);
			if (setting instanceof Promise) return setting.then(() => this.ldisc.set_termios(old), restore);
		} catch (error) {
			restore(error);
		}

		this.ldisc.set_termios(old);
	}

	/** The attributes the tty's device gets in sysfs */
	protected attrs(): Device['attrs'] {
		const attrs: Device['attrs'] = {
			line: { mode: 0o444, show: () => this.index + '\n' },
			winsize: { mode: 0o444, show: () => `${this.winsize.rows} ${this.winsize.cols}\n` },
			termios: { mode: 0o444, show: () => show_termios(this.termios) },
		};

		if (this.driver.ops.active) attrs.active = { mode: 0o444, show: () => (this.driver.ops.active!(this) ?? '(none)') + '\n' };

		return attrs;
	}

	/**
	 * Add the tty to sysfs and `/dev`, i.e. `tty_register_device`.
	 * @param name Overrides the name worked out from the driver, which is how `/dev/tty` and `/dev/console` get theirs
	 * @param parent The device the terminal is part of
	 */
	public register(name: string = this.name, parent?: Device): void {
		if (this.device) throw withErrno('EEXIST');

		this.device = new Device({ name, class: tty_class, dev_t: this.dev_t, parent });
		this.device.attrs = this.attrs();
		this.device.register();
	}

	public unregister(): void {
		this.device?.unregister();
		delete this.device;
	}
}

export enum TtyIoctl {
	GetTermios = 0x5401,
	SetTermios = 0x5402,
	SetTermiosDrain = 0x5403,
	SetTermiosFlush = 0x5404,
	SendBreak = 0x5409,
	Flow = 0x540a,
	Flush = 0x540b,
	SetExclusive = 0x540c,
	ClearExclusive = 0x540d,
	SetControlling = 0x540e,
	GetPgrp = 0x540f,
	SetPgrp = 0x5410,
	OutputQueue = 0x5411,
	SendInput = 0x5412,
	GetWinsize = 0x5413,
	SetWinsize = 0x5414,
	GetModemLines = 0x5415,
	RaiseModemLines = 0x5416,
	LowerModemLines = 0x5417,
	SetModemLines = 0x5418,
	InputQueue = 0x541b,
	DropControlling = 0x5422,
	GetSerial = 0x541e,
	SendLongBreak = 0x5425,
	StartBreak = 0x5427,
	StopBreak = 0x5428,
	GetSession = 0x5429,
	HangUp = 0x5437,
	WaitModemLines = 0x545c,
	GetSerialCounts = 0x545d,
	GetExclusive = 0x80045440,
	GetTermios2 = 0x802c542a,
	SetTermios2 = 0x402c542b,
	SetTermios2Drain = 0x402c542c,
	SetTermios2Flush = 0x402c542d,
}

/** How long a break lasts when nothing says otherwise, in milliseconds */
const break_duration = 250;

/** How much output can be waiting before a write has to, i.e. `WAKEUP_CHARS` */
const wakeup_chars = 256;

/**
 * What a terminal answers, for
 * `fs.ioctlSync<TtyIoctl.GetWinsize, TTYIoctlOps>('/dev/tty', TtyIoctl.GetWinsize)`.
 */
export interface TTYIoctlOps extends IoctlOps {
	[TtyIoctl.GetTermios](): Termios;
	[TtyIoctl.SetTermios]($: IoctlContext, termios: Partial<Termios>): void;
	[TtyIoctl.SetTermiosDrain]($: IoctlContext, termios: Partial<Termios>): void;
	[TtyIoctl.SetTermiosFlush]($: IoctlContext, termios: Partial<Termios>): void;
	[TtyIoctl.Flow]($: IoctlContext, action: FlowAction): void;
	[TtyIoctl.Flush]($: IoctlContext, queue?: number): void;
	[TtyIoctl.SetExclusive](): void;
	[TtyIoctl.ClearExclusive](): void;
	[TtyIoctl.GetExclusive](): number;
	[TtyIoctl.HangUp](): void;
	[TtyIoctl.GetPgrp](): number;
	[TtyIoctl.SetPgrp]($: IoctlContext, pgid: number): void;
	[TtyIoctl.GetSession](): number;
	/** @param steal 1 to take it from another session */
	[TtyIoctl.SetControlling]($: IoctlContext, steal?: number): void;
	[TtyIoctl.DropControlling](): void;
	[TtyIoctl.OutputQueue](): number;
	[TtyIoctl.SendInput]($: IoctlContext, text: string): void;
	[TtyIoctl.GetWinsize](): WinSize;
	[TtyIoctl.SetWinsize]($: IoctlContext, size: WinSize): void;
	[TtyIoctl.InputQueue](): number;
	/** Without a break when the argument isn't 0, which is what `tcdrain` does */
	[TtyIoctl.SendBreak]($: IoctlContext, only_drain?: number): void;
	/** @param duration in tenths of a second */
	[TtyIoctl.SendLongBreak]($: IoctlContext, duration?: number): void;
	[TtyIoctl.StartBreak](): void;
	[TtyIoctl.StopBreak](): void;
	[TtyIoctl.GetModemLines](): number;
	[TtyIoctl.RaiseModemLines]($: IoctlContext, lines: number): void;
	[TtyIoctl.LowerModemLines]($: IoctlContext, lines: number): void;
	[TtyIoctl.SetModemLines]($: IoctlContext, lines: number): void;
	/** Wait for one of the lines to change */
	[TtyIoctl.WaitModemLines]($: IoctlContext, lines: number): void;
	[TtyIoctl.GetSerial](): SerialInfo;
	[TtyIoctl.GetSerialCounts](): SerialCounts;
	[TtyIoctl.GetTermios2](): Termios2;
	[TtyIoctl.SetTermios2]($: IoctlContext, termios: Partial<Termios2>): void;
	[TtyIoctl.SetTermios2Drain]($: IoctlContext, termios: Partial<Termios2>): void;
	[TtyIoctl.SetTermios2Flush]($: IoctlContext, termios: Partial<Termios2>): void;
}

/** The end of a pseudo-terminal that has the settings and the session, which is never the master, i.e. `tty_pair_get_tty` */
function real_tty(tty: TTY): TTY {
	return tty.driver.subtype == 'master' ? tty.link! : tty;
}

function get_termios($: DeviceIoctlContext, tty: TTY): Termios2 {
	const { termios } = real_tty(tty);
	return { ...termios, cc: [...termios.cc] };
}

function set_termios({ nowait }: DeviceIoctlContext, tty: TTY, termios: Partial<Termios2>): void | Promise<void> {
	return real_tty(tty).set_termios(termios, nowait);
}

/** Wait for everything written to be sent, unless a signal arrives */
function drain({ nowait, process }: DeviceIoctlContext, tty: TTY): void | Promise<void> {
	const sending = tty.wait_until_sent(nowait);
	return sending instanceof Promise ? interruptible(sending, process) : sending;
}

function set_termios_drain(context: DeviceIoctlContext, tty: TTY, termios: Partial<Termios2>): void | Promise<void> {
	const { nowait } = context;
	const target = real_tty(tty);
	const sending = drain(context, target);
	return sending instanceof Promise ? sending.then(() => target.set_termios(termios)) : target.set_termios(termios, nowait);
}

function set_termios_flush(context: DeviceIoctlContext, tty: TTY, termios: Partial<Termios2>): void | Promise<void> {
	const setting = set_termios_drain(context, tty, termios);
	const { ldisc } = real_tty(tty);
	if (setting instanceof Promise) return setting.then(() => ldisc.flush());
	ldisc.flush();
}

/** The modem lines a program can change */
const output_lines = modem_lines.DTR | modem_lines.RTS;

function send_break(context: DeviceIoctlContext, tty: TTY, duration: number): void | Promise<void> {
	if (!tty.driver.ops.break_ctl) return drain(context, tty);
	if (context.nowait) throw withErrno('ENOTSUP');
	return tty.send_break(duration, context.process);
}

function set_modem_lines({ nowait }: DeviceIoctlContext, tty: TTY, set: number, clear: number): void | Promise<void> {
	if (!tty.driver.ops.tiocmset) throw withErrno('ENOTTY');
	return tty.driver.ops.tiocmset(tty, set & output_lines, clear & output_lines, nowait);
}

/**
 * What the tty layer answers on its own, i.e. the switch in `tty_ioctl`.
 * `TTYIoctlOps` in `./ioctls.js` is what each of these takes and gives back.
 */
export const tty_ioctls: Record<number, TTYIoctl> = {
	// A copy, so changing the settings has to go through `set_termios` and the driver hears about it
	[TtyIoctl.GetTermios]: get_termios,
	[TtyIoctl.SetTermios]: set_termios,
	[TtyIoctl.SetTermiosDrain]: set_termios_drain,
	[TtyIoctl.SetTermiosFlush]: set_termios_flush,
	[TtyIoctl.GetTermios2]: get_termios,
	[TtyIoctl.SetTermios2]: set_termios,
	[TtyIoctl.SetTermios2Drain]: set_termios_drain,
	[TtyIoctl.SetTermios2Flush]: set_termios_flush,
	[TtyIoctl.Flow]: ({ nowait }, tty, action: FlowAction): void | Promise<void> => {
		switch (action) {
			case FlowAction.StopOutput:
				tty.held = true;
				return tty.stop();
			case FlowAction.StartOutput:
				if (!tty.held) return;
				tty.held = false;
				return tty.start();
			case FlowAction.StopInput:
			case FlowAction.StartInput: {
				const byte = tty.termios.cc[action == FlowAction.StopInput ? cc.VSTOP : cc.VSTART];
				return byte ? tty.send_char(byte, nowait) : undefined;
			}
			default:
				throw withErrno('EINVAL');
		}
	},
	[TtyIoctl.SetExclusive]: ($, tty): void => void (tty.exclusive = true),
	[TtyIoctl.ClearExclusive]: ($, tty): void => void (tty.exclusive = false),
	[TtyIoctl.GetExclusive]: ($, tty): number => Number(tty.exclusive),
	[TtyIoctl.HangUp]: ({ process }, tty): void => {
		if (process) require_capable(process, Cap.SYS_ADMIN);
		if (!tty.driver.ops.vhangup) throw withErrno('ENOTTY');
		tty.driver.ops.vhangup(tty);
	},
	[TtyIoctl.Flush]: ({ nowait }, tty, queue: number = tcflush.TCIFLUSH): void | Promise<void> => {
		if (!Object.values<number>(tcflush).includes(queue)) throw withErrno('EINVAL');
		const flushing = queue == tcflush.TCOFLUSH || queue == tcflush.TCIOFLUSH ? tty.driver.ops.flush_buffer?.(tty, nowait) : undefined;
		if (queue == tcflush.TCIFLUSH || queue == tcflush.TCIOFLUSH) tty.ldisc.flush();
		return flushing;
	},
	[TtyIoctl.GetPgrp]: ({ process }, tty): number => {
		const real = real_tty(tty);
		if (tty === real && process && process.tty !== real) throw withErrno('ENOTTY');
		return real.foreground ?? 0;
	},
	[TtyIoctl.SetPgrp]: ({ process }, tty, pgid: number): void => {
		const real = real_tty(tty);
		if (process && (process.tty !== real || process.sid != real.session)) throw withErrno('ENOTTY');
		if (pgid < 0) throw withErrno('EINVAL');

		const [member] = process_group(pgid);
		if (!member) throw withErrno('ESRCH');
		if (process && member.sid != process.sid) throw withErrno('EPERM');
		real.foreground = pgid;
	},
	[TtyIoctl.GetSession]: ({ process }, tty): number => {
		const real = real_tty(tty);
		if ((tty === real && process && process.tty !== real) || real.session === undefined) throw withErrno('ENOTTY');
		return real.session;
	},
	[TtyIoctl.SetControlling]: ({ process }, tty, steal: number = 0): void => {
		if (!process) throw withErrno('EPERM');
		const real = real_tty(tty);
		const is_leader = process.sid == process.pid;
		if (is_leader && process.tty === real && real.session == process.sid) return;
		if (!is_leader || process.tty) throw withErrno('EPERM');

		if (real.session !== undefined) {
			if (steal != 1) throw withErrno('EPERM');
			require_capable(process, Cap.SYS_ADMIN);
			real.clear_session();
		}
		real.set_session(process);
	},
	[TtyIoctl.DropControlling]: ({ process }, tty): void => {
		if (!process || process.tty !== tty) throw withErrno('ENOTTY');
		process.tty = null;
		if (process.sid == process.pid) tty.leave_session(process.sid, false);
	},
	[TtyIoctl.OutputQueue]: ($, tty): number => tty.chars_in_buffer,
	[TtyIoctl.SendInput]: ({ process }, tty, text: string): void => {
		if (process && process.tty !== tty) require_capable(process, Cap.SYS_ADMIN);
		tty.ldisc.push(text);
	},
	[TtyIoctl.InputQueue]: ($, tty): number => tty.ldisc.input_queue,
	[TtyIoctl.GetWinsize]: ($, tty): WinSize => tty.winsize,
	[TtyIoctl.SetWinsize]: ($, tty, size: WinSize): void => {
		if (typeof size?.rows != 'number' || typeof size.cols != 'number') throw withErrno('EINVAL');

		const { rows, cols, xpixel = 0, ypixel = 0 } = tty.winsize;
		if (size.rows == rows && size.cols == cols && (size.xpixel ?? 0) == xpixel && (size.ypixel ?? 0) == ypixel) return;
		if (tty.driver.ops.resize) return tty.driver.ops.resize(tty, size);
		tty.winsize = size;
		tty.signal(Signal.WINCH);
	},
	[TtyIoctl.SendBreak]: ($, tty, only_drain?: number) => (only_drain ? drain($, tty) : send_break($, tty, break_duration)),
	[TtyIoctl.SendLongBreak]: ($, tty, duration?: number) => send_break($, tty, duration ? duration * 100 : break_duration),
	[TtyIoctl.StartBreak]: ($, tty): void | Promise<void> => {
		const sending = drain($, tty);
		if (sending instanceof Promise) return sending.then(() => tty.driver.ops.break_ctl?.(tty, true, false));
		return tty.driver.ops.break_ctl?.(tty, true, $.nowait);
	},
	[TtyIoctl.StopBreak]: ({ nowait }, tty): void | Promise<void> => tty.driver.ops.break_ctl?.(tty, false, nowait),
	[TtyIoctl.GetModemLines]: ({ nowait }, tty): number | Promise<number> => {
		if (!tty.driver.ops.tiocmget) throw withErrno('ENOTTY');
		return tty.driver.ops.tiocmget(tty, nowait);
	},
	[TtyIoctl.RaiseModemLines]: ($, tty, lines: number) => set_modem_lines($, tty, lines, 0),
	[TtyIoctl.LowerModemLines]: ($, tty, lines: number) => set_modem_lines($, tty, 0, lines),
	[TtyIoctl.SetModemLines]: ($, tty, lines: number) => set_modem_lines($, tty, lines, ~lines),
	[TtyIoctl.GetSerial]: ($, tty): SerialInfo => {
		if (!tty.driver.ops.get_serial) throw withErrno('ENOTTY');
		return tty.driver.ops.get_serial(tty);
	},
	[TtyIoctl.GetSerialCounts]: ($, tty): SerialCounts => {
		if (!tty.driver.ops.get_icount) throw withErrno('ENOTTY');
		return tty.driver.ops.get_icount(tty);
	},
};

/** What changes the terminal, which stops a process in the background, i.e. the first switch in `tty_ioctl` */
const changing_ioctls = new Set<TtyIoctl>([
	...[TtyIoctl.SetTermios, TtyIoctl.SetTermiosDrain, TtyIoctl.SetTermiosFlush, TtyIoctl.Flush, TtyIoctl.Flow, TtyIoctl.SetPgrp],
	...[TtyIoctl.SetTermios2, TtyIoctl.SetTermios2Drain, TtyIoctl.SetTermios2Flush],
	...[TtyIoctl.SendBreak, TtyIoctl.SendLongBreak, TtyIoctl.StartBreak, TtyIoctl.StopBreak],
]);

/** The line settings, in the shape `stty -a` prints them */
function show_termios(termios: Termios2): string {
	const on = (flags: number, all: Record<string, number>) =>
		Object.entries(all)
			.map(([name, bit]) => (flags & bit ? name.toLowerCase() : '-' + name.toLowerCase()))
			.join(' ');

	const { CSTOPB, CREAD, PARENB, PARODD, HUPCL, CLOCAL, CRTSCTS } = cflags;
	const size = 'cs' + (5 + ((termios.cflag & cflags.CSIZE) >> 4));
	const control = `${size} ${on(termios.cflag, { CSTOPB, CREAD, PARENB, PARODD, HUPCL, CLOCAL, CRTSCTS })}`;

	return [
		`iflag:\t${on(termios.iflag, iflags)}`,
		`oflag:\t${on(termios.oflag, oflags)}`,
		`cflag:\t${control}`,
		`lflag:\t${on(termios.lflag, lflags)}`,
		`speed:\t${termios.ospeed}\n`,
	].join('\n');
}

export interface TTYDriverInit extends Partial<
	Pick<TTYDriver, 'name_base' | 'minor_start' | 'lines' | 'type' | 'subtype' | 'init_termios' | 'owner'>
> {
	name: string;
	/** 0 to have one allocated when the driver registers */
	major: number;
	ops: TTYOperations;
}

/**
 * A tty driver, i.e. `struct tty_driver`.
 */
export class TTYDriver {
	public readonly name!: string;
	/** 0 while there isn't one yet, for a driver that has it allocated when it registers */
	public major!: number;
	public readonly ops!: TTYOperations;

	/** The number the driver starts counting names from, e.g. 1 for `/dev/ttyS1` being line 0 */
	public readonly name_base: number = 0;

	/** The first minor this driver is responsible for */
	public readonly minor_start: number = 0;

	/** How many lines this driver has, i.e. `tty_driver.num` */
	public readonly lines: number = 1;

	public readonly type: TTYDriverType = 'serial';

	public readonly subtype?: string;

	public readonly init_termios: Termios2 = default_termios;

	public owner?: Module;

	/** The lines that have been created, by index */
	public readonly ttys = new Map<number, TTY>();

	protected readonly dynamic_major: boolean;

	/** Only set while the driver is registered */
	protected cdev?: CharDevice;

	public constructor(init: TTYDriverInit) {
		if (!init.name || init.major === undefined || !init.ops) throw withErrno('EINVAL');
		Object.assign(this, init);
		this.dynamic_major = !init.major;

		this.fops.ioctl = {};
		for (const [command, op] of Object.entries({ ...this.ops.ioctl, ...tty_ioctls }))
			this.fops.ioctl[+command] = ($, file, ...args) => {
				const tty = this.tty_of(file);
				if (tty.hung_up) throw withErrno($.command == (TtyIoctl.SetPgrp as number) ? 'ENOTTY' : 'EIO');
				if (changing_ioctls.has($.command)) real_tty(tty).check_change($.process, Signal.TTOU);
				return op($, tty, ...args);
			};
	}

	/**
	 * The tty a device file refers to, worked out from its minor.
	 * A driver that stands in for another terminal gets to say which one that is.
	 * A file stays with a terminal that hung up, since the line can belong to a new one.
	 */
	protected tty_of(file: TTYFile): TTY {
		const tty = this.ttys.get(file.devt.minor - this.minor_start);
		const redirected = tty && this.ops.redirect?.(tty, file);
		if (redirected) return redirected;
		if (file.private_data?.hung_up) return file.private_data;
		if (!tty) throw withErrno('ENXIO');
		return tty;
	}

	/** What a terminal is ready for, i.e. `n_tty_poll` */
	protected poll(tty: TTY): number {
		if (tty.hung_up) return EPOLLIN | EPOLLOUT | EPOLLERR | EPOLLHUP;
		return (
			(tty.ldisc.poll_readable ? EPOLLIN : 0) |
			(tty.packet && tty.link?.packet_status ? EPOLLPRI | EPOLLIN : 0) |
			(tty.other_closed ? EPOLLHUP : 0) |
			(tty.chars_in_buffer < wakeup_chars && tty.write_room > 0 ? EPOLLOUT : 0)
		);
	}

	/** Become the controlling terminal of a leader that opened its first terminal, i.e. `tty_open_proc_set_tty` */
	protected take_control(file: DeviceFile, tty: TTY, proc?: Process): void {
		if (this.ops.redirect || this.subtype == 'master' || file.flags & (O_NOCTTY | O_WRONLY)) return;
		if (proc && !proc.tty && proc.sid == proc.pid && tty.session === undefined) tty.set_session(proc);
	}

	/** What the character device layer sees. Reads drain the line discipline, writes go to the terminal. */
	public readonly fops: FileOperations<TTY> = {
		stream: true,
		// What a file refers to can change while it is open, but it has to close the terminal it opened
		open: file => {
			const proc = current;
			const tty = (file.private_data = this.tty_of(file));
			const opening = tty.open();
			if (opening instanceof Promise) return opening.then(() => this.take_control(file, tty, proc));
			this.take_control(file, tty, proc);
		},
		release: file => file.private_data.close(),
		read: (file, buffer, start, end, nowait, proc) =>
			this.tty_of(file).ldisc.read(buffer.subarray(0, Math.max(end - start, 0)), file.flags & O_NONBLOCK ? undefined : proc),
		write: (file, buffer, offset, nowait, proc) => {
			const tty = this.tty_of(file);
			if (!proc) return tty.write(buffer, nowait);
			return file.flags & O_NONBLOCK ? tty.ldisc.write(buffer) : tty.ldisc.write(buffer, proc);
		},
		// The line discipline does the waiting
		read_ready: () => true,
		write_ready: () => true,
		job_control: (file, proc, writing) => {
			const tty = this.tty_of(file);
			if (!writing) tty.check_change(proc, Signal.TTIN);
			else if (tty.termios.lflag & lflags.TOSTOP) tty.check_change(proc, Signal.TTOU);
		},
		poll: file => this.poll(this.tty_of(file)),
		poll_wait: file => this.tty_of(file).read_wait,
		show_fdinfo: file => this.ops.show_fdinfo?.(this.tty_of(file)) ?? '',
		ioctl: {},
	};

	/** Make a line, i.e. `tty_driver.ttys[index]` being filled in */
	public line(index: number = 0): TTY {
		if (index < 0 || index >= this.lines) throw withErrno('ENXIO', `${this.name}: no line ${index}`);

		let tty = this.ttys.get(index);
		if (!tty) {
			tty = new TTY(this, index);
			this.ttys.set(index, tty);
		}
		return tty;
	}

	/** Reserve the driver's device numbers and publish its operations, i.e. `tty_register_driver`. */
	public register(): void {
		if (this.cdev) throw withErrno('EBUSY');

		if (this.dynamic_major) this.major = char_dev.alloc_region(this.minor_start, this.lines, this.name).major;
		else char_dev.register_region({ major: this.major, minor: this.minor_start }, this.lines, this.name);

		const dev_t = { major: this.major, minor: this.minor_start };

		this.cdev = new CharDevice(this.fops, this.owner);

		try {
			this.cdev.add(dev_t, this.lines);
		} catch (e) {
			char_dev.unregister_region(dev_t, this.lines);
			if (this.dynamic_major) this.major = 0;
			delete this.cdev;
			throw e;
		}
	}

	/** Take every line out of sysfs and give the device numbers back, i.e. `tty_unregister_driver`. */
	public unregister(): void {
		if (!this.cdev) return;

		for (const tty of this.ttys.values()) {
			this.ops.shutdown?.(tty);
			tty.unregister();
		}
		this.ttys.clear();

		this.cdev.del();
		delete this.cdev;

		char_dev.unregister_region({ major: this.major, minor: this.minor_start }, this.lines);
		if (this.dynamic_major) this.major = 0;
	}

	public [Symbol.dispose](): void {
		this.unregister();
	}
}
