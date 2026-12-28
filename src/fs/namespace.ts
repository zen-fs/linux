// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/fs/namespace.c` */
import type { FileSystem, FSContext, Mount as CoreMount } from '@zenfs/core';
import { boundContexts, defaultContext, MountTable } from '@zenfs/core';
import { O_NOFOLLOW, O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import { isDirectory } from '@zenfs/core/internal/inode';
import { isAbsolute, join } from '@zenfs/core/path';
import { Handle } from '@zenfs/core/vfs/file';
import { flush } from '@zenfs/core/vfs/shared';
import * as vfs from '@zenfs/core/vfs/sync';
import { cacheOf, caches } from '@zenfs/core/vfs/vcache';
import type { MountAttributeChange } from '@zenfs/linux/uapi/abi';
import { AT_FDCWD, AtFlag, O_CLOEXEC, O_PATH } from '@zenfs/linux/uapi/abi';
import { Attribute, CreateFlag, Flag, MoveMountFlag, OpenTreeFlag, unique_id_offset, UnmountFlag } from '@zenfs/linux/uapi/mount';
import { withErrno } from 'kerium';
import { crit } from 'kerium/log';
import { Cap, require_capable } from '../capability.js';
import type { Process } from '../process.js';
import { processes } from '../process.js';
import { finish_later } from '../wait.js';
import { anon_inode_data } from './anon_inodes.js';
import { fd_install } from './fcntl.js';
import { DeviceHandle, fget, fget_raw } from './file.js';
import { file_systems } from './filesystems.js';
import { FileSystemContext, fscontext_ops } from './fs_context.js';
import { FileEvents } from './kernfs.js';
import { linked_handle, open_path } from './open.js';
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

/** Which mount each one of core's is, even after it is unmounted */
const shown_mounts = new WeakMap<CoreMount, Mount>();

const is_inside = (path: string, directory: string): boolean => directory == '/' || path == directory || path.startsWith(directory + '/');

/** Where a path that is inside of `from` is when that is moved to `to` */
function rebase(path: string, from: string, to: string): string {
	const rest = path.slice(from == '/' ? 1 : from.length);
	return rest ? join(to, rest) : to;
}

/** `struct mount` */
export class Mount {
	public readonly id: number = ++last_id;

	/** i.e. `mnt_id_unique` */
	public readonly unique_id: bigint = unique_id_offset + BigInt(this.id);

	/** What it is mounted in, once it is */
	public namespace?: MountNamespace;

	/** What it is on top of, i.e. `mnt_parent` */
	public parent?: Mount;

	/** Whether its path leads to it, which isn't the case while something else covers that */
	public visible: boolean = false;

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

	/** Have files that core opens through its own mount be on this one */
	public show(shown: CoreMount): void {
		this.shown.add(shown);
		shown_mounts.set(shown, this);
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
	/** From first to last */
	protected mounted: Mount[] = [];

	/** What anyone looking at the mount table waits for */
	public readonly events = new FileEvents(true);

	public constructor(
		/** What core uses to find files, which can also change without the kernel */
		public readonly table: MountTable,
		/** Set for mounts that only a descriptor leads to, with the namespace they can be used in, i.e. `MNT_NS_ANON` and `seq_origin` */
		public readonly origin?: MountNamespace
	) {
		namespaces.set(table, this);
	}

	/** Every mount, after picking up what was mounted from outside */
	public get mounts(): readonly Mount[] {
		const gone = new Set(this.mounted.filter(({ path, fs, visible }) => visible && this.table.get(path) !== fs).map(({ path }) => path));
		const known = new Set(this.mounted.filter(({ path, visible }) => visible && !gone.has(path)).map(({ path }) => path));
		if (!gone.size && known.size == this.table.size) return this.mounted;

		this.mounted = this.mounted.filter(({ path }) => !gone.has(path));
		for (const [path, fs] of this.table) {
			if (known.has(path)) continue;
			const shown = this.table.getAt(path)!;
			const { prefix, readonly } = shown;
			const flags = (fs.attributes.has('no_atime') ? Flag.NoAccessTime : Flag.RelativeAccessTime) | (readonly ? Flag.ReadOnly : 0);
			const mount = new Mount(path, fs, fs.label || fs.name, flags, prefix);
			mount.namespace = this;
			mount.visible = true;
			mount.show(shown);
			this.mounted.push(mount);
		}
		for (const mount of this.mounted) if (!mount.parent || !this.mounted.includes(mount.parent)) mount.parent = this.around(mount.path);
		return this.mounted;
	}

	/** The innermost mount that a path is in, other than what is mounted at the path itself */
	protected around(path: string): Mount | undefined {
		return this.mounted
			.filter(({ path: other }) => other != path && is_inside(path, other))
			.reduce<Mount | undefined>((found, other) => (other.path.length >= (found?.path.length ?? 0) ? other : found), undefined);
	}

	/** Go down from the root like a path lookup does, where each mount covers what was at its path */
	protected walk(path: string): Mount {
		let found = this.mounted.find(({ parent }) => !parent)!;
		while (true) {
			const next = this.mounted.filter(mount => mount.parent === found && is_inside(path, mount.path));
			if (!next.length) return found;
			found = next.reduce((first, other) => (other.path.length <= first.path.length ? other : first));
		}
	}

	/** The mount that a file is on @param path from the root of the namespace */
	public mount_of(path: string): Mount {
		// oxlint-disable-next-line typescript/no-meaningless-void-operator
		void this.mounts;
		return this.walk(path);
	}

	/** The mounts on top of one and on top of those, starting with itself */
	public tree(mount: Mount): Mount[] {
		const found = [mount];
		for (const each of found) found.push(...this.mounts.filter(({ parent }) => parent === each));
		return found;
	}

	/** Have core use the mounts that paths lead to */
	protected refresh(): void {
		for (const mount of this.mounted) mount.visible = false;
		if (!this.mounted.length) this.table.clear();

		for (const path of new Set([...this.table.keys(), ...this.mounted.map(mount => mount.path)])) {
			const mount = this.walk(path);
			if (mount.path != path) {
				this.table.delete(path);
				continue;
			}

			mount.visible = true;
			const known = this.table.getAt(path);
			if (known && mount.shown.has(known)) continue;
			this.table.set(path, mount.fs, { prefix: mount.prefix, readonly: mount.read_only });
			mount.show(this.table.getAt(path)!);
		}
		this.events.notify();
	}

	/**
	 * Put a tree of mounts on one that is here already
	 * @param tree what {@link tree} gives
	 * @param covering what was on the parent, and ends up on top of the tree
	 */
	public attach(tree: readonly Mount[], parent?: Mount, covering?: Mount): void {
		const [root] = tree;
		root.parent = parent;
		if (covering) covering.parent = tree.reduce((top, mount) => (mount.parent === top && mount.path == top.path ? mount : top), root);
		this.mounted = [...this.mounts, ...tree];
		this.refresh();
		for (const mount of tree) {
			mount.namespace = this;
			if (!this.origin) mount.fs._mountPoint ??= mount.path;
		}
	}

	/** @param tree mounts that nothing else is mounted on */
	public detach(tree: readonly Mount[]): void {
		this.mounted = this.mounts.filter(mount => !tree.includes(mount));
		this.refresh();
		for (const mount of tree) {
			mount.visible = false;
			if (!this.origin) mount.fs._mountPoint = this.mounted.find(({ fs }) => fs === mount.fs)?.path;
		}
	}

	/**
	 * Put a mount where another one is, along with everything on top of either.
	 * @param on the mount that the old one ends up on, which is part of the new one
	 * @param at where that is, before anything moves
	 */
	public pivot(mount: Mount, old: Mount, on: Mount, at: string): void {
		const [from, to] = [mount.path, old.path];
		const inner = this.tree(mount);
		const outer = this.tree(old).filter(each => !inner.includes(each));

		mount.parent = old.parent;
		old.parent = on;
		for (const each of inner) each.path = rebase(each.path, from, to);
		for (const each of outer) each.path = rebase(each.path, to, rebase(at, from, to));
		this.refresh();
	}

	/** i.e. `copy_mnt_ns` */
	public copy(): MountNamespace {
		const copies = new Map(this.mounts.map(mount => [mount, mount.copy(mount.path)]));
		const namespace = new MountNamespace(new MountTable(this.table));
		namespace.mounted = [...copies.values()];
		for (const [{ parent, unbindable, visible }, copy] of copies) {
			Object.assign(copy, { namespace, unbindable, visible, parent: parent && copies.get(parent) });
			if (visible) copy.show(namespace.table.getAt(copy.path)!);
		}
		return namespace;
	}
}

const namespaces = new WeakMap<MountTable, MountNamespace>();

/** The ones with an origin that have mounts */
const detached_namespaces = new Set<MountNamespace>();

/** The mount namespace of a process */
export function mount_namespace_of({ mounts }: FSContext): MountNamespace {
	return namespaces.getOrInsertComputed(mounts, () => new MountNamespace(mounts));
}

/** Every context, other than the ones of processes that have exited */
export function live_contexts(): FSContext[] {
	return [defaultContext, ...[...boundContexts.values()].filter(({ id }) => !processes.get(id)?.zombie)];
}

/** Every mount namespace that a process is in or has open */
export function mount_namespaces(): Set<MountNamespace> {
	const contexts = live_contexts();
	const opened = contexts
		.flatMap(({ descriptors }) => [...descriptors.values()])
		.flatMap(handle => (handle instanceof DeviceHandle && handle.file.private_data instanceof MountNamespace ? [handle.file.private_data] : []));
	return new Set([...contexts.map(mount_namespace_of), ...opened]);
}

/** Every mount in any namespace */
export function all_mounts(): Mount[] {
	return [...mount_namespaces(), ...detached_namespaces].flatMap(({ mounts }) => mounts);
}

/** The lowest number that no peer group has, i.e. `mnt_alloc_group_id` */
function new_group(): number {
	const used = new Set(all_mounts().flatMap(({ group, master }) => [group, master]));
	let group = 1;
	while (used.has(group)) group++;
	return group;
}

export const is_mounted = (fs: FileSystem): boolean => all_mounts().some(mount => mount.fs === fs);

/** The mount that a file is on @param path relative to the root of the process */
export function mount_at($: FSContext, path: string): Mount {
	return mount_namespace_of($).mount_of(join($.root, path));
}

/** The mount that an open file or something else that core found is on, if it is still mounted in the namespace */
export function mount_shown_as($: FSContext, shown: CoreMount): Mount | undefined {
	return mount_namespace_of($).mounts.find(mount => mount.shown.has(shown));
}

/** The mount that an open file is on, if it is still mounted anywhere */
export function mount_of_handle({ mount }: Pick<Handle, 'mount'>): Mount | undefined {
	const found = last_mount_of({ mount });
	return found && is_attached(found) ? found : undefined;
}

/** Whether a mount is still in a namespace, which can be one for detached mounts */
export const is_attached = (mount: Mount): boolean => all_mounts().includes(mount);

/** The mount that an open file is on, even if that isn't mounted anymore */
export function last_mount_of({ mount }: Pick<Handle, 'mount'>): Mount | undefined {
	return mount && shown_mounts.get(mount);
}

/**
 * The mounts of a namespace that a process can get to, with where they are for it, from the oldest to the newest.
 * In another namespace this goes by the root of that, or what is mounted there for detached mounts, i.e. `grab_requested_root`.
 */
export function visible_mounts($: FSContext, namespace: MountNamespace = mount_namespace_of($)): { mount: Mount; path: string }[] {
	const mounts = namespace.mounts.toSorted((first, second) => first.id - second.id);
	const outer = namespace.origin && mounts.find(({ parent }) => parent && !parent.parent);
	const root = namespace === mount_namespace_of($) ? $.root : (outer?.path ?? '/');
	return mounts.filter(({ path }) => is_inside(path, root)).map(mount => ({ mount, path: rebase(mount.path, root, '/') }));
}

/** The closest group that a slave hears from with a mount that the process can see, i.e. `get_dominating_id` */
export function dominating_group($: FSContext, { master, namespace }: Mount): number {
	if (!master || namespace !== mount_namespace_of($)) return 0;
	const visible = new Set(visible_mounts($).map(({ mount }) => mount.group));
	const mounts = all_mounts();
	let group: number | undefined = master;
	while (group && !visible.has(group)) group = mounts.find(mount => mount.group == group)?.master;
	return group ?? 0;
}

/** Where a file is, from the root of a namespace */
interface Location {
	readonly namespace: MountNamespace;
	readonly path: string;
}

/** Where an open file is, if that isn't in the mount namespace of the context */
export function foreign_location($: FSContext, handle: Handle): Location | undefined {
	const { mount, vnode } = handle;
	if (!mount || $.mounts.getAt(mount.path) === mount) return;
	const found = mount_of_handle(handle);
	const path = found?.path_of(vnode.path);
	if (path && found?.namespace && found.namespace !== mount_namespace_of($)) return { namespace: found.namespace, path };
}

/** Have paths start somewhere in another mount namespace @param lookup finds every file before it waits for anything */
export function lookup_from<T>($: FSContext, { namespace, path }: Location, lookup: () => T): T {
	const { mounts, root, pwd } = $;
	Object.assign($, { mounts: namespace.table, root: '/', pwd: path });
	try {
		return lookup();
	} finally {
		Object.assign($, { mounts, root, pwd });
	}
}

/**
 * Find something by a path that starts from an open directory
 * @param path relative, or empty for the directory itself
 * @param lookup is given a path to use, and finds every file before it waits for anything
 */
export function lookup_at<T>($: FSContext, directory: Handle, path: string, lookup: (path: string) => T): T {
	const location = foreign_location($, directory);
	const start = location?.path ?? directory.path;
	const full = path ? `${start}/${path}` : start;
	return location ? lookup_from($, location, () => lookup(full)) : lookup(full);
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

/** Copy mounts, with the copies on each other the way that they are */
function copy_all(mounts: readonly Mount[], copy: (mount: Mount) => Mount): Mount[] {
	const copies = new Map(mounts.map(mount => [mount, copy(mount)]));
	for (const [{ parent }, copy] of copies) copy.parent = parent && copies.get(parent);
	return [...copies.values()];
}

/** Copy a mount and what is inside of a path on it, i.e. `copy_tree` @param to where the path is for the copies */
function copy_tree({ namespace, mount, path, internal }: MountPoint, to: string, recursive: boolean): Mount[] {
	const tree = [mount];
	const inside = recursive ? namespace.tree(mount).slice(1) : [];
	for (const each of inside) if (!each.unbindable && tree.includes(each.parent!) && is_inside(each.path, path)) tree.push(each);
	return copy_all(tree, each => (each === mount ? mount.copy(to, internal) : each.copy(rebase(each.path, path, to))));
}

/**
 * Put a tree of mounts on another mount, along with everywhere that hears about it, i.e. `attach_recursive_mnt` and `propagate_mnt`
 * @param covering what was on the parent, and ends up on top of the tree
 */
function attach(tree: readonly Mount[], parent: Mount, covering?: Mount): void {
	const [{ path: from }] = tree;
	const internal = rebase(from, parent.path, parent.prefix);
	const receivers = receivers_of(parent);

	parent.namespace!.attach(tree, parent, covering);
	if (!parent.group) return;
	for (const mount of tree) mount.group ??= new_group();

	/** The tree that each peer group has */
	const by_group = new Map<number | undefined, readonly Mount[]>([[parent.group, tree]]);
	for (const receiver of receivers) {
		const path = receiver.path_of(internal);
		if (!path) continue;

		const namespace = receiver.namespace!;
		let found = namespace.mount_of(path);
		let covered: Mount | undefined;
		while (found !== receiver && found.path == path && found.parent) [covered, found] = [found, found.parent];
		// Mounts are found by path, so there is no way to be inside of one that is hidden
		if (found !== receiver) continue;

		const copies = copy_all(tree, mount => mount.copy(rebase(mount.path, from, path)));
		for (const copy of copies) copy.group = copy.master = undefined;
		namespace.attach(copies, receiver, covered);

		const peers = by_group.get(receiver.group);
		const masters = receiver.group == parent.group ? undefined : by_group.get(receiver.master);
		for (const [i, copy] of copies.entries()) {
			if (receiver.group) copy.group = peers?.[i].group ?? new_group();
			copy.master = masters ? masters[i].group : tree[i].master;
		}
		if (receiver.group && !peers) by_group.set(receiver.group, copies);
	}
}

/** Unmount something, along with its copies in everywhere that heard about it, i.e. `propagate_umount` @returns what was unmounted */
function detach(namespace: MountNamespace, mount: Mount): Mount[] {
	const { parent } = mount;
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
		each.namespace!.detach([each]);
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

interface MountPoint extends Location {
	/** What is at the path */
	mount: Mount;
	/** Whether the path is where that is mounted, i.e. `path_mounted` */
	is_root: boolean;
	/** Relative to the file system */
	internal: string;
	is_directory: boolean;
}

/** What an open file is on */
function mount_point_of(handle: Handle): MountPoint {
	const mount = mount_of_handle(handle);
	const internal = handle.vnode.path;
	const path = mount?.path_of(internal);
	if (!mount || !path) throw withErrno('EINVAL');
	return { namespace: mount.namespace!, path, mount, is_root: internal == mount.prefix, internal, is_directory: isDirectory(handle.inode) };
}

function find_mount_point(proc: Process, path: string, no_follow: boolean = false): MountPoint {
	const linked = no_follow ? undefined : linked_handle(proc.context, path);
	if (linked) return mount_point_of(linked);
	const { fullPath, stats, path: internal } = vfs.resolve(proc.context, path, no_follow);
	if (!stats) throw withErrno('ENOENT');
	const namespace = mount_namespace_of(proc.context);
	const absolute = join(proc.context.root, fullPath);
	const mount = namespace.mount_of(absolute);
	return { namespace, path: absolute, mount, is_root: mount.path == absolute, internal, is_directory: isDirectory(stats) };
}

/** Find a mount point in the namespace of the process, which is the only one that the older syscalls can change, i.e. `check_mnt` */
function find_own_mount_point(proc: Process, path: string, no_follow?: boolean): MountPoint {
	const found = find_mount_point(proc, path, no_follow);
	if (found.namespace !== mount_namespace_of(proc.context)) throw withErrno('EINVAL');
	return found;
}

/**
 * Find a mount point from an open directory, i.e. `filename_lookup`
 * @param options.empty whether an empty path is the directory itself
 */
export function mount_point_at(proc: Process, dirfd: number, path: string, { empty, follow }: { empty: boolean; follow: boolean }): MountPoint {
	const { context } = proc;
	if (!path && !empty) throw withErrno('ENOENT');
	if (dirfd == AT_FDCWD || isAbsolute(path)) return find_mount_point(proc, path || '.', !follow);
	const directory = fget_raw(context, dirfd);
	return path ? lookup_at(context, directory, path, path => find_mount_point(proc, path, !follow)) : mount_point_of(directory);
}

/** Whether a process can copy mounts of a namespace and mount things in it, i.e. `may_copy_tree` and `may_use_mount` */
function may_use(proc: Process, { namespace }: MountPoint): boolean {
	const own = mount_namespace_of(proc.context);
	return namespace === own || namespace.origin === own;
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

const assert_mount_unwritten = ({ shown }: Mount): void => assert_no_writers(({ mount }) => !!mount && shown.has(mount));

/** Change whether anything on a file system can be written to */
export function set_read_only(fs: FileSystem, read_only: boolean): void {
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

/** Access times are relative by default */
function with_access_time(flags: number): number {
	if (flags & Flag.StrictAccessTime) return flags & ~(Flag.RelativeAccessTime | Flag.NoAccessTime);
	return flags & Flag.NoAccessTime ? flags : flags | Flag.RelativeAccessTime;
}

function set_flags(mount: Mount, flags: number): void {
	if (flags & Flag.Remount && !(flags & access_time_flags)) flags |= mount.flags & access_time_flags;
	mount.flags = flags & mount_flags;
	for (const shown of mount.shown) shown.readonly = mount.read_only;
	if (flags & Flag.NoAccessTime) mount.fs.attributes.set('no_atime');
	else mount.fs.attributes.delete('no_atime');
}

/** Change a mount, i.e. `do_remount` and `do_reconfigure_mnt` */
function remount(proc: Process, { namespace, mount, is_root }: MountPoint, flags: number, data: string): void {
	if (!is_root) throw withErrno('EINVAL');
	const read_only = !!(flags & Flag.ReadOnly);

	if (!(flags & Flag.Bind)) {
		const context = new FileSystemContext(file_systems.get(mount.fs.name), mount.fs);
		context.set_flags(flags, Flag.ReadOnly | Flag.Synchronous);
		context.parse(data);
		context.reconfigure(proc);
	} else if (read_only && !mount.read_only) {
		assert_mount_unwritten(mount);
	}

	set_flags(mount, flags);
	namespace.events.notify();
}

/** Have what is somewhere else here too, i.e. `do_loopback` */
function bind(proc: Process, target: MountPoint, source: string, recursive: boolean): void {
	if (!source) throw withErrno('EINVAL');
	const found = find_mount_point(proc, source);
	if (found.mount.unbindable || !may_use(proc, found)) throw withErrno('EINVAL');
	if (found.is_directory != target.is_directory) throw withErrno('ENOTDIR');
	attach(copy_tree(found, target.path, recursive), target.namespace.mount_of(target.path));
}

/** Change who hears about mounts inside of one, i.e. `do_change_type` */
function change_type({ namespace, mount, is_root }: MountPoint, flags: number): void {
	const type = flags & ~(Flag.Recursive | Flag.Silent);
	if (!is_root || ![Flag.Shared, Flag.Private, Flag.Slave, Flag.Unbindable].includes(type)) throw withErrno('EINVAL');
	for (const each of flags & Flag.Recursive ? namespace.tree(mount) : [mount]) change_propagation(each, type);
	namespace.events.notify();
}

/** Whether what is mounted on one mount ends up on top of another too, i.e. `propagation_would_overmount` */
function would_cover(parent: Mount, mount: Mount, path: string): boolean {
	if (mount.fs !== parent.fs || mount.prefix != rebase(path, parent.path, parent.prefix)) return false;
	return receivers_of(parent).includes(mount);
}

/** Move a mount, or put one somewhere that wasn't yet, i.e. `do_move_mount` @param beneath whether to put it below what is there */
function do_move_mount(proc: Process, source: MountPoint, target: MountPoint, beneath: boolean = false): void {
	const { namespace, mount } = source;
	const own = mount_namespace_of(proc.context);
	const top = target.namespace.mount_of(target.path);
	const parent = beneath ? top.parent : top;
	if (!source.is_root || source.is_directory != target.is_directory) throw withErrno('EINVAL');
	if (!parent || (beneath && !target.is_root)) throw withErrno('EINVAL');

	if (namespace === own) {
		if (!mount.parent || mount.parent.group || target.namespace !== own) throw withErrno('EINVAL');
	} else if (!namespace.origin || mount.parent || namespace === target.namespace || !may_use(proc, target)) throw withErrno('EINVAL');

	const moving = namespace.tree(mount);
	if (beneath) {
		const is_covered = moving.some(each => each.parent === mount && each.path == mount.path);
		if (is_covered || namespace.tree(top).includes(mount)) throw withErrno('EINVAL');
		if (would_cover(parent, top, target.path) || (namespace === own && would_cover(parent, mount, target.path))) throw withErrno('EINVAL');
	}
	if (parent.group && moving.some(({ unbindable }) => unbindable)) throw withErrno('EINVAL');
	if (moving.includes(parent)) throw withErrno('ELOOP');

	const from = mount.path;
	namespace.detach(moving);
	detached_namespaces.delete(namespace);
	for (const each of moving) each.path = rebase(each.path, from, target.path);
	attach(moving, parent, beneath ? top : undefined);

	if (namespace === own) follow(namespace, path => (is_inside(path, from) ? rebase(path, from, target.path) : path));
	else follow_attached(moving, target.namespace);
}

/** Change the paths of what is open on mounts that weren't anywhere before */
function follow_attached(tree: readonly Mount[], namespace: MountNamespace): void {
	for (const context of live_contexts()) {
		const root = mount_namespace_of(context) === namespace ? context.root : '/';
		for (const handle of context.descriptors.values()) {
			const path = tree.find(({ shown }) => handle.mount && shown.has(handle.mount))?.path_of(handle.vnode.path);
			if (path) (handle as { path: string }).path = is_inside(path, root) ? rebase(path, root, '/') : path;
		}
	}
}

/** Have a private mount hear about the same mounts as another, i.e. `do_set_group` */
function set_group({ mount: from, is_root: is_from_root }: MountPoint, { namespace, mount, is_root }: MountPoint): void {
	if (!is_from_root || !is_root || from.fs !== mount.fs || !is_inside(mount.prefix, from.prefix)) throw withErrno('EINVAL');
	if (mount.group || mount.master || mount.unbindable || (!from.group && !from.master)) throw withErrno('EINVAL');
	const { group, master } = from;
	Object.assign(mount, { group, master });
	namespace.events.notify();
}

export function move_mount(proc: Process, from_fd: number, from: string, to_fd: number, to: string, flags: number): void {
	require_capable(proc, Cap.SYS_ADMIN);
	const { FromSymbolicLinks, FromAutomounts, FromEmptyPath, ToSymbolicLinks, ToAutomounts, ToEmptyPath, SetGroup, Beneath } = MoveMountFlag;
	const all = FromSymbolicLinks | FromAutomounts | FromEmptyPath | ToSymbolicLinks | ToAutomounts | ToEmptyPath | SetGroup | Beneath;
	if (flags & ~all || (flags & SetGroup && flags & Beneath)) throw withErrno('EINVAL');

	const target = mount_point_at(proc, to_fd, to, { empty: !!(flags & ToEmptyPath), follow: !!(flags & ToSymbolicLinks) });
	const source = mount_point_at(proc, from_fd, from, { empty: !!(flags & FromEmptyPath), follow: !!(flags & FromSymbolicLinks) });
	if (flags & SetGroup) set_group(source, target);
	else do_move_mount(proc, source, target, !!(flags & Beneath));
}

/** The descriptor of mounts that aren't anywhere, which are gone once it is closed, i.e. a file with `FMODE_NEED_UNMOUNT` */
export class DetachedHandle extends Handle {
	/** Settles once what was mounted is written */
	public released?: Promise<void>;

	public constructor(
		$: FSContext,
		protected readonly root: Mount
	) {
		const { fs, prefix, namespace } = root;
		const cache = cacheOf(fs);
		super($, '/', prefix, O_PATH, cache.ref(prefix, cache.statSync(prefix)), namespace!.table.getAt('/'));
	}

	/** Unmount what still isn't anywhere, i.e. `dissolve_on_fput` */
	protected dissolve(): Promise<void> | undefined {
		const { namespace, parent } = this.root;
		if (parent || !namespace || !detached_namespaces.has(namespace)) return;
		const { mounts } = namespace;
		for (const mount of mounts) change_propagation(mount, Flag.Private);
		detached_namespaces.delete(namespace);
		return put_filesystems(mounts);
	}

	protected override disposeSync(force?: boolean): void {
		super.disposeSync(force);
		this.released = this.dissolve();
		finish_later(this.released, 'unmounting what a descriptor was for');
	}

	protected override dispose(force?: boolean): void {
		super.dispose(force);
		this.released = this.dissolve();
		finish_later(this.released, 'unmounting what a descriptor was for');
	}
}

/** Open mounts without putting them anywhere @param tree is mounted at `/` */
function open_detached(proc: Process, tree: readonly Mount[]): DetachedHandle {
	const namespace = new MountNamespace(new MountTable(), mount_namespace_of(proc.context));
	namespace.attach(tree);
	detached_namespaces.add(namespace);
	try {
		return new DetachedHandle(proc.context, tree[0]);
	} catch (error) {
		detached_namespaces.delete(namespace);
		throw error;
	}
}

function access_time_flag(attributes: number): number {
	switch ((attributes & Attribute.AccessTime) as Attribute) {
		case Attribute.RelativeAccessTime:
			return Flag.RelativeAccessTime;
		case Attribute.NoAccessTime:
			return Flag.NoAccessTime;
		case Attribute.StrictAccessTime:
			return 0;
		default:
			throw withErrno('EINVAL');
	}
}

/** Which flag of a mount each attribute is, other than the ones for access times, i.e. `attr_flags_to_mnt_flags` */
const attribute_flags: readonly (readonly [Attribute, Flag])[] = [
	[Attribute.ReadOnly, Flag.ReadOnly],
	[Attribute.NoSetuid, Flag.NoSetuid],
	[Attribute.NoDevices, Flag.NoDevices],
	[Attribute.NoExec, Flag.NoExec],
	[Attribute.NoDirectoryAccessTime, Flag.NoDirectoryAccessTime],
	[Attribute.NoSymlinkFollow, Flag.NoSymlinkFollow],
];

const all_attributes = attribute_flags.reduce<number>((all, [attribute]) => all | attribute, Attribute.AccessTime);

const flags_of_attributes = (attributes: number): number =>
	attribute_flags.reduce((flags, [attribute, flag]) => (attributes & attribute ? flags | flag : flags), 0);

/** i.e. `mnt_to_attr_flags` */
export function attributes_of({ flags }: Mount): number {
	const access_time =
		flags & Flag.NoAccessTime
			? Attribute.NoAccessTime
			: flags & Flag.RelativeAccessTime
				? Attribute.RelativeAccessTime
				: Attribute.StrictAccessTime;
	return attribute_flags.reduce<number>((all, [attribute, flag]) => (flags & flag ? all | attribute : all), access_time);
}

export function fsmount(proc: Process, fd: number, flags: number, attributes: number): number {
	if (flags & ~CreateFlag.CloseOnExec) throw withErrno('EINVAL');
	require_capable(proc, Cap.SYS_ADMIN);
	if (attributes & ~all_attributes) throw withErrno('EINVAL');
	const mount_flags = flags_of_attributes(attributes) | access_time_flag(attributes);

	const { fs, source, prefix } = anon_inode_data(fget(proc.context, fd), fscontext_ops).take();
	const mount = new Mount('/', fs, source || 'none', 0, prefix);
	const handle = open_detached(proc, [mount]);
	set_flags(mount, mount_flags);
	return fd_install(proc, handle, !!(flags & CreateFlag.CloseOnExec));
}

/** i.e. `vfs_open_tree` */
function do_open_tree(proc: Process, dirfd: number, path: string, flags: number): Handle {
	const { EmptyPath, NoAutomount, NoFollow, Recursive } = AtFlag;
	const { Clone } = OpenTreeFlag;
	if (flags & ~(EmptyPath | NoAutomount | NoFollow | Recursive | Clone | O_CLOEXEC)) throw withErrno('EINVAL');
	if (flags & Recursive && !(flags & Clone)) throw withErrno('EINVAL');

	const { context } = proc;
	if (flags & Clone) {
		require_capable(proc, Cap.SYS_ADMIN);
		const found = mount_point_at(proc, dirfd, path, { empty: !!(flags & EmptyPath), follow: !(flags & NoFollow) });
		if (found.mount.unbindable || !may_use(proc, found)) throw withErrno('EINVAL');
		return open_detached(proc, copy_tree(found, '/', !!(flags & Recursive)));
	}

	if (!path && !(flags & EmptyPath)) throw withErrno('ENOENT');
	const open = (path: string): Handle => open_path(context, path, O_PATH | (flags & NoFollow ? O_NOFOLLOW : 0));
	if (dirfd == AT_FDCWD || isAbsolute(path)) return open(path || '.');
	const directory = fget_raw(context, dirfd);
	if (path) return lookup_at(context, directory, path, open);
	const { fs, inode, internalPath, mount } = directory;
	return new Handle(context, directory.path, internalPath, O_PATH, cacheOf(fs).ref(internalPath, inode), mount);
}

export function open_tree(proc: Process, dirfd: number, path: string, flags: number): number {
	return fd_install(proc, do_open_tree(proc, dirfd, path, flags), !!(flags & O_CLOEXEC));
}

export function open_tree_attr(proc: Process, dirfd: number, path: string, flags: number, change?: MountAttributeChange): number {
	const handle = do_open_tree(proc, dirfd, path, flags);
	try {
		if (change) set_attributes(proc, () => mount_point_of(handle), change, !!(flags & AtFlag.Recursive));
		return fd_install(proc, handle, !!(flags & O_CLOEXEC));
	} catch (error) {
		handle.closeSync();
		throw error;
	}
}

export function mount_setattr(proc: Process, dirfd: number, path: string, flags: number, change: MountAttributeChange): void {
	const { EmptyPath, NoAutomount, NoFollow, Recursive } = AtFlag;
	if (flags & ~(EmptyPath | NoAutomount | NoFollow | Recursive)) throw withErrno('EINVAL');
	const find = (): MountPoint => mount_point_at(proc, dirfd, path, { empty: !!(flags & EmptyPath), follow: !(flags & NoFollow) });
	set_attributes(proc, find, change, !!(flags & Recursive));
}

/** i.e. `build_mount_kattr` and `do_mount_setattr` */
function set_attributes(proc: Process, find: () => MountPoint, change: MountAttributeChange, recursive: boolean): void {
	require_capable(proc, Cap.SYS_ADMIN);
	const { set, clear, propagation, user_namespace } = change;
	if (!set && !clear && !propagation) return;

	const { AccessTime, MapOwners } = Attribute;
	if (![0, Flag.Shared, Flag.Private, Flag.Slave, Flag.Unbindable].includes(propagation)) throw withErrno('EINVAL');
	if ((set | clear) & ~(all_attributes | MapOwners)) throw withErrno('EINVAL');
	const changes_atime = !!(clear & AccessTime);
	if (changes_atime ? (clear & AccessTime) != (AccessTime as number) : set & AccessTime) throw withErrno('EINVAL');

	const added = flags_of_attributes(set) | (changes_atime ? access_time_flag(set) : 0);
	const removed = flags_of_attributes(clear) | (changes_atime ? Flag.RelativeAccessTime | Flag.NoAccessTime : 0);

	if (set & MapOwners && !(clear & MapOwners) && user_namespace <= 0x7fffffff) fget(proc.context, user_namespace);
	// There are no user namespaces that could say how
	if ((set | clear) & MapOwners) throw withErrno('EINVAL');

	const { namespace, mount, is_root } = find();
	const is_detached_root = !!namespace.origin && !mount.parent;
	if (!is_root || (!is_detached_root && namespace !== mount_namespace_of(proc.context))) throw withErrno('EINVAL');

	const changing = recursive ? namespace.tree(mount) : [mount];
	for (const each of changing) if (added & Flag.ReadOnly && !each.read_only) assert_mount_unwritten(each);
	for (const each of changing) {
		set_flags(each, (each.flags & ~removed) | added);
		if (propagation) change_propagation(each, propagation);
	}
	namespace.events.notify();
}

/**
 * Change the paths that processes use after mounts moved, since those are what files are found by.
 * @param moved where a path from before is now
 * @param entered the same for the root and working directory of processes
 */
function follow(namespace: MountNamespace, moved: (path: string) => string, entered: (path: string) => string = moved): void {
	const seen = new Set<Handle>();
	for (const context of live_contexts()) {
		if (mount_namespace_of(context) !== namespace) continue;
		const { root, pwd, descriptors } = context;
		const new_root = entered(root);
		const from_root = (path: string): string => (is_inside(path, new_root) ? rebase(path, new_root, '/') : path);

		context.root = new_root;
		context.pwd = from_root(entered(join(root, pwd)));
		for (const handle of descriptors.values()) {
			if (seen.has(handle) || !handle.mount) continue;
			seen.add(handle);
			(handle as { path: string }).path = from_root(moved(join(root, handle.path)));
		}
	}
}

/** Make a mount the root of everything that uses the current one, and put that somewhere inside of it, i.e. `path_pivot_root` */
export function pivot_root(proc: Process, new_root: string, put_old: string): void {
	const [target, old] = [new_root, put_old].map(path => {
		const found = find_own_mount_point(proc, path);
		if (!found.is_directory) throw withErrno('ENOTDIR');
		return found;
	});
	require_capable(proc, Cap.SYS_ADMIN);

	const { namespace, mount } = target;
	const root = namespace.mount_of(proc.context.root);
	if (old.mount.group || mount.parent?.group || root.parent?.group) throw withErrno('EINVAL');
	if (mount === root || old.mount === root) throw withErrno('EBUSY');
	if (root.path != proc.context.root || !target.is_root) throw withErrno('EINVAL');
	if (!is_inside(old.path, target.path) || !is_inside(target.path, root.path)) throw withErrno('EINVAL');

	const [from, to] = [target.path, root.path];
	const kept = rebase(old.path, from, to);
	namespace.pivot(mount, root, old.mount, old.path);

	const moved = (path: string): string => (is_inside(path, from) ? rebase(path, from, to) : is_inside(path, to) ? rebase(path, to, kept) : path);
	follow(namespace, moved, path => (path == to ? to : moved(path)));
}

/** Make a new file system and mount it, i.e. `do_new_mount` */
async function new_mount(proc: Process, target: MountPoint, name: string, flags: number, source: string, data: string): Promise<void> {
	if (!name) throw withErrno('EINVAL');
	const type = file_systems.get(name);
	if (!type) throw withErrno('ENODEV');
	if (!target.is_directory) throw withErrno('ENOTDIR');

	const context = new FileSystemContext(type);
	context.set_flags(flags, Flag.ReadOnly | Flag.Synchronous);
	if (source) context.set('source', source);
	context.parse(data);
	const fs = await context.create(proc);
	const is_new = !is_mounted(fs);
	const { prefix } = context;

	const below = target.namespace.mount_of(target.path);
	if (below.path == target.path && below.fs === fs && below.prefix == prefix) throw withErrno('EBUSY');

	const mount = new Mount(target.path, fs, source || 'none', flags & mount_flags, prefix);
	attach([mount], below);
	if (is_new) set_flags(mount, flags);
}

export async function do_mount(proc: Process, source: string, path: string, type: string, flags: number, data: string): Promise<void> {
	// Programs from before Linux 2.4 say that there are flags
	if ((flags & 0xffff0000) >>> 0 == 0xc0ed0000) flags &= 0xffff;

	const target = find_own_mount_point(proc, path);
	if (flags & Flag.NoUser) throw withErrno('EINVAL');
	require_capable(proc, Cap.SYS_ADMIN);

	if (flags & Flag.Remount) remount(proc, target, flags & access_time_flags ? with_access_time(flags) : flags, data);
	else if (flags & Flag.Bind) bind(proc, target, source, !!(flags & Flag.Recursive));
	else if (flags & propagation_flags) change_type(target, flags);
	else if (flags & Flag.Move) {
		if (!source) throw withErrno('EINVAL');
		do_move_mount(proc, find_mount_point(proc, source), target);
	} else await new_mount(proc, target, type, with_access_time(flags), source, data);
}

/** Finish with a file system if it isn't mounted anywhere anymore, i.e. `deactivate_super` */
export async function put_filesystem(fs: FileSystem): Promise<void> {
	if (is_mounted(fs)) return;
	notify_unmounted(fs);
	try {
		await flush(fs);
	} catch (error) {
		crit(`${fs.name}: failed to write changes while unmounting: ${String(error)}`);
	}
	if (!is_mounted(fs)) caches.delete(fs.uuid);
}

async function put_filesystems(unmounted: readonly Mount[]): Promise<void> {
	await Promise.all(new Set(unmounted.map(({ fs }) => fs)).values().map(put_filesystem));
}

export async function do_umount(proc: Process, path: string, flags: number): Promise<void> {
	if (flags & ~(UnmountFlag.Force | UnmountFlag.Detach | UnmountFlag.Expire | UnmountFlag.NoFollow)) throw withErrno('EINVAL');
	const { namespace, mount, is_root } = find_own_mount_point(proc, path, !!(flags & UnmountFlag.NoFollow));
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
		set_read_only(mount.fs, true);
		namespace.events.notify();
		return;
	}

	if (!mount.parent) throw withErrno('EINVAL');
	if (!(flags & UnmountFlag.Detach) && (tree.length > 1 || is_used(namespace, mount))) throw withErrno('EBUSY');

	const detached = tree.reverse().flatMap(each => detach(namespace, each));
	await put_filesystems(detached);
}

/** Unmount everything in a namespace that nothing uses anymore, i.e. `put_mnt_ns` */
export async function put_mount_namespace({ mounts }: MountNamespace): Promise<void> {
	for (const mount of mounts) change_propagation(mount, Flag.Private);
	await put_filesystems(mounts);
}
