// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import type { FileOperations, ProcessInit } from '@zenfs/linux';
import { create_thread, execve, Process, set_thread_factory } from '@zenfs/linux';
import { encodeUTF8 } from 'utilium';
import { readFile } from 'node:fs/promises';
import { register_device } from '../common.ts';

const default_factory = create_thread;

export interface Call {
	/** The name of the import, which gives an `i64` if it is a syscall and an `i32` if not */
	name: string;
	/** A `bigint` is an `i64` */
	args: (number | bigint)[];
}

/**
 * Make a module that makes `calls` and then writes its memory to its standard output.
 * What each call returned is at the start of the memory, in order.
 * @param size how much memory to write, in bytes
 */
export function assemble(calls: Call[], data: Uint8Array, size: number, shared: boolean = true): Uint8Array {
	const signed = (value: bigint): number[] => {
		const done = value >> 6n == 0n || value >> 6n == -1n;
		const low = Number(value & 0x7fn);
		return done ? [low] : [low | 0x80, ...signed(value >> 7n)];
	};
	const unsigned = (value: number): number[] => (value < 128 ? [value] : [(value & 0x7f) | 0x80, ...unsigned(value >>> 7)]);
	const sized = (bytes: number[]): number[] => [...unsigned(bytes.length), ...bytes];
	const text = (value: string): number[] => sized([...encodeUTF8(value)]);
	const vector = (entries: number[][]): number[] => [...unsigned(entries.length), ...entries.flat()];
	const constant = (value: number | bigint): number[] =>
		typeof value == 'bigint' ? [0x42, ...signed(value)] : [0x41, ...signed(BigInt(value | 0))];
	const section = (id: number, bytes: number[]): number[] => [id, ...sized(bytes)];

	const all = [...calls, { name: 'SYS_write', args: [1, 0, size] }];
	const is_syscall = (name: string): boolean => name.startsWith('SYS_');
	const types = all.map(({ name, args }) => [
		0x60,
		...vector(args.map(arg => [typeof arg == 'bigint' ? 0x7e : 0x7f])),
		1,
		is_syscall(name) ? 0x7e : 0x7f,
	]);
	const code = all.flatMap(({ name, args }, i) => [
		...(i < calls.length ? constant(i * 8) : []),
		...args.flatMap(constant),
		...[0x10, ...unsigned(i)],
		...(i >= calls.length ? [0x1a] : is_syscall(name) ? [0x37, 3, 0] : [0x36, 2, 0]),
	]);

	return new Uint8Array([
		...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
		...section(1, vector([...types, [0x60, 0, 0]])),
		...section(2, vector(all.map(({ name }, i) => [...text('wali'), ...text(name), 0, ...unsigned(i)]))),
		...section(3, [1, ...unsigned(types.length)]),
		...section(5, [1, shared ? 3 : 1, 1, 64]),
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

/** Get one of the programs that are next to this, without the extension */
export async function read_program(name: string): Promise<Uint8Array> {
	return new Uint8Array(await readFile(new URL(name + '.wasm', import.meta.url)));
}

let programs = 0;

/**
 * Start a program with a device that collects its output as its standard descriptors.
 * @param ops what else the device can do
 */
export async function start_program(
	program: Uint8Array,
	init: ProcessInit = {},
	ops: FileOperations = {}
): Promise<{ proc: Process; output: number[] }> {
	const output: number[] = [];
	const { path: console } = register_device(`wasm${programs++}`, { ...ops, write: (file, buffer) => void output.push(...buffer) });

	set_thread_factory(default_factory);
	fs.mkdirSync('/bin', { recursive: true });
	fs.writeFileSync('/bin/program', program, { mode: 0o755 });

	const proc = new Process({ console, ...init });
	await execve(proc, '/bin/program', init.argv, init.env);
	return { proc, output };
}

/** @returns what the program wrote */
export async function run_program(program: Uint8Array, init?: ProcessInit, ops?: FileOperations): Promise<Uint8Array> {
	const { proc, output } = await start_program(program, init, ops);
	const code = await proc.exited;
	if (code) throw new Error(`The program exited with ${code}`);
	return new Uint8Array(output);
}
