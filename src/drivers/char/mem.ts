// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import { Device } from '../../device.js';
import type { FileOperations } from '../../fs/devtmpfs.js';
import * as char_dev from '../../fs/char_dev.js';
import { Class } from '../base/class.js';
import { kmsg_ops } from './kmsg.js';

export const memMajor = 1;

/** `crypto.getRandomValues` will not fill more than this at once */
const random_chunk_size = 0x10000;

const random_ops: FileOperations = {
	read(file, buffer, start, end) {
		const data = buffer.subarray(0, end - start);
		for (let i = 0; i < data.byteLength; i += random_chunk_size) {
			// `crypto.getRandomValues` doesn't accept views of a `SharedArrayBuffer`, but it never sees one here
			crypto.getRandomValues(data.subarray(i, Math.min(i + random_chunk_size, data.byteLength)) as Uint8Array<ArrayBuffer>);
		}
	},
	write() {},
};

interface MemDevice {
	name: string;
	ops: FileOperations;
	mode?: number;
}

/**
 * The memory devices, by minor.
 * @see `<linux>/Documentation/admin-guide/devices.txt`.
 */
const dev_list: Record<number, MemDevice> = {
	3: { name: 'null', ops: { read() {}, write() {} }, mode: 0o666 },
	5: {
		name: 'zero',
		ops: {
			read(file, buffer, start, end) {
				buffer.fill(0, 0, end - start);
			},
			write() {},
		},
		mode: 0o666,
	},
	7: {
		name: 'full',
		ops: {
			read(file, buffer, start, end) {
				buffer.fill(0, 0, end - start);
			},
			write() {
				throw withErrno('ENOSPC');
			},
		},
		mode: 0o666,
	},
	8: { name: 'random', ops: random_ops, mode: 0o666 },
	9: { name: 'urandom', ops: random_ops, mode: 0o666 },
	11: { name: 'kmsg', ops: kmsg_ops, mode: 0o644 },
};

/** All of these share one major, so opening one picks the real driver using the minor, i.e. `memory_open` */
const memory_ops: FileOperations = {
	open(file) {
		const dev = dev_list[file.devt.minor];
		if (!dev) throw withErrno('ENXIO');
		file.ops = dev.ops;
		return dev.ops.open?.(file);
	},
};

/** `/sys/class/mem` */
export const mem_class = new Class('mem', {
	dev_node: device => ({ mode: device.dev_t && dev_list[device.dev_t.minor]?.mode }),
});

/**
 * Register the memory devices, i.e. `/dev/{null,zero,full,random,urandom}`.
 */
export function char_dev_init(): void {
	char_dev.register(memMajor, 'mem', memory_ops);

	for (const [minor, dev] of Object.entries(dev_list)) {
		new Device({ name: dev.name, class: mem_class, dev_t: { major: memMajor, minor: +minor } }).register();
	}
}
