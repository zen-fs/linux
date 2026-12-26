// SPDX-License-Identifier: LGPL-3.0-or-later
import { O_RDWR } from '@zenfs/core/constants';
import type { FileOperations } from '@zenfs/linux';
import { execve, Process, set_thread_factory, TtyIoctl } from '@zenfs/linux';
import { fs } from '@zenfs/core';
import {
	_IO,
	_IOC_DIR,
	_IOC_NR,
	_IOC_READ,
	_IOC_SIZE,
	_IOC_TYPE,
	_IOR,
	_IOW,
	_IOWR,
	gather_ioctl,
	ioctl_layout,
	scatter_ioctl,
} from '@zenfs/linux/uapi/ioctl';
import { Errno } from 'kerium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { before, suite, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { boot, make_memory, make_process, region_of, register_device, syscall } from './common.ts';
import type { Point } from './guest/ioctls.ts';
import * as ioctls from './guest/ioctls.ts';

before(boot);

const seen: unknown[] = [];

const ops: FileOperations = {
	ioctl: {
		[ioctls.get_name(0)]: ({ command }) => (seen.push(_IOC_SIZE(command)), 'A fake device'),
		[ioctls.feature(0)]: async ($, file, data: Uint8Array) => data.map(byte => byte * 2),
		[ioctls.swap]: ($, file, { x, y }: Point) => ({ x: y, y: x }),
		[ioctls.undeclared]: ($, file, data: Uint8Array) => void seen.push(data),
		[ioctls.transfer]: ($, file, data: Uint8Array) => data.toReversed(),
		[TtyIoctl.GetWinsize]: () => ({ rows: 30, cols: 100 }),
		[TtyIoctl.SetWinsize]: ($, file, size: unknown) => void seen.push(size),
		[TtyIoctl.InputQueue]: () => 7,
	},
};

suite('ioctl numbers', () => {
	test('match Linux', () => {
		assert.equal(_IOR('H', 0x01, 4), 0x80044801); // HIDIOCGRDESCSIZE
		assert.equal(_IOW('E', 0x90, 4), 0x40044590); // EVIOCGRAB
		assert.equal(_IOWR('U', 0, 24), 0xc0185500); // USBDEVFS_CONTROL
		assert.equal(_IO('U', 20), 0x5514); // USBDEVFS_RESET
	});

	test('can be taken apart', () => {
		const command = _IOR('E', 0x06, 256);
		assert.equal(_IOC_DIR(command), _IOC_READ);
		assert.equal(_IOC_TYPE(command), 0x45);
		assert.equal(_IOC_NR(command), 0x06);
		assert.equal(_IOC_SIZE(command), 256);
	});
});

suite('ioctl arguments and answers', () => {
	test('a command of any size', async () => {
		const { path } = register_device('sizes', ops);
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);

		assert.equal(await syscall(proc, 'ioctl', fd, ioctls.get_name(64), undefined), 14);
		assert.equal(decodeUTF8(region_of(proc)), 'A fake device\0');
		assert.equal(await syscall(proc, 'ioctl', fd, ioctls.get_name(4), undefined), 4);
		assert.equal(decodeUTF8(region_of(proc)), 'A fa');
		assert.deepEqual(seen.splice(0), [64, 4]);
	});

	test('values and bytes', async () => {
		const { path } = register_device('values', ops);
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);

		for (const argument of [{ x: 1, y: 2 }, new Uint8Array(new Int32Array([1, 2]).buffer)]) {
			assert.equal(await syscall(proc, 'ioctl', fd, ioctls.swap, argument), 0);
			assert.deepEqual(new Int32Array(region_of(proc).buffer), new Int32Array([2, 1]));
		}
		assert.equal(await syscall(proc, 'ioctl', fd, ioctls.swap, new Uint8Array(3)), -Errno.EINVAL);

		await syscall(proc, 'ioctl', fd, TtyIoctl.SetWinsize, new Uint8Array(new Uint16Array([30, 100, 0, 0]).buffer));
		assert.deepEqual(seen.splice(0), [{ rows: 30, cols: 100 }]);
		assert.equal(await syscall(proc, 'ioctl', fd, _IO('T', 99), undefined), -Errno.ENOTTY);
	});

	test('direct calls are not encoded', () => {
		const { path } = register_device('direct', ops);
		const value = fs.ioctlSync<number, Record<number, () => string>>(path, ioctls.get_name(4));
		assert.equal(value, 'A fake device');
	});

	test('pointers', () => {
		const memory = make_memory();
		memory.write(16, new Uint8Array(new Uint32Array([4, 32]).buffer));
		memory.write(32, new Uint8Array([1, 2, 3, 4]));

		assert.deepEqual(gather_ioctl(ioctls.transfer, 16, memory), new Uint8Array([1, 2, 3, 4]));
		assert.equal((gather_ioctl(ioctls.swap, 16, memory) as Uint8Array).byteLength, 8);
		assert.equal((gather_ioctl(ioctls.undeclared, 16, memory) as Uint8Array).byteLength, 4);
		assert.equal(gather_ioctl(ioctls.get_name(8), 16, memory), undefined);
		assert.equal(gather_ioctl(TtyIoctl.Flush, 2, memory), 2);
		assert.equal(ioctl_layout(ioctls.get_name(123)), ioctl_layout(ioctls.get_name(0)));

		scatter_ioctl(ioctls.transfer, 16, new Uint8Array([9, 9]), memory);
		assert.deepEqual(memory.read(32, 4), new Uint8Array([9, 9, 3, 4]));
	});
});

/** A module that makes `calls`, then writes `size` bytes of its memory to its standard output */
function assemble(calls: { request: number; pointer: number; result: number }[], data: Uint8Array, size: number): Uint8Array {
	const leb = (value: number): number[] => {
		const bytes: number[] = [];
		for (let left = value | 0; ; left >>= 7) {
			const done = left >> 6 == 0 || left >> 6 == -1;
			bytes.push((left & 0x7f) | (done ? 0 : 0x80));
			if (done) return bytes;
		}
	};
	const uleb = (value: number): number[] => (value < 128 ? [value] : [(value & 0x7f) | 0x80, ...uleb(value >>> 7)]);
	const sized = (bytes: number[]): number[] => [...uleb(bytes.length), ...bytes];
	const name = (text: string): number[] => sized([...encodeUTF8(text)]);
	const constant = (value: number): number[] => [0x41, ...leb(value)];
	const section = (id: number, bytes: number[]): number[] => [id, ...sized(bytes)];

	const code = [
		...calls.flatMap(({ request, pointer, result }) => [
			...constant(result),
			...constant(0),
			...constant(request),
			...constant(pointer),
			...[0x10, 0, 0x37, 3, 0],
		]),
		...constant(1),
		...constant(0),
		...constant(size),
		...[0x10, 1, 0x1a, 0x0b],
	];

	return new Uint8Array([
		...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
		...section(1, [2, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7e, 0x60, 0, 0]),
		...section(2, [2, ...name('wali'), ...name('SYS_ioctl'), 0, 0, ...name('wali'), ...name('SYS_write'), 0, 0]),
		...section(3, [1, 1]),
		...section(5, [1, 0, 1]),
		...section(7, [2, ...name('memory'), 2, 0, ...name('_start'), 0, 2]),
		...section(10, [1, ...sized([0, ...code])]),
		...section(11, [1, 0, ...constant(0), 0x0b, ...sized([...data])]),
	]);
}

suite('Programs', () => {
	/** Run the guest with the test device as its standard descriptors @returns what it wrote */
	async function run_guest(name: string, workerData: object): Promise<Uint8Array> {
		const output: number[] = [];
		const { path } = register_device(name, { ...ops, write: (file, buffer) => void output.push(...buffer) });

		set_thread_factory(() => {
			const worker = new Worker(new URL('./guest/main.ts', import.meta.url), { workerData });
			return {
				post: message => worker.postMessage(message),
				terminate: () => void worker.terminate(),
				onMessage: handler => void worker.on('message', handler),
				onExit: handler => void worker.on('exit', handler),
				onError: handler => void worker.on('error', handler),
			};
		});

		fs.mkdirSync('/bin', { recursive: true });
		for (const file of ['/bin/node', '/bin/guest']) fs.writeFileSync(file, 'guest', { mode: 0o755 });

		const proc = new Process({ console: path });
		await execve(proc, '/bin/guest');
		assert.equal(await proc.exited, 0);
		return new Uint8Array(output);
	}

	test('in JavaScript', async () => {
		assert.deepEqual(JSON.parse(decodeUTF8(await run_guest('js', {}))), {
			name: 'A fake device',
			short: 4,
			feature: [2, 4, 6],
			point: [2, 1],
			winsize: [30, 100],
			queued: 7,
		});
	});

	test('in WebAssembly', async () => {
		const data = new Uint8Array(256);
		const view = new DataView(data.buffer);
		view.setInt32(64, 1, true);
		view.setInt32(68, 2, true);
		view.setUint32(80, 4, true);
		view.setUint32(84, 96, true);
		data.set([1, 2, 3, 4], 96);

		const wasm = assemble(
			[
				{ request: ioctls.get_name(8), pointer: 48, result: 0 },
				{ request: ioctls.swap, pointer: 64, result: 8 },
				{ request: ioctls.transfer, pointer: 80, result: 16 },
				{ request: TtyIoctl.GetWinsize, pointer: 112, result: 24 },
				{ request: TtyIoctl.InputQueue, pointer: 120, result: 32 },
			],
			data,
			128
		);

		const memory = await run_guest('wasm', { wasm });
		const results = new BigInt64Array(memory.buffer, 0, 5);
		assert.deepEqual([...results], [8n, 0n, 4n, 0n, 0n]);
		assert.equal(decodeUTF8(memory.subarray(48, 56)), 'A fake d');
		assert.deepEqual([...new Int32Array(memory.buffer, 64, 2)], [2, 1]);
		assert.deepEqual([...memory.subarray(96, 100)], [4, 3, 2, 1]);
		assert.deepEqual([...new Uint16Array(memory.buffer, 112, 2)], [30, 100]);
		assert.equal(new Int32Array(memory.buffer, 120, 1)[0], 7);
	});
});
