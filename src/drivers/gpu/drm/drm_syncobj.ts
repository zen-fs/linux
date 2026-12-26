// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/gpu/drm/drm_syncobj.c` */
import { O_CLOEXEC } from '@zenfs/linux/uapi/abi';
import type {
	DrmSyncobjArrayRequest,
	DrmSyncobjCreate,
	DrmSyncobjDestroy,
	DrmSyncobjHandle,
	DrmSyncobjTimelineArrayRequest,
	DrmSyncobjTimelineWaitRequest,
	DrmSyncobjTransfer,
	DrmSyncobjWaitRequest,
} from '@zenfs/linux/uapi/drm';
import { DrmSyncobjCreateFlag, DrmSyncobjHandleFlag, DrmSyncobjQueryFlag, DrmSyncobjWaitFlag } from '@zenfs/linux/uapi/drm';
import type { StructValue } from '@zenfs/linux/uapi/ioctl';
import { withErrno } from 'kerium';
import { anon_inode_getfd } from '../../../fs/anon_inodes.js';
import type { FileOperations } from '../../../fs/devtmpfs.js';
import { DeviceHandle, fget } from '../../../fs/file.js';
import { ktime_get } from '../../../timer.js';
import { wait_event_any, WaitQueue } from '../../../wait.js';
import type { DmaFence } from '../../dma-buf/dma-fence.js';
import { dma_fence_stub, DmaFenceChain } from '../../dma-buf/dma-fence.js';
import { sync_file_create, sync_file_get_fence } from '../../dma-buf/sync_file.js';
import type { DrmFile } from './drm_file.js';
import type { DrmIoctlContext } from './drm_ioctl.js';
import { process_of } from './drm_ioctl.js';

/** How long to wait for something to be submitted, in milliseconds, i.e. `DRM_SYNCOBJ_WAIT_FOR_SUBMIT_TIMEOUT` */
const submitTimeout = 5000;

/** Somewhere to put a fence, i.e. `struct drm_syncobj` */
export class DrmSyncobj {
	/** Woken when there is another fence, and when one is signaled */
	public readonly queue = new WaitQueue();

	#fence?: DmaFence;

	public get fence(): DmaFence | undefined {
		return this.#fence;
	}

	/** i.e. `drm_syncobj_replace_fence` */
	public set fence(fence: DmaFence | undefined) {
		this.#fence = fence;
		this.queue.wake_up();
		fence?.on_signal(() => this.queue.wake_up());
	}

	/** Add a point to the timeline, or replace the fence when it is 0 */
	public add_point(fence: DmaFence, point: bigint): void {
		this.fence = point ? new DmaFenceChain(this.#fence, fence, point) : fence;
	}

	/** The fence for a point, or just the fence when it is 0 @returns nothing when there isn't one yet */
	public find(point: bigint): DmaFence | undefined {
		if (!point) return this.#fence;
		return this.#fence instanceof DmaFenceChain ? this.#fence.find(point) : undefined;
	}
}

/** @throws ENOENT when the file doesn't have the handle */
export function drm_syncobj_find(file: DrmFile, handle: number): DrmSyncobj {
	const syncobj = file.syncobjs.get(handle);
	if (!syncobj) throw withErrno('ENOENT');
	return syncobj;
}

/**
 * i.e. `drm_syncobj_find_fence`
 * @throws ENOENT when the file doesn't have the handle
 * @throws EINVAL when there is no fence yet
 */
export function drm_syncobj_find_fence(file: DrmFile, handle: number, point: bigint): DmaFence {
	const fence = drm_syncobj_find(file, handle).find(point);
	if (!fence) throw withErrno('EINVAL');
	return fence;
}

/** `DRM_IOCTL_SYNCOBJ_CREATE` */
export function create(file: DrmFile, { flags }: StructValue<DrmSyncobjCreate>): object {
	if (flags & ~DrmSyncobjCreateFlag.Signaled) throw withErrno('EINVAL');
	const syncobj = new DrmSyncobj();
	if (flags & DrmSyncobjCreateFlag.Signaled) syncobj.fence = dma_fence_stub();
	return { handle: file.syncobjs.allocate(syncobj), flags };
}

/** `DRM_IOCTL_SYNCOBJ_DESTROY` */
export function destroy(file: DrmFile, { handle, pad }: StructValue<DrmSyncobjDestroy>): void {
	if (pad || !file.syncobjs.delete(handle)) throw withErrno('EINVAL');
}

const syncobj_file_ops: FileOperations<DrmSyncobj> = {};

const handle_flags = DrmSyncobjHandleFlag.SyncFile | DrmSyncobjHandleFlag.Timeline;

function check_handle_request({ flags, pad, point }: StructValue<DrmSyncobjHandle>): void {
	if (pad || flags & ~handle_flags) throw withErrno('EINVAL');
	if (point && !(flags & DrmSyncobjHandleFlag.SyncFile)) throw withErrno('EINVAL');
}

/** `DRM_IOCTL_SYNCOBJ_HANDLE_TO_FD` */
export function handle_to_fd(file: DrmFile, request: StructValue<DrmSyncobjHandle>, context: DrmIoctlContext): object {
	check_handle_request(request);
	const { handle, flags, point } = request;
	const process = process_of(context);

	if (flags & DrmSyncobjHandleFlag.SyncFile) {
		const fence = drm_syncobj_find_fence(file, handle, flags & DrmSyncobjHandleFlag.Timeline ? point : 0n);
		return { ...request, fd: sync_file_create(process, fence) };
	}

	const syncobj = file.syncobjs.get(handle);
	if (!syncobj) throw withErrno('EINVAL');
	return { ...request, fd: anon_inode_getfd(process, 'syncobj_file', syncobj_file_ops, syncobj, O_CLOEXEC) };
}

/** `DRM_IOCTL_SYNCOBJ_FD_TO_HANDLE` */
export function fd_to_handle(file: DrmFile, request: StructValue<DrmSyncobjHandle>, context: DrmIoctlContext): object {
	check_handle_request(request);
	const { handle, flags, point, fd } = request;
	const process = process_of(context);

	if (flags & DrmSyncobjHandleFlag.SyncFile) {
		const fence = sync_file_get_fence(process, fd);
		if (!fence) throw withErrno('EINVAL');
		drm_syncobj_find(file, handle).add_point(fence, flags & DrmSyncobjHandleFlag.Timeline ? point : 0n);
		return request;
	}

	const opened = process.context.descriptors.has(fd) ? fget(process.context, fd) : undefined;
	const data: unknown = opened instanceof DeviceHandle ? opened.file.private_data : undefined;
	if (!(data instanceof DrmSyncobj)) throw withErrno('EINVAL');
	return { ...request, handle: file.syncobjs.allocate(data) };
}

/** Find all of the objects in an array, i.e. `drm_syncobj_array_find` */
function find_all(file: DrmFile, handles: Uint32Array | undefined): DrmSyncobj[] {
	if (!handles) throw withErrno('EFAULT');
	return Array.from(handles, handle => drm_syncobj_find(file, handle));
}

/** How long there is until a time in nanoseconds, in milliseconds, i.e. `drm_timeout_abs_to_jiffies` */
function time_until(time: bigint): number {
	return time ? Math.max(0, Number(time) / 1e6 - ktime_get()) : 0;
}

const available_flags = DrmSyncobjWaitFlag.WaitForSubmit | DrmSyncobjWaitFlag.WaitAvailable;

/** i.e. `drm_syncobj_array_wait_timeout` @returns which object was signaled first */
async function wait_for(
	syncobjs: DrmSyncobj[],
	points: BigUint64Array | undefined,
	flags: number,
	timeout: bigint,
	{ nowait, process }: DrmIoctlContext
): Promise<number> {
	const fences = syncobjs.map((syncobj, i) => syncobj.find(points?.[i] ?? 0n));
	if (fences.includes(undefined) && !(flags & available_flags)) throw withErrno('EINVAL');

	const take_fences = (): void => syncobjs.forEach((syncobj, i) => (fences[i] ??= syncobj.find(points?.[i] ?? 0n)));
	const is_done = (syncobj: DrmSyncobj, i: number): boolean => !!fences[i] && (!!(flags & DrmSyncobjWaitFlag.WaitAvailable) || fences[i].signaled);
	const is_ready = (): boolean => (flags & DrmSyncobjWaitFlag.WaitAll ? syncobjs.every(is_done) : syncobjs.some(is_done));

	const first = syncobjs.findIndex(is_done);
	if (is_ready()) return first;

	const remaining = time_until(timeout);
	if (remaining && nowait) throw withErrno('ENOTSUP');

	const queues = [...new Set(syncobjs.map(({ queue }) => queue))];
	// The object can have another fence by the time that this wakes up
	const stop = queues.map(queue => queue.wait_with(take_fences));

	try {
		if (!(await wait_event_any(queues, is_ready, process, remaining))) throw withErrno('ETIME');
	} finally {
		for (const remove of stop) remove();
	}

	return flags & DrmSyncobjWaitFlag.WaitAll ? first : syncobjs.findIndex(is_done);
}

const wait_flags = DrmSyncobjWaitFlag.WaitAll | DrmSyncobjWaitFlag.WaitForSubmit | DrmSyncobjWaitFlag.WaitDeadline;

/** `DRM_IOCTL_SYNCOBJ_WAIT` */
export async function wait(file: DrmFile, request: DrmSyncobjWaitRequest, context: DrmIoctlContext): Promise<object | undefined> {
	const { flags, timeout_nsec, count_handles, handles } = request;
	if (flags & ~wait_flags) throw withErrno('EINVAL');
	if (!count_handles) return;
	return { ...request, first_signaled: await wait_for(find_all(file, handles), undefined, flags, timeout_nsec, context) };
}

/** `DRM_IOCTL_SYNCOBJ_TIMELINE_WAIT` */
export async function timeline_wait(file: DrmFile, request: DrmSyncobjTimelineWaitRequest, context: DrmIoctlContext): Promise<object | undefined> {
	const { flags, timeout_nsec, count_handles, handles, points } = request;
	if (flags & ~(wait_flags | DrmSyncobjWaitFlag.WaitAvailable)) throw withErrno('EINVAL');
	if (!count_handles) return;
	return { ...request, first_signaled: await wait_for(find_all(file, handles), points, flags, timeout_nsec, context) };
}

/** `DRM_IOCTL_SYNCOBJ_RESET` */
export function reset(file: DrmFile, { handles, count_handles, pad }: DrmSyncobjArrayRequest): void {
	if (pad || !count_handles) throw withErrno('EINVAL');
	for (const syncobj of find_all(file, handles)) syncobj.fence = undefined;
}

/** `DRM_IOCTL_SYNCOBJ_SIGNAL` */
export function signal(file: DrmFile, { handles, count_handles, pad }: DrmSyncobjArrayRequest): void {
	if (pad || !count_handles) throw withErrno('EINVAL');
	for (const syncobj of find_all(file, handles)) syncobj.fence = dma_fence_stub();
}

/** `DRM_IOCTL_SYNCOBJ_TIMELINE_SIGNAL` */
export function timeline_signal(file: DrmFile, { handles, points, count_handles, flags }: DrmSyncobjTimelineArrayRequest): void {
	if (flags || !count_handles) throw withErrno('EINVAL');
	for (const [i, syncobj] of find_all(file, handles).entries()) {
		syncobj.fence = new DmaFenceChain(syncobj.fence, dma_fence_stub(), points?.[i] ?? 0n);
	}
}

/** `DRM_IOCTL_SYNCOBJ_QUERY` */
export function query(file: DrmFile, request: DrmSyncobjTimelineArrayRequest): object {
	const { handles, count_handles, flags } = request;
	if (flags & ~DrmSyncobjQueryFlag.LastSubmitted || !count_handles) throw withErrno('EINVAL');

	const points = find_all(file, handles).map(({ fence }) => {
		if (!(fence instanceof DmaFenceChain)) return 0n;
		return flags & DrmSyncobjQueryFlag.LastSubmitted ? fence.seqno : fence.completed;
	});
	return { ...request, points: new BigUint64Array(points) };
}

/** `DRM_IOCTL_SYNCOBJ_TRANSFER` */
export async function transfer(file: DrmFile, request: StructValue<DrmSyncobjTransfer>, { nowait, process }: DrmIoctlContext): Promise<void> {
	const { src_handle, dst_handle, src_point, dst_point, flags, pad } = request;
	if (pad) throw withErrno('EINVAL');

	const destination = drm_syncobj_find(file, dst_handle);
	const source = drm_syncobj_find(file, src_handle);
	if (flags & ~DrmSyncobjWaitFlag.WaitForSubmit) throw withErrno('EINVAL');

	if (!source.find(src_point)) {
		if (!(flags & DrmSyncobjWaitFlag.WaitForSubmit)) throw withErrno('EINVAL');
		if (nowait) throw withErrno('ENOTSUP');
		if (!(await wait_event_any([source.queue], () => !!source.find(src_point), process, submitTimeout))) throw withErrno('ETIME');
	}

	destination.add_point(source.find(src_point)!, dst_point);
}
