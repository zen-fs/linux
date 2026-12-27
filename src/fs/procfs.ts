// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FSContext } from '@zenfs/core';
import { boundContexts, defaultContext } from '@zenfs/core';
import { O_CLOEXEC, ResourceLimit } from '@zenfs/linux/uapi/abi';
import type { Handle } from '@zenfs/core/vfs/file';
import { Flag } from '@zenfs/linux/uapi/mount';
import { withErrno } from 'kerium';
import { Cap, cap_last, capable, initial_capabilities } from '../capability.js';
import { initConfig } from '../init.js';
import { modules } from '../module.js';
import { encode_dev } from '../device.js';
import { pageSize } from '../mm/nommu.js';
import { kstrtoint } from '../kstrtox.js';
import type { Process } from '../process.js';
import { current, processes } from '../process.js';
import { ptrace_may_access } from '../ptrace.js';
import type { SignalSet } from '../signal.js';
import { sigset_of } from '../signal.js';
import { ctrl_alt_del_restarts, set_ctrl_alt_del } from '../reboot.js';
import { domainname_events, hostname_events, init_uts, set_domainname, set_hostname } from '../uts.js';
import { namespace_types } from '../nsproxy.js';
import { namespace_handle, namespace_name } from './nsfs.js';
import { memory_usage, uptime } from '../sysinfo.js';
import * as block_dev from './block_dev.js';
import { unix_limits } from '../net/unix/af_unix.js';
import { file_limits, max_nr_open, min_nr_open } from '../rlimit.js';
import { sectorSize } from './block_dev.js';
import * as char_dev from './char_dev.js';
import { max_ptys, pty_limits } from './devpts.js';
import { flags_of } from './fcntl.js';
import { DeviceHandle } from './file.js';
import type { FileEvents, KFSContents } from './kernfs.js';
import { KernelFS } from './kernfs.js';
import { get_anon_bdev } from './super.js';
import { proc_cgroup_show, proc_cgroupstats_show } from '../cgroup/cgroup.js';
import type { Mount } from './namespace.js';
import { dominating_group, mount_namespace_of, visible_mounts } from './namespace.js';
import { file_systems, is_number, is_text, parse_number, register_filesystem, single_filesystem } from './filesystems.js';

/** A file in procfs. Unlike sysfs attributes, most of these are generated wholesale when read. */
export interface ProcFile {
	/** @default 0o444 */
	mode: number;
	readonly events?: FileEvents;
	/** @param nowait whether the caller can't wait, so this has to finish right away or throw `ENOTSUP` before it has done anything */
	show(nowait: boolean): KFSContents;
	store?(value: string, nowait: boolean): void | Promise<void>;
}

/**
 * A symbolic link in procfs, e.g. `/proc/self` or `/proc/<pid>/cwd`.
 * The target is worked out when the link is read, since what it points at can change.
 */
export class ProcLink {
	public readonly mode = 0o777;
	public constructor(
		public readonly target: () => string,
		public readonly handle?: Handle
	) {}

	public get contents(): string {
		return this.target();
	}
}

/**
 * A directory in procfs, i.e. `struct proc_dir_entry` for a directory.
 */
export class ProcDir {
	public readonly mode: number = 0o555;
	public readonly children = new Map<string, ProcEntry>();

	public constructor(entries: Record<string, ProcEntry> = {}) {
		for (const [name, entry] of Object.entries(entries)) this.children.set(name, entry);
	}

	public lookup(name: string): ProcEntry | undefined {
		return this.children.get(name);
	}

	public keys(): Iterable<string> {
		return this.children.keys();
	}
}

export type ProcEntry = ProcDir | ProcLink | ProcFile;

/** Shorthand for a read-only generated file */
function file(show: ProcFile['show'], mode: number = 0o444): ProcFile {
	return { mode, show };
}

/** Every context that currently exists, i.e. the process table. */
function contexts(): FSContext[] {
	return [defaultContext, ...boundContexts.values()].sort((a, b) => a.id - b.id);
}

function context(id: number): FSContext | undefined {
	return id === defaultContext.id ? defaultContext : boundContexts.get(id);
}

/** Escape what separates the columns of a mount table, i.e. `mangle` */
function mangle(text: string): string {
	return text.replace(/[ \t\n\\]/g, char => '\\' + char.charCodeAt(0).toString(8).padStart(3, '0'));
}

/** How the flags of mounts are shown, i.e. `mnt_opts` */
const flag_names: [Flag, string][] = [
	[Flag.NoSetuid, 'nosuid'],
	[Flag.NoDevices, 'nodev'],
	[Flag.NoExec, 'noexec'],
	[Flag.NoAccessTime, 'noatime'],
	[Flag.NoDirectoryAccessTime, 'nodiratime'],
	[Flag.RelativeAccessTime, 'relatime'],
	[Flag.NoSymlinkFollow, 'nosymfollow'],
];

/** The options of a mount, and of what is mounted */
function show_options({ fs, flags }: Mount): { sync: string; mount: string; filesystem: string } {
	const names = flag_names.filter(([flag]) => flags & flag).map(([, name]) => ',' + name);
	return {
		sync: fs.attributes.has('sync') ? ',sync' : '',
		mount: names.join(''),
		filesystem: file_systems.get(fs.name)?.show_options?.(fs) ?? '',
	};
}

/** The mount table, shared by `/proc/mounts` and `/proc/<pid>/mounts` */
function show_mounts(ctx: FSContext): string {
	return visible_mounts(ctx)
		.map(({ mount, path }) => {
			const options = show_options(mount);
			const access = mount.read_only || mount.fs.attributes.has('no_write') ? 'ro' : 'rw';
			return `${mangle(mount.source)} ${mangle(path)} ${mount.fs.name} ${access}${options.sync}${options.mount}${options.filesystem} 0 0\n`;
		})
		.join('');
}

/** `/proc/<pid>/mountinfo` */
function show_mountinfo(ctx: FSContext): string {
	return visible_mounts(ctx)
		.map(({ mount, path }) => {
			const { id, fs, source, group, master, unbindable, prefix } = mount;
			const options = show_options(mount);
			const access = mount.read_only ? 'ro' : 'rw';
			const root = file_systems.get(fs.name)?.show_path?.(prefix, current) ?? prefix;
			const dominating = dominating_group(ctx, mount);
			const tags =
				(group ? ` shared:${group}` : '') +
				(master ? ` master:${master}` : '') +
				(dominating && dominating != master ? ` propagate_from:${dominating}` : '') +
				(unbindable ? ' unbindable' : '');
			const place = `${id} ${(mount.parent ?? mount).id} 0:${get_anon_bdev(fs)} ${mangle(root)} ${mangle(path)}`;
			const super_access = fs.attributes.has('no_write') ? 'ro' : 'rw';
			return `${place} ${access}${options.mount}${tags} - ${fs.name} ${mangle(source)} ${super_access}${options.sync}${options.filesystem}\n`;
		})
		.join('');
}

/** `/proc/meminfo`, in KiB */
function show_meminfo(): string {
	const { total, free } = memory_usage();
	const line = (name: string, size: number): string => `${name}:`.padEnd(16) + `${Math.floor(size / 1024)} kB\n`.padStart(12);
	return line('MemTotal', total) + line('MemFree', free) + line('MemAvailable', free) + line('SwapTotal', 0) + line('SwapFree', 0);
}

/** `/proc/<pid>/fd`, a link per open descriptor */
class FdDir extends ProcDir {
	public constructor(protected readonly ctx: FSContext) {
		super();
	}

	public lookup(name: string): ProcEntry | undefined {
		const handle = this.ctx.descriptors.get(Number(name));
		if (!handle || !/^\d+$/.test(name)) return;

		return new ProcLink(() => handle.path, handle);
	}

	public keys(): Iterable<string> {
		return [...this.ctx.descriptors.keys()].map(String);
	}
}

/** `/proc/<pid>/ns`, the namespaces that a process is in */
class NamespaceDir extends ProcDir {
	public constructor(protected readonly ctx: FSContext) {
		super();
	}

	public lookup(name: string): ProcEntry | undefined {
		const type = namespace_types.find(type => type.name == name);
		const proc = processes.get(this.ctx.id);
		if (!type || !proc) return;
		const namespace = type.get(proc);
		return new ProcLink(() => namespace_name(type, namespace), namespace_handle(this.ctx, type, namespace));
	}

	public keys(): Iterable<string> {
		return namespace_types.map(({ name }) => name);
	}
}

/** `/proc/<pid>/fdinfo`, the position and flags of each open descriptor */
class FdInfoDir extends ProcDir {
	public constructor(protected readonly ctx: FSContext) {
		super();
	}

	public lookup(name: string): ProcEntry | undefined {
		const handle = this.ctx.descriptors.get(Number(name));
		if (!handle || !/^\d+$/.test(name)) return;

		return file(() => {
			const close_on_exec = processes.get(this.ctx.id)?.close_on_exec.has(Number(name));
			const flags = flags_of(handle) | (close_on_exec ? O_CLOEXEC : 0);
			const extra = handle instanceof DeviceHandle ? (handle.file.ops.show_fdinfo?.(handle.file) ?? '') : '';
			return `pos:\t${handle.position}\nflags:\t0${flags.toString(8)}\nino:\t${handle.inode.ino}\n${extra}`;
		});
	}

	public keys(): Iterable<string> {
		return [...this.ctx.descriptors.keys()].map(String);
	}
}

/** What a process is doing, i.e. `get_task_state` */
function state_of(proc: Process | undefined): string {
	if (proc?.zombie) return 'Z (zombie)';
	if (proc?.stopped) return 'T (stopped)';
	return proc !== current && proc?.thread?.in_syscall ? 'S (sleeping)' : 'R (running)';
}

/** `USER_HZ` */
const ticks_per_second = 100;

enum ProcessFlag {
	Exiting = 0x4,
	/** Hasn't run a program of its own since it was forked */
	ForkNoExec = 0x40,
}

/** `/proc/<pid>/stat`. The CPU time and page faults of processes aren't counted. */
function show_stat(ctx: FSContext): string {
	const proc = processes.get(ctx.id);
	const state = state_of(proc);
	const signals = (set: SignalSet): bigint => (set >> 1n) & 0x7fffffffn;
	const memory = proc?.mm?.byteLength ?? 0;
	const { soft: resident_limit } = proc?.limits[ResourceLimit.ResidentSet] ?? { soft: Infinity };
	const flags = (proc?.zombie ? ProcessFlag.Exiting : 0) | (proc?.did_exec ? 0 : ProcessFlag.ForkNoExec);
	const permitted = !!proc && (!current || ptrace_may_access(current, proc));
	const nice = proc?.nice ?? 0;
	const has_memory = Number(!!memory);

	const fields = [
		...[ctx.id, `(${proc?.comm || 'context'})`, state[0], ctx.parent?.id ?? 0, proc?.pgid ?? 0, proc?.sid ?? 0],
		...[proc?.tty ? encode_dev(proc.tty.dev_t) : 0, proc?.tty ? (proc.tty.foreground ?? 0) : -1, flags],
		// Page faults, then time in ticks
		...[0, 0, 0, 0, 0, 0, 0, 0],
		...[20 + nice, nice, 1, 0, Math.floor((proc?.start_time ?? 0) * ticks_per_second)],
		...[memory, memory / pageSize, resident_limit == Infinity ? 0xffffffffffffffffn : resident_limit],
		// Where the code and the stack are, which is 1 for what isn't told
		...[has_memory, has_memory, 0, 0, 0],
		...[proc?.raised ?? 0n, proc?.blocked ?? 0n, sigset_of(...(proc?.ignored ?? [])), sigset_of(...(proc?.caught ?? []))].map(signals),
		...[Number(state[0] != 'R'), 0, 0, proc?.exit_signal ?? 0],
		// The CPU, scheduling policy, time as a guest and the parts of the memory
		...[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
		permitted && proc.zombie ? proc.wait_status : 0,
	];
	return fields.join(' ') + '\n';
}

/**
 * `/proc/<pid>/status`.
 * Fields that don't mean anything for a context are still emitted, so the format is the one tools expect.
 */
function show_status(ctx: FSContext): string {
	const { uid, gid, euid, egid, suid, sgid, groups } = ctx.credentials;
	const proc = processes.get(ctx.id);
	const caps = proc?.caps ?? initial_capabilities();
	const set = (value: bigint) => value.toString(16).padStart(16, '0');

	return (
		`Name:\t${proc?.comm || 'context'}\n` +
		`State:\t${state_of(proc)}\n` +
		`Tgid:\t${ctx.id}\n` +
		`Pid:\t${ctx.id}\n` +
		`PPid:\t${ctx.parent?.id ?? 0}\n` +
		`TracerPid:\t0\n` +
		// Linux prints real, effective, saved, and file system IDs. We have no separate file system ID.
		`Uid:\t${uid}\t${euid}\t${suid}\t${euid}\n` +
		`Gid:\t${gid}\t${egid}\t${sgid}\t${egid}\n` +
		`FDSize:\t${ctx.descriptors.size}\n` +
		`Groups:\t${groups.map(id => id + ' ').join('')}\n` +
		`NSpgid:\t${proc?.pgid ?? 0}\n` +
		`NSsid:\t${proc?.sid ?? 0}\n` +
		`CapInh:\t${set(caps.inheritable)}\n` +
		`CapPrm:\t${set(caps.permitted)}\n` +
		`CapEff:\t${set(caps.effective)}\n` +
		`CapBnd:\t${set(caps.bounding)}\n` +
		`CapAmb:\t${set(caps.ambient)}\n` +
		`Threads:\t1\n`
	);
}

function set_oom_score_adj(proc: Process | undefined, value: number): void {
	if (!proc) throw withErrno('ESRCH');
	if (value < -1000 || value > 1000) throw withErrno('EINVAL');
	if (current && value < proc.oom_score_adj && !capable(current, Cap.SYS_RESOURCE)) throw withErrno('EACCES');
	proc.oom_score_adj = value;
}

/** `/proc/<pid>`, generated for a context rather than stored */
class ContextDir extends ProcDir {
	public constructor(ctx: FSContext) {
		const proc = () => processes.get(ctx.id);

		super({
			cwd: new ProcLink(() => ctx.pwd),
			root: new ProcLink(() => ctx.root),
			exe: new ProcLink(() => proc()?.exe ?? ''),
			fd: new FdDir(ctx),
			fdinfo: new FdInfoDir(ctx),
			ns: new NamespaceDir(ctx),
			stat: file(() => show_stat(ctx)),
			status: file(() => show_status(ctx)),
			mounts: { ...file(() => show_mounts(ctx)), events: mount_namespace_of(ctx).events },
			mountinfo: { ...file(() => show_mountinfo(ctx)), events: mount_namespace_of(ctx).events },
			cgroup: file(() => {
				const process = proc();
				return process ? proc_cgroup_show(process) : '';
			}),
			oom_score_adj: {
				mode: 0o644,
				show: () => (proc()?.oom_score_adj ?? 0) + '\n',
				store: value => set_oom_score_adj(proc(), kstrtoint(value)),
			},
			comm: file(() => (proc()?.comm || 'context') + '\n'),
			cmdline: file(() => (proc()?.argv ?? []).map(argument => argument + '\0').join('')),
			environ: file(() =>
				Object.entries(proc()?.env ?? {})
					.map(([key, value]) => `${key}=${value}\0`)
					.join('')
			),
		});
	}
}

/** `/proc/devices`, which lists reserved device numbers rather than devices */
function show_devices(): string {
	let text = 'Character devices:\n';
	for (const [major, name] of char_dev.regions()) text += `${String(major).padStart(3)} ${name}\n`;

	text += '\nBlock devices:\n';
	for (const [major, name] of block_dev.regions()) text += `${String(major).padStart(3)} ${name}\n`;

	return text;
}

/** `/proc/partitions`, every block device and how big it is in 1 KiB blocks */
function show_partitions(): string {
	let text = 'major minor  #blocks  name\n\n';

	for (const dev of block_dev.devices()) {
		const { major, minor } = dev.dev_t;
		const blocks = Math.floor((dev.nr_sectors * sectorSize) / 1024);
		text += `${String(major).padStart(4)}  ${String(minor).padStart(7)} ${String(blocks).padStart(10)} ${dev.name}\n`;
	}

	return text;
}

/**
 * `/proc/modules`.
 * Linux prints the size in bytes and the load address; neither means anything here, so both are 0.
 */
function show_modules(): string {
	let text = '';

	for (const mod of modules.values()) {
		const holders = mod.holders.size ? [...mod.holders].map(m => m.name).join(',') + ',' : '-';
		const state = mod.state == 'live' ? 'Live' : mod.state == 'init' ? 'Loading' : 'Unloading';
		const taint = mod.flags ? ` (${mod.flags})` : '';

		text += `${mod.name} 0 ${mod.refcnt} ${holders} ${state} 0x0000000000000000${taint}\n`;
	}

	return text;
}

/**
 * `/proc/filesystems`.
 */
function show_filesystems(ctx: FSContext): string {
	const types = new Set<string>(file_systems.keys());
	for (const fs of ctx.mounts.values()) types.add(fs.name);

	return [...types]
		.sort()
		.map(name => `nodev\t${name}\n`)
		.join('');
}

function show_uptime(): string {
	const up = uptime();
	// The second number is idle time across every CPU. Nothing here does work, so all of it is idle.
	return `${up.toFixed(2)} ${(up * (navigator.hardwareConcurrency || 1)).toFixed(2)}\n`;
}

/** The context of whoever is asking, which is what `/proc/self` points at. */
function self(): FSContext {
	return current?.context ?? defaultContext;
}

/** A number that can be changed, i.e. `proc_dointvec_minmax` */
function limit_file<const Name extends string>(limits: () => Record<Name, number>, name: Name, maximum: number, minimum: number = 0): ProcFile {
	return {
		mode: 0o644,
		show: () => limits()[name] + '\n',
		store(value) {
			const limit = parse_number(value.trim(), 10);
			if (limit < minimum || limit > maximum) throw withErrno('EINVAL');
			limits()[name] = limit;
		},
	};
}

/** `/proc/sys/kernel/random/boot_id` */
const boot_id = crypto.randomUUID();

const own_uts = (): typeof init_uts => current?.uts ?? init_uts;

/**
 * `/proc`.
 *
 * Contexts are looked up on demand, so a context bound after procfs was mounted still shows up.
 */
class ProcRoot extends ProcDir {
	public lookup(name: string): ProcEntry | undefined {
		if (!/^\d+$/.test(name)) return super.lookup(name);

		const ctx = context(Number(name));
		return ctx && new ContextDir(ctx);
	}

	public keys(): Iterable<string> {
		return [...contexts().map(ctx => String(ctx.id)), ...super.keys()];
	}
}

/**
 * The root of procfs.
 * @internal
 */
export const proc_root: ProcRoot = new ProcRoot({
	self: new ProcLink(() => String(self().id)),
	cgroups: file(proc_cgroupstats_show),
	cmdline: file(() => initConfig._saved + '\n'),
	devices: file(show_devices),
	filesystems: file(() => show_filesystems(self())),
	meminfo: file(show_meminfo),
	modules: file(show_modules),
	mounts: new ProcLink(() => 'self/mounts'),
	partitions: file(show_partitions),
	uptime: file(show_uptime),
	version: file(() => `${init_uts.sysname} version ${init_uts.release} (${init_uts.version})\n`),
	sys: new ProcDir({
		kernel: new ProcDir({
			cap_last_cap: file(() => cap_last + '\n'),
			ostype: file(() => init_uts.sysname + '\n'),
			osrelease: file(() => init_uts.release + '\n'),
			version: file(() => init_uts.version + '\n'),
			hostname: {
				mode: 0o644,
				events: hostname_events,
				show: () => own_uts().nodename + '\n',
				store: value => set_hostname(own_uts(), value.trim()),
			},
			domainname: {
				mode: 0o644,
				events: domainname_events,
				show: () => own_uts().domainname + '\n',
				store: value => set_domainname(own_uts(), value.trim()),
			},
			'ctrl-alt-del': {
				mode: 0o644,
				show: () => +ctrl_alt_del_restarts + '\n',
				store: value => {
					const restarts = parseInt(value);
					if (Number.isNaN(restarts)) throw withErrno('EINVAL');
					set_ctrl_alt_del(!!restarts);
				},
			},
			pty: new ProcDir({
				max: limit_file(() => pty_limits, 'max', max_ptys),
				reserve: limit_file(() => pty_limits, 'reserve', max_ptys),
				nr: file(() => pty_limits.count + '\n'),
			}),
			random: new ProcDir({
				boot_id: file(() => boot_id + '\n'),
				uuid: file(() => crypto.randomUUID() + '\n'),
			}),
		}),
		fs: new ProcDir({
			nr_open: limit_file(() => file_limits, 'nr_open', max_nr_open, min_nr_open),
		}),
		net: new ProcDir({
			unix: new ProcDir({
				max_dgram_qlen: limit_file(() => unix_limits, 'max_dgram_qlen', 0x7fffffff),
			}),
		}),
	}),
});

/**
 * A view of ZenFS' contexts and of the kernel emulation, laid out the way Linux lays out `/proc`.
 * @see https://www.kernel.org/doc/html/latest/filesystems/proc.html
 */
export class ProcFS extends KernelFS<ProcDir, ProcFile, ProcLink> {
	protected override readonly gone_error = 'ESRCH';

	public constructor() {
		super(0x9fa0, 'proc', true);
	}

	protected lookup(path: string): ProcEntry | null {
		let current: ProcEntry = proc_root;

		for (const part of path.split('/').filter(p => p)) {
			if (current instanceof ProcLink) {
				const target: string = current.target();
				const resolved: ProcEntry | undefined = target.startsWith('/') ? undefined : proc_root.lookup(target);
				if (!resolved) throw withErrno('ENOTDIR');
				current = resolved;
			}

			if (!(current instanceof ProcDir)) throw withErrno('ENOTDIR');

			const next = current.lookup(part);
			if (!next) return null;
			current = next;
		}

		return current;
	}

	protected is_dir(entry: ProcEntry): entry is ProcDir {
		return entry instanceof ProcDir;
	}

	protected is_link(entry: ProcEntry): entry is ProcLink {
		return entry instanceof ProcLink;
	}
}

register_filesystem(single_filesystem('proc', () => new ProcFS(), { hidepid: is_text, gid: is_number, subset: is_text }));
