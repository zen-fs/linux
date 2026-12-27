// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The syscall ABI. This is the one file both the kernel and userspace import, so it must not pull in
 * either side: no `@zenfs/core`, no worker globals.
 */
import type { Type } from 'memium';
import { array, FieldBuilder, packed, primitive, registerType, struct, types as t } from 'memium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import type { EpollEventFields, EpollOp } from './event.js';
import type { ChildCode } from './signal.js';
import type { Message } from './socket.js';

/**
 * A 64-bit field carried as a `number`.
 *
 * The ABI is 64 bits wide but most of it is counted in `number`s on both sides, and none of these fields comes near 2^53.
 * Inode numbers use all 64 bits, so they are `bigint`s instead.
 * Doing the conversion in the type means neither side does it at every use.
 */
function number64(name: string, of: Type<bigint>): FieldBuilder<Type<number>, { align: 8 }> {
	const type = {
		name,
		size: 8,
		get: (buffer, offset) => Number(of.get(buffer, offset)),
		set: (buffer, offset, value) => of.set(buffer, offset, BigInt(Math.round(value))),
	} satisfies Type<number>;

	registerType(type);
	return new FieldBuilder(type, { align: 8 });
}

export const long = number64('long', primitive.types.int64);
export const ulong = number64('unsigned long', primitive.types.uint64);

const cstrings = new Map<number, Type<string>>();

/** A fixed-size, NUL-terminated `char[]`, as the string in it */
export function cstring(size: number): FieldBuilder<Type<string>, { align: 1 }> {
	let type = cstrings.get(size);

	if (!type) {
		type = {
			name: `char[${size}]`,
			size,
			get(buffer, offset) {
				const bytes = new Uint8Array(buffer, offset, size);
				const end = bytes.indexOf(0);
				return decodeUTF8(end < 0 ? bytes : bytes.subarray(0, end));
			},
			set(buffer, offset, value) {
				const bytes = new Uint8Array(buffer, offset, size);
				bytes.fill(0);
				bytes.set(encodeUTF8(value).subarray(0, size - 1));
			},
		} satisfies Type<string>;

		registerType(type);
		cstrings.set(size, type);
	}

	return new FieldBuilder(type, { align: 1 });
}

/**
 * The states of the word a blocked thread waits on.
 * A syscall that failed is still `Done`; the error is a negative {@link SyscallData.value}.
 */
export const enum SyscallStatus {
	Pending = 0,
	Done = 1,
}

/**
 * The head of a process' shared page.
 *
 * A thread blocked in `Atomics.wait` can't be handed a message, so everything a sync syscall returns
 * has to come back through here: a value in {@link SyscallData.value}, and anything bigger in the
 * region that follows.
 */
export class SyscallData extends struct('syscall_data', {
	/** The word `Atomics.wait` blocks on */
	status: t.int32(1).$type<[SyscallStatus] & Int32Array>(),
	/** Which syscall this result is for, so a stale wake-up can be told apart */
	id: t.uint32,
	/** What the syscall returned. Negative is `-errno`, the way a Linux syscall returns. */
	value: t.int64,
	/** Whether there are signals to handle, which `take_signal` gives */
	signal_pending: t.uint32(1).$type<Uint32Array>(),
	/** How much of the region the syscall filled */
	length: t.uint32,
}) {}

/** Where the return region starts in the shared page. The control block is 24 bytes; this is rounded up. */
export const regionOffset = 32;

/** How big the return region is by default. A read bigger than this comes back short, which is allowed. */
export const defaultRegionSize = 1024 * 1024;

/**
 * `struct stat`, the layout of what `stat` and friends leave in the region.
 * The fields and their order are x86-64's, which is also what WebAssembly programs expect.
 */
export class Stat extends struct('stat', {
	dev: ulong,
	ino: t.uint64,
	nlink: ulong,
	mode: t.uint32,
	uid: t.uint32,
	gid: t.uint32,
	__pad0: t.uint32,
	rdev: ulong,
	size: long,
	blksize: long,
	blocks: long,
	atime: long,
	atime_nsec: long,
	mtime: long,
	mtime_nsec: long,
	ctime: long,
	ctime_nsec: long,
	/** Linux leaves these three reserved and keeps the birth time in `statx` instead; the VFS has one, so it goes here. */
	btime: long,
	btime_nsec: long,
	__unused: t.int64(1),
}) {
	get atimeMs(): number {
		return this.atime * 1000 + this.atime_nsec / 1e6;
	}

	set atimeMs(ms: number) {
		this.atime = Math.floor(ms / 1000);
		this.atime_nsec = (ms - this.atime * 1000) * 1e6;
	}

	get mtimeMs(): number {
		return this.mtime * 1000 + this.mtime_nsec / 1e6;
	}

	set mtimeMs(ms: number) {
		this.mtime = Math.floor(ms / 1000);
		this.mtime_nsec = (ms - this.mtime * 1000) * 1e6;
	}

	get ctimeMs(): number {
		return this.ctime * 1000 + this.ctime_nsec / 1e6;
	}

	set ctimeMs(ms: number) {
		this.ctime = Math.floor(ms / 1000);
		this.ctime_nsec = (ms - this.ctime * 1000) * 1e6;
	}

	get birthtimeMs(): number {
		return this.btime * 1000 + this.btime_nsec / 1e6;
	}

	set birthtimeMs(ms: number) {
		this.btime = Math.floor(ms / 1000);
		this.btime_nsec = (ms - this.btime * 1000) * 1e6;
	}
}

/** What a `struct stat` says, in the units the VFS keeps them in */
export interface StatFields {
	dev: bigint;
	ino: bigint;
	nlink: number;
	mode: number;
	uid: number;
	gid: number;
	rdev: number;
	size: number;
	blksize: number;
	blocks: number;
	atimeMs: number;
	mtimeMs: number;
	ctimeMs: number;
	birthtimeMs: number;
}

/**
 * The fixed part of `struct linux_dirent64`. The name follows, NUL terminated, and `reclen` covers
 * both, so entries can be walked without knowing how long the names are.
 */
export class Dirent64 extends struct(
	'linux_dirent64',
	{
		ino: t.uint64,
		off: long,
		reclen: t.uint16,
		type: t.uint8,
	},
	packed
) {}

/** Where the name starts in a {@link Dirent64} record, which is right after the fixed part */
const direntNameOffset = Dirent64.size;

export interface DirentFields {
	ino: bigint;
	/** A `DT_*` */
	type: number;
	name: string;
}

/**
 * Lay entries out as `linux_dirent64` records, stopping when there is no more room.
 * @param position the entry to start with
 * @returns how many bytes they took, and the entry to continue with
 */
export function write_dirents(into: Uint8Array, entries: readonly DirentFields[], position: number = 0): { length: number; position: number } {
	let offset = 0;

	for (const entry of entries.slice(position)) {
		const name = encodeUTF8(entry.name);

		// The fixed part, the name, its NUL, and enough padding to keep the next record aligned
		const reclen = Math.ceil((direntNameOffset + name.byteLength + 1) / 8) * 8;
		if (offset + reclen > into.byteLength) break;

		Object.assign(new Dirent64(into.buffer, into.byteOffset + offset), { ino: entry.ino, off: ++position, reclen, type: entry.type });

		into.set(name, offset + direntNameOffset);
		into.fill(0, offset + direntNameOffset + name.byteLength, offset + reclen);

		offset += reclen;
	}

	return { length: offset, position };
}

export function read_dirents(from: Uint8Array): DirentFields[] {
	const entries: DirentFields[] = [];

	for (let offset = 0; offset + direntNameOffset < from.byteLength;) {
		const dirent = new Dirent64(from.buffer, from.byteOffset + offset);
		const reclen = dirent.reclen;
		if (!reclen) break;

		const start = offset + direntNameOffset;
		let end = start;
		while (end < offset + reclen && from[end]) end++;

		entries.push({ ino: dirent.ino, type: dirent.type, name: decodeUTF8(from.subarray(start, end)) });
		offset += reclen;
	}

	return entries;
}

export class StatFs extends struct('statfs', {
	type: long,
	bsize: long,
	blocks: ulong,
	bfree: ulong,
	bavail: ulong,
	files: ulong,
	ffree: ulong,
	fsid: t.int32(2).align(4),
	namelen: long,
	frsize: long,
	flags: long,
	spare: long(4),
}) {}

export interface StatFsFields {
	type: number;
	bsize: number;
	blocks: number;
	bfree: number;
	bavail: number;
	files: number;
	ffree: number;
	frsize: number;
	namelen: number;
}

/** `struct utsname`, with the same field size Linux uses */
export class UtsName extends struct('utsname', {
	sysname: cstring(65),
	nodename: cstring(65),
	release: cstring(65),
	version: cstring(65),
	machine: cstring(65),
	domainname: cstring(65),
}) {}

export interface UtsNameFields {
	sysname: string;
	nodename: string;
	release: string;
	version: string;
	machine: string;
	domainname: string;
}

/** `_LINUX_CAPABILITY_VERSION_3`, the 64-bit capability ABI */
export const capabilityVersion = 0x20080522;

/** `struct __user_cap_header_struct`, which says which ABI and whose capabilities are meant */
export class CapHeader extends struct('__user_cap_header_struct', {
	version: t.uint32,
	pid: t.int32,
}) {}

/** `struct __user_cap_data_struct`, one 32-bit half of each set */
const cap_data = struct('__user_cap_data_struct', {
	effective: t.uint32,
	permitted: t.uint32,
	inheritable: t.uint32,
});

type CapSet = 'effective' | 'permitted' | 'inheritable';

type CapHalves = ArrayLike<Record<CapSet, number>>;

const join = (halves: CapHalves, set: CapSet) => (BigInt(halves[1][set]) << 32n) | BigInt(halves[0][set]);

function split(halves: CapHalves, set: CapSet, value: bigint): void {
	halves[0][set] = Number(value & 0xffffffffn);
	halves[1][set] = Number((value >> 32n) & 0xffffffffn);
}

/**
 * What a `cap_user_data_t` points at, i.e. what `capget` and `capset` carry.
 * Capabilities outgrew 32 bits, so version 3 passes two `__user_cap_data_struct`: the low half of
 * each set, then the high half.
 */
export class CapData extends struct('__user_cap_data_struct[2]', { halves: array(cap_data, 2) }) {
	get effective(): bigint {
		return join(this.halves, 'effective');
	}

	set effective(value: bigint) {
		split(this.halves, 'effective', value);
	}

	get permitted(): bigint {
		return join(this.halves, 'permitted');
	}

	set permitted(value: bigint) {
		split(this.halves, 'permitted', value);
	}

	get inheritable(): bigint {
		return join(this.halves, 'inheritable');
	}

	set inheritable(value: bigint) {
		split(this.halves, 'inheritable', value);
	}
}

export interface CapFields {
	effective: bigint;
	permitted: bigint;
	inheritable: bigint;
}

/** Where a file's capabilities live */
export const capabilityXattr = 'security.capability';

export const vfsCapRevision2 = 0x02000000;
const vfsCapRevisionMask = 0xff000000;
/** Whether the program comes up with its permitted set already effective */
const vfsCapFlagsEffective = 0x000001;

/**
 * `struct vfs_cap_data`, the revision 2 form: a header and the two halves of each of two sets.
 * Nothing here writes one — `setcap` does, from userspace — so this only reads.
 */
export class VfsCapData extends struct('vfs_cap_data', {
	magic_etc: t.uint32,
	permitted_low: t.uint32,
	inheritable_low: t.uint32,
	permitted_high: t.uint32,
	inheritable_high: t.uint32,
}) {
	/** Which `VFS_CAP_REVISION_*` this is */
	get revision(): number {
		return this.magic_etc & vfsCapRevisionMask;
	}

	get permitted(): bigint {
		return (BigInt(this.permitted_high) << 32n) | BigInt(this.permitted_low);
	}

	get inheritable(): bigint {
		return (BigInt(this.inheritable_high) << 32n) | BigInt(this.inheritable_low);
	}

	get effective(): boolean {
		return (this.magic_etc & vfsCapFlagsEffective) !== 0;
	}
}

/** What a file says its program may have */
export type FileCapabilities = Pick<VfsCapData, 'permitted' | 'inheritable' | 'effective'>;

/** The terminal ioctls, from `<asm-generic/ioctls.h>`, and the file system ones. */
export const enum Ioctl {
	TCGETS = 0x5401,
	TCSETS = 0x5402,
	TCSETSW = 0x5403,
	TCSETSF = 0x5404,
	TCSBRK = 0x5409,
	TCXONC = 0x540a,
	TCFLSH = 0x540b,
	TIOCEXCL = 0x540c,
	TIOCNXCL = 0x540d,
	TIOCSCTTY = 0x540e,
	TIOCGPGRP = 0x540f,
	TIOCSPGRP = 0x5410,
	TIOCOUTQ = 0x5411,
	TIOCSTI = 0x5412,
	TIOCGWINSZ = 0x5413,
	TIOCSWINSZ = 0x5414,
	TIOCMGET = 0x5415,
	TIOCMBIS = 0x5416,
	TIOCMBIC = 0x5417,
	TIOCMSET = 0x5418,
	FIONREAD = 0x541b,
	TIOCPKT = 0x5420,
	FIONBIO = 0x5421,
	TIOCNOTTY = 0x5422,
	TIOCGSERIAL = 0x541e,
	TCSBRKP = 0x5425,
	TIOCSBRK = 0x5427,
	TIOCCBRK = 0x5428,
	TIOCGSID = 0x5429,
	TCGETS2 = 0x802c542a,
	TCSETS2 = 0x402c542b,
	TCSETSW2 = 0x402c542c,
	TCSETSF2 = 0x402c542d,
	TIOCVHANGUP = 0x5437,
	TIOCGPTPEER = 0x5441,
	FIONCLEX = 0x5450,
	FIOCLEX = 0x5451,
	TIOCMIWAIT = 0x545c,
	TIOCGICOUNT = 0x545d,
	TIOCGPTN = 0x80045430,
	TIOCSPTLCK = 0x40045431,
	TIOCSIG = 0x40045436,
	TIOCGPKT = 0x80045438,
	TIOCGPTLCK = 0x80045439,
	TIOCGEXCL = 0x80045440,
	FSGETXATTR = 0x801c581f,
	FSSETXATTR = 0x401c5820,
	GETFSSYSFSPATH = 0x80811501,
}

/** `FS_XFLAG_*`, the flags {@link Ioctl.FSGETXATTR} reports */
export const enum XFlag {
	RealTime = 0x00000001,
	PreAlloc = 0x00000002,
	Immutable = 0x00000008,
	Append = 0x00000010,
	Sync = 0x00000020,
	NoAtime = 0x00000040,
	NoDump = 0x00000080,
	RtInherit = 0x00000100,
	ProjInherit = 0x00000200,
	NoSymlinks = 0x00000400,
	ExtSize = 0x00000800,
	ExtSzInherit = 0x00001000,
	NoDefrag = 0x00002000,
	FileStream = 0x00004000,
	Dax = 0x00008000,
	CowExtSize = 0x00010000,
	Verity = 0x00020000,
	CaseFold = 0x00040000,
	HasAttr = 0x80000000,
}

/** `struct fsxattr` */
export class Fsxattr extends struct('fsxattr', {
	xflags: t.uint32,
	extsize: t.uint32,
	nextents: t.uint32,
	projid: t.uint32,
	cowextsize: t.uint32,
	pad: t.uint8(8).align(1),
}) {}

/** What an `FSGETXATTR` answers with, or an `FSSETXATTR` asks for, as an ioctl argument carries values rather than a struct */
export type FsxattrFields = Pick<Fsxattr, 'xflags' | 'extsize' | 'nextents' | 'projid' | 'cowextsize'>;

/** `struct fs_sysfs_path`: a length and the path under `/sys/fs` that goes with it */
export class FsSysfsPath extends struct('fs_sysfs_path', {
	len: t.uint8,
	name: t.uint8(128).align(1),
}) {
	/** The path, with {@link FsSysfsPath.len | `len`} kept in step */
	get path(): string {
		return decodeUTF8(this.name.subarray(0, this.len));
	}

	set path(value: string) {
		const encoded = encodeUTF8(value).subarray(0, this.name.byteLength - 1);
		this.name.fill(0);
		this.name.set(encoded);
		this.len = encoded.byteLength;
	}
}

/** `struct winsize`, what `TIOCGWINSZ` fills in */
export class Winsize extends struct('winsize', {
	row: t.uint16,
	col: t.uint16,
	xpixel: t.uint16,
	ypixel: t.uint16,
}) {}

/**
 * `struct termios`. Linux keeps `c_cc` at `NCCS` bytes whatever a driver uses of it, so this does
 * too; `c_line` is in place even though there is only one line discipline.
 */
export class TermiosAbi extends struct('termios', {
	iflag: t.uint32,
	oflag: t.uint32,
	cflag: t.uint32,
	lflag: t.uint32,
	line: t.uint8,
	cc: t.uint8(19).align(1),
}) {}

/** `struct termios2`, which has speeds that don't need a `B*` constant */
export class Termios2Abi extends struct('termios2', {
	iflag: t.uint32,
	oflag: t.uint32,
	cflag: t.uint32,
	lflag: t.uint32,
	line: t.uint8,
	cc: t.uint8(19).align(1),
	ispeed: t.uint32,
	ospeed: t.uint32,
}) {}

// The terminal flags, from `<asm-generic/termbits.h>`. Only what means anything here.

/** Input flags, i.e. `c_iflag` */
export const iflags = {
	/** Ignore breaks */
	IGNBRK: 0x0001,
	/** Turn a break into an interrupt */
	BRKINT: 0x0002,
	/** Ignore bytes with parity and framing errors */
	IGNPAR: 0x0004,
	/** Put 0xff and 0 in front of bytes with errors, and double any other 0xff */
	PARMRK: 0x0008,
	/** Check input for parity errors at all */
	INPCK: 0x0010,
	/** Strip the eighth bit off every input byte */
	ISTRIP: 0x0020,
	/** Map NL to CR on input */
	INLCR: 0x0040,
	/** Ignore CR on input */
	IGNCR: 0x0080,
	/** Map CR to NL on input, which is what makes Enter work */
	ICRNL: 0x0100,
	/** Map uppercase to lowercase on input, along with `IEXTEN` */
	IUCLC: 0x0200,
	/** Stop and start output with the stop and start characters */
	IXON: 0x0400,
	/** Start output that was stopped with any character */
	IXANY: 0x0800,
	/** Send the stop and start characters to hold off input */
	IXOFF: 0x1000,
	/** Ring the bell when there is too much input. Linux always acts as if this is set. */
	IMAXBEL: 0x2000,
	/** Input is UTF-8, so erasing takes away whole characters */
	IUTF8: 0x4000,
} as const;

/** Output flags, i.e. `c_oflag` */
export const oflags = {
	/** Do any output processing at all. Without this the rest are ignored. */
	OPOST: 0x0001,
	/** Map lowercase to uppercase on output */
	OLCUC: 0x0002,
	/** Map NL to CR-NL on output, which is what a terminal needs to return to column 0 */
	ONLCR: 0x0004,
	/** Map CR to NL on output */
	OCRNL: 0x0008,
	/** Don't send CR at column 0 */
	ONOCR: 0x0010,
	/** NL also returns to column 0 */
	ONLRET: 0x0020,
	/** Turn tabs into spaces, i.e. `TAB3` */
	XTABS: 0x1800,
} as const;

/** Control flags, i.e. `c_cflag` */
export const cflags = {
	/** The bits that hold the speed, which are one of {@link baud_bits} or `BOTHER` */
	CBAUD: 0x100f,
	/** The speed is in `ospeed` instead */
	BOTHER: 0x1000,
	/** The bits that hold the number of data bits, which are one of `CS5` to `CS8` */
	CSIZE: 0x0030,
	CS5: 0x0000,
	CS6: 0x0010,
	CS7: 0x0020,
	CS8: 0x0030,
	/** Two stop bits rather than one */
	CSTOPB: 0x0040,
	/** Take input at all */
	CREAD: 0x0080,
	PARENB: 0x0100,
	/** Odd parity rather than even */
	PARODD: 0x0200,
	/** Lower DTR and RTS on the last close */
	HUPCL: 0x0400,
	/** Ignore the carrier */
	CLOCAL: 0x0800,
	/** `CBAUD` for the input speed, for when it isn't the same */
	CIBAUD: 0x100f0000,
	/** Parity that is always 1 or always 0 */
	CMSPAR: 0x40000000,
	/** Hardware flow control */
	CRTSCTS: 0x80000000,
} as const;

/** The speeds in baud that have a `B*` constant, along with it */
export const baud_bits: ReadonlyMap<number, number> = new Map([
	...[0, 50, 75, 110, 134, 150, 200, 300, 600, 1200, 1800, 2400, 4800, 9600, 19200, 38400].map((speed, i): [number, number] => [speed, i]),
	...[57600, 115200, 230400, 460800, 500000, 576000, 921600, 1000000, 1152000, 1500000, 2000000, 2500000, 3000000, 3500000, 4000000].map(
		(speed, i): [number, number] => [speed, 0x1001 + i]
	),
]);

/** Local flags, i.e. `c_lflag` */
export const lflags = {
	/** Turn the interrupt, quit and suspend characters into signals */
	ISIG: 0x0001,
	/** Line-at-a-time input, with editing. Without this every byte is handed over as it arrives. */
	ICANON: 0x0002,
	/** Echo input back to the terminal */
	ECHO: 0x0008,
	/** Erase erases the character on screen, rather than just in the buffer */
	ECHOE: 0x0010,
	/** Echo NL after the character that erases the line */
	ECHOK: 0x0020,
	/** Echo NL even when ECHO is off */
	ECHONL: 0x0040,
	/** Don't throw anything away when a signal is typed */
	NOFLSH: 0x0080,
	/** Background processes that write are stopped */
	TOSTOP: 0x0100,
	/** Echo control characters as `^X` */
	ECHOCTL: 0x0200,
	/** Echo what is erased between a backslash and a slash */
	ECHOPRT: 0x0400,
	/** Erase a line from the screen a character at a time */
	ECHOKE: 0x0800,
	FLUSHO: 0x1000,
	PENDIN: 0x4000,
	/** Take the characters that aren't in POSIX, which are `VWERASE`, `VREPRINT`, `VLNEXT` and `VEOL2` */
	IEXTEN: 0x8000,
	/** The other end of a pseudo-terminal does the line editing */
	EXTPROC: 0x10000,
} as const;

/** The special characters, i.e. indices into `c_cc` */
export const cc = {
	VINTR: 0,
	VQUIT: 1,
	VERASE: 2,
	VKILL: 3,
	VEOF: 4,
	/** How long a read without `ICANON` waits, in tenths of a second */
	VTIME: 5,
	/** How many bytes a read without `ICANON` waits for */
	VMIN: 6,
	VSTART: 8,
	VSTOP: 9,
	VSUSP: 10,
	VEOL: 11,
	VREPRINT: 12,
	VDISCARD: 13,
	VWERASE: 14,
	/** Takes the next character as it is */
	VLNEXT: 15,
	VEOL2: 16,
} as const;

/** What `tcflush` and `TCFLSH` throw away */
export const tcflush = {
	/** What has been typed but not read */
	TCIFLUSH: 0,
	/** What has been written but not sent */
	TCOFLUSH: 1,
	/** Both */
	TCIOFLUSH: 2,
} as const;

/** What `tcflow` and `TCXONC` do */
export enum FlowAction {
	StopOutput = 0,
	StartOutput = 1,
	/** Send the stop character */
	StopInput = 2,
	/** Send the start character */
	StartInput = 3,
}

/** What the first byte of a read from a pseudo-terminal in packet mode has, i.e. `TIOCPKT_*` */
export enum PacketStatus {
	/** Data follows */
	Data = 0,
	FlushRead = 1,
	FlushWrite = 2,
	Stop = 4,
	Start = 8,
	/** `VSTOP` and `VSTART` aren't ^S and ^Q */
	NoStop = 16,
	/** `VSTOP` and `VSTART` are ^S and ^Q */
	DoStop = 32,
	/** The line settings changed */
	Ioctl = 64,
}

/** The line settings, in the shape everything on either side of the syscall uses them */
export interface Termios {
	iflag: number;
	oflag: number;
	cflag: number;
	lflag: number;
	cc: ArrayLike<number> & Iterable<number>;
}

/** The line settings along with the speeds in baud, which only count when `cflag` says `BOTHER` */
export interface Termios2 extends Termios {
	ispeed: number;
	ospeed: number;
}

/** `SEEK_*` */
export const enum Whence {
	Set = 0,
	Cur = 1,
	End = 2,
}

export const O_CLOEXEC = 0o2000000;

/** Open only the path of a file, for the syscalls that take a descriptor to start from */
export const O_PATH = 0o10000000;

/** What the syscalls that take a directory take for the working directory */
export const AT_FDCWD = -100;

/**
 * What the kernel returns to a thread when a signal cut a syscall short.
 * Programs never see this: they get `EINTR`, or the syscall is made again.
 */
export const ERESTARTSYS = 512;

/** Flags of signal actions */
export enum SignalActionFlag {
	NoChildStop = 0x1,
	NoChildWait = 0x2,
	Restart = 0x10000000,
	NoDefer = 0x40000000,
	ResetHandler = 0x80000000,
}

/** What `rt_sigprocmask` does with the signals it is given */
export enum SignalMaskCommand {
	Block = 0,
	Unblock = 1,
	Set = 2,
}

/** Options of `wait4` */
export enum WaitOption {
	/** Return 0 instead of waiting */
	NoHang = 1,
	/** Children that were stopped count too */
	Untraced = 2,
	/** Children that exited count, which `wait4` always has */
	Exited = 4,
	/** Children that were continued count too */
	Continued = 8,
	/** Leave the child as it is, so that it can be waited for again */
	NoWait = 0x1000000,
	NotOfThreads = 0x20000000,
	/** Children that don't send `SIGCHLD` when they exit count too */
	All = 0x40000000,
	/** Only children that don't send `SIGCHLD` count */
	Clones = 0x80000000,
}

/** Which children `waitid` waits for, i.e. `P_*` */
export enum WaitTarget {
	All = 0,
	Process = 1,
	Group = 2,
	Descriptor = 3,
}

/** What happened to a child */
export class WaitInfo extends struct('waitid_info', {
	pid: t.int32,
	uid: t.uint32,
	cause: t.int32.$type<ChildCode>(),
	/** An exit code or a signal */
	status: t.int32,
}) {}

/** Flags of `mmap` */
export enum MapFlag {
	Shared = 0x1,
	Private = 0x2,
	Fixed = 0x10,
	Anonymous = 0x20,
}

/** What can be done to mapped memory, i.e. `PROT_*` */
export enum MemoryProtection {
	Read = 1,
	Write = 2,
	Execute = 4,
}

/** Flags of `msync` */
export enum SyncFlag {
	Async = 1,
	Invalidate = 2,
	Sync = 4,
}

/** Flags of `mremap` */
export enum MremapFlag {
	MayMove = 1,
	Fixed = 2,
}

/** `CLOCK_*` */
export enum Clock {
	Realtime = 0,
	Monotonic = 1,
	ProcessCpu = 2,
	ThreadCpu = 3,
	MonotonicRaw = 4,
	RealtimeCoarse = 5,
	MonotonicCoarse = 6,
	Boottime = 7,
	RealtimeAlarm = 8,
	BoottimeAlarm = 9,
	Tai = 11,
}

/** Commands of `futex`, and the flag they can have */
export enum FutexCommand {
	Wait = 0,
	Wake = 1,
	PrivateFlag = 128,
}

/** Commands of `fcntl` */
export enum FcntlCommand {
	Duplicate = 0,
	GetDescriptorFlags = 1,
	SetDescriptorFlags = 2,
	GetStatusFlags = 3,
	SetStatusFlags = 4,
	GetLock = 5,
	SetLock = 6,
	SetLockWait = 7,
	/** The locks of open files instead of processes, i.e. `F_OFD_GETLK` */
	GetFileLock = 36,
	SetFileLock = 37,
	SetFileLockWait = 38,
	/** Whether the argument is a descriptor for the same open file */
	IsDuplicate = 1027,
	DuplicateCloseOnExec = 1030,
	AddSeals = 1033,
	GetSeals = 1034,
}

/** What can't be done to a file from `memfd_create` anymore, i.e. `F_SEAL_*` */
export enum FileSeal {
	/** Add more seals */
	Seal = 1,
	Shrink = 2,
	Grow = 4,
	Write = 8,
	FutureWrite = 0x10,
	/** Change whether it can be executed */
	Exec = 0x20,
}

/** Flags of `memfd_create` */
export enum MemfdFlag {
	CloseOnExec = 1,
	AllowSealing = 2,
	NoExecSeal = 8,
	Exec = 0x10,
}

/** Flags of `close_range` */
export enum CloseRangeFlag {
	Unshare = 2,
	/** Mark the descriptors to be closed by `execve` instead */
	CloseOnExec = 4,
	/** Everything that isn't in the range */
	Except = 8,
	/** Only what `execve` would close */
	OnlyCloseOnExec = 0x10,
}

/** Where `openat2` can't go, i.e. `RESOLVE_*` */
export enum ResolveFlag {
	NoCrossDevice = 1,
	/** Links like the ones in `/proc/<pid>/fd` */
	NoMagicLinks = 2,
	NoSymbolicLinks = 4,
	/** Fail when the path leaves the directory it starts from */
	Beneath = 8,
	/** Take the directory that the path starts from as the root */
	InRoot = 0x10,
	Cached = 0x20,
}

/** What `openat2` takes, i.e. `struct open_how` */
export class OpenHow extends struct('open_how', { flags: t.uint64, mode: t.uint64, resolve: t.uint64 }) {}

/** What a lock allows, i.e. `F_RDLCK`, `F_WRLCK` and `F_UNLCK` */
export enum LockType {
	/** Others can lock it for reading too */
	Read = 0,
	Write = 1,
	Unlock = 2,
}

/** What `flock` does, i.e. `LOCK_*` */
export enum FlockOperation {
	Shared = 1,
	Exclusive = 2,
	NonBlocking = 4,
	Unlock = 8,
	Mandatory = 32,
}

/** `struct flock` */
export class Flock extends struct('flock', {
	type: t.int16.$type<LockType>(),
	whence: t.int16.$type<Whence>(),
	start: long,
	length: long,
	pid: t.int32,
}) {}

/** A lock on part of a file */
export interface FlockFields {
	type: LockType;
	/** What `start` is relative to */
	whence: Whence;
	start: number;
	/** 0 is everything from `start` on, and a negative one is what comes before it */
	length: number;
	/** The process that has the lock, which only `GetLock` gives */
	pid: number;
}

export function flock_bytes(lock: FlockFields): Uint8Array {
	const flock = new Flock(new ArrayBuffer(Flock.size));
	Object.assign(flock, lock);
	return new Uint8Array(flock.buffer);
}

export function read_flock(bytes: Uint8Array): FlockFields {
	const { type, whence, start, length, pid } = new Flock(bytes.slice().buffer);
	return { type, whence, start, length, pid };
}

/** Flags of the syscalls that take a directory to start from */
export enum AtFlag {
	NoFollow = 0x100,
	/** `unlinkat` removes a directory */
	RemoveDirectory = 0x200,
	/** `linkat` follows a symbolic link */
	Follow = 0x400,
	NoAutomount = 0x800,
	/** With an empty path, the descriptor is what is meant instead of something in it */
	EmptyPath = 0x1000,
	/** Along with the mounts inside of it */
	Recursive = 0x8000,
}

/** How `mount_setattr` changes a mount, i.e. `struct mount_attr` */
export interface MountAttributeChange {
	/** Some of `Attribute` in `./mount.js` */
	set: number;
	clear: number;
	/** One of the propagation flags of `Flag` in `./mount.js`, or 0 */
	propagation: number;
	/** The user namespace that says which owners to show */
	user_namespace: number;
}

/** Which mount `statmount` or `listmount` is about, i.e. `struct mnt_id_req` */
export interface MountRequest {
	/** The id that is never used again, or `list_root` in `./mount.js` */
	mount_id: bigint;
	/** Some of `StatusField` in `./mount.js`, or the last id that was listed */
	parameter: bigint;
	/** 0 to go by `fd` */
	namespace_id: bigint;
	/** A mount namespace, 0 for the one of the process, or an open file with `StatusFlag.ByDescriptor` */
	fd: number;
}

/** Flags of `name_to_handle_at`, along with `AtFlag.Follow` and `AtFlag.EmptyPath` */
export enum HandleFlag {
	/** Give the 64-bit id of the mount */
	UniqueMountId = 1,
	/** The file has to be found by its path when the handle is opened */
	Connectable = 2,
	/** The handle is only for telling files apart */
	Identifier = 0x200,
}

/** `struct file_handle`, without the bytes after it */
export class FileHandle extends struct('file_handle', { handle_bytes: t.uint32, handle_type: t.int32 }) {}

/** The most bytes a handle can have, i.e. `MAX_HANDLE_SZ` */
export const max_handle_size = 128;

/** A descriptor that stands for the file system of pidfds, i.e. `FD_PIDFS_ROOT` */
export const FD_PIDFS_ROOT = -10002;

/** Flags of `renameat2` */
export enum RenameFlag {
	NoReplace = 1,
	Exchange = 2,
	Whiteout = 4,
}

/** Flags of `fallocate` */
export enum FallocateFlag {
	KeepSize = 1,
	PunchHole = 2,
}

/** What `ioprio_set` is about, i.e. `IOPRIO_WHO_*` */
export enum IoPriorityTarget {
	Process = 1,
	Group = 2,
	User = 3,
}

/** How a process gets to use disks, i.e. `IOPRIO_CLASS_*` */
export enum IoPriorityClass {
	None = 0,
	Realtime = 1,
	BestEffort = 2,
	Idle = 3,
}

/** How far the class is shifted in an I/O priority, which has a level from 0 to 7 below it */
export const io_priority_class_shift = 13;

/** What `setpriority` is about */
export enum PriorityTarget {
	Process = 0,
	Group = 1,
	User = 2,
}

/** `RLIMIT_*` */
export enum ResourceLimit {
	Cpu = 0,
	FileSize = 1,
	Data = 2,
	Stack = 3,
	Core = 4,
	ResidentSet = 5,
	Processes = 6,
	OpenFiles = 7,
	LockedMemory = 8,
	AddressSpace = 9,
	Locks = 10,
	PendingSignals = 11,
	MessageQueue = 12,
	Nice = 13,
	RealtimePriority = 14,
	RealtimeTime = 15,
}

/** Commands of `prctl` */
export enum ProcessControl {
	SetDeathSignal = 1,
	GetDeathSignal = 2,
	GetDumpable = 3,
	SetDumpable = 4,
	GetKeepCapabilities = 7,
	SetKeepCapabilities = 8,
	SetName = 15,
	GetName = 16,
	ReadBoundingSet = 23,
	DropFromBoundingSet = 24,
	GetSecureBits = 27,
	SetSecureBits = 28,
	SetChildSubreaper = 36,
	GetChildSubreaper = 37,
	SetNoNewPrivileges = 38,
	GetNoNewPrivileges = 39,
	AmbientSet = 47,
}

/** What `ProcessControl.AmbientSet` does, i.e. `PR_CAP_AMBIENT_*` */
export enum AmbientOperation {
	IsSet = 1,
	Raise = 2,
	Lower = 3,
	ClearAll = 4,
}

/** How a process treats root, i.e. `SECBIT_*`. The bit above each one keeps it from changing. */
export enum SecureBit {
	/** Root is a user like any other */
	NoRoot = 1 << 0,
	/** Capabilities stay the same when a process stops or starts being root */
	NoSetuidFixup = 1 << 2,
	/** Capabilities are kept when a process stops being root, until it runs another program */
	KeepCapabilities = 1 << 4,
	NoAmbientRaise = 1 << 6,
	ExecRestrictFile = 1 << 8,
	ExecDenyInteractive = 1 << 10,
}

/** The size of a process' name in bytes, with the NUL after it, i.e. `TASK_COMM_LEN` */
export const comm_size = 16;

/** The one descriptor flag there is */
export const FD_CLOEXEC = 1;

/**
 * Every syscall, with the types both sides are held to.
 *
 * The arguments are ordinary values: they ride `postMessage`, which runs its structured clone before
 * the thread blocks. The return is an `i64`, since that is all the shared page can carry back; a
 * syscall with a bigger result returns how many bytes it left in the region.
 */
export interface Syscalls {
	// Files
	open(path: string, flags: number, mode: number): number;
	/** @param resolve some of `ResolveFlag` */
	openat2(dirfd: number, path: string, flags: number, mode: number, resolve: number): number;
	close(fd: number): number;
	/** @param flags some of `CloseRangeFlag` */
	close_range(first: number, last: number, flags: number): number;
	/** Open a file that only has a descriptor @param flags some of `MemfdFlag` */
	memfd_create(name: string, flags: number): number;
	/** @returns the number of bytes read, which are in the region */
	read(fd: number, count: number, position: number): number;
	write(fd: number, data: Uint8Array, position: number): number;
	lseek(fd: number, offset: number, whence: Whence): number;
	ftruncate(fd: number, length: number): number;
	fsync(fd: number): number;
	fdatasync(fd: number): number;
	dup(fd: number): number;
	dup2(oldfd: number, newfd: number): number;
	fcntl(fd: number, command: FcntlCommand, arg: number | FlockFields): number;
	/** @param operation some {@link FlockOperation}s */
	flock(fd: number, operation: number): number;
	/** Leaves the answer in the region, for a command that has one. See `./ioctl.js` for what each takes and gives. */
	ioctl(fd: number, request: number, arg: unknown): number;

	// Metadata. These leave a `struct stat` in the region.
	stat(path: string): number;
	lstat(path: string): number;
	fstat(fd: number): number;
	/** Leaves a `struct statfs` in the region, describing whichever mount holds the path */
	statfs(path: string): number;
	fstatfs(fd: number): number;

	// Directories
	/** @returns the number of bytes of `linux_dirent64` records left in the region, which is 0 at the end of the directory */
	getdents(fd: number): number;
	mkdir(path: string, mode: number): number;
	/** @param dev the device number of a device node, the way `struct stat` has them */
	mknod(path: string, mode: number, dev: number): number;
	rmdir(path: string): number;

	// Names
	unlink(path: string): number;
	/** @param flags some of `RenameFlag` */
	rename(from: string, to: string, flags?: number): number;
	link(target: string, path: string, follow?: boolean): number;
	symlink(target: string, path: string): number;
	/** @returns the length of the target, which is in the region */
	readlink(path: string): number;
	/** @returns the length of the resolved path, which is in the region */
	realpath(path: string): number;

	// Attributes
	truncate(path: string, length: number): number;
	chmod(path: string, mode: number): number;
	fchmod(fd: number, mode: number): number;
	/** An ID of -1 stays as it is */
	chown(path: string, uid: number, gid: number, noFollow?: boolean): number;
	fchown(fd: number, uid: number, gid: number): number;
	/** Times are in milliseconds, since that is what the VFS keeps. One that is `undefined` stays as it is. */
	utimes(path: string, atime?: number, mtime?: number, noFollow?: boolean): number;
	futimes(fd: number, atime?: number, mtime?: number): number;
	access(path: string, mode: number): number;

	/** @returns the length of the value, which is in the region */
	getxattr(path: string, name: string, noFollow: boolean): number;
	setxattr(path: string, name: string, value: Uint8Array, noFollow: boolean): number;
	removexattr(path: string, name: string, noFollow: boolean): number;
	/** @returns the length of the NUL-separated names, which are in the region */
	listxattr(path: string, noFollow: boolean): number;

	/** @param mode some of `FallocateFlag` */
	fallocate(fd: number, mode: number, offset: number, length: number): number;
	/**
	 * @param flags some of `Flag` in `./mount.js`
	 * @param data the options of the file system, separated by commas
	 */
	mount(source: string, path: string, type: string, flags: number, data: string): number;
	/** @param flags some of `UnmountFlag` in `./mount.js` */
	umount(path: string, flags: number): number;
	pivot_root(new_root: string, put_old: string): number;
	/** Start setting up a file system @param flags some of `OpenFlag` in `./mount.js` */
	fsopen(type: string, flags: number): number;
	/**
	 * @param command one of `ConfigCommand` in `./mount.js`
	 * @param extra the length of a binary value, the directory of a path, or the descriptor that is the value
	 */
	fsconfig(fd: number, command: number, name: string | undefined, value: string | Uint8Array | undefined, extra: number): number;
	/**
	 * Mount a file system without putting it anywhere
	 * @param flags some of `CreateFlag` in `./mount.js`
	 * @param attributes some of `Attribute` in `./mount.js`
	 */
	fsmount(fd: number, flags: number, attributes: number): number;
	/** Start changing a file system that is mounted @param flags some of `PickFlag` in `./mount.js` */
	fspick(dirfd: number, path: string, flags: number): number;
	/** @param flags some of `OpenTreeFlag` in `./mount.js` and `AtFlag`, and `O_CLOEXEC` */
	open_tree(dirfd: number, path: string, flags: number): number;
	open_tree_attr(dirfd: number, path: string, flags: number, attributes?: MountAttributeChange): number;
	/** @param flags some of `MoveMountFlag` in `./mount.js` */
	move_mount(from_dirfd: number, from: string, to_dirfd: number, to: string, flags: number): number;
	/** @param flags some of `AtFlag` */
	mount_setattr(dirfd: number, path: string, flags: number, attributes: MountAttributeChange): number;
	/**
	 * Leaves a `struct statmount` in the region
	 * @param size how many bytes there are for that and the text after it
	 * @param flags some of `StatusFlag` in `./mount.js`
	 */
	statmount(request: MountRequest, size: number, flags: number): number;
	/**
	 * Leaves the ids of the mounts on top of one and on top of those in the region
	 * @param count the most ids to give
	 * @param flags some of `ListFlag` in `./mount.js`
	 * @returns how many there are
	 */
	listmount(request: MountRequest, count: number, flags: number): number;
	/** Write everything that is cached to every file system */
	sync(): number;
	syncfs(fd: number): number;

	// The process' view of the tree
	chdir(path: string): number;
	fchdir(fd: number): number;
	chroot(path: string): number;
	/** @returns what the mask was */
	umask(mask: number): number;
	/** @returns the length of the working directory, which is in the region */
	getcwd(): number;

	// Processes
	exit(code: number): number;
	getpid(): number;
	getppid(): number;
	getuid(): number;
	geteuid(): number;
	getgid(): number;
	getegid(): number;
	/**
	 * Start a child running `path`. Descriptors are inherited, the way they are across a fork.
	 * @param cwd where the child starts, or nothing to start where the parent is
	 */
	spawn(path: string, argv: string[], env: Record<string, string>, cwd?: string): number;
	/** Replace what this process is running. It never returns: the thread is torn down. */
	execve(path: string, argv: string[], env: Record<string, string>): number;
	/** Block until a child exits. Without a pid, until any child does. @returns its exit code */
	wait(pid: number): number;
	/**
	 * Leaves a `WaitInfo` in the region
	 * @param id a pid, a process group, or a descriptor
	 * @param options some of `WaitOption`
	 * @returns 0 when nothing happened and `options` has `NoHang`, or 1
	 */
	waitid(target: WaitTarget, id: number, options: number): number;

	// Descriptors for processes
	/** @param flags some of `OpenFlag` in `./pidfd.js` */
	pidfd_open(pid: number, flags: number): number;
	/** @param flags one of `SignalFlag` in `./pidfd.js` */
	pidfd_send_signal(fd: number, signal: number, flags: number): number;
	pidfd_getfd(fd: number, target: number, flags: number): number;

	// Signals
	kill(pid: number, signal: number): number;
	/** Tell the kernel whether this process handles a signal itself, i.e. `SIG_DFL` or not */
	sigaction(signal: number, caught: boolean): number;
	/** Take the next signal to handle @returns 0 when there are none */
	take_signal(): number;
	/**
	 * Read blocked signals from a descriptor, as `SignalFdInfo`
	 * @param fd the descriptor to change, or -1 for a new one
	 * @param mask which signals, as `1n << sig`
	 * @param flags some of `SignalFdFlag`
	 */
	signalfd(fd: number, mask: bigint, flags: number): number;
	poll(fds: readonly { fd: number; events: number }[], timeout: number): number;
	pipe(flags: number): number;

	// Events
	/** @param flags some of `EventFdFlag` */
	eventfd(count: number, flags: number): number;
	/** @param flags some of `InitFlag` in `./inotify.js` */
	inotify_init(flags: number): number;
	/** @param mask some of `Mask` and `WatchFlag` in `./inotify.js` */
	inotify_add_watch(fd: number, path: string, mask: number): number;
	inotify_rm_watch(fd: number, wd: number): number;
	/** @param flags some of `TimerFdFlag` */
	timerfd_create(clock: Clock, flags: number): number;
	/**
	 * Leaves what the timer was set to in the region, like `setitimer`
	 * @param flags some of `TimerFlag`
	 * @param value when the timer goes off in milliseconds, or 0 to disarm it
	 * @param interval how long it takes to go off again after that in milliseconds, or 0 if it doesn't
	 */
	timerfd_settime(fd: number, flags: number, value: number, interval: number): number;
	timerfd_gettime(fd: number): number;
	/** @param flags `O_CLOEXEC` or 0 */
	epoll_create(flags: number): number;
	/** @param event what to wait for, and what to give back when it happens */
	epoll_ctl(fd: number, op: EpollOp, target: number, event?: EpollEventFields): number;
	/** @param timeout in milliseconds, or -1 to wait forever @returns how many `struct epoll_event` it left in the region */
	epoll_wait(fd: number, count: number, timeout: number): number;

	// Sockets. An address is the bytes of a `sockaddr`.
	/** @param type can have `SOCK_NONBLOCK` and `SOCK_CLOEXEC` in it */
	socket(family: number, type: number, protocol: number): number;
	/** Leaves the two descriptors in the region, like `pipe` */
	socketpair(family: number, type: number, protocol: number): number;
	bind(fd: number, address: Uint8Array): number;
	connect(fd: number, address: Uint8Array): number;
	listen(fd: number, backlog: number): number;
	/** Leaves the address of the peer in the region */
	accept(fd: number, flags: number): number;
	/** This is also what `sendto` is made of */
	sendmsg(fd: number, message: Message, flags: number): number;
	/** Leaves the message in the region, see `write_received` in `./socket.js`. This is also what `recvfrom` is made of. */
	recvmsg(fd: number, length: number, controllen: number, flags: number): number;
	shutdown(fd: number, how: number): number;
	/** Leaves the value in the region */
	getsockopt(fd: number, level: number, option: number, length: number): number;
	setsockopt(fd: number, level: number, option: number, value: Uint8Array): number;
	/** Leaves an address in the region */
	getsockname(fd: number): number;
	getpeername(fd: number): number;

	setitimer(which: number, value: number, interval: number): number;
	// The system
	uname(): number;
	sethostname(name: string): number;
	/** @param flags some of `CloneFlag` */
	unshare(flags: number): number;
	/** @param flags some of `CloneFlag`, or 0 for whichever kind of namespace `fd` is */
	setns(fd: number, flags: number): number;
	setdomainname(name: string): number;
	/** @param command a `Command` of `./reboot.js` @param argument what to restart with */
	reboot(magic1: number, magic2: number, command: number, argument?: string): number;

	/** Leaves `capDataCount` `struct __user_cap_data_struct` in the region */
	capget(pid: number): number;
	capset(pid: number, effective: bigint, permitted: bigint, inheritable: bigint): number;
}

/** What the kernel sends a thread once, before anything else */
export interface InitMessage {
	$: 'init';
	/** The shared page: the control block, then the return region */
	page: SharedArrayBuffer;
	pid: number;
	argv: string[];
	env: Record<string, string>;
	cwd: string;
	exe: string;
	/** When the kernel started, in milliseconds since the epoch. Monotonic clocks start there. */
	boot_time: number;
	/** What the thread runs, which loads the program itself unless there is a `module` */
	interpreter: string;
	/** The program or its dynamic linker, when the kernel is what loaded it */
	module?: WebAssembly.Module;
	/** The program that a dynamic linker has to load */
	descriptor?: number;
	/** Where the program is, when it isn't starting from the beginning */
	state?: ProgramState;
}

/** What the kernel exports the variable globals of a program as, followed by a number */
export const exported_global = 'kernel:global:';

/** What the kernel exports the table of functions of a program as */
export const exported_table = 'kernel:table';

/** A part of the call stack of a program, along with the globals from when it was saved */
export interface SavedStack {
	frames: Uint8Array;
	globals: WebAssembly.Global['value'][];
}

/** Somewhere `longjmp` can go back to */
export interface SavedJump extends SavedStack {
	/** The stack pointer when it was saved */
	pointer: number;
}

/** Everything `fork` copies from a WebAssembly program */
export interface ProgramState {
	stack: SavedStack;
	/** Where the program can still jump back to, by what its `jmp_buf`s have in them */
	jumps: Map<number, SavedJump>;
	/** Where in memory stacks are saved */
	buffer: number;
	/** What was loaded, for a program that uses shared libraries */
	modules?: LoadedModule[];
	/** Only set by the kernel */
	memory?: SharedArrayBuffer;
}

/** What a dynamic linker is started with, i.e. the `AT_*` constants */
export enum Auxiliary {
	End = 0,
	Program = 2,
	PageSize = 6,
}

/** Where the value of an import comes from */
export enum ImportSource {
	Host = 0,
	/** An export of another instance */
	Instance = 1,
	/** A global that can't change */
	Constant = 2,
	/** A global that can */
	Variable = 3,
}

/** What a dynamic linker wants a module to get for an import */
export class ImportValue extends struct('import_value', {
	source: t.uint32.$type<ImportSource>(),
	/** Which export it is, or the value of the global */
	value: t.uint32,
	instance: t.uint32,
}) {}

/** A module and what it was instantiated with, which is enough to do that again */
export interface LoadedModule {
	module: WebAssembly.Module;
	/** An `ImportValue` for each import */
	values: Uint8Array;
}

/** A syscall on its way to the kernel */
export interface SyscallMessage {
	$: 'syscall';
	id: number;
	/** One of {@link Syscalls}, or what the program imports if it is a WebAssembly module */
	name: string;
	args: unknown[];
	/** Whether the caller is blocked on the shared page rather than waiting for a reply */
	sync: boolean;
	/** Whether a signal that arrived since the last syscall comes first, which it does unless this is part of handling one */
	interruptible?: boolean;
}

/**
 * The reply to an async syscall. A sync one is answered through the shared page instead, so this is
 * only used when there is no page to answer through.
 */
export interface ReturnMessage {
	$: 'return';
	id: number;
	/** The same `i64` a sync syscall would have left in the page. Negative is `-errno`. */
	value: number;
	/** What the syscall would have left in the region */
	region?: Uint8Array;
}

/** What a thread with a WebAssembly module says before starting it */
export interface MemoryMessage {
	$: 'memory';
	memory: WebAssembly.Memory;
}

/** What a thread says when its program did something it can't continue from */
export interface FaultMessage {
	$: 'fault';
	reason: string;
}

export type ToThread = InitMessage | ReturnMessage;
export type FromThread = SyscallMessage | MemoryMessage | FaultMessage;
