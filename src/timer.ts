// SPDX-License-Identifier: LGPL-3.0-or-later
import { Clock } from '@zenfs/linux/uapi/abi';
import { TimerFlag } from '@zenfs/linux/uapi/event';
import { withErrno } from 'kerium';

/** What is left until a timer goes off, and how long it takes to go off again after that, in milliseconds. 0 is never. */
export interface TimerSetting {
	value: number;
	interval: number;
}

/** The longest that a timeout of the host can be, in milliseconds */
export const max_timeout = 2 ** 31 - 1;

/** When the kernel was loaded, which is as close to a boot time as there is. This is a `DOMHighResTimeStamp`, so in milliseconds since the page started. */
export const boot_time: number = performance.now();

/** `CLOCK_MONOTONIC`, i.e. `ktime_get`, in milliseconds since the kernel started */
export function ktime_get(): number {
	return performance.now() - boot_time;
}

/** A timer that can go off over and over, i.e. `struct k_itimer` */
export class IntervalTimer {
	protected ends: number = 0;
	protected interval: number = 0;
	protected timeout?: ReturnType<typeof setTimeout>;

	/** @param expired called with how many times the timer went off since the last call */
	public constructor(protected readonly expired: (count: number) => void) {}

	public get setting(): TimerSetting {
		// One that is about to go off isn't disarmed
		return { value: this.timeout === undefined ? 0 : Math.max(1e-3, this.ends - Date.now()), interval: this.interval };
	}

	/** @returns what the timer was set to */
	public arm({ value, interval }: TimerSetting): TimerSetting {
		const previous = this.setting;
		this.cancel();
		this.interval = interval;
		if (value > 0) {
			this.ends = Date.now() + value;
			this.sleep();
		}
		return previous;
	}

	public cancel(): void {
		clearTimeout(this.timeout);
		this.timeout = undefined;
	}

	protected sleep(): void {
		const left = this.ends - Date.now();
		this.timeout = setTimeout(() => (left > max_timeout ? this.sleep() : this.expire()), Math.min(left, max_timeout));
	}

	protected expire(): void {
		this.timeout = undefined;
		if (!this.interval) return this.expired(1);

		const count = 1 + Math.max(0, Math.floor((Date.now() - this.ends) / this.interval));
		this.ends += count * this.interval;
		this.sleep();
		this.expired(count);
	}
}

/** The time of the clocks that programs can wait for, in milliseconds */
export function clock_now(clock: Clock): number {
	return clock == Clock.Realtime || clock == Clock.RealtimeAlarm ? Date.now() : ktime_get();
}

/** @param time in milliseconds */
export function timespec_of(time: number): { sec: number; nsec: number } {
	const sec = Math.floor(time / 1000);
	return { sec, nsec: Math.floor((time - sec * 1000) * 1e6) };
}

/** A timer that goes by a clock */
export class ClockTimer extends IntervalTimer {
	public constructor(
		expired: (count: number) => void,
		public readonly clock: Clock
	) {
		super(expired);
	}

	/**
	 * Arm or disarm the timer, i.e. `common_timer_set`.
	 * @param flags with `Absolute`, `value` is a time of the clock
	 * @returns what the timer was set to
	 */
	public set(flags: number, { value, interval }: TimerSetting): TimerSetting {
		if (!(value >= 0) || !(interval >= 0)) throw withErrno('EINVAL');
		const now = flags & TimerFlag.Absolute ? clock_now(this.clock) : 0;
		return this.arm({ value: value && Math.max(1e-3, value - now), interval });
	}
}
