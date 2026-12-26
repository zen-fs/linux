// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/fs/namespace.c` */
import type { FileSystem, FSContext } from '@zenfs/core';
import { boundContexts, defaultContext } from '@zenfs/core';
import { O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import { isDirectory } from '@zenfs/core/internal/inode';
import { join } from '@zenfs/core/path';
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
let last_group = 0;

/** `struct mount` */
export class Mount {
	public readonly id: number = ++last_id;

	/** Whether nothing has used the mount since `UnmountFlag.Expire` */
	public expired: boolean = false;

	/** The peer group of a shared mount, i.e. `mnt_group_id` */
	public group?: number;

	public unbindable: boolean = false;

	public constructor(
		/** Where it is, from the root of the namespace */
		public path: string,
		public readonly fs: FileSystem,
		public readonly source: string,
		public flags: number = 0
	) {}

	public get read_only(): boolean {
		return this.fs.attributes.has('no_write');
	}
}

const is_inside = (path: string, directory: string): boolean => directory == '/' || path == directory || path.startsWith(directory + '/');

/** What is mounted where, i.e. `struct mnt_namespace` */
export class MountNamespace {
	/** From first to last, where a later one hides the ones before it at the same path */
	protected mounted: Mount[] = [];

	/** What anyone looking at the mount table waits for */
	public readonly events = new FileEvents(true);

	public constructor(
		/** What core uses to find files, which can also change without the kernel */
		protected readonly table: Map<string, FileSystem>
	) {}

	/** Every mount, after picking up what was mounted from outside */
	public get mounts(): readonly Mount[] {
		this.mounted = this.mounted.filter(
			({ path, fs }) => this.table.get(path) === fs || this.mounted.some(top => top.path == path && this.table.get(path) === top.fs)
		);
		for (const [path, fs] of this.table)
			if (this.top(path)?.fs !== fs)
				this.mounted.push(new Mount(path, fs, fs.label || fs.name, fs.attributes.has('no_atime') ? Flag.NoAccessTime : 0));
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

	public attach(mount: Mount): void {
		if (this.top(mount.path)?.fs === mount.fs) throw withErrno('EBUSY');
		this.mounted.push(mount);
		this.table.set(mount.path, mount.fs);
		mount.fs._mountPoint ??= mount.path;
		this.events.notify();
	}

	public detach(mount: Mount): void {
		this.mounted = this.mounts.filter(other => other != mount);
		const below = this.top(mount.path);
		if (below) this.table.set(mount.path, below.fs);
		else this.table.delete(mount.path);
		mount.fs._mountPoint = this.mounted.find(({ fs }) => fs === mount.fs)?.path;
		this.events.notify();
	}

	public move(mount: Mount, path: string): void {
		const moving = this.tree(mount);
		const prefix = mount.path == '/' ? 0 : mount.path.length;
		for (const each of [...moving].reverse()) this.detach(each);
		for (const each of moving) {
			each.path = join(path, each.path.slice(prefix));
			this.attach(each);
		}
	}
}

const namespaces = new WeakMap<Map<string, FileSystem>, MountNamespace>();

/** The mount namespace of a process */
export function mount_namespace_of({ mounts }: FSContext): MountNamespace {
	return namespaces.getOrInsertComputed(mounts, () => new MountNamespace(mounts));
}

/** Every mount in any namespace */
function all_mounts(): Mount[] {
	const tables = new Set([defaultContext, ...boundContexts.values()].map(mount_namespace_of));
	return [...tables].flatMap(({ mounts }) => mounts);
}

const is_mounted = (fs: FileSystem): boolean => all_mounts().some(mount => mount.fs === fs);

/** The mount that a file is on @param path relative to the root of the process */
export function mount_at($: FSContext, path: string): Mount {
	return mount_namespace_of($).mount_of(join($.root, path));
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
	const { fullPath, stats, path: internal } = vfs.resolve(proc.context, path, no_follow);
	if (!stats) throw withErrno('ENOENT');
	const namespace = mount_namespace_of(proc.context);
	const absolute = join(proc.context.root, fullPath);
	const mount = namespace.mount_of(absolute);
	return { namespace, path: absolute, mount, is_root: mount.path == absolute, internal, is_directory: isDirectory(stats) };
}

/** Whether any process has something open on a mount, or is in it */
function is_used(namespace: MountNamespace, { path, fs }: Mount): boolean {
	return [...processes.values()].some(({ context, zombie }) => {
		if (zombie || mount_namespace_of(context) !== namespace) return false;
		const inside = (relative: string): boolean => is_inside(join(context.root, relative), path);
		return inside(context.pwd) || [...context.descriptors.values()].some(handle => handle.fs.uuid == fs.uuid && inside(handle.path));
	});
}

/** @throws EBUSY when something could still write to it, i.e. `sb_prepare_remount_readonly` */
function set_read_only({ fs }: Mount, read_only: boolean): void {
	if (!read_only) {
		fs.attributes.delete('no_write');
		return;
	}
	if (fs.attributes.has('no_write')) return;

	const handles = [...processes.values()].flatMap(({ context }) => [...context.descriptors.values()]);
	if (handles.some(({ fs: { uuid }, flag }) => uuid == fs.uuid && flag & (O_WRONLY | O_RDWR))) throw withErrno('EBUSY');
	cacheOf(fs).syncSync();
	fs.attributes.set('no_write');
}

const access_time_flags = Flag.NoAccessTime | Flag.NoDirectoryAccessTime | Flag.RelativeAccessTime | Flag.StrictAccessTime;

function set_flags(mount: Mount, flags: number): void {
	if (flags & Flag.Remount && !(flags & access_time_flags)) flags |= mount.flags & access_time_flags;
	mount.flags = flags & mount_flags;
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

	if (flags & Flag.Bind) {
		// Core can only make a whole file system read-only
		if (read_only != mount.read_only && all_mounts().filter(({ fs }) => fs === mount.fs).length > 1) throw withErrno('ENOTSUP');
	} else file_systems.get(mount.fs.name)?.remount?.(mount.fs, context_of(proc, mount.source, data));

	set_read_only(mount, read_only);
	set_flags(mount, flags);
	if (flags & Flag.Synchronous) mount.fs.attributes.set('sync');
	else if (!(flags & Flag.Bind)) mount.fs.attributes.delete('sync');
	namespace.events.notify();
}

/** Have what is mounted somewhere else here too, i.e. `do_loopback` */
function bind(proc: Process, target: MountPoint, source: string, recursive: boolean): void {
	if (!source) throw withErrno('EINVAL');
	const from = find_mount_point(proc, source);
	if (from.mount.unbindable) throw withErrno('EINVAL');
	if (from.is_directory != target.is_directory) throw withErrno('ENOTDIR');
	// Core can only have whole file systems mounted
	if (from.internal != '/') throw withErrno('ENOTSUP');

	const { namespace, mount: original } = from;
	const copied = recursive ? namespace.tree(original).filter(({ unbindable }) => !unbindable) : [original];
	for (const { path, fs, source, flags, group } of copied) {
		const copy = new Mount(join(target.path, path.slice(original.path.length == 1 ? 0 : original.path.length)), fs, source, flags);
		copy.group = group;
		namespace.attach(copy);
	}
}

/** Change who hears about mounts inside of one, i.e. `do_change_type`. There is only one namespace, so nobody does. */
function change_type({ namespace, mount, is_root }: MountPoint, flags: number): void {
	const type = flags & ~(Flag.Recursive | Flag.Silent);
	if (!is_root || ![Flag.Shared, Flag.Private, Flag.Slave, Flag.Unbindable].includes(type)) throw withErrno('EINVAL');

	for (const each of flags & Flag.Recursive ? namespace.tree(mount) : [mount]) {
		each.unbindable = type == (Flag.Unbindable as number);
		if (type != (Flag.Shared as number)) each.group = undefined;
		else each.group ??= ++last_group;
	}
	namespace.events.notify();
}

/** i.e. `do_move_mount` */
function move_mount(proc: Process, target: MountPoint, source: string): void {
	if (!source) throw withErrno('EINVAL');
	const { namespace, mount, is_root, is_directory } = find_mount_point(proc, source);
	if (!is_root || mount.path == '/') throw withErrno('EINVAL');
	if (is_directory != target.is_directory) throw withErrno('ENOTDIR');
	if (is_inside(target.path, mount.path)) throw withErrno('ELOOP');
	namespace.move(mount, target.path);
}

/** Make a new file system and mount it, i.e. `do_new_mount` */
async function new_mount(proc: Process, target: MountPoint, name: string, flags: number, source: string, data: string): Promise<void> {
	if (!name) throw withErrno('EINVAL');
	const type = file_systems.get(name);
	if (!type) throw withErrno('ENODEV');
	if (!target.is_directory) throw withErrno('ENOTDIR');

	const { namespace, path } = target;
	const fs = await type.mount(context_of(proc, source, data));
	const mount = new Mount(path, fs, source || 'none', flags & mount_flags);
	const is_new = !is_mounted(fs);
	namespace.attach(mount);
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
		return;
	}

	if (!namespace.parent_of(mount)) throw withErrno('EINVAL');
	if (!(flags & UnmountFlag.Detach) && (tree.length > 1 || is_used(namespace, mount))) throw withErrno('EBUSY');

	for (const each of tree.reverse()) namespace.detach(each);
	await Promise.all(new Set(tree.map(({ fs }) => fs)).values().map(put_filesystem));
}
