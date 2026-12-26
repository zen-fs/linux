// SPDX-License-Identifier: LGPL-3.0-or-later
import { DrmWebgpuLimits, GpuFeature } from '@zenfs/linux/uapi/webgpu_drm';
import { Errno, withErrno } from 'kerium';
import { warn } from 'kerium/log';
import { RefCounted } from '../../../../kref.js';
import type { DmaFence } from '../../../dma-buf/dma-fence.js';

/** What a kind of error is as an errno */
const scope_errors = {
	internal: Errno.EIO,
	'out-of-memory': Errno.ENOMEM,
	validation: Errno.EINVAL,
} as const satisfies Record<GPUErrorFilter, Errno>;

const scopes = Object.keys(scope_errors) as GPUErrorFilter[];

export interface GpuFailure {
	code: Errno;
	message: string;
}

/** The fields of `DrmWebgpuLimits` that are limits */
export const limit_names = Object.keys(new DrmWebgpuLimits()) as (keyof GPUSupportedLimits & keyof DrmWebgpuLimits)[];

/** Something that a browser failed to do, for the program that asked for it */
export function gpu_error({ code, message }: GpuFailure): Error {
	return withErrno(Errno[code] as keyof typeof Errno, message);
}

/**
 * A `GPUDevice`, which is there from when something first uses the GPU until nothing does.
 * Files, objects and submissions all have references to it. Once it is lost, everything that belonged to it is too.
 */
export class GpuContext extends RefCounted {
	/** Nothing uses the device at first */
	protected override references: number = 0;

	public lost: boolean = false;

	/** The fences of submissions that aren't done */
	public readonly running = new Set<DmaFence>();

	public constructor(
		public readonly device: GPUDevice,
		public readonly info: GPUAdapterInfo,
		/** Called when the device is gone and nothing asked for that */
		when_lost: () => void
	) {
		super();

		device.addEventListener('uncapturederror', ({ error }) => warn('webgpu: ' + error.message));

		void device.lost.then(({ message }) => {
			if (this.lost) return;
			this.lost = true;
			warn('webgpu: the GPU was reset: ' + message);
			for (const fence of this.running) fence.signal(Errno.EIO);
			this.running.clear();
			when_lost();
		});
	}

	/** Get a device that can do everything the GPU can @returns nothing when there is no GPU */
	public static async request(gpu: GPU, when_lost: () => void): Promise<GpuContext | undefined> {
		const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
		if (!adapter) return;

		const { features, limits, info } = adapter;
		const device = await adapter.requestDevice({
			requiredFeatures: [...features].filter(name => name in GpuFeature) as GPUFeatureName[],
			requiredLimits: Object.fromEntries(limit_names.map(name => [name, limits[name] as number | undefined])),
		});
		return new GpuContext(device, info, when_lost);
	}

	protected override free(): void {
		this.lost = true;
		this.device.destroy();
	}

	/** @throws EIO when the device is lost */
	public assert_usable(): void {
		if (this.lost) throw withErrno('EIO');
	}

	/**
	 * Do something with the device that it only says later whether it worked.
	 * @returns the result, which can't be used if there is a `failure`
	 */
	public attempt<T>(action: () => T): { result: T | undefined; failure: Promise<GpuFailure | undefined> } {
		const { device } = this;
		for (const scope of scopes) device.pushErrorScope(scope);

		let result: T | undefined;
		let thrown: GpuFailure | undefined;

		try {
			result = action();
		} catch (error) {
			const { errno, message } = error as Error & { errno?: Errno };
			thrown = { code: errno ?? Errno.EINVAL, message };
		}

		const popped = scopes.toReversed().map(async scope => {
			const error = await device.popErrorScope();
			return error ? { code: scope_errors[scope], message: error.message } : undefined;
		});

		return {
			result,
			failure: Promise.all(popped).then(
				failures => {
					if (this.lost) return { code: Errno.EIO, message: 'The GPU was reset' };
					return thrown ?? failures.find(Boolean);
				},
				error => ({ code: Errno.EIO, message: String(error) })
			),
		};
	}
}
