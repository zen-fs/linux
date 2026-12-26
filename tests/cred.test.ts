// SPDX-License-Identifier: LGPL-3.0-or-later
import type { CredentialsInit } from '@zenfs/core';
import type { Process } from '@zenfs/linux';
import { setgroups, setresuid, setreuid, setuid } from '@zenfs/linux/cred';
import { do_prlimit } from '@zenfs/linux/rlimit';
import { getpriority, setpriority } from '@zenfs/linux/sched';
import { PriorityTarget, ResourceLimit } from '@zenfs/linux/uapi/abi';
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
		proc.keep_capabilities = true;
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

suite('Limits', () => {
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
