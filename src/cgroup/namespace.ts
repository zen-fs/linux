// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/kernel/cgroup/namespace.c` */
import type { Cgroup } from './cgroup.js';

/** What a process sees as the root of the cgroups, i.e. `struct cgroup_namespace` */
export class CgroupNamespace {
	public constructor(public readonly root: Cgroup) {}

	/** The path of a cgroup from the root of the namespace, i.e. `cgroup_path_ns` */
	public path_of(cgroup: Cgroup): string {
		const common = this.root.ancestors().find(ancestor => cgroup.has_ancestor(ancestor))!;
		const up = '/..'.repeat(this.root.ancestors().toArray().indexOf(common));
		const down = common.parent ? cgroup.path.slice(common.path.length) : cgroup.path;
		return (up + down).replace(/(?<=.)\/$/, '') || '/';
	}
}
