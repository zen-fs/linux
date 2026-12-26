// SPDX-License-Identifier: LGPL-3.0-or-later
/// <reference types="w3c-web-hid" preserve="true" />
import {
	HID_GLOBAL_ITEM_TAG_LOGICAL_MAXIMUM,
	HID_GLOBAL_ITEM_TAG_LOGICAL_MINIMUM,
	HID_GLOBAL_ITEM_TAG_PHYSICAL_MAXIMUM,
	HID_GLOBAL_ITEM_TAG_PHYSICAL_MINIMUM,
	HID_GLOBAL_ITEM_TAG_REPORT_COUNT,
	HID_GLOBAL_ITEM_TAG_REPORT_ID,
	HID_GLOBAL_ITEM_TAG_REPORT_SIZE,
	HID_GLOBAL_ITEM_TAG_UNIT,
	HID_GLOBAL_ITEM_TAG_UNIT_EXPONENT,
	HID_GLOBAL_ITEM_TAG_USAGE_PAGE,
	HID_ITEM_TYPE_GLOBAL,
	HID_ITEM_TYPE_LOCAL,
	HID_ITEM_TYPE_MAIN,
	HID_LOCAL_ITEM_TAG_USAGE,
	HID_LOCAL_ITEM_TAG_USAGE_MAXIMUM,
	HID_LOCAL_ITEM_TAG_USAGE_MINIMUM,
	HID_MAIN_ITEM_BUFFERED_BYTE,
	HID_MAIN_ITEM_CONSTANT,
	HID_MAIN_ITEM_NO_PREFERRED,
	HID_MAIN_ITEM_NONLINEAR,
	HID_MAIN_ITEM_NULL_STATE,
	HID_MAIN_ITEM_RELATIVE,
	HID_MAIN_ITEM_TAG_BEGIN_COLLECTION,
	HID_MAIN_ITEM_TAG_END_COLLECTION,
	HID_MAIN_ITEM_TAG_FEATURE,
	HID_MAIN_ITEM_TAG_INPUT,
	HID_MAIN_ITEM_TAG_OUTPUT,
	HID_MAIN_ITEM_VARIABLE,
	HID_MAIN_ITEM_VOLATILE,
	HID_MAIN_ITEM_WRAP,
} from './parser.js';

const unit_systems = {
	none: 0,
	'si-linear': 1,
	'si-rotation': 2,
	'english-linear': 3,
	'english-rotation': 4,
	reserved: 5,
	'vendor-defined': 15,
} satisfies Record<HIDUnitSystem, number>;

const report_kinds = [
	['inputReports', HID_MAIN_ITEM_TAG_INPUT],
	['outputReports', HID_MAIN_ITEM_TAG_OUTPUT],
	['featureReports', HID_MAIN_ITEM_TAG_FEATURE],
] as const;

function unit_of(item: HIDReportItem): number {
	const nibbles = [
		unit_systems[item.unitSystem ?? 'none'],
		item.unitFactorLengthExponent,
		item.unitFactorMassExponent,
		item.unitFactorTimeExponent,
		item.unitFactorTemperatureExponent,
		item.unitFactorCurrentExponent,
		item.unitFactorLuminousIntensityExponent,
	];

	return nibbles.reduce<number>((unit, nibble = 0, index) => unit | ((nibble & 0xf) << (index * 4)), 0) >>> 0;
}

function flags_of(item: HIDReportItem): number {
	return (
		(item.isConstant ? HID_MAIN_ITEM_CONSTANT : 0) |
		(item.isArray ? 0 : HID_MAIN_ITEM_VARIABLE) |
		((item.isAbsolute ?? true) ? 0 : HID_MAIN_ITEM_RELATIVE) |
		(item.wrap ? HID_MAIN_ITEM_WRAP : 0) |
		((item.isLinear ?? true) ? 0 : HID_MAIN_ITEM_NONLINEAR) |
		((item.hasPreferredState ?? true) ? 0 : HID_MAIN_ITEM_NO_PREFERRED) |
		(item.hasNull ? HID_MAIN_ITEM_NULL_STATE : 0) |
		(item.isVolatile ? HID_MAIN_ITEM_VOLATILE : 0) |
		(item.isBufferedBytes ? HID_MAIN_ITEM_BUFFERED_BYTE : 0)
	);
}

function unsigned_size(value: number): number {
	return value > 0xffff ? 4 : value > 0xff ? 2 : 1;
}

function signed_size(value: number): number {
	return value >= -0x80 && value <= 0x7f ? 1 : value >= -0x8000 && value <= 0x7fff ? 2 : 4;
}

/**
 * The size for a maximum. Browsers sign extend these, even though one above a positive minimum is unsigned.
 * How big the field is says how big such a maximum was.
 */
function maximum_size(minimum: number, maximum: number, report_size: number): number {
	const size = signed_size(maximum);
	return minimum < 0 || maximum >= 0 ? size : Math.max(size, report_size > 16 ? 4 : report_size > 8 ? 2 : 1);
}

/** Find where `run` is in `items` */
function find_run(items: readonly string[], run: readonly string[], from: number): number {
	for (let start = from; start + run.length <= items.length; start++) {
		if (run.every((item, index) => item == items[start + index])) return start;
	}
	return -1;
}

class DescriptorBuilder {
	public readonly bytes: number[] = [];

	/** The bytes of the last global item with each tag */
	protected readonly globals = new Map<number, string>();

	protected item(type: number, tag: number, value?: number, size: number = 0): void {
		this.bytes.push((tag << 4) | (type << 2) | (size == 4 ? 3 : size));
		for (let i = 0; i < size; i++) this.bytes.push((value! >> (i * 8)) & 0xff);
	}

	protected global(tag: number, value: number, size: number): void {
		const key = `${value} ${size}`;
		if (this.globals.get(tag) == key) return;
		this.globals.set(tag, key);
		this.item(HID_ITEM_TYPE_GLOBAL, tag, value, size);
	}

	protected usages(usages: readonly [tag: number, usage: number][]): void {
		if (!usages.length) return;

		const page = usages[0][1] >>> 16;
		const extended = usages.some(([, usage]) => usage >>> 16 != page);
		if (!extended) this.global(HID_GLOBAL_ITEM_TAG_USAGE_PAGE, page, unsigned_size(page));

		for (const [tag, usage] of usages) {
			const value = extended ? usage : usage & 0xffff;
			this.item(HID_ITEM_TYPE_LOCAL, tag, value, extended ? 4 : unsigned_size(value));
		}
	}

	protected field(tag: number, report_id: number, item: HIDReportItem): void {
		const { logicalMinimum = 0, logicalMaximum = 0, physicalMinimum = 0, physicalMaximum = 0, reportSize = 0, reportCount = 0 } = item;

		if (report_id) this.global(HID_GLOBAL_ITEM_TAG_REPORT_ID, report_id, 1);
		this.global(HID_GLOBAL_ITEM_TAG_LOGICAL_MINIMUM, logicalMinimum, signed_size(logicalMinimum));
		this.global(HID_GLOBAL_ITEM_TAG_LOGICAL_MAXIMUM, logicalMaximum, maximum_size(logicalMinimum, logicalMaximum, reportSize));
		this.global(HID_GLOBAL_ITEM_TAG_PHYSICAL_MINIMUM, physicalMinimum, signed_size(physicalMinimum));
		this.global(HID_GLOBAL_ITEM_TAG_PHYSICAL_MAXIMUM, physicalMaximum, maximum_size(physicalMinimum, physicalMaximum, reportSize));
		this.global(HID_GLOBAL_ITEM_TAG_UNIT_EXPONENT, (item.unitExponent ?? 0) & 0xf, 1);
		const unit = unit_of(item);
		this.global(HID_GLOBAL_ITEM_TAG_UNIT, unit, unsigned_size(unit));
		this.global(HID_GLOBAL_ITEM_TAG_REPORT_SIZE, reportSize, unsigned_size(reportSize));
		this.global(HID_GLOBAL_ITEM_TAG_REPORT_COUNT, reportCount, unsigned_size(reportCount));

		const usages = (item.usages ?? []).map((usage): [number, number] => [HID_LOCAL_ITEM_TAG_USAGE, usage]);
		if (item.isRange) {
			usages.push([HID_LOCAL_ITEM_TAG_USAGE_MINIMUM, item.usageMinimum ?? 0], [HID_LOCAL_ITEM_TAG_USAGE_MAXIMUM, item.usageMaximum ?? 0]);
		}
		this.usages(usages);

		const flags = flags_of(item);
		this.item(HID_ITEM_TYPE_MAIN, tag, flags, unsigned_size(flags));
	}

	/**
	 * A collection lists the items of its children along with its own, in order,
	 * so what is left after finding each child's run of items is the collection's own.
	 */
	public collection(collection: HIDCollectionInfo): void {
		const { usagePage = 0, usage = 0, type = 0, children = [] } = collection;

		this.usages([[HID_LOCAL_ITEM_TAG_USAGE, ((usagePage << 16) | usage) >>> 0]]);
		this.item(HID_ITEM_TYPE_MAIN, HID_MAIN_ITEM_TAG_BEGIN_COLLECTION, type, 1);

		const reports = report_kinds.flatMap(([kind, tag]) =>
			(collection[kind] ?? []).map(({ reportId = 0, items = [] }) => ({
				kind,
				id: reportId,
				keys: items.map(item => JSON.stringify(item)),
				position: 0,
				add_until(end: number, builder: DescriptorBuilder) {
					for (const item of items.slice(this.position, end)) builder.field(tag, reportId, item);
				},
			}))
		);

		for (const child of children) {
			for (const report of reports) {
				const nested = child[report.kind]?.find(({ reportId = 0 }) => reportId == report.id)?.items;
				if (!nested?.length) continue;

				const run = nested.map(item => JSON.stringify(item));
				const start = find_run(report.keys, run, report.position);
				if (start < 0) continue;

				report.add_until(start, this);
				report.position = start + run.length;
			}

			this.collection(child);
		}

		for (const report of reports) report.add_until(report.keys.length, this);

		this.item(HID_ITEM_TYPE_MAIN, HID_MAIN_ITEM_TAG_END_COLLECTION);
	}
}

/**
 * Make a report descriptor that describes the same reports and collections as WebHID does.
 * It is equivalent to the device's own, not a copy of it.
 */
export function build_report_descriptor(collections: readonly HIDCollectionInfo[]): Uint8Array {
	const builder = new DescriptorBuilder();
	for (const collection of collections) builder.collection(collection);
	return new Uint8Array(builder.bytes);
}
