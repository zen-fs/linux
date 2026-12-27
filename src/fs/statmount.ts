// SPDX-License-Identifier: LGPL-3.0-or-later
/** Asking about mounts without reading all of `mountinfo`. @see `<linux>/fs/namespace.c` */
import type { FSContext } from '@zenfs/core';
import { _statfs } from '@zenfs/core/vfs/shared';
import type { MountRequest } from '@zenfs/linux/uapi/abi';
import type { StatusFields } from '@zenfs/linux/uapi/mount';
import { Flag, list_root, ListFlag, Status, StatusField, StatusFlag, unique_id_offset } from '@zenfs/linux/uapi/mount';
import { withErrno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import { Cap, capable } from '../capability.js';
import { mount_namespace_type } from '../nsproxy.js';
import type { Process } from '../process.js';
import { thread_of } from '../syscall/table.js';
import { fget, fget_raw } from './file.js';
import { file_systems } from './filesystems.js';
import type { Mount } from './namespace.js';
import {
	attributes_of,
	dominating_group,
	is_attached,
	last_mount_of,
	mount_namespace_of,
	mount_namespaces,
	MountNamespace,
	visible_mounts,
} from './namespace.js';
import { namespace_of_file, nsfs } from './nsfs.js';
import { get_anon_bdev } from './super.js';

const supported = Object.values(StatusField).reduce<number>((all, field) => (typeof field == 'number' ? all | field : all), 0);

/** The most ids that `listmount` takes room for */
const max_count = 1000000;

/** Detached mounts are in a namespace that has no id */
const id_of = (namespace: MountNamespace): bigint => (namespace.origin ? 0n : nsfs.file_of(mount_namespace_type, namespace).id);

/** The namespace that a request is about, i.e. `grab_requested_mnt_ns` */
function requested_namespace(proc: Process, { mount_id, namespace_id, fd }: MountRequest): MountNamespace {
	if ((fd && namespace_id) || mount_id <= unique_id_offset) throw withErrno('EINVAL');

	if (namespace_id) {
		const found = [...mount_namespaces()].find(namespace => id_of(namespace) == namespace_id);
		if (!found) throw withErrno('ENOENT');
		return found;
	}

	if (!fd) return mount_namespace_of(proc.context);
	const namespace = namespace_of_file(fget(proc.context, fd))?.namespace;
	if (!(namespace instanceof MountNamespace)) throw withErrno('EINVAL');
	return namespace;
}

function find_mount({ mounts }: MountNamespace, id: bigint): Mount {
	const found = mounts.find(({ unique_id }) => unique_id == id);
	if (!found) throw withErrno('ENOENT');
	return found;
}

/** The mount that a request is about, with its namespace if it is still in one */
function requested_mount(proc: Process, request: MountRequest, flags: number): { mount: Mount; namespace?: MountNamespace } {
	const { mount_id, namespace_id, fd } = request;
	if (flags & StatusFlag.ByDescriptor) {
		if (mount_id || namespace_id) throw withErrno('EINVAL');
		const mount = last_mount_of(fget_raw(proc.context, fd));
		if (!mount) throw withErrno('EINVAL');
		return { mount, namespace: is_attached(mount) ? mount.namespace : undefined };
	}

	const namespace = requested_namespace(proc, request);
	const has_capability = capable(proc, Cap.SYS_ADMIN);
	if (namespace_id && namespace !== mount_namespace_of(proc.context) && !has_capability) throw withErrno('EPERM');
	const mount = find_mount(namespace, mount_id);
	if (!has_capability && !visible_mounts(proc.context, namespace).some(each => each.mount === mount)) throw withErrno('EPERM');
	return { mount, namespace };
}

/** The fields of a mount that aren't text */
function numbers_of($: FSContext, mount: Mount, namespace: MountNamespace | undefined, wanted: number): Partial<StatusFields> {
	const { id, unique_id, group, master, unbindable, fs } = mount;
	const parent = (namespace && mount.parent) || mount;
	const propagation = (group ? Flag.Shared : 0) | (master ? Flag.Slave : 0) | (unbindable ? Flag.Unbindable : 0);
	return {
		...(wanted & StatusField.FileSystem && {
			sb_dev_minor: get_anon_bdev(fs),
			sb_magic: BigInt(_statfs(fs).type),
			sb_flags: (fs.attributes.has('no_write') ? Flag.ReadOnly : 0) | (fs.attributes.has('sync') ? Flag.Synchronous : 0),
		}),
		...(wanted & StatusField.Mount && {
			mnt_id: unique_id,
			mnt_id_old: id,
			mnt_parent_id: parent.unique_id,
			mnt_parent_id_old: parent.id,
			mnt_attr: BigInt(attributes_of(mount)),
			mnt_propagation: BigInt(propagation || Flag.Private),
			mnt_peer_group: BigInt(group ?? 0),
			mnt_master: BigInt(master ?? 0),
		}),
		...(wanted & StatusField.PropagateFrom && { propagate_from: BigInt(dominating_group($, mount)) }),
		...(wanted & StatusField.Namespace && { mnt_ns_id: id_of(namespace!) }),
		...(wanted & StatusField.Supported && { supported_mask: BigInt(supported) }),
	};
}

/** Tell a program about a mount @param size how many bytes the program has room for */
export function statmount(proc: Process, request: MountRequest, size: number, flags: number): number {
	if (flags & ~StatusFlag.ByDescriptor) throw withErrno('EINVAL');
	const { context } = proc;
	const { mount, namespace } = requested_mount(proc, request, flags);
	const { fs, prefix, source } = mount;
	const { FileSystem, Mount, PropagateFrom, Namespace, Supported, Path, OptionList } = StatusField;

	let wanted = Number(request.parameter & BigInt(supported));
	if (!namespace) wanted &= ~(Path | Namespace);

	const type = file_systems.get(fs.name);
	const options = type?.show_options?.(fs).slice(1) ?? '';
	const texts = [
		[StatusField.Type, 'fs_type', fs.name],
		[StatusField.Root, 'mnt_root', type?.show_path?.(prefix, proc) ?? prefix],
		[Path, 'mnt_point', (namespace && visible_mounts(context, namespace).find(each => each.mount === mount)?.path) ?? ''],
		[StatusField.Options, 'mnt_opts', options],
		[OptionList, 'opt_array', options.replaceAll(',', '\0')],
		[StatusField.Source, 'sb_source', source],
	] as const;

	const always = FileSystem | Mount | PropagateFrom | Namespace | Supported;
	const status = numbers_of(context, mount, namespace, wanted);
	if (wanted & OptionList && options) status.opt_num = options.split(',').length;

	let mask = wanted & always;
	const has_text = !!(wanted & ~always);
	if (has_text && size <= Status.size) throw withErrno('EOVERFLOW');
	// Missing fields are at the empty text that is first
	let text = new Uint8Array(has_text ? 1 : 0);

	for (const [field, name, value] of texts) {
		if (!(wanted & field) || !value) continue;
		const bytes = encodeUTF8(value + '\0');
		if (Status.size + text.byteLength + bytes.byteLength > size) throw withErrno('EOVERFLOW');
		status[name] = text.byteLength;
		mask |= field;
		text = Uint8Array.of(...text, ...bytes);
	}

	const answer = new Uint8Array(Status.size + text.byteLength);
	const fixed_size = Math.min(size, Status.size);
	Object.assign(new Status(answer.buffer, 0), { ...status, mask: BigInt(mask), size: fixed_size + text.byteLength });
	answer.set(text, Status.size);
	return thread_of(proc).put(answer.subarray(0, fixed_size + text.byteLength));
}

/** Give a program the ids of mounts @param count how many it has room for @returns how many there are */
export function listmount(proc: Process, request: MountRequest, count: number, flags: number): number {
	if (flags & ~ListFlag.Reverse) throw withErrno('EINVAL');
	if (count > max_count) throw withErrno('EOVERFLOW');
	const { mount_id, namespace_id, parameter: last } = request;
	const { context } = proc;
	const namespace = requested_namespace(proc, request);
	if (last && last <= unique_id_offset) throw withErrno('EINVAL');

	const has_capability = capable(proc, Cap.SYS_ADMIN);
	if (namespace_id && namespace !== mount_namespace_of(context) && !has_capability) throw withErrno('ENOENT');

	let listed = visible_mounts(context, namespace).map(({ mount }) => mount);
	if (mount_id != list_root) {
		const start = find_mount(namespace, mount_id);
		if (!has_capability && !listed.includes(start)) throw withErrno('EPERM');
		listed = namespace
			.tree(start)
			.slice(1)
			.sort((first, second) => first.id - second.id);
	}

	if (flags & ListFlag.Reverse) listed.reverse();
	const ids = listed
		.map(({ unique_id }) => unique_id)
		.filter(id => !last || (flags & ListFlag.Reverse ? id < last : id > last))
		.slice(0, count);
	thread_of(proc).put(new Uint8Array(BigUint64Array.from(ids).buffer));
	return ids.length;
}
