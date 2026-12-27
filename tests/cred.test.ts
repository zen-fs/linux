// SPDX-License-Identifier: LGPL-3.0-or-later
import type { CredentialsInit } from '@zenfs/core';
import { fs } from '@zenfs/core';
import type { Process } from '@zenfs/linux';
import { Cap, cap_bit, cap_set, cap_task_prctl, capabilities_on_exec } from '@zenfs/linux/capability';
import { setgroups, setresuid, setreuid, setuid } from '@zenfs/linux/cred';
import { do_prlimit } from '@zenfs/linux/rlimit';
import { getpriority, ioprio_get, ioprio_set, setpriority } from '@zenfs/linux/sched';
import { AmbientOperation, IoPriorityTarget, PriorityTarget, ProcessControl, ResourceLimit, SecureBit } from '@zenfs/linux/uapi/abi';
import assert from 'node:assert/strict';
import { before, suite, test } from 'node:test';
import { boot, make_process } from './common.ts';

before(boot);

const user = 1000;

function ids_of({ context }: Process): number[] {
	const { uid, euid, suid } = context.credentials;
	return [uid, euid, suid];
}

function make_user(ids: Partial<CredentialsInit> = {}): Process {
	const proc = make_process();
	setuid(proc, user);
	Object.assign(proc.context.credentials, ids);
	return proc;
}

suite('Credentials', () => {
	test('root gives everything up with setuid', () => {
		const proc = make_process();
		setuid(proc, user);
		assert.deepEqual(ids_of(proc), [user, user, user]);
		assert.equal(proc.caps.effective, 0n);
		assert.throws(() => setuid(proc, 0), { code: 'EPERM' });
		assert.throws(() => setgroups(proc, [0]), { code: 'EPERM' });
	});

	test('root can come back from another effective user', () => {
		const proc = make_process();
		setresuid(proc, -1, user, -1);
		assert.deepEqual(ids_of(proc), [0, user, 0]);
		assert.equal(proc.caps.effective, 0n);
		assert.notEqual(proc.caps.permitted, 0n);
		setuid(proc, 0);
		assert.deepEqual(ids_of(proc), [0, 0, 0]);
		assert.equal(proc.caps.effective, proc.caps.permitted);
	});

	test('capabilities can be kept', () => {
		const proc = make_process();
		proc.secure_bits = SecureBit.KeepCapabilities;
		setuid(proc, user);
		assert.notEqual(proc.caps.permitted, 0n);
		assert.equal(proc.caps.effective, 0n);
	});

	test('setreuid swaps and saves', () => {
		const proc = make_user({ euid: 2000, suid: 2000 });
		setreuid(proc, 2000, user);
		assert.deepEqual(ids_of(proc), [2000, user, user]);
		assert.throws(() => setreuid(proc, 3000, -1), { code: 'EPERM' });
	});

	test('are inherited', () => {
		const parent = make_process();
		setgroups(parent, [10, 20]);
		const child = make_process({ parent });
		setgroups(child, []);
		assert.deepEqual(parent.context.credentials.groups, [10, 20]);
	});
});

suite('Capabilities', () => {
	const chown = cap_bit(Cap.CHOWN);

	const ambient = (proc: Process, operation: AmbientOperation, cap: number = 0) =>
		cap_task_prctl(proc, ProcessControl.AmbientSet, operation, cap, 0, 0);

	test('ambient ones are kept by programs', () => {
		const proc = make_user();
		proc.caps = { ...proc.caps, permitted: chown };
		assert.throws(() => ambient(proc, AmbientOperation.Raise, Cap.CHOWN), { code: 'EPERM' });

		proc.caps = { ...proc.caps, inheritable: chown };
		assert.equal(ambient(proc, AmbientOperation.IsSet, Cap.CHOWN), 0);
		ambient(proc, AmbientOperation.Raise, Cap.CHOWN);
		assert.equal(ambient(proc, AmbientOperation.IsSet, Cap.CHOWN), 1);

		const { permitted, effective } = capabilities_on_exec(proc.caps, user);
		assert.deepEqual([permitted, effective], [chown, chown]);
		const none = { permitted: 0n, inheritable: 0n, effective: false };
		assert.equal(capabilities_on_exec(proc.caps, user, none as never).ambient, 0n);

		assert.equal(cap_set(proc.caps, { ...proc.caps, inheritable: 0n }).ambient, 0n);
		ambient(proc, AmbientOperation.ClearAll);
		assert.equal(proc.caps.ambient, 0n);
	});

	test('arguments are checked', () => {
		const proc = make_process();
		assert.throws(() => ambient(proc, AmbientOperation.IsSet, 41), { code: 'EINVAL' });
		assert.throws(() => ambient(proc, AmbientOperation.ClearAll, 1), { code: 'EINVAL' });
		assert.throws(() => ambient(proc, 5 as AmbientOperation), { code: 'EINVAL' });
		assert.throws(() => cap_task_prctl(proc, ProcessControl.AmbientSet, 1, 0, 1, 0), { code: 'EINVAL' });
	});

	test('the bounding set only shrinks', () => {
		const proc = make_process();
		assert.equal(cap_task_prctl(proc, ProcessControl.ReadBoundingSet, Cap.CHOWN), 1);
		cap_task_prctl(proc, ProcessControl.DropFromBoundingSet, Cap.CHOWN);
		assert.equal(cap_task_prctl(proc, ProcessControl.ReadBoundingSet, Cap.CHOWN), 0);
		assert.equal(capabilities_on_exec(proc.caps, 0).permitted & chown, 0n);
		assert.throws(() => cap_task_prctl(make_user(), ProcessControl.DropFromBoundingSet, Cap.CHOWN), { code: 'EPERM' });
	});

	test('secure bits can be locked, and are inherited', () => {
		const proc = make_process();
		const set = (bits: number) => cap_task_prctl(proc, ProcessControl.SetSecureBits, bits);

		set(SecureBit.NoSetuidFixup);
		setuid(proc, user);
		assert.notEqual(proc.caps.effective, 0n);

		const locked = SecureBit.NoRoot | (SecureBit.NoRoot << 1);
		set(locked);
		assert.throws(() => set(locked & ~SecureBit.NoRoot), { code: 'EPERM' });
		assert.throws(() => set(0), { code: 'EPERM' });
		assert.throws(() => set(1 << 20), { code: 'EPERM' });
		assert.equal(cap_task_prctl(make_process({ parent: proc }), ProcessControl.GetSecureBits), locked);
		assert.equal(capabilities_on_exec(proc.caps, 0, undefined, locked).permitted, 0n);
	});
});

suite('Limits', () => {
	test('there is a limit to how many files can be allowed', () => {
		const proc = make_process();
		fs.writeFileSync('/proc/sys/fs/nr_open', '2048\n');
		assert.throws(() => do_prlimit(proc, proc, ResourceLimit.OpenFiles, { soft: 1, hard: 2049 }), { code: 'EPERM' });
		do_prlimit(proc, proc, ResourceLimit.OpenFiles, { soft: 1, hard: 2048 });
		assert.throws(() => fs.writeFileSync('/proc/sys/fs/nr_open', '63'), { code: 'EINVAL' });
		fs.writeFileSync('/proc/sys/fs/nr_open', '1048576');
	});

	test('oom_score_adj is inherited and checked', () => {
		const proc = make_process();
		const path = `/proc/${proc.pid}/oom_score_adj`;
		fs.writeFileSync(path, '-250\n');
		assert.equal(make_process({ parent: proc }).oom_score_adj, -250);
		assert.throws(() => fs.writeFileSync(path, '1001'), { code: 'EINVAL' });
		assert.equal(fs.readFileSync(path, 'utf8'), '-250\n');
	});

	test('are inherited by value', () => {
		const parent = make_process();
		do_prlimit(parent, parent, ResourceLimit.OpenFiles, { soft: 10, hard: 20 });
		const child = make_process({ parent });
		do_prlimit(child, child, ResourceLimit.OpenFiles, { soft: 5, hard: 5 });
		assert.deepEqual(do_prlimit(parent, parent, ResourceLimit.OpenFiles), { soft: 10, hard: 20 });
	});

	test('only root raises the hard one', () => {
		const proc = make_user();
		do_prlimit(proc, proc, ResourceLimit.OpenFiles, { soft: 10, hard: 20 });
		assert.throws(() => do_prlimit(proc, proc, ResourceLimit.OpenFiles, { soft: 10, hard: 30 }), { code: 'EPERM' });
		assert.throws(() => do_prlimit(proc, proc, ResourceLimit.OpenFiles, { soft: 21, hard: 20 }), { code: 'EINVAL' });
		assert.throws(() => do_prlimit(proc, proc, 16 as ResourceLimit), { code: 'EINVAL' });
	});
});

suite('Priorities', () => {
	test('are clamped and inherited', () => {
		const parent = make_process();
		setpriority(parent, PriorityTarget.Process, 0, 100);
		const child = make_process({ parent });
		assert.equal(getpriority(child, PriorityTarget.Process, 0), 1);
	});

	test('only root raises them', () => {
		const proc = make_user();
		setpriority(proc, PriorityTarget.Process, 0, 5);
		assert.equal(getpriority(proc, PriorityTarget.Process, 0), 15);
		assert.throws(() => setpriority(proc, PriorityTarget.Process, 0, 4), { code: 'EACCES' });
		assert.throws(() => setpriority(proc, PriorityTarget.Process, make_process().pid, 6), { code: 'EPERM' });
		assert.throws(() => getpriority(proc, PriorityTarget.Process, 1 << 30), { code: 'ESRCH' });
	});
});

suite('I/O priority', () => {
	const { Process: one, Group } = IoPriorityTarget;
	const best_effort = 2 << 13;

	test('is inherited, and depends on nice without one', () => {
		const proc = make_process();
		assert.equal(ioprio_get(proc, one, 0), 0);
		setpriority(proc, PriorityTarget.Process, 0, 19);
		assert.equal(ioprio_get(proc, Group, 0), best_effort | 7);
		ioprio_set(proc, one, 0, best_effort | 3);
		assert.equal(ioprio_get(make_process({ parent: proc }), one, 0), best_effort | 3);
	});

	test('is checked', () => {
		const proc = make_user();
		assert.throws(() => ioprio_set(proc, one, 0, 1 << 13), { code: 'EPERM' });
		assert.throws(() => ioprio_set(proc, one, 0, 1), { code: 'EINVAL' });
		assert.throws(() => ioprio_set(proc, one, 0, 7 << 13), { code: 'EINVAL' });
		assert.throws(() => ioprio_set(proc, 4 as IoPriorityTarget, 0, 0), { code: 'EINVAL' });
		assert.throws(() => ioprio_set(proc, one, 99999, 0), { code: 'ESRCH' });
	});
});
