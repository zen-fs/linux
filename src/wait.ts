// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import { err } from 'kerium/log';
import type { Process } from './process.js';
import { max_timeout } from './timer.js';

/**
 * Somewhere for tasks to sleep until something happens, i.e. `wait_queue_head_t`.
 *
 * Nothing here actually sleeps a thread: the process is already blocked on the shared page while the
 * kernel works, so a waiter is just a promise the kernel holds until whatever it is waiting on wakes it.
 */
export class WaitQueue {
	protected readonly waiters = new Set<() => void>();

	public get waiting(): number {
		return this.waiters.size;
	}

	/** Sleep until something wakes the queue, i.e. `add_wait_queue` and then `schedule` */
	public wait(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();

		const waiter = () => {
			this.waiters.delete(waiter);
			resolve();
		};

		this.waiters.add(waiter);
		return promise;
	}

	/**
	 * Wake up a waiter, i.e. `add_wait_queue` and `remove_wait_queue` around one sleep.
	 * @returns a function that stops waiting without the queue having been woken
	 */
	public wait_with(waiter: () => void): () => void {
		this.waiters.add(waiter);
		return () => this.waiters.delete(waiter);
	}

	/** Wake everything on the queue, i.e. `wake_up` */
	public wake_up(): void {
		for (const waiter of [...this.waiters]) waiter();
	}
}

/**
 * Watch for the process exiting or being given another program.
 * After either of those nothing is waiting for the syscall that was running, and the region isn't its to fill.
 */
export function watch_thread(proc: Process): () => boolean {
	const { thread } = proc;
	return () => proc.thread !== thread;
}

/**
 * Watch for the process being signaled or stopped, along with everything {@link watch_thread} does.
 * A syscall that already did something it can't undo has to finish anyway.
 */
export function watch_interrupts(proc: Process): () => boolean {
	const { thread } = proc;
	const interrupts = thread?.interrupts;
	return () => proc.thread !== thread || thread?.interrupts !== interrupts;
}

/**
 * Wait for something that carries on by itself when a signal arrives.
 * @throws EINTR when one does
 */
export async function interruptible<T>(work: Promise<T>, proc?: Process): Promise<T> {
	if (!proc) return await work;

	const interrupted = watch_interrupts(proc);
	const { promise, reject } = Promise.withResolvers<never>();
	const stop = proc.sigwait.wait_with(() => {
		if (interrupted()) reject(withErrno('EINTR'));
	});

	try {
		return await Promise.race([work, promise]);
	} finally {
		stop();
	}
}

/**
 * Sleep until `condition` holds, i.e. `wait_event_interruptible`.
 * @throws EINTR when a signal arrives first
 */
export async function wait_event(queue: WaitQueue, condition: () => boolean, proc?: Process): Promise<void> {
	await wait_event_any([queue], condition, proc);
}

/**
 * Sleep until `condition` holds on any of several queues, i.e. what `do_poll` does.
 * @param timeout how long to wait in milliseconds, 0 to only look, or a negative number to wait forever
 * @returns whether the condition holds, i.e. false if the time ran out first
 * @throws EINTR when a signal arrives first
 */
export async function wait_event_any(queues: readonly WaitQueue[], condition: () => boolean, proc?: Process, timeout: number = -1): Promise<boolean> {
	const deadline = timeout < 0 ? Infinity : Date.now() + timeout;
	const interrupted = proc && watch_interrupts(proc);

	while (!condition()) {
		if (Date.now() >= deadline) return false;

		const { promise, resolve } = Promise.withResolvers<void>();

		const remove = [...queues.map(queue => queue.wait_with(resolve)), proc?.sigwait.wait_with(resolve)];

		const timer = deadline == Infinity ? undefined : setTimeout(resolve, Math.min(Math.max(0, deadline - Date.now()), max_timeout));

		try {
			await promise;
		} finally {
			for (const stop of remove) stop?.();
			clearTimeout(timer);
		}

		if (interrupted?.()) throw withErrno('EINTR');
	}

	return true;
}

/**
 * Take the result of an operation for a caller that can't wait, i.e. one made with `IOCB_NOWAIT`.
 * @throws ENOTSUP when the operation isn't done yet. Whatever becomes of it is ignored.
 */
export function finish_nowait<T>(result: T | Promise<T>): T {
	if (!(result instanceof Promise)) return result;
	result.catch(() => {});
	throw withErrno('ENOTSUP', 'The operation has to wait, which a synchronous call can not do');
}

/** Leave an operation to finish by itself, logging it if it fails */
export function finish_later(result: unknown, description: string): void {
	if (result instanceof Promise) result.catch(error => err(`${description}: ${error}`));
}
