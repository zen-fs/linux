// SPDX-License-Identifier: LGPL-3.0-or-later
import { EventFdFlag } from '@zenfs/linux/uapi/event';
import { withErrno } from 'kerium';
import type { Process } from '../process.js';
import { WaitQueue } from '../wait.js';
import { anon_inode_getfd } from './anon_inodes.js';
import type { FileOperations } from './devtmpfs.js';
import { EPOLLERR, EPOLLIN, EPOLLOUT } from './devtmpfs.js';

/** `ULLONG_MAX` */
const max_count = 2n ** 64n - 1n;

/** The size of what is read and written, in bytes */
const count_size = 8;

/** What a write adds */
function read_count(data: Uint8Array): bigint {
	const count = data.byteLength == count_size ? new DataView(data.buffer, data.byteOffset).getBigUint64(0, true) : max_count;
	if (count == max_count) throw withErrno('EINVAL');
	return count;
}

/** `struct eventfd_ctx` */
interface EventFd {
	count: bigint;
	readonly semaphore: boolean;
	readonly wait: WaitQueue;
}

const eventfd_ops: FileOperations<EventFd> = {
	stream: true,
	read({ private_data: event }, buffer) {
		if (buffer.byteLength < count_size) throw withErrno('EINVAL');
		if (!event.count) throw withErrno('EAGAIN');

		const count = event.semaphore ? 1n : event.count;
		event.count -= count;
		new DataView(buffer.buffer, buffer.byteOffset).setBigUint64(0, count, true);
		event.wait.wake_up();
		return count_size;
	},
	write({ private_data: event }, data) {
		const added = read_count(data);
		if (max_count - event.count <= added) throw withErrno('EAGAIN');

		event.count += added;
		event.wait.wake_up();
		return count_size;
	},
	read_ready: ({ private_data: event }, length) => length < count_size || !!event.count,
	write_ready: ({ private_data: { count } }, data) => max_count - count > read_count(data),
	poll({ private_data: { count } }) {
		return (count ? EPOLLIN : 0) | (count == max_count ? EPOLLERR : 0) | (count < max_count - 1n ? EPOLLOUT : 0);
	},
	poll_wait: ({ private_data }) => private_data.wait,
};

/** Make a descriptor that counts, i.e. `do_eventfd` */
export function eventfd(proc: Process, count: number, flags: number): number {
	if (flags & ~(EventFdFlag.Semaphore | EventFdFlag.NonBlocking | EventFdFlag.CloseOnExec)) throw withErrno('EINVAL');
	const event: EventFd = { count: BigInt(count >>> 0), semaphore: !!(flags & EventFdFlag.Semaphore), wait: new WaitQueue() };
	return anon_inode_getfd(proc, '[eventfd]', eventfd_ops, event, flags);
}
