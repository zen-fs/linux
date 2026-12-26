// SPDX-License-Identifier: LGPL-3.0-or-later
import { encodeUTF8 } from 'utilium';

export interface Call {
	/** The name of the import, which takes `i32`s and gives an `i64` */
	name: string;
	args: number[];
}

/**
 * Make a module that makes `calls` and then writes its memory to its standard output.
 * What each call returned is at the start of the memory, in order.
 * @param size how much memory to write, in bytes
 */
export function assemble(calls: Call[], data: Uint8Array, size: number): Uint8Array {
	const signed = (value: number): number[] => {
		const done = value >> 6 == 0 || value >> 6 == -1;
		return done ? [value & 0x7f] : [(value & 0x7f) | 0x80, ...signed(value >> 7)];
	};
	const unsigned = (value: number): number[] => (value < 128 ? [value] : [(value & 0x7f) | 0x80, ...unsigned(value >>> 7)]);
	const sized = (bytes: number[]): number[] => [...unsigned(bytes.length), ...bytes];
	const text = (value: string): number[] => sized([...encodeUTF8(value)]);
	const vector = (entries: number[][]): number[] => [...unsigned(entries.length), ...entries.flat()];
	const constant = (value: number): number[] => [0x41, ...signed(value | 0)];
	const section = (id: number, bytes: number[]): number[] => [id, ...sized(bytes)];

	const all = [...calls, { name: 'SYS_write', args: [1, 0, size] }];
	const types = all.map(({ args }) => [0x60, ...vector(args.map(() => [0x7f])), 1, 0x7e]);
	const code = all.flatMap(({ args }, i) => [
		...(i < calls.length ? constant(i * 8) : []),
		...args.flatMap(constant),
		...[0x10, ...unsigned(i)],
		...(i < calls.length ? [0x37, 3, 0] : [0x1a]),
	]);

	return new Uint8Array([
		...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
		...section(1, vector([...types, [0x60, 0, 0]])),
		...section(2, vector(all.map(({ name }, i) => [...text('wali'), ...text(name), 0, ...unsigned(i)]))),
		...section(3, [1, ...unsigned(types.length)]),
		...section(5, [1, 0, 1]),
		...section(
			7,
			vector([
				[...text('memory'), 2, 0],
				[...text('_start'), 0, ...unsigned(all.length)],
			])
		),
		...section(10, vector([sized([0, ...code, 0x0b])])),
		...section(11, vector([[0, ...constant(0), 0x0b, ...sized([...data])]])),
	]);
}
