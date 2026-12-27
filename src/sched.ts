// SPDX-License-Identifier: LGPL-3.0-or-later
import { io_priority_class_shift, IoPriorityClass, IoPriorityTarget, PriorityTarget, ResourceLimit } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import { Cap, capable } from './capability.js';
import type { Process } from './process.js';
import { process_group, processes } from './process.js';

const min_nice = -20;
const max_nice = 19;

function targets_of(proc: Process, which: PriorityTarget, id: number): Process[] {
	switch (which) {
		case PriorityTarget.Process:
			return [...processes.values()].filter(({ pid }) => pid == (id || proc.pid));
		case PriorityTarget.Group:
			return process_group(id || proc.pgid);
		case PriorityTarget.User:
			return [...processes.values()].filter(({ context }) => context.credentials.uid == (id || proc.context.credentials.uid));
		default:
			throw withErrno('EINVAL');
	}
}

/** @returns the lowest nice value of what is asked about, as a number from 1 to 40 that is higher for a higher priority */
export function getpriority(proc: Process, which: PriorityTarget, id: number): number {
	const targets = targets_of(proc, which, id);
	if (!targets.length) throw withErrno('ESRCH');
	return max_nice + 1 - Math.min(...targets.map(({ nice }) => nice));
}

export function setpriority(proc: Process, which: PriorityTarget, id: number, priority: number): void {
	const nice = Math.max(min_nice, Math.min(max_nice, priority));
	const targets = targets_of(proc, which, id);
	if (!targets.length) throw withErrno('ESRCH');

	const { euid } = proc.context.credentials;
	for (const target of targets) {
		const { uid, euid: target_euid } = target.context.credentials;
		if (euid != uid && euid != target_euid && !capable(proc, Cap.SYS_NICE)) throw withErrno('EPERM');

		const allowed = max_nice + 1 - target.limits[ResourceLimit.Nice].soft;
		if (nice < target.nice && nice < allowed && !capable(proc, Cap.SYS_NICE)) throw withErrno('EACCES');
		target.nice = nice;
	}
}

/** i.e. `ioprio_check_cap` */
function check_io_priority(proc: Process, priority: number): void {
	switch (((priority >> io_priority_class_shift) & 7) as IoPriorityClass) {
		case IoPriorityClass.Realtime:
			if (!capable(proc, Cap.SYS_ADMIN) && !capable(proc, Cap.SYS_NICE)) throw withErrno('EPERM');
			break;
		case IoPriorityClass.BestEffort:
		case IoPriorityClass.Idle:
			break;
		case IoPriorityClass.None:
			if (priority & 7) throw withErrno('EINVAL');
			break;
		default:
			throw withErrno('EINVAL');
	}
}

const priority_targets: Record<IoPriorityTarget, PriorityTarget> = {
	[IoPriorityTarget.Process]: PriorityTarget.Process,
	[IoPriorityTarget.Group]: PriorityTarget.Group,
	[IoPriorityTarget.User]: PriorityTarget.User,
};

export function ioprio_set(proc: Process, which: IoPriorityTarget, id: number, priority: number): void {
	check_io_priority(proc, priority);
	const targets = targets_of(proc, priority_targets[which], id);
	if (!targets.length) throw withErrno('ESRCH');

	const { euid, uid: own } = proc.context.credentials;
	for (const target of targets) {
		const { uid } = target.context.credentials;
		if (uid != euid && uid != own && !capable(proc, Cap.SYS_NICE)) throw withErrno('EPERM');
		target.io_priority = priority & 0xffff;
	}
}

/** What the I/O priority of a process is when it doesn't have one, i.e. `__get_task_ioprio` */
function effective_io_priority({ io_priority, nice }: Process): number {
	return io_priority || (IoPriorityClass.BestEffort << io_priority_class_shift) | Math.floor((nice - min_nice) / 5);
}

/** @returns the best priority of what is asked about */
export function ioprio_get(proc: Process, which: IoPriorityTarget, id: number): number {
	const targets = targets_of(proc, priority_targets[which], id);
	if (!targets.length) throw withErrno('ESRCH');
	if (which == IoPriorityTarget.Process) return targets[0].io_priority;
	return Math.min(...targets.map(effective_io_priority));
}
