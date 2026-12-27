// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What a program that uses shared libraries runs on.
 * The dynamic linker decides what modules get for their imports, so all this does is instantiate them.
 * @see https://github.com/WebAssembly/tool-conventions/blob/main/DynamicLinking.md
 */
import type { LoadedModule } from '@zenfs/linux/uapi/abi';
import { Auxiliary, exported_global, ImportSource, ImportValue } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import { wasmPageSize } from 'memium/memory';
import { export_state, layout_of } from './module.js';

/** How much memory there can be in WebAssembly pages, which modules have to agree on */
const maximum_pages = 32768;

/** In bytes. This is what programs are linked with when they don't use shared libraries. */
const stack_size = 1024 * 1024;

/** In bytes, for the auxiliary vector */
const vector_size = 64;

/** Nothing is in the first page, so that using a null pointer or too much of the stack doesn't change anything */
const stack_end = wasmPageSize + stack_size;

const align = (value: number, alignment: number): number => Math.ceil(value / alignment) * alignment;

const variable = (value: number): WebAssembly.Global<'i32'> => new WebAssembly.Global({ value: 'i32', mutable: true }, value);

/** The modules of a program, which have the same memory, table and stack */
export class LinkedModules {
	public readonly memory: WebAssembly.Memory;
	public readonly table: WebAssembly.Table;

	/** Every variable that `fork` and `longjmp` have to restore, the stack pointer first */
	public readonly globals: WebAssembly.Global[] = [variable(stack_end - vector_size)];

	/** What was instantiated in order, starting with the dynamic linker */
	public readonly loaded: LoadedModule[] = [];

	protected readonly instances: { exports: WebAssembly.Exports; names: string[] }[] = [];

	/** What modules can import from `env` that isn't up to the dynamic linker */
	protected readonly environment: WebAssembly.ModuleImports;

	/**
	 * @param linker the dynamic linker
	 * @param program_import gets what modules import from `wali`
	 * @param copied the memory of the process that this one is a copy of
	 */
	public constructor(
		linker: WebAssembly.Module,
		protected readonly program_import: (name: string) => WebAssembly.ImportValue,
		copied?: { memory: SharedArrayBuffer; modules: LoadedModule[] }
	) {
		const layout = layout_of(linker);
		const memory_base = align(stack_end, layout.memory_alignment);
		const table_base = align(1, layout.table_alignment);

		const size = copied?.memory.byteLength ?? memory_base + layout.memory_size;
		this.memory = new WebAssembly.Memory({ initial: Math.ceil(size / wasmPageSize), maximum: maximum_pages, shared: true });
		this.table = new WebAssembly.Table({ element: 'anyfunc', initial: table_base + layout.table_size });

		this.environment = {
			memory: this.memory,
			__indirect_function_table: this.table,
			__stack_pointer: this.globals[0],
			__asyncify_state: variable(0),
			__asyncify_data: variable(0),
		};

		if (copied) {
			// Modules don't initialize memory that already is
			new Uint8Array(this.memory.buffer).set(new Uint8Array(copied.memory));
			for (const { module, values } of copied.modules) this.instantiate(module, values);
			return;
		}

		const bases: Record<string, number> = { __memory_base: memory_base, __table_base: table_base };
		const imports = WebAssembly.Module.imports(linker);
		const values = new Uint8Array(imports.length * ImportValue.size);
		for (const [i, { module, name }] of imports.entries()) {
			if (module != 'env' || !(name in bases)) continue;
			Object.assign(new ImportValue(values.buffer, i * ImportValue.size), { source: ImportSource.Constant, value: bases[name] });
		}
		this.instantiate(linker, values);
		(this.linker.__wasm_apply_data_relocs as (() => void) | undefined)?.();
	}

	/** What the dynamic linker exports */
	public get linker(): WebAssembly.Exports {
		return this.instances[0].exports;
	}

	/** Start the dynamic linker @param descriptor the program, if there is one other than the dynamic linker */
	public start(descriptor?: number): void {
		const vector = stack_end - vector_size;
		const entries = [[Auxiliary.PageSize, 4096], ...(descriptor === undefined ? [] : [[Auxiliary.Program, descriptor]]), [Auxiliary.End, 0]];
		new Uint32Array(this.memory.buffer, vector).set(entries.flat());
		(this.linker._start as (vector: number) => void)(vector);
	}

	/**
	 * Instantiate a module that is in memory, i.e. `__dl_load`.
	 * @param values an array of `ImportValue`, one for each import
	 * @returns the number of the instance
	 */
	public load(pointer: number, length: number, values: number, count: number): number {
		const memory = new Uint8Array(this.memory.buffer);
		const module = new WebAssembly.Module(export_state(memory.slice(pointer, pointer + length)));
		return this.instantiate(module, memory.slice(values, values + count * ImportValue.size));
	}

	/** @returns the number of the instance, which start at 1 */
	protected instantiate(module: WebAssembly.Module, values: Uint8Array): number {
		const imports: WebAssembly.Imports = {};
		const descriptors = WebAssembly.Module.imports(module);
		if (values.byteLength != descriptors.length * ImportValue.size) throw withErrno('EINVAL');

		for (const [i, { module: from, name }] of descriptors.entries())
			(imports[from] ??= {})[name] = this.value_of(from, name, new ImportValue(values.buffer, i * ImportValue.size));

		const { exports } = new WebAssembly.Instance(module, imports);
		const names = WebAssembly.Module.exports(module).map(({ name }) => name);
		for (const name of names) if (name.startsWith(exported_global)) this.globals.push(exports[name] as WebAssembly.Global);

		this.loaded.push({ module, values });
		return this.instances.push({ exports, names });
	}

	protected value_of(from: string, name: string, { source, value, instance }: ImportValue): WebAssembly.ImportValue {
		switch (source) {
			case ImportSource.Host:
				return from == 'wali' ? this.program_import(name) : this.environment[name];
			case ImportSource.Instance: {
				const { exports, names } = this.instances[instance - 1];
				return exports[names[value]];
			}
			case ImportSource.Constant:
			case ImportSource.Variable:
				return new WebAssembly.Global({ value: 'i32', mutable: source == ImportSource.Variable }, value);
		}
	}
}
