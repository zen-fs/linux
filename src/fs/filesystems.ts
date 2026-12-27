// SPDX-License-Identifier: LGPL-3.0-or-later
/** The kinds of file systems there are. @see `<linux>/fs/filesystems.c` */
import type { FileSystem } from '@zenfs/core';
import { withErrno } from 'kerium';
import type { Process } from '../process.js';

/** What a file system is mounted with */
export interface MountContext {
	readonly proc: Process;
	readonly source: string;
	/** What comes after `-o`, as `name` or `name=value` */
	readonly options: ReadonlyMap<string, string | undefined>;
	/** Everything that is mounted already */
	readonly mounted: readonly FileSystem[];
}

/** Whether a parameter can have a value, which is `undefined` when it doesn't have one, i.e. `fs_param_type` */
export type ParameterCheck = (value: string | undefined) => boolean;

export const is_flag: ParameterCheck = value => value === undefined;
export const is_text: ParameterCheck = value => !!value;
export const is_number: ParameterCheck = value => /^\d+$/.test(value ?? '');
export const is_octal: ParameterCheck = value => /^[0-7]+$/.test(value ?? '');

/** A kind of file system that programs can mount, i.e. `struct file_system_type` */
export interface FileSystemType {
	readonly name: string;
	/** The options that it has */
	readonly parameters: Readonly<Record<string, ParameterCheck>>;
	mount(context: MountContext): FileSystem | Promise<FileSystem>;
	/** The path on the file system that a process mounts, if that isn't the root of it */
	root?(proc: Process): string;
	/** How the path on the file system of what is mounted looks to a process, i.e. `show_path` */
	show_path?(prefix: string, proc: Process | undefined): string;
	/** What it was mounted with, for the ones that aren't the default, starting with a comma */
	show_options?(fs: FileSystem): string;
	/** Change the options of one that is mounted already */
	remount?(fs: FileSystem, context: MountContext): void;
}

export const file_systems = new Map<string, FileSystemType>();

export function register_filesystem(type: FileSystemType): void {
	if (file_systems.has(type.name)) throw withErrno('EBUSY');
	file_systems.set(type.name, type);
}

/** Read the value of an option @throws EINVAL when it isn't a number */
export function parse_number(text: string | undefined, radix: number): number {
	if (!text || !(radix == 8 ? /^[0-7]+$/ : /^\d+$/).test(text)) throw withErrno('EINVAL');
	return parseInt(text, radix);
}

/** A type of file system that is always the same one, i.e. `get_tree_single` */
export function single_filesystem(name: string, create: () => FileSystem, parameters: FileSystemType['parameters'] = {}): FileSystemType {
	return { name, parameters, mount: ({ mounted }) => mounted.find(fs => fs.name == name) ?? create() };
}
