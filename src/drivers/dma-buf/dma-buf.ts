// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/dma-buf/dma-buf.c` */
import type { FSContext } from '@zenfs/core';
import { InMemoryStore, StoreFS } from '@zenfs/core';
import { O_RDWR, S_IFREG } from '@zenfs/core/constants';
import { cacheOf } from '@zenfs/core/vfs/vcache';
import { withErrno } from 'kerium';
import type { FileOperations } from '../../fs/devtmpfs.js';
import { fd_install } from '../../fs/fcntl.js';
import { DeviceHandle, fget, OpenDeviceFile } from '../../fs/file.js';
import type { Process } from '../../process.js';

/** Memory of a device that others can use by its descriptor, i.e. `struct dma_buf` */
export class DmaBuf<Data = unknown> {
	/** The open file, once there is one */
	protected handle?: DeviceHandle;

	public constructor(
		/** What the driver that made this knows it by */
		public readonly data: Data,
		/** In bytes */
		public readonly size: number,
		/** Called when the last descriptor is closed */
		public readonly release: () => void
	) {}

	/** Make a descriptor, which are all for the same open file, i.e. `dma_buf_fd` */
	public install(process: Process, close_on_exec: boolean): number {
		const handle = this.handle?.ref() ?? (this.handle = dma_buf_fs.create_file(process.context, this));
		return fd_install(process, handle, close_on_exec);
	}
}

const dma_buf_ops: FileOperations<DmaBuf> = {
	release({ path, private_data }) {
		dma_buf_fs.unlinkSync(path);
		private_data.release();
	},
};

/** The file system that the files live on, which is never mounted. Programs seek to the end of one to find its size. */
class DmaBufFS extends StoreFS<InMemoryStore> {
	protected next = 1;

	public constructor() {
		const store = new InMemoryStore(0x1000000, 'dmabuf');
		Object.assign(store, { name: 'dmabuf' });
		super(store);
		this.readySync();
	}

	public create_file($: FSContext, buffer: DmaBuf): DeviceHandle {
		const path = '/' + this.next++;
		const inode = this.createFileSync(path, { mode: S_IFREG | 0o600, uid: 0, gid: 0 });
		inode.size = buffer.size;

		const file = new OpenDeviceFile(dma_buf_ops, path, inode, { major: 0, minor: 0 }, O_RDWR);
		file.private_data = buffer;
		void file.open();
		return new DeviceHandle($, '/dmabuf:', path, O_RDWR, cacheOf(this).ref(path, inode), file);
	}
}

const dma_buf_fs = new DmaBufFS();

/** @throws EINVAL when the descriptor is something else */
export function dma_buf_get(process: Process, fd: number): DmaBuf {
	const handle = fget(process.context, fd);
	const data: unknown = handle instanceof DeviceHandle ? handle.file.private_data : undefined;
	if (!(data instanceof DmaBuf)) throw withErrno('EINVAL');
	return data;
}
