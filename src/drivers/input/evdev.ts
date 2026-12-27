// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * `/dev/input/event*`, which gives programs the events of input devices as they are.
 * @see `<linux>/drivers/input/evdev.c`
 */
import { O_NONBLOCK } from '@zenfs/core/constants';
import type { FfEffect, InputAbsinfoFields } from '@zenfs/linux/uapi/input';
import {
	ClockId,
	EV_VERSION,
	EvdevIoctl,
	EVIOCGABS,
	EVIOCGBIT,
	EVIOCGKEY,
	EVIOCGLED,
	EVIOCGNAME,
	EVIOCGPHYS,
	EVIOCGPROP,
	EVIOCGSND,
	EVIOCGSW,
	EVIOCGUNIQ,
	EVIOCSABS,
	EVIOCSFF,
	InputEvent,
} from '@zenfs/linux/uapi/input';
import { ABS_MAX, AbsoluteAxis, EV_MAX, EventType, RepeatSetting, SynchronizationEvent } from '@zenfs/linux/uapi/input-event-codes';
import { withErrno } from 'kerium';
import type { DeviceFile, DeviceIoctl, FileOperations } from '../../fs/devtmpfs.js';
import { EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLOUT } from '../../fs/devtmpfs.js';
import { Module } from '../../module.js';
import { boot_time } from '../../timer.js';
import { WaitQueue } from '../../wait.js';
import type { Bitmap } from './bitmap.js';
import { input_ff_erase, input_ff_upload } from './ff-core.js';
import type { InputDev, InputHandler, InputValue } from './input.js';
import {
	input_bits,
	input_close_device,
	input_core,
	input_flush_device,
	input_get_timestamp,
	input_grab_device,
	input_inject_event,
	input_open_device,
	input_register_handler,
	input_release_device,
	input_unregister_handler,
	InputNode,
} from './input.js';

const min_buffer_size = 64,
	/** How many packets a client's buffer has room for */
	buffer_packets = 8;

/** The most a single write takes, in bytes */
const max_write = 4096;

/** When an event happened, on the clock its reader chose */
interface QueuedEvent extends InputValue {
	/** In milliseconds */
	time: number;
}

/** An open file, i.e. `struct evdev_client` */
class EvdevClient {
	public readonly wait = new WaitQueue();
	public clock: ClockId = ClockId.RealTime;
	public revoked: boolean = false;

	protected queue: QueuedEvent[] = [];
	/** How much of the queue is complete packets, which is what can be read */
	protected complete: number = 0;
	protected readonly size: number;

	public constructor(public readonly evdev: Evdev) {
		const wanted = Math.max(evdev.dev.hint_events_per_packet * buffer_packets, min_buffer_size);
		this.size = 2 ** Math.ceil(Math.log2(wanted));
	}

	public get readable(): boolean {
		return this.complete > 0;
	}

	public get gone(): boolean {
		return !this.evdev.exist || this.revoked;
	}

	protected dropped(): QueuedEvent {
		return { type: EventType.SYN, code: SynchronizationEvent.DROPPED, value: 0, time: this.now() };
	}

	/** When the current packet happened */
	protected now(): number {
		const timestamp = input_get_timestamp(this.evdev.dev);
		return this.clock == ClockId.RealTime ? performance.timeOrigin + timestamp : timestamp - boot_time;
	}

	public pass_values(values: readonly InputValue[]): void {
		if (this.revoked) return;

		const time = this.now();
		let wakeup = false;

		for (const { type, code, value } of values) {
			const is_report = type == EventType.SYN && (code as SynchronizationEvent) == SynchronizationEvent.REPORT;
			if (is_report && this.complete == this.queue.length) continue;

			const event = { type, code, value, time };
			this.queue.push(event);

			if (this.queue.length >= this.size) {
				this.queue = [this.dropped(), event];
				this.complete = 0;
			}

			if (!is_report) continue;
			this.complete = this.queue.length;
			wakeup = true;
		}

		if (wakeup) this.wait.wake_up();
	}

	/** @param count how many events there is room for */
	public take(count: number): QueuedEvent[] {
		const events = this.queue.splice(0, Math.min(count, this.complete));
		this.complete -= events.length;
		return events;
	}

	/** Forget events of a type, since the client is getting the state they lead to */
	public forget(type: EventType): void {
		const kept: QueuedEvent[] = [];
		this.complete = 0;

		// The first report can be the end of a packet that was partly read
		let packet = 1;

		for (const event of this.queue) {
			const is_report = event.type == EventType.SYN && (event.code as SynchronizationEvent) == SynchronizationEvent.REPORT;
			if (event.type == type || (is_report && !packet)) continue;

			kept.push(event);
			packet++;
			if (!is_report) continue;

			packet = 0;
			this.complete = kept.length;
		}

		this.queue = kept;
	}

	public set_clock(clock: ClockId): void {
		if (clock != ClockId.RealTime && clock != ClockId.Monotonic && clock != ClockId.BootTime) throw withErrno('EINVAL');
		if (clock == this.clock) return;

		this.clock = clock;
		if (!this.queue.length) return;
		this.queue = [this.dropped()];
		this.complete = 0;
	}
}

/** A device with a `/dev/input/event*`, i.e. `struct evdev` */
class Evdev extends InputNode {
	public readonly clients = new Set<EvdevClient>();
	public grabbed_by?: EvdevClient;

	public constructor(dev: InputDev) {
		super(dev, evdev_handler, {
			prefix: 'event',
			legacy_base: 64,
			legacy_count: 32,
			ops: { ...evdev_ops, open: file => this.open_client(file) },
		});
	}

	protected open_client(file: DeviceFile<EvdevClient>): Promise<void> | undefined {
		const client = new EvdevClient(this);
		file.private_data = client;
		this.clients.add(client);

		const failed = (error: unknown): never => {
			this.clients.delete(client);
			throw error;
		};

		try {
			return input_open_device(this)?.catch(failed);
		} catch (error) {
			failed(error);
		}
	}

	protected hangup(): void {
		for (const client of this.clients) client.wait.wake_up();
	}

	public grab(client: EvdevClient): void {
		if (this.grabbed_by) throw withErrno('EBUSY');
		input_grab_device(this);
		this.grabbed_by = client;
	}

	/** @returns whether the client had grabbed the device */
	public ungrab(client: EvdevClient): boolean {
		if (this.grabbed_by !== client) return false;
		this.grabbed_by = undefined;
		input_release_device(this);
		return true;
	}
}

type EvdevHandler = DeviceIoctl<EvdevClient>;

const get_string =
	(field: 'name' | 'phys' | 'uniq'): EvdevHandler =>
	($, { private_data: { evdev } }) => {
		const value = evdev.dev[field];
		if (value === undefined) throw withErrno('ENOENT');
		return value;
	};

const get_state =
	(type: number, bits: (dev: InputDev) => Bitmap): EvdevHandler =>
	($, { private_data: client }) => {
		client.forget(type);
		return bits(client.evdev.dev).bytes.slice();
	};

const evdev_ioctls: Record<number, EvdevHandler> = {
	[EvdevIoctl.GetVersion]: () => EV_VERSION,
	[EvdevIoctl.GetId]: ($, { private_data: { evdev } }) => ({ ...evdev.dev.id }),
	[EvdevIoctl.GetRepeat]($, { private_data: { evdev } }) {
		if (!evdev.dev.evbit.test(EventType.REP)) throw withErrno('ENOSYS');
		return [evdev.dev.rep[RepeatSetting.DELAY], evdev.dev.rep[RepeatSetting.PERIOD]];
	},
	[EvdevIoctl.SetRepeat]($, { private_data: { evdev } }, [delay, period]: [number, number]) {
		if (!evdev.dev.evbit.test(EventType.REP)) throw withErrno('ENOSYS');
		input_inject_event(evdev, EventType.REP, RepeatSetting.DELAY, delay);
		input_inject_event(evdev, EventType.REP, RepeatSetting.PERIOD, period);
	},
	[EVIOCGNAME(0)]: get_string('name'),
	[EVIOCGPHYS(0)]: get_string('phys'),
	[EVIOCGUNIQ(0)]: get_string('uniq'),
	[EVIOCGPROP(0)]: ($, { private_data: { evdev } }) => evdev.dev.propbit.bytes.slice(),
	[EVIOCGKEY(0)]: get_state(EventType.KEY, dev => dev.key),
	[EVIOCGLED(0)]: get_state(EventType.LED, dev => dev.led),
	[EVIOCGSND(0)]: get_state(EventType.SND, dev => dev.snd),
	[EVIOCGSW(0)]: get_state(EventType.SW, dev => dev.sw),
	[EVIOCSFF(0)]: ($, file, effect: FfEffect) => ({ ...effect, id: input_ff_upload(file.private_data.evdev.dev, effect, file) }),
	[EvdevIoctl.RemoveEffect]: ($, file, id: number) => input_ff_erase(file.private_data.evdev.dev, id, file),
	[EvdevIoctl.GetEffectCount]: ($, { private_data: { evdev } }) => evdev.dev.ff?.max_effects ?? 0,
	[EvdevIoctl.Grab]($, { private_data: client }, grab: number) {
		if (grab) client.evdev.grab(client);
		else if (!client.evdev.ungrab(client)) throw withErrno('EINVAL');
	},
	[EvdevIoctl.Revoke]($, file, argument: number) {
		if (argument) throw withErrno('EINVAL');
		const client = file.private_data;
		client.revoked = true;
		client.evdev.ungrab(client);
		input_flush_device(client.evdev, file);
		client.wait.wake_up();
	},
	[EvdevIoctl.SetClock]: ($, { private_data: client }, clock: number) => client.set_clock(clock),
};

for (let type = 0; type <= EV_MAX; type++) {
	evdev_ioctls[EVIOCGBIT(type, 0)] = ($, { private_data: { evdev } }) => {
		const bits = input_bits(evdev.dev, type);
		if (!bits) throw withErrno('EINVAL');
		return bits.bytes.slice();
	};
}

for (let axis = 0; axis <= ABS_MAX; axis++) {
	evdev_ioctls[EVIOCGABS(axis, 0)] = ($, { private_data: { evdev } }) => {
		if (!evdev.dev.absinfo) throw withErrno('EINVAL');
		return { ...evdev.dev.absinfo[axis] };
	};

	evdev_ioctls[EVIOCSABS(axis, 0)] = ($, { private_data: { evdev } }, absinfo: InputAbsinfoFields) => {
		if (!evdev.dev.absinfo || (axis as AbsoluteAxis) == AbsoluteAxis.MT_SLOT) throw withErrno('EINVAL');
		const { value, minimum, maximum, fuzz, flat, resolution = 0 } = absinfo;
		evdev.dev.absinfo[axis] = { value, minimum, maximum, fuzz, flat, resolution };
	};
}

function assert_there(client: EvdevClient): void {
	if (client.gone) throw withErrno('ENODEV');
}

const evdev_ops: FileOperations<EvdevClient> = {
	stream: true,
	release(file) {
		const client = file.private_data;
		const { evdev } = client;

		if (!client.gone) input_flush_device(evdev, file);
		evdev.ungrab(client);
		evdev.clients.delete(client);
		if (evdev.exist) input_close_device(evdev);
	},
	read({ private_data: client, flags }, buffer, start, end) {
		const count = Math.floor((end - start) / InputEvent.size);
		if (!count && end > start) throw withErrno('EINVAL');
		assert_there(client);
		if (!client.readable && (count || flags & O_NONBLOCK)) throw withErrno('EAGAIN');

		const events = client.take(count);
		for (const [i, { time, type, code, value }] of events.entries()) {
			Object.assign(new InputEvent(buffer.buffer, buffer.byteOffset + i * InputEvent.size), {
				sec: Math.floor(time / 1000),
				usec: Math.floor((time % 1000) * 1000),
				type,
				code,
				value,
			});
		}
		return events.length * InputEvent.size;
	},
	write({ private_data: client }, buffer) {
		const count = Math.floor(Math.min(buffer.byteLength, max_write) / InputEvent.size);
		if (!count && buffer.byteLength) throw withErrno('EINVAL');
		assert_there(client);

		for (let i = 0; i < count; i++) {
			const { type, code, value } = new InputEvent(buffer.buffer, buffer.byteOffset + i * InputEvent.size);
			input_inject_event(client.evdev, type, code, value);
		}
		return count * InputEvent.size;
	},
	poll({ private_data: client }) {
		return (client.gone ? EPOLLHUP | EPOLLERR : EPOLLOUT) | (client.readable ? EPOLLIN : 0);
	},
	poll_wait: ({ private_data: client }) => client.wait,
	// Too small a read doesn't wait to fail
	read_ready: ({ private_data: client }, count) => count < InputEvent.size || client.readable,
	ioctl: Object.fromEntries(
		Object.entries(evdev_ioctls).map(([command, op]): [string, EvdevHandler] => [
			command,
			($, file, argument) => {
				assert_there(file.private_data);
				return op($, file, argument);
			},
		])
	),
};

const evdev_handler: InputHandler<Evdev> = {
	name: 'evdev',
	id_table: [{ evbit: [EventType.SYN] }],
	connect: dev => new Evdev(dev).register(),
	disconnect: evdev => evdev.unregister(),
	events({ grabbed_by, clients }, values) {
		for (const client of grabbed_by ? [grabbed_by] : clients) client.pass_values(values);
	},
};

/** `/dev/input/event*` for every input device */
export const evdev: Module = new Module({
	name: 'evdev',
	description: 'Input driver event char devices',
	license: 'LGPL-3.0-or-later',
	init() {
		this.use(input_core);
		input_register_handler(evdev_handler);
	},
	exit: () => input_unregister_handler(evdev_handler),
});
