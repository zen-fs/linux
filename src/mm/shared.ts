// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Mappings that several processes share, or that change the file they are of.
 *
 * Processes can't have memory in common, so each one has a copy and changes are carried over:
 * whatever is about to use the file collects them, and what is written to the file ends up in every mapping.
 * When there is more than one mapping of the same part of a file, every syscall of a process that has one does this too.
 */
import type { Handle } from '@zenfs/core/vfs/file';
import type { VNode } from '@zenfs/core/vfs/vnode';
import { fput } from '../fs/file_table.js';
import { MemFdHandle } from '../fs/memfd.js';

/** How much is compared at once */
const block_size = 4096;

const mappings = new WeakMap<VNode, Set<SharedArea>>();

/** Find what changed, one run of bytes after the other */
function* changes(current: Uint8Array, previous: Uint8Array): Generator<[start: number, end: number]> {
	let start = -1;
	for (let i = 0; i < current.byteLength; i++) {
		if (current[i] != previous[i]) {
			if (start < 0) start = i;
			continue;
		}
		if (start >= 0) yield [start, i];
		start = -1;
	}
	if (start >= 0) yield [start, current.byteLength];
}

/** The blocks that aren't the same, which this only looks for a word at a time */
function* changed_blocks(current: Uint8Array, previous: Uint8Array, start: number, end: number): Generator<number> {
	const words = new Int32Array(current.buffer, current.byteOffset, current.byteLength >> 2);
	const previous_words = new Int32Array(previous.buffer, previous.byteOffset, previous.byteLength >> 2);
	const per_block = block_size >> 2;

	for (let block = Math.floor(start / block_size); block * block_size < end; block++) {
		for (let i = block * per_block; i < (block + 1) * per_block; i++) {
			if (words[i] == previous_words[i]) continue;
			yield block * block_size;
			break;
		}
	}
}

/** A part of the memory of a process that is a shared mapping, i.e. a `struct vm_area_struct` with `VM_SHARED` */
export class SharedArea {
	/** What was in the mapping when it and the file were last the same, for the ones that can change */
	protected synced?: Uint8Array;

	/**
	 * @param owner the memory that this is a part of, which nothing changes unless it is `running`
	 * @param memory a whole number of pages
	 * @param offset where the mapping starts in the file
	 * @param file what is mapped. This takes over the reference.
	 */
	public constructor(
		protected readonly owner: { readonly running: boolean },
		public readonly memory: Uint8Array,
		public readonly file: Handle,
		public readonly offset: number,
		public writable: boolean,
		synced?: Uint8Array
	) {
		const { vnode } = file;
		flush_mappings(vnode);
		if (synced) {
			// The process could change this since it was copied, and still can
			this.synced = synced;
			this.flush();
			this.catch_up(synced);
		} else {
			if (writable) this.synced = new Uint8Array(memory.byteLength);
			this.refresh(offset, offset + memory.byteLength);
		}

		mappings.getOrInsertComputed(vnode, () => new Set()).add(this);
	}

	/** Get only what changed in the file, since the process could be changing the rest */
	protected catch_up(synced: Uint8Array): void {
		const contents = this.contents(this.offset, this.offset + this.memory.byteLength);
		for (const start of changed_blocks(contents, synced, 0, contents.byteLength)) {
			const block = contents.subarray(start, start + block_size);
			const previous = synced.slice(start, start + block_size);
			for (const [from, to] of changes(block, previous)) this.receive(block.subarray(from, to), this.offset + start + from);
		}
	}

	/** What is in a part of the file, which is zeros after its end */
	protected contents(from: number, to: number): Uint8Array {
		const { vnode } = this.file;
		const data = new Uint8Array(to - from);
		const available = Math.min(to, vnode.inode.size);
		if (available > from) vnode.readSync(data.subarray(0, available - from), from, available);
		return data;
	}

	/** A copy of what the mapping was when it was last synced, for a copy of the process */
	public get snapshot(): Uint8Array | undefined {
		return this.synced?.slice();
	}

	public allow_writing(): void {
		if (this.writable) return;
		this.writable = true;
		this.synced = this.memory.slice();
	}

	/** Exchange changes with the other mappings of the same parts of the file */
	public sync(): void {
		let first = Infinity;
		let last = 0;
		for (const area of mappings.get(this.file.vnode) ?? []) {
			if (area === this) continue;
			const start = Math.max(this.offset, area.offset);
			const end = Math.min(this.offset + this.memory.byteLength, area.offset + area.memory.byteLength);
			if (start >= end) continue;
			if (area.owner !== this.owner && area.owner.running) area.flush(start, end);
			first = Math.min(first, start);
			last = Math.max(last, end);
		}
		if (first < last) this.flush(first, last);
	}

	/** Bring changes that the process made in a part of the file to it and to the other mappings of it */
	public flush(first: number = 0, last: number = Infinity): void {
		if (!this.synced) return;

		const { vnode } = this.file;
		const length = Math.min(this.memory.byteLength, vnode.inode.size - this.offset);
		for (const start of changed_blocks(this.memory, this.synced, Math.max(0, first - this.offset), Math.min(length, last - this.offset))) {
			// The process could still be running, so this has to be looked at only once
			const block = this.memory.slice(start, Math.min(start + block_size, length));
			const previous = this.synced.subarray(start, start + block.byteLength);

			for (const [from, to] of changes(block, previous)) {
				const changed = block.subarray(from, to);
				previous.set(changed, from);
				vnode.writeSync(changed, this.offset + start + from);
				for (const area of mappings.get(vnode) ?? []) if (area !== this) area.receive(changed, this.offset + start + from);
			}
		}
	}

	/** @param position where the data is in the file */
	protected receive(data: Uint8Array, position: number): void {
		const start = position - this.offset;
		const skipped = Math.max(0, -start);
		const part = data.subarray(skipped, Math.max(skipped, this.memory.byteLength - start));
		if (!part.byteLength) return;
		this.memory.set(part, start + skipped);
		this.synced?.set(part, start + skipped);
	}

	/** Replace a part of the mapping with what is in the file */
	public refresh(start: number, end: number): void {
		const from = Math.max(start, this.offset);
		const to = Math.min(end, this.offset + this.memory.byteLength);
		if (from < to) this.receive(this.contents(from, to), from);
	}

	/** Unmap this, i.e. `vm_ops->close` */
	public close(): void {
		const { vnode } = this.file;
		try {
			// Nobody will see what changed in a file that is gone along with this
			if (vnode.refs > 1 || !(this.file instanceof MemFdHandle)) this.flush();
		} finally {
			mappings.get(vnode)?.delete(this);
			fput(this.file);
		}
	}
}

/** Bring what processes changed in their mappings to a file, which has to happen before it is used */
export function flush_mappings(vnode: VNode): void {
	for (const area of mappings.get(vnode) ?? []) area.flush();
}

/** Bring a part of a file that was changed to its mappings, i.e. what having one page cache does */
export function refresh_mappings(vnode: VNode, start: number, end: number): void {
	for (const area of mappings.get(vnode) ?? []) area.refresh(start, end);
}

/** Whether a mapping can change a file, i.e. `mapping_writably_mapped` */
export function is_writably_mapped(vnode: VNode): boolean {
	return [...(mappings.get(vnode) ?? [])].some(({ writable }) => writable);
}
