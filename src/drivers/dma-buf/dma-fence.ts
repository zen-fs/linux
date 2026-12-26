// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/dma-buf/dma-fence.c` and the files next to it */
import { ktime_get } from '../../timer.js';

let next_context = 1n;

/** Get a number for a timeline whose fences are signaled in order, i.e. `dma_fence_context_alloc` */
export function dma_fence_context_alloc(): bigint {
	return next_context++;
}

/** Something that will be done at some point, i.e. `struct dma_fence` */
export class DmaFence {
	/** What failed as an errno, or 0 */
	public error: number = 0;

	/** When the fence was signaled, in milliseconds of `ktime_get` */
	public timestamp: number = 0;

	#signaled: boolean = false;

	protected readonly callbacks = new Set<() => void>();

	public constructor(
		public readonly context: bigint,
		public readonly seqno: bigint,
		public readonly driver_name: string = 'stub',
		public readonly timeline_name: string = 'stub'
	) {}

	public get signaled(): boolean {
		return this.#signaled;
	}

	/** 1 when done, a negative errno when that failed, and 0 before that, i.e. `dma_fence_get_status` */
	public get status(): number {
		if (!this.#signaled) return 0;
		return this.error ? -this.error : 1;
	}

	/** This does nothing the second time */
	public signal(error: number = 0): void {
		if (this.#signaled) return;
		this.#signaled = true;
		this.error = error;
		this.timestamp = ktime_get();

		const callbacks = [...this.callbacks];
		this.callbacks.clear();
		for (const callback of callbacks) callback();
	}

	/**
	 * Call something when the fence is signaled, or right away if it already is.
	 * @returns a function that takes the callback back
	 */
	public on_signal(callback: () => void): () => void {
		if (this.#signaled) {
			callback();
			return () => {};
		}

		this.callbacks.add(callback);
		return () => this.callbacks.delete(callback);
	}

	/** The fences that this is made out of, i.e. `dma_fence_unwrap_for_each` */
	public *unwrap(): Generator<DmaFence> {
		yield this;
	}
}

/** A fence that is already signaled, i.e. `dma_fence_get_stub` */
export function dma_fence_stub(): DmaFence {
	const fence = new DmaFence(0n, 0n);
	fence.signal();
	return fence;
}

/** Call something once all of the fences are signaled */
export function on_all_signaled(fences: readonly DmaFence[], callback: () => void): void {
	let remaining = fences.length + 1;
	const signaled = (): void => {
		if (!--remaining) callback();
	};
	for (const fence of fences) fence.on_signal(signaled);
	signaled();
}

/** All of several fences, i.e. `struct dma_fence_array` */
export class DmaFenceArray extends DmaFence {
	public constructor(protected readonly fences: readonly DmaFence[]) {
		super(dma_fence_context_alloc(), 1n, 'dma_fence_array', 'unbound');
		on_all_signaled(fences, () => this.signal(fences.find(({ error }) => error)?.error));
	}

	public override *unwrap(): Generator<DmaFence> {
		for (const fence of this.fences) yield* fence.unwrap();
	}
}

/** A point on a timeline, which is signaled along with everything before it, i.e. `struct dma_fence_chain` */
export class DmaFenceChain extends DmaFence {
	/** The point before this, or 0 when this doesn't continue a timeline */
	public readonly previous_seqno: bigint;

	protected previous?: DmaFence;

	public constructor(
		previous: DmaFence | undefined,
		protected readonly fence: DmaFence,
		point: bigint
	) {
		const chain = previous instanceof DmaFenceChain ? previous : undefined;
		const continues = chain && point > chain.seqno;
		const seqno = chain && !continues ? chain.seqno : point;
		super(continues ? chain.context : dma_fence_context_alloc(), seqno, 'dma_fence_chain', 'unbound');

		this.previous_seqno = continues ? chain.seqno : 0n;
		this.previous = previous;
		on_all_signaled(previous ? [previous, fence] : [fence], () => this.signal(fence.error));
		previous?.on_signal(() => (this.previous = undefined));
	}

	/**
	 * The fence for a point, i.e. `dma_fence_chain_find_seqno`.
	 * @returns nothing when the timeline hasn't gotten there yet
	 */
	public find(seqno: bigint): DmaFence | undefined {
		if (seqno > this.seqno) return;

		for (let point: DmaFence | undefined = this; point; point = point.previous) {
			if (!(point instanceof DmaFenceChain) || point.context != this.context || point.previous_seqno < seqno) return point;
		}

		return dma_fence_stub();
	}

	/** The last point that everything is done up to */
	public get completed(): bigint {
		let oldest: DmaFenceChain = this;
		while (oldest.previous instanceof DmaFenceChain && oldest.previous.context == this.context) oldest = oldest.previous;
		return oldest.signaled ? oldest.seqno : oldest.previous_seqno;
	}

	public override *unwrap(): Generator<DmaFence> {
		for (let point: DmaFence | undefined = this; point; point = point.previous) {
			if (!(point instanceof DmaFenceChain)) return yield* point.unwrap();
			yield* point.fence.unwrap();
		}
	}
}
