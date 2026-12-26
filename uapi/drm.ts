// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The ioctls that every DRM driver has.
 * The structures have the layout they have for programs with 32-bit pointers.
 * @see `<linux>/include/uapi/drm/drm.h`
 */
import { struct, types as t } from 'memium';
import type { StructArrays, StructValue } from './ioctl.js';
import { _IO, _IOC_ANY_SIZE, _IOC_DIR, _IOC_READ, _IOR, _IOW, _IOWR, define_ioctl, struct_layout } from './ioctl.js';

export const IOCTL_BASE = 0x64;

/** What the ioctls of drivers start from */
export const COMMAND_BASE = 0x40,
	/** The number after the last ioctl of a driver */
	DRM_COMMAND_END = 0xa0;

export const IO = (nr: number): number => _IO(IOCTL_BASE, nr);
export const IOR = (nr: number, size: number): number => _IOR(IOCTL_BASE, nr, size);
export const IOW = (nr: number, size: number): number => _IOW(IOCTL_BASE, nr, size);
export const IOWR = (nr: number, size: number): number => _IOWR(IOCTL_BASE, nr, size);

export class VersionArgs extends struct('drm_version', {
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

export class Unique extends struct('drm_unique', { unique_len: t.uint32, unique: t.uint32 }) {}

export class SetVersionArgs extends struct('drm_set_version', {
	drm_di_major: t.int32,
	drm_di_minor: t.int32,
	drm_dd_major: t.int32,
	drm_dd_minor: t.int32,
}) {}

export class GemCloseArgs extends struct('drm_gem_close', { handle: t.uint32, pad: t.uint32 }) {}

/** Also used for `struct drm_set_client_cap` */
export class GetCapArgs extends struct('drm_get_cap', { capability: t.uint64, value: t.uint64 }) {}

export class PrimeHandle extends struct('drm_prime_handle', { handle: t.uint32, flags: t.uint32, fd: t.int32 }) {}

export class SyncobjCreateArgs extends struct('drm_syncobj_create', { handle: t.uint32, flags: t.uint32 }) {}

export class SyncobjDestroyArgs extends struct('drm_syncobj_destroy', { handle: t.uint32, pad: t.uint32 }) {}

export class SyncobjHandle extends struct('drm_syncobj_handle', {
	handle: t.uint32,
	flags: t.uint32,
	fd: t.int32,
	pad: t.uint32,
	point: t.uint64,
}) {}

export class SyncobjWaitArgs extends struct('drm_syncobj_wait', {
	handles: t.uint64,
	/** In nanoseconds of `CLOCK_MONOTONIC` */
	timeout_nsec: t.int64,
	count_handles: t.uint32,
	flags: t.uint32,
	first_signaled: t.uint32,
	pad: t.uint32,
	deadline_nsec: t.uint64,
}) {}

export class SyncobjTimelineWaitArgs extends struct('drm_syncobj_timeline_wait', {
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

export class SyncobjArray extends struct('drm_syncobj_array', { handles: t.uint64, count_handles: t.uint32, pad: t.uint32 }) {}

export class SyncobjTimelineArray extends struct('drm_syncobj_timeline_array', {
	handles: t.uint64,
	points: t.uint64,
	count_handles: t.uint32,
	flags: t.uint32,
}) {}

export class SyncobjTransferArgs extends struct('drm_syncobj_transfer', {
	src_handle: t.uint32,
	dst_handle: t.uint32,
	src_point: t.uint64,
	dst_point: t.uint64,
	flags: t.uint32,
	pad: t.uint32,
}) {}

export class SetClientNameArgs extends struct('drm_set_client_name', { name_len: t.uint64, name: t.uint64 }) {}

/** A structure where drivers get arrays in place of the pointers to them */
type WithArrays<T, Arrays> = Omit<StructValue<T>, keyof Arrays> & Arrays;

export type SyncobjWaitRequest = WithArrays<SyncobjWaitArgs, { handles?: Uint32Array }>;
export type SyncobjTimelineWaitRequest = WithArrays<SyncobjTimelineWaitArgs, { handles?: Uint32Array; points?: BigUint64Array }>;
export type SyncobjArrayRequest = WithArrays<SyncobjArray, { handles?: Uint32Array }>;
export type SyncobjTimelineArrayRequest = WithArrays<SyncobjTimelineArray, { handles?: Uint32Array; points?: BigUint64Array }>;
export type SetClientNameRequest = WithArrays<SetClientNameArgs, { name?: Uint8Array }>;

/** `DRM_IOCTL_*` */
export enum Ioctl {
	Version = IOWR(0x00, VersionArgs.size),
	GetUnique = IOWR(0x01, Unique.size),
	SetVersion = IOWR(0x07, SetVersionArgs.size),
	GemClose = IOW(0x09, GemCloseArgs.size),
	GetCap = IOWR(0x0c, GetCapArgs.size),
	SetClientCap = IOW(0x0d, GetCapArgs.size),
	PrimeHandleToFd = IOWR(0x2d, PrimeHandle.size),
	PrimeFdToHandle = IOWR(0x2e, PrimeHandle.size),
	SyncobjCreate = IOWR(0xbf, SyncobjCreateArgs.size),
	SyncobjDestroy = IOWR(0xc0, SyncobjDestroyArgs.size),
	SyncobjHandleToFd = IOWR(0xc1, SyncobjHandle.size),
	SyncobjFdToHandle = IOWR(0xc2, SyncobjHandle.size),
	SyncobjWait = IOWR(0xc3, SyncobjWaitArgs.size),
	SyncobjReset = IOWR(0xc4, SyncobjArray.size),
	SyncobjSignal = IOWR(0xc5, SyncobjArray.size),
	SyncobjTimelineWait = IOWR(0xca, SyncobjTimelineWaitArgs.size),
	SyncobjQuery = IOWR(0xcb, SyncobjTimelineArray.size),
	SyncobjTransfer = IOWR(0xcc, SyncobjTransferArgs.size),
	SyncobjTimelineSignal = IOWR(0xcd, SyncobjTimelineArray.size),
	SetClientName = IOWR(0xd1, SetClientNameArgs.size),
}

/** `DRM_CAP_*` */
export enum Capability {
	DumbBuffer = 0x1,
	Prime = 0x5,
	TimestampMonotonic = 0x6,
	Syncobj = 0x13,
	SyncobjTimeline = 0x14,
}

/** `DRM_PRIME_CAP_*` */
export enum PrimeCapability {
	Import = 1 << 0,
	Export = 1 << 1,
}

/** `DRM_SYNCOBJ_CREATE_*` */
export enum SyncobjCreateFlag {
	Signaled = 1 << 0,
}

/** `DRM_SYNCOBJ_WAIT_FLAGS_*` */
export enum SyncobjWaitFlag {
	WaitAll = 1 << 0,
	/** Wait for something to signal the sync object to be submitted, instead of failing when there is nothing yet */
	WaitForSubmit = 1 << 1,
	/** Only wait for that, and not for it to be done */
	WaitAvailable = 1 << 2,
	WaitDeadline = 1 << 3,
}

/** `DRM_SYNCOBJ_{HANDLE_TO_FD,FD_TO_HANDLE}_FLAGS_*` */
export enum SyncobjHandleFlag {
	SyncFile = 1 << 0,
	Timeline = 1 << 1,
}

/** `DRM_SYNCOBJ_QUERY_FLAGS_*` */
export enum SyncobjQueryFlag {
	LastSubmitted = 1 << 0,
}

export const SYNCOBJ_MAX_HANDLES = 1024 * 1024;

/** In bytes */
export const CLIENT_NAME_MAX_LEN = 64;

/** Declare how an ioctl of a DRM driver is encoded. Its structure can have any size, like Linux allows. */
export function define_ioctl_struct<T extends object>(
	command: number,
	Struct: { new (buffer: ArrayBufferLike, offset: number): T; readonly size: number },
	arrays: StructArrays<T> = {}
): void {
	const { argument, answer, pointers } = struct_layout(Struct, arrays);
	define_ioctl(_IOC_ANY_SIZE(command), { argument, answer: _IOC_DIR(command) & _IOC_READ ? answer : undefined, pointers });
}

const handles = { type: Uint32Array, count: 'count_handles', max: SYNCOBJ_MAX_HANDLES } as const;
const points = { type: BigUint64Array, count: 'count_handles' } as const;

define_ioctl_struct(Ioctl.Version, VersionArgs, {
	name: { type: Uint8Array, count: 'name_len', out: true },
	date: { type: Uint8Array, count: 'date_len', out: true },
	desc: { type: Uint8Array, count: 'desc_len', out: true },
});
define_ioctl_struct(Ioctl.GetUnique, Unique, { unique: { type: Uint8Array, count: 'unique_len', out: true } });
define_ioctl_struct(Ioctl.SetVersion, SetVersionArgs);
define_ioctl_struct(Ioctl.GemClose, GemCloseArgs);
define_ioctl_struct(Ioctl.GetCap, GetCapArgs);
define_ioctl_struct(Ioctl.SetClientCap, GetCapArgs);
define_ioctl_struct(Ioctl.PrimeHandleToFd, PrimeHandle);
define_ioctl_struct(Ioctl.PrimeFdToHandle, PrimeHandle);
define_ioctl_struct(Ioctl.SyncobjCreate, SyncobjCreateArgs);
define_ioctl_struct(Ioctl.SyncobjDestroy, SyncobjDestroyArgs);
define_ioctl_struct(Ioctl.SyncobjHandleToFd, SyncobjHandle);
define_ioctl_struct(Ioctl.SyncobjFdToHandle, SyncobjHandle);
define_ioctl_struct(Ioctl.SyncobjWait, SyncobjWaitArgs, { handles });
define_ioctl_struct(Ioctl.SyncobjReset, SyncobjArray, { handles });
define_ioctl_struct(Ioctl.SyncobjSignal, SyncobjArray, { handles });
define_ioctl_struct(Ioctl.SyncobjTimelineWait, SyncobjTimelineWaitArgs, { handles, points });
define_ioctl_struct(Ioctl.SyncobjQuery, SyncobjTimelineArray, { handles, points: { ...points, out: true } });
define_ioctl_struct(Ioctl.SyncobjTransfer, SyncobjTransferArgs);
define_ioctl_struct(Ioctl.SyncobjTimelineSignal, SyncobjTimelineArray, { handles, points });
define_ioctl_struct(Ioctl.SetClientName, SetClientNameArgs, { name: { type: Uint8Array, count: 'name_len', max: CLIENT_NAME_MAX_LEN } });
