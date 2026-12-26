// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * ioctl numbers, and how the argument and answer of each command cross the syscall boundary.
 * Like the rest of the ABI, both the kernel and userspace import this.
 * @see `<linux>/include/uapi/asm-generic/ioctl.h`
 */
import { withErrno } from 'kerium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import { FsSysfsPath, Fsxattr, Ioctl, Termios2Abi, TermiosAbi, Winsize } from './abi.js';

export const _IOC_NONE = 0,
	/** Userspace is writing and the kernel is reading */
	_IOC_WRITE = 1,
	/** Userspace is reading and the kernel is writing */
	_IOC_READ = 2;

const _IOC_TYPESHIFT = 8,
	_IOC_SIZESHIFT = 16,
	_IOC_DIRSHIFT = 30,
	_IOC_SIZEMASK = 0x3fff;

/**
 * @param type a number, or the character it is written as
 * @param size in bytes
 */
export function _IOC(dir: number, type: string | number, nr: number, size: number): number {
	const type_number = typeof type == 'string' ? type.charCodeAt(0) : type;
	return ((dir << _IOC_DIRSHIFT) | (size << _IOC_SIZESHIFT) | (type_number << _IOC_TYPESHIFT) | nr) >>> 0;
}

export const _IO = (type: string | number, nr: number): number => _IOC(_IOC_NONE, type, nr, 0);
export const _IOR = (type: string | number, nr: number, size: number): number => _IOC(_IOC_READ, type, nr, size);
export const _IOW = (type: string | number, nr: number, size: number): number => _IOC(_IOC_WRITE, type, nr, size);
export const _IOWR = (type: string | number, nr: number, size: number): number => _IOC(_IOC_READ | _IOC_WRITE, type, nr, size);

export const _IOC_DIR = (command: number): number => command >>> _IOC_DIRSHIFT;
export const _IOC_TYPE = (command: number): number => (command >>> _IOC_TYPESHIFT) & 0xff;
export const _IOC_NR = (command: number): number => command & 0xff;
export const _IOC_SIZE = (command: number): number => (command >>> _IOC_SIZESHIFT) & _IOC_SIZEMASK;

/**
 * Find a command in a table, falling back to the same command with a size of 0.
 * An entry with a size of 0 is how a table holds a command that comes in any size.
 */
export function find_ioctl<T>(table: Readonly<Record<number, T>> | undefined, command: number): T | undefined {
	return table?.[command] ?? table?.[(command & ~(_IOC_SIZEMASK << _IOC_SIZESHIFT)) >>> 0];
}

/**
 * How a value is laid out in memory.
 * `Input` is what can be encoded, when that is looser than what decoding gives.
 */
export interface IoctlCodec<T, Input = T> {
	/** In bytes, for commands whose number does not have a size in it */
	readonly size: number;
	decode(bytes: Uint8Array): T;
	/**
	 * @param into zeroed, and as big as the command's size
	 * @returns how many bytes were filled
	 */
	encode(value: Input, into: Uint8Array): number;
}

/** The memory of a program that passes pointers */
export interface GuestMemory {
	/** The memory itself, for what a driver goes on using after the ioctl. @throws EFAULT when the program doesn't have all of it */
	range(pointer: number, length: number): Uint8Array;
	/** @returns a copy */
	read(pointer: number, length: number): Uint8Array;
	write(pointer: number, data: Uint8Array): void;
	/** @returns everything from a pointer on, which changes along with the memory. It is empty when the pointer is outside of the memory. */
	view(pointer: number): Uint8Array;
}

/**
 * How to carry an argument that has pointers in it, which drivers can't follow.
 * These are only used for programs that pass pointers.
 */
export interface IoctlPointers {
	/** @returns the argument as the driver takes it, which has to survive structured clone */
	gather(pointer: number, memory: GuestMemory, command: number): unknown;
	/** @param answer what the layout's `answer` encoded */
	scatter(pointer: number, answer: Uint8Array, memory: GuestMemory, command: number): void;
}

/**
 * How a command's argument and answer are encoded.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface IoctlLayout<Argument = any, Answer = any> {
	/** How many bytes of memory the command covers, when that is not what its number says */
	size?: number;
	/** What the argument points at, or `value` when the argument is a number instead of a pointer */
	argument?: IoctlCodec<Argument, never> | 'value';
	/** What the ioctl leaves where the argument points */
	answer?: IoctlCodec<unknown, Answer>;
	/**
	 * What the ioctl returns when it has an `answer`.
	 * @param length how many bytes the answer took
	 * @default 0
	 */
	returns?: (length: number, answer: Answer) => number;
	pointers?: IoctlPointers;
}

const layouts: Record<number, IoctlLayout> = {};

/**
 * Declare how a command is encoded.
 * @param command one with a size of 0 matches every size of it
 */
export function define_ioctl<Argument, Answer>(command: number, layout: IoctlLayout<Argument, Answer>): void {
	if (Object.hasOwn(layouts, command)) throw withErrno('EEXIST', `ioctl 0x${command.toString(16)} is already defined`);
	layouts[command] = layout;
}

export function ioctl_layout(command: number): IoctlLayout | undefined {
	return find_ioctl(layouts, command);
}

/** How many bytes of memory a command covers */
export function ioctl_size(command: number, codec?: { readonly size: number }): number {
	return _IOC_SIZE(command) || (codec?.size ?? 0);
}

/** A structure. Fields that are left out are zero. */
export function struct_codec<T extends object>(Struct: {
	new (buffer: ArrayBufferLike, offset: number): T;
	readonly size: number;
}): IoctlCodec<T, Partial<Omit<T, 'constructor'>>> {
	return {
		size: Struct.size,
		decode(bytes) {
			if (bytes.byteLength < Struct.size) throw withErrno('EINVAL');
			const copy = bytes.slice();
			return new Struct(copy.buffer, copy.byteOffset);
		},
		encode(value, into) {
			if (into.byteLength < Struct.size) throw withErrno('EINVAL');
			Object.assign(new Struct(into.buffer, into.byteOffset), value);
			return Struct.size;
		},
	};
}

export const int32_codec: IoctlCodec<number> = {
	size: 4,
	decode: bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt32(0, true),
	encode(value, into) {
		new DataView(into.buffer, into.byteOffset, into.byteLength).setInt32(0, value, true);
		return 4;
	},
};

export const uint32_codec: IoctlCodec<number> = {
	size: 4,
	decode: bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true),
	encode(value, into) {
		new DataView(into.buffer, into.byteOffset, into.byteLength).setUint32(0, value, true);
		return 4;
	},
};

/** Bytes as they are, for commands with a size in their number. An answer that doesn't fit is cut short. */
export const bytes_codec: IoctlCodec<Uint8Array> = {
	size: 0,
	decode: bytes => bytes,
	encode(value, into) {
		const data = value.subarray(0, into.byteLength);
		into.set(data);
		return data.byteLength;
	},
};

/** A string and its NUL, for commands with a size in their number. An answer that doesn't fit is cut short. */
export const string_codec: IoctlCodec<string> = {
	size: 0,
	decode(bytes) {
		const end = bytes.indexOf(0);
		return decodeUTF8(end < 0 ? bytes : bytes.subarray(0, end));
	},
	encode: (value, into) => bytes_codec.encode(encodeUTF8(value + '\0'), into),
};

/**
 * What to hand a driver for an ioctl made with a pointer.
 * @throws EFAULT when the command needs a pointer and there is none
 */
export function gather_ioctl(command: number, pointer: number, memory: GuestMemory): unknown {
	const layout = ioctl_layout(command);
	if (layout?.argument == 'value') return pointer;
	if (!pointer && layout && (layout.argument || layout.answer || layout.pointers)) throw withErrno('EFAULT');
	if (!pointer) return undefined;
	if (layout?.pointers) return layout.pointers.gather(pointer, memory, command);

	const takes_argument = layout ? !!layout.argument : !!(_IOC_DIR(command) & _IOC_WRITE);
	return takes_argument ? memory.read(pointer, layout?.size ?? ioctl_size(command, layout?.argument)) : undefined;
}

/** Put what an ioctl answered with where its pointer says */
export function scatter_ioctl(command: number, pointer: number, answer: Uint8Array, memory: GuestMemory): void {
	if (!pointer) return;

	const { pointers } = ioctl_layout(command) ?? {};
	if (pointers) pointers.scatter(pointer, answer, memory, command);
	else if (answer.byteLength) memory.write(pointer, answer);
}

const winsize_codec: IoctlCodec<{ rows: number; cols: number }> = {
	size: Winsize.size,
	decode(bytes) {
		const { row, col } = struct_codec(Winsize).decode(bytes);
		return { rows: row, cols: col };
	},
	encode({ rows, cols }, into) {
		return struct_codec(Winsize).encode({ row: rows, col: cols }, into);
	},
};

const sysfs_path_codec: IoctlCodec<string> = {
	size: FsSysfsPath.size,
	decode: bytes => struct_codec(FsSysfsPath).decode(bytes).path,
	encode: (path, into) => struct_codec(FsSysfsPath).encode({ path }, into),
};

define_ioctl(Ioctl.TCGETS, { answer: struct_codec(TermiosAbi) });
define_ioctl(Ioctl.TCSETS, { argument: struct_codec(TermiosAbi) });
define_ioctl(Ioctl.TCSETSW, { argument: struct_codec(TermiosAbi) });
define_ioctl(Ioctl.TCSETSF, { argument: struct_codec(TermiosAbi) });
define_ioctl(Ioctl.TCGETS2, { answer: struct_codec(Termios2Abi) });
define_ioctl(Ioctl.TCSETS2, { argument: struct_codec(Termios2Abi) });
define_ioctl(Ioctl.TCSETSW2, { argument: struct_codec(Termios2Abi) });
define_ioctl(Ioctl.TCSETSF2, { argument: struct_codec(Termios2Abi) });
define_ioctl(Ioctl.TCFLSH, { argument: 'value' });
define_ioctl(Ioctl.TIOCGPGRP, { answer: int32_codec });
define_ioctl(Ioctl.TIOCSPGRP, { argument: int32_codec });
define_ioctl(Ioctl.TIOCGSID, { answer: int32_codec });
define_ioctl(Ioctl.TIOCSCTTY, { argument: 'value' });
define_ioctl(Ioctl.TIOCOUTQ, { answer: int32_codec });
define_ioctl(Ioctl.TIOCGWINSZ, { answer: winsize_codec });
define_ioctl(Ioctl.TIOCSWINSZ, { argument: winsize_codec });
define_ioctl(Ioctl.FIONREAD, { answer: int32_codec });
define_ioctl(Ioctl.FSGETXATTR, { answer: struct_codec(Fsxattr) });
define_ioctl(Ioctl.FSSETXATTR, { argument: struct_codec(Fsxattr) });
define_ioctl(Ioctl.GETFSSYSFSPATH, { answer: sysfs_path_codec });
