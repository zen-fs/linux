// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_NONBLOCK, O_RDWR } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import { EPOLLHUP, EPOLLIN, Signal } from '@zenfs/linux';
import { FcntlCommand, FD_CLOEXEC, FlockOperation, Stat, StatFs, WaitInfo, WaitOption, WaitTarget } from '@zenfs/linux/uapi/abi';
import { _IOWR } from '@zenfs/linux/uapi/ioctl';
import * as pidfd from '@zenfs/linux/uapi/pidfd';
import { ChildCode } from '@zenfs/linux/uapi/signal';
import { Errno } from 'kerium';
import assert from 'node:assert/strict';
import { before, beforeEach, suite, test } from 'node:test';
import { boot, make_process, region_of, syscall } from './common.ts';

let init: Process, proc: Process, child: Process;

before(boot);
beforeEach(() => {
	init = make_process();
	proc = make_process({ parent: init });
	child = make_process({ parent: proc });
});

const { Exited, NoHang, NoWait, Untraced, Continued } = WaitOption;

async function waitid(target: WaitTarget, id: number, options: number): Promise<Partial<Omit<WaitInfo, 'constructor'>> | number> {
	const result = await syscall(proc, 'waitid', target, id, options);
	if (result != 1) return result;
	const { pid, uid, cause, status } = new WaitInfo(region_of(proc).buffer);
	return { pid, uid, cause, status };
}

async function poll(fd: number): Promise<number> {
	await syscall(proc, 'poll', [{ fd, events: EPOLLIN }], 0);
	return new Uint16Array(region_of(proc).buffer)[0];
}

async function info(fd: number, mask: number, size: number = pidfd.Info.size): Promise<pidfd.Info | number> {
	const result = await syscall(proc, 'ioctl', fd, _IOWR(0xff, 11, size), { mask: BigInt(mask) });
	if (result < 0) return result;
	const bytes = new Uint8Array(pidfd.Info.size);
	bytes.set(region_of(proc).subarray(0, bytes.byteLength));
	return new pidfd.Info(bytes.buffer);
}

suite('waitid', () => {
	test('says how a child exited', async () => {
		child.exit(3);
		const expected = { pid: child.pid, uid: 0, cause: ChildCode.Exited, status: 3 };
		assert.deepEqual(await waitid(WaitTarget.All, 0, Exited | NoWait), expected);
		assert.deepEqual(await waitid(WaitTarget.Process, child.pid, Exited), expected);
		assert.equal(await waitid(WaitTarget.All, 0, Exited), -Errno.ECHILD);
	});

	test('says which signal killed a child', async () => {
		const waiting = waitid(WaitTarget.Group, 0, Exited);
		child.kill(Signal.SEGV);
		assert.deepEqual(await waiting, { pid: child.pid, uid: 0, cause: ChildCode.Killed, status: Signal.SEGV });
	});

	test('stopping and continuing', async () => {
		child.kill(Signal.STOP);
		assert.equal(await waitid(WaitTarget.All, 0, Exited | NoHang), 0);
		assert.deepEqual(await waitid(WaitTarget.All, 0, Untraced), { pid: child.pid, uid: 0, cause: ChildCode.Stopped, status: Signal.STOP });
		assert.equal(await waitid(WaitTarget.All, 0, Untraced | NoHang), 0);
		child.kill(Signal.CONT);
		assert.deepEqual(await waitid(WaitTarget.All, 0, Continued), { pid: child.pid, uid: 0, cause: ChildCode.Continued, status: Signal.CONT });
	});

	test('does not take a child that exited without being asked to', async () => {
		child.exit(0);
		assert.equal(await waitid(WaitTarget.All, 0, Continued | NoHang), 0);
		assert.equal(await syscall(proc, 'wait', -1), 0);
	});

	test('by descriptor', async () => {
		const other = make_process({ parent: proc });
		other.exit(1);
		const fd = await syscall(proc, 'pidfd_open', child.pid, O_NONBLOCK);
		assert.equal(await waitid(WaitTarget.Descriptor, fd, Exited), -Errno.EAGAIN);
		child.exit(2);
		assert.deepEqual(await waitid(WaitTarget.Descriptor, fd, Exited), { pid: child.pid, uid: 0, cause: ChildCode.Exited, status: 2 });
		assert.equal(await waitid(WaitTarget.Descriptor, fd, Exited), -Errno.ECHILD);
	});

	test('mistakes', async () => {
		assert.equal(await waitid(WaitTarget.All, 0, NoHang), -Errno.EINVAL);
		assert.equal(await waitid(WaitTarget.All, 0, Exited | 0x10), -Errno.EINVAL);
		assert.equal(await waitid(WaitTarget.Process, 0, Exited), -Errno.EINVAL);
		assert.equal(await waitid(9 as WaitTarget, 0, Exited), -Errno.EINVAL);
		assert.equal(await waitid(WaitTarget.Descriptor, 99, Exited), -Errno.EBADF);
		assert.equal(await waitid(WaitTarget.Descriptor, 0, Exited), -Errno.EBADF);
	});
});

suite('Descriptors', () => {
	test('become readable once the process exits, and hang up once it was waited for', async () => {
		const fd = await syscall(proc, 'pidfd_open', child.pid, 0);
		assert.equal(await syscall(proc, 'fcntl', fd, FcntlCommand.GetDescriptorFlags, 0), FD_CLOEXEC);
		assert.equal(await poll(fd), 0);
		const waiting = syscall(proc, 'poll', [{ fd, events: EPOLLIN }], -1);
		child.exit(0);
		assert.equal(await waiting, 1);
		assert.equal(await poll(fd), EPOLLIN);
		await syscall(proc, 'wait', child.pid);
		assert.equal(await poll(fd), EPOLLIN | EPOLLHUP);
	});

	test('are the same file for the same process', async () => {
		const inode_of = async (pid: number): Promise<bigint> => {
			await syscall(proc, 'fstat', await syscall(proc, 'pidfd_open', pid, 0));
			return new Stat(region_of(proc).buffer).ino;
		};
		assert.equal(await inode_of(child.pid), await inode_of(child.pid));
		assert.notEqual(await inode_of(child.pid), await inode_of(proc.pid));
	});

	test('can be recognized', async () => {
		const fd = await syscall(proc, 'pidfd_open', child.pid, 0);
		assert.equal(await syscall(proc, 'fstatfs', fd), StatFs.size);
		assert.equal(new StatFs(region_of(proc).buffer).type, 0x50494446);
		assert.equal(fs.readlinkSync(`/proc/${proc.pid}/fd/${fd}`), 'anon_inode:[pidfd]');
		const pid_line = () => fs.readFileSync(`/proc/${proc.pid}/fdinfo/${fd}`, 'utf8').split('\n')[3];
		assert.equal(pid_line(), `Pid:\t${child.pid}`);
		child.exit(0);
		await syscall(proc, 'wait', child.pid);
		assert.equal(pid_line(), 'Pid:\t-1');
	});

	test('mistakes', async () => {
		assert.equal(await syscall(proc, 'pidfd_open', 0, 0), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'pidfd_open', child.pid, 1), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'pidfd_open', 99999, 0), -Errno.ESRCH);
	});
});

suite('Signals', () => {
	test('to a process', async () => {
		const fd = await syscall(proc, 'pidfd_open', child.pid, 0);
		assert.equal(await syscall(proc, 'pidfd_send_signal', fd, 0, 0), 0);
		assert.equal(await syscall(proc, 'pidfd_send_signal', fd, Signal.TERM, 0), 0);
		assert.equal(child.killed_by, Signal.TERM);
		assert.equal(await syscall(proc, 'pidfd_send_signal', fd, 0, 0), 0);
		await syscall(proc, 'wait', child.pid);
		assert.equal(await syscall(proc, 'pidfd_send_signal', fd, 0, 0), -Errno.ESRCH);
	});

	test('to a process group', async () => {
		child.pgid = child.pid;
		const member = make_process({ parent: child });
		const fd = await syscall(proc, 'pidfd_open', child.pid, 0);
		assert.equal(await syscall(proc, 'pidfd_send_signal', fd, Signal.TERM, pidfd.SignalFlag.ProcessGroup), 0);
		assert.deepEqual([child.zombie, member.zombie, proc.zombie], [true, true, false]);
	});

	test('mistakes', async () => {
		assert.equal(await syscall(proc, 'pidfd_send_signal', 0, 0, 0), -Errno.EBADF);
		assert.equal(await syscall(proc, 'pidfd_send_signal', pidfd.Self.ThreadGroup, 0, 3), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'pidfd_send_signal', pidfd.Self.ThreadGroup, 0, 0), 0);
	});
});

suite('Information', () => {
	const always = BigInt(pidfd.InfoFlag.Pid | pidfd.InfoFlag.Credentials | pidfd.InfoFlag.ControlGroup);

	test('about a process that is running', async () => {
		const fd = await syscall(proc, 'pidfd_open', child.pid, 0);
		const found = (await info(fd, pidfd.InfoFlag.Exit)) as pidfd.Info;
		assert.deepEqual([found.mask, found.cgroupid, found.pid, found.tgid, found.ppid], [always, 1n, child.pid, child.pid, proc.pid]);
	});

	test('about how it ended', async () => {
		const fd = await syscall(proc, 'pidfd_open', child.pid, 0);
		child.exit(3);
		assert.equal(((await info(fd, pidfd.InfoFlag.Exit)) as pidfd.Info).mask, always);
		await syscall(proc, 'wait', child.pid);
		const found = (await info(fd, pidfd.InfoFlag.Exit)) as pidfd.Info;
		assert.deepEqual([found.mask, found.exit_code, found.pid], [BigInt(pidfd.InfoFlag.Exit | pidfd.InfoFlag.ControlGroup), 0x300, 0]);
		assert.equal(await info(fd, 0), -Errno.ESRCH);
	});

	test('depends on the size of the structure', async () => {
		const fd = await syscall(proc, 'pidfd_open', child.pid, 0);
		const wanted = pidfd.InfoFlag.SupportedMask | pidfd.InfoFlag.CoreDump;
		assert.equal(await info(fd, wanted, 56), -Errno.EINVAL);
		assert.equal(((await info(fd, wanted, 64)) as pidfd.Info).mask, always);
		const found = (await info(fd, wanted)) as pidfd.Info;
		assert.equal(found.mask, always | BigInt(wanted));
		assert.equal(found.coredump_mask, pidfd.CoreDumpFlag.User);
	});
});

suite('Descriptors of another process', () => {
	test('are for the same open file', async () => {
		fs.writeFileSync('/taken', 'data');
		const theirs = await syscall(child, 'open', '/taken', O_RDWR, 0);
		await syscall(child, 'flock', theirs, FlockOperation.Exclusive);
		const fd = await syscall(proc, 'pidfd_open', child.pid, 0);
		const taken = await syscall(proc, 'pidfd_getfd', fd, theirs, 0);
		assert.equal(await syscall(proc, 'flock', taken, FlockOperation.Exclusive | FlockOperation.NonBlocking), 0);
		assert.equal(await syscall(proc, 'pidfd_getfd', fd, 99, 0), -Errno.EBADF);
		child.exit(0);
		assert.equal(await syscall(proc, 'pidfd_getfd', fd, theirs, 0), -Errno.ESRCH);
	});

	test('need the same user', async () => {
		const fd = await syscall(proc, 'pidfd_open', child.pid, 0);
		Object.assign(proc.context.credentials, { uid: 1000, euid: 1000, suid: 1000 });
		proc.caps = { ...proc.caps, effective: 0n };
		assert.equal(await syscall(proc, 'pidfd_getfd', fd, 0, 0), -Errno.EPERM);
	});
});
