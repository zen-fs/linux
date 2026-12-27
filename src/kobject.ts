// SPDX-License-Identifier: LGPL-3.0-or-later
import { S_IWUSR } from '@zenfs/core/constants';
import { basename, dirname, relative } from '@zenfs/core/path';
import { withErrno } from 'kerium';
import type { KFSContents } from './fs/kernfs.js';

/**
 * The root, before the binding for `sysfs_root` has been initialized.
 * @internal
 */
let root: KObject | undefined;

const uuid_pattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Unlike Linux, we don't use ksets, ktypes, or attribute groups.
 */
export class KObject {
	public readonly mode: number = 0o555;

	public children = new Map<string, KEntry>();

	/**
	 * These attributes use the kobject's `show` and `store`.
	 */
	public attributes = new Map<string, Attribute>();

	constructor(
		public name: string,
		public parent?: KObject | null
	) {
		this.parent ||= root;
		this.parent?.children.set(name, this);
	}

	/**
	 * The path of this kobject, relative to the root of sysfs.
	 */
	get path(): string {
		if (!this.parent) return '/';
		const parent = this.parent.path;
		return (parent == '/' ? '' : parent) + '/' + this.name;
	}

	/**
	 * Resolve a single entry by name.
	 * Attributes that use this kobject's `show` and `store` are bound before being returned.
	 */
	lookup(name: string): KEntry | undefined {
		const child = this.children.get(name);
		if (child) return child;

		const attr = this.attributes.get(name);
		if (!attr) return;

		const bound: Attribute = { ...attr, name };
		if (this.show) bound.show = nowait => this.show!(attr, nowait);
		if (this.store) bound.store = (value, nowait) => this.store!(attr, value, nowait);
		return bound;
	}

	/**
	 * The names of everything in this kobject.
	 */
	keys(): Iterable<string> {
		return new Set([...this.children.keys(), ...this.attributes.keys()]);
	}

	dispose() {
		for (const child of [...this.children.values()]) {
			if (child instanceof KObject || child instanceof KLink) child.dispose();
		}
		this.children.clear();
		this.parent?.children.delete(this.name);
	}

	[Symbol.dispose]() {
		this.dispose();
	}

	show?(attr: Attribute, nowait: boolean): KFSContents;
	store?(attr: Attribute, value: string, nowait: boolean): void | Promise<void>;

	/**
	 * Notify listeners that something happened to `kobj`.
	 */
	notify_uevent(action: UEventAction, env: UEventEnv = {}): void {
		if (this.uevent_suppress) return;

		const event: UEvent = {
			action,
			kobject: this,
			path: this.path,
			sequence: ++uevent_seqnum,
			env: { ACTION: action, DEVPATH: this.path, ...env },
		};

		let source: KObject | null | undefined = this;
		while (source && !source.uevent) source = source.parent;
		source?.uevent?.(event.env);

		for (const listener of uevent_listeners) listener(event);
	}

	/**
	 * Send a uevent described by `text`, an action optionally followed by a UUID and `KEY=VALUE` pairs.
	 * This is what writing to a `uevent` attribute does.
	 */
	send_uevent(text: string): void {
		const [action, uuid, ...vars] = text.replace(/[\n\0]$/, '').split(' ') as [UEventAction, ...string[]];

		if (!uevent_actions.includes(action)) throw withErrno('EINVAL');
		if (uuid !== undefined && !uuid_pattern.test(uuid)) throw withErrno('EINVAL');

		const env: UEventEnv = { SYNTH_UUID: uuid ?? '0' };
		for (const pair of vars) {
			const match = /^([a-z0-9]+)=([a-z0-9]+)$/i.exec(pair);
			if (!match) throw withErrno('EINVAL');
			env['SYNTH_ARG_' + match[1]] = match[2];
		}

		this.notify_uevent(action, env);
	}

	add_uevent_attr(show?: () => string) {
		this.children.set('uevent', {
			name: 'uevent',
			mode: show ? 0o644 : S_IWUSR,
			show,
			store: value => this.send_uevent(value),
		} satisfies Attribute);
	}

	/**
	 * Add variables to the environment of uevents sent for this kobject, and for descendants that don't have one of these closer to them.
	 * @see notify_uevent
	 */
	uevent?(env: UEventEnv): void;

	/** Don't tell anyone about events for this kobject, i.e. `dev_set_uevent_suppress` */
	public uevent_suppress: boolean = false;

	/**
	 * @param mode Defaults based on which of `show` and `store` were passed.
	 */
	create_attribute(
		name: string,
		show?: ((kobj: KObject, nowait: boolean) => KFSContents) | null,
		store?: ((kobj: KObject, value: string, nowait: boolean) => void | Promise<void>) | null,
		mode: number = store ? (show ? 0o644 : 0o200) : 0o444
	): Attribute {
		if (this.lookup(name)) throw withErrno('EEXIST');

		const attr: Attribute = {
			name,
			mode,
			show: show ? nowait => show(this, nowait) : undefined,
			store: store ? (value: string, nowait: boolean) => store(this, value, nowait) : undefined,
		};

		this.children.set(name, attr);
		return attr;
	}
}

/**
 * The root of sysfs. Kobjects created without a parent end up here.
 * @internal
 */
export const sysfs_root: KObject = (root = new KObject(''));

/** `/sys/kernel`, which debugfs and configfs are mounted under */
export const kernel_kobj: KObject = new KObject('kernel');

/** `/sys/fs`, which cgroups are mounted under */
export const fs_kobj: KObject = new KObject('fs');

export interface Attribute {
	/** The name of the attribute, set when it is added to a kobject. */
	name?: string;
	/** @default 0o444 */
	mode: number;
	/** The most there can be to read in bytes, for binary attributes that can be bigger than a page */
	readonly size?: number;
	/** @param nowait whether the caller can't wait, so this has to finish right away or throw `ENOTSUP` before it has done anything */
	show?(nowait: boolean): KFSContents;
	/** @param nowait whether the caller can't wait, so this has to finish right away or throw `ENOTSUP` before it has done anything */
	store?(value: string, nowait: boolean): void | Promise<void>;
}

export interface KObjectAttribute extends Attribute {}

/**
 * A symbolic link between kobjects, for example `/sys/module/some_module/holders/other_module`.
 * Like on Linux, links are always relative to the directory they are in.
 */
export class KLink {
	public readonly mode: number = 0o777;

	constructor(
		public readonly name: string,
		public readonly parent: KObject,
		public readonly target: KObject
	) {
		parent.children.set(name, this);
	}

	get path(): string {
		const parent = this.parent.path;
		return (parent == '/' ? '' : parent) + '/' + this.name;
	}

	get contents(): string {
		return relative(this.parent.path, this.target.path);
	}

	dispose() {
		if (this.parent.children.get(this.name) === this) this.parent.children.delete(this.name);
	}

	[Symbol.dispose]() {
		this.dispose();
	}
}

/** Anything that can show up in a sysfs directory */
export type KEntry = KObject | KLink | Attribute;

/**
 * Resolve a sysfs path.
 * @returns `null` if nothing exists at `path`
 * @throws ENOTDIR when part of `path` is used as a directory but isn't a kobject
 */
export function sysfs_lookup(path: string): KEntry | null {
	let current: KEntry = sysfs_root;

	for (const part of path.split('/').filter(p => p)) {
		if (current instanceof KLink) current = current.target;

		if (!(current instanceof KObject)) throw withErrno('ENOTDIR');

		const next = current.lookup(part);
		if (!next) return null;
		current = next;
	}

	return current;
}

export function kobj_create(path: string): KObject {
	const parent = sysfs_lookup(dirname(path));
	if (!parent) throw withErrno('ENOENT');
	if (!(parent instanceof KObject)) throw withErrno('ENOTDIR');

	const name = basename(path);
	if (parent.lookup(name)) throw withErrno('EEXIST');

	return new KObject(name, parent);
}

/**
 * Create an empty directory in sysfs for something else to be mounted over,
 * like `/sys/kernel/debug` for debugfs. This is Linux's `sysfs_create_mount_point`.
 */
export function sysfs_create_mount_point(parent: KObject, name: string): KObject {
	const existing = parent.lookup(name);
	if (existing instanceof KObject) return existing;
	if (existing) throw withErrno('EEXIST');
	return new KObject(name, parent);
}

export function sysfs_create_link(parent: KObject, target: KObject, name: string = target.name): KLink {
	if (parent.lookup(name)) throw withErrno('EEXIST');
	return new KLink(name, parent, target);
}

export function sysfs_remove_link(parent: KObject, name: string): void {
	const link = parent.children.get(name);
	if (link instanceof KLink) link.dispose();
}

/**
 * The environment of a uevent. Like Linux's `struct kobj_uevent_env`, values are always strings.
 */
export type UEventEnv = Record<string, string>;

export const uevent_actions = ['add', 'remove', 'change', 'move', 'online', 'offline', 'bind', 'unbind'] as const;

export type UEventAction = (typeof uevent_actions)[number];

export interface UEvent {
	action: UEventAction;
	kobject: KObject;
	/** The path of `kobject`, relative to the root of sysfs */
	path: string;
	/** The number of the event, which programs get as `SEQNUM` */
	sequence: number;
	env: UEventEnv;
}

export type UEventListener = (event: UEvent) => unknown;

/** The number of the last uevent, i.e. `/sys/kernel/uevent_seqnum` */
let uevent_seqnum = 0;

export const uevent_listeners = new Set<UEventListener>();

export function kobj_init() {
	kernel_kobj.create_attribute('uevent_seqnum', () => uevent_seqnum + '\n');
	new KObject('firmware');
	new KObject('hypervisor');
}
