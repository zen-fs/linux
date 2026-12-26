// SPDX-License-Identifier: LGPL-3.0-or-later
/// <reference types="w3c-web-hid" preserve="true" />
/**
 * WebHID, with devices that are described by a report descriptor.
 * This follows the specification, and what Chromium does where that is different.
 */
import type { RequestHIDOptions } from '@zenfs/linux';

type Writable<T> = { -readonly [K in keyof T]: T[K] };

interface Collection extends HIDCollectionInfo {
	children: Collection[];
	inputReports: Report[];
	outputReports: Report[];
	featureReports: Report[];
}

interface Report extends HIDReportInfo {
	reportId: number;
	items: HIDReportItem[];
}

const unit_systems = ['none', 'si-linear', 'si-rotation', 'english-linear', 'english-rotation'] as const;

const nibble = (value: number, index: number): number => (value << (28 - index * 4)) >> 28;

/** https://wicg.github.io/webhid/#dfn-parsing-the-report-descriptor */
export function parse_collections(descriptor: Uint8Array): Collection[] {
	const collections: Collection[] = [];
	const ancestors: Collection[] = [];
	const stack: Record<string, number>[] = [{ page: 0 }];
	let report_id = 0;
	let usages: number[] = [];
	let range: { minimum?: number; maximum?: number } = {};

	for (let i = 0; i < descriptor.length;) {
		const prefix = descriptor[i++];
		const size = [0, 1, 2, 4][prefix & 3];
		let value = 0;
		for (let j = 0; j < size; j++) value += descriptor[i++] * 2 ** (j * 8);
		const signed = size == 1 ? (value << 24) >> 24 : size == 2 ? (value << 16) >> 16 : value | 0;
		const state = stack.at(-1)!;
		const usage = size == 4 ? value : state.page * 0x10000 + value;

		switch (prefix & 0xfc) {
			case 0x04:
				state.page = value;
				break;
			case 0x14:
				state.logicalMinimum = signed;
				break;
			case 0x24:
				state.logicalMaximum = signed;
				break;
			case 0x34:
				state.physicalMinimum = signed;
				break;
			case 0x44:
				state.physicalMaximum = signed;
				break;
			case 0x54:
				state.unitExponent = nibble(value, 0);
				break;
			case 0x64:
				state.unit = value;
				break;
			case 0x74:
				state.reportSize = value;
				break;
			case 0x84:
				report_id = value;
				break;
			case 0x94:
				state.reportCount = value;
				break;
			case 0xa4:
				stack.push({ ...state });
				break;
			case 0xb4:
				stack.pop();
				break;
			case 0x08:
				usages.push(usage);
				break;
			case 0x18:
				range.minimum = usage;
				break;
			case 0x28:
				range.maximum = usage;
				break;
			case 0xa0: {
				const collection: Collection = {
					usagePage: usages[0] >>> 16,
					usage: usages[0] & 0xffff,
					type: value,
					children: [],
					inputReports: [],
					outputReports: [],
					featureReports: [],
				};
				(ancestors.at(-1)?.children ?? collections).push(collection);
				ancestors.push(collection);
				break;
			}
			case 0xc0:
				ancestors.pop();
				break;
			case 0x80:
			case 0x90:
			case 0xb0: {
				const { page: _, unit = 0, ...globals } = state;
				const isRange = range.minimum !== range.maximum;
				const item: Writable<HIDReportItem> = {
					logicalMinimum: 0,
					logicalMaximum: 0,
					physicalMinimum: 0,
					physicalMaximum: 0,
					unitExponent: 0,
					...globals,
					isConstant: !!(value & 1),
					isArray: !(value & 2),
					isAbsolute: !(value & 4),
					wrap: !!(value & 8),
					isLinear: !(value & 0x10),
					hasPreferredState: !(value & 0x20),
					hasNull: !!(value & 0x40),
					isVolatile: !!(value & 0x80),
					isBufferedBytes: !!(value & 0x100),
					isRange,
					unitSystem: (unit & 0xf) == 0xf ? 'vendor-defined' : (unit_systems[unit & 0xf] ?? 'reserved'),
					unitFactorLengthExponent: nibble(unit, 1),
					unitFactorMassExponent: nibble(unit, 2),
					unitFactorTimeExponent: nibble(unit, 3),
					unitFactorTemperatureExponent: nibble(unit, 4),
					unitFactorCurrentExponent: nibble(unit, 5),
					unitFactorLuminousIntensityExponent: nibble(unit, 6),
				};
				Object.assign(item, isRange ? { usageMinimum: range.minimum, usageMaximum: range.maximum } : { usages });

				const kind = ({ 0x80: 'inputReports', 0x90: 'outputReports', 0xb0: 'featureReports' } as const)[
					(prefix & 0xf0) as 0x80 | 0x90 | 0xb0
				];
				for (const { [kind]: reports } of ancestors) {
					let report = reports.find(({ reportId }) => reportId == report_id);
					if (!report) reports.push((report = { reportId: report_id, items: [] }));
					report.items.push({ ...item });
				}
				break;
			}
		}

		if (!(prefix & 0x0c)) {
			usages = [];
			range = {};
		}
	}

	return collections;
}

/** An `EventTarget` that says how many listeners it has */
class Target<Events extends object> {
	protected readonly registered: { type: keyof Events; listener: (event: never) => void }[] = [];

	public get listeners(): number {
		return this.registered.length;
	}

	public addEventListener<Type extends keyof Events>(type: Type, listener: (event: Events[Type]) => void): void {
		this.registered.push({ type, listener });
	}

	public removeEventListener<Type extends keyof Events>(type: Type, listener: (event: Events[Type]) => void): void {
		const index = this.registered.findIndex(entry => entry.type == type && entry.listener === listener);
		if (index >= 0) this.registered.splice(index, 1);
	}

	protected dispatch<Type extends keyof Events>(type: Type, event: Events[Type]): void {
		for (const entry of [...this.registered]) if (entry.type == type) (entry.listener as (event: Events[Type]) => void)(event);
	}
}

export class FakeHIDDevice extends Target<{ inputreport: Pick<HIDInputReportEvent, 'reportId' | 'data'> }> {
	public state: 'closed' | 'opening' | 'opened' | 'closing' | 'forgotten' = 'closed';
	public opens: number = 0;
	public readonly vendorId: number;
	public readonly productId: number;
	public readonly productName: string;
	public readonly collections: Collection[];

	/** What was sent, as `[kind, report id, ...data]` */
	public readonly sent: [string, number, ...number[]][] = [];

	/** What feature reports have in them, without their number */
	public readonly features = new Map<number, number[]>();

	/** What the next operation fails with */
	public failure?: DOMException;

	/** Holds up `open` and reports */
	public delay?: Promise<void>;

	public constructor(descriptor: ArrayLike<number>, vendorId: number = 0x1234, productId: number = 0xabcd, productName: string = 'Fake device') {
		super();
		this.vendorId = vendorId;
		this.productId = productId;
		this.productName = productName;
		this.collections = parse_collections(Uint8Array.from(descriptor));
	}

	public get opened(): boolean {
		return this.state == 'opened';
	}

	protected get numbered(): boolean {
		return this.collections.some(({ inputReports, outputReports, featureReports }) =>
			[...inputReports, ...outputReports, ...featureReports].some(({ reportId }) => reportId)
		);
	}

	protected async transfer(): Promise<void> {
		await this.delay;
		const { failure } = this;
		delete this.failure;
		if (failure) throw failure;
	}

	public async open(): Promise<void> {
		if (this.state != 'closed') throw new DOMException('The device is already open.', 'InvalidStateError');
		this.state = 'opening';
		try {
			await this.transfer();
		} catch (error) {
			this.state = 'closed';
			throw error;
		}
		this.state = 'opened';
		this.opens++;
	}

	public async close(): Promise<void> {
		if (this.state != 'closed' && this.state != 'opened') throw new DOMException('Not now', 'InvalidStateError');
		this.state = 'closing';
		await Promise.resolve();
		this.state = 'closed';
	}

	protected check(report_id: number, data?: Uint8Array): void {
		if (!this.opened) throw new DOMException('The device must be opened first.', 'InvalidStateError');
		if (!!report_id != this.numbered) throw new TypeError('Wrong report ID');
		if (data && !(data.buffer instanceof ArrayBuffer)) throw new TypeError('The provided ArrayBufferView value must not be shared.');
	}

	public async sendReport(report_id: number, data: Uint8Array<ArrayBuffer>): Promise<void> {
		this.check(report_id, data);
		await this.transfer();
		this.sent.push(['output', report_id, ...data]);
	}

	public async sendFeatureReport(report_id: number, data: Uint8Array<ArrayBuffer>): Promise<void> {
		this.check(report_id, data);
		await this.transfer();
		this.sent.push(['feature', report_id, ...data]);
		this.features.set(report_id, [...data]);
	}

	public async receiveFeatureReport(report_id: number): Promise<DataView> {
		this.check(report_id);
		await this.transfer();
		const data = this.features.get(report_id);
		if (!data) throw new DOMException('Failed to receive the feature report.', 'NotAllowedError');
		return new DataView(Uint8Array.from(report_id ? [report_id, ...data] : data).buffer);
	}

	/** Have the device send an input report */
	public input(reportId: number, ...bytes: number[]): void {
		if (!this.opened) return;
		// Part of a bigger buffer, so whoever ignores the offset notices
		const data = new DataView(Uint8Array.from([0xee, ...bytes, 0xee]).buffer, 1, bytes.length);
		this.dispatch('inputreport', { reportId, data });
	}
}

function matches(device: FakeHIDDevice, { vendorId, productId, usagePage, usage }: HIDDeviceFilter): boolean {
	return (
		(vendorId === undefined || vendorId == device.vendorId) &&
		(productId === undefined || productId == device.productId) &&
		(usagePage === undefined ||
			device.collections.some(collection => collection.usagePage == usagePage && (usage === undefined || collection.usage == usage)))
	);
}

interface FakeConnectionEvent {
	device: FakeHIDDevice;
}

export class FakeHID extends Target<{ connect: FakeConnectionEvent; disconnect: FakeConnectionEvent }> {
	public readonly connected = new Set<FakeHIDDevice>();
	public readonly granted = new Set<FakeHIDDevice>();
	public gesture: boolean = false;
	public cancel: boolean = false;
	/** Whether the permissions policy forbids the API */
	public denied: boolean = false;
	/** Holds up `getDevices` */
	public delay?: Promise<void>;
	public requests: RequestHIDOptions[] = [];

	public async getDevices(): Promise<FakeHIDDevice[]> {
		if (this.denied) throw new DOMException('Access to the feature "hid" is disallowed by permissions policy.', 'SecurityError');
		await this.delay;
		return [...this.granted].filter(device => this.connected.has(device));
	}

	public async requestDevice(options: RequestHIDOptions): Promise<FakeHIDDevice[]> {
		if (this.denied) throw new DOMException('Access to the feature "hid" is disallowed by permissions policy.', 'SecurityError');
		if (!this.gesture) throw new DOMException('Must be handling a user gesture to show a permission request.', 'SecurityError');
		this.gesture = false;
		this.requests.push(options);

		const picked = [...this.connected].filter(device => !options.filters.length || options.filters.some(filter => matches(device, filter)));
		if (this.cancel) return [];
		for (const device of picked) this.granted.add(device);
		return picked;
	}

	public plug(device: FakeHIDDevice): FakeHIDDevice {
		this.connected.add(device);
		if (this.granted.has(device)) this.dispatch('connect', { device });
		return device;
	}

	/** Plug in a device the page already has permission for */
	public plug_granted(device: FakeHIDDevice): FakeHIDDevice {
		this.granted.add(device);
		return this.plug(device);
	}

	public unplug(device: FakeHIDDevice): void {
		this.connected.delete(device);
		device.state = 'closed';
		if (this.granted.has(device)) this.dispatch('disconnect', { device });
	}
}
