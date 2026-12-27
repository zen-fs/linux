// SPDX-License-Identifier: LGPL-3.0-or-later
/** Pseudo-terminals, where a program is what the terminal is. @see `<linux>/drivers/tty/pty.c` */
import { join } from '@zenfs/core/path';
import * as vfs from '@zenfs/core/vfs/sync';
import type { Termios2 } from '@zenfs/linux/uapi/abi';
import { cc, cflags, iflags, lflags, O_CLOEXEC, PacketStatus } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import { Device } from '../../device.js';
import * as char_dev from '../../fs/char_dev.js';
import { CharDevice } from '../../fs/char_dev.js';
import { DevPTS, max_ptys, ptmx_dev, pts_major } from '../../fs/devpts.js';
import type { FileOperations } from '../../fs/devtmpfs.js';
import { fd_install } from '../../fs/fcntl.js';
import type { FileLocation } from '../../fs/file.js';
import { open_file } from '../../fs/open.js';
import type { Module } from '../../module.js';
import { Signal } from '../../signal.js';
import { default_termios } from './termios.js';
import type { TTYFile, TTYIoctl, TTYOperations, WinSize } from './tty.js';
import { TTY, tty_class, TTYDriver } from './tty.js';

/** How much one end can write before the other end has to read, in bytes */
const buffer_limit = 8192;

/** The two ends of a pseudo-terminal */
interface Pair {
	readonly devpts: DevPTS;
	readonly index: number;
	/** Whether the slave can't be opened yet, i.e. `TTY_PTY_LOCK` */
	locked: boolean;
	/** How many files have either end open */
	files: number;
}

/** One end of a pseudo-terminal */
export class PseudoTerminal extends TTY {
	declare public link: PseudoTerminal;

	public constructor(
		driver: TTYDriver,
		public readonly pair: Pair
	) {
		super(driver, pair.index);
	}

	public override open(): void {
		void super.open();
		this.pair.files++;
	}

	public override close(): void {
		void super.close();
		if (this.hung_up && !this.count && !this.link.link.count) this.link.lose_other();
		if (--this.pair.files) return;
		this.pair.devpts.free_index(this.index);
	}

	/** Nothing has the other end open anymore */
	public lose_other(): void {
		this.other_closed = true;
		this.wake_read();
	}
}

const pair_of = (tty: TTY): PseudoTerminal => tty as PseudoTerminal;

/** What both ends do the same way */
const pty_ops: TTYOperations = {
	// What the other end doesn't take right away is kept, while the caller can change its buffer
	write: ({ link }, data) => link!.receive(data.slice()),
	write_room: ({ link }) => Math.max(0, buffer_limit - link!.pending_input),
	flush_buffer(tty) {
		const link = tty.link!;
		link.drop_pending();
		if (!link.packet) return;
		tty.packet_status |= PacketStatus.FlushWrite;
		link.wake_read();
	},
	resize(tty, size: WinSize) {
		const link = tty.link!;
		tty.winsize = link.winsize = size;
		tty.signal(Signal.WINCH);
		if (link.foreground !== tty.foreground) link.signal(Signal.WINCH);
	},
	show_fdinfo: tty => `tty-index:\t${tty.index}\n`,
};

/** Tell the master about the slave, if it wants to know */
function send_status(tty: TTY, set: number, clear: number): void {
	if (!tty.link?.packet) return;
	tty.packet_status = (tty.packet_status & ~clear) | set;
	tty.link.wake_read();
}

/** Whether ^S and ^Q are what stops and starts output */
const has_usual_flow = ({ iflag, cc: chars }: Termios2): boolean => !!(iflag & iflags.IXON) && chars[cc.VSTOP] == 0x13 && chars[cc.VSTART] == 0x11;

const slave_ops: TTYOperations = {
	...pty_ops,
	open(tty) {
		if (tty.hung_up || pair_of(tty).pair.locked) throw withErrno('EIO');
		tty.link!.other_closed = false;
	},
	close(tty) {
		if (!tty.count) pair_of(tty).link.lose_other();
	},
	set_termios(tty, old) {
		const { termios } = tty;
		const flow = has_usual_flow(termios);
		if (flow != has_usual_flow(old)) {
			const { DoStop, NoStop } = PacketStatus;
			send_status(tty, flow ? DoStop : NoStop, DoStop | NoStop);
		}
		if ((termios.lflag | old.lflag) & lflags.EXTPROC) send_status(tty, PacketStatus.Ioctl, 0);
		termios.cflag = ((termios.cflag & ~(cflags.CSIZE | cflags.PARENB)) | cflags.CS8 | cflags.CREAD) >>> 0;
	},
	stop: tty => send_status(tty, PacketStatus.Stop, PacketStatus.Start),
	start: tty => send_status(tty, PacketStatus.Start, PacketStatus.Stop),
	vhangup(tty) {
		const { link, pair } = pair_of(tty);
		const slave = new PseudoTerminal(pts_driver, pair);
		slave.winsize = tty.winsize;
		slave.link = link;
		link.link = slave;
		tty.hangup();
	},
};

export enum PtyIoctl {
	SetPacketMode = 0x5420,
	/** Open the slave, with the flags to do that with @returns the descriptor */
	OpenPeer = 0x5441,
	SetLock = 0x40045431,
	SendSignal = 0x40045436,
	GetIndex = 0x80045430,
	GetPacketMode = 0x80045438,
	GetLock = 0x80045439,
}

const master_ioctls: Record<PtyIoctl, TTYIoctl> = {
	[PtyIoctl.GetIndex]: ($, tty) => tty.index,
	[PtyIoctl.SetLock]: ($, tty, locked: number): void => void (pair_of(tty).pair.locked = !!locked),
	[PtyIoctl.GetLock]: ($, tty) => Number(pair_of(tty).pair.locked),
	[PtyIoctl.SetPacketMode]: ($, tty, wanted: number): void => {
		if (wanted && !tty.packet) tty.link!.packet_status = 0;
		tty.packet = !!wanted;
	},
	[PtyIoctl.GetPacketMode]: ($, tty) => Number(tty.packet),
	[PtyIoctl.SendSignal]: ($, tty, signal: Signal): void => {
		if (![Signal.INT, Signal.QUIT, Signal.TSTP].includes(signal)) throw withErrno('EINVAL');
		tty.link!.signal(signal);
	},
	[PtyIoctl.OpenPeer]: ({ process, file }, tty, flags: number): number => {
		const location = (file as { file?: { location?: FileLocation } } | undefined)?.file?.location;
		if (!process || !location) throw withErrno('EIO');
		const { devpts, directory } = devpts_of(location);
		if (devpts !== pair_of(tty).pair.devpts) throw withErrno('ENODEV');
		const { handle } = open_file(location.context, join(directory, String(tty.index)), { flag: flags });
		return fd_install(process, handle, !!(flags & O_CLOEXEC));
	},
};

const master_ops: TTYOperations = {
	...pty_ops,
	close(tty) {
		const { link, pair } = pair_of(tty);
		tty.packet = false;
		tty.wake_read();
		link.lose_other();
		if (pair.devpts.tty_at('/' + pair.index)) pair.devpts.remove(pair.index);
		link.hangup();
	},
	ioctl: master_ioctls,
};

/** A driver whose terminals only exist while something has them open */
class PtyDriver extends TTYDriver {
	protected override tty_of(file: TTYFile): TTY {
		const tty = file.private_data ?? this.find(file);
		if (!tty) throw withErrno('EIO');
		return tty;
	}

	/** Find the slave that a file is the node of. Masters can only be opened with `/dev/ptmx`. */
	protected find({ location, path }: TTYFile): TTY | undefined {
		if (this.subtype == 'slave' && location?.mount.fs instanceof DevPTS) return location.mount.fs.tty_at(path);
	}
}

const pty_termios: Termios2 = { ...default_termios, cflag: default_termios.cflag & ~cflags.HUPCL };

export const ptm_driver: TTYDriver = new PtyDriver({
	name: 'ptm',
	major: 128,
	lines: max_ptys,
	type: 'pty',
	subtype: 'master',
	init_termios: { ...pty_termios, iflag: 0, oflag: 0, lflag: 0 },
	ops: master_ops,
});

export const pts_driver: TTYDriver = new PtyDriver({
	name: 'pts',
	major: pts_major,
	lines: max_ptys,
	type: 'pty',
	subtype: 'slave',
	init_termios: pty_termios,
	ops: slave_ops,
});

/** Find the file system that has the slaves for a `ptmx` node, i.e. `devpts_acquire` */
function devpts_of({ context, path, mount }: FileLocation): { devpts: DevPTS; directory: string } {
	const parent = join(path, '..');
	if (mount.fs instanceof DevPTS) return { devpts: mount.fs, directory: parent };

	const directory = join(parent, 'pts');
	const found = vfs.resolve(context, directory);
	if (!found.stats) throw withErrno('ENOENT');
	if (!(found.mount.fs instanceof DevPTS) || found.path != found.mount.prefix) throw withErrno('ENODEV');
	return { devpts: found.mount.fs, directory };
}

/** Opening `/dev/ptmx` makes a new pseudo-terminal, i.e. `ptmx_open` */
const ptmx_fops: FileOperations<TTY> = {
	...ptm_driver.fops,
	open(file) {
		if (!file.location) throw withErrno('ENODEV');
		const { devpts } = devpts_of(file.location);

		const pair: Pair = { devpts, index: devpts.new_index(), locked: true, files: 0 };
		const master = new PseudoTerminal(ptm_driver, pair);
		master.link = new PseudoTerminal(pts_driver, pair);
		master.link.link = master;

		devpts.add(pair.index, () => master.link);
		file.private_data = master;
		master.open();
	},
};

let ptmx: { cdev: CharDevice; device: Device } | undefined;

/** @internal */
export function pty_init(owner: Module): void {
	ptm_driver.owner = pts_driver.owner = owner;
	ptm_driver.register();
	pts_driver.register();

	char_dev.register_region(ptmx_dev, 1, '/dev/ptmx');
	const cdev = new CharDevice(ptmx_fops, owner);
	cdev.add(ptmx_dev, 1);
	const device = new Device({ name: 'ptmx', class: tty_class, dev_t: ptmx_dev });
	device.register();
	ptmx = { cdev, device };
}

/** @internal */
export function pty_exit(): void {
	if (ptmx) {
		ptmx.device.unregister();
		ptmx.cdev.del();
		char_dev.unregister_region(ptmx_dev, 1);
		ptmx = undefined;
	}
	pts_driver.unregister();
	ptm_driver.unregister();
}
