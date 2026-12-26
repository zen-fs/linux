// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/gpu/drm/drm_prime.c` */
import { O_CLOEXEC } from '@zenfs/linux/uapi/abi';
import { O_RDWR } from '@zenfs/core/constants';
import type { DrmPrimeHandle } from '@zenfs/linux/uapi/drm';
import type { StructValue } from '@zenfs/linux/uapi/ioctl';
import { withErrno } from 'kerium';
import { dma_buf_get, DmaBuf } from '../../dma-buf/dma-buf.js';
import type { DrmFile } from './drm_file.js';
import { drm_gem_handle_create, drm_gem_object_lookup, GemObject } from './drm_gem.js';
import type { DrmIoctlContext } from './drm_ioctl.js';
import { process_of } from './drm_ioctl.js';

type Request = StructValue<DrmPrimeHandle>;

function export_object(object: GemObject): DmaBuf {
	object.ref();
	return new DmaBuf(object, object.size, () => {
		object.dma_buf = undefined;
		object.unref();
	});
}

/** `DRM_IOCTL_PRIME_HANDLE_TO_FD` */
export function drm_prime_handle_to_fd(file: DrmFile, request: Request, context: DrmIoctlContext): Request {
	if (request.flags & ~(O_CLOEXEC | O_RDWR)) throw withErrno('EINVAL');
	const process = process_of(context);
	const object = drm_gem_object_lookup(file, request.handle);
	object.dma_buf ??= export_object(object);
	return { ...request, fd: object.dma_buf.install(process, !!(request.flags & O_CLOEXEC)) };
}

/** `DRM_IOCTL_PRIME_FD_TO_HANDLE`. A file always has the same handle for the same memory. */
export function drm_prime_fd_to_handle(file: DrmFile, request: Request, context: DrmIoctlContext): Request {
	const { data } = dma_buf_get(process_of(context), request.fd);
	if (!(data instanceof GemObject) || data.dev !== file.dev) throw withErrno('EINVAL');
	const known = [...file.objects].find(([, object]) => object === data);
	return { ...request, handle: known?.[0] ?? drm_gem_handle_create(file, data) };
}
