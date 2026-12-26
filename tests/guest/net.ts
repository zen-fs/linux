// SPDX-License-Identifier: LGPL-3.0-or-later
// A program that connects a socket to `workerData.address` and says what came of it on its standard output.
import { ready } from '@zenfs/linux/uapi/base';
import { write } from '@zenfs/linux/uapi/fs';
import * as net from '@zenfs/linux/uapi/net';
import { exit } from '@zenfs/linux/uapi/process';
import { SocketOption, SocketType, SOL_SOCKET } from '@zenfs/linux/uapi/socket';
import { run } from '@zenfs/linux/uapi/wali';
import { encodeUTF8 } from 'utilium';
import { workerData } from 'node:worker_threads';

await ready;

if (workerData.wasm) await run(workerData.wasm);
else {
	const { address } = workerData as { address: Uint8Array };
	const fd = net.socket(address[0], SocketType.SequentialPacket);
	net.connect(fd, address);
	net.sendto(fd, Uint8Array.of(1, 2, 3));

	const buffer = new Uint8Array(4);
	const first = net.recvfrom(fd, buffer);
	const second = net.recvmsg(fd, 2, 0, 8);

	const results = {
		first: [first.length, ...first.address],
		buffer: [...buffer],
		second: [second.length, second.flags, ...second.data],
		type: [...net.getsockopt(fd, SOL_SOCKET, SocketOption.Type)],
		peer: [...net.getpeername(fd)],
	};
	write(1, encodeUTF8(JSON.stringify(results)));
}

exit(0);
