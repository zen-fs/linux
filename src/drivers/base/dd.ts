// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Device } from '../../device.js';
import type { DeviceDriver } from './driver.js';

/** A probe or removal that is still running, which holds its device like `device_lock` does */
export interface PendingBind {
	/** Set when the device or driver went away, so a probe that succeeds has to be undone */
	cancelled: boolean;
	/** The drivers to offer the device to afterwards, if it isn't bound */
	readonly waiting: Set<DeviceDriver>;
	/** Settles once the device is free again, or bound */
	done?: Promise<void>;
}

const running = new Set<Promise<void>>();

/**
 * Keep track of a probe or removal that is still running.
 * @internal
 */
export function track_bind(work: Promise<void>): void {
	const tracked = work.finally(() => running.delete(tracked));
	running.add(tracked);
}

/** Wait until every probe that is still running is done, including the ones those lead to */
export async function wait_for_device_probe(): Promise<void> {
	while (running.size) await Promise.all(running);
}

/** Wait until nothing is probing or letting go of a device */
export async function wait_for_device(device: Device): Promise<void> {
	while (device._pending) await device._pending.done;
}
