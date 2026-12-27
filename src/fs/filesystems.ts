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

/** A kind of file system that programs can mount, i.e. `struct file_system_type` */
export interface FileSystemType {
	readonly name: string;
	/** @throws EINVAL for options it doesn't have */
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

/** Split up what comes after `-o` */
export function parse_options(data: string): Map<string, string | undefined> {
	const options = new Map<string, string | undefined>();
	for (const option of data.split(',')) {
		if (!option) continue;
		const at = option.indexOf('=');
		if (at < 0) options.set(option, undefined);
		else options.set(option.slice(0, at), option.slice(at + 1));
	}
	return options;
}

/** @throws EINVAL for options that aren't one of `known` */
export function assert_options({ options }: MountContext, known: readonly string[]): void {
	for (const name of options.keys()) if (!known.includes(name)) throw withErrno('EINVAL', `Unknown parameter '${name}'`);
}

/** Read the value of an option @throws EINVAL when it isn't a number */
export function parse_number(text: string | undefined, radix: number): number {
	if (!text || !(radix == 8 ? /^[0-7]+$/ : /^\d+$/).test(text)) throw withErrno('EINVAL');
	return parseInt(text, radix);
}

/** A type of file system that is always the same one, i.e. `get_tree_single` */
export function single_filesystem(name: string, create: () => FileSystem, options: readonly string[] = []): FileSystemType {
	return {
		name,
		mount(context) {
			assert_options(context, options);
			return context.mounted.find(fs => fs.name == name) ?? create();
		},
	};
}
