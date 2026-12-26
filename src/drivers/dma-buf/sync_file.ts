// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/dma-buf/sync_file.c` */
import { O_CLOEXEC } from '@zenfs/linux/uapi/abi';
import type { SyncFileInfoRequest, SyncMergeRequest } from '@zenfs/linux/uapi/sync_file';
import { SyncFenceInfo, SyncFileCommand } from '@zenfs/linux/uapi/sync_file';
import { withErrno } from 'kerium';
import { anon_inode_getfd } from '../../fs/anon_inodes.js';
import type { DeviceIoctlContext, FileOperations } from '../../fs/devtmpfs.js';
import { EPOLLIN } from '../../fs/devtmpfs.js';
import { DeviceHandle, fget } from '../../fs/file.js';
import type { Process } from '../../process.js';
import { WaitQueue } from '../../wait.js';
import type { DmaFence } from './dma-fence.js';
import { DmaFenceArray } from './dma-fence.js';

/** A fence that has a descriptor, i.e. `struct sync_file` */
class SyncFile {
	public readonly wait = new WaitQueue();
	public readonly stop: () => void;

	public constructor(
		public readonly fence: DmaFence,
		public readonly name: string = `${fence.driver_name}-${fence.timeline_name}${fence.context}-${fence.seqno}`
	) {
		this.stop = fence.on_signal(() => this.wait.wake_up());
	}
}

const nanoseconds = (time: number): bigint => BigInt(Math.round(time * 1e6));

function fence_info({ timeline_name, driver_name, status, timestamp }: DmaFence): Uint8Array {
	const info = Object.assign(new SyncFenceInfo(), { obj_name: timeline_name, driver_name, status, timestamp_ns: nanoseconds(timestamp) });
	return new Uint8Array(info.buffer, info.byteOffset, SyncFenceInfo.size);
}

const sync_file_ops: FileOperations<SyncFile> = {
	stream: true,
	release: ({ private_data }) => private_data.stop(),
	poll: ({ private_data }) => (private_data.fence.signaled ? EPOLLIN : 0),
	poll_wait: ({ private_data }) => private_data.wait,
	ioctl: {
		[SyncFileCommand.FileInfo](context, { private_data: { fence, name } }, request: SyncFileInfoRequest) {
			if (request.flags || request.pad) throw withErrno('EINVAL');
			const fences = [...fence.unwrap()];
			const answer = { ...request, name, status: fence.status, num_fences: fences.length, sync_fence_info: undefined };
			if (!request.num_fences) return answer;
			if (request.num_fences < fences.length) throw withErrno('EINVAL');

			const infos = new Uint8Array(fences.length * SyncFenceInfo.size);
			for (const [i, each] of fences.entries()) infos.set(fence_info(each), i * SyncFenceInfo.size);
			return { ...answer, sync_fence_info: infos };
		},
		[SyncFileCommand.Merge]({ process }: DeviceIoctlContext, { private_data: { fence } }, request: SyncMergeRequest) {
			if (request.flags || request.pad) throw withErrno('EINVAL');
			if (!process) throw withErrno('ENOTSUP');
			const other = sync_file_get_fence(process, request.fd2);
			if (!other) throw withErrno('ENOENT');
			const merged = new SyncFile(new DmaFenceArray([fence, other]), request.name);
			return { ...request, fence: install(process, merged) };
		},
	},
};

function install(process: Process, sync_file: SyncFile): number {
	return anon_inode_getfd(process, 'sync_file', sync_file_ops, sync_file, O_CLOEXEC);
}

/** Give a fence a descriptor that can be polled, i.e. `sync_file_create` and `fd_install` */
export function sync_file_create(process: Process, fence: DmaFence): number {
	return install(process, new SyncFile(fence));
}

/** @returns nothing when the descriptor isn't a fence's */
export function sync_file_get_fence(process: Process, fd: number): DmaFence | undefined {
	if (!process.context.descriptors.has(fd)) return;
	const handle = fget(process.context, fd);
	const data: unknown = handle instanceof DeviceHandle ? handle.file.private_data : undefined;
	return data instanceof SyncFile ? data.fence : undefined;
}
