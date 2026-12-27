// SPDX-License-Identifier: LGPL-3.0-or-later
/** Changing who a process runs as, like `<linux>/kernel/sys.c` and `<linux>/kernel/groups.c` */
import type { Credentials } from '@zenfs/core';
import { withErrno } from 'kerium';
import { Cap, cap_empty, capable, require_capable } from './capability.js';
import { SecureBit } from '@zenfs/linux/uapi/abi';
import type { Process } from './process.js';

/** Take capabilities away from a process that stops being root, and give them back to one that becomes it again, i.e. `cap_emulate_setxuid` */
function fix_capabilities(proc: Process, old: Credentials): void {
	if (proc.secure_bits & SecureBit.NoSetuidFixup) return;

	const { uid, euid, suid } = proc.context.credentials;
	const was_root = [old.uid, old.euid, old.suid].includes(0);

	if (was_root && ![uid, euid, suid].includes(0)) {
		const kept = proc.secure_bits & SecureBit.KeepCapabilities ? {} : { permitted: cap_empty, effective: cap_empty };
		proc.caps = { ...proc.caps, ...kept, ambient: cap_empty };
	}

	if (!old.euid && euid) proc.caps = { ...proc.caps, effective: cap_empty };
	else if (old.euid && !euid) proc.caps = { ...proc.caps, effective: proc.caps.permitted };
}

function set_uids(proc: Process, ids: Partial<Pick<Credentials, 'uid' | 'euid' | 'suid'>>): void {
	const old = { ...proc.context.credentials };
	Object.assign(proc.context.credentials, ids);
	fix_capabilities(proc, old);
}

/** @throws EPERM when a process that isn't privileged asks for an ID that it doesn't have. -1 leaves an ID as it is. */
function assert_may_use(proc: Process, cap: Cap, wanted: number[], allowed: number[]): void {
	if (capable(proc, cap)) return;
	if (wanted.some(id => id != -1 && !allowed.includes(id))) throw withErrno('EPERM');
}

export function setuid(proc: Process, id: number): void {
	const { uid, suid } = proc.context.credentials;
	if (id == -1) throw withErrno('EINVAL');
	assert_may_use(proc, Cap.SETUID, [id], [uid, suid]);
	set_uids(proc, capable(proc, Cap.SETUID) ? { uid: id, euid: id, suid: id } : { euid: id });
}

export function setgid(proc: Process, id: number): void {
	const { credentials } = proc.context;
	if (id == -1) throw withErrno('EINVAL');
	assert_may_use(proc, Cap.SETGID, [id], [credentials.gid, credentials.sgid]);
	Object.assign(credentials, capable(proc, Cap.SETGID) ? { gid: id, egid: id, sgid: id } : { egid: id });
}

export function setreuid(proc: Process, real: number, effective: number): void {
	const { uid, euid, suid } = proc.context.credentials;
	assert_may_use(proc, Cap.SETUID, [real], [uid, euid]);
	assert_may_use(proc, Cap.SETUID, [effective], [uid, euid, suid]);

	const new_euid = effective == -1 ? euid : effective;
	const saves = real != -1 || (effective != -1 && effective != uid);
	set_uids(proc, { uid: real == -1 ? uid : real, euid: new_euid, suid: saves ? new_euid : suid });
}

export function setregid(proc: Process, real: number, effective: number): void {
	const { credentials } = proc.context;
	const { gid, egid, sgid } = credentials;
	assert_may_use(proc, Cap.SETGID, [real], [gid, egid]);
	assert_may_use(proc, Cap.SETGID, [effective], [gid, egid, sgid]);

	const new_egid = effective == -1 ? egid : effective;
	const saves = real != -1 || (effective != -1 && effective != gid);
	Object.assign(credentials, { gid: real == -1 ? gid : real, egid: new_egid, sgid: saves ? new_egid : sgid });
}

export function setresuid(proc: Process, real: number, effective: number, saved: number): void {
	const { uid, euid, suid } = proc.context.credentials;
	assert_may_use(proc, Cap.SETUID, [real, effective, saved], [uid, euid, suid]);
	set_uids(proc, {
		uid: real == -1 ? uid : real,
		euid: effective == -1 ? euid : effective,
		suid: saved == -1 ? suid : saved,
	});
}

export function setresgid(proc: Process, real: number, effective: number, saved: number): void {
	const { credentials } = proc.context;
	const { gid, egid, sgid } = credentials;
	assert_may_use(proc, Cap.SETGID, [real, effective, saved], [gid, egid, sgid]);
	Object.assign(credentials, {
		gid: real == -1 ? gid : real,
		egid: effective == -1 ? egid : effective,
		sgid: saved == -1 ? sgid : saved,
	});
}

export function setgroups(proc: Process, groups: number[]): void {
	require_capable(proc, Cap.SETGID);
	proc.context.credentials.groups = groups;
}
