// SPDX-License-Identifier: LGPL-3.0-or-later
/** Setting up file systems. @see `<linux>/fs/fs_context.c` and `fsopen.c` */
import type { FileSystem } from '@zenfs/core';
import { AT_FDCWD, O_CLOEXEC } from '@zenfs/linux/uapi/abi';
import { ConfigCommand, Flag, OpenFlag, PickFlag } from '@zenfs/linux/uapi/mount';
import { withErrno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import { Cap, require_capable } from '../capability.js';
import type { Process } from '../process.js';
import { anon_inode_data, anon_inode_getfd } from './anon_inodes.js';
import type { FileOperations } from './devtmpfs.js';
import { fget, fget_raw } from './file.js';
import type { FileSystemType, MountContext } from './filesystems.js';
import { file_systems, is_flag } from './filesystems.js';
import { all_mounts, is_mounted, mount_point_at, put_filesystem, set_read_only } from './namespace.js';

/** What can be done with a context, i.e. `enum fs_context_phase` */
enum Phase {
	/** Set the parameters for a new file system */
	Creating,
	/** Mount the new file system */
	Mounting,
	/** Set the parameters to change */
	Changing,
	Failed,
	/** Nothing, since something else is being done with it */
	Busy,
}

/** The parameters that every file system has, with which flags they set or clear, i.e. `vfs_parse_sb_flag` */
const common_parameters: Readonly<Record<string, readonly [set: number, clear: number]>> = {
	ro: [Flag.ReadOnly, 0],
	rw: [0, Flag.ReadOnly],
	sync: [Flag.Synchronous, 0],
	async: [0, Flag.Synchronous],
	dirsync: [0, 0],
	lazytime: [0, 0],
	nolazytime: [0, 0],
	mand: [0, 0],
	nomand: [0, 0],
};

/** How many messages are kept */
const log_size = 8;

/** What a file system is going to be made or changed with, i.e. `struct fs_context` */
export class FileSystemContext {
	public phase: Phase;

	/** The path on the file system of what to mount */
	public prefix: string = '/';

	public source?: string;

	/** What is wrong, for the program to read */
	public readonly log: string[] = [];

	protected options = new Map<string, string | undefined>();

	/** `Flag.ReadOnly` and `Flag.Synchronous` */
	protected flags: number = 0;

	/** Which of the flags to change */
	protected mask: number = 0;

	/** @param fs the one to change, instead of making a new one */
	public constructor(
		/** Anything goes for file systems that programs can't mount, which don't have a type */
		public readonly type: FileSystemType | undefined,
		public fs?: FileSystem
	) {
		this.phase = fs ? Phase.Changing : Phase.Creating;
	}

	protected invalid(message: string): Error {
		if (this.log.length == log_size) this.log.shift();
		this.log.push(`e ${message}\n`);
		return withErrno('EINVAL', message);
	}

	public set_flags(flags: number, mask: number): void {
		this.flags = (this.flags & ~mask) | (flags & mask);
		this.mask |= mask;
	}

	/**
	 * Set a parameter, i.e. `vfs_parse_fs_param`
	 * @param value nothing for a flag, and `null` for something that isn't text
	 */
	public set(name: string, value: string | null | undefined): void {
		if (this.phase != Phase.Creating && this.phase != Phase.Changing) throw withErrno('EBUSY');

		if (Object.hasOwn(common_parameters, name)) {
			const [set, clear] = common_parameters[name];
			this.set_flags(set, set | clear);
			return;
		}

		const { type } = this;
		if (type && Object.hasOwn(type.parameters, name)) {
			const check = type.parameters[name];
			if (value === null || !check(value)) {
				throw this.invalid(`${type.name}: ${check === is_flag ? 'Unexpected' : 'Bad'} value for '${name}'`);
			}
			this.options.set(name, value);
			return;
		}

		if (name == 'source') {
			if (typeof value != 'string') throw this.invalid('Non-string source');
			if (this.source !== undefined) throw this.invalid('Multiple sources');
			this.source = value;
			return;
		}

		if (type) throw this.invalid(`${type.name}: Unknown parameter '${name}'`);
	}

	/** Set what comes after `-o`, i.e. `generic_parse_monolithic` */
	public parse(data: string): void {
		for (const option of data.split(',')) {
			const at = option.indexOf('=');
			if (!option || !at) continue;
			if (at < 0) this.set(option, undefined);
			else this.set(option.slice(0, at), option.slice(at + 1));
		}
	}

	protected mount_context(proc: Process): MountContext {
		return { proc, source: this.source ?? '', options: this.options, mounted: all_mounts().map(({ fs }) => fs) };
	}

	/** Make the file system, i.e. `vfs_get_tree` */
	public async create(proc: Process, exclusive: boolean = false): Promise<FileSystem> {
		if (this.phase != Phase.Creating) throw withErrno('EBUSY');
		this.phase = Phase.Busy;

		try {
			const fs = await this.type!.mount(this.mount_context(proc));
			const is_new = !is_mounted(fs);
			if (exclusive && !is_new) throw withErrno('EBUSY');
			if (is_new && this.flags & Flag.Synchronous) fs.attributes.set('sync');
			if (is_new && this.flags & Flag.ReadOnly) fs.attributes.set('no_write');
			this.prefix = this.type!.root?.(proc) ?? '/';
			this.phase = Phase.Mounting;
			return (this.fs = fs);
		} catch (error) {
			this.phase = Phase.Failed;
			throw error;
		}
	}

	/** Change the file system, i.e. `reconfigure_super` */
	public reconfigure(proc: Process): void {
		if (this.phase != Phase.Changing) throw withErrno('EBUSY');
		const fs = this.fs!;
		const was_read_only = fs.attributes.has('no_write');

		try {
			if (this.mask & Flag.ReadOnly) set_read_only(fs, !!(this.flags & Flag.ReadOnly));
			this.type?.remount?.(fs, this.mount_context(proc));
		} catch (error) {
			if (was_read_only) fs.attributes.set('no_write');
			else fs.attributes.delete('no_write');
			this.phase = Phase.Failed;
			throw error;
		}

		if (this.mask & this.flags & Flag.Synchronous) fs.attributes.set('sync');
		else if (this.mask & Flag.Synchronous) fs.attributes.delete('sync');
		this.clean();
	}

	/** Get ready to change the file system, i.e. `vfs_clean_context` */
	protected clean(): void {
		this.options = new Map();
		this.source = undefined;
		this.flags = this.mask = 0;
		this.phase = Phase.Changing;
	}

	/** Take what to mount, which only works once @returns the file system, and what it was made with */
	public take(): { fs: FileSystem; source?: string; prefix: string } {
		const { fs, source, prefix } = this;
		if (!fs) throw withErrno('EINVAL');
		if (this.phase != Phase.Mounting) throw withErrno('EBUSY');
		this.clean();
		return { fs, source, prefix };
	}
}

export const fscontext_ops: FileOperations<FileSystemContext> = {
	stream: true,
	/** Each read gives one message */
	read({ private_data: { log } }, buffer) {
		if (!log.length) throw withErrno('ENODATA');
		const message = encodeUTF8(log[0]);
		if (message.byteLength > buffer.byteLength) throw withErrno('EMSGSIZE');
		log.shift();
		buffer.set(message);
		return message.byteLength;
	},
	release({ private_data: { fs } }) {
		if (fs) return put_filesystem(fs);
	},
};

function open_context(proc: Process, context: FileSystemContext, close_on_exec: boolean): number {
	return anon_inode_getfd(proc, '[fscontext]', fscontext_ops, context, close_on_exec ? O_CLOEXEC : 0);
}

export function fsopen(proc: Process, name: string, flags: number): number {
	require_capable(proc, Cap.SYS_ADMIN);
	if (flags & ~OpenFlag.CloseOnExec) throw withErrno('EINVAL');
	const type = file_systems.get(name);
	if (!type) throw withErrno('ENODEV');
	return open_context(proc, new FileSystemContext(type), !!(flags & OpenFlag.CloseOnExec));
}

export function fspick(proc: Process, dirfd: number, path: string, flags: number): number {
	require_capable(proc, Cap.SYS_ADMIN);
	const { CloseOnExec, NoFollow, NoAutomount, EmptyPath } = PickFlag;
	if (flags & ~(CloseOnExec | NoFollow | NoAutomount | EmptyPath)) throw withErrno('EINVAL');

	const { mount, is_root } = mount_point_at(proc, dirfd, path, { empty: !!(flags & EmptyPath), follow: !(flags & NoFollow) });
	if (!is_root) throw withErrno('EINVAL');
	return open_context(proc, new FileSystemContext(file_systems.get(mount.fs.name), mount.fs), !!(flags & CloseOnExec));
}

/** Whether what is given is what a command takes */
function is_valid(command: ConfigCommand, name: string | undefined, value: string | Uint8Array | undefined, extra: number): boolean {
	const has_name = name !== undefined;
	const has_value = value !== undefined;
	switch (command) {
		case ConfigCommand.SetFlag:
			return has_name && !has_value && !extra;
		case ConfigCommand.SetString:
			return has_name && has_value && !extra;
		case ConfigCommand.SetBinary:
			return has_name && has_value && extra > 0 && extra <= 1024 * 1024;
		case ConfigCommand.SetPath:
		case ConfigCommand.SetPathEmpty:
			return has_name && has_value && (extra == AT_FDCWD || extra >= 0);
		case ConfigCommand.SetDescriptor:
			return has_name && !has_value && extra >= 0;
		case ConfigCommand.Create:
		case ConfigCommand.CreateExclusive:
		case ConfigCommand.Reconfigure:
			return !has_name && !has_value && !extra;
		default:
			throw withErrno('ENOTSUP');
	}
}

export async function fsconfig(
	proc: Process,
	fd: number,
	command: ConfigCommand,
	name: string | undefined,
	value: string | Uint8Array | undefined,
	extra: number
): Promise<void> {
	if (fd < 0 || !is_valid(command, name, value, extra)) throw withErrno('EINVAL');
	const context = anon_inode_data(fget(proc.context, fd), fscontext_ops);

	switch (command) {
		case ConfigCommand.Create:
		case ConfigCommand.CreateExclusive:
			require_capable(proc, Cap.SYS_ADMIN);
			await context.create(proc, command == ConfigCommand.CreateExclusive);
			return;
		case ConfigCommand.Reconfigure:
			require_capable(proc, Cap.SYS_ADMIN);
			context.reconfigure(proc);
			return;
		case ConfigCommand.SetFlag:
			context.set(name!, undefined);
			return;
		case ConfigCommand.SetString:
			context.set(name!, value as string);
			return;
		case ConfigCommand.SetDescriptor:
			fget_raw(proc.context, extra);
	}
	context.set(name!, null);
}
