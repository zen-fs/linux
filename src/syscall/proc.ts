// SPDX-License-Identifier: LGPL-3.0-or-later
/** The process and signal syscalls */
import { O_NONBLOCK } from '@zenfs/core/constants';
import { CapData, UtsName, WaitInfo, WaitOption, WaitTarget } from '@zenfs/linux/uapi/abi';
import * as reboot from '@zenfs/linux/uapi/reboot';
import { ChildCode } from '@zenfs/linux/uapi/signal';
import { withErrno } from 'kerium';
import { Cap, cap_set, require_capable } from '../capability.js';
import { execve, spawn } from '../fs/exec.js';
import { flags_of } from '../fs/fcntl.js';
import { fget } from '../fs/file.js';
import { pidfd_getfd, pidfd_open, pidfd_process, pidfd_send_signal } from '../fs/pidfs.js';
import { setns, unshare } from '../nsproxy.js';
import type { ChildEvent, Process } from '../process.js';
import { kill, processes, wait_clone_options } from '../process.js';
import { do_reboot } from '../reboot.js';
import { Signal, signal_of } from '../signal.js';
import { set_domainname, set_hostname } from '../uts.js';
import { give_setting } from './event.js';
import { define_syscall, thread_of } from './table.js';

define_syscall('getpid', proc => proc.pid);
define_syscall('getppid', proc => proc.ppid);
define_syscall('getuid', proc => proc.context.credentials.uid);
define_syscall('geteuid', proc => proc.context.credentials.euid);
define_syscall('getgid', proc => proc.context.credentials.gid);
define_syscall('getegid', proc => proc.context.credentials.egid);

define_syscall('exit', (proc, code) => {
	proc.exit(code);
});

define_syscall('spawn', async (proc, path, argv, env, cwd) => {
	const child = await spawn(proc, path, argv, env, { cwd });
	return child.pid;
});

/**
 * The thread does not survive this: a fresh image is a fresh thread, which is as close to what
 * `execve` does as there is here. Whatever it returns is written to a page nobody is reading.
 */
define_syscall('execve', async (proc, path, argv, env) => {
	await execve(proc, path, argv, env);
	return 0;
});

define_syscall('wait', (proc, pid) => proc.wait(pid));

/** What a wait status says, i.e. `struct waitid_info` */
function wait_info({ child, status }: ChildEvent): { cause: ChildCode; status: number } {
	if (child.dead) return child.killed_by ? { cause: ChildCode.Killed, status: child.killed_by } : { cause: ChildCode.Exited, status: status >> 8 };
	return status == 0xffff ? { cause: ChildCode.Continued, status: Signal.CONT } : { cause: ChildCode.Stopped, status: status >> 8 };
}

const waitid_options = WaitOption.NoHang | WaitOption.Untraced | WaitOption.Exited | WaitOption.Continued | WaitOption.NoWait;

/** Find out which children to wait for, i.e. `kernel_waitid_prepare` */
function waitid_target(proc: Process, target: WaitTarget, id: number): { matches: (child: Process) => boolean; nowait?: boolean } {
	switch (target) {
		case WaitTarget.All:
			return { matches: () => true };
		case WaitTarget.Process:
			if (id <= 0) throw withErrno('EINVAL');
			return { matches: ({ pid }) => pid == id };
		case WaitTarget.Group: {
			if (id < 0) throw withErrno('EINVAL');
			const group = id || proc.pgid;
			return { matches: ({ pgid }) => pgid == group };
		}
		case WaitTarget.Descriptor: {
			if (id < 0) throw withErrno('EINVAL');
			const handle = fget(proc.context, id);
			const found = pidfd_process(handle);
			return { matches: child => child === found, nowait: !!(flags_of(handle) & O_NONBLOCK) };
		}
		default:
			throw withErrno('EINVAL');
	}
}

define_syscall('waitid', async (proc, target, id, options) => {
	if (options & ~(waitid_options | wait_clone_options)) throw withErrno('EINVAL');
	if (!(options & (WaitOption.Exited | WaitOption.Untraced | WaitOption.Continued))) throw withErrno('EINVAL');

	const { matches, nowait } = waitid_target(proc, target, id);
	const event = await proc.wait_for_child(matches, nowait ? options | WaitOption.NoHang : options);
	if (!event) {
		if (options & WaitOption.NoHang) return 0;
		throw withErrno('EAGAIN');
	}

	const { pid, context } = event.child;
	const { region } = thread_of(proc);
	Object.assign(new WaitInfo(region.buffer, region.byteOffset), { pid, uid: context.credentials.uid, ...wait_info(event) });
	thread_of(proc).filled(WaitInfo.size);
	return 1;
});

define_syscall('pidfd_open', pidfd_open);
define_syscall('pidfd_send_signal', (proc, fd, signal, flags) => pidfd_send_signal(proc, fd, signal, undefined, flags));
define_syscall('pidfd_getfd', pidfd_getfd);

define_syscall('setitimer', (proc, which, value, interval) => give_setting(proc, proc.setitimer(which, value, interval)));

define_syscall('kill', (proc, pid, signal) => {
	// Linux checks that the sender is allowed to signal the target; here every process is the same user
	// @todo have multi-user support
	kill(pid, signal && signal_of(signal), proc);
});

define_syscall('sigaction', (proc: Process, signal, caught) => {
	const sig = signal_of(signal);
	if (caught) proc.catch_signal(sig);
	else proc.uncatch_signal(sig);
});

define_syscall('take_signal', proc => proc.dequeue_signal(~proc.blocked)?.signal ?? 0);

define_syscall('uname', proc => {
	const { region } = thread_of(proc);
	region.fill(0, 0, UtsName.size);

	Object.assign(new UtsName(region.buffer, region.byteOffset), proc.uts);

	return thread_of(proc).filled(UtsName.size);
});

define_syscall('sethostname', (proc, name) => {
	require_capable(proc, Cap.SYS_ADMIN);
	set_hostname(proc.uts, name);
});

define_syscall('setdomainname', (proc, name) => {
	require_capable(proc, Cap.SYS_ADMIN);
	set_domainname(proc.uts, name);
});

define_syscall('reboot', (proc, magic1, magic2, command, argument) => {
	require_capable(proc, Cap.SYS_BOOT);
	if (magic1 != reboot.magic1 || !reboot.magic2.includes(magic2)) throw withErrno('EINVAL');
	do_reboot(command, argument);
});

define_syscall('unshare', unshare);
define_syscall('setns', setns);

/** Whose capabilities a `capget` or `capset` means. Linux takes 0 for the caller. */
function target_of(proc: Process, pid: number): Process {
	if (!pid || pid === proc.pid) return proc;

	const target = processes.get(pid);
	if (!target) throw withErrno('ESRCH');
	return target;
}

define_syscall('capget', (proc, pid) => {
	const { region } = thread_of(proc);
	region.fill(0, 0, CapData.size);

	const { effective, permitted, inheritable } = target_of(proc, pid).caps;
	Object.assign(new CapData(region.buffer, region.byteOffset), { effective, permitted, inheritable });

	return thread_of(proc).filled(CapData.size);
});

define_syscall('capset', (proc, pid, effective, permitted, inheritable) => {
	if (pid && pid !== proc.pid) throw withErrno('EPERM', 'capabilities may only be set on the calling process');

	proc.caps = cap_set(proc.caps, { effective: BigInt(effective), permitted: BigInt(permitted), inheritable: BigInt(inheritable) });
});
