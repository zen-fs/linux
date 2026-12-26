// SPDX-License-Identifier: LGPL-3.0-or-later
import type { GpuArrayRef, GpuStringRef } from '@zenfs/linux/uapi/webgpu_drm';
import { withErrno } from 'kerium';
import { decodeUTF8 } from 'utilium';

export type StructType<T> = { new (buffer: ArrayBufferLike, offset: number): T; readonly size: number };

/**
 * Read a structure that the program can have another version of. What the program doesn't know about is zero.
 * @throws E2BIG when it uses something that isn't known here, i.e. `copy_struct_from_user`
 * @throws EINVAL when it isn't all there, or its padding isn't empty
 */
export function read_struct<T extends object>(Struct: StructType<T>, bytes: Uint8Array, offset: number, size: number): T {
	if (offset + size > bytes.byteLength) throw withErrno('EINVAL');

	const known = new Uint8Array(Struct.size);
	known.set(bytes.subarray(offset, offset + Math.min(size, Struct.size)));
	if (bytes.subarray(offset + Struct.size, offset + size).some(byte => byte)) throw withErrno('E2BIG');

	const value = new Struct(known.buffer, 0);
	if ((value as { pad?: number }).pad) throw withErrno('EINVAL');
	return value;
}

export function read_array<T extends object>(
	Struct: StructType<T>,
	bytes: Uint8Array,
	{ offset, count, stride }: Pick<GpuArrayRef, 'offset' | 'count' | 'stride'>
): T[] {
	if (!count) return [];
	if (!stride || offset + count * stride > bytes.byteLength) throw withErrno('EINVAL');
	return Array.from({ length: count }, (_, i) => read_struct(Struct, bytes, offset + i * stride, stride));
}

/** Read an array of numbers with 32 bits each */
export function read_numbers(bytes: Uint8Array, { offset, count, stride }: GpuArrayRef): number[] {
	if (!count) return [];
	if (stride != 4 || offset + count * 4 > bytes.byteLength) throw withErrno('EINVAL');
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return Array.from({ length: count }, (_, i) => view.getUint32(offset + i * 4, true));
}

export function read_string(bytes: Uint8Array, { offset, length }: GpuStringRef): string {
	if (offset + length > bytes.byteLength) throw withErrno('EINVAL');
	return decodeUTF8(bytes.subarray(offset, offset + length));
}

/** @throws EINVAL when there is no such buffer or offset, since the web can't have numbers that big */
export function number_of(value: bigint): number {
	if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw withErrno('EINVAL');
	return Number(value);
}

export function check_flags(flags: number, allowed: number): void {
	if (flags & ~allowed) throw withErrno('EINVAL');
}

/**
 * The name that WebGPU has for a constant.
 * @returns nothing for 0, which is the default
 */
export function name_of<Name extends string>(names: Record<Name, number>, value: number): Name | undefined {
	if (!value) return;
	const name = (names as unknown as Record<number, Name | undefined>)[value];
	if (!name) throw withErrno('EINVAL');
	return name;
}

/** {@link name_of}, for what doesn't have a default */
export function required_name<Name extends string>(names: Record<Name, number>, value: number): Name {
	const name = name_of(names, value);
	if (!name) throw withErrno('EINVAL');
	return name;
}
