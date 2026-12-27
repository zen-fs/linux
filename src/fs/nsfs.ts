// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/fs/nsfs.c` */
import type { FSContext, InodeLike } from '@zenfs/core';
import { InMemoryStore, StoreFS } from '@zenfs/core';
import { O_RDONLY, O_RDWR, O_WRONLY, S_IFREG } from '@zenfs/core/constants';
import { Inode } from '@zenfs/core/internal/inode';
import { Handle } from '@zenfs/core/vfs/file';
import { cacheOf } from '@zenfs/core/vfs/vcache';
import { VNode } from '@zenfs/core/vfs/vnode';
import { NamespaceIoctl } from '@zenfs/linux/uapi/sched';
import { withErrno } from 'kerium';
import type { NamespaceType } from '../nsproxy.js';
import type { FileOperations } from './devtmpfs.js';
import { DeviceHandle, OpenDeviceFile } from './file.js';

interface NamespaceFile {
	readonly type: NamespaceType;
	readonly namespace: object;
	readonly inode: InodeLike;
}

/** The file system that namespaces are files on, which is never mounted. Nothing is stored on it. */
class NamespaceFS extends StoreFS<InMemoryStore> {
	protected next = 0xf0000000n;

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
			const ino = namespace === type.initial() ? type.initial_ino : this.next++;
			const file = { type, namespace, inode: new Inode({ ino, mode: S_IFREG | 0o444, nlink: 1 }) };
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

const nsfs_ops: FileOperations<object> = {
	ioctl: {
		[NamespaceIoctl.GetType]: (_, { path }) => nsfs.at(path).type.flag,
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
