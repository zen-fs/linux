// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FSContext } from '@zenfs/core';
import { bindContext, boundContexts, defaultContext, fs } from '@zenfs/core';
import { O_RDWR } from '@zenfs/core/constants';
import { dupFD, toFD } from '@zenfs/core/vfs/file.js';
import type { UtsNameFields } from '@zenfs/linux/uapi/abi';
import { comm_size, SignalActionFlag, WaitOption } from '@zenfs/linux/uapi/abi';
import { ChildCode, SignalCode } from '@zenfs/linux/uapi/signal';
import { UV, withErrno } from 'kerium';
import { warn } from 'kerium/log';
import type { Capabilities } from './capability.js';
import type { Cgroup } from './cgroup/cgroup.js';
import { cgroup_root, init_cgroup_namespace } from './cgroup/cgroup.js';
import type { CgroupNamespace } from './cgroup/namespace.js';
import { copy_capabilities, initial_capabilities } from './capability.js';
import { console_tty } from './console.js';
import type { TTY } from './drivers/tty/tty.js';
import { DeviceHandle } from './fs/file.js';
import { finish_close } from './fs/file_table.js';
import { remove_locks } from './fs/locks.js';
import { mount_namespace_of } from './fs/namespace.js';
import { open_file } from './fs/open.js';
import { put_unused } from './nsproxy.js';
import type { Limits } from './rlimit.js';
import { initial_limits } from './rlimit.js';
import type { PendingSignal, SignalDisposition, SignalHandler, SignalInfo, SignalLike, SignalSet } from './signal.js';
import { default_action, SIG_DFL, SIG_IGN, sig_in_set, sig_kernel_only, Signal, signal_name, signal_of, sigset_of } from './signal.js';
import type { ProcessMemory } from './mm/nommu.js';
import { uptime } from './sysinfo.js';
import type { Thread } from './thread.js';
import type { ClockTimer, TimerSetting } from './timer.js';
import { IntervalTimer } from './timer.js';
import { init_uts } from './uts.js';
import { wait_event, wait_event_any, WaitQueue } from './wait.js';

export interface ProcessInit {
	argv?: string[];
	env?: Record<string, string>;
	cwd?: string;
	parent?: Process;
	tty?: TTY | null;
	context?: FSContext;
	/** The cgroup to start in, instead of the one of the parent */
	cgroup?: Cgroup;
	/**
	 * What to open the standard descriptors on when there is no parent to inherit them from.
	 * @default '/dev/console'
	 */
	console?: string;
}

export const processes = new Map<number, Process>();

/** What each `ITIMER_*` raises when it goes off. */
const itimer_signals: Record<number, Signal> = {
	0: Signal.ALRM,
	1: Signal.VTALRM,
	2: Signal.PROF,
};

/** The process that is running right now, i.e. what `current` points at in Linux. */
export let current: Process | undefined;

export function set_current(proc: Process | undefined): Process | undefined {
	const previous = current;
	current = proc;
	return previous;
}

/** What a process that runs the program at `path` is called */
export function comm_of(path: string): string {
	return path.slice(path.lastIndexOf('/') + 1).slice(0, comm_size - 1);
}

/** What says which children to wait for */
export const wait_clone_options = WaitOption.NotOfThreads | WaitOption.All | WaitOption.Clones;

/** Something that happened to a child */
export interface ChildEvent {
	readonly child: Process;
	/** A wait status */
	readonly status: number;
}

const kIsProcessExit = Symbol('process.exit');

/** A process, basically the same as `struct task_struct` */
export class Process {
	/** The context this process runs in. Its id is the pid. */
	public readonly context: FSContext;

	/** What the process is running on, once it has been given a program */
	public thread?: Thread;

	/** The memory of the program, if it is something the kernel can use */
	public mm?: ProcessMemory;

	/**
	 * The signals userspace asked to handle itself, i.e. the ones with something other than `SIG_DFL`.
	 * The kernel raises these on the thread instead of acting on them.
	 */
	public readonly caught = new Set<Signal>();

	/** The signals userspace asked not to get, i.e. the ones with `SIG_IGN` */
	public readonly ignored = new Set<Signal>();

	/** What a program with linear memory last gave `sigaction` */
	public readonly actions = new Map<Signal, SignalDisposition>();

	/** The signals that are held back */
	public blocked: SignalSet = 0n;

	/** The signals that are blocked, or that the thread has to handle */
	protected pending: PendingSignal[] = [];

	/** Woken when a signal is held back, i.e. `signalfd_wqh` */
	public readonly held_wait = new WaitQueue();

	/** What to go back to blocking once a signal has been handled, i.e. `saved_sigmask` */
	public saved_mask?: SignalSet;

	/**
	 * Woken when a signal is raised on the process, so a syscall the kernel is still working on can
	 * come back with `EINTR` instead of leaving the thread waiting on something nobody will finish.
	 */
	public readonly sigwait = new WaitQueue();

	protected readonly _exited = Promise.withResolvers<number>();

	/** Resolves with the exit code once the process has stopped */
	public readonly exited: Promise<number> = this._exited.promise;

	/** Whether everything the process had is released too, which is when it can be waited for, i.e. `exit_state` */
	public dead: boolean = false;

	/** Whether the process has been waited for, so nothing is left of it */
	public reaped: boolean = false;

	/** Woken when the process has exited, and when it has been waited for, i.e. `wait_pidfd` */
	public readonly exit_wait = new WaitQueue();

	/** Whether the process has stopped but not yet been waited for */
	public get zombie(): boolean {
		return this.code !== undefined;
	}

	/** How the process ended, as a wait status */
	public get wait_status(): number {
		return this.killed_by ?? ((this.code ?? 0) & 0xff) << 8;
	}

	/** Whatever forked this process, or whatever adopted it once that exited. */
	public parent?: Process;

	public readonly children = new Set<Process>();

	/** Woken when something happens to a child, i.e. `wait_chldexit` */
	public readonly child_wait = new WaitQueue();

	/** The process group, which has the pid of its leader */
	public pgid: number;

	/** The session, which has the pid of its leader */
	public sid: number;

	/** Whether the process was given a program since it was forked, i.e. not `PF_FORKNOEXEC` */
	public did_exec: boolean = false;

	/**
	 * Whether the process comes from `spawn`, whose callers don't do job control.
	 * It is in front of the terminal until it exits, and nothing would continue it if it were stopped.
	 */
	public spawned: boolean = false;

	public argv: string[];
	public env: Record<string, string> = {};

	/** The controlling terminal */
	public tty: TTY | null;

	/** What was in the foreground of the terminal the session had until that hung up, i.e. `tty_old_pgrp` */
	public old_foreground?: number;

	/** How long the kernel had been running when the process was made, in seconds */
	public readonly start_time: number = uptime();

	/** The path of the program currently loaded */
	public exe?: string;

	/** What the process is allowed to do beyond what its uid allows, inherited across a fork */
	public caps: Capabilities;

	/** What the process stopped with, once it has. */
	public code?: number;

	/** The signal that killed the process, if one did */
	public killed_by?: Signal;

	/** Whether a job control signal has stopped the process, like `JOBCTL_STOPPED` */
	public stopped: boolean = false;

	/** What the parent can be told about the process being stopped or continued, as a wait status */
	protected job_status?: number;

	/** The cgroup that the process is in. `Cgroup.attach` changes this. */
	public cgroup: Cgroup;

	/** What the process sees of the cgroups */
	public cgroup_namespace: CgroupNamespace;

	/** The names of the system for the process, i.e. its UTS namespace */
	public uts: UtsNameFields;

	/** Whether the process is held up because it is stopped or its cgroup is frozen */
	public frozen: boolean = false;

	/** Woken when the process is continued, thawed or killed */
	protected readonly continue_wait = new WaitQueue();

	/**
	 * What the process has asked to be told about, like `struct sighand_struct`.
	 * A signal with nothing here gets its {@link default_action}.
	 */
	public readonly sigHandlers = new Map<Signal, Set<SignalHandler>>();

	/** The descriptors `execve` closes. `F_SETFD` changes this. */
	public readonly close_on_exec = new Set<number>();

	/** A pid is the id of the process' context. */
	public get pid(): number {
		return this.context.id;
	}

	public get ppid(): number {
		return this.parent?.pid ?? 0;
	}

	/** The name of the process, which is that of its program until it changes it */
	public comm: string;

	/** How much of the CPU the process leaves to others, from -20 to 19 */
	public nice: number;

	/** An `IoPriorityClass` and a level, or 0 when it depends on `nice`. Nothing uses this yet. */
	public io_priority: number;

	/** What the process may use of everything, by `RLIMIT_*` */
	public readonly limits: Limits;

	/** Some of `SecureBit` and the locks for them */
	public secure_bits: number;

	/** How much sooner the process should be ended than others when there is no memory left, from -1000 to 1000. Nothing uses this yet. */
	public oom_score_adj: number;

	/** Whether programs can't give the process more privileges */
	public no_new_privileges: boolean;

	/** Whether the process adopts what its descendants leave behind, i.e. `is_child_subreaper` */
	public subreaper: boolean = false;

	/** Whether the process can be debugged, i.e. `SUID_DUMP_USER` */
	public dumpable: boolean = true;

	/** What to send to the parent when the process exits, or 0 for nothing */
	public exit_signal: Signal | 0 = Signal.CHLD;

	/** Whether nothing waits for the process, so it is gone as soon as it exits */
	public autoreap: boolean = false;

	/** What to send to the process when its parent exits */
	public death_signal?: Signal;

	/** @throws EAGAIN when its cgroup can't have any more */
	public constructor(init: ProcessInit = {}) {
		this.cgroup = init.cgroup ?? init.parent?.cgroup ?? cgroup_root;
		this.cgroup.can_fork();
		this.cgroup_namespace = init.parent?.cgroup_namespace ?? init_cgroup_namespace;
		this.uts = init.parent?.uts ?? init_uts;
		this.parent = init.parent;

		const parent = init.parent?.context ?? defaultContext;
		this.context = init.context ?? bindContext.call(parent, { pwd: init.cwd ?? parent.pwd });
		this.context.literalBackslashes = true;

		this.argv = init.argv ?? [];
		this.env = init.env ?? {};
		this.comm = init.parent?.comm ?? comm_of(this.argv[0] ?? '');
		this.nice = init.parent?.nice ?? 0;
		this.io_priority = init.parent?.io_priority ?? 0;
		this.oom_score_adj = init.parent?.oom_score_adj ?? 0;
		this.limits = init.parent ? { ...init.parent.limits } : initial_limits();
		this.no_new_privileges = init.parent?.no_new_privileges ?? false;
		this.secure_bits = init.parent?.secure_bits ?? 0;
		this.caps = init.parent ? copy_capabilities(init.parent.caps) : initial_capabilities();

		this.pgid = init.parent?.pgid ?? this.pid;
		this.sid = init.parent?.sid ?? this.pid;
		this.tty = init.tty !== undefined ? init.tty : init.parent ? init.parent.tty : console_tty;
		if (!init.parent && this.tty && this.tty.session === undefined) this.tty.set_session(this);

		if (init.parent)
			for (const [fd, handle] of init.parent.context.descriptors) {
				this.context.descriptors.set(fd, handle.ref());
				this.set_close_on_exec(fd, init.parent.close_on_exec.has(fd));
			}
		else {
			const { handle, opening } = open_file(this.context, init.console ?? '/dev/console', { flag: O_RDWR });
			const fd = toFD(handle, this.context);
			dupFD(this.context, fd);
			dupFD(this.context, fd);

			opening?.catch(error => {
				warn(`unable to open an initial console: ${String(error)}`);
				for (const [fd, open] of [...this.context.descriptors]) if (open === handle) fs.closeSync.call(this.context, fd);
			});
		}

		this.parent?.children.add(this);
		processes.set(this.pid, this);
		this.cgroup.add(this);
	}

	public get cwd(): string {
		return this.context.pwd;
	}

	public chdir(directory: string): void {
		const target = fs.realpathSync.call(this.context, directory) as string;
		if (!fs.statSync.call(this.context, target)!.isDirectory()) throw UV('ENOTDIR', { syscall: 'chdir', path: target });
		this.context.pwd = target;
		this.env.PWD = target;
	}

	/** This has to be called for every new descriptor, since the last one with its number may have been different */
	public set_close_on_exec(fd: number, close: boolean): void {
		if (close) this.close_on_exec.add(fd);
		else this.close_on_exec.delete(fd);
	}

	/** Ask to be told when a signal arrives, like `sigaction` with a handler. */
	public sig_action(signal: SignalLike, handler: SignalHandler): void {
		const sig = signal_of(signal);
		if (sig_kernel_only(sig)) throw withErrno('EINVAL', `${signal_name(sig)} cannot be caught or ignored`);

		let handlers = this.sigHandlers.get(sig);
		if (!handlers) this.sigHandlers.set(sig, (handlers = new Set()));
		handlers.add(handler);
	}

	/**
	 * Stop listening for a signal, like going back to `SIG_DFL`.
	 * Without a handler every one installed for the signal is taken off.
	 */
	public sig_default(signal: SignalLike, handler?: SignalHandler): void {
		const sig = signal_of(signal);
		if (!handler) this.sigHandlers.delete(sig);
		else if (this.sigHandlers.get(sig)?.delete(handler) && !this.sigHandlers.get(sig)!.size) this.sigHandlers.delete(sig);
	}

	/** Tell the kernel userspace handles this signal itself, i.e. it is no longer `SIG_DFL` */
	public catch_signal(signal: SignalLike): void {
		const sig = signal_of(signal);
		if (sig_kernel_only(sig)) throw withErrno('EINVAL', `${signal_name(sig)} cannot be caught or ignored`);
		this.caught.add(sig);
	}

	/** Go back to the default action for a signal */
	public uncatch_signal(signal: SignalLike): void {
		this.caught.delete(signal_of(signal));
	}

	/** Change what a signal does, i.e. `do_sigaction` */
	public set_action(signal: Signal, action: SignalDisposition): void {
		if (action.handler == SIG_DFL || action.handler == SIG_IGN) this.uncatch_signal(signal);
		else this.catch_signal(signal);

		if (action.handler == SIG_IGN) this.ignored.add(signal);
		else this.ignored.delete(signal);

		if (this.ignored.has(signal) || (action.handler == SIG_DFL && default_action(signal) == 'ign')) this.dequeue_signals(sigset_of(signal));
		this.actions.set(signal, action);
	}

	/** Go back to the default action for everything that isn't ignored, i.e. `flush_signal_handlers` */
	public flush_signal_handlers(): void {
		this.caught.clear();
		for (const signal of [...this.actions.keys()]) if (!this.ignored.has(signal)) this.actions.delete(signal);
	}

	/** Whether nothing happens when a signal arrives, i.e. `is_ignored` */
	public is_ignored(signal: Signal): boolean {
		return this.ignored.has(signal) || sig_in_set(this.blocked, signal);
	}

	/** The signals that arrived while they were blocked */
	public get held(): SignalSet {
		return this.raised & this.blocked;
	}

	/** The signals that nothing has handled yet, whether they are blocked or not */
	public get raised(): SignalSet {
		return sigset_of(...this.pending.map(({ signal }) => signal));
	}

	/** Let the thread know whether it has any signals to handle, i.e. `recalc_sigpending` */
	protected recalc_pending(): void {
		if (this.thread) this.thread.signal_pending = this.pending.some(({ signal }) => !sig_in_set(this.blocked, signal));
	}

	/** Take every pending signal out of `set` */
	protected dequeue_signals(set: SignalSet): PendingSignal[] {
		const { pending } = this;
		this.pending = pending.filter(({ signal }) => !sig_in_set(set, signal));
		this.recalc_pending();
		return pending.filter(({ signal }) => sig_in_set(set, signal));
	}

	/** Take the pending signal out of `set` with the lowest number, i.e. `dequeue_signal` */
	public dequeue_signal(set: SignalSet): PendingSignal | undefined {
		let first: PendingSignal | undefined;
		for (const pending of this.pending) {
			if (sig_in_set(set, pending.signal) && (!first || pending.signal < first.signal)) first = pending;
		}
		if (!first) return;

		this.pending.splice(this.pending.indexOf(first), 1);
		this.recalc_pending();
		return first;
	}

	/** Change which signals are held back, and act on the ones that no longer are, i.e. `set_current_blocked` */
	public set_blocked(mask: SignalSet): void {
		this.blocked = mask & ~sigset_of(Signal.KILL, Signal.STOP);
		for (const { signal, ...info } of this.dequeue_signals(~this.blocked)) this.kill(signal, info);
	}

	/** Take a signal that the program has to handle, i.e. `get_signal` */
	public take_signal(): { signal: Signal; action: SignalDisposition; restore: SignalSet } | undefined {
		while (true) {
			const signal = this.dequeue_signal(~this.blocked)?.signal;
			if (!signal) return;

			const action = this.actions.get(signal);
			if (!action || !this.caught.has(signal)) continue;

			const restore = this.saved_mask ?? this.blocked;
			this.saved_mask = undefined;
			this.blocked |= action.mask | (action.flags & SignalActionFlag.NoDefer ? 0n : sigset_of(signal));
			this.recalc_pending();
			if (action.flags & SignalActionFlag.ResetHandler) this.set_action(signal, { ...action, handler: SIG_DFL });
			return { signal, action, restore };
		}
	}

	protected stop(signal: Signal): void {
		if (this.stopped) return;
		this.stopped = true;
		this.thread?.interrupt();
		this.tell_parent(0x7f | (signal << 8), ChildCode.Stopped, signal);
	}

	protected continue(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.continue_wait.wake_up();
		this.tell_parent(0xffff, ChildCode.Continued, Signal.CONT);
	}

	/** Act on the cgroup of the process having to freeze or thaw, i.e. `cgroup_freeze_task` */
	public update_freezing(): void {
		if (this.cgroup.freezing) this.thread?.interrupt();
		else this.continue_wait.wake_up();
	}

	/** Wait for as long as the process is stopped or frozen, i.e. `do_signal_stop` and `do_freezer_trap` */
	public async hold(): Promise<void> {
		const can_continue = (): boolean => this.zombie || (!this.stopped && !this.cgroup.freezing);
		if (can_continue()) return;

		this.frozen = true;
		this.cgroup.update();
		await wait_event(this.continue_wait, can_continue);
		this.frozen = false;
		this.cgroup.update();
	}

	/** What a signal about the process says */
	protected info(code: SignalInfo['code'], status?: number): SignalInfo {
		return { code, pid: this.pid, uid: this.context.credentials.uid, status };
	}

	/** i.e. `do_notify_parent_cldstop` */
	protected tell_parent(job_status: number, code: ChildCode, signal: Signal): void {
		this.job_status = job_status;
		if (!this.parent) return;
		if (!((this.parent.actions.get(Signal.CHLD)?.flags ?? 0) & SignalActionFlag.NoChildStop))
			this.parent.kill(Signal.CHLD, this.info(code, signal));
		this.parent.child_wait.wake_up();
	}

	/** Keep a signal until something takes it, i.e. `__send_signal_locked` */
	protected queue_signal(signal: Signal, info: SignalInfo): void {
		// Only the real-time ones can be there more than once
		if (signal < Signal.RTMIN && this.pending.some(pending => pending.signal == signal)) return;
		this.pending.push({ signal, ...info });
	}

	/** Send a signal to the process, i.e. `send_signal_locked` */
	public kill(signal: SignalLike, info: SignalInfo = { code: SignalCode.Kernel }): boolean {
		const sig = signal_of(signal);

		if (this.code !== undefined) return false;

		if (sig == Signal.CONT) this.continue();

		const handlers = sig_kernel_only(sig) ? undefined : this.sigHandlers.get(sig);

		if (handlers?.size) {
			const name = signal_name(sig);
			for (const handler of [...handlers]) handler(name, sig);
			return true;
		}

		if (!sig_kernel_only(sig)) {
			// What happens to a blocked signal can still change
			if (sig_in_set(this.blocked, sig)) {
				this.queue_signal(sig, info);
				this.held_wait.wake_up();
				return true;
			}

			if (this.ignored.has(sig)) return false;

			// Userspace asked for this one, so it goes to the thread and runs there
			if (this.caught.has(sig) && this.thread) {
				this.queue_signal(sig, info);
				this.recalc_pending();
				this.thread.interrupt();
				return true;
			}
		}

		if (this.pid == 1) return false;

		switch (default_action(sig)) {
			case 'ign':
				return false;
			case 'stop':
				// Nothing would continue it
				if (sig != Signal.STOP && is_orphaned_pgrp(this.pgid)) return false;
				this.stop(sig);
				return true;
			case 'cont':
				return true;
			case 'term':
			case 'core':
				this.killed_by = sig;
				this.exit(128 + sig);
				return true;
		}
	}

	/**
	 * Stop the process.
	 *
	 * What is left is a zombie: it keeps its pid and its exit code until its parent waits for it,
	 * the way Linux keeps one around so a `wait` that comes late still has something to find.
	 */
	public exit(code: number = 0): void {
		if (this.code !== undefined) return;
		this.code = code;

		for (const which of this.itimers.keys()) this.setitimer(which, 0, 0);
		this.delete_timers();

		this.thread?.kill();
		this.thread = undefined;
		this.mm?.release();
		this.mm = undefined;
		this.stopped = false;
		this.continue_wait.wake_up();
		this.sigwait.wake_up();

		const reaper = this.new_reaper();

		for (const child of [...this.children]) {
			if (!reaper) {
				child.exit(child.code ?? 0);
				continue;
			}

			this.children.delete(child);
			child.parent = reaper;
			child.exit_signal = Signal.CHLD;
			reaper.children.add(child);
			if (child.dead) child.notify_parent();
			else if (child.death_signal) child.kill(child.death_signal);
		}

		const released: Promise<void>[] = [];

		for (const [fd, handle] of [...this.context.descriptors]) {
			remove_locks(this.context, handle);
			try {
				fs.closeSync.call(this.context, fd);
			} catch {
				// A descriptor that is already gone is not worth failing an exit over
			}
			finish_close(handle);
			if (handle instanceof DeviceHandle && handle.released) released.push(handle.released);
		}

		put_unused(mount_namespace_of(this.context));

		if (this.spawned && this.tty?.foreground === this.pgid) this.tty.foreground = this.parent?.pgid;
		if (this.sid == this.pid) {
			if (this.tty) this.tty.leave_session(this.sid, true);
			else if (this.old_foreground !== undefined) {
				kill_pgrp(this.old_foreground, Signal.HUP);
				kill_pgrp(this.old_foreground, Signal.CONT);
			}
		}

		// Whoever waits for the process can count on its files being released, i.e. `exit_files` before `exit_notify`
		if (released.length) void Promise.all(released).then(() => this.notify_parent());
		else this.notify_parent();

		// With no parent left to wait for it, there is nothing to keep the zombie around for
		if (!this.parent) this.reap();
	}

	/** What adopts the children of the process, i.e. `find_new_reaper` */
	protected new_reaper(): Process | undefined {
		for (let ancestor = this.parent; ancestor; ancestor = ancestor.parent) if (ancestor.subreaper && !ancestor.zombie) return ancestor;
		const init = processes.get(1);
		return init === this ? undefined : init;
	}

	/** Let the parent know that the process can be waited for, i.e. `exit_notify` */
	protected notify_parent(): void {
		this.dead = true;
		this.cgroup.update();
		this._exited.resolve(this.code!);
		this.exit_wait.wake_up();

		const { parent } = this;
		if (!parent) return;

		const { exit_signal, killed_by } = this;
		const ignored = parent.ignored.has(Signal.CHLD) || !!((parent.actions.get(Signal.CHLD)?.flags ?? 0) & SignalActionFlag.NoChildWait);
		const unwanted = this.autoreap || (ignored && exit_signal == Signal.CHLD);
		if (exit_signal)
			parent.kill(exit_signal, killed_by ? this.info(ChildCode.Killed, killed_by) : this.info(ChildCode.Exited, this.code! & 0xff));
		if (unwanted) this.reap();
		parent.child_wait.wake_up();
	}

	/** Drop what is left of a stopped process, i.e. what a `wait` does once it has the exit code */
	public reap(): void {
		if (this.code === undefined) throw withErrno('ECHILD', 'The process is still running');

		this.parent?.children.delete(this);
		this.parent = undefined;
		processes.delete(this.pid);
		this.cgroup.remove(this);
		if (this.context !== defaultContext) boundContexts.delete(this.pid);
		this.reaped = true;
		this.exit_wait.wake_up();
	}

	/**
	 * Wait for something to happen to a child, i.e. `do_wait`.
	 * @param matches which children
	 * @param options some of `WaitOption`
	 * @returns nothing when that would mean waiting and `options` has `NoHang`
	 * @throws ECHILD when there is no such child
	 */
	public async wait_for_child(matches: (child: Process) => boolean, options: number): Promise<ChildEvent | undefined> {
		let found: ChildEvent | undefined;

		// i.e. `eligible_child`
		const is_eligible = ({ exit_signal }: Process): boolean =>
			!!(options & WaitOption.All) || (exit_signal != Signal.CHLD) == !!(options & WaitOption.Clones);

		const find = (): boolean => {
			const children = [...this.children].filter(child => is_eligible(child) && matches(child));
			if (!children.length) throw withErrno('ECHILD');

			for (const child of children) {
				const { job_status, dead, wait_status } = child;

				if (dead) {
					if (!(options & WaitOption.Exited)) continue;
					if (!(options & WaitOption.NoWait)) child.reap();
					found = { child, status: wait_status };
					return true;
				}

				if (job_status === undefined || !(options & (job_status == 0xffff ? WaitOption.Continued : WaitOption.Untraced))) continue;
				if (!(options & WaitOption.NoWait)) child.job_status = undefined;
				found = { child, status: job_status };
				return true;
			}

			return false;
		};

		await wait_event_any([this.child_wait], find, this, options & WaitOption.NoHang ? 0 : -1);
		return found;
	}

	/**
	 * Wait for something to happen to a child, i.e. `kernel_wait4`.
	 * @param pid which child, 0 for the ones in the same process group, -1 for any, or the negated id of a process group
	 * @returns nothing when that would mean waiting and `options` has `NoHang`
	 * @throws ECHILD when there is no such child
	 */
	public async wait_child(pid: number, options: number = 0): Promise<ChildEvent | undefined> {
		if (options & ~(WaitOption.NoHang | WaitOption.Untraced | WaitOption.Continued | wait_clone_options)) throw withErrno('EINVAL');
		const pgid = pid ? -pid : this.pgid;
		return await this.wait_for_child(child => pid == -1 || (pid > 0 ? child.pid == pid : child.pgid == pgid), options | WaitOption.Exited);
	}

	/**
	 * Wait for a child to exit and take its exit code.
	 * @param pid which child, or -1 for whichever exits first
	 * @throws ECHILD when there is no such child
	 */
	public async wait(pid: number = -1): Promise<number> {
		const { child } = (await this.wait_child(pid))!;
		return child.code!;
	}

	/** The interval timers, by `ITIMER_*`, i.e. `signal->real_timer` and the two that count CPU time */
	protected readonly itimers = new Map<number, IntervalTimer>();

	/** What `timer_create` made, by id */
	public readonly timers = new Map<number, ClockTimer>();

	/** Arm or disarm an interval timer, i.e. `setitimer` */
	public setitimer(which: number, value: number, interval: number): TimerSetting {
		const timer = this.itimers.getOrInsertComputed(which, () => new IntervalTimer(() => this.kill(itimer_signals[which] ?? Signal.ALRM)));
		return timer.arm({ value, interval });
	}

	/** Get rid of the timers from `timer_create`, i.e. `exit_itimers` */
	public delete_timers(): void {
		for (const timer of this.timers.values()) timer.cancel();
		this.timers.clear();
	}

	/** Stop the process and drop what is left of it, without anyone waiting for its exit code */
	public dispose(): void {
		this.exit(this.code ?? 0);
		if (this.code !== undefined && processes.get(this.pid) === this) this.reap();
	}

	public [Symbol.dispose](): void {
		this.dispose();
	}

	static exit = Object.create(Object.assign(Object.create(null), { [kIsProcessExit]: true }));
}

/** Everything in a process group, including what has exited but not been waited for */
export function process_group(pgid: number): Process[] {
	return [...processes.values()].filter(proc => proc.pgid == pgid);
}

/** Send a signal to a whole process group, i.e. `kill_pgrp` @returns whether there was anything in it */
export function kill_pgrp(pgid: number, signal: SignalLike, info?: SignalInfo): boolean {
	const members = process_group(pgid);
	for (const proc of members) proc.kill(signal, info);
	return !!members.length;
}

/** Whether nothing outside of a process group does job control for it, i.e. `will_become_orphaned_pgrp` */
export function is_orphaned_pgrp(pgid: number): boolean {
	return !process_group(pgid).some(
		({ parent, sid, spawned, zombie }) => !zombie && !spawned && parent && parent.pid != 1 && parent.pgid != pgid && parent.sid == sid
	);
}

/** What a signal that a process sends says */
export function info_from(sender: Process | undefined, code: SignalCode, value?: number): SignalInfo {
	return { code, pid: sender?.pid ?? 0, uid: sender?.context.credentials.uid ?? 0, value };
}

/**
 * Send a signal, i.e. `kill_something_info`.
 * @param pid which process, 0 for the process group of `sender`, -1 for everything else, or the negated id of a process group
 * @param signal 0 to only check that there is something to signal
 * @throws ESRCH when there is no such process
 */
export function kill(
	pid: number,
	signal: SignalLike = Signal.TERM,
	sender: Process | undefined = current,
	info: SignalInfo = info_from(sender, SignalCode.User)
): void {
	let targets: Process[];
	if (pid > 0) targets = [...processes.values()].filter(proc => proc.pid == pid);
	else if (pid == -1) targets = [...processes.values()].filter(proc => proc.pid > 1 && proc !== sender);
	else targets = process_group(pid ? -pid : (sender?.pgid ?? 0));

	if (!targets.length) throw UV('ESRCH', { syscall: 'kill' });
	if (signal === 0) return;
	for (const proc of targets) proc.kill(signal, info);
}

/**
 * Move a process to another process group, i.e. `setpgid`.
 * @param pid 0 for `proc` itself
 * @param pgid 0 for a group of its own
 */
export function setpgid(proc: Process, pid: number, pgid: number): void {
	const target = pid ? processes.get(pid) : proc;
	if (pgid < 0) throw withErrno('EINVAL');
	if (!target || (target !== proc && target.parent !== proc)) throw withErrno('ESRCH');
	if (target !== proc && target.did_exec) throw withErrno(target.sid == proc.sid ? 'EACCES' : 'EPERM');
	if (target.sid != proc.sid || target.sid == target.pid) throw withErrno('EPERM');

	pgid ||= target.pid;
	if (pgid != target.pid && !process_group(pgid).some(({ sid }) => sid == proc.sid)) throw withErrno('EPERM');
	target.pgid = pgid;
}

/** Start a session without a terminal, i.e. `setsid` @returns its id */
export function setsid(proc: Process): number {
	if (process_group(proc.pid).length) throw withErrno('EPERM');
	proc.sid = proc.pgid = proc.pid;
	proc.tty = null;
	return proc.sid;
}
