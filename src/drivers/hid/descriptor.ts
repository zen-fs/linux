// SPDX-License-Identifier: LGPL-3.0-or-later
/// <reference types="w3c-web-hid" preserve="true" />
import { HidGlobalTag, HidItemType, HidLocalTag, HidMainFlag, HidMainTag } from './parser.js';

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
	['inputReports', HidMainTag.Input],
	['outputReports', HidMainTag.Output],
	['featureReports', HidMainTag.Feature],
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
		(item.isConstant ? HidMainFlag.Constant : 0) |
		(item.isArray ? 0 : HidMainFlag.Variable) |
		((item.isAbsolute ?? true) ? 0 : HidMainFlag.Relative) |
		(item.wrap ? HidMainFlag.Wrap : 0) |
		((item.isLinear ?? true) ? 0 : HidMainFlag.NonLinear) |
		((item.hasPreferredState ?? true) ? 0 : HidMainFlag.NoPreferred) |
		(item.hasNull ? HidMainFlag.NullState : 0) |
		(item.isVolatile ? HidMainFlag.Volatile : 0) |
		(item.isBufferedBytes ? HidMainFlag.BufferedByte : 0)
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
		this.item(HidItemType.Global, tag, value, size);
	}

	protected usages(usages: readonly [tag: number, usage: number][]): void {
		if (!usages.length) return;

		const page = usages[0][1] >>> 16;
		const extended = usages.some(([, usage]) => usage >>> 16 != page);
		if (!extended) this.global(HidGlobalTag.UsagePage, page, unsigned_size(page));

		for (const [tag, usage] of usages) {
			const value = extended ? usage : usage & 0xffff;
			this.item(HidItemType.Local, tag, value, extended ? 4 : unsigned_size(value));
		}
	}

	protected field(tag: number, report_id: number, item: HIDReportItem): void {
		const { logicalMinimum = 0, logicalMaximum = 0, physicalMinimum = 0, physicalMaximum = 0, reportSize = 0, reportCount = 0 } = item;

		if (report_id) this.global(HidGlobalTag.ReportId, report_id, 1);
		this.global(HidGlobalTag.LogicalMinimum, logicalMinimum, signed_size(logicalMinimum));
		this.global(HidGlobalTag.LogicalMaximum, logicalMaximum, maximum_size(logicalMinimum, logicalMaximum, reportSize));
		this.global(HidGlobalTag.PhysicalMinimum, physicalMinimum, signed_size(physicalMinimum));
		this.global(HidGlobalTag.PhysicalMaximum, physicalMaximum, maximum_size(physicalMinimum, physicalMaximum, reportSize));
		this.global(HidGlobalTag.UnitExponent, (item.unitExponent ?? 0) & 0xf, 1);
		const unit = unit_of(item);
		this.global(HidGlobalTag.Unit, unit, unsigned_size(unit));
		this.global(HidGlobalTag.ReportSize, reportSize, unsigned_size(reportSize));
		this.global(HidGlobalTag.ReportCount, reportCount, unsigned_size(reportCount));

		const usages = (item.usages ?? []).map((usage): [number, number] => [HidLocalTag.Usage, usage]);
		if (item.isRange) {
			usages.push([HidLocalTag.UsageMinimum, item.usageMinimum ?? 0], [HidLocalTag.UsageMaximum, item.usageMaximum ?? 0]);
		}
		this.usages(usages);

		const flags = flags_of(item);
		this.item(HidItemType.Main, tag, flags, unsigned_size(flags));
	}

	/**
	 * A collection lists the items of its children along with its own, in order,
	 * so what is left after finding each child's run of items is the collection's own.
	 */
	public collection(collection: HIDCollectionInfo): void {
		const { usagePage = 0, usage = 0, type = 0, children = [] } = collection;

		this.usages([[HidLocalTag.Usage, ((usagePage << 16) | usage) >>> 0]]);
		this.item(HidItemType.Main, HidMainTag.BeginCollection, type, 1);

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

		this.item(HidItemType.Main, HidMainTag.EndCollection);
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
