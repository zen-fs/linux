// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/fs/nsfs.c` */
import type { FSContext, InodeLike } from '@zenfs/core';
import { InMemoryStore, StoreFS } from '@zenfs/core';
import { O_RDONLY, O_RDWR, O_WRONLY, S_IFREG } from '@zenfs/core/constants';
import { Inode } from '@zenfs/core/internal/inode';
import { Handle } from '@zenfs/core/vfs/file';
import { cacheOf } from '@zenfs/core/vfs/vcache';
import { VNode } from '@zenfs/core/vfs/vnode';
import { _IOC_SIZE } from '@zenfs/linux/uapi/ioctl';
import type { MountNamespaceInfoFields, OpenedMountNamespace } from '@zenfs/linux/uapi/sched';
import { MountNamespaceInfo, NamespaceIoctl } from '@zenfs/linux/uapi/sched';
import { withErrno } from 'kerium';
import { Cap, require_capable } from '../capability.js';
import type { NamespaceType } from '../nsproxy.js';
import { mount_namespace_type } from '../nsproxy.js';
import type { DeviceIoctlContext, FileOperations } from './devtmpfs.js';
import { fd_install } from './fcntl.js';
import { DeviceHandle, OpenDeviceFile } from './file.js';
import { mount_namespaces, MountNamespace } from './namespace.js';

interface NamespaceFile {
	readonly type: NamespaceType;
	readonly namespace: object;
	readonly inode: InodeLike;
	readonly id: bigint;
}

/** The file system that namespaces are files on, which is never mounted. Nothing is stored on it. */
class NamespaceFS extends StoreFS<InMemoryStore> {
	/** The ones before this are for the namespaces that were there first, i.e. `NS_LAST_INIT_ID` */
	protected next = 9n;

	protected readonly files = new WeakMap<object, NamespaceFile>();
	protected readonly by_path = new Map<string, WeakRef<NamespaceFile>>();

	public constructor() {
		const store = new InMemoryStore(0x1000000, 'nsfs');
		Object.assign(store, { name: 'nsfs', type: 0x6e736673 });
		super(store);
		this.readySync();
	}

	/** The file that a namespace is, which has a number that no other namespace ever has */
	public file_of(type: NamespaceType, namespace: object): NamespaceFile {
		return this.files.getOrInsertComputed(namespace, () => {
			const is_initial = namespace === type.initial();
			const id = is_initial ? type.initial_id : this.next++;
			const ino = is_initial ? type.initial_ino : 0xf0000000n + id;
			const file = { type, namespace, id, inode: new Inode({ ino, mode: S_IFREG | 0o444, nlink: 1 }) };
			this.by_path.set(`/${ino}`, new WeakRef(file));
			return file;
		});
	}

	/** The namespace that a file is */
	public at(path: string): NamespaceFile {
		const file = this.by_path.get(path)?.deref();
		if (!file) throw withErrno('ENOENT');
		return file;
	}
}

export const nsfs = new NamespaceFS();

/** What a file is for if that is a mount namespace, or fail with `EINVAL` */
function mounts_at(path: string): NamespaceFile & { namespace: MountNamespace } {
	const file = nsfs.at(path);
	const { namespace } = file;
	if (!(namespace instanceof MountNamespace)) throw withErrno('EINVAL');
	return { ...file, namespace };
}

const info_of = (id: bigint, { mounts }: MountNamespace): MountNamespaceInfoFields => ({
	size: MountNamespaceInfo.size,
	nr_mounts: mounts.length,
	mnt_ns_id: id,
});

/** Open the mount namespace after or before another one, i.e. `get_sequential_mnt_ns` */
function open_adjacent({ process, command }: DeviceIoctlContext, path: string, previous: boolean): OpenedMountNamespace {
	require_capable(process!, Cap.SYS_ADMIN);
	const { id } = mounts_at(path);
	if (_IOC_SIZE(command) < MountNamespaceInfo.size) throw withErrno('ENOTTY');

	const files = [...mount_namespaces()]
		.map(namespace => nsfs.file_of(mount_namespace_type, namespace))
		.sort((first, second) => Number(first.id - second.id));
	const found = previous ? files.findLast(file => file.id < id) : files.find(file => file.id > id);
	if (!found) throw withErrno('ENOENT');

	const { context } = process!;
	const namespace = found.namespace as MountNamespace;
	const handle = open_namespace(context, namespace_handle(context, mount_namespace_type, namespace), O_RDONLY);
	return { fd: fd_install(process!, handle, true), info: info_of(found.id, namespace) };
}

const nsfs_ops: FileOperations<object> = {
	ioctl: {
		[NamespaceIoctl.GetType]: (_, { path }) => nsfs.at(path).type.flag,
		[NamespaceIoctl.GetId]: (_, { path }) => ({ id: nsfs.at(path).id }),
		[NamespaceIoctl.GetMountNamespaceId]: (_, { path }) => ({ id: mounts_at(path).id }),
		[NamespaceIoctl.GetMountInfo]({ command }, { path }) {
			const { id, namespace } = mounts_at(path);
			if (_IOC_SIZE(command) < MountNamespaceInfo.size) throw withErrno('ENOTTY');
			return info_of(id, namespace);
		},
		[NamespaceIoctl.GetNextMounts]: (context, { path }) => open_adjacent(context, path, false),
		[NamespaceIoctl.GetPreviousMounts]: (context, { path }) => open_adjacent(context, path, true),
	},
};

/** What `/proc/<pid>/ns/<name>` links to, i.e. `ns_get_name` */
export function namespace_name(type: NamespaceType, namespace: object): string {
	return `${type.name}:[${nsfs.file_of(type, namespace).inode.ino}]`;
}

/** The file that a link in `/proc/<pid>/ns` is to, which has to be opened with {@link open_namespace}, i.e. `ns_get_path` */
export function namespace_handle($: FSContext, type: NamespaceType, namespace: object): Handle {
	const { inode } = nsfs.file_of(type, namespace);
	const path = `/${inode.ino}`;
	return new Handle($, namespace_name(type, namespace), path, O_RDONLY, new VNode(nsfs, path, inode));
}

export function open_namespace($: FSContext, { path, internalPath }: Handle, flags: number): DeviceHandle {
	if (flags & (O_WRONLY | O_RDWR)) throw withErrno('EPERM');
	const { namespace, inode } = nsfs.at(internalPath);
	const file = new OpenDeviceFile(nsfs_ops, internalPath, inode, { major: 0, minor: 0 }, flags);
	file.private_data = namespace;
	void file.open();
	return new DeviceHandle($, path, internalPath, flags, cacheOf(nsfs).ref(internalPath, inode), file);
}

/** The namespace that an open file is, if it is one */
export function namespace_of_file(handle: Handle): NamespaceFile | undefined {
	if (handle instanceof DeviceHandle && handle.file.ops === nsfs_ops) return nsfs.at(handle.internalPath);
}
