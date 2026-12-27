// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/kernel/fork.c` */
import type { ProgramState } from '@zenfs/linux/uapi/abi';
import { CloneFlag, ExtendedCloneFlag } from '@zenfs/linux/uapi/sched';
import { withErrno } from 'kerium';
import { Cap, require_capable } from './capability.js';
import { cgroup_for_child } from './cgroup/cgroup.js';
import { close_file } from './fs/open.js';
import { pidfd_create } from './fs/pidfs.js';
import { namespace_types } from './nsproxy.js';
import { Process } from './process.js';
import { Signal } from './signal.js';
import { thread_of } from './syscall/table.js';
import { Thread } from './thread.js';
import { wait_event } from './wait.js';

/** How a copy of a process differs from the original, i.e. `struct kernel_clone_args` */
export interface CloneOptions {
	/** Some of `CloneFlag` */
	flags?: number;
	/** Some of `ExtendedCloneFlag` */
	extended?: number;
	/** What the parent gets when the copy exits, or 0 for nothing @default Signal.CHLD */
	exit_signal?: number;
	/** The descriptor of the cgroup to start in, for `ExtendedCloneFlag.IntoCgroup` */
	cgroup?: number;
	/** Where in the memory of the copy its id goes, for `CloneFlag.SetChildId` */
	child_tid?: number;
	/** Called once the copy exists, before it runs @param pidfd what `CloneFlag.ProcessDescriptor` made */
	created?(child: Process, pidfd: number | undefined): void;
}

/** What only makes sense for threads, or for processes that share something they can't share here */
const unsupported_flags =
	CloneFlag.SharedDirectories | CloneFlag.SharedFiles | CloneFlag.SharedSignalHandlers | CloneFlag.Thread | CloneFlag.SetThreadStorage;

const all_namespaces =
	CloneFlag.NewTime |
	CloneFlag.NewMounts |
	CloneFlag.NewCgroup |
	CloneFlag.NewHostname |
	CloneFlag.NewMessageQueues |
	CloneFlag.NewUsers |
	CloneFlag.NewProcesses |
	CloneFlag.NewNetwork;

/** @throws EINVAL for combinations that make no sense, and for what isn't supported */
function assert_flags(parent: Process, flags: number, extended: number, exit_signal: number): void {
	const known = namespace_types.reduce((all, { flag }) => all | flag, 0);
	if (flags & unsupported_flags || flags & all_namespaces & ~known) throw withErrno('EINVAL');
	// The parent can't tell whether memory was shared while it waits, other than by what is changed in it
	if (flags & CloneFlag.SharedMemory && !(flags & CloneFlag.Wait)) throw withErrno('EINVAL');
	if (flags & CloneFlag.SameParent && (!parent.parent || parent.pid == 1 || parent.autoreap)) throw withErrno('EINVAL');
	if (flags & CloneFlag.ProcessDescriptor && flags & CloneFlag.Detached) throw withErrno('EINVAL');
	if (extended & (ExtendedCloneFlag.KillWithDescriptor | ExtendedCloneFlag.EmptyMounts)) throw withErrno('EINVAL');
	if (extended & ExtendedCloneFlag.AutoReap && (flags & CloneFlag.SameParent || exit_signal)) throw withErrno('EINVAL');
}

/**
 * Copy a process, which goes on from wherever `state` is, i.e. `kernel_clone`.
 * @returns the copy, once its thread is starting
 */
export async function clone(parent: Process, state: ProgramState, options: CloneOptions = {}): Promise<Process> {
	const { flags = 0, extended = 0, exit_signal = Signal.CHLD } = options;
	const { image } = thread_of(parent);
	if (!image || !parent.mm) throw withErrno('ENOSYS', 'Only programs with linear memory can be copied');
	assert_flags(parent, flags, extended, exit_signal);

	const types = namespace_types.filter(({ flag }) => flags & flag);
	if (types.length) require_capable(parent, Cap.SYS_ADMIN);
	const cgroup = extended & ExtendedCloneFlag.IntoCgroup ? cgroup_for_child(parent, options.cgroup!) : undefined;

	const { memory, sections, areas } = parent.mm.duplicate();
	const child = new Process({ parent, argv: [...parent.argv], env: { ...parent.env }, cgroup });
	let pidfd: number | undefined;

	child.exe = parent.exe;
	child.blocked = parent.blocked;
	child.autoreap = !!(extended & ExtendedCloneFlag.AutoReap);
	child.exit_signal = flags & CloneFlag.SameParent ? parent.exit_signal : exit_signal;
	child.no_new_privileges ||= !!(extended & ExtendedCloneFlag.NoNewPrivileges);
	for (const signal of parent.ignored) child.ignored.add(signal);
	for (const [signal, action] of parent.actions) {
		if (extended & ExtendedCloneFlag.ClearSignalHandlers && parent.caught.has(signal)) continue;
		child.actions.set(signal, action);
		if (parent.caught.has(signal)) child.caught.add(signal);
	}

	child.thread = new Thread(child);

	try {
		for (const type of types) type.install(child, type.copy(parent));

		if (flags & CloneFlag.SameParent) {
			parent.children.delete(child);
			child.parent = parent.parent!;
			child.parent.children.add(child);
		}

		if (flags & CloneFlag.SetChildId) {
			const view = new DataView(memory);
			if (options.child_tid! + 4 <= view.byteLength) view.setInt32(options.child_tid!, child.pid, true);
		}

		if (flags & CloneFlag.ProcessDescriptor) pidfd = pidfd_create(parent, child);
		options.created?.(child, pidfd);
		await child.thread.start({ ...image, state: { ...state, memory }, sections, areas });
	} catch (error) {
		if (pidfd !== undefined) await close_file(parent.context, pidfd);
		child.exit_signal = 0;
		child.dispose();
		throw error;
	}

	if (flags & CloneFlag.Wait) await wait_event(child.exit_wait, () => child.did_exec || child.zombie);
	return child;
}
