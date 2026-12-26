// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The memory of processes that have linear memory, which there is no MMU for.
 * @see `<linux>/mm/nommu.c`
 */
import { O_WRONLY, S_IFMT, S_IFREG } from '@zenfs/core/constants';
import type { Handle } from '@zenfs/core/vfs/file';
import { MapFlag, MremapFlag } from '@zenfs/linux/uapi/abi';
import type { GuestMemory } from '@zenfs/linux/uapi/ioctl';
import { withErrno } from 'kerium';
import type { GrowableMemory, Section } from 'memium/memory';
import { WebAssemblyMemory } from 'memium/memory';
import { decodeUTF8 } from 'utilium';
import { DeviceHandle } from '../fs/file.js';
import { KernelFS } from '../fs/kernfs.js';

/** In bytes. This is what programs are compiled for, and isn't the size of a WebAssembly page. */
export const pageSize = 4096;

function page_align(length: number): number {
	return Math.ceil(length / pageSize) * pageSize;
}

/** The memory of a process, like `struct mm_struct`. Pointers can be negative, since WebAssembly passes them as `i32`s. */
export class ProcessMemory extends WebAssemblyMemory implements GuestMemory {
	/** @param sections what is mapped already, for a copy of the memory of another process */
	public constructor(memory: GrowableMemory, sections: Section[] = []) {
		super(memory);
		this.map = sections;
	}

	/** Copy everything for another process, i.e. `dup_mm` */
	public duplicate(): { memory: SharedArrayBuffer; sections: Section[] } {
		const memory = new SharedArrayBuffer(this.byteLength);
		new Uint8Array(memory).set(new Uint8Array(this.buffer));
		return { memory, sections: structuredClone(this.map) };
	}

	/**
	 * The memory at a pointer, without copying it, i.e. what `access_ok` allows.
	 * @throws EFAULT when any of it is outside of the memory
	 */
	public range(pointer: number, length: number): Uint8Array {
		const bytes = this.at(pointer >>> 0);
		if (length < 0 || length > bytes.byteLength) throw withErrno('EFAULT');
		return bytes.subarray(0, length);
	}

	/** Copy out of the memory, i.e. `copy_from_user` */
	public read(pointer: number, length: number): Uint8Array {
		return this.range(pointer, length).slice();
	}

	/** Copy into the memory, i.e. `copy_to_user` */
	public write(pointer: number, data: Uint8Array): void {
		this.range(pointer, data.byteLength).set(data);
	}

	/** Copy a NUL-terminated string out of the memory, i.e. `strncpy_from_user` */
	public read_string(pointer: number): string {
		if (!pointer) throw withErrno('EFAULT');
		const bytes = this.at(pointer >>> 0);
		const end = bytes.indexOf(0);
		if (end < 0) throw withErrno('EFAULT');
		return decodeUTF8(bytes.slice(0, end));
	}

	/** A structure in the memory, which changes along with it */
	public struct<T>(Struct: { new (buffer: ArrayBufferLike, offset: number): T; readonly size: number }, pointer: number): T {
		const { buffer, byteOffset } = this.range(pointer, Struct.size);
		return new Struct(buffer, byteOffset);
	}

	/**
	 * Map memory, with a copy of part of a file in it if there is one.
	 * @returns where it is, which isn't up to the caller
	 */
	public mmap(length: number, flags: number, file?: Handle, offset: number = 0): number {
		const type: MapFlag = flags & (MapFlag.Shared | MapFlag.Private);
		if (length <= 0 || offset % pageSize || flags & MapFlag.Fixed) throw withErrno('EINVAL');
		if (type != MapFlag.Shared && type != MapFlag.Private) throw withErrno('EINVAL');

		if (file) {
			if (file.flag & O_WRONLY) throw withErrno('EACCES');

			// Nothing can make changes to a file show up in linear memory, or the other way around
			const can_copy = (file.inode.mode & S_IFMT) == S_IFREG && !(file instanceof DeviceHandle) && !(file.fs instanceof KernelFS);
			if (type == MapFlag.Shared || !can_copy) throw withErrno('ENODEV');
		}

		const address = this.alloc(page_align(length)).valueOf();

		try {
			const memory = this.range(address, page_align(length)).fill(0);
			if (file) file.readSync(memory, 0, Math.min(length, Math.max(0, file.inode.size - offset)), offset);
		} catch (error) {
			this.free(address);
			throw error;
		}

		return address;
	}

	public munmap(address: number, length: number): void {
		if (address % pageSize || length <= 0) throw withErrno('EINVAL');
		this.free(address >>> 0, page_align(length));
	}

	/** @returns where the mapping is now */
	public mremap(address: number, old_length: number, length: number, flags: number): number {
		const old_size = page_align(old_length);
		const size = page_align(length);
		if (address % pageSize || old_size <= 0 || size <= 0 || flags & MremapFlag.Fixed) throw withErrno('EINVAL');
		if (this.map[address >>> 0]?.size !== old_size) throw withErrno('EINVAL');
		if (size > old_size && !(flags & MremapFlag.MayMove)) throw withErrno('ENOMEM');

		const moved = this.realloc(address >>> 0, size).valueOf();
		if (size > old_size) this.range(moved + old_size, size - old_size).fill(0);
		return moved;
	}
}
