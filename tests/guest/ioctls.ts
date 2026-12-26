// SPDX-License-Identifier: LGPL-3.0-or-later
// What a driver's part of the ABI looks like. The kernel and the guest both import this.
import { _IOC, _IOC_READ, _IOC_WRITE, _IOW, _IOWR, bytes_codec, define_ioctl, string_codec, struct_codec } from '@zenfs/linux/uapi/ioctl';
import { struct, types as t } from 'memium';

export class Point extends struct('point', { x: t.int32, y: t.int32 }) {}

/** Has a pointer to `length` bytes in it, which are replaced with the answer */
export class Transfer extends struct('transfer', { length: t.uint32, data: t.uint32 }) {}

export const get_name = (length: number): number => _IOC(_IOC_READ, 'T', 0x06, length);
export const feature = (length: number): number => _IOC(_IOC_READ | _IOC_WRITE, 'T', 0x07, length);
export const swap = _IOWR('T', 0x08, Point.size);
export const undeclared = _IOW('T', 0x09, 4);
export const transfer = _IOWR('T', 0x0a, Transfer.size);

define_ioctl<never, string>(get_name(0), { answer: string_codec, returns: length => length });
define_ioctl<Uint8Array, Uint8Array>(feature(0), { argument: bytes_codec, answer: bytes_codec, returns: length => length });
define_ioctl(swap, { argument: struct_codec(Point), answer: struct_codec(Point) });
define_ioctl<Uint8Array, Uint8Array>(transfer, {
	answer: bytes_codec,
	pointers: {
		gather(pointer, memory) {
			const { length, data } = struct_codec(Transfer).decode(memory.read(pointer, Transfer.size));
			return memory.read(data, length);
		},
		scatter(pointer, answer, memory) {
			memory.write(struct_codec(Transfer).decode(memory.read(pointer, Transfer.size)).data, answer);
		},
	},
	returns: length => length,
});
