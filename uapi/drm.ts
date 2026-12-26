// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The ioctls that every DRM driver has.
 * The structures have the layout they have for programs with 32-bit pointers.
 * @see `<linux>/include/uapi/drm/drm.h`
 */
import { struct, types as t } from 'memium';
import type { StructArrays, StructValue } from './ioctl.js';
import { _IO, _IOC_ANY_SIZE, _IOC_DIR, _IOC_READ, _IOR, _IOW, _IOWR, define_ioctl, struct_layout } from './ioctl.js';

export const DRM_IOCTL_BASE = 0x64;

/** What the ioctls of drivers start from */
export const DRM_COMMAND_BASE = 0x40,
	/** The number after the last ioctl of a driver */
	DRM_COMMAND_END = 0xa0;

export const DRM_IO = (nr: number): number => _IO(DRM_IOCTL_BASE, nr);
export const DRM_IOR = (nr: number, size: number): number => _IOR(DRM_IOCTL_BASE, nr, size);
export const DRM_IOW = (nr: number, size: number): number => _IOW(DRM_IOCTL_BASE, nr, size);
export const DRM_IOWR = (nr: number, size: number): number => _IOWR(DRM_IOCTL_BASE, nr, size);

export class DrmVersion extends struct('drm_version', {
	version_major: t.int32,
	version_minor: t.int32,
	version_patchlevel: t.int32,
	name_len: t.uint32,
	name: t.uint32,
	date_len: t.uint32,
	date: t.uint32,
	desc_len: t.uint32,
	desc: t.uint32,
}) {}

export class DrmUnique extends struct('drm_unique', { unique_len: t.uint32, unique: t.uint32 }) {}

export class DrmSetVersion extends struct('drm_set_version', {
	drm_di_major: t.int32,
	drm_di_minor: t.int32,
	drm_dd_major: t.int32,
	drm_dd_minor: t.int32,
}) {}

export class DrmGemClose extends struct('drm_gem_close', { handle: t.uint32, pad: t.uint32 }) {}

/** Also used for `struct drm_set_client_cap` */
export class DrmGetCap extends struct('drm_get_cap', { capability: t.uint64, value: t.uint64 }) {}

export class DrmPrimeHandle extends struct('drm_prime_handle', { handle: t.uint32, flags: t.uint32, fd: t.int32 }) {}

export class DrmSyncobjCreate extends struct('drm_syncobj_create', { handle: t.uint32, flags: t.uint32 }) {}

export class DrmSyncobjDestroy extends struct('drm_syncobj_destroy', { handle: t.uint32, pad: t.uint32 }) {}

export class DrmSyncobjHandle extends struct('drm_syncobj_handle', {
	handle: t.uint32,
	flags: t.uint32,
	fd: t.int32,
	pad: t.uint32,
	point: t.uint64,
}) {}

export class DrmSyncobjWait extends struct('drm_syncobj_wait', {
	handles: t.uint64,
	/** In nanoseconds of `CLOCK_MONOTONIC` */
	timeout_nsec: t.int64,
	count_handles: t.uint32,
	flags: t.uint32,
	first_signaled: t.uint32,
	pad: t.uint32,
	deadline_nsec: t.uint64,
}) {}

export class DrmSyncobjTimelineWait extends struct('drm_syncobj_timeline_wait', {
	handles: t.uint64,
	points: t.uint64,
	/** In nanoseconds of `CLOCK_MONOTONIC` */
	timeout_nsec: t.int64,
	count_handles: t.uint32,
	flags: t.uint32,
	first_signaled: t.uint32,
	pad: t.uint32,
	deadline_nsec: t.uint64,
}) {}

export class DrmSyncobjArray extends struct('drm_syncobj_array', { handles: t.uint64, count_handles: t.uint32, pad: t.uint32 }) {}

export class DrmSyncobjTimelineArray extends struct('drm_syncobj_timeline_array', {
	handles: t.uint64,
	points: t.uint64,
	count_handles: t.uint32,
	flags: t.uint32,
}) {}

export class DrmSyncobjTransfer extends struct('drm_syncobj_transfer', {
	src_handle: t.uint32,
	dst_handle: t.uint32,
	src_point: t.uint64,
	dst_point: t.uint64,
	flags: t.uint32,
	pad: t.uint32,
}) {}

export class DrmSetClientName extends struct('drm_set_client_name', { name_len: t.uint64, name: t.uint64 }) {}

/** A structure where drivers get arrays in place of the pointers to them */
type WithArrays<T, Arrays> = Omit<StructValue<T>, keyof Arrays> & Arrays;

export type DrmSyncobjWaitRequest = WithArrays<DrmSyncobjWait, { handles?: Uint32Array }>;
export type DrmSyncobjTimelineWaitRequest = WithArrays<DrmSyncobjTimelineWait, { handles?: Uint32Array; points?: BigUint64Array }>;
export type DrmSyncobjArrayRequest = WithArrays<DrmSyncobjArray, { handles?: Uint32Array }>;
export type DrmSyncobjTimelineArrayRequest = WithArrays<DrmSyncobjTimelineArray, { handles?: Uint32Array; points?: BigUint64Array }>;
export type DrmSetClientNameRequest = WithArrays<DrmSetClientName, { name?: Uint8Array }>;

/** `DRM_IOCTL_*` */
export enum DrmCommand {
	Version = DRM_IOWR(0x00, DrmVersion.size),
	GetUnique = DRM_IOWR(0x01, DrmUnique.size),
	SetVersion = DRM_IOWR(0x07, DrmSetVersion.size),
	GemClose = DRM_IOW(0x09, DrmGemClose.size),
	GetCap = DRM_IOWR(0x0c, DrmGetCap.size),
	SetClientCap = DRM_IOW(0x0d, DrmGetCap.size),
	PrimeHandleToFd = DRM_IOWR(0x2d, DrmPrimeHandle.size),
	PrimeFdToHandle = DRM_IOWR(0x2e, DrmPrimeHandle.size),
	SyncobjCreate = DRM_IOWR(0xbf, DrmSyncobjCreate.size),
	SyncobjDestroy = DRM_IOWR(0xc0, DrmSyncobjDestroy.size),
	SyncobjHandleToFd = DRM_IOWR(0xc1, DrmSyncobjHandle.size),
	SyncobjFdToHandle = DRM_IOWR(0xc2, DrmSyncobjHandle.size),
	SyncobjWait = DRM_IOWR(0xc3, DrmSyncobjWait.size),
	SyncobjReset = DRM_IOWR(0xc4, DrmSyncobjArray.size),
	SyncobjSignal = DRM_IOWR(0xc5, DrmSyncobjArray.size),
	SyncobjTimelineWait = DRM_IOWR(0xca, DrmSyncobjTimelineWait.size),
	SyncobjQuery = DRM_IOWR(0xcb, DrmSyncobjTimelineArray.size),
	SyncobjTransfer = DRM_IOWR(0xcc, DrmSyncobjTransfer.size),
	SyncobjTimelineSignal = DRM_IOWR(0xcd, DrmSyncobjTimelineArray.size),
	SetClientName = DRM_IOWR(0xd1, DrmSetClientName.size),
}

/** `DRM_CAP_*` */
export enum DrmCapability {
	DumbBuffer = 0x1,
	Prime = 0x5,
	TimestampMonotonic = 0x6,
	Syncobj = 0x13,
	SyncobjTimeline = 0x14,
}

/** `DRM_PRIME_CAP_*` */
export enum DrmPrimeCapability {
	Import = 1 << 0,
	Export = 1 << 1,
}

/** `DRM_SYNCOBJ_CREATE_*` */
export enum DrmSyncobjCreateFlag {
	Signaled = 1 << 0,
}

/** `DRM_SYNCOBJ_WAIT_FLAGS_*` */
export enum DrmSyncobjWaitFlag {
	WaitAll = 1 << 0,
	/** Wait for something to signal the sync object to be submitted, instead of failing when there is nothing yet */
	WaitForSubmit = 1 << 1,
	/** Only wait for that, and not for it to be done */
	WaitAvailable = 1 << 2,
	WaitDeadline = 1 << 3,
}

/** `DRM_SYNCOBJ_{HANDLE_TO_FD,FD_TO_HANDLE}_FLAGS_*` */
export enum DrmSyncobjHandleFlag {
	SyncFile = 1 << 0,
	Timeline = 1 << 1,
}

/** `DRM_SYNCOBJ_QUERY_FLAGS_*` */
export enum DrmSyncobjQueryFlag {
	LastSubmitted = 1 << 0,
}

export const DRM_SYNCOBJ_MAX_HANDLES = 1024 * 1024;

/** In bytes */
export const DRM_CLIENT_NAME_MAX_LEN = 64;

/** Declare how an ioctl of a DRM driver is encoded. Its structure can have any size, like Linux allows. */
export function define_drm_ioctl<T extends object>(
	command: number,
	Struct: { new (buffer: ArrayBufferLike, offset: number): T; readonly size: number },
	arrays: StructArrays<T> = {}
): void {
	const { argument, answer, pointers } = struct_layout(Struct, arrays);
	define_ioctl(_IOC_ANY_SIZE(command), { argument, answer: _IOC_DIR(command) & _IOC_READ ? answer : undefined, pointers });
}

const handles = { type: Uint32Array, count: 'count_handles', max: DRM_SYNCOBJ_MAX_HANDLES } as const;
const points = { type: BigUint64Array, count: 'count_handles' } as const;

define_drm_ioctl(DrmCommand.Version, DrmVersion, {
	name: { type: Uint8Array, count: 'name_len', out: true },
	date: { type: Uint8Array, count: 'date_len', out: true },
	desc: { type: Uint8Array, count: 'desc_len', out: true },
});
define_drm_ioctl(DrmCommand.GetUnique, DrmUnique, { unique: { type: Uint8Array, count: 'unique_len', out: true } });
define_drm_ioctl(DrmCommand.SetVersion, DrmSetVersion);
define_drm_ioctl(DrmCommand.GemClose, DrmGemClose);
define_drm_ioctl(DrmCommand.GetCap, DrmGetCap);
define_drm_ioctl(DrmCommand.SetClientCap, DrmGetCap);
define_drm_ioctl(DrmCommand.PrimeHandleToFd, DrmPrimeHandle);
define_drm_ioctl(DrmCommand.PrimeFdToHandle, DrmPrimeHandle);
define_drm_ioctl(DrmCommand.SyncobjCreate, DrmSyncobjCreate);
define_drm_ioctl(DrmCommand.SyncobjDestroy, DrmSyncobjDestroy);
define_drm_ioctl(DrmCommand.SyncobjHandleToFd, DrmSyncobjHandle);
define_drm_ioctl(DrmCommand.SyncobjFdToHandle, DrmSyncobjHandle);
define_drm_ioctl(DrmCommand.SyncobjWait, DrmSyncobjWait, { handles });
define_drm_ioctl(DrmCommand.SyncobjReset, DrmSyncobjArray, { handles });
define_drm_ioctl(DrmCommand.SyncobjSignal, DrmSyncobjArray, { handles });
define_drm_ioctl(DrmCommand.SyncobjTimelineWait, DrmSyncobjTimelineWait, { handles, points });
define_drm_ioctl(DrmCommand.SyncobjQuery, DrmSyncobjTimelineArray, { handles, points: { ...points, out: true } });
define_drm_ioctl(DrmCommand.SyncobjTransfer, DrmSyncobjTransfer);
define_drm_ioctl(DrmCommand.SyncobjTimelineSignal, DrmSyncobjTimelineArray, { handles, points });
define_drm_ioctl(DrmCommand.SetClientName, DrmSetClientName, { name: { type: Uint8Array, count: 'name_len', max: DRM_CLIENT_NAME_MAX_LEN } });
