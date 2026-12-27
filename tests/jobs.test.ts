// SPDX-License-Identifier: LGPL-3.0-or-later
import { O_NOCTTY, O_RDWR } from '@zenfs/core/constants';
import type { TTY } from '@zenfs/linux';
import { kill, Process, processes, setpgid, setsid, Signal, sigset_of, spawn, TTYDriver, TtyIoctl } from '@zenfs/linux';
import { fs } from '@zenfs/core';
import { lflags, WaitOption } from '@zenfs/linux/uapi/abi';
import { Errno } from 'kerium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { before, suite, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { SIG_IGN } from '@zenfs/linux/signal';
import { boot, make_process, region_of, syscall } from './common.ts';
import { assemble } from './guest/wasm.ts';

const driver = new TTYDriver({ name: 'job', major: 0, lines: 8, ops: { write() {} } });
let lines = 0;

before(async () => {
	await boot();
	driver.register();
});

/** Start a session that has a terminal of its own open as `fd` */
async function make_session(): Promise<{ leader: Process; tty: TTY; fd: number }> {
	const tty = driver.line(lines++);
	tty.register();
	const leader = make_process({ tty: null });
	const fd = await syscall(leader, 'open', '/dev/' + tty.name, O_RDWR, 0);
	return { leader, tty, fd };
}

/** Make a child in a process group of its own, or in another one */
function make_job(parent: Process, pgid: number = 0): Process {
	const child = make_process({ parent });
	setpgid(child, 0, pgid);
	return child;
}

suite('Process groups and sessions', () => {
	test('are inherited', () => {
		const parent = make_process();
		const child = make_process({ parent });
		assert.deepEqual([parent.pgid, parent.sid], [parent.pid, parent.pid]);
		assert.deepEqual([child.pgid, child.sid], [parent.pid, parent.pid]);
	});

	test('setpgid', () => {
		const parent = make_process();
		const [first, second] = [make_process({ parent }), make_process({ parent })];
		setpgid(parent, first.pid, 0);
		setpgid(second, 0, first.pid);
		assert.deepEqual([first.pgid, second.pgid], [first.pid, first.pid]);

		assert.throws(() => setpgid(parent, 0, 0), { code: 'EPERM' });
		assert.throws(() => setpgid(first, second.pid, 0), { code: 'ESRCH' });
		assert.throws(() => setpgid(first, 0, make_process().pid), { code: 'EPERM' });
		assert.throws(() => setpgid(first, 0, -1), { code: 'EINVAL' });
		first.did_exec = true;
		assert.throws(() => setpgid(parent, first.pid, 0), { code: 'EACCES' });
	});

	test('setsid', async () => {
		const { leader } = await make_session();
		const child = make_process({ parent: leader });
		assert.throws(() => setsid(leader), { code: 'EPERM' });
		assert.equal(setsid(child), child.pid);
		assert.deepEqual([child.sid, child.pgid, child.tty], [child.pid, child.pid, null]);
		assert.throws(() => setpgid(leader, child.pid, 0), { code: 'EPERM' });
	});

	test('signaling a group', () => {
		const parent = make_process();
		const members = [make_job(parent)];
		members.push(make_job(parent, members[0].pid));
		const other = make_job(parent);

		kill(-members[0].pid, 0);
		kill(-members[0].pid, Signal.TERM);
		assert.deepEqual(
			[...members, other, parent].map(proc => proc.killed_by),
			[Signal.TERM, Signal.TERM, undefined, undefined]
		);
		assert.throws(() => kill(-99999, Signal.TERM), { code: 'ESRCH' });
	});
});

suite('Waiting', () => {
	test('for some of the children', async () => {
		const parent = make_process();
		const [first, second] = [make_job(parent), make_job(parent)];

		assert.equal(await parent.wait_child(-1, WaitOption.NoHang), undefined);
		second.exit(3);
		assert.equal(await parent.wait_child(first.pid, WaitOption.NoHang), undefined);
		assert.equal(await parent.wait_child(-first.pid, WaitOption.NoHang), undefined);
		assert.deepEqual(await parent.wait_child(-second.pid), { child: second, status: 3 << 8 });
		assert.ok(!processes.has(second.pid));
		await assert.rejects(parent.wait_child(second.pid), { code: 'ECHILD' });
		await assert.rejects(parent.wait_child(0), { code: 'ECHILD' });

		first.kill(Signal.KILL);
		assert.deepEqual(await parent.wait_child(-1), { child: first, status: Signal.KILL });
	});

	test('children nobody wants to wait for', async () => {
		const parent = make_process();
		parent.set_action(Signal.CHLD, { handler: SIG_IGN, flags: 0, restorer: 0, mask: 0n });
		const child = make_process({ parent });
		const waiting = parent.wait_child(-1);
		child.exit();
		await assert.rejects(waiting, { code: 'ECHILD' });
		assert.ok(!processes.has(child.pid));
	});

	test('a signal that arrives while reading loses nothing', async () => {
		const proc = make_process();
		proc.catch_signal(Signal.USR1);
		await syscall(proc, 'pipe', 0);
		const [read, write] = new Int32Array(region_of(proc).buffer);
		await syscall(proc, 'write', write, encodeUTF8('abc'), -1);

		const reading = syscall(proc, 'read', read, 3, -1);
		proc.kill(Signal.USR1);
		assert.equal(await reading, 3);
		assert.equal(decodeUTF8(region_of(proc)), 'abc');
	});
});

suite('Terminals', () => {
	test('the first one a leader opens controls its session', async () => {
		const { leader, tty, fd } = await make_session();
		assert.equal(leader.tty, tty);
		assert.deepEqual([tty.session, tty.foreground], [leader.pid, leader.pid]);
		assert.equal(await syscall(leader, 'ioctl', fd, TtyIoctl.GetSession, undefined), 0);
		assert.equal(new Int32Array(region_of(leader).buffer)[0], leader.sid);

		const other = make_process({ tty: null });
		const opened = await syscall(other, 'open', '/dev/' + tty.name, O_RDWR, 0);
		assert.equal(other.tty, null);
		assert.equal(await syscall(other, 'ioctl', opened, TtyIoctl.GetPgrp, undefined), -Errno.ENOTTY);
		assert.equal(await syscall(other, 'ioctl', opened, TtyIoctl.SetControlling, 0), -Errno.EPERM);

		const line = driver.line(lines++);
		line.register();
		await syscall(other, 'open', '/dev/' + line.name, O_RDWR | O_NOCTTY, 0);
		assert.equal(other.tty, null);
	});

	test('what is typed signals the foreground', async () => {
		const { leader, tty, fd } = await make_session();
		leader.catch_signal(Signal.TTOU);
		const jobs = [make_job(leader)];
		jobs.push(make_job(leader, jobs[0].pid));
		const background = make_job(leader);

		assert.equal(await syscall(leader, 'ioctl', fd, TtyIoctl.SetPgrp, jobs[0].pid), 0);
		tty.receive('\x1a');
		assert.deepEqual(
			[...jobs, background, leader].map(proc => proc.stopped),
			[true, true, false, false]
		);
		assert.deepEqual(await leader.wait_child(-jobs[0].pid, WaitOption.Untraced), { child: jobs[0], status: 0x7f | (Signal.TSTP << 8) });

		kill(-jobs[0].pid, Signal.CONT);
		assert.ok(jobs.every(proc => !proc.stopped));
		tty.receive('\x03');
		assert.deepEqual(
			[...jobs, background, leader].map(proc => proc.killed_by),
			[Signal.INT, Signal.INT, undefined, undefined]
		);
	});

	test('the background can not use it', async () => {
		const { leader, tty, fd } = await make_session();
		const job = make_job(leader);

		tty.receive('typed\n');
		assert.equal(await syscall(job, 'read', fd, 10, -1), -Errno.EINTR);
		assert.ok(job.stopped);
		job.kill(Signal.CONT);

		assert.equal(await syscall(job, 'ioctl', fd, TtyIoctl.SetPgrp, job.pgid), -Errno.EINTR);
		assert.ok(job.stopped);
		job.kill(Signal.CONT);

		assert.equal(await syscall(job, 'write', fd, encodeUTF8('x'), -1), 1);
		await syscall(leader, 'ioctl', fd, TtyIoctl.SetTermios, { lflag: tty.termios.lflag | lflags.TOSTOP });
		assert.equal(await syscall(job, 'write', fd, encodeUTF8('x'), -1), -Errno.EINTR);
		job.kill(Signal.CONT);

		job.set_blocked(sigset_of(Signal.TTIN, Signal.TTOU));
		assert.equal(await syscall(job, 'read', fd, 10, -1), -Errno.EIO);
		assert.equal(await syscall(job, 'ioctl', fd, TtyIoctl.SetPgrp, 99999), -Errno.ESRCH);
		assert.equal(await syscall(job, 'ioctl', fd, TtyIoctl.SetPgrp, make_process().pid), -Errno.EPERM);
		assert.equal(await syscall(job, 'ioctl', fd, TtyIoctl.SetPgrp, job.pgid), 0);
		assert.equal(await syscall(job, 'read', fd, 10, -1), 6);
	});

	test('a process that dies while reading takes nothing', async () => {
		const { leader, tty, fd } = await make_session();
		const child = make_process({ parent: leader });
		const reading = syscall(child, 'read', fd, 10, -1);
		await setImmediate();
		child.kill(Signal.KILL);
		tty.receive('kept\n');
		assert.equal(await reading, -Errno.EINTR);
		assert.equal(await syscall(leader, 'read', fd, 10, -1), 5);
	});

	test('the session ends with its leader', async () => {
		const { leader, tty } = await make_session();
		const init = processes.get(1);
		const child = make_process({ parent: leader });
		const signals: string[] = [];
		for (const name of ['SIGHUP', 'SIGCONT'] as const) child.sig_action(name, name => signals.push(name));
		leader.exit();
		assert.deepEqual([tty.session, tty.foreground, child.tty], [undefined, undefined, null]);
		if (init) assert.deepEqual(signals, ['SIGHUP', 'SIGCONT']);
	});

	test('spawn puts what it starts in front', async () => {
		const { leader, tty } = await make_session();
		fs.mkdirSync('/bin', { recursive: true });
		fs.writeFileSync('/bin/sleeper', assemble([{ name: 'SYS_poll', args: [0, 0, -1] }], new Uint8Array(), 0), { mode: 0o755 });

		const child = await spawn(leader, '/bin/sleeper');
		assert.equal(tty.foreground, child.pid);
		tty.receive('\x1a');
		assert.ok(!child.stopped);
		tty.receive('\x03');
		assert.equal(await leader.wait(child.pid), 128 + Signal.INT);
		assert.equal(tty.foreground, leader.pid);
		assert.equal(leader.killed_by, undefined);
	});

	test('/proc/<pid>/stat', async () => {
		const parent = make_process();
		const child = make_process({ parent, argv: ['/bin/some (program)'] });
		const stat = (): string[] => {
			const text = fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8');
			const end = text.lastIndexOf(')');
			return [
				text.slice(0, end + 1),
				...text
					.slice(end + 2)
					.trim()
					.split(' '),
			];
		};
		child.comm = 'some (program)';
		assert.equal(stat().length, 51);
		assert.deepEqual(stat().slice(0, 5), [`${child.pid} (some (program))`, 'R', String(parent.pid), String(child.pgid), String(child.sid)]);

		const start = Number(stat()[20]);
		assert.ok(start > 0 && start <= Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 100 + 1);

		child.kill('SIGSTOP');
		assert.equal(stat()[1], 'T');
		child.kill('SIGCONT');
		await syscall(child, 'exit', 3);
		assert.deepEqual([stat()[1], stat().at(-1)], ['Z', String(3 << 8)]);
	});
});
