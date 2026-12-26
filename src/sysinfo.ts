// SPDX-License-Identifier: LGPL-3.0-or-later
import { processes } from './process.js';

/** When the kernel was loaded, which is as close to a boot time as there is */
const boot = performance.now();

/** How long the kernel has been running, in seconds */
export function uptime(): number {
	return (performance.now() - boot) / 1000;
}

/** What browsers say is the most there can be, in GiB. This is used when the host doesn't say how much memory it has. */
const default_memory = 8;

/** In bytes. Only what belongs to processes is known to be in use. */
export function memory_usage(): { total: number; free: number } {
	const total = ((navigator as { deviceMemory?: number }).deviceMemory ?? default_memory) * 1024 ** 3;
	const used = [...processes.values()].reduce((sum, { mm }) => sum + (mm?.byteLength ?? 0), 0);
	return { total, free: Math.max(0, total - used) };
}
