// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Finding out what happens to files.
 * @see `<linux>/include/uapi/linux/inotify.h`
 */
import { struct, types as t } from 'memium';
import { decodeUTF8 } from 'utilium';

/** What happened, and what to watch for */
export enum Mask {
	Access = 0x1,
	Modify = 0x2,
	Attributes = 0x4,
	/** Something that could be written to was closed */
	CloseWrite = 0x8,
	CloseNoWrite = 0x10,
	Open = 0x20,
	MovedFrom = 0x40,
	MovedTo = 0x80,
	Create = 0x100,
	Delete = 0x200,
	/** The file that is watched was deleted */
	DeleteSelf = 0x400,
	MoveSelf = 0x800,

	// These are always reported
	Unmount = 0x2000,
	/** Some events are missing because there were too many */
	Overflow = 0x4000,
	/** The watch is gone */
	Ignored = 0x8000,
	Directory = 0x40000000,
}

/** Everything that can be watched for, i.e. `IN_ALL_EVENTS` */
export const all_events = 0xfff;

/** Flags that can be part of the mask given to `inotify_add_watch` */
export enum WatchFlag {
	OnlyDirectory = 0x1000000,
	NoFollow = 0x2000000,
	/** Leave out children that were deleted but are still open */
	ExcludeUnlinked = 0x4000000,
	/** Fail if there is a watch for the file already */
	OnlyCreate = 0x10000000,
	/** Add to the events of an existing watch instead of replacing them */
	Add = 0x20000000,
	OneShot = 0x80000000,
}

export enum InitFlag {
	NonBlocking = 0o4000,
	CloseOnExec = 0o2000000,
}

/** `struct inotify_event`, which has the name after it */
export class EventHeader extends struct('inotify_event', {
	/** Which watch this is for */
	wd: t.int32,
	mask: t.uint32,
	/** The same for both events of a move */
	cookie: t.uint32,
	/** The size of the name in bytes, with what pads it */
	len: t.uint32,
}) {}

export interface Event {
	wd: number;
	mask: number;
	cookie: number;
	/** What the event is about, when that is in the directory being watched */
	name: string;
}

/** Take apart what was read from an inotify descriptor */
export function read_events(bytes: Uint8Array): Event[] {
	const copy = bytes.slice();
	const events: Event[] = [];
	for (let offset = 0; offset < copy.byteLength;) {
		const { wd, mask, cookie, len } = new EventHeader(copy.buffer, offset);
		offset += EventHeader.size;
		events.push({ wd, mask, cookie, name: decodeUTF8(copy.subarray(offset, offset + len)).replace(/\0+$/, '') });
		offset += len;
	}
	return events;
}
