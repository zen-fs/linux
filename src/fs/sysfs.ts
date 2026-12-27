// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Attribute, KEntry } from '../kobject.js';
import { KLink, KObject, sysfs_lookup } from '../kobject.js';
import { KernelFS } from './kernfs.js';
import { register_filesystem, single_filesystem } from './filesystems.js';

export class SysFS extends KernelFS<KObject, Attribute, KLink> {
	public constructor() {
		super(0x62656572, 'sysfs');
	}

	protected override readonly extra_open_check = true;

	protected lookup = sysfs_lookup;

	protected is_dir(entry: KEntry): entry is KObject {
		return entry instanceof KObject;
	}

	protected is_link(entry: KEntry): entry is KLink {
		return entry instanceof KLink;
	}
}

register_filesystem(single_filesystem('sysfs', () => new SysFS()));
