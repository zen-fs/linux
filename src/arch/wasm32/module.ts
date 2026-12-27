// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Getting at the parts of a program that it doesn't export.
 * @see https://webassembly.github.io/spec/core/binary/modules.html
 */
import { exported_global, exported_table } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import { decodeUTF8, encodeUTF8 } from 'utilium';

enum SectionId {
	Custom = 0,
	Import = 2,
	Table = 4,
	Global = 6,
	Export = 7,
}

enum ExternKind {
	Function = 0,
	Table = 1,
	Memory = 2,
	Global = 3,
	Tag = 4,
}

/** The type of 128-bit vectors, which JavaScript can't have */
const v128 = 0x7b;

class Reader {
	public constructor(
		protected readonly bytes: Uint8Array,
		public offset: number = 0
	) {}

	public get done(): boolean {
		return this.offset >= this.bytes.byteLength;
	}

	public byte(): number {
		if (this.done) throw withErrno('ENOEXEC');
		return this.bytes[this.offset++];
	}

	/** Read a LEB128, which can only be negative if it doesn't matter what it is */
	public integer(): number {
		let value = 0;
		for (let scale = 1; ; scale *= 128) {
			const byte = this.byte();
			value += (byte & 0x7f) * scale;
			if (byte < 128) return value;
		}
	}

	public get rest(): Uint8Array {
		return this.bytes.subarray(this.offset);
	}

	public take(length: number): Uint8Array {
		if (this.offset + length > this.bytes.byteLength) throw withErrno('ENOEXEC');
		return this.bytes.subarray(this.offset, (this.offset += length));
	}

	public limits(): void {
		const flags = this.byte();
		this.integer();
		if (flags & 1) this.integer();
	}

	/** @returns the first byte of it */
	public value_type(): number {
		const type = this.byte();
		// Only `(ref ht)` and `(ref null ht)` have more to them
		if (type == 0x63 || type == 0x64) this.integer();
		return type;
	}

	public constant_expression(): void {
		while (true) {
			switch (this.byte()) {
				case 0x0b:
					return;
				case 0x23: // global.get
				case 0x41: // i32.const
				case 0x42: // i64.const
				case 0xd0: // ref.null
				case 0xd2: // ref.func
					this.integer();
					break;
				case 0x43: // f32.const
					this.take(4);
					break;
				case 0x44: // f64.const
					this.take(8);
					break;
				case 0xfd: // v128.const
					this.integer();
					this.take(16);
					break;
				// The only others are arithmetic, which don't have anything after them
			}
		}
	}
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const whole = new Uint8Array(parts.reduce((total, { byteLength }) => total + byteLength, 0));
	let offset = 0;
	for (const part of parts) {
		whole.set(part, offset);
		offset += part.byteLength;
	}
	return whole;
}

function unsigned(value: number): number[] {
	return value < 128 ? [value] : [(value & 0x7f) | 0x80, ...unsigned(Math.floor(value / 128))];
}

/** How many globals and tables come from imports, which are numbered before the others */
function count_imports(section: Reader): { globals: number; tables: number } {
	const imported = { globals: 0, tables: 0 };

	for (let count = section.integer(); count; count--) {
		section.take(section.integer());
		section.take(section.integer());

		const kind: ExternKind = section.byte();
		switch (kind) {
			case ExternKind.Function:
				section.integer();
				break;
			case ExternKind.Table:
				section.value_type();
				section.limits();
				imported.tables++;
				break;
			case ExternKind.Memory:
				section.limits();
				break;
			case ExternKind.Global:
				section.value_type();
				section.byte();
				imported.globals++;
				break;
			case ExternKind.Tag:
				section.byte();
				section.integer();
				break;
			default:
				throw withErrno('ENOEXEC');
		}
	}

	return imported;
}

/**
 * Export everything about a program that signals and `fork` need: its variable globals and its table of functions.
 * These are named with {@link exported_global} and {@link exported_table}.
 */
export function export_state(program: Uint8Array): Uint8Array<ArrayBuffer> {
	const reader = new Reader(program, 8);
	const added: Uint8Array[] = [];
	let imported = { globals: 0, tables: 0 };
	let has_table = false;

	const add = (name: string, kind: ExternKind, index: number): void => {
		const encoded = encodeUTF8(name);
		added.push(Uint8Array.of(...unsigned(encoded.byteLength), ...encoded, kind, ...unsigned(index)));
	};

	while (!reader.done) {
		const start = reader.offset;
		const id: SectionId = reader.byte();
		const contents = reader.take(reader.integer());
		const section = new Reader(contents);

		switch (id) {
			case SectionId.Import:
				imported = count_imports(section);
				has_table = !!imported.tables;
				break;
			case SectionId.Table:
				has_table ||= !!section.integer();
				break;
			case SectionId.Global: {
				const count = section.integer();
				for (let i = 0; i < count; i++) {
					const type = section.value_type();
					const is_variable = section.byte();
					section.constant_expression();
					if (is_variable && type != v128) add(exported_global + i, ExternKind.Global, imported.globals + i);
				}
				break;
			}
			case SectionId.Export: {
				if (has_table) add(exported_table, ExternKind.Table, 0);
				const count = Uint8Array.from(unsigned(section.integer() + added.length));
				const exports = concat([count, contents.subarray(section.offset), ...added]);
				const header = Uint8Array.of(SectionId.Export, ...unsigned(exports.byteLength));
				return concat([program.subarray(0, start), header, exports, program.subarray(reader.offset)]);
			}
		}
	}

	// Modules that a dynamic linker makes don't always have exports
	return program.slice();
}

/** Where the dynamic linker of a program is, like `PT_INTERP` */
export function interpreter_of(program: Uint8Array): string | undefined {
	const reader = new Reader(program, 8);
	while (!reader.done) {
		const id: SectionId = reader.byte();
		const section = new Reader(reader.take(reader.integer()));
		if (id == SectionId.Custom && decodeUTF8(section.take(section.integer())) == 'interp') return decodeUTF8(section.rest);
	}
}

/** How much room a module needs, in bytes for memory and in functions for the table */
export interface ModuleLayout {
	memory_size: number;
	memory_alignment: number;
	table_size: number;
	table_alignment: number;
}

/** The part of `dylink.0` with a {@link ModuleLayout} */
const memory_info = 1;

/** @throws ENOEXEC when the module isn't made to be anywhere in memory */
export function layout_of(module: WebAssembly.Module): ModuleLayout {
	const [contents] = WebAssembly.Module.customSections(module, 'dylink.0');
	if (!contents) throw withErrno('ENOEXEC');

	const reader = new Reader(new Uint8Array(contents));
	while (!reader.done) {
		const id = reader.byte();
		const part = new Reader(reader.take(reader.integer()));
		if (id != memory_info) continue;
		return {
			memory_size: part.integer(),
			memory_alignment: 2 ** part.integer(),
			table_size: part.integer(),
			table_alignment: 2 ** part.integer(),
		};
	}
	throw withErrno('ENOEXEC');
}
