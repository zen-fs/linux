// SPDX-License-Identifier: LGPL-3.0-or-later
import { O_RDWR } from '@zenfs/core/constants';
import type { Process, ProcessInit } from '@zenfs/linux';
import { dispatch } from '@zenfs/linux';
import { wasm32_syscalls } from '@zenfs/linux/arch/wasm32/syscalls';
import { ProcessMemory } from '@zenfs/linux/mm/nommu';
import { MapFlag } from '@zenfs/linux/uapi/abi';
import type { StructValue } from '@zenfs/linux/uapi/ioctl';
import { Errno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { make_process } from '../common.ts';

type StructType<T> = { new (buffer: ArrayBufferLike, offset: number): T; readonly size: number };

/** A program with memory that passes pointers into it, which runs in the test instead of on a thread */
export class Program {
	readonly proc: Process;
	readonly memory: ProcessMemory;

	/** Where the memory that isn't used starts */
	protected end: number = 8;

	constructor(init?: ProcessInit) {
		this.proc = make_process(init);
		this.memory = new ProcessMemory(new WebAssembly.Memory({ initial: 4, maximum: 256, shared: true }));
		this.proc.mm = this.memory;
	}

	call(name: string, ...args: number[]): Promise<number> {
		return dispatch(this.proc, name, args, wasm32_syscalls);
	}

	/** Put something in memory @returns where it is */
	put(data: ArrayBufferView | number): number {
		const address = this.end;
		const bytes = typeof data == 'number' ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		this.memory.write(address, bytes);
		this.end += Math.ceil(bytes.byteLength / 8) * 8;
		return address;
	}

	/** @returns the descriptor */
	async open(path: string, flags: number = O_RDWR): Promise<number> {
		return await this.call('SYS_open', this.put(encodeUTF8(path + '\0')), flags, 0);
	}

	/** Make an ioctl with a structure @returns what it returned, and the structure after it */
	async try_ioctl<T extends object>(
		fd: number,
		command: number,
		Struct: StructType<T>,
		fields: Partial<StructValue<T>> = {}
	): Promise<{ result: number; value: T }> {
		const before = this.end;
		const address = this.put(Struct.size);
		const value = this.memory.struct(Struct, address);
		Object.assign(value, fields);
		const result = await this.call('SYS_ioctl', fd, command, address);
		const answer = new Struct(this.memory.read(address, Struct.size).buffer, 0);
		this.end = before;
		return { result, value: answer };
	}

	/** {@link try_ioctl}, for one that has to work */
	async ioctl<T extends object>(fd: number, command: number, Struct: StructType<T>, fields?: Partial<StructValue<T>>): Promise<T> {
		const { result, value } = await this.try_ioctl(fd, command, Struct, fields);
		assert.equal(result, 0, `The ioctl failed with ${Errno[-result]}`);
		return value;
	}

	/** Map part of a device @returns where it is */
	map(fd: number, length: number, offset: bigint, flags: number = MapFlag.Shared): Promise<number> {
		return this.call('SYS_mmap', 0, length, 3, flags, fd, Number(offset));
	}

	poll(fd: number, events: number, timeout: number): Promise<number> {
		const address = this.put(8);
		new Int32Array(this.memory.range(address, 8).buffer, address, 1)[0] = fd;
		new Uint16Array(this.memory.range(address, 8).buffer, address + 4, 1)[0] = events;
		return this.call('SYS_poll', address, 1, timeout);
	}
}
