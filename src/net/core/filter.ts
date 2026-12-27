// SPDX-License-Identifier: LGPL-3.0-or-later
/** Programs that decide what sockets receive. @see `<linux>/net/core/filter.c` */
import {
	ArithmeticOperation,
	from_accumulator,
	from_index,
	index_to_accumulator,
	Instruction,
	InstructionClass,
	JumpOperation,
	LoadMode,
	LoadSize,
	max_instructions,
	memory_words,
} from '@zenfs/linux/uapi/filter';
import { withErrno } from 'kerium';

export type Filter = readonly Readonly<Pick<Instruction, 'code' | 'jt' | 'jf' | 'k'>>[];

const class_of = (code: number): InstructionClass => code & 0x07;
const size_of = (code: number): LoadSize => code & 0x18;
const mode_of = (code: number): LoadMode => code & 0xe0;
const operation_of = (code: number): number => code & 0xf0;

const loads: Record<number, readonly LoadMode[]> = {
	[InstructionClass.Load]: [LoadMode.Immediate, LoadMode.Absolute, LoadMode.Indirect, LoadMode.Memory, LoadMode.Length],
	[InstructionClass.LoadIndex]: [LoadMode.Immediate, LoadMode.Memory, LoadMode.Length, LoadMode.HeaderLength],
};

/** i.e. `chk_code_allowed` */
function is_allowed(code: number): boolean {
	const mode = mode_of(code);
	switch (class_of(code)) {
		case InstructionClass.Load:
		case InstructionClass.LoadIndex:
			if (!loads[class_of(code)].includes(mode)) return false;
			if (mode == LoadMode.HeaderLength) return size_of(code) == LoadSize.Byte;
			return mode == LoadMode.Absolute || mode == LoadMode.Indirect ? size_of(code) in LoadSize : size_of(code) == LoadSize.Word;
		case InstructionClass.Store:
		case InstructionClass.StoreIndex:
			return code < 0x08;
		case InstructionClass.Arithmetic:
			return operation_of(code) in ArithmeticOperation;
		case InstructionClass.Jump:
			return operation_of(code) in JumpOperation;
		case InstructionClass.Return:
			return !(code & ~(0x07 | from_accumulator));
		case InstructionClass.Miscellaneous:
			return !(code & ~(0x07 | index_to_accumulator));
	}
}

/**
 * Read a program and make sure that it can run, i.e. `bpf_check_classic`.
 * @param bytes the instructions
 */
export function read_filter(bytes: Uint8Array): Filter {
	const count = bytes.byteLength / Instruction.size;
	if (!count || count > max_instructions || !Number.isInteger(count)) throw withErrno('EINVAL');

	const { buffer } = bytes.slice();
	const filter = Array.from({ length: count }, (_, i) => {
		const { code, jt, jf, k } = new Instruction(buffer, i * Instruction.size);
		return { code, jt, jf, k };
	});

	for (const [i, { code, jt, jf, k }] of filter.entries()) {
		if (code > 0xff || !is_allowed(code)) throw withErrno('EINVAL');

		const type = class_of(code);
		const uses_memory =
			type == InstructionClass.Store ||
			type == InstructionClass.StoreIndex ||
			((type == InstructionClass.Load || type == InstructionClass.LoadIndex) && mode_of(code) == LoadMode.Memory);
		if (uses_memory && k >= memory_words) throw withErrno('EINVAL');

		if (type == InstructionClass.Arithmetic && !(code & from_index)) {
			const operation: ArithmeticOperation = operation_of(code);
			if (!k && (operation == ArithmeticOperation.Divide || operation == ArithmeticOperation.Modulo)) throw withErrno('EINVAL');
			if (k >= 32 && (operation == ArithmeticOperation.ShiftLeft || operation == ArithmeticOperation.ShiftRight)) throw withErrno('EINVAL');
		}

		if (type != InstructionClass.Jump) continue;
		const farthest = (operation_of(code) as JumpOperation) == JumpOperation.Always ? k : Math.max(jt, jf);
		if (i + 1 + farthest >= count) throw withErrno('EINVAL');
	}

	if (class_of(filter[count - 1].code) != InstructionClass.Return) throw withErrno('EINVAL');
	return filter;
}

function calculate(operation: ArithmeticOperation, left: number, right: number): number {
	switch (operation) {
		case ArithmeticOperation.Add:
			return left + right;
		case ArithmeticOperation.Subtract:
			return left - right;
		case ArithmeticOperation.Multiply:
			return Math.imul(left, right);
		case ArithmeticOperation.Divide:
			return Math.floor(left / right);
		case ArithmeticOperation.Or:
			return left | right;
		case ArithmeticOperation.And:
			return left & right;
		case ArithmeticOperation.ShiftLeft:
			return left << right;
		case ArithmeticOperation.ShiftRight:
			return left >>> right;
		case ArithmeticOperation.Negate:
			return -left;
		case ArithmeticOperation.Modulo:
			return left % right;
		case ArithmeticOperation.Xor:
			return left ^ right;
	}
}

function is_taken(operation: JumpOperation, left: number, right: number): boolean {
	switch (operation) {
		case JumpOperation.Always:
			return true;
		case JumpOperation.Equal:
			return left == right;
		case JumpOperation.Greater:
			return left > right;
		case JumpOperation.GreaterOrEqual:
			return left >= right;
		case JumpOperation.AnySet:
			return !!(left & right);
	}
}

/**
 * Run a filter for a packet.
 * @returns how many bytes of the packet to keep, which is 0 for one that isn't wanted
 */
export function run_filter(filter: Filter, packet: Uint8Array): number {
	const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
	const memory = new Uint32Array(memory_words);
	let accumulator = 0;
	let index = 0;

	const read = (offset: number, size: LoadSize): number => {
		if (size == LoadSize.Word) return view.getUint32(offset);
		return size == LoadSize.Half ? view.getUint16(offset) : view.getUint8(offset);
	};

	const load = (code: number, k: number): number => {
		switch (mode_of(code)) {
			case LoadMode.Immediate:
				return k;
			case LoadMode.Absolute:
				return read(k, size_of(code));
			case LoadMode.Indirect:
				return read((index + k) >>> 0, size_of(code));
			case LoadMode.Memory:
				return memory[k];
			case LoadMode.Length:
				return packet.byteLength;
			case LoadMode.HeaderLength:
				return (read(k, LoadSize.Byte) & 0xf) * 4;
		}
	};

	try {
		for (let i = 0; ; i++) {
			const { code, jt, jf, k } = filter[i];
			const operand = code & from_index ? index : k;

			switch (class_of(code)) {
				case InstructionClass.Load:
					accumulator = load(code, k);
					break;
				case InstructionClass.LoadIndex:
					index = load(code, k);
					break;
				case InstructionClass.Store:
					memory[k] = accumulator;
					break;
				case InstructionClass.StoreIndex:
					memory[k] = index;
					break;
				case InstructionClass.Arithmetic: {
					const operation: ArithmeticOperation = operation_of(code);
					if (!operand && (operation == ArithmeticOperation.Divide || operation == ArithmeticOperation.Modulo)) return 0;
					accumulator = calculate(operation, accumulator, operand) >>> 0;
					break;
				}
				case InstructionClass.Jump: {
					const operation: JumpOperation = operation_of(code);
					if (operation == JumpOperation.Always) i += k;
					else i += is_taken(operation, accumulator, operand) ? jt : jf;
					break;
				}
				case InstructionClass.Return:
					return code & from_accumulator ? accumulator : k;
				case InstructionClass.Miscellaneous:
					if (code & index_to_accumulator) accumulator = index;
					else index = accumulator;
			}
		}
	} catch (error) {
		// Loading what is past the end of the packet
		if (error instanceof RangeError) return 0;
		throw error;
	}
}
