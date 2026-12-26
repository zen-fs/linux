// SPDX-License-Identifier: LGPL-3.0-or-later
import { Errno } from 'kerium';
import { HandleTable } from '../drm_file.js';
import type { GpuContext, GpuFailure } from './context.js';
import type { GpuObject } from './objects.js';
import type { GpuJob } from './submit.js';

/** What the driver keeps for each open file */
export class GpuFile {
	/** Set once the file uses the GPU. A file that lost its device doesn't get another one. */
	public context?: GpuContext;

	/** Everything that doesn't have a GEM handle */
	public readonly objects = new HandleTable<GpuObject>();

	/** The submissions that haven't started, which they do in order */
	public readonly waiting: GpuJob[] = [];

	/** The number of the last submission */
	public sequence: bigint = 0n;

	/** Settles when every submission until now is done */
	public finished: Promise<void> = Promise.resolve();

	/** Whether the file was released. What was still being made for it then isn't needed anymore. */
	public closed: boolean = false;

	/** What went wrong since the program last asked */
	protected failures: { sequence: bigint; count: number; first?: GpuFailure } = { sequence: 0n, count: 0 };

	/** @param sequence the submission that failed, or 0 when it was something else */
	public failed(failure: GpuFailure, sequence: bigint = 0n): void {
		this.failures.first ??= failure;
		if (!this.failures.count++) this.failures.sequence = sequence;
	}

	public take_error(): { sequence: bigint; code: number; count: number; message: string } {
		const { sequence, count, first } = this.failures;
		this.failures = { sequence: 0n, count: 0 };
		return { sequence, count, code: first?.code ?? 0, message: first?.message ?? '' };
	}

	public release(): void {
		this.closed = true;
		for (const job of this.waiting.splice(0)) job.cancel(Errno.ECANCELED);
		for (const object of this.objects.values()) object.unref();
		this.objects.clear();
		this.context?.unref();
	}
}
