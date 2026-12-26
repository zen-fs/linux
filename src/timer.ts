// SPDX-License-Identifier: LGPL-3.0-or-later

/** What is left until a timer goes off, and how long it takes to go off again after that, in milliseconds. 0 is never. */
export interface TimerSetting {
	value: number;
	interval: number;
}

/** A timer that can go off over and over, i.e. `struct k_itimer` */
export class IntervalTimer {
	protected ends: number = 0;
	protected interval: number = 0;
	protected timeout?: ReturnType<typeof setTimeout>;

	public constructor(protected readonly expired: () => void) {}

	public get setting(): TimerSetting {
		// One that is about to go off isn't disarmed
		return { value: this.timeout === undefined ? 0 : Math.max(1e-3, this.ends - Date.now()), interval: this.interval };
	}

	/** @returns what the timer was set to */
	public arm({ value, interval }: TimerSetting): TimerSetting {
		const previous = this.setting;
		clearTimeout(this.timeout);
		this.timeout = undefined;
		this.interval = interval;
		if (value > 0) this.start(value);
		return previous;
	}

	protected start(value: number): void {
		this.ends = Date.now() + value;
		this.timeout = setTimeout(() => {
			this.timeout = undefined;
			if (this.interval > 0) this.start(this.interval);
			this.expired();
		}, value);
	}
}
