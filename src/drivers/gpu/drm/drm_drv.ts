// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/gpu/drm/drm_drv.c` and `drm_sysfs.c` */
import { withErrno } from 'kerium';
import type { DeviceType } from '../../../device.js';
import { Device } from '../../../device.js';
import * as char_dev from '../../../fs/char_dev.js';
import type { FileOperations } from '../../../fs/devtmpfs.js';
import { Module } from '../../../module.js';
import { Class } from '../../base/class.js';
import type { DrmMaster } from './drm_auth.js';
import type { DrmFile } from './drm_file.js';
import { drm_file_operations } from './drm_file.js';
import type { GemObject } from './drm_gem.js';
import type { DrmIoctl } from './drm_ioctl.js';

export const drm_major = 226;

/** What a driver can do, i.e. `DRIVER_*` */
export enum DrmDriverFeature {
	Gem = 1 << 0,
	Modeset = 1 << 1,
	Render = 1 << 3,
	Atomic = 1 << 4,
	Syncobj = 1 << 5,
	SyncobjTimeline = 1 << 6,
}

/** i.e. `struct drm_driver` */
export interface DrmDriver {
	readonly name: string;
	readonly description: string;
	readonly major: number;
	readonly minor: number;
	readonly patchlevel: number;
	/** Every {@link DrmDriverFeature} that the driver has */
	readonly features: number;
	/** By command, which are from `DRM_COMMAND_BASE` on */
	readonly ioctls: Record<number, DrmIoctl>;
	open?(this: void, file: DrmFile): void;
	/** Called after everything else that belonged to the file is let go of */
	postclose?(this: void, file: DrmFile): void;
}

/** Which node a minor is, as the number of 64s that its minors start at */
export enum DrmMinorType {
	Primary = 0,
	Render = 2,
}

/** The minors that each type of node has */
const minorsPerType = 64;

const node_names: Record<DrmMinorType, string> = {
	[DrmMinorType.Primary]: 'card',
	[DrmMinorType.Render]: 'renderD',
};

/** Anyone can render, like with the rules that udev has. Only root can use the display. */
const node_modes: Record<DrmMinorType, number> = {
	[DrmMinorType.Primary]: 0o600,
	[DrmMinorType.Render]: 0o666,
};

/** A node of a device, i.e. `struct drm_minor` */
export interface DrmMinor {
	readonly type: DrmMinorType;
	readonly index: number;
	readonly dev: DrmDevice;
	readonly device: Device;
}

const minors = new Map<number, DrmMinor>();

/** `/sys/class/drm` */
export const drm_class = new Class('drm', {
	class_attrs: { version: { mode: 0o444, show: () => 'drm 1.1.0 20060810\n' } },
	dev_node: device => ({ name: 'dri/' + device.name, mode: device.dev_t && node_modes[minors.get(device.dev_t.minor)!.type] }),
});

const drm_minor_type: DeviceType = { name: 'drm_minor', dev_attrs: {} };

/** A graphics card, i.e. `struct drm_device` */
export class DrmDevice<DriverData = unknown> {
	/** The nodes that are registered */
	public readonly minors: DrmMinor[] = [];

	/** What `GET_UNIQUE` says, i.e. `dev->unique` */
	public readonly unique: string;

	/** Whether the hardware is gone, after which everything fails with `ENODEV` */
	public unplugged: boolean = false;

	/** Who controls the display */
	public master?: DrmMaster;

	/** The objects that can be mapped, by the offset that does */
	public readonly vma_offsets = new Map<number, GemObject>();

	/** What each open file does, i.e. `driver->fops` */
	public readonly ops: FileOperations<DrmFile>;

	public constructor(
		public readonly driver: DrmDriver,
		public readonly dev: Device,
		public readonly driver_data: DriverData
	) {
		this.unique = dev.name;
		this.ops = drm_file_operations(driver);
	}

	/** Whether the driver has a feature, i.e. `drm_core_check_feature` */
	public has_feature(feature: DrmDriverFeature): boolean {
		return !!(this.driver.features & feature);
	}

	protected register_minor(type: DrmMinorType): void {
		let index = type * minorsPerType;
		while (minors.has(index)) index++;
		if (index >= (type + 1) * minorsPerType) throw withErrno('ENOSPC');

		const device = new Device({
			name: node_names[type] + index,
			class: drm_class,
			type: drm_minor_type,
			parent: this.dev,
			dev_t: { major: drm_major, minor: index },
		});
		const minor = { type, index, dev: this, device };
		minors.set(index, minor);

		try {
			device.register();
		} catch (error) {
			minors.delete(index);
			throw error;
		}

		this.minors.push(minor);
	}

	/** Make the nodes, i.e. `drm_dev_register` */
	public register(): void {
		try {
			if (this.has_feature(DrmDriverFeature.Render)) this.register_minor(DrmMinorType.Render);
			this.register_minor(DrmMinorType.Primary);
		} catch (error) {
			this.unregister();
			throw error;
		}
	}

	/** Remove the nodes. Files that are open can still be used, i.e. `drm_dev_unregister`. */
	public unregister(): void {
		for (const { device, index } of this.minors.splice(0)) {
			device.unregister();
			minors.delete(index);
		}
	}

	/** Remove the nodes, and make everything that has them open fail, i.e. `drm_dev_unplug` */
	public unplug(): void {
		this.unplugged = true;
		this.unregister();
	}
}

/** Find what a node is for, i.e. `drm_minor_acquire` */
export function drm_minor_acquire(index: number): DrmMinor {
	const minor = minors.get(index);
	if (!minor || minor.dev.unplugged) throw withErrno('ENODEV');
	return minor;
}

/** The files are opened by the driver of the minor, i.e. `drm_stub_open` */
const drm_stub_operations: FileOperations = {
	open(file) {
		file.ops = drm_minor_acquire(file.devt.minor).dev.ops;
		return file.ops.open?.(file);
	},
};

/** The part of the Direct Rendering Manager that every graphics driver needs */
export const drm: Module = new Module({
	name: 'drm',
	description: 'DRM shared core routines',
	license: 'LGPL-3.0-or-later',
	init: () => void char_dev.register(drm_major, 'drm', drm_stub_operations),
	exit: () => char_dev.unregister(drm_major, 'drm'),
});
