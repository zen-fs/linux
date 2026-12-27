// SPDX-License-Identifier: LGPL-3.0-or-later
/** Groups of processes, i.e. version 2 of control groups. @see `<linux>/kernel/cgroup/cgroup.c` */
import type { CreationOptions, Inode, InodeLike } from '@zenfs/core';
import { O_RDWR, O_WRONLY, W_OK } from '@zenfs/core/constants';
import { hasAccess } from '@zenfs/core/internal/inode';
import { basename, dirname } from '@zenfs/core/path';
import { cacheOf } from '@zenfs/core/vfs/vcache';
import { Mask } from '@zenfs/linux/uapi/inotify';
import { withErrno } from 'kerium';
import { fget_raw } from '../fs/file.js';
import type { MountContext } from '../fs/filesystems.js';
import { is_flag, register_filesystem } from '../fs/filesystems.js';
import type { KFSContents, KFSFile, KFSLink } from '../fs/kernfs.js';
import { FileEvents, KernelFS } from '../fs/kernfs.js';
import { notify_both } from '../fs/notify.js';
import { fs_kobj, kernel_kobj, KObject, sysfs_create_mount_point } from '../kobject.js';
import { kstrtoint } from '../kstrtox.js';
import type { Process } from '../process.js';
import { CgroupNamespace } from './namespace.js';
import { current, processes } from '../process.js';
import { pids } from './pids.js';

/** A file in every cgroup, i.e. `struct cftype` */
export interface CgroupFile {
	/** Whether the root doesn't have it, i.e. `CFTYPE_NOT_ON_ROOT` */
	readonly not_on_root?: boolean;
	/** Whether a cgroup namespace can hand it to others, i.e. `CFTYPE_NS_DELEGATABLE` */
	readonly delegatable?: boolean;
	/** Whether it says when it changes */
	readonly notifies?: boolean;
	readonly show?: (cgroup: Cgroup) => KFSContents;
	readonly store?: (cgroup: Cgroup, value: string) => void;
}

/** What a controller has for a cgroup, i.e. `struct cgroup_subsys_state` */
export interface ControllerState {
	/** A process was moved to the cgroup or one inside of it, or was made there */
	charged?(): void;
	/**
	 * Whether a process can be made in the cgroup or one inside of it
	 * @throws EAGAIN when it can't
	 */
	can_fork?(cgroup: Cgroup): void;
}

/** Something that controls what the processes of cgroups can do, i.e. `struct cgroup_subsys` */
export interface Controller {
	readonly name: string;
	create(cgroup: Cgroup): ControllerState;
	readonly files: Record<string, CgroupFile>;
}

const controllers = new Map<string, Controller>([[pids.name, pids]]);

/** `struct cgroup` */
export class Cgroup {
	/** The inode number of its directory */
	public id: bigint = 0n;

	public readonly children = new Map<string, Cgroup>();

	/** Every process that is directly in the cgroup, including the ones nobody has waited for yet */
	public readonly members = new Set<Process>();

	/** The state of each controller that the parent enabled */
	public readonly states = new Map<string, ControllerState>();

	/** The controllers that are enabled for the children, i.e. `subtree_control` */
	public readonly enabled = new Set<string>();

	/** What each file that notifies is polled for */
	protected readonly events = new Map<string, FileEvents>();

	public max_descendants: number = Infinity;
	public max_depth: number = Infinity;

	public removed: boolean = false;

	/** Whether there is a process that hasn't exited in the cgroup or inside of it */
	public populated: boolean = false;

	/** Whether userspace asked for this cgroup to be frozen */
	public freeze: boolean = false;

	/** Whether this cgroup or one it is in has to be frozen, i.e. `CGRP_FREEZE` */
	public freezing: boolean;

	/** Whether everything in it is frozen, i.e. `CGRP_FROZEN` */
	public frozen: boolean;

	/** How long it was frozen before the last time that started, in milliseconds */
	protected frozen_time: number = 0;

	/** When it last had to freeze, in milliseconds */
	protected freeze_start: number = performance.now();

	public constructor(
		public readonly name: string,
		public readonly parent?: Cgroup
	) {
		this.freezing = this.frozen = parent?.freezing ?? false;
		for (const controller of parent?.enabled ?? []) this.states.set(controller, controllers.get(controller)!.create(this));
	}

	public get path(): string {
		if (!this.parent) return '/';
		return (this.parent.parent ? this.parent.path : '') + '/' + this.name;
	}

	/** What can be enabled for the children, i.e. `cgroup_control` */
	public get available(): ReadonlySet<string> {
		return this.parent ? this.parent.enabled : new Set(controllers.keys());
	}

	/** The cgroup and everything inside of it, from the outside in */
	public *subtree(): Generator<Cgroup> {
		yield this;
		for (const child of this.children.values()) yield* child.subtree();
	}

	/** The cgroup and everything it is in, from the inside out */
	public *ancestors(): Generator<Cgroup> {
		yield this;
		if (this.parent) yield* this.parent.ancestors();
	}

	public has_ancestor(other: Cgroup): boolean {
		return this.ancestors().some(ancestor => ancestor === other);
	}

	/** The processes that haven't exited */
	public get live(): Process[] {
		return [...this.members].filter(proc => !proc.dead);
	}

	/** How long it had to be frozen for so far, in milliseconds */
	public get time_frozen(): number {
		return this.frozen_time + (this.freezing ? performance.now() - this.freeze_start : 0);
	}

	public events_of(file: string): FileEvents {
		return this.events.getOrInsertComputed(file, () => new FileEvents());
	}

	/** Say that what a file shows changed, i.e. `cgroup_file_notify` */
	public notify(file: string): void {
		if (this.removed) return;
		this.events_of(file).notify();
		const path = (this.parent ? this.path : '') + '/' + file;
		notify_both(cgroupfs, path, cgroupfs.statSync(path), Mask.Modify);
	}

	/** Find out whether anything is still in here and whether that is frozen, i.e. `cgroup_update_populated` and `cgroup_update_frozen` */
	public update(): void {
		const { live, freezing } = this;
		const children = [...this.children.values()];
		const populated = !!live.length || children.some(child => child.populated);
		const frozen = freezing && live.every(proc => proc.frozen) && children.every(child => child.frozen);
		if (populated == this.populated && frozen == this.frozen) return;

		this.populated = populated;
		this.frozen = frozen;
		if (this.parent) this.notify('cgroup.events');
		this.parent?.update();
	}

	/**
	 * Check whether a process can be made in here
	 * @throws EAGAIN when it can't
	 */
	public can_fork(): void {
		for (const cgroup of this.ancestors()) for (const state of cgroup.states.values()) state.can_fork?.(this);
	}

	public add(proc: Process): void {
		this.members.add(proc);
		for (const cgroup of this.ancestors()) for (const state of cgroup.states.values()) state.charged?.();
		this.update();
	}

	public remove(proc: Process): void {
		this.members.delete(proc);
		this.update();
	}

	/** Whether it can have processes of its own while a controller is enabled for its children, i.e. `cgroup_can_be_thread_root` */
	protected get can_be_thread_root(): boolean {
		return !this.parent || !this.children.values().some(child => child.populated);
	}

	/** Whether its processes compete with its children, i.e. `cgroup_is_thread_root` */
	public get is_thread_root(): boolean {
		return !!this.live.length && !!this.enabled.size;
	}

	/** Whether it can have any processes, i.e. `cgroup_is_valid_domain` */
	public get is_valid(): boolean {
		return !this.ancestors().some(ancestor => ancestor !== this && !!ancestor.parent && ancestor.is_thread_root);
	}

	/** Check whether processes can be moved here, i.e. `cgroup_migrate_vet_dst` */
	public assert_can_attach(): void {
		if (!this.is_valid) throw withErrno('ENOTSUP');
		if (this.enabled.size && !this.can_be_thread_root) throw withErrno('EBUSY');
	}

	/** Move a process here, i.e. `cgroup_attach_task` */
	public attach(proc: Process): void {
		this.assert_can_attach();
		const { cgroup } = proc;
		if (proc.zombie || cgroup === this) return;

		proc.cgroup = this;
		this.add(proc);
		cgroup.remove(proc);
		if (this.freezing != cgroup.freezing) proc.update_freezing();
	}

	/** Change which controllers there are for the children, i.e. `cgroup_subtree_control_write` */
	public control(value: string): void {
		const wanted = new Map<string, boolean>();
		for (const token of value.trim().split(' ').filter(Boolean)) {
			const name = token.slice(1);
			if (!controllers.has(name) || !'+-'.includes(token[0])) throw withErrno('EINVAL');
			wanted.set(name, token[0] == '+');
		}

		const changes = [...wanted].filter(([name, enable]) => this.enabled.has(name) != enable);
		for (const [name, enable] of changes) {
			if (enable && !this.available.has(name)) throw withErrno('ENOENT');
			if (!enable && this.children.values().some(child => child.enabled.has(name))) throw withErrno('EBUSY');
		}

		if (changes.some(([, enable]) => enable)) {
			if (!this.is_valid) throw withErrno('ENOTSUP');
			if (!this.can_be_thread_root && this.live.length) throw withErrno('EBUSY');
		}

		for (const [name, enable] of changes) {
			if (enable) this.enabled.add(name);
			else this.enabled.delete(name);

			for (const child of this.children.values()) {
				if (enable) child.states.set(name, controllers.get(name)!.create(child));
				else child.states.delete(name);
			}
		}
	}

	/** Freeze or thaw everything in here, i.e. `cgroup_freeze` */
	public set_freeze(freeze: boolean): void {
		if (freeze == this.freeze) return;
		this.freeze = freeze;

		for (const cgroup of this.subtree()) {
			const freezing = cgroup.freeze || !!cgroup.parent?.freezing;
			if (freezing == cgroup.freezing) continue;

			if (freezing) cgroup.freeze_start = performance.now();
			else cgroup.frozen_time = cgroup.time_frozen;
			cgroup.freezing = freezing;
			for (const proc of cgroup.live) proc.update_freezing();
		}

		for (const cgroup of [...this.subtree()].reverse()) cgroup.update();
	}

	/** Make a cgroup inside of this one, i.e. `cgroup_mkdir` */
	public create(name: string): Cgroup {
		if (name.includes('\n')) throw withErrno('EINVAL');
		let depth = 0;
		for (const { max_descendants, max_depth, descendants } of this.ancestors())
			if (descendants >= max_descendants || depth++ >= max_depth) throw withErrno('EAGAIN');

		const child = new Cgroup(name, this);
		this.children.set(name, child);
		return child;
	}

	public get descendants(): number {
		return [...this.subtree()].length - 1;
	}

	/** Remove the cgroup, i.e. `cgroup_destroy_locked` */
	public destroy(): void {
		if (!this.parent || this.live.length || this.children.size) throw withErrno('EBUSY');
		this.removed = true;
		this.parent.children.delete(this.name);
		this.parent.update();
	}
}

/** The cgroup that a process is in unless it is moved, i.e. `cgrp_dfl_root` */
export const cgroup_root = new Cgroup('');

export const init_cgroup_namespace: CgroupNamespace = new CgroupNamespace(cgroup_root);

/** Whether the running process can write to the `cgroup.procs` of a cgroup */
function may_write_procs(cgroup: Cgroup): boolean {
	const inode = cacheOf(cgroupfs).statSync((cgroup.parent ? cgroup.path : '') + '/cgroup.procs');
	return !current || hasAccess(current.context, inode, W_OK);
}

/** Check whether the running process can move something from one cgroup to another, i.e. `cgroup_procs_write_permission` */
function assert_may_move(source: Cgroup, target: Cgroup): void {
	const common = target.ancestors().find(ancestor => source.has_ancestor(ancestor))!;
	if (!may_write_procs(common)) throw withErrno('EACCES');
	const boundary = delegated_namespace()?.root;
	if (boundary && !(source.has_ancestor(boundary) && target.has_ancestor(boundary))) throw withErrno('ENOENT');
}

/** Move the process that was written to a file, i.e. `__cgroup_procs_write` */
function write_procs(target: Cgroup, value: string, whole_process: boolean): void {
	const pid = kstrtoint(value.trim());
	if (pid < 0) throw withErrno('EINVAL');
	const proc = pid ? processes.get(pid) : current;
	if (!proc) throw withErrno('ESRCH');

	assert_may_move(proc.cgroup, target);
	// The threads of a process can't be in different cgroups
	if (!whole_process && proc.cgroup !== target) throw withErrno('ENOTSUP');
	target.attach(proc);
}

/** The cgroup of a descriptor that a process wants to start a child in, i.e. `cgroup_css_set_fork` */
export function cgroup_for_child(proc: Process, fd: number): Cgroup {
	const { fs, internalPath } = fget_raw(proc.context, fd);
	if (fs.uuid != cgroupfs.uuid) throw withErrno('EBADF');
	const target = cgroupfs.cgroup_at(internalPath);
	if (!may_write_procs(target)) throw withErrno('EACCES');
	assert_may_move(proc.cgroup, target);
	target.assert_can_attach();
	return target;
}

const show_procs = ({ live }: Cgroup): string => live.map(({ pid }) => pid + '\n').join('');
const show_names = (names: Iterable<string>): string => [...names].join(' ').replace(/.$/, '$&\n');
const show_max = (value: number): string => (value == Infinity ? 'max' : value) + '\n';

function parse_max(value: string): number {
	const text = value.trim();
	return text == 'max' ? Infinity : kstrtoint(text, 0);
}

/** `cgroup_base_files` */
const base_files: Record<string, CgroupFile> = {
	'cgroup.type': {
		not_on_root: true,
		show: cgroup => (!cgroup.is_valid ? 'domain invalid\n' : cgroup.is_thread_root ? 'domain threaded\n' : 'domain\n'),
		store(_, value) {
			throw withErrno(value.trim() == 'threaded' ? 'ENOTSUP' : 'EINVAL');
		},
	},
	'cgroup.procs': { delegatable: true, show: show_procs, store: (cgroup, value) => write_procs(cgroup, value, true) },
	'cgroup.threads': { delegatable: true, show: show_procs, store: (cgroup, value) => write_procs(cgroup, value, false) },
	'cgroup.controllers': { show: ({ available }) => show_names(available) },
	'cgroup.subtree_control': {
		delegatable: true,
		show: ({ enabled }) => show_names(enabled),
		store: (cgroup, value) => cgroup.control(value),
	},
	'cgroup.events': {
		not_on_root: true,
		notifies: true,
		show: ({ populated, frozen }) => `populated ${Number(populated)}\nfrozen ${Number(frozen)}\n`,
	},
	'cgroup.max.descendants': {
		show: ({ max_descendants }) => show_max(max_descendants),
		store: (cgroup, value) => void (cgroup.max_descendants = parse_max(value)),
	},
	'cgroup.max.depth': {
		show: ({ max_depth }) => show_max(max_depth),
		store: (cgroup, value) => void (cgroup.max_depth = parse_max(value)),
	},
	'cgroup.stat': {
		show(cgroup) {
			const names = [...controllers.keys()];
			const count = (name: string): number => [...cgroup.subtree()].filter(({ parent, states }) => !parent || states.has(name)).length;
			return (
				`nr_descendants ${cgroup.descendants}\n` +
				names.map(name => `nr_subsys_${name} ${count(name)}\n`).join('') +
				'nr_dying_descendants 0\n' +
				names.map(name => `nr_dying_subsys_${name} 0\n`).join('')
			);
		},
	},
	'cgroup.stat.local': { not_on_root: true, show: ({ time_frozen }) => `frozen_usec ${Math.floor(time_frozen * 1000)}\n` },
	'cgroup.freeze': {
		not_on_root: true,
		show: ({ freeze }) => Number(freeze) + '\n',
		store: (cgroup, value) => cgroup.set_freeze(!!kstrtoint(value.trim(), 0, 1)),
	},
	'cgroup.kill': {
		not_on_root: true,
		store(cgroup, value) {
			kstrtoint(value.trim(), 1, 1);
			for (const { live } of [...cgroup.subtree()]) for (const proc of live) proc.kill('SIGKILL');
		},
	},
	// What a process uses isn't counted
	'cpu.stat': { show: () => 'usage_usec 0\nuser_usec 0\nsystem_usec 0\nnice_usec 0\n' },
	'cpu.stat.local': { show: () => '' },
};

/** The namespace of the process that is running, if it is a boundary that others were given a cgroup up to, i.e. `CGRP_ROOT_NS_DELEGATE` */
function delegated_namespace(): CgroupNamespace | undefined {
	const namespace = current?.cgroup_namespace;
	return mount_options.has('nsdelegate') && namespace !== init_cgroup_namespace ? namespace : undefined;
}

function make_file(cgroup: Cgroup, name: string, { not_on_root, delegatable, notifies, show, store }: CgroupFile): KFSFile | undefined {
	if (not_on_root && !cgroup.parent) return;
	return {
		mode: (show ? 0o444 : 0) | (store ? 0o200 : 0),
		size: 0,
		events: notifies ? cgroup.events_of(name) : undefined,
		show: show && (() => show(cgroup)),
		store:
			store &&
			(value => {
				if (!delegatable && delegated_namespace()?.root === cgroup) throw withErrno('EPERM');
				store(cgroup, value);
			}),
	};
}

/** The directory of a cgroup */
class CgroupDir {
	public constructor(
		public readonly cgroup: Cgroup,
		public readonly mode: number
	) {}

	public lookup(name: string): CgroupDir | KFSFile | undefined {
		const { cgroup } = this;
		const child = cgroup.children.get(name);
		if (child) return new CgroupDir(child, 0o755);
		if (Object.hasOwn(base_files, name)) return make_file(cgroup, name, base_files[name]);

		const [controller] = name.split('.', 1);
		if (!cgroup.states.has(controller)) return;
		const { files } = controllers.get(controller)!;
		if (Object.hasOwn(files, name)) return make_file(cgroup, name, files[name]);
	}

	public keys(): Iterable<string> {
		const { children, states, parent } = this.cgroup;
		return [
			...Object.entries(base_files)
				.filter(([, { not_on_root }]) => parent || !not_on_root)
				.map(([name]) => name),
			...[...states.keys()].flatMap(name => Object.keys(controllers.get(name)!.files)),
			...children.keys(),
		];
	}
}

function find_cgroup(path: string): Cgroup {
	return path
		.split('/')
		.filter(Boolean)
		.reduce((cgroup, name) => cgroup.children.get(name) ?? cgroup, cgroup_root);
}

/** `cgroup2_fs_parameters` */
const known_options = ['nsdelegate', 'favordynmods', 'memory_localevents', 'memory_recursiveprot', 'memory_hugetlb_accounting', 'pids_localevents'];

/** The options of the last mount, since there is only one hierarchy */
export let mount_options: ReadonlySet<string> = new Set();

/** Whether cgroups were ever mounted, i.e. `cgrp_dfl_visible` */
let is_visible = false;

function apply_options(context: MountContext): void {
	if (context.proc.cgroup_namespace === init_cgroup_namespace) mount_options = new Set(context.options.keys());
}

/** @see https://docs.kernel.org/admin-guide/cgroup-v2.html */
export class CgroupFS extends KernelFS<CgroupDir, KFSFile, KFSLink> {
	public constructor(protected readonly root: Cgroup) {
		super(0x63677270, 'cgroup2');
		root.id = this._getInode('/', new CgroupDir(root, 0o555)).ino;
	}

	/** i.e. `KERNFS_ROOT_EXTRA_OPEN_PERM_CHECK` */
	public override assert_open(path: string, flags: number): void {
		const { mode } = this._lookup(path);
		const readable = !(flags & O_WRONLY);
		const writable = !!(flags & (O_WRONLY | O_RDWR));
		if ((readable && !(mode & 0o444)) || (writable && !(mode & 0o222))) throw withErrno('EACCES');
	}

	protected lookup(path: string): CgroupDir | KFSFile | undefined {
		let node: CgroupDir | KFSFile | undefined = new CgroupDir(this.root, 0o555);
		for (const part of path.split('/').filter(Boolean)) {
			if (!node) return;
			if (!this.is_dir(node)) throw withErrno('ENOTDIR');
			node = node.lookup(part);
		}
		return node;
	}

	/** @throws ENODEV when the cgroup is gone, and EBADF when the path isn't a directory */
	public cgroup_at(path: string): Cgroup {
		const node = this.lookup(path);
		if (!node) throw withErrno('ENODEV');
		if (!this.is_dir(node)) throw withErrno('EBADF');
		return node.cgroup;
	}

	protected is_dir(node: CgroupDir | KFSFile | KFSLink): node is CgroupDir {
		return node instanceof CgroupDir;
	}

	protected is_link(_node: CgroupDir | KFSFile | KFSLink): _node is KFSLink {
		return false;
	}

	/** Files belong to whoever made the cgroup */
	protected override _getInode(path: string, node: CgroupDir | KFSFile): Inode {
		const is_new = !this._inodes.has(path);
		const inode = super._getInode(path, node);
		const directory = is_new && !this.is_dir(node) && this.owners.get(dirname(path));
		if (directory) inode.update(directory);
		return inode;
	}

	protected readonly owners = new Map<string, Pick<CreationOptions, 'uid' | 'gid'>>();

	public override mkdirSync(path: string, { mode, uid, gid }: CreationOptions): InodeLike {
		const parent = this._lookup(dirname(path));
		if (!this.is_dir(parent)) throw withErrno('ENOTDIR');
		const name = basename(path);
		if (parent.lookup(name)) throw withErrno('EEXIST');

		const cgroup = parent.cgroup.create(name);
		this.owners.set(path, { uid, gid });
		const inode = this._getInode(path, new CgroupDir(cgroup, mode & 0o7777));
		inode.update({ uid, gid });
		cgroup.id = inode.ino;
		return inode;
	}

	public override rmdirSync(path: string): void {
		const node = this._lookup(path);
		if (!this.is_dir(node)) throw withErrno('ENOTDIR');
		node.cgroup.destroy();
		this.owners.delete(path);
		this._forget(path);
	}
}

/** The only hierarchy, which is there even while it isn't mounted */
export const cgroupfs = new CgroupFS(cgroup_root);

register_filesystem({
	name: 'cgroup2',
	parameters: Object.fromEntries(known_options.map(name => [name, is_flag])),
	mount(context) {
		apply_options(context);
		is_visible = true;
		return cgroupfs;
	},
	root: ({ cgroup_namespace }) => cgroup_namespace.root.path,
	show_path: (prefix, proc) => (proc?.cgroup_namespace ?? init_cgroup_namespace).path_of(find_cgroup(prefix)),
	remount: (_, context) => apply_options(context),
	show_options: () =>
		known_options
			.filter(name => mount_options.has(name))
			.map(name => ',' + name)
			.join(''),
});

/** `/proc/<pid>/cgroup` */
export function proc_cgroup_show({ cgroup }: Process): string {
	const namespace = current?.cgroup_namespace ?? init_cgroup_namespace;
	return is_visible ? `0::${namespace.path_of(cgroup)}${cgroup.removed ? ' (deleted)' : ''}\n` : '';
}

/** `/proc/cgroups` */
export function proc_cgroupstats_show(): string {
	const count = cgroup_root.descendants + 1;
	return '#subsys_name\thierarchy\tnum_cgroups\tenabled\n' + [...controllers.keys()].map(name => `${name}\t0\t${count}\t1\n`).join('');
}

sysfs_create_mount_point(fs_kobj, 'cgroup');

const kobj = new KObject('cgroup', kernel_kobj);
kobj.create_attribute('features', () => known_options.map(name => name + '\n').join(''));
kobj.create_attribute('delegate', () =>
	Object.entries(base_files)
		.filter(([, { delegatable }]) => delegatable)
		.map(([name]) => name + '\n')
		.join('')
);
