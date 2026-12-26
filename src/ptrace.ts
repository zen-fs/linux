// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/kernel/ptrace.c` */
import { Cap, capable } from './capability.js';
import type { Process } from './process.js';

/** Whether a process can do anything to another one that it could do itself */
export function ptrace_may_access(proc: Process, target: Process): boolean {
	if (proc === target || capable(proc, Cap.SYS_PTRACE)) return true;

	const { uid, gid } = proc.context.credentials;
	const other = target.context.credentials;
	if ([other.uid, other.euid, other.suid].some(id => id != uid) || [other.gid, other.egid, other.sgid].some(id => id != gid)) return false;
	return target.dumpable && !(target.caps.permitted & ~proc.caps.permitted);
}
