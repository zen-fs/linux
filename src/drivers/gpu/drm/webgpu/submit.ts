// SPDX-License-Identifier: LGPL-3.0-or-later
import type { DrmWebgpuSubmitRequest } from '@zenfs/linux/uapi/webgpu_drm';
import { DrmWebgpuRange, DrmWebgpuSync, GpuRangeFlag, GpuSyncFlag } from '@zenfs/linux/uapi/webgpu_drm';
import { Errno, withErrno } from 'kerium';
import { dma_fence_context_alloc, DmaFence, on_all_signaled } from '../../../dma-buf/dma-fence.js';
import type { DrmFile } from '../drm_file.js';
import { drm_syncobj_find, drm_syncobj_find_fence } from '../drm_syncobj.js';
import type { GpuRecorder, RecordCommand } from './commands.js';
import { read_commands } from './commands.js';
import type { GpuContext, GpuFailure } from './context.js';
import { check_flags, number_of, read_array } from './data.js';
import type { GpuFile } from './file.js';
import type { GpuBuffer, GpuMapping } from './objects.js';
import { GpuBufferUsage, GpuReferences } from './objects.js';

/** `GPUMapMode.READ` */
const mapModeRead = 1;

/** What a submission has to copy from the memory of a program. `data` is that memory itself until the submission has to wait. */
interface Upload {
	buffer: GpuBuffer;
	offset: number;
	data: Uint8Array;
}

interface Download {
	buffer: GpuBuffer;
	offset: number;
	size: number;
	mappings: readonly GpuMapping[];
}

/** When a submission is done, i.e. `struct drm_sched_fence` */
class GpuFence extends DmaFence {
	/** Signaled when the submission is on the queue of the GPU, which does everything in order */
	public readonly started: DmaFence;

	public constructor(
		public readonly gpu: GpuContext,
		context: bigint,
		seqno: bigint
	) {
		super(context, seqno, 'webgpu', 'queue');
		this.started = new DmaFence(context, seqno, 'webgpu', 'queue-start');
	}
}

/** The timeline of each file */
const timelines = new WeakMap<GpuFile, bigint>();

/** Work for the GPU that a program submitted, i.e. `struct drm_sched_job` */
export class GpuJob {
	public readonly fence: GpuFence;

	/** Whether everything that this has to start after is done */
	public ready: boolean = false;

	public constructor(
		protected readonly file: GpuFile,
		protected readonly context: GpuContext,
		public readonly sequence: bigint,
		protected readonly commands: readonly RecordCommand[],
		protected readonly uploads: readonly Upload[],
		protected readonly downloads: readonly Download[],
		protected readonly references: GpuReferences
	) {
		this.fence = new GpuFence(context, timelines.getOrInsertComputed(file, dma_fence_context_alloc), sequence);
		context.ref().running.add(this.fence);
	}

	/** Start once the fences are signaled and the submissions before this one started */
	public start_after(fences: readonly DmaFence[]): void {
		const dependencies = fences
			.flatMap(fence => [...fence.unwrap()])
			.map(fence => (fence instanceof GpuFence && fence.gpu === this.context ? fence.started : fence));

		this.file.waiting.push(this);
		on_all_signaled(dependencies, () => {
			this.ready = true;
			start_jobs(this.file);
		});

		if (this.fence.started.signaled) return;
		for (const upload of this.uploads) upload.data = upload.data.slice();
	}

	/** Give up on work that didn't start */
	public cancel(error: Errno): void {
		this.file.failed({ code: error, message: 'The submission did not start' }, this.sequence);
		this.references.release();
		this.fence.started.signal(error);
		this.finish(error);
	}

	protected finish(error?: Errno): void {
		this.fence.signal(error);
		this.context.running.delete(this.fence);
		this.context.unref();
	}

	/** Put the work on the queue of the GPU */
	public start(): void {
		const { context, file, references, fence, sequence } = this;
		if (context.lost) return this.cancel(Errno.EIO);

		const { result: staging, failure } = context.attempt(() => this.submit());
		references.release();

		const previous = file.finished;
		file.finished = (async () => {
			const failed = (await failure) ?? (await this.copy_back(staging));
			staging?.destroy();
			if (failed) file.failed(failed, sequence);
			// Fences of a timeline are signaled in order
			await previous;
			this.finish(failed?.code);
		})();

		fence.started.signal();
	}

	/** @returns the buffer that downloads end up in, if there are any */
	protected submit(): GPUBuffer | undefined {
		const { device } = this.context;
		const { queue } = device;

		for (const { buffer, offset, data } of this.uploads) queue.writeBuffer(buffer.resource, offset, data);

		const encoder = device.createCommandEncoder();
		const recorder: GpuRecorder = { encoder };
		for (const record of this.commands) record(recorder);

		const size = this.downloads.reduce((total, download) => total + download.size, 0);
		const staging = size ? device.createBuffer({ size, usage: GpuBufferUsage.MapRead | GpuBufferUsage.CopyDestination }) : undefined;

		let end = 0;
		for (const { buffer, offset, size } of this.downloads) {
			encoder.copyBufferToBuffer(buffer.resource, offset, staging!, end, size);
			end += size;
		}

		queue.submit([encoder.finish()]);
		return staging;
	}

	/** Wait for the GPU, and copy what the program wants to see into its memory */
	protected async copy_back(staging: GPUBuffer | undefined): Promise<GpuFailure | undefined> {
		const { context, downloads } = this;

		try {
			if (!staging) {
				await context.device.queue.onSubmittedWorkDone();
				return;
			}

			await staging.mapAsync(mapModeRead);
			const copied = new Uint8Array(staging.getMappedRange());

			let start = 0;
			for (const { mappings, offset, size } of downloads) {
				const data = copied.subarray(start, start + size);
				for (const { memory, closed } of mappings) if (!closed) memory.set(data, offset);
				start += size;
			}
		} catch (error) {
			return { code: Errno.EIO, message: String(error) };
		}
	}
}

/** Start the submissions of a file that don't have to wait for anything */
function start_jobs({ waiting }: GpuFile): void {
	while (waiting[0]?.ready) waiting.shift()!.start();
}

function read_ranges(
	file: DrmFile<GpuFile>,
	references: GpuReferences,
	request: DrmWebgpuSubmitRequest
): { uploads: Upload[]; downloads: Download[] } {
	const uploads: Upload[] = [];
	const downloads: Download[] = [];
	const ranges = { offset: 0, count: request.range_count, stride: request.range_stride };

	for (const { handle, flags, ...range } of read_array(DrmWebgpuRange, request.ranges ?? new Uint8Array(), ranges)) {
		check_flags(flags, GpuRangeFlag.Upload | GpuRangeFlag.Download);
		const buffer = references.buffer(handle);
		const [offset, size] = [range.offset, range.size].map(number_of);
		if (!flags || !size || offset % 4 || size % 4 || offset + size > buffer.size) throw withErrno('EINVAL');

		const mappings = [...buffer.mappings].filter(mapping => mapping.file === file && offset + size <= mapping.memory.byteLength);
		if (!mappings.length) throw withErrno('EINVAL');

		if (flags & GpuRangeFlag.Upload) uploads.push({ buffer, offset, data: mappings.at(-1)!.memory.subarray(offset, offset + size) });
		if (flags & GpuRangeFlag.Download) downloads.push({ buffer, offset, size, mappings });
	}

	return { uploads, downloads };
}

function read_syncs(file: DrmFile<GpuFile>, request: DrmWebgpuSubmitRequest): { fences: DmaFence[]; signal: (fence: DmaFence) => void } {
	const syncs = { offset: 0, count: request.sync_count, stride: request.sync_stride };
	const fences: DmaFence[] = [];
	const signals: ((fence: DmaFence) => void)[] = [];

	for (const { handle, flags, point } of read_array(DrmWebgpuSync, request.syncs ?? new Uint8Array(), syncs)) {
		check_flags(flags, GpuSyncFlag.Wait | GpuSyncFlag.Signal);
		if (!flags) throw withErrno('EINVAL');
		if (flags & GpuSyncFlag.Wait) fences.push(drm_syncobj_find_fence(file, handle, point));
		if (!(flags & GpuSyncFlag.Signal)) continue;
		const syncobj = drm_syncobj_find(file, handle);
		signals.push(fence => syncobj.add_point(fence, point));
	}

	return { fences, signal: fence => signals.forEach(signal => signal(fence)) };
}

/** Submit work to the GPU. This doesn't wait for any of it. */
export function submit(file: DrmFile<GpuFile>, context: GpuContext, request: DrmWebgpuSubmitRequest): object {
	if (request.flags) throw withErrno('EINVAL');
	if (request.commands_size && !request.commands) throw withErrno('EFAULT');

	const { driver_data: gpu_file } = file;
	const references = new GpuReferences(file, context);

	try {
		const { fences, signal } = read_syncs(file, request);
		const { uploads, downloads } = read_ranges(file, references, request);
		const commands = read_commands(request.commands ?? new Uint8Array(), references);

		const job = new GpuJob(gpu_file, context, ++gpu_file.sequence, commands, uploads, downloads, references);
		signal(job.fence);
		job.start_after(fences);
		return { ...request, sequence: job.sequence };
	} catch (error) {
		references.release();
		throw error;
	}
}
