// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/gpu/drm/drm_gem.c` */
import type { DrmGemClose } from '@zenfs/linux/uapi/drm';
import { withErrno } from 'kerium';
import type { DeviceMapping } from '../../../fs/devtmpfs.js';
import { RefCounted } from '../../../kref.js';
import { pageSize } from '../../../mm/nommu.js';
import type { DmaBuf } from '../../dma-buf/dma-buf.js';
import type { DrmDevice } from './drm_drv.js';
import type { DrmFile } from './drm_file.js';

/** Where the offsets for `mmap` start. Nothing that is in the first 4 GiB is one, like on Linux with 64 bits. */
const firstOffset = 2 ** 32;

let next_offset = firstOffset;

/** Memory of a graphics card, i.e. `struct drm_gem_object` */
export abstract class GemObject extends RefCounted {
	/** What `mmap` finds the object by, once there is one */
	protected offset?: number;

	/** Set while the object has a descriptor or something else that knows it by one */
	public dma_buf?: DmaBuf;

	public constructor(
		public readonly dev: DrmDevice,
		/** In bytes */
		public readonly size: number
	) {
		super();
	}

	/** Use the memory of a program for the object, i.e. `funcs->mmap` @returns what to call when it is unmapped */
	public mmap?(file: DrmFile, area: DeviceMapping): () => void;

	/** The offset to map the object with, i.e. `drm_gem_create_mmap_offset` @throws EINVAL when it can't be mapped */
	public mmap_offset(): number {
		if (!this.mmap) throw withErrno('EINVAL');
		if (this.offset === undefined) {
			this.offset = next_offset;
			next_offset += Math.ceil(this.size / pageSize) * pageSize;
			this.dev.vma_offsets.set(this.offset, this);
		}
		return this.offset;
	}

	protected override free(): void {
		if (this.offset !== undefined) this.dev.vma_offsets.delete(this.offset);
	}
}

/** Give a file a handle, which has a reference of its own, i.e. `drm_gem_handle_create` */
export function drm_gem_handle_create(file: DrmFile, object: GemObject): number {
	return file.objects.allocate(object.ref());
}

/** @throws ENOENT when the file doesn't have the handle */
export function drm_gem_object_lookup(file: DrmFile, handle: number): GemObject {
	const object = file.objects.get(handle);
	if (!object) throw withErrno('ENOENT');
	return object;
}

/** `DRM_IOCTL_GEM_CLOSE` */
export function drm_gem_close(file: DrmFile, { handle }: DrmGemClose): void {
	const object = file.objects.get(handle);
	if (!object) throw withErrno('EINVAL');
	file.objects.delete(handle);
	object.unref();
}

/** Close every handle that a file has */
export function drm_gem_release(file: DrmFile): void {
	for (const object of file.objects.values()) object.unref();
	file.objects.clear();
}

export function drm_gem_mmap(file: DrmFile, area: DeviceMapping): () => void {
	const { dev } = file;
	if (dev.unplugged) throw withErrno('ENODEV');

	const object = dev.vma_offsets.get(area.offset);
	if (!object?.mmap) throw withErrno('EINVAL');
	if (![...file.objects.values()].includes(object)) throw withErrno('EACCES');
	if (!area.shared || area.memory.byteLength > Math.ceil(object.size / pageSize) * pageSize) throw withErrno('EINVAL');

	const close = object.mmap(file, area);
	object.ref();

	return () => {
		close();
		object.unref();
	};
}
