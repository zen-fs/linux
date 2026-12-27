// SPDX-License-Identifier: LGPL-3.0-or-later
/** Giving processes their own view of the system. @see `<linux>/kernel/nsproxy.c` */
import { defaultContext } from '@zenfs/core';
import type { UtsNameFields } from '@zenfs/linux/uapi/abi';
import { CloneFlag } from '@zenfs/linux/uapi/sched';
import { withErrno } from 'kerium';
import { Cap, require_capable } from './capability.js';
import { init_cgroup_namespace } from './cgroup/cgroup.js';
import { CgroupNamespace } from './cgroup/namespace.js';
import { DeviceHandle, fget } from './fs/file.js';
import type { MountNamespace } from './fs/namespace.js';
import { live_contexts, mount_namespace_of, put_mount_namespace } from './fs/namespace.js';
import { namespace_of_file } from './fs/nsfs.js';
import { pidfd_process } from './fs/pidfs.js';
import type { Process } from './process.js';
import { ptrace_may_access } from './ptrace.js';
import { init_uts } from './uts.js';
import { finish_later } from './wait.js';

/** A kind of namespace, i.e. `struct proc_ns_operations` */
export interface NamespaceType<Namespace extends object = object> {
	/** What it is called in `/proc/<pid>/ns` */
	readonly name: string;
	readonly flag: CloneFlag;
	/** The namespace that was there first */
	readonly initial: () => Namespace;
	/** The inode number of that */
	readonly initial_ino: bigint;
	get(proc: Process): Namespace;
	/** Make a new one that starts out like the one of a process */
	copy(proc: Process): Namespace;
	/** Have a process use one */
	install(proc: Process, namespace: Namespace): void;
}

export const namespace_types: readonly NamespaceType[] = [
	{
		name: 'cgroup',
		flag: CloneFlag.NewCgroup,
		initial: () => init_cgroup_namespace,
		initial_ino: 0xeffffffbn,
		get: proc => proc.cgroup_namespace,
		copy: proc => new CgroupNamespace(proc.cgroup),
		install: (proc, namespace) => void (proc.cgroup_namespace = namespace),
	} satisfies NamespaceType<CgroupNamespace>,
	{
		name: 'mnt',
		flag: CloneFlag.NewMounts,
		initial: () => mount_namespace_of(defaultContext),
		initial_ino: 0xeffffff8n,
		get: proc => mount_namespace_of(proc.context),
		copy: proc => mount_namespace_of(proc.context).copy(),
		install(proc, { table }) {
			const previous = mount_namespace_of(proc.context);
			proc.context.mounts = table;
			put_unused(previous);
		},
	} satisfies NamespaceType<MountNamespace>,
	{
		name: 'uts',
		flag: CloneFlag.NewHostname,
		initial: () => init_uts,
		initial_ino: 0xeffffffen,
		get: proc => proc.uts,
		copy: proc => ({ ...proc.uts }),
		install: (proc, namespace) => void (proc.uts = namespace),
	} satisfies NamespaceType<UtsNameFields>,
];

const namespace_flags = namespace_types.reduce((flags, { flag }) => flags | flag, 0);

/** Unmount everything in a mount namespace if no process is in it or has it open */
export function put_unused(namespace: MountNamespace): void {
	const is_used = live_contexts().some(
		context =>
			context.mounts === namespace.table ||
			context.descriptors.values().some(handle => handle instanceof DeviceHandle && handle.file.private_data === namespace)
	);
	if (!is_used) finish_later(put_mount_namespace(namespace), 'unmounting what is left of a namespace');
}

/** Flags of things that a process never shares with others */
const unshared_flags =
	CloneFlag.SharedMemory |
	CloneFlag.SharedDirectories |
	CloneFlag.SharedFiles |
	CloneFlag.SharedSignalHandlers |
	CloneFlag.Thread |
	CloneFlag.SharedSemaphoreUndo;

/** Give a process namespaces of its own, i.e. `ksys_unshare` */
export function unshare(proc: Process, flags: number): void {
	if (flags & ~(namespace_flags | unshared_flags)) throw withErrno('EINVAL');
	const types = namespace_types.filter(({ flag }) => flags & flag);
	if (types.length) require_capable(proc, Cap.SYS_ADMIN);
	for (const type of types) type.install(proc, type.copy(proc));
}

/**
 * Move a process to namespaces that there are already.
 * @param fd the namespace, or a process whose namespaces to use
 * @param flags which kinds, or 0 for whichever kind `fd` is
 */
export function setns(proc: Process, fd: number, flags: number): void {
	const handle = fget(proc.context, fd);
	const opened = namespace_of_file(handle);
	if (opened) {
		if (flags && flags != (opened.type.flag as number)) throw withErrno('EINVAL');
		install(proc, opened.type, opened.namespace);
		return;
	}

	let target: Process;
	try {
		target = pidfd_process(handle);
	} catch {
		throw withErrno('EINVAL');
	}
	if (!flags || flags & ~namespace_flags) throw withErrno('EINVAL');
	if (target.zombie) throw withErrno('ESRCH');
	if (!ptrace_may_access(proc, target)) throw withErrno('EPERM');
	for (const type of namespace_types) if (flags & type.flag) install(proc, type, type.get(target));
}

function install(proc: Process, type: NamespaceType, namespace: object): void {
	require_capable(proc, Cap.SYS_ADMIN);
	const is_mounts = type.flag == CloneFlag.NewMounts;
	if (is_mounts) require_capable(proc, Cap.SYS_CHROOT);
	type.install(proc, namespace);
	if (is_mounts) proc.context.root = proc.context.pwd = '/';
}
