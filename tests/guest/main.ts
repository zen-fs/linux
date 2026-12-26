// SPDX-License-Identifier: LGPL-3.0-or-later
// A program for a process with a real thread. Whatever it finds out is written to its standard output.
import { ready, syscall_raw } from '@zenfs/linux/uapi/base';
import { ioctl, winsize, write } from '@zenfs/linux/uapi/fs';
import { exit } from '@zenfs/linux/uapi/process';
import { run } from '@zenfs/linux/uapi/wali';
import { encodeUTF8 } from 'utilium';
import { workerData } from 'node:worker_threads';
import * as ioctls from './ioctls.ts';

await ready;

if (workerData.wasm) await run(workerData.wasm);
else {
	const { x, y } = ioctl<ioctls.Point>(0, ioctls.swap, { x: 1, y: 2 });
	const { row, col } = winsize(0);

	const results = {
		name: ioctl<string>(0, ioctls.get_name(64)),
		short: syscall_raw('ioctl', 0, ioctls.get_name(4), undefined),
		feature: Array.from(ioctl<Uint8Array>(0, ioctls.feature(3), new Uint8Array([1, 2, 3]))),
		point: [x, y],
		winsize: [row, col],
		queued: ioctl(0, 0x541b),
	};

	write(1, encodeUTF8(JSON.stringify(results)));
}

exit(0);
