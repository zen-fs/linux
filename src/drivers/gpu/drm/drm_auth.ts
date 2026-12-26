// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/gpu/drm/drm_auth.c` */
import type { DrmFile } from './drm_file.js';

/** Someone who can control the display, i.e. `struct drm_master` */
export interface DrmMaster {
	/** What `GET_UNIQUE` says, which is nothing until `SET_VERSION` */
	unique: string;
}

export function drm_is_current_master({ is_master, master, dev }: DrmFile): boolean {
	return is_master && !!master && dev.master === master;
}

/** The first file to open the primary node becomes the master, i.e. `drm_master_open` */
export function drm_master_open(file: DrmFile): void {
	const { dev } = file;
	file.is_master = file.authenticated = !dev.master;
	file.master = dev.master ??= { unique: '' };
}

export function drm_master_release(file: DrmFile): void {
	if (drm_is_current_master(file)) file.dev.master = undefined;
	file.master = undefined;
}
