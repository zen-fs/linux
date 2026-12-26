// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FileSystem } from '@zenfs/core';

const anonymous_devices = new Map<string, number>();

/** The number of the device a file system is on. None of them have a real one, so each gets the next that is free. */
export function get_anon_bdev({ uuid }: Pick<FileSystem, 'uuid'>): number {
	return anonymous_devices.getOrInsertComputed(uuid, () => anonymous_devices.size + 1);
}
