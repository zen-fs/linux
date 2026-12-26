// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/gpu/drm/drm_file.c` */
import { O_EXCL } from '@zenfs/core/constants';
import { withErrno } from 'kerium';
import type { FileOperations } from '../../../fs/devtmpfs.js';
import { WaitQueue } from '../../../wait.js';
import type { DrmMaster } from './drm_auth.js';
import { drm_master_open, drm_master_release } from './drm_auth.js';
import type { DrmDevice, DrmDriver, DrmMinor } from './drm_drv.js';
import { drm_minor_acquire, DrmMinorType } from './drm_drv.js';
import type { GemObject } from './drm_gem.js';
import { drm_gem_mmap, drm_gem_release } from './drm_gem.js';
import { drm_ioctl, drm_ioctls } from './drm_ioctl.js';
import type { DrmSyncobj } from './drm_syncobj.js';

/** What a file knows things by. Each gets the lowest number that is free, from 1 on. */
export class HandleTable<T> extends Map<number, T> {
	/** Every number before this is in use */
	protected lowest: number = 1;

	public allocate(value: T): number {
		while (this.has(this.lowest)) this.lowest++;
		this.set(this.lowest, value);
		return this.lowest++;
	}

	public override delete(handle: number): boolean {
		const existed = super.delete(handle);
		if (existed) this.lowest = Math.min(this.lowest, handle);
		return existed;
	}
}

/** What is kept for each open file, i.e. `struct drm_file` */
export class DrmFile<DriverData = unknown> {
	public readonly dev: DrmDevice;

	/** The memory that the file has handles for */
	public readonly objects = new HandleTable<GemObject>();

	public readonly syncobjs = new HandleTable<DrmSyncobj>();

	public is_master: boolean = false;
	public authenticated: boolean = false;
	public master?: DrmMaster;

	/** What the program calls itself */
	public client_name?: string;

	/** Whatever the driver wants to keep with the file. Set this in `open`. */
	public driver_data!: DriverData;

	/** Woken when there is an event to read */
	public readonly event_wait = new WaitQueue();

	public constructor(public readonly minor: DrmMinor) {
		this.dev = minor.dev;
	}

	public get is_render_client(): boolean {
		return this.minor.type == DrmMinorType.Render;
	}
}

/** The operations of the files of a driver, i.e. `DEFINE_DRM_GEM_FOPS` */
export function drm_file_operations(driver: DrmDriver): FileOperations<DrmFile> {
	return {
		stream: true,

		open(file) {
			if (file.flags & O_EXCL) throw withErrno('EBUSY');

			const client = new DrmFile(drm_minor_acquire(file.devt.minor));
			driver.open?.(client);
			if (!client.is_render_client) drm_master_open(client);
			file.private_data = client;
		},

		release({ private_data: client }) {
			client.syncobjs.clear();
			drm_gem_release(client);
			if (!client.is_render_client) drm_master_release(client);
			driver.postclose?.(client);
		},

		/** Only displays have events, so there never is one */
		read() {
			throw withErrno('EAGAIN');
		},
		poll: () => 0,
		poll_wait: ({ private_data }) => private_data.event_wait,

		mmap: ({ private_data }, area) => drm_gem_mmap(private_data, area),
		ioctl: drm_ioctls(driver),
		other_ioctl: drm_ioctl,
	};
}
