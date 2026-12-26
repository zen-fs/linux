// SPDX-License-Identifier: LGPL-3.0-or-later
import type { IoctlContext, IoctlOps } from '@zenfs/core/internal/ioctl';
import type { Termios } from '@zenfs/linux/uapi/abi';
import { iflags, lflags, oflags, tcflush } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import { Device, type DevNode } from '../../device.js';
import * as char_dev from '../../fs/char_dev.js';
import { CharDevice } from '../../fs/char_dev.js';
import type { DeviceFile, DeviceIoctlContext, FileOperations } from '../../fs/devtmpfs.js';
import { EPOLLIN, EPOLLOUT } from '../../fs/devtmpfs.js';
import type { Module } from '../../module.js';
import type { Process } from '../../process.js';
import { Signal } from '../../signal.js';
import { WaitQueue } from '../../wait.js';
import { Class } from '../base/class.js';
import { LineDiscipline } from './n_tty.js';
import { default_termios } from './termios.js';

/** What a tty is driving, i.e. `enum tty_driver_type` */
export type TTYDriverType = 'system' | 'console' | 'serial' | 'pty';

/** How big the terminal is, i.e. `struct winsize` */
export interface WinSize {
	rows: number;
	cols: number;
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
	/** Called after the line settings change, e.g. when something turns off echo. They are changed back if this fails. */
	set_termios?(tty: TTY, old: Termios, nowait: boolean): void | Promise<void>;
	winsize?(tty: TTY): WinSize | undefined;
	/**
	 * The terminal this one's output ends up on, which is only interesting for a tty that
	 * redirects somewhere else. Providing it is what gives the tty an `active` attribute,
	 * the way only `/dev/console` and `/dev/tty0` have one on Linux.
	 */
	active?(tty: TTY): string | undefined;
	ioctl?: Record<number, TTYIoctl>;
	/**
	 * The terminal a device file really refers to, for a driver that stands in for another terminal.
	 * This is what `/dev/tty` is: a name for whichever terminal is the console.
	 */
	redirect?(tty: TTY): TTY | undefined;
	/** Stop driving the terminal and let go of whatever it is attached to */
	shutdown?(tty: TTY): void;
}

/** One terminal, i.e. `struct tty_struct`. */
export class TTY {
	/** The line discipline, i.e. `tty->ldisc`. Only N_TTY exists. */
	public readonly ldisc: LineDiscipline;

	public termios: Termios;

	/** The device in sysfs, only set while the tty is registered */
	public device?: Device;

	/** What the terminal is in front of, i.e. `tty->pgrp`. */
	public foreground?: Process;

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

	/** How big the terminal is. Terminals that can't say are 80x24, the same default Linux uses. */
	public get winsize(): WinSize {
		return this.driver.ops.winsize?.(this) ?? this.#win_size ?? { rows: 24, cols: 80 };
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

	/** Whatever is waiting for input to arrive, i.e. `tty->read_wait` */
	public readonly read_wait = new WaitQueue();

	/** Whether a read would come back with something, i.e. `input_available_p` */
	public get readable(): boolean {
		return !!this.available || this.ldisc.at_eof;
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

	/**
	 * Take bytes from the terminal.
	 * Call this from whatever is driving the tty when the user types something.
	 */
	public receive(data: Uint8Array | string): void {
		this.ldisc.receive(typeof data == 'string' ? encodeUTF8(data) : data);
	}

	/** How many open files refer to the terminal, i.e. `tty->count` */
	public count: number = 0;

	/** Set while the driver is closing the terminal, which has to finish before it can be opened again */
	protected closing?: Promise<void>;

	/** Start using the terminal, i.e. the `open` half of `tty_operations` */
	public open(): void | Promise<void> {
		if (this.closing) return this.closing.then(() => this.open());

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
		if (!this.foreground) return false;
		this.foreground.kill(signal);
		return true;
	}

	/** Send bytes to the terminal, after output processing */
	public write(data: Uint8Array, nowait: boolean = false): void | Promise<void> {
		return this.driver.ops.write(this, this.ldisc.process_output(data), nowait);
	}

	/** Send bytes to the terminal without output processing, e.g. for echoing */
	public write_raw(data: Uint8Array, nowait: boolean = false): void | Promise<void> {
		return this.driver.ops.write(this, data, nowait);
	}

	/** Change the line settings, i.e. `TCSETS` */
	public set_termios(termios: Partial<Termios>, nowait: boolean = false): void | Promise<void> {
		const old = this.termios;
		const changed = { ...old, ...termios };
		this.termios = changed;

		const restore = (error: unknown): never => {
			if (this.termios === changed) this.termios = old;
			throw error;
		};

		try {
			const setting = this.driver.ops.set_termios?.(this, old, nowait);
			if (setting instanceof Promise) return setting.catch(restore);
		} catch (error) {
			restore(error);
		}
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
	 */
	public register(name: string = this.name): void {
		if (this.device) throw withErrno('EEXIST');

		this.device = new Device({ name, class: tty_class, dev_t: this.dev_t });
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
	Flush = 0x540b,
	GetPgrp = 0x540f,
	SetPgrp = 0x5410,
	OutputQueue = 0x5411,
	SendInput = 0x5412,
	GetWinsize = 0x5413,
	SetWinsize = 0x5414,
	InputQueue = 0x541b,
}

/**
 * What a terminal answers, for
 * `fs.ioctlSync<TtyIoctl.GetWinsize, TTYIoctlOps>('/dev/tty', TtyIoctl.GetWinsize)`.
 */
export interface TTYIoctlOps extends IoctlOps {
	[TtyIoctl.GetTermios](): Termios;
	[TtyIoctl.SetTermios]($: IoctlContext, termios: Partial<Termios>): void;
	[TtyIoctl.SetTermiosDrain]($: IoctlContext, termios: Partial<Termios>): void;
	[TtyIoctl.SetTermiosFlush]($: IoctlContext, termios: Partial<Termios>): void;
	[TtyIoctl.Flush]($: IoctlContext, queue?: number): void;
	[TtyIoctl.GetPgrp](): number;
	[TtyIoctl.SetPgrp]($: IoctlContext, proc: Process): void;
	[TtyIoctl.OutputQueue](): number;
	[TtyIoctl.SendInput]($: IoctlContext, text: string): void;
	[TtyIoctl.GetWinsize](): WinSize;
	[TtyIoctl.SetWinsize]($: IoctlContext, size: WinSize): void;
	[TtyIoctl.InputQueue](): number;
}

/**
 * What the tty layer answers on its own, i.e. the switch in `tty_ioctl`.
 * `TTYIoctlOps` in `./ioctls.js` is what each of these takes and gives back.
 */
export const tty_ioctls: Record<number, TTYIoctl> = {
	// A copy, so changing the settings has to go through `set_termios` and the driver hears about it
	[TtyIoctl.GetTermios]: ($, tty): Termios => ({ ...tty.termios, cc: [...tty.termios.cc] }),
	// Writes go straight to the terminal, so there is never any output to drain
	[TtyIoctl.SetTermios]: ({ nowait }, tty, termios: Partial<Termios>) => tty.set_termios(termios, nowait),
	[TtyIoctl.SetTermiosDrain]: ({ nowait }, tty, termios: Partial<Termios>) => tty.set_termios(termios, nowait),
	[TtyIoctl.SetTermiosFlush]: ({ nowait }, tty, termios: Partial<Termios>) => {
		const setting = tty.set_termios(termios, nowait);
		tty.ldisc.flush();
		return setting;
	},
	[TtyIoctl.Flush]: ($, tty, queue: number = tcflush.TCIFLUSH): void => {
		// There is no output queue, so `TCOFLUSH` has nothing to throw away
		if (queue == tcflush.TCIFLUSH || queue == tcflush.TCIOFLUSH) tty.ldisc.flush();
	},
	[TtyIoctl.GetPgrp]: ($, tty): number => {
		if (!tty.foreground) throw withErrno('ENOTTY');
		return tty.foreground.pid;
	},
	[TtyIoctl.SetPgrp]: ($, tty, proc: Process): void => {
		tty.foreground = proc;
	},
	[TtyIoctl.OutputQueue]: (): number => 0,
	[TtyIoctl.SendInput]: ($, tty, text: string): void => tty.ldisc.push(text),
	[TtyIoctl.InputQueue]: ($, tty): number => tty.available,
	[TtyIoctl.GetWinsize]: ($, tty): WinSize => tty.winsize,
	[TtyIoctl.SetWinsize]: ($, tty, size: WinSize): void => {
		if (typeof size?.rows != 'number' || typeof size.cols != 'number') throw withErrno('EINVAL');

		const { rows, cols } = tty.winsize;
		tty.winsize = size;
		if (size.rows != rows || size.cols != cols) tty.signal(Signal.WINCH);
	},
};

/** The line settings, in the shape `stty -a` prints them */
function show_termios(termios: Termios): string {
	const on = (flags: number, all: Record<string, number>) =>
		Object.entries(all)
			.map(([name, bit]) => (flags & bit ? name.toLowerCase() : '-' + name.toLowerCase()))
			.join(' ');

	return `iflag:\t${on(termios.iflag, iflags)}\noflag:\t${on(termios.oflag, oflags)}\nlflag:\t${on(termios.lflag, lflags)}\n`;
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

	public readonly init_termios: Termios = default_termios;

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
			this.fops.ioctl[+command] = ($, file, ...args) => op($, this.tty_of(file), ...args);
	}

	/**
	 * The tty a device file refers to, worked out from its minor.
	 * A driver that stands in for another terminal gets to say which one that is.
	 */
	protected tty_of(file: DeviceFile): TTY {
		const index = file.devt.minor - this.minor_start;
		const tty = this.ttys.get(index);
		if (!tty) throw withErrno('ENXIO');
		return this.ops.redirect?.(tty) ?? tty;
	}

	/** What the character device layer sees. Reads drain the line discipline, writes go to the terminal. */
	public readonly fops: FileOperations<TTY> = {
		// What a file refers to can change while it is open, but it has to close the terminal it opened
		open: file => (file.private_data = this.tty_of(file)).open(),
		release: file => file.private_data.close(),
		read: (file, buffer, start, end) => this.tty_of(file).ldisc.read(buffer.subarray(0, Math.max(end - start, 0))),
		write: (file, buffer, offset, nowait) => this.tty_of(file).write(buffer, nowait),
		poll: file => (this.tty_of(file).readable ? EPOLLIN : 0) | EPOLLOUT,
		poll_wait: file => this.tty_of(file).read_wait,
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
