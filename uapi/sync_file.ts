// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The ioctls of descriptors that are fences.
 * @see `<linux>/include/uapi/linux/sync_file.h`
 */
import { struct, types as t } from 'memium';
import { cstring } from './abi.js';
import type { StructValue } from './ioctl.js';
import { _IOWR, define_ioctl, struct_layout } from './ioctl.js';

export class SyncMergeData extends struct('sync_merge_data', {
	name: cstring(32),
	fd2: t.int32,
	/** Set to the new descriptor */
	fence: t.int32,
	flags: t.uint32,
	pad: t.uint32,
}) {}

export class SyncFenceInfo extends struct('sync_fence_info', {
	obj_name: cstring(32),
	driver_name: cstring(32),
	/** 0 while active, 1 when signaled, and a negative errno when that failed */
	status: t.int32,
	flags: t.uint32,
	timestamp_ns: t.uint64,
}) {}

export class SyncFileInfo extends struct('sync_file_info', {
	name: cstring(32),
	status: t.int32,
	flags: t.uint32,
	num_fences: t.uint32,
	pad: t.uint32,
	sync_fence_info: t.uint64,
}) {}

export type SyncMergeRequest = StructValue<SyncMergeData>;

export type SyncFileInfoRequest = Omit<StructValue<SyncFileInfo>, 'sync_fence_info'>;

export enum SyncFileCommand {
	Merge = _IOWR('>', 3, SyncMergeData.size),
	FileInfo = _IOWR('>', 4, SyncFileInfo.size),
}

define_ioctl(SyncFileCommand.Merge, struct_layout(SyncMergeData));
define_ioctl(
	SyncFileCommand.FileInfo,
	struct_layout(SyncFileInfo, { sync_fence_info: { type: Uint8Array, count: 'num_fences', stride: SyncFenceInfo.size, out: true } })
);
