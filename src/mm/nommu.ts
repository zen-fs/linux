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
import { fput } from '../fs/file_table.js';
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

	/** What is mapped to devices, by address */
	protected readonly device_areas = new Map<number, { length: number; close: () => void }>();

	/** Let go of every device, i.e. `exit_mmap` */
	public release(): void {
		for (const { close } of this.device_areas.values()) close();
		this.device_areas.clear();
	}

	/** Copy everything for another process, i.e. `dup_mm`. What is mapped to a device is only a copy there. */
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

	/** Everything from a pointer on, without copying it. It is empty when the pointer is outside of the memory. */
	public view(pointer: number): Uint8Array {
		return this.at(Math.min(pointer >>> 0, this.byteLength));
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

			if (file instanceof DeviceHandle) return this.map_device(page_align(length), type, file, offset);

			// Nothing can make changes to a file show up in linear memory, or the other way around
			const can_copy = (file.inode.mode & S_IFMT) == S_IFREG && !(file.fs instanceof KernelFS);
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

	protected map_device(length: number, type: MapFlag, handle: DeviceHandle, offset: number): number {
		const { file } = handle;
		if (!file.ops.mmap) throw withErrno('ENODEV');

		const address = this.alloc(length).valueOf();
		const memory = this.range(address, length).fill(0);

		let closed: void | (() => void);
		try {
			closed = file.ops.mmap(file, { memory, offset, shared: type == MapFlag.Shared });
		} catch (error) {
			this.free(address);
			throw error;
		}

		// The device stays open for as long as it is mapped
		handle.ref();
		this.device_areas.set(address, {
			length,
			close() {
				closed?.();
				fput(handle);
			},
		});
		return address;
	}

	public munmap(address: number, length: number): void {
		if (address % pageSize || length <= 0) throw withErrno('EINVAL');

		const area = this.device_areas.get(address >>> 0);
		if (area && area.length != page_align(length)) throw withErrno('EINVAL');
		this.free(address >>> 0, page_align(length));
		this.device_areas.delete(address >>> 0);
		area?.close();
	}

	/** @returns where the mapping is now */
	public mremap(address: number, old_length: number, length: number, flags: number): number {
		const old_size = page_align(old_length);
		const size = page_align(length);
		if (address % pageSize || old_size <= 0 || size <= 0 || flags & MremapFlag.Fixed) throw withErrno('EINVAL');
		if (this.map[address >>> 0]?.size !== old_size || this.device_areas.has(address >>> 0)) throw withErrno('EINVAL');
		if (size > old_size && !(flags & MremapFlag.MayMove)) throw withErrno('ENOMEM');

		const moved = this.realloc(address >>> 0, size).valueOf();
		if (size > old_size) this.range(moved + old_size, size - old_size).fill(0);
		return moved;
	}
}
