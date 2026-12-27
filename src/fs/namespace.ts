// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/fs/namespace.c` */
import type { FileSystem, FSContext, Mount as CoreMount } from '@zenfs/core';
import { boundContexts, defaultContext, MountTable } from '@zenfs/core';
import { O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import { isDirectory } from '@zenfs/core/internal/inode';
import { join } from '@zenfs/core/path';
import type { Handle } from '@zenfs/core/vfs/file';
import { flush } from '@zenfs/core/vfs/shared';
import * as vfs from '@zenfs/core/vfs/sync';
import { cacheOf, caches } from '@zenfs/core/vfs/vcache';
import { Flag, UnmountFlag } from '@zenfs/linux/uapi/mount';
import { withErrno } from 'kerium';
import { crit } from 'kerium/log';
import { Cap, require_capable } from '../capability.js';
import type { Process } from '../process.js';
import { processes } from '../process.js';
import type { MountContext } from './filesystems.js';
import { file_systems, parse_options } from './filesystems.js';
import { FileEvents } from './kernfs.js';
import { linked_handle } from './open.js';
import { notify_unmounted } from './notify.js';

/** The flags that belong to a mount and not to the file system */
const mount_flags =
	Flag.ReadOnly |
	Flag.NoSetuid |
	Flag.NoDevices |
	Flag.NoExec |
	Flag.NoSymlinkFollow |
	Flag.NoAccessTime |
	Flag.NoDirectoryAccessTime |
	Flag.RelativeAccessTime;

const propagation_flags = Flag.Shared | Flag.Private | Flag.Slave | Flag.Unbindable;

let last_id = 0;

const is_inside = (path: string, directory: string): boolean => directory == '/' || path == directory || path.startsWith(directory + '/');

/** Where a path that is inside of `from` is when that is moved to `to` */
const rebase = (path: string, from: string, to: string): string => join(to, path.slice(from == '/' ? 0 : from.length));

/** `struct mount` */
export class Mount {
	public readonly id: number = ++last_id;

	/** What it is mounted in, once it is */
	public namespace?: MountNamespace;

	/** What open files that core opened through this mount have */
	public readonly shown = new Set<CoreMount>();

	/** Whether nothing has used the mount since `UnmountFlag.Expire` */
	public expired: boolean = false;

	/** The peer group of a shared mount, which hear about mounts inside of each other, i.e. `mnt_group_id` */
	public group?: number;

	/** The peer group that a slave hears from, i.e. `mnt_master` */
	public master?: number;

	public unbindable: boolean = false;

	public constructor(
		/** Where it is, from the root of the namespace */
		public path: string,
		public readonly fs: FileSystem,
		public readonly source: string,
		public flags: number = 0,
		/** The path on the file system of what is mounted, i.e. `mnt_root` */
		public readonly prefix: string = '/'
	) {}

	/** Whether nothing can be changed through this mount, whatever others of the same file system allow */
	public get read_only(): boolean {
		return !!(this.flags & Flag.ReadOnly);
	}

	/** i.e. `clone_mnt` */
	public copy(path: string, prefix: string = this.prefix): Mount {
		const { fs, source, flags, group, master } = this;
		return Object.assign(new Mount(path, fs, source, flags, prefix), { group, master });
	}

	/** Where a path on the file system is, if it is part of what is mounted */
	public path_of(internal: string): string | undefined {
		if (is_inside(internal, this.prefix)) return rebase(internal, this.prefix, this.path);
	}
}

/** What is mounted where, i.e. `struct mnt_namespace` */
export class MountNamespace {
	/** From first to last, where a later one hides the ones before it at the same path */
	protected mounted: Mount[] = [];

	/** What anyone looking at the mount table waits for */
	public readonly events = new FileEvents(true);

	public constructor(
		/** What core uses to find files, which can also change without the kernel */
		public readonly table: MountTable
	) {}

	/** Every mount, after picking up what was mounted from outside */
	public get mounts(): readonly Mount[] {
		this.mounted = this.mounted.filter(
			({ path, fs }) => this.table.get(path) === fs || this.mounted.some(top => top.path == path && this.table.get(path) === top.fs)
		);
		for (const [path, fs] of this.table) {
			if (this.top(path)?.fs === fs) continue;
			const shown = this.table.getAt(path)!;
			const { prefix, readonly } = shown;
			const flags = (fs.attributes.has('no_atime') ? Flag.NoAccessTime : 0) | (readonly ? Flag.ReadOnly : 0);
			const mount = new Mount(path, fs, fs.label || fs.name, flags, prefix);
			mount.namespace = this;
			mount.shown.add(shown);
			this.mounted.push(mount);
		}
		return this.mounted;
	}

	protected top(path: string): Mount | undefined {
		return this.mounted.findLast(mount => mount.path == path);
	}

	/** The mount that a file is on @param path from the root of the namespace */
	public mount_of(path: string): Mount {
		return this.mounts
			.filter(mount => is_inside(path, mount.path))
			.reduce((found, mount) => (mount.path.length >= found.path.length ? mount : found));
	}

	/** What a mount is on top of, i.e. `mnt_parent` */
	public parent_of(mount: Mount): Mount | undefined {
		const below = this.mounts.slice(0, this.mounts.indexOf(mount)).findLast(({ path }) => path == mount.path);
		if (below) return below;
		const around = this.mounts.filter(({ path }) => path != mount.path && is_inside(mount.path, path));
		return around.reduce<Mount | undefined>((found, other) => (other.path.length >= (found?.path.length ?? 0) ? other : found), undefined);
	}

	/** The mounts inside of one, starting with itself */
	public tree(mount: Mount): Mount[] {
		return [mount, ...this.mounts.filter(({ path }) => path != mount.path && is_inside(path, mount.path))];
	}

	/** Have core use a mount, i.e. the one that is on top at its path */
	protected show({ path, fs, prefix, read_only, shown }: Mount): void {
		this.table.set(path, fs, { prefix, readonly: read_only });
		shown.add(this.table.getAt(path)!);
	}

	public attach(mount: Mount): void {
		this.mounted = [...this.mounts, mount];
		this.show(mount);
		mount.namespace = this;
		mount.fs._mountPoint ??= mount.path;
		this.events.notify();
	}

	public detach(mount: Mount): void {
		this.mounted = this.mounts.filter(other => other != mount);
		const below = this.top(mount.path);
		if (below) this.show(below);
		else this.table.delete(mount.path);
		mount.fs._mountPoint = this.mounted.find(({ fs }) => fs === mount.fs)?.path;
		this.events.notify();
	}

	/** i.e. `copy_mnt_ns` */
	public copy(): MountNamespace {
		const copy = new MountNamespace(new MountTable(this.table));
		copy.mounted = this.mounts.map(mount => Object.assign(mount.copy(mount.path), { namespace: copy, unbindable: mount.unbindable }));
		for (const path of copy.table.keys()) copy.top(path)!.shown.add(copy.table.getAt(path)!);
		namespaces.set(copy.table, copy);
		return copy;
	}
}

const namespaces = new WeakMap<MountTable, MountNamespace>();

/** The mount namespace of a process */
export function mount_namespace_of({ mounts }: FSContext): MountNamespace {
	return namespaces.getOrInsertComputed(mounts, () => new MountNamespace(mounts));
}

/** Every context, other than the ones of processes that have exited */
export function live_contexts(): FSContext[] {
	return [defaultContext, ...[...boundContexts.values()].filter(({ id }) => !processes.get(id)?.zombie)];
}

/** Every mount in any namespace */
function all_mounts(): Mount[] {
	const tables = new Set(live_contexts().map(mount_namespace_of));
	return [...tables].flatMap(({ mounts }) => mounts);
}

/** The lowest number that no peer group has, i.e. `mnt_alloc_group_id` */
function new_group(): number {
	const used = new Set(all_mounts().flatMap(({ group, master }) => [group, master]));
	let group = 1;
	while (used.has(group)) group++;
	return group;
}

const is_mounted = (fs: FileSystem): boolean => all_mounts().some(mount => mount.fs === fs);

/** The mount that a file is on @param path relative to the root of the process */
export function mount_at($: FSContext, path: string): Mount {
	return mount_namespace_of($).mount_of(join($.root, path));
}

/** The mounts that hear about what is mounted inside of one, with the ones that others hear from first, i.e. `propagation_next` */
function receivers_of(mount: Mount): Mount[] {
	if (!mount.group) return [];
	const groups = new Set([mount.group]);
	const found = new Set<Mount>();
	const others = all_mounts().filter(other => other !== mount);
	for (const group of groups) {
		for (const other of others.filter(other => other.group == group || other.master == group)) {
			found.add(other);
			if (other.group) groups.add(other.group);
		}
	}
	return [...found];
}

/** Mount something, along with everywhere that hears about it, i.e. `attach_recursive_mnt` and `propagate_mnt` */
function attach(namespace: MountNamespace, mount: Mount): void {
	const parent = namespace.mount_of(mount.path);
	const internal = rebase(mount.path, parent.path, parent.prefix);
	const receivers = receivers_of(parent);

	if (parent.group) mount.group ??= new_group();
	namespace.attach(mount);

	const groups = new Map([[parent.group, mount.group]]);
	for (const receiver of receivers) {
		const path = receiver.path_of(internal);
		// Mounts are found by path, so there is no way to be inside of one that is hidden
		if (!path || receiver.namespace!.mount_of(path) !== receiver) continue;
		const copy = mount.copy(path);
		copy.group = receiver.group && groups.getOrInsertComputed(receiver.group, new_group);
		if (receiver.group != parent.group) copy.master = groups.get(receiver.master);
		receiver.namespace!.attach(copy);
	}
}

/** Unmount something, along with its copies in everywhere that heard about it, i.e. `propagate_umount` @returns what was unmounted */
function detach(namespace: MountNamespace, mount: Mount): Mount[] {
	const parent = namespace.parent_of(mount);
	const internal = parent && rebase(mount.path, parent.path, parent.prefix);
	const detached = [mount];

	for (const receiver of parent ? receivers_of(parent) : []) {
		const path = receiver.path_of(internal!);
		const copy = path && receiver.namespace!.mount_of(path);
		if (!copy || copy === receiver || copy.path != path || copy.fs !== mount.fs || copy.prefix != mount.prefix) continue;
		if (receiver.namespace!.tree(copy).length == 1) detached.push(copy);
	}

	for (const each of detached) {
		change_propagation(each, Flag.Private);
		each.namespace!.detach(each);
	}
	return detached;
}

/** i.e. `change_mnt_propagation` */
function change_propagation(mount: Mount, type: Flag): void {
	mount.unbindable = type == Flag.Unbindable;
	if (type == Flag.Shared) {
		mount.group ??= new_group();
		return;
	}

	const { group } = mount;
	let { master } = mount;
	mount.group = undefined;
	if (group) {
		const others = all_mounts();
		if (others.some(other => other.group == group)) master = group;
		else for (const slave of others.filter(other => other.master == group)) slave.master = master;
	}
	mount.master = type == Flag.Slave ? master : undefined;
}

interface MountPoint {
	namespace: MountNamespace;
	/** Where it is, from the root of the namespace */
	path: string;
	/** What is at the path */
	mount: Mount;
	/** Whether the path is where that is mounted, i.e. `path_mounted` */
	is_root: boolean;
	/** Relative to the file system */
	internal: string;
	is_directory: boolean;
}

function find_mount_point(proc: Process, path: string, no_follow: boolean = false): MountPoint {
	const linked = no_follow ? undefined : linked_handle(proc.context, path);
	const { fullPath, stats, path: internal } = vfs.resolve(proc.context, linked?.path ?? path, no_follow);
	if (!stats) throw withErrno('ENOENT');
	const namespace = mount_namespace_of(proc.context);
	const absolute = join(proc.context.root, fullPath);
	const mount = namespace.mount_of(absolute);
	return { namespace, path: absolute, mount, is_root: mount.path == absolute, internal, is_directory: isDirectory(stats) };
}

/** Whether any process has something open on a mount, or is in it */
function is_used(namespace: MountNamespace, mount: Mount): boolean {
	return [...processes.values()].some(({ context, zombie }) => {
		if (zombie) return false;
		const is_inside_mount = (path: string): boolean =>
			mount_namespace_of(context) === namespace && namespace.mount_of(join(context.root, path)) === mount;
		return (
			is_inside_mount(context.pwd) ||
			is_inside_mount('/') ||
			context.descriptors.values().some(handle => handle.mount && mount.shown.has(handle.mount))
		);
	});
}

/** @throws EBUSY when something could still write to it, i.e. `sb_prepare_remount_readonly` and `mnt_hold_writers` */
function assert_no_writers(matches: (handle: Handle) => boolean): void {
	const handles = [...processes.values()].flatMap(({ context }) => [...context.descriptors.values()]);
	if (handles.some(handle => handle.flag & (O_WRONLY | O_RDWR) && matches(handle))) throw withErrno('EBUSY');
}

/** Change whether anything on a file system can be written to */
function set_read_only({ fs }: Mount, read_only: boolean): void {
	if (!read_only) {
		fs.attributes.delete('no_write');
		return;
	}
	if (fs.attributes.has('no_write')) return;

	assert_no_writers(handle => handle.fs.uuid == fs.uuid);
	cacheOf(fs).syncSync();
	fs.attributes.set('no_write');
}

const access_time_flags = Flag.NoAccessTime | Flag.NoDirectoryAccessTime | Flag.RelativeAccessTime | Flag.StrictAccessTime;

function set_flags(mount: Mount, flags: number): void {
	if (flags & Flag.Remount && !(flags & access_time_flags)) flags |= mount.flags & access_time_flags;
	mount.flags = flags & mount_flags;
	for (const shown of mount.shown) shown.readonly = mount.read_only;
	if (flags & Flag.NoAccessTime) mount.fs.attributes.set('no_atime');
	else mount.fs.attributes.delete('no_atime');
}

function context_of(proc: Process, source: string, data: string): MountContext {
	return { proc, source, options: parse_options(data), mounted: all_mounts().map(({ fs }) => fs) };
}

/** Change a mount, i.e. `do_remount` and `do_reconfigure_mnt` */
function remount(proc: Process, { namespace, mount, is_root }: MountPoint, flags: number, data: string): void {
	if (!is_root) throw withErrno('EINVAL');
	const read_only = !!(flags & Flag.ReadOnly);

	if (!(flags & Flag.Bind)) {
		file_systems.get(mount.fs.name)?.remount?.(mount.fs, context_of(proc, mount.source, data));
		set_read_only(mount, read_only);
		if (flags & Flag.Synchronous) mount.fs.attributes.set('sync');
		else mount.fs.attributes.delete('sync');
	} else if (read_only && !mount.read_only) {
		assert_no_writers(handle => !!handle.mount && mount.shown.has(handle.mount));
	}

	set_flags(mount, flags);
	namespace.events.notify();
}

/** Have what is somewhere else here too, i.e. `do_loopback` */
function bind(proc: Process, target: MountPoint, source: string, recursive: boolean): void {
	if (!source) throw withErrno('EINVAL');
	const { namespace, mount, path, internal, is_directory } = find_mount_point(proc, source);
	if (mount.unbindable) throw withErrno('EINVAL');
	if (is_directory != target.is_directory) throw withErrno('ENOTDIR');

	const inside = recursive ? namespace.tree(mount).filter(other => other !== mount && !other.unbindable && is_inside(other.path, path)) : [];
	attach(namespace, mount.copy(target.path, internal));
	for (const other of inside) attach(namespace, other.copy(rebase(other.path, path, target.path)));
}

/** Change who hears about mounts inside of one, i.e. `do_change_type` */
function change_type({ namespace, mount, is_root }: MountPoint, flags: number): void {
	const type = flags & ~(Flag.Recursive | Flag.Silent);
	if (!is_root || ![Flag.Shared, Flag.Private, Flag.Slave, Flag.Unbindable].includes(type)) throw withErrno('EINVAL');
	for (const each of flags & Flag.Recursive ? namespace.tree(mount) : [mount]) change_propagation(each, type);
	namespace.events.notify();
}

/** i.e. `do_move_mount` */
function move_mount(proc: Process, target: MountPoint, source: string): void {
	if (!source) throw withErrno('EINVAL');
	const { namespace, mount, is_root, is_directory } = find_mount_point(proc, source);
	if (!is_root || mount.path == '/') throw withErrno('EINVAL');
	if (is_directory != target.is_directory) throw withErrno('ENOTDIR');
	if (namespace.parent_of(mount)?.group) throw withErrno('EINVAL');
	const moving = namespace.tree(mount);
	if (target.mount.group && moving.some(({ unbindable }) => unbindable)) throw withErrno('EINVAL');
	if (is_inside(target.path, mount.path)) throw withErrno('ELOOP');

	const from = mount.path;
	for (const each of [...moving].reverse()) namespace.detach(each);
	for (const each of moving) {
		each.path = rebase(each.path, from, target.path);
		attach(namespace, each);
	}
}

/** Make a new file system and mount it, i.e. `do_new_mount` */
async function new_mount(proc: Process, target: MountPoint, name: string, flags: number, source: string, data: string): Promise<void> {
	if (!name) throw withErrno('EINVAL');
	const type = file_systems.get(name);
	if (!type) throw withErrno('ENODEV');
	if (!target.is_directory) throw withErrno('ENOTDIR');

	const { namespace, path } = target;
	const fs = await type.mount(context_of(proc, source, data));
	const prefix = type.root?.(proc) ?? '/';
	const { is_root, mount: below } = target;
	if (is_root && below.fs === fs && below.prefix == prefix) throw withErrno('EBUSY');

	const mount = new Mount(path, fs, source || 'none', flags & mount_flags, prefix);
	const is_new = !is_mounted(fs);
	attach(namespace, mount);
	if (!is_new) return;

	set_flags(mount, flags);
	if (flags & Flag.Synchronous) fs.attributes.set('sync');
	if (flags & Flag.ReadOnly) fs.attributes.set('no_write');
}

export async function do_mount(proc: Process, source: string, path: string, type: string, flags: number, data: string): Promise<void> {
	// Programs from before Linux 2.4 say that there are flags
	if ((flags & 0xffff0000) >>> 0 == 0xc0ed0000) flags &= 0xffff;

	const target = find_mount_point(proc, path);
	if (flags & Flag.NoUser) throw withErrno('EINVAL');
	require_capable(proc, Cap.SYS_ADMIN);

	if (flags & Flag.Remount) remount(proc, target, flags, data);
	else if (flags & Flag.Bind) bind(proc, target, source, !!(flags & Flag.Recursive));
	else if (flags & propagation_flags) change_type(target, flags);
	else if (flags & Flag.Move) move_mount(proc, target, source);
	else await new_mount(proc, target, type, flags, source, data);
}

/** Finish with a file system if it isn't mounted anywhere anymore, i.e. `deactivate_super` */
async function put_filesystem(fs: FileSystem): Promise<void> {
	if (is_mounted(fs)) return;
	notify_unmounted(fs);
	try {
		await flush(fs);
	} catch (error) {
		crit(`${fs.name}: failed to write changes while unmounting: ${String(error)}`);
	}
	if (!is_mounted(fs)) caches.delete(fs.uuid);
}

export async function do_umount(proc: Process, path: string, flags: number): Promise<void> {
	if (flags & ~(UnmountFlag.Force | UnmountFlag.Detach | UnmountFlag.Expire | UnmountFlag.NoFollow)) throw withErrno('EINVAL');
	const { namespace, mount, is_root } = find_mount_point(proc, path, !!(flags & UnmountFlag.NoFollow));
	require_capable(proc, Cap.SYS_ADMIN);
	if (!is_root) throw withErrno('EINVAL');

	const is_process_root = mount.path == proc.context.root;
	const tree = namespace.tree(mount);

	if (flags & UnmountFlag.Expire) {
		if (is_process_root || flags & (UnmountFlag.Force | UnmountFlag.Detach)) throw withErrno('EINVAL');
		if (tree.length > 1 || is_used(namespace, mount)) throw withErrno('EBUSY');
		if (!mount.expired) {
			mount.expired = true;
			throw withErrno('EAGAIN');
		}
	}

	if (is_process_root && !(flags & UnmountFlag.Detach)) {
		set_read_only(mount, true);
		namespace.events.notify();
		return;
	}

	if (!namespace.parent_of(mount)) throw withErrno('EINVAL');
	if (!(flags & UnmountFlag.Detach) && (tree.length > 1 || is_used(namespace, mount))) throw withErrno('EBUSY');

	const detached = tree.reverse().flatMap(each => detach(namespace, each));
	await Promise.all(new Set(detached.map(({ fs }) => fs)).values().map(put_filesystem));
}

/** Unmount everything in a namespace that nothing uses anymore, i.e. `put_mnt_ns` */
export async function put_mount_namespace({ mounts }: MountNamespace): Promise<void> {
	for (const mount of mounts) change_propagation(mount, Flag.Private);
	await Promise.all(new Set(mounts.map(({ fs }) => fs)).values().map(put_filesystem));
}
