// SPDX-License-Identifier: LGPL-3.0-or-later
import type { HidReportType } from '@zenfs/linux/uapi/hidraw';
import { HID_FEATURE_REPORT, HID_INPUT_REPORT, HID_OUTPUT_REPORT } from '@zenfs/linux/uapi/hidraw';
import { withErrno } from 'kerium';

/** The type of an item in a report descriptor, i.e. `HID_ITEM_TYPE_*` */
export const HID_ITEM_TYPE_MAIN = 0,
	HID_ITEM_TYPE_GLOBAL = 1,
	HID_ITEM_TYPE_LOCAL = 2,
	HID_ITEM_TYPE_RESERVED = 3;

const HID_ITEM_TAG_LONG = 15;

export const HID_MAIN_ITEM_TAG_INPUT = 8,
	HID_MAIN_ITEM_TAG_OUTPUT = 9,
	HID_MAIN_ITEM_TAG_BEGIN_COLLECTION = 10,
	HID_MAIN_ITEM_TAG_FEATURE = 11,
	HID_MAIN_ITEM_TAG_END_COLLECTION = 12;

/** The flags of an input, output or feature item */
export const HID_MAIN_ITEM_CONSTANT = 0x001,
	HID_MAIN_ITEM_VARIABLE = 0x002,
	HID_MAIN_ITEM_RELATIVE = 0x004,
	HID_MAIN_ITEM_WRAP = 0x008,
	HID_MAIN_ITEM_NONLINEAR = 0x010,
	HID_MAIN_ITEM_NO_PREFERRED = 0x020,
	HID_MAIN_ITEM_NULL_STATE = 0x040,
	HID_MAIN_ITEM_VOLATILE = 0x080,
	HID_MAIN_ITEM_BUFFERED_BYTE = 0x100;

export const HID_COLLECTION_PHYSICAL = 0,
	HID_COLLECTION_APPLICATION = 1,
	HID_COLLECTION_LOGICAL = 2;

export const HID_GLOBAL_ITEM_TAG_USAGE_PAGE = 0,
	HID_GLOBAL_ITEM_TAG_LOGICAL_MINIMUM = 1,
	HID_GLOBAL_ITEM_TAG_LOGICAL_MAXIMUM = 2,
	HID_GLOBAL_ITEM_TAG_PHYSICAL_MINIMUM = 3,
	HID_GLOBAL_ITEM_TAG_PHYSICAL_MAXIMUM = 4,
	HID_GLOBAL_ITEM_TAG_UNIT_EXPONENT = 5,
	HID_GLOBAL_ITEM_TAG_UNIT = 6,
	HID_GLOBAL_ITEM_TAG_REPORT_SIZE = 7,
	HID_GLOBAL_ITEM_TAG_REPORT_ID = 8,
	HID_GLOBAL_ITEM_TAG_REPORT_COUNT = 9,
	HID_GLOBAL_ITEM_TAG_PUSH = 10,
	HID_GLOBAL_ITEM_TAG_POP = 11;

export const HID_LOCAL_ITEM_TAG_USAGE = 0,
	HID_LOCAL_ITEM_TAG_USAGE_MINIMUM = 1,
	HID_LOCAL_ITEM_TAG_USAGE_MAXIMUM = 2,
	HID_LOCAL_ITEM_TAG_DELIMITER = 10;

const HID_MAX_USAGES = 12288,
	HID_MAX_IDS = 256,
	HID_MAX_FIELDS = 256,
	HID_GLOBAL_STACK_SIZE = 4;

/** The largest report including its number, in bytes */
export const HID_MAX_BUFFER_SIZE = 16384;

/** `struct hid_item`, for a short item */
export interface HidItem {
	type: number;
	tag: number;
	/** How many bytes `data` took */
	size: number;
	data: number;
	signed_data: number;
}

/** `struct hid_collection` */
export interface HidCollection {
	type: number;
	/** The usage page is in the upper 16 bits */
	usage: number;
	level: number;
	/** The index of the collection this is in, or -1 */
	parent: number;
}

/** `struct hid_usage` */
export interface HidUsage {
	/** The usage page is in the upper 16 bits */
	hid: number;
	collection_index: number;
}

/** `struct hid_global` */
interface HidGlobal {
	usage_page: number;
	logical_minimum: number;
	logical_maximum: number;
	physical_minimum: number;
	physical_maximum: number;
	unit_exponent: number;
	unit: number;
	report_id: number;
	/** In bits */
	report_size: number;
	report_count: number;
}

/** `struct hid_field` */
export interface HidField extends Omit<HidGlobal, 'usage_page' | 'report_id'> {
	/** The usages of the collections this is in, by type */
	physical: number;
	logical: number;
	application: number;
	usage: HidUsage[];
	/** `HID_MAIN_ITEM_*` */
	flags: number;
	/** Where the field starts in the report, in bits */
	report_offset: number;
}

/** `struct hid_report` */
export interface HidReport {
	id: number;
	type: HidReportType;
	application: number;
	/** In the order they are in the report, without padding */
	fields: HidField[];
	/** In bits, without the report number */
	size: number;
}

/** `struct hid_report_enum`, every report of one type */
export interface HidReportEnum {
	/** Whether reports start with their number */
	numbered: boolean;
	reports: Map<number, HidReport>;
}

/** Everything a report descriptor describes */
export interface HidParsedReports {
	collections: HidCollection[];
	/** By report type */
	report_enum: Record<HidReportType, HidReportEnum>;
}

/** @returns nothing when the descriptor ends before the item does, or it is a long item */
export function fetch_item(descriptor: Uint8Array, offset: number): HidItem | undefined {
	if (offset >= descriptor.byteLength) return;

	const prefix = descriptor[offset];
	const tag = prefix >> 4;
	const size = (1 << (prefix & 3)) >> 1;
	if (tag == HID_ITEM_TAG_LONG || offset + 1 + size > descriptor.byteLength) return;

	let data = 0;
	for (let i = 0; i < size; i++) data |= descriptor[offset + 1 + i] << (i * 8);

	const unused = 32 - size * 8;
	return { type: (prefix >> 2) & 3, tag, size, data: data >>> 0, signed_data: size ? (data << unused) >> unused : 0 };
}

/** A usage that has been declared for the next main item */
interface LocalUsage extends HidUsage {
	/** How many bytes the item it is from had */
	size: number;
}

/** `struct hid_parser` */
export class HidParser implements HidParsedReports {
	public readonly collections: HidCollection[] = [];

	public readonly report_enum: Record<HidReportType, HidReportEnum> = {
		[HID_INPUT_REPORT]: { numbered: false, reports: new Map() },
		[HID_OUTPUT_REPORT]: { numbered: false, reports: new Map() },
		[HID_FEATURE_REPORT]: { numbered: false, reports: new Map() },
	};

	/** Indices of the collections that are open */
	protected readonly collection_stack: number[] = [];

	protected global: HidGlobal = {
		usage_page: 0,
		logical_minimum: 0,
		logical_maximum: 0,
		physical_minimum: 0,
		physical_maximum: 0,
		unit_exponent: 0,
		unit: 0,
		report_id: 0,
		report_size: 0,
		report_count: 0,
	};

	protected readonly global_stack: HidGlobal[] = [];

	protected usages: LocalUsage[] = [];
	protected usage_minimum: number = 0;
	protected delimiter_depth: number = 0;
	protected delimiter_branch: number = 0;

	/** @throws EINVAL when the item doesn't make sense */
	public item(item: HidItem): void {
		switch (item.type) {
			case HID_ITEM_TYPE_MAIN:
				this.concatenate_last_usage_page();
				this.main_item(item);
				this.usages = [];
				this.usage_minimum = this.delimiter_depth = this.delimiter_branch = 0;
				break;
			case HID_ITEM_TYPE_GLOBAL:
				this.global_item(item);
				break;
			case HID_ITEM_TYPE_LOCAL:
				this.local_item(item);
				break;
		}
	}

	/** @throws EINVAL when a collection or delimiter was left open */
	public finish(): void {
		if (this.collection_stack.length) throw withErrno('EINVAL', 'unbalanced collection at end of report description');
		if (this.delimiter_depth) throw withErrno('EINVAL', 'unbalanced delimiter at end of report description');
	}

	protected complete_usage(usage: LocalUsage): void {
		usage.hid = ((this.global.usage_page << 16) | (usage.hid & 0xffff)) >>> 0;
	}

	/** Usages belong to the last usage page before the main item, even if it comes after them */
	protected concatenate_last_usage_page(): void {
		for (const usage of this.usages.toReversed()) {
			if (usage.size > 2) continue;
			if (usage.hid >>> 16 == this.global.usage_page) break;
			this.complete_usage(usage);
		}
	}

	protected add_usage(hid: number, size: number): void {
		if (this.usages.length >= HID_MAX_USAGES) throw withErrno('EINVAL', 'usage index exceeded');
		const usage = { hid, size, collection_index: this.collection_stack.at(-1) ?? 0 };
		if (size <= 2) this.complete_usage(usage);
		this.usages.push(usage);
	}

	/** The usage of the innermost open collection of a type */
	protected lookup_collection(type: number): number {
		const index = this.collection_stack.findLast(index => this.collections[index].type == type);
		return index === undefined ? 0 : this.collections[index].usage;
	}

	protected register_report(type: HidReportType, id: number, application: number): HidReport {
		const report_enum = this.report_enum[type];
		let report = report_enum.reports.get(id);
		if (report) return report;

		if (id) report_enum.numbered = true;
		report = { id, type, application, fields: [], size: 0 };
		report_enum.reports.set(id, report);
		return report;
	}

	protected add_field(type: HidReportType, flags: number): void {
		const { usage_page: _, report_id, ...values } = this.global;
		const application = this.lookup_collection(HID_COLLECTION_APPLICATION);
		const report = this.register_report(type, report_id, application);

		const { logical_minimum, logical_maximum } = values;
		if (logical_minimum < 0 ? logical_maximum < logical_minimum : logical_maximum >>> 0 < logical_minimum)
			throw withErrno('EINVAL', `logical range invalid ${logical_minimum} ${logical_maximum}`);

		const report_offset = report.size;
		report.size += values.report_size * values.report_count;
		if (report.size > (HID_MAX_BUFFER_SIZE - 1) * 8) throw withErrno('EINVAL', 'report is too long');

		if (!this.usages.length || report.fields.length == HID_MAX_FIELDS) return;

		report.fields.push({
			...values,
			physical: this.lookup_collection(HID_COLLECTION_PHYSICAL),
			logical: this.lookup_collection(HID_COLLECTION_LOGICAL),
			application,
			flags,
			report_offset,
			usage: Array.from({ length: Math.max(this.usages.length, values.report_count) }, (_, index) => {
				const { hid, collection_index } = this.usages[index] ?? this.usages.at(-1);
				return { hid, collection_index };
			}),
		});
	}

	protected main_item({ tag, data }: HidItem): void {
		switch (tag) {
			case HID_MAIN_ITEM_TAG_BEGIN_COLLECTION:
				this.collections.push({
					type: data & 0xff,
					usage: this.usages[0]?.hid ?? 0,
					level: this.collection_stack.length,
					parent: this.collection_stack.at(-1) ?? -1,
				});
				this.collection_stack.push(this.collections.length - 1);
				break;
			case HID_MAIN_ITEM_TAG_END_COLLECTION:
				if (this.collection_stack.pop() === undefined) throw withErrno('EINVAL', 'collection stack underflow');
				break;
			case HID_MAIN_ITEM_TAG_INPUT:
				this.add_field(HID_INPUT_REPORT, data);
				break;
			case HID_MAIN_ITEM_TAG_OUTPUT:
				this.add_field(HID_OUTPUT_REPORT, data);
				break;
			case HID_MAIN_ITEM_TAG_FEATURE:
				this.add_field(HID_FEATURE_REPORT, data);
				break;
		}
	}

	protected global_item({ tag, data, signed_data }: HidItem): void {
		const { global } = this;

		switch (tag) {
			case HID_GLOBAL_ITEM_TAG_PUSH:
				if (this.global_stack.length == HID_GLOBAL_STACK_SIZE) throw withErrno('EINVAL', 'global environment stack overflow');
				this.global_stack.push({ ...global });
				break;
			case HID_GLOBAL_ITEM_TAG_POP: {
				const popped = this.global_stack.pop();
				if (!popped) throw withErrno('EINVAL', 'global environment stack underflow');
				this.global = popped;
				break;
			}
			case HID_GLOBAL_ITEM_TAG_USAGE_PAGE:
				global.usage_page = data & 0xffff;
				break;
			case HID_GLOBAL_ITEM_TAG_LOGICAL_MINIMUM:
				global.logical_minimum = signed_data;
				break;
			case HID_GLOBAL_ITEM_TAG_LOGICAL_MAXIMUM:
				global.logical_maximum = global.logical_minimum < 0 ? signed_data : data | 0;
				break;
			case HID_GLOBAL_ITEM_TAG_PHYSICAL_MINIMUM:
				global.physical_minimum = signed_data;
				break;
			case HID_GLOBAL_ITEM_TAG_PHYSICAL_MAXIMUM:
				global.physical_maximum = global.physical_minimum < 0 ? signed_data : data | 0;
				break;
			case HID_GLOBAL_ITEM_TAG_UNIT_EXPONENT:
				// Many devices give this as a nibble
				global.unit_exponent = signed_data & ~0xf ? signed_data : (signed_data << 28) >> 28;
				break;
			case HID_GLOBAL_ITEM_TAG_UNIT:
				global.unit = data;
				break;
			case HID_GLOBAL_ITEM_TAG_REPORT_SIZE:
				if (data > 256) throw withErrno('EINVAL', `invalid report_size ${data}`);
				global.report_size = data;
				break;
			case HID_GLOBAL_ITEM_TAG_REPORT_COUNT:
				if (data > HID_MAX_USAGES) throw withErrno('EINVAL', `invalid report_count ${data}`);
				global.report_count = data;
				break;
			case HID_GLOBAL_ITEM_TAG_REPORT_ID:
				if (!data || data >= HID_MAX_IDS) throw withErrno('EINVAL', `report_id ${data} is invalid`);
				global.report_id = data;
				break;
			default:
				throw withErrno('EINVAL', `unknown global tag 0x${tag.toString(16)}`);
		}
	}

	protected local_item({ tag, data, size }: HidItem): void {
		if (tag == HID_LOCAL_ITEM_TAG_DELIMITER) {
			if (data ? this.delimiter_depth : !this.delimiter_depth) throw withErrno('EINVAL', data ? 'nested delimiters' : 'bogus close delimiter');
			this.delimiter_depth = data ? 1 : 0;
			if (data) this.delimiter_branch++;
			return;
		}

		// Alternative usages are ignored
		if (this.delimiter_branch > 1) return;

		switch (tag) {
			case HID_LOCAL_ITEM_TAG_USAGE:
				this.add_usage(data, size);
				break;
			case HID_LOCAL_ITEM_TAG_USAGE_MINIMUM:
				this.usage_minimum = data;
				break;
			case HID_LOCAL_ITEM_TAG_USAGE_MAXIMUM: {
				const last = Math.min(data, this.usage_minimum + HID_MAX_USAGES - this.usages.length - 1);
				for (let usage = this.usage_minimum; usage <= last; usage++) this.add_usage(usage, size);
				break;
			}
		}
	}
}

/**
 * Work out what a report descriptor describes, i.e. `hid_parse_collections`.
 * @throws EINVAL when it is malformed
 */
export function parse_report_descriptor(descriptor: Uint8Array): HidParsedReports {
	if (!descriptor.byteLength) throw withErrno('EINVAL', 'rejecting 0-sized report descriptor');

	const parser = new HidParser();

	for (let offset = 0; offset < descriptor.byteLength;) {
		const item = fetch_item(descriptor, offset);
		if (!item) throw withErrno('EINVAL', `item fetching failed at offset ${offset}/${descriptor.byteLength}`);
		parser.item(item);
		offset += 1 + item.size;
	}

	parser.finish();
	const { collections, report_enum } = parser;
	return { collections, report_enum };
}
