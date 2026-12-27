// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Classic BPF, which decides what sockets get to receive.
 * @see `<linux>/include/uapi/linux/filter.h` and `<linux>/include/uapi/linux/bpf_common.h`
 */
import { struct, types as t } from 'memium';

/** `struct sock_filter` */
export class Instruction extends struct('sock_filter', {
	code: t.uint16,
	/** How many instructions to skip when a jump is taken, and when it isn't */
	jt: t.uint8,
	jf: t.uint8,
	k: t.uint32,
}) {}

/** The most instructions that a filter can have, i.e. `BPF_MAXINSNS` */
export const max_instructions = 4096;

/** How many words of memory a filter has, i.e. `BPF_MEMWORDS` */
export const memory_words = 16;

/** What an instruction does, i.e. `BPF_CLASS` */
export enum InstructionClass {
	Load = 0x00,
	LoadIndex = 0x01,
	Store = 0x02,
	StoreIndex = 0x03,
	Arithmetic = 0x04,
	Jump = 0x05,
	Return = 0x06,
	Miscellaneous = 0x07,
}

/** How much to load, i.e. `BPF_SIZE` */
export enum LoadSize {
	Word = 0x00,
	Half = 0x08,
	Byte = 0x10,
}

/** Where to load from, i.e. `BPF_MODE` */
export enum LoadMode {
	Immediate = 0x00,
	Absolute = 0x20,
	Indirect = 0x40,
	Memory = 0x60,
	Length = 0x80,
	/** The length of an IP header */
	HeaderLength = 0xa0,
}

/** `BPF_OP` of `InstructionClass.Arithmetic` */
export enum ArithmeticOperation {
	Add = 0x00,
	Subtract = 0x10,
	Multiply = 0x20,
	Divide = 0x30,
	Or = 0x40,
	And = 0x50,
	ShiftLeft = 0x60,
	ShiftRight = 0x70,
	Negate = 0x80,
	Modulo = 0x90,
	Xor = 0xa0,
}

/** `BPF_OP` of `InstructionClass.Jump` */
export enum JumpOperation {
	Always = 0x00,
	Equal = 0x10,
	Greater = 0x20,
	GreaterOrEqual = 0x30,
	AnySet = 0x40,
}

/** Whether the operand is the index register instead of `k`, i.e. `BPF_X` */
export const from_index = 0x08;

/** Whether to return the accumulator instead of `k`, i.e. `BPF_A` */
export const from_accumulator = 0x10;

/** Whether to copy the index register to the accumulator instead of the other way around, i.e. `BPF_TXA` */
export const index_to_accumulator = 0x80;
