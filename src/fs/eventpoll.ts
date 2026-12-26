// SPDX-License-Identifier: LGPL-3.0-or-later
import { O_CLOEXEC } from '@zenfs/linux/uapi/abi';
import type { EpollEventFields } from '@zenfs/linux/uapi/event';
import { EpollFlag, EpollOp } from '@zenfs/linux/uapi/event';
import { withErrno } from 'kerium';
import type { Process } from '../process.js';
import { wait_event_any, WaitQueue } from '../wait.js';
import { anon_inode_data, anon_inode_getfd } from './anon_inodes.js';
import type { FileOperations } from './devtmpfs.js';
import { EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLOUT } from './devtmpfs.js';
import type { OpenDeviceFile } from './file.js';
import { DeviceHandle, fget } from './file.js';

/** How deep instances can be inside of each other, i.e. `EP_MAX_NESTS` */
const max_nests = 4;

/** What stays of the events of a file that was already reported once, i.e. `EP_PRIVATE_BITS` */
const private_bits = EpollFlag.WakeUp | EpollFlag.OneShot | EpollFlag.EdgeTriggered | EpollFlag.Exclusive;

/** The only events that can be waited for along with `Exclusive`, i.e. `EPOLLEXCLUSIVE_OK_BITS` */
const exclusive_bits = EPOLLIN | EPOLLOUT | EPOLLERR | EPOLLHUP | EpollFlag.WakeUp | EpollFlag.EdgeTriggered | EpollFlag.Exclusive;

/** A file that an instance waits for, i.e. `struct epitem` */
interface EpollItem {
	readonly file: OpenDeviceFile;
	readonly fd: number;
	event: EpollEventFields;
	/** Stop waiting for the file */
	remove: () => void;
}

/** What a file is ready for out of what an item asks for, i.e. `ep_item_poll` */
function poll_item({ file, event }: EpollItem, proc?: Process): number {
	return (file.ops.poll?.(file, event.events, proc) ?? EPOLLIN | EPOLLOUT) & event.events;
}

/** `struct eventpoll` */
class EventPoll {
	/** Woken when a file could be ready */
	public readonly wait = new WaitQueue();

	public readonly items = new Set<EpollItem>();

	/** What could be ready, in the order that it is reported in, i.e. `rdllist` */
	protected readonly ready = new Set<EpollItem>();

	/** Whether anything is ready. This forgets about what no longer is. */
	public available(proc?: Process): boolean {
		for (const item of this.ready) {
			if (poll_item(item, proc)) return true;
			this.ready.delete(item);
		}
		return false;
	}

	public find(file: OpenDeviceFile, fd: number): EpollItem | undefined {
		return [...this.items].find(item => item.file === file && item.fd == fd);
	}

	/** Report a file if it is ready, i.e. what `ep_insert` and `ep_modify` do last */
	protected check(item: EpollItem, proc: Process): void {
		if (!poll_item(item, proc)) return;
		this.ready.add(item);
		this.wait.wake_up();
	}

	/** i.e. `ep_insert` */
	public insert(file: OpenDeviceFile, fd: number, event: EpollEventFields, proc: Process): void {
		const stop = file.ops.poll_wait?.(file, proc)?.wait_with(() => {
			// One that was already reported and only is once has no events left
			if (!(item.event.events & ~private_bits)) return;
			this.ready.add(item);
			this.wait.wake_up();
		});

		const item: EpollItem = {
			file,
			fd,
			event,
			remove: () => {
				stop?.();
				file.closing.delete(item.remove);
				this.items.delete(item);
				this.ready.delete(item);
			},
		};

		file.closing.add(item.remove);
		this.items.add(item);
		this.check(item, proc);
	}

	/** i.e. `ep_modify` */
	public modify(item: EpollItem, event: EpollEventFields, proc: Process): void {
		item.event = event;
		this.check(item, proc);
	}

	/** Take what is ready, i.e. `ep_send_events` */
	public take(count: number, proc: Process): EpollEventFields[] {
		const taken: EpollEventFields[] = [];

		for (const item of [...this.ready]) {
			if (taken.length >= count) break;
			this.ready.delete(item);

			const events = poll_item(item, proc);
			if (!events) continue;
			taken.push({ events, data: item.event.data });

			if (item.event.events & EpollFlag.OneShot) item.event = { ...item.event, events: item.event.events & private_bits };
			else if (!(item.event.events & EpollFlag.EdgeTriggered)) this.ready.add(item);
		}

		return taken;
	}
}

const eventpoll_ops: FileOperations<EventPoll> = {
	stream: true,
	release({ private_data: { items } }) {
		for (const item of [...items]) item.remove();
	},
	poll: ({ private_data }, events, proc) => (private_data.available(proc) ? EPOLLIN : 0),
	poll_wait: ({ private_data }) => private_data.wait,
};

/** How deep the instances in a file are, i.e. `ep_loop_check_proc` @throws ELOOP when `outer` is one of them */
function depth_of(file: OpenDeviceFile, outer: EventPoll): number {
	if (file.ops !== eventpoll_ops) return 0;
	const inner = file.private_data as EventPoll;
	if (inner === outer) throw withErrno('ELOOP');
	return 1 + Math.max(0, ...[...inner.items].map(item => depth_of(item.file, outer)));
}

export function epoll_create(proc: Process, flags: number): number {
	if (flags & ~O_CLOEXEC) throw withErrno('EINVAL');
	return anon_inode_getfd(proc, '[eventpoll]', eventpoll_ops, new EventPoll(), flags);
}

/** Change what an instance waits for, i.e. `do_epoll_ctl` */
export async function epoll_ctl(proc: Process, epfd: number, op: EpollOp, fd: number, event?: EpollEventFields): Promise<void> {
	const instance = fget(proc.context, epfd);
	const target = fget(proc.context, fd);
	if (!(target instanceof DeviceHandle) || !target.file.ops.poll) throw withErrno('EPERM');
	if (instance === target) throw withErrno('EINVAL');

	const poll = anon_inode_data(instance, eventpoll_ops);
	const { file } = target;
	await file.opening;

	const item = poll.find(file, fd);

	if (op == EpollOp.Delete) {
		if (!item) throw withErrno('ENOENT');
		item.remove();
		return;
	}

	if (!event) throw withErrno('EFAULT');
	const wanted = { ...event, events: event.events | EPOLLERR | EPOLLHUP };
	const exclusive = !!(event.events & EpollFlag.Exclusive);

	switch (op) {
		case EpollOp.Add:
			if (exclusive && (file.ops === eventpoll_ops || event.events & ~exclusive_bits)) throw withErrno('EINVAL');
			if (item) throw withErrno('EEXIST');
			if (depth_of(file, poll) > max_nests) throw withErrno('ELOOP');
			poll.insert(file, fd, wanted, proc);
			return;
		case EpollOp.Modify:
			if (exclusive) throw withErrno('EINVAL');
			if (!item) throw withErrno('ENOENT');
			if (item.event.events & EpollFlag.Exclusive) throw withErrno('EINVAL');
			poll.modify(item, wanted, proc);
			return;
		default:
			throw withErrno('EINVAL');
	}
}

/**
 * Wait for something to happen to the files of an instance, i.e. `do_epoll_wait`.
 * @param count how much to report at most
 * @param timeout in milliseconds, or -1 to wait forever
 */
export async function epoll_wait(proc: Process, epfd: number, count: number, timeout: number): Promise<EpollEventFields[]> {
	const instance = fget(proc.context, epfd);
	if (count <= 0) throw withErrno('EINVAL');
	const poll = anon_inode_data(instance, eventpoll_ops);

	let events: EpollEventFields[] = [];
	await wait_event_any([poll.wait], () => !!(events = poll.take(count, proc)).length, proc, timeout);
	return events;
}
