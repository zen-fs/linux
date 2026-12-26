// SPDX-License-Identifier: LGPL-3.0-or-later
// How a program encodes what the `webgpu` driver takes.
import * as uapi from '@zenfs/linux/uapi/webgpu_drm';
import { encodeUTF8 } from 'utilium';

type StructType = { new (buffer: ArrayBufferLike, offset: number): object; readonly size: number };

/** An array or string that a structure refers to */
type Reference = { text: string } | { numbers: number[] } | { list: Fields[]; Struct: StructType };

export type Fields = Record<string, unknown>;

export const text = (value: string): Reference => ({ text: value });
export const numbers = (...value: number[]): Reference => ({ numbers: value });
export const list = (Struct: StructType, ...value: Fields[]): Reference => ({ list: value, Struct });

/** @returns a structure with everything it refers to after it */
export function encode(Struct: StructType, fields: Fields): Uint8Array {
	const parts: { offset: number; bytes: Uint8Array }[] = [];
	let end = 0;

	const place = (size: number): { offset: number; bytes: Uint8Array } => {
		const part = { offset: end, bytes: new Uint8Array(size) };
		parts.push(part);
		end += Math.ceil(size / 8) * 8;
		return part;
	};

	const refer = (reference: Reference): Fields => {
		if ('text' in reference) {
			const encoded = encodeUTF8(reference.text);
			const { offset, bytes } = place(encoded.byteLength);
			bytes.set(encoded);
			return { offset, length: encoded.byteLength };
		}
		if ('numbers' in reference) {
			const { numbers } = reference;
			const { offset, bytes } = place(numbers.length * 4);
			new Uint32Array(bytes.buffer).set(numbers);
			return { offset, count: numbers.length, stride: 4 };
		}
		const { list, Struct } = reference;
		const { offset, bytes } = place(list.length * Struct.size);
		for (const [i, item] of list.entries()) fill(new Struct(bytes.buffer, i * Struct.size), item);
		return { offset, count: list.length, stride: Struct.size };
	};

	const fill = (struct: object, values: Fields): void => {
		for (const [name, value] of Object.entries(values)) {
			const target = struct as Fields;
			if (typeof value != 'object' || value === null) target[name] = value;
			else if (Array.isArray(value)) (target[name] as Float64Array).set(value as number[]);
			else
				fill(
					target[name] as object,
					'text' in value || 'numbers' in value || 'list' in value ? refer(value as Reference) : (value as Fields)
				);
		}
	};

	fill(new Struct(place(Struct.size).bytes.buffer, 0), fields);

	const encoded = new Uint8Array(end);
	for (const { offset, bytes } of parts) encoded.set(bytes, offset);
	return encoded;
}

export function command(type: uapi.GpuCommand, Struct: StructType = uapi.GpuCommandHeader, fields: Fields = {}): Uint8Array {
	const encoded = encode(Struct, fields);
	Object.assign(new uapi.GpuCommandHeader(encoded.buffer, 0), { type, struct_size: Struct.size, size: encoded.byteLength });
	return encoded;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
	return new Uint8Array(parts.flatMap(part => [...part]));
}
