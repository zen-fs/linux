// SPDX-License-Identifier: LGPL-3.0-or-later
import { ResourceLimit } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import { Cap, require_capable } from './capability.js';
import type { Process } from './process.js';

/** What a process may use of something, i.e. `struct rlimit`. `Infinity` is no limit. */
export interface Limit {
	soft: number;
	/** What the soft limit can be raised to */
	hard: number;
}

export type Limits = Record<ResourceLimit, Limit>;

/** What `nr_open` can be changed to, i.e. `sysctl_nr_open_min` and `sysctl_nr_open_max` */
export const min_nr_open = 64;
export const max_nr_open = 0x3fffffc0;

/** `/proc/sys/fs` */
export const file_limits = {
	/** The most that `ResourceLimit.OpenFiles` can be raised to */
	nr_open: 1024 * 1024,
};

const unlimited: Limit = { soft: Infinity, hard: Infinity };
const process_limit: Limit = { soft: 4096, hard: 4096 };
const locked_memory: Limit = { soft: 8 * 1024 * 1024, hard: 8 * 1024 * 1024 };
const message_queue: Limit = { soft: 819200, hard: 819200 };
const nothing: Limit = { soft: 0, hard: 0 };

/** What the first process has, i.e. `INIT_RLIMITS` */
export function initial_limits(): Limits {
	return {
		[ResourceLimit.Cpu]: unlimited,
		[ResourceLimit.FileSize]: unlimited,
		[ResourceLimit.Data]: unlimited,
		[ResourceLimit.Stack]: { soft: 8 * 1024 * 1024, hard: Infinity },
		[ResourceLimit.Core]: { soft: 0, hard: Infinity },
		[ResourceLimit.ResidentSet]: unlimited,
		[ResourceLimit.Processes]: process_limit,
		[ResourceLimit.OpenFiles]: { soft: 1024, hard: 4096 },
		[ResourceLimit.LockedMemory]: locked_memory,
		[ResourceLimit.AddressSpace]: unlimited,
		[ResourceLimit.Locks]: unlimited,
		[ResourceLimit.PendingSignals]: process_limit,
		[ResourceLimit.MessageQueue]: message_queue,
		[ResourceLimit.Nice]: nothing,
		[ResourceLimit.RealtimePriority]: nothing,
		[ResourceLimit.RealtimeTime]: unlimited,
	};
}

/** Get a limit and maybe change it, i.e. `do_prlimit` @returns what it was */
export function do_prlimit(proc: Process, target: Process, resource: ResourceLimit, limit?: Limit): Limit {
	const previous = target.limits[resource];
	if (!previous) throw withErrno('EINVAL');
	if (!limit) return previous;

	if (limit.soft > limit.hard) throw withErrno('EINVAL');
	if (resource == ResourceLimit.OpenFiles && limit.hard > file_limits.nr_open) throw withErrno('EPERM');
	if (limit.hard > previous.hard) require_capable(proc, Cap.SYS_RESOURCE);
	target.limits[resource] = limit;
	return previous;
}
