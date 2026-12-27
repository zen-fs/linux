// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Programs for the WebAssembly Linux Interface, which the kernel runs without an interpreter.
 * @see https://github.com/Wasm-Thin-Kernel-Interfaces/WALI
 */
import { fs, type FSContext } from '@zenfs/core';
import { X_OK } from '@zenfs/core/constants';
import { withErrno } from 'kerium';
import { warn } from 'kerium/log';
import { decodeASCII, encodeUTF8 } from 'utilium';
import { memory_of, wasm32_syscalls } from '../arch/wasm32/syscalls.js';
import { wasm_entry } from '../arch/wasm32/entry.js';
import { export_state, interpreter_of } from '../arch/wasm32/module.js';
import type { Process } from '../process.js';
import type { SyscallTable } from '../syscall/table.js';
import type { ThreadImage } from '../thread.js';
import type { BinFmt, BinPrm } from './exec.js';

const nothing = (): number => 0;

const environment_path = ({ pid }: Process): string => `/tmp/wali_env.${pid}`;

/** What programs import that isn't a syscall */
const host: Record<string, (proc: Process, ...args: number[]) => number | void> = {
	__init: nothing,
	__deinit: nothing,
	__call_ctors: nothing,
	__call_dtors: nothing,
	__proc_exit: (proc, code) => proc.exit(code),

	/** This is what the C library asks for once it has read the environment */
	__cl_get_argc(proc) {
		fs.rmSync.call<FSContext, [string, object], void>(proc.context, environment_path(proc), { force: true });
		return proc.argv.length;
	},
	__cl_get_argv_len: (proc, index) => encodeUTF8(proc.argv[index] ?? '').byteLength,
	__cl_copy_argv(proc, pointer, index) {
		memory_of(proc).write(pointer, encodeUTF8((proc.argv[index] ?? '') + '\0'));
		return 0;
	},

	/** The C library reads the environment from a file, so this makes one and leaves its path at `pointer` */
	__get_init_envfile(proc, pointer, size) {
		const path = environment_path(proc);
		const encoded = encodeUTF8(path + '\0');
		if (encoded.byteLength > size) return 0;

		const lines = Object.entries(proc.env).map(([name, value]) => `${name}=${value}\n`);
		try {
			fs.writeFileSync.call<FSContext, [string, string, object], void>(proc.context, path, lines.join(''), { mode: 0o600 });
		} catch (error) {
			warn(`${proc.comm}: starting without an environment: ${String(error)}`);
			return 0;
		}

		memory_of(proc).write(pointer, encoded);
		return 1;
	},

	/** Only programs that can't be taken off of their stack get here, see `../arch/wasm32/stack.ts` */
	longjmp(proc) {
		warn(`${proc.comm}: longjmp needs a program that was built with Asyncify`);
		proc.exit(1);
	},
};

const wali_syscalls: SyscallTable = new Map([...wasm32_syscalls, ...Object.entries(host)]);

async function compile(path: string, program: Uint8Array): Promise<WebAssembly.Module> {
	try {
		return await WebAssembly.compile(export_state(program));
	} catch (error) {
		throw withErrno('ENOEXEC', `${path}: ${String(error)}`);
	}
}

/** Whether a module is given its memory, instead of coming with it */
function is_linker(module: WebAssembly.Module): boolean {
	return (
		WebAssembly.Module.imports(module).some(({ kind }) => kind == 'memory') &&
		WebAssembly.Module.exports(module).some(({ kind, name }) => kind == 'function' && name == '_start')
	);
}

export const binfmt_wali = {
	name: 'wali',
	matches({ buf }: BinPrm): boolean {
		return decodeASCII(buf.subarray(0, 4)) === '\0asm';
	},
	async load({ proc, filename }: BinPrm): Promise<ThreadImage> {
		const program = fs.readFileSync.call<FSContext, [string], Uint8Array>(proc.context, filename);
		const linker = interpreter_of(program);

		if (linker) {
			const interpreter = fs.realpathSync.call(proc.context, linker) as string;
			fs.accessSync.call(proc.context, interpreter, X_OK);
			const module = await compile(interpreter, fs.readFileSync.call<FSContext, [string], Uint8Array>(proc.context, interpreter));
			if (!is_linker(module)) throw withErrno('ELIBBAD', `${interpreter} is not a dynamic linker`);
			return { script: wasm_entry, exe: filename, interpreter, module, syscalls: wali_syscalls, needs_descriptor: true };
		}

		const module = await compile(filename, program);
		if (is_linker(module)) return { script: wasm_entry, exe: filename, interpreter: filename, module, syscalls: wali_syscalls };

		const unknown = WebAssembly.Module.imports(module).find(({ module, kind }) => module != 'wali' || kind != 'function');
		if (unknown)
			throw withErrno('ENOEXEC', `${filename} imports ${unknown.kind} ${unknown.name} from ${unknown.module}, which WALI doesn't have`);

		const exported = new Set(WebAssembly.Module.exports(module).map(({ kind, name }) => `${kind} ${name}`));
		if (!exported.has('memory memory') || !exported.has('function _start')) throw withErrno('ENOEXEC', `${filename} is not a WALI program`);

		return {
			script: wasm_entry,
			exe: filename,
			interpreter: filename,
			module,
			syscalls: wali_syscalls,
		};
	},
} satisfies BinFmt;
