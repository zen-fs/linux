// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Buffers that frames go through on their way from a camera to a program.
 * @see `<linux>/drivers/media/common/videobuf2`
 */
import { O_NONBLOCK } from '@zenfs/core/constants';
import type { V4l2Buffer, V4l2QueuedBuffer } from '@zenfs/linux/uapi/videodev2';
import { V4l2BufferFlag, V4l2BufferType, V4l2Field, V4l2Memory, VIDEO_MAX_FRAME } from '@zenfs/linux/uapi/videodev2';
import { withErrno } from 'kerium';
import type { DeviceFile, DeviceIoctlContext, DeviceMapping } from '../../../fs/devtmpfs.js';
import { EPOLLERR, EPOLLIN } from '../../../fs/devtmpfs.js';
import { pageSize } from '../../../mm/nommu.js';
import type { WaitQueue } from '../../../wait.js';
import { interruptible, wait_event } from '../../../wait.js';

/** How many buffers there are at least, so one can be filled while a program uses another */
const min_buffers = 2;

/** Where the index of a buffer is in what `mmap` takes as the offset, i.e. `PLANE_INDEX_SHIFT` */
const index_shift = 15;

/** Who has a buffer: the program when it is `dequeued`, and the driver when it is `queued` */
export type VideoBufferState = 'dequeued' | 'queued' | 'done' | 'error';

/** What programs are told about a buffer */
export type VideoBufferInfo = Partial<Omit<V4l2Buffer, 'constructor'>>;

/** A frame that goes in a buffer */
export interface CapturedFrame {
	data: Uint8Array;
	/** Which frame this is since streaming started, which also counts the ones that were lost */
	sequence: number;
	/** When it was captured, on the monotonic clock in milliseconds */
	timestamp: number;
}

/** i.e. `struct vb2_buffer` */
export class VideoBuffer {
	public state: VideoBufferState = 'dequeued';
	public bytesused: number = 0;
	public sequence: number = 0;
	public timestamp: number = 0;

	/** The memory of the program that is the buffer, for `V4l2Memory.UserPointer` */
	public user?: { pointer: number; length: number; memory: Uint8Array };

	/** Where programs have the buffer mapped */
	protected readonly mappings = new Set<Uint8Array>();

	/** The buffer, while no program has it mapped */
	protected held?: Uint8Array;

	/** @param length the size of the buffer in bytes */
	public constructor(
		public readonly index: number,
		public readonly length: number,
		public readonly memory: V4l2Memory
	) {}

	/** What a program passes to `mmap` to get the buffer */
	public get offset(): number {
		return this.index << index_shift;
	}

	/** What is in the buffer, if anything was put there */
	public get contents(): Uint8Array | undefined {
		return this.user?.memory ?? this.mappings.values().next().value ?? this.held;
	}

	/** @returns what to call when it isn't mapped anymore */
	public map(memory: Uint8Array): () => void {
		const { contents } = this;
		if (contents) memory.set(contents.subarray(0, memory.byteLength));
		this.mappings.add(memory);
		this.held = undefined;

		return () => {
			this.mappings.delete(memory);
			if (!this.mappings.size && this.state == 'done') this.held = memory.slice();
		};
	}

	public fill({ data, sequence, timestamp }: CapturedFrame): void {
		let targets: Iterable<Uint8Array> = this.mappings;
		if (this.user) targets = [this.user.memory];
		else if (!this.mappings.size) targets = [(this.held ??= new Uint8Array(this.length))];

		for (const target of targets) target.set(data.subarray(0, target.byteLength));
		Object.assign(this, { sequence, timestamp, bytesused: data.byteLength });
	}

	/** Describe the buffer to a program, i.e. `__fill_v4l2_buffer` */
	public info(): VideoBufferInfo {
		let flags: number = V4l2BufferFlag.TimestampMonotonic;
		if (this.state == 'queued') flags |= V4l2BufferFlag.Queued;
		if (this.state == 'done' || this.state == 'error') flags |= V4l2BufferFlag.Done;
		if (this.state == 'error') flags |= V4l2BufferFlag.Error;
		if (this.mappings.size) flags |= V4l2BufferFlag.Mapped;

		const is_user = this.memory == V4l2Memory.UserPointer;
		const sec = Math.floor(this.timestamp / 1000);
		return {
			index: this.index,
			type: V4l2BufferType.VideoCapture,
			bytesused: this.bytesused,
			flags,
			field: this.bytesused ? V4l2Field.None : V4l2Field.Any,
			sec,
			usec: Math.floor((this.timestamp - sec * 1000) * 1000),
			sequence: this.sequence,
			memory: this.memory,
			m: is_user ? (this.user?.pointer ?? 0) : this.offset,
			length: is_user ? (this.user?.length ?? 0) : this.length,
		};
	}
}

/** What a driver does for a queue, i.e. `struct vb2_ops` */
export interface VideoQueueOps {
	/** @returns how big a buffer has to be in bytes */
	queue_setup(this: void): number;
	/** Start taking buffers with `next` and giving them back with `finish` */
	start_streaming(this: void): Promise<void>;
	/** This is also called when streaming is still starting, or that failed */
	stop_streaming(this: void): void;
}

/** What `read` uses the queue for, i.e. `struct vb2_fileio_data` */
interface FileIO {
	/** The buffer that is being read */
	buffer?: VideoBuffer;
	/** How much of it was read, in bytes */
	position: number;
}

/** The buffers of a capture device, i.e. `struct vb2_queue` */
export class VideoQueue {
	/** The file that allocated the buffers. Others can't use them. */
	public owner?: DeviceFile;

	public streaming: boolean = false;

	/** Set while streaming is starting. This never rejects. */
	public starting?: Promise<void>;

	/** i.e. `vb2_queue_error` */
	protected failed: boolean = false;

	protected memory?: V4l2Memory;

	protected buffers: VideoBuffer[] = [];

	/** What the driver has, in the order it was queued */
	protected queued: VideoBuffer[] = [];

	/** What is waiting to be dequeued */
	protected done: VideoBuffer[] = [];

	/** Set while something waits for a buffer */
	protected waiting: boolean = false;

	protected fileio?: FileIO;

	/** Why the last `read` or `poll` couldn't start streaming, until something is told about it */
	protected fileio_error?: Error;

	/** @param sleep woken when a buffer is done, and when streaming ends */
	public constructor(
		protected readonly ops: VideoQueueOps,
		protected readonly sleep: WaitQueue
	) {}

	/** Whether there are any buffers, i.e. `vb2_is_busy` */
	public get busy(): boolean {
		return this.buffers.length > 0;
	}

	public get length(): number {
		return this.buffers.length;
	}

	/** i.e. `vb2_queue_is_busy` */
	public is_owned_by_other(file: DeviceFile): boolean {
		return !!this.owner && this.owner !== file;
	}

	/** @throws EBUSY when the queue is being used with `read` */
	protected assert_no_fileio(): void {
		if (this.fileio) throw withErrno('EBUSY');
	}

	/** i.e. `vb2_verify_memory_type` */
	public verify_memory(memory: V4l2Memory, type: V4l2BufferType): void {
		if (memory != V4l2Memory.Mmap && memory != V4l2Memory.UserPointer) throw withErrno('EINVAL');
		this.assert_type(type);
		this.assert_no_fileio();
	}

	protected assert_type(type: V4l2BufferType): void {
		if (type != V4l2BufferType.VideoCapture) throw withErrno('EINVAL');
	}

	/**
	 * Replace all of the buffers, i.e. `vb2_core_reqbufs`.
	 * The old ones stay with whatever has them mapped.
	 * @returns how many there are now
	 */
	public request(count: number, memory: V4l2Memory): number {
		if (this.streaming) throw withErrno('EBUSY');
		this.free();
		if (!count) return 0;

		const length = this.ops.queue_setup();
		this.memory = memory;
		this.allocate(Math.min(Math.max(count, min_buffers), VIDEO_MAX_FRAME), length);
		return this.length;
	}

	/**
	 * Add buffers, i.e. `vb2_core_create_bufs`.
	 * @param length the size of each of them in bytes
	 * @returns how many were added
	 */
	public create(count: number, memory: V4l2Memory, length: number): number {
		if (this.length == VIDEO_MAX_FRAME) throw withErrno('ENOBUFS');
		if (this.busy && this.memory != memory) throw withErrno('EINVAL');
		if (length < this.ops.queue_setup()) throw withErrno('EINVAL');

		const added = Math.min(count, VIDEO_MAX_FRAME - this.length);
		this.memory = memory;
		this.allocate(added, length);
		return added;
	}

	protected allocate(count: number, length: number): void {
		const first = this.length;
		for (let i = 0; i < count; i++) this.buffers.push(new VideoBuffer(first + i, length, this.memory!));
	}

	protected free(): void {
		this.cancel();
		this.buffers = [];
		this.memory = undefined;
		this.fileio_error = undefined;
	}

	/** Stop, and take every buffer away from the driver, i.e. `__vb2_queue_cancel` */
	protected cancel(): void {
		if (this.streaming || this.starting) this.ops.stop_streaming();
		this.streaming = this.failed = false;
		this.starting = undefined;
		this.queued = [];
		this.done = [];
		for (const buffer of this.buffers) buffer.state = 'dequeued';
		this.sleep.wake_up();
	}

	/** Let go of everything, i.e. `vb2_queue_release` */
	public release(): void {
		this.fileio = undefined;
		this.free();
		this.owner = undefined;
	}

	protected find(index: number): VideoBuffer {
		const buffer = this.buffers[index];
		if (!buffer) throw withErrno('EINVAL');
		return buffer;
	}

	public query(index: number, type: V4l2BufferType): VideoBufferInfo {
		this.assert_type(type);
		return this.find(index).info();
	}

	/** Give a buffer to the driver, i.e. `vb2_qbuf` */
	public queue(request: V4l2QueuedBuffer): VideoBufferInfo {
		this.assert_no_fileio();
		const buffer = this.find(request.index);
		this.assert_type(request.type);
		if (request.memory != this.memory) throw withErrno('EINVAL');
		if (this.failed) throw withErrno('EIO');
		if (buffer.state != 'dequeued') throw withErrno('EINVAL');

		if (this.memory == V4l2Memory.UserPointer) {
			const { m: pointer = 0, data, length = data?.byteLength ?? 0 } = request;
			if (length < buffer.length) throw withErrno('EINVAL');
			if (!data || data.byteLength < length) throw withErrno('EFAULT');
			buffer.user = { pointer, length, memory: data };
		}

		this.enqueue(buffer);
		return buffer.info();
	}

	protected enqueue(buffer: VideoBuffer): void {
		Object.assign(buffer, { state: 'queued', bytesused: 0, sequence: 0, timestamp: 0 });
		this.queued.push(buffer);
	}

	/** The next buffer for the driver to fill */
	public next(): VideoBuffer | undefined {
		return this.queued[0];
	}

	/** Give a buffer back with a frame in it, i.e. `vb2_buffer_done`. This does nothing if the driver doesn't have it anymore. */
	public finish(buffer: VideoBuffer, frame: CapturedFrame): void {
		const index = this.queued.indexOf(buffer);
		if (index < 0) return;
		this.queued.splice(index, 1);
		buffer.fill(frame);
		buffer.state = 'done';
		this.done.push(buffer);
		this.sleep.wake_up();
	}

	/** The device stopped working, so nothing else will be captured */
	public error(): void {
		this.failed = true;
		this.sleep.wake_up();
	}

	/**
	 * Take the next buffer that is done, i.e. `vb2_dqbuf`.
	 * @throws EINVAL when nothing is streaming
	 */
	public dequeue(type: V4l2BufferType, { nowait, process }: DeviceIoctlContext, flags: number): VideoBufferInfo | Promise<VideoBufferInfo> {
		this.assert_no_fileio();
		this.assert_type(type);

		const info = this.take();
		if (info) return info;
		if (flags & O_NONBLOCK) throw withErrno('EAGAIN');
		if (nowait) throw withErrno('ENOTSUP');
		return this.wait_take(process);
	}

	protected async wait_take(process: DeviceIoctlContext['process']): Promise<VideoBufferInfo> {
		while (true) {
			this.waiting = true;
			try {
				await wait_event(this.sleep, () => !!this.done.length || !this.streaming || this.failed, process);
			} finally {
				this.waiting = false;
			}

			const info = this.take();
			if (info) return info;
		}
	}

	/** @returns nothing when no buffer is done yet */
	protected take(): VideoBufferInfo | undefined {
		if (this.waiting) throw withErrno('EBUSY');
		if (!this.streaming) throw withErrno('EINVAL');
		if (this.failed) throw withErrno('EIO');

		const buffer = this.done.shift();
		if (!buffer) return;
		const info = buffer.info();
		buffer.state = 'dequeued';
		return { ...info, flags: info.flags! & ~V4l2BufferFlag.Done };
	}

	/** Start capturing, i.e. `vb2_core_streamon` */
	public stream_on(type: V4l2BufferType, { nowait, process }: DeviceIoctlContext): void | Promise<void> {
		this.assert_no_fileio();
		this.assert_type(type);
		if (this.streaming) return;
		if (!this.busy) throw withErrno('EINVAL');
		if (nowait) throw withErrno('ENOTSUP');
		return this.start(process);
	}

	protected async start(process?: DeviceIoctlContext['process']): Promise<void> {
		const work = this.ops.start_streaming();
		const starting = work.catch(() => {});
		this.starting = starting;

		try {
			await interruptible(work, process);
			if (this.starting !== starting) throw withErrno('ENODEV');
			this.streaming = true;
		} catch (error) {
			if (this.starting === starting) this.ops.stop_streaming();
			throw error;
		} finally {
			if (this.starting === starting) this.starting = undefined;
		}
	}

	/** Stop capturing. Whatever was queued has to be queued again. */
	public stream_off(type: V4l2BufferType): void {
		this.assert_no_fileio();
		this.assert_type(type);
		this.cancel();
	}

	/** i.e. `vb2_mmap` */
	public mmap({ memory, offset, shared }: DeviceMapping): () => void {
		if (!shared || this.memory != V4l2Memory.Mmap) throw withErrno('EINVAL');
		this.assert_no_fileio();

		const buffer = this.find(offset >> index_shift);
		if (buffer.offset != offset) throw withErrno('EINVAL');
		if (memory.byteLength > Math.ceil(buffer.length / pageSize) * pageSize) throw withErrno('EINVAL');
		return buffer.map(memory);
	}

	/** Start streaming for `read`, i.e. `__vb2_init_fileio` */
	protected start_fileio(file: DeviceFile): void {
		if (this.streaming || this.busy) throw withErrno('EBUSY');

		const fileio: FileIO = { position: 0 };
		this.request(min_buffers, V4l2Memory.Mmap);
		this.fileio = fileio;
		this.owner = file;
		for (const buffer of this.buffers) this.enqueue(buffer);

		this.start().then(
			() => this.sleep.wake_up(),
			(error: Error) => {
				if (this.fileio !== fileio) return;
				this.release();
				this.fileio_error = error;
				this.sleep.wake_up();
			}
		);
	}

	/** Whether a read wouldn't have to wait, even if that is because it fails. This starts streaming. */
	public read_ready(file: DeviceFile): boolean {
		if (this.fileio_error || this.is_owned_by_other(file)) return true;
		if (!this.fileio && this.busy) return true;
		if (!this.fileio) this.start_fileio(file);
		return !!this.fileio?.buffer || this.done.length > 0 || this.failed;
	}

	/**
	 * Read from the oldest frame there is, i.e. `vb2_read`. Each frame has to be read to its end.
	 * @returns how many bytes were read
	 */
	public read(file: DeviceFile, into: Uint8Array): number {
		const error = this.fileio_error;
		this.fileio_error = undefined;
		if (error) throw error;

		if (this.is_owned_by_other(file)) throw withErrno('EBUSY');
		if (!this.fileio) this.start_fileio(file);
		if (this.failed) throw withErrno('EIO');

		const fileio = this.fileio!;
		const buffer = (fileio.buffer ??= this.done.shift());
		if (!buffer) throw withErrno('EAGAIN');

		const data = buffer.contents!.subarray(fileio.position, Math.min(buffer.bytesused, fileio.position + into.byteLength));
		into.set(data);
		fileio.position += data.byteLength;
		if (fileio.position < buffer.bytesused) return data.byteLength;

		fileio.buffer = undefined;
		fileio.position = 0;
		this.enqueue(buffer);
		return data.byteLength;
	}

	/** i.e. `vb2_poll`. Waiting for input without having any buffers starts streaming for `read`. */
	public poll(file: DeviceFile, events: number): number {
		if (!(events & EPOLLIN)) return 0;
		if (this.fileio_error) return EPOLLERR;
		if (!this.busy) this.start_fileio(file);
		if (this.failed) return EPOLLERR;
		if (this.fileio?.buffer || this.done.length) return EPOLLIN;
		return this.streaming || this.starting ? 0 : EPOLLERR;
	}
}
