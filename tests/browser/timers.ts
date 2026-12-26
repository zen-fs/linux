// SPDX-License-Identifier: LGPL-3.0-or-later

interface Timer {
	readonly callback: () => void;
	readonly time: number;
}

const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, Date: globalThis.Date };

/** Timers that only move when they are told to, like `MockTimers` in Node */
export class MockTimers {
	protected now: number = 0;
	protected next: number = 1;
	protected readonly pending = new Map<number, Timer>();

	public enable({ apis }: { apis: readonly ('setTimeout' | 'Date')[] }): void {
		if (apis.includes('setTimeout')) {
			const setTimeout = (callback: (...args: unknown[]) => void, delay: number = 0, ...args: unknown[]): number => {
				const id = this.next++;
				this.pending.set(id, { callback: () => callback(...args), time: this.now + Math.max(delay, 1) });
				return id;
			};
			const clearTimeout = (id: number): void => void this.pending.delete(id);
			Object.assign(globalThis, { setTimeout, clearTimeout });
		}

		if (apis.includes('Date')) {
			const now = (): number => this.now;
			globalThis.Date = class extends real.Date {
				public static override now = now;

				public constructor(time: number = now()) {
					super(time);
				}
			} as DateConstructor;
		}
	}

	/** @param time how far to move, in milliseconds */
	public tick(time: number): void {
		const end = this.now + time;

		while (true) {
			const [due] = [...this.pending].filter(([, timer]) => timer.time <= end).sort(([, first], [, second]) => first.time - second.time);
			if (!due) break;
			const [id, { callback, time: at }] = due;
			this.pending.delete(id);
			this.now = at;
			callback();
		}

		this.now = end;
	}

	public reset(): void {
		Object.assign(globalThis, real);
		this.pending.clear();
	}
}
