// SPDX-License-Identifier: LGPL-3.0-or-later
/* eslint-disable @typescript-eslint/only-throw-error */
import { fs, type FSContext } from '@zenfs/core';
import { O_RDONLY, X_OK } from '@zenfs/core/constants';
import * as xattr from '@zenfs/core/vfs/xattr';
import type { FileCapabilities } from '@zenfs/linux/uapi/abi';
import { capabilityXattr, SecureBit, VfsCapData, vfsCapRevision2 } from '@zenfs/linux/uapi/abi';
import { Flag } from '@zenfs/linux/uapi/mount';
import { UV } from 'kerium';
import { warn } from 'kerium/log';
import { decodeASCII } from 'utilium';
import { capabilities_on_exec } from '../capability.js';
import type { ProcessInit } from '../process.js';
import { comm_of, Process } from '../process.js';
import type { ThreadImage } from '../thread.js';
import { Signal } from '../signal.js';
import { Thread } from '../thread.js';
import { binfmt_wali } from './binfmt_wali.js';
import { mount_at } from './namespace.js';
import { close_file } from './open.js';

export const binPrmBufSize = 256;

/** Everything a format needs to recognize a program, like `struct linux_binprm` */
export interface BinPrm {
	proc: Process;
	/** The path of the executable */
	filename: string;
	/** The path that was given for the executable, which can be a symbolic link to it */
	path: string;
	/** The first {@link binPrmBufSize} bytes of it, for recognizing the format */
	buf: Uint8Array;
	argv: string[];
	env: Record<string, string>;
}

/**
 * A way of loading a program, like `struct linux_binfmt`.
 */
export interface BinFmt {
	name: string;
	matches(prm: BinPrm): boolean;
	/**
	 * Get a program ready to run, or change `prm` to run another one instead like a `#!` line does.
	 * Failing here leaves the process with the program it had.
	 */
	load(prm: BinPrm): ThreadImage | void | Promise<ThreadImage>;
}

/** How many times a program may be rewritten into another before `execve` gives up */
const maxDepth = 5;

const binfmt_script = {
	name: 'script',
	matches({ buf }: BinPrm): boolean {
		return decodeASCII(buf.subarray(0, 2)) === '#!';
	},
	load(prm: BinPrm): void {
		let text = decodeASCII(prm.buf).slice(2);

		const end = /[\n\0]/.exec(text)?.index ?? -1;
		const truncated = end < 0;
		if (!truncated) text = text.slice(0, end);

		const [, name, arg] = /^[ \t]*([^ \t]*)[ \t]*(.*?)[ \t]*$/.exec(text)!;

		if (!name || (truncated && name.length == text.trimStart().length)) throw UV('ENOEXEC', 'execve', prm.filename);

		prm.argv = [name, ...(arg ? [arg] : []), prm.path, ...prm.argv.slice(1)];
		prm.path = name;
		prm.filename = fs.realpathSync.call(prm.proc.context, name) as string;
	},
} satisfies BinFmt;

// A script has no magic number of its own, so this format takes anything that isn't one of these.
const nonJSMagic = ['\0asm', '\x7fELF'];

const binfmt_js = {
	name: 'js',
	matches({ buf }: BinPrm): boolean {
		return !nonJSMagic.some(string => decodeASCII(buf.subarray(0, string.length)) === string) && !buf.includes(0);
	},
	load({ proc, filename }: BinPrm): ThreadImage {
		const interpreter = fs.realpathSync.call(proc.context, '/bin/node') as string;
		fs.accessSync.call(proc.context, interpreter, X_OK);
		const script = fs.readFileSync.call<FSContext, [string], Uint8Array>(proc.context, interpreter);
		return { script, exe: filename, interpreter };
	},
} satisfies BinFmt;

/** The registered formats, in the order they are tried */
export const binfmts = new Set<BinFmt>([binfmt_script, binfmt_wali, binfmt_js]);

/** Hand the program to the first format that recognizes it */
export function search_binary_handler(prm: BinPrm): BinFmt {
	for (const fmt of binfmts) {
		if (fmt.matches(prm)) return fmt;
	}

	throw UV('ENOEXEC', 'execve', prm.filename);
}

/** Close what the next program shouldn't have, i.e. `do_close_on_exec` */
async function close_on_exec(proc: Process): Promise<void> {
	const { descriptors } = proc.context;
	const closing = [...proc.close_on_exec].filter(fd => descriptors.has(fd)).map(fd => close_file(proc.context, fd));
	proc.close_on_exec.clear();

	for (const result of await Promise.allSettled(closing)) {
		if (result.status == 'rejected') warn(`${proc.comm}: failed to close a descriptor: ${String(result.reason)}`);
	}
}

/**
 * Replace what `proc` is running with `path`.
 *
 * A new image means a new thread: the old one is torn down and the program is loaded on a fresh one,
 * which is as close to what Linux does as there is here. This comes back once the program is loaded,
 * not once it is done, so wait on {@link Process.exited} for that.
 */
export async function execve(proc: Process, path: string, argv: string[] = [path], env: Record<string, string> = proc.env): Promise<void> {
	const $ = proc.context;

	const prm: BinPrm = { proc, filename: fs.realpathSync.call($, path) as string, path, buf: new Uint8Array(0), argv, env: { ...env } };

	let image: ThreadImage | void = undefined;
	for (let depth = 0; !image; depth++) {
		if (depth > maxDepth) throw UV('ELOOP', 'execve', path);

		fs.accessSync.call($, prm.filename, X_OK);
		if (mount_at($, prm.filename).flags & Flag.NoExec) throw UV('EACCES', 'execve', path);

		const buffer = new Uint8Array(binPrmBufSize);
		const fd = fs.openSync.call($, prm.filename, O_RDONLY);
		try {
			prm.buf = buffer.subarray(0, fs.readSync.call($, fd, buffer, 0, binPrmBufSize, 0));
		} finally {
			fs.closeSync.call($, fd);
		}

		image = await search_binary_handler(prm).load(prm);
	}

	if (proc.zombie) return;

	proc.argv = prm.argv;
	proc.exe = prm.filename;
	proc.comm = comm_of(path);
	proc.dumpable = true;
	proc.env = prm.env;
	proc.code = undefined;

	let caps: FileCapabilities | undefined;

	try {
		if (mount_at($, prm.filename).flags & Flag.NoSetuid) throw null;
		const value = xattr.getSync.call(proc.context, prm.filename, capabilityXattr, {}) as unknown as Uint8Array;
		if (value.byteLength < VfsCapData.size) throw null;
		const data = new VfsCapData(value.buffer, value.byteOffset);
		// Revision 1 is 32 bits wide and long gone, so anything older than revision 2 is not read
		if (data.revision < vfsCapRevision2) throw null;
		caps = data;
	} catch {
		// this is fine
	}

	proc.caps = capabilities_on_exec(proc.caps, proc.context.credentials.euid, caps, proc.secure_bits);
	proc.secure_bits &= ~SecureBit.KeepCapabilities;

	proc.thread?.kill();
	proc.thread = undefined;
	proc.mm?.release();
	proc.mm = undefined;
	proc.flush_signal_handlers();
	proc.delete_timers();
	proc.did_exec = true;
	proc.exit_signal = Signal.CHLD;
	proc.exit_wait.wake_up();

	await close_on_exec(proc);
	if (proc.zombie) return;

	if (image.needs_descriptor) image.descriptor = fs.openSync.call($, prm.filename, O_RDONLY);
	proc.thread = new Thread(proc);

	await proc.thread.start(image);
}

/**
 * Start a program in a child of `parent`, for callers that don't do job control.
 * The child gets a process group of its own, in front of the terminal if its parent was.
 * This comes back with the child, which is still running; `parent.wait(child.pid)` reaps it.
 */
export async function spawn(
	parent: Process,
	path: string,
	argv: string[] = [path],
	env: Record<string, string> = parent.env,
	init: ProcessInit = {}
): Promise<Process> {
	const proc = new Process({ ...init, parent, argv, env });
	const { tty } = proc;

	proc.spawned = true;
	proc.pgid = proc.pid;
	if (tty?.foreground === parent.pgid) tty.foreground = proc.pgid;

	try {
		await execve(proc, path, argv, env);
	} catch (e) {
		proc.dispose();
		throw e;
	}

	return proc;
}
