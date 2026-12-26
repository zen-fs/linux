// SPDX-License-Identifier: LGPL-3.0-or-later
/** The syscalls for descriptors that something happens to */
import { EpollEvent } from '@zenfs/linux/uapi/event';
import { eventfd } from '../fs/eventfd.js';
import { epoll_create, epoll_ctl, epoll_wait } from '../fs/eventpoll.js';
import { inotify_add_watch, inotify_init, inotify_rm_watch } from '../fs/inotify.js';
import { signalfd } from '../fs/signalfd.js';
import { timerfd_create, timerfd_gettime, timerfd_settime } from '../fs/timerfd.js';
import type { Process } from '../process.js';
import type { TimerSetting } from '../timer.js';
import { watch_thread } from '../wait.js';
import { withErrno } from 'kerium';
import { define_syscall, thread_of } from './table.js';

/** Leave a setting in the region, as two `f64`s @returns 0 */
export function give_setting(proc: Process, { value, interval }: TimerSetting): number {
	thread_of(proc).put(new Uint8Array(new Float64Array([value, interval]).buffer));
	return 0;
}

define_syscall('eventfd', eventfd);
define_syscall('inotify_init', inotify_init);
define_syscall('inotify_add_watch', inotify_add_watch);
define_syscall('inotify_rm_watch', inotify_rm_watch);
define_syscall('signalfd', signalfd);

define_syscall('timerfd_create', timerfd_create);
define_syscall('timerfd_settime', (proc, fd, flags, value, interval) => give_setting(proc, timerfd_settime(proc, fd, flags, { value, interval })));
define_syscall('timerfd_gettime', (proc, fd) => give_setting(proc, timerfd_gettime(proc, fd)));

define_syscall('epoll_create', epoll_create);
define_syscall('epoll_ctl', epoll_ctl);

define_syscall('epoll_wait', async (proc, fd, count, timeout) => {
	const { region } = thread_of(proc);
	const replaced = watch_thread(proc);
	const events = await epoll_wait(proc, fd, Math.min(count, Math.floor(region.byteLength / EpollEvent.size)), timeout);
	if (replaced()) throw withErrno('EINTR');

	for (const [i, event] of events.entries()) Object.assign(new EpollEvent(region.buffer, region.byteOffset + i * EpollEvent.size), event);
	thread_of(proc).filled(events.length * EpollEvent.size);
	return events.length;
});
