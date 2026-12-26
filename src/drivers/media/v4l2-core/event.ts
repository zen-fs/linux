// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/media/v4l2-core/v4l2-event.c` */
import { O_NONBLOCK } from '@zenfs/core/constants';
import type { V4l2Event, V4l2EventSubscription } from '@zenfs/linux/uapi/videodev2';
import { V4l2EventType } from '@zenfs/linux/uapi/videodev2';
import { withErrno } from 'kerium';
import type { DeviceIoctlContext } from '../../../fs/devtmpfs.js';
import type { WaitQueue } from '../../../wait.js';
import { wait_event } from '../../../wait.js';

export type VideoEvent = Partial<Omit<V4l2Event, 'constructor'>> & Pick<V4l2Event, 'type' | 'id'>;

/** The events that a file is subscribed to, and the ones it didn't take yet */
export class VideoEventQueue {
	protected subscriptions: Pick<V4l2EventSubscription, 'type' | 'id' | 'flags'>[] = [];
	protected available: VideoEvent[] = [];
	protected sequence: number = 0;

	/** @param sleep woken when there is an event */
	public constructor(protected readonly sleep: WaitQueue) {}

	public get pending(): boolean {
		return this.available.length > 0;
	}

	public find(type: V4l2EventType, id: number): Pick<V4l2EventSubscription, 'type' | 'id' | 'flags'> | undefined {
		return this.subscriptions.find(subscription => subscription.type == type && subscription.id == id);
	}

	/** @returns false when the file was subscribed already */
	public subscribe({ type, id, flags }: V4l2EventSubscription): boolean {
		if (this.find(type, id)) return false;
		this.subscriptions.push({ type, id, flags });
		return true;
	}

	public unsubscribe({ type, id }: V4l2EventSubscription): void {
		const stays = (event: { type: V4l2EventType; id: number }): boolean => type != V4l2EventType.All && (event.type != type || event.id != id);
		this.subscriptions = this.subscriptions.filter(stays);
		this.available = this.available.filter(stays);
	}

	/** Add an event if the file is subscribed to it. One that is still there is replaced, but what changed adds up. */
	public queue(event: VideoEvent): void {
		if (!this.find(event.type, event.id)) return;

		const index = this.available.findIndex(({ type, id }) => type == event.type && id == event.id);
		const [replaced] = index < 0 ? [] : this.available.splice(index, 1);

		const now = performance.timeOrigin + performance.now();
		const sec = Math.floor(now / 1000);
		this.available.push({
			...event,
			changes: (event.changes ?? 0) | (replaced?.changes ?? 0),
			sequence: ++this.sequence,
			sec,
			nsec: Math.floor((now - sec * 1000) * 1e6),
		});
		this.sleep.wake_up();
	}

	/**
	 * Take the oldest event, or wait for one.
	 * @throws ENOENT when there is none and the file is non-blocking
	 */
	public dequeue({ nowait, process }: DeviceIoctlContext, flags: number, is_registered: () => boolean): VideoEvent | Promise<VideoEvent> {
		const event = this.take();
		if (event) return event;
		if (flags & O_NONBLOCK) throw withErrno('ENOENT');
		if (nowait) throw withErrno('ENOTSUP');
		return this.wait_take(is_registered, process);
	}

	protected async wait_take(is_registered: () => boolean, process: DeviceIoctlContext['process']): Promise<VideoEvent> {
		while (true) {
			await wait_event(this.sleep, () => this.pending || !is_registered(), process);
			const event = this.take();
			if (event) return event;
			if (!is_registered()) throw withErrno('ENODEV');
		}
	}

	protected take(): VideoEvent | undefined {
		const event = this.available.shift();
		return event && { ...event, pending: this.available.length };
	}
}
