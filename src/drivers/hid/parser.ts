// SPDX-License-Identifier: LGPL-3.0-or-later
import { HidReportType } from '@zenfs/linux/uapi/hidraw';
import { withErrno } from 'kerium';

/** The usage pages that decide what kind of device something is */
export enum HidUsagePage {
	Undefined = 0x0000,
	GenericDesktop = 0x0001,
	Sensor = 0x0020,
	Microsoft = 0xff00,
	Google = 0xffd1,
}

/** Item types */
export enum HidItemType {
	Main = 0,
	Global = 1,
	Local = 2,
	Reserved = 3,
}

const HID_ITEM_TAG_LONG = 15;

/** Tags of main items */
export enum HidMainTag {
	Input = 8,
	Output = 9,
	BeginCollection = 10,
	Feature = 11,
	EndCollection = 12,
}

/** Flags of input, output and feature items */
export enum HidMainFlag {
	Constant = 0x001,
	Variable = 0x002,
	Relative = 0x004,
	Wrap = 0x008,
	NonLinear = 0x010,
	NoPreferred = 0x020,
	NullState = 0x040,
	Volatile = 0x080,
	BufferedByte = 0x100,
}

/** Collection types */
export enum HidCollectionType {
	Physical = 0,
	Application = 1,
	Logical = 2,
}

/** Tags of global items */
export enum HidGlobalTag {
	UsagePage = 0,
	LogicalMinimum = 1,
	LogicalMaximum = 2,
	PhysicalMinimum = 3,
	PhysicalMaximum = 4,
	UnitExponent = 5,
	Unit = 6,
	ReportSize = 7,
	ReportId = 8,
	ReportCount = 9,
	Push = 10,
	Pop = 11,
}

/** Tags of local items */
export enum HidLocalTag {
	Usage = 0,
	UsageMinimum = 1,
	UsageMaximum = 2,
	Delimiter = 10,
}

const HID_MAX_USAGES = 12288,
	HID_MAX_IDS = 256,
	HID_MAX_FIELDS = 256,
	HID_GLOBAL_STACK_SIZE = 4;

/** The largest report including its number, in bytes */
export const HID_MAX_BUFFER_SIZE = 16384;

/** `struct hid_item`, for a short item */
export interface HidItem {
	type: HidItemType;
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
	usage_page: HidUsagePage;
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
	/** Made of {@link HidMainFlag}s */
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
		[HidReportType.Input]: { numbered: false, reports: new Map() },
		[HidReportType.Output]: { numbered: false, reports: new Map() },
		[HidReportType.Feature]: { numbered: false, reports: new Map() },
	};

	/** Indices of the collections that are open */
	protected readonly collection_stack: number[] = [];

	protected global: HidGlobal = {
		usage_page: HidUsagePage.Undefined,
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
			case HidItemType.Main:
				this.concatenate_last_usage_page();
				this.main_item(item);
				this.usages = [];
				this.usage_minimum = this.delimiter_depth = this.delimiter_branch = 0;
				break;
			case HidItemType.Global:
				this.global_item(item);
				break;
			case HidItemType.Local:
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
			if (((usage.hid >>> 16) as HidUsagePage) == this.global.usage_page) break;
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
		const application = this.lookup_collection(HidCollectionType.Application);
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
			physical: this.lookup_collection(HidCollectionType.Physical),
			logical: this.lookup_collection(HidCollectionType.Logical),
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
		switch (tag as HidMainTag) {
			case HidMainTag.BeginCollection:
				this.collections.push({
					type: data & 0xff,
					usage: this.usages[0]?.hid ?? 0,
					level: this.collection_stack.length,
					parent: this.collection_stack.at(-1) ?? -1,
				});
				this.collection_stack.push(this.collections.length - 1);
				break;
			case HidMainTag.EndCollection:
				if (this.collection_stack.pop() === undefined) throw withErrno('EINVAL', 'collection stack underflow');
				break;
			case HidMainTag.Input:
				this.add_field(HidReportType.Input, data);
				break;
			case HidMainTag.Output:
				this.add_field(HidReportType.Output, data);
				break;
			case HidMainTag.Feature:
				this.add_field(HidReportType.Feature, data);
				break;
		}
	}

	protected global_item({ tag, data, signed_data }: HidItem): void {
		const { global } = this;

		switch (tag as HidGlobalTag) {
			case HidGlobalTag.Push:
				if (this.global_stack.length == HID_GLOBAL_STACK_SIZE) throw withErrno('EINVAL', 'global environment stack overflow');
				this.global_stack.push({ ...global });
				break;
			case HidGlobalTag.Pop: {
				const popped = this.global_stack.pop();
				if (!popped) throw withErrno('EINVAL', 'global environment stack underflow');
				this.global = popped;
				break;
			}
			case HidGlobalTag.UsagePage:
				global.usage_page = data & 0xffff;
				break;
			case HidGlobalTag.LogicalMinimum:
				global.logical_minimum = signed_data;
				break;
			case HidGlobalTag.LogicalMaximum:
				global.logical_maximum = global.logical_minimum < 0 ? signed_data : data | 0;
				break;
			case HidGlobalTag.PhysicalMinimum:
				global.physical_minimum = signed_data;
				break;
			case HidGlobalTag.PhysicalMaximum:
				global.physical_maximum = global.physical_minimum < 0 ? signed_data : data | 0;
				break;
			case HidGlobalTag.UnitExponent:
				// Many devices give this as a nibble
				global.unit_exponent = signed_data & ~0xf ? signed_data : (signed_data << 28) >> 28;
				break;
			case HidGlobalTag.Unit:
				global.unit = data;
				break;
			case HidGlobalTag.ReportSize:
				if (data > 256) throw withErrno('EINVAL', `invalid report_size ${data}`);
				global.report_size = data;
				break;
			case HidGlobalTag.ReportCount:
				if (data > HID_MAX_USAGES) throw withErrno('EINVAL', `invalid report_count ${data}`);
				global.report_count = data;
				break;
			case HidGlobalTag.ReportId:
				if (!data || data >= HID_MAX_IDS) throw withErrno('EINVAL', `report_id ${data} is invalid`);
				global.report_id = data;
				break;
			default:
				throw withErrno('EINVAL', `unknown global tag 0x${tag.toString(16)}`);
		}
	}

	protected local_item({ tag, data, size }: HidItem): void {
		if ((tag as HidLocalTag) == HidLocalTag.Delimiter) {
			if (data ? this.delimiter_depth : !this.delimiter_depth) throw withErrno('EINVAL', data ? 'nested delimiters' : 'bogus close delimiter');
			this.delimiter_depth = data ? 1 : 0;
			if (data) this.delimiter_branch++;
			return;
		}

		// Alternative usages are ignored
		if (this.delimiter_branch > 1) return;

		switch (tag as HidLocalTag) {
			case HidLocalTag.Usage:
				this.add_usage(data, size);
				break;
			case HidLocalTag.UsageMinimum:
				this.usage_minimum = data;
				break;
			case HidLocalTag.UsageMaximum: {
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
