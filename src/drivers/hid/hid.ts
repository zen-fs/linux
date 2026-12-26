// SPDX-License-Identifier: LGPL-3.0-or-later
import type { HidClassRequest, HidReportType } from '@zenfs/linux/uapi/hidraw';
import { HID_INPUT_REPORT, HID_MAX_DESCRIPTOR_SIZE } from '@zenfs/linux/uapi/hidraw';
import { withErrno } from 'kerium';
import { Semaphore } from 'kerium/locks';
import { info } from 'kerium/log';
import { pick } from 'utilium';
import type { DeviceInit } from '../../device.js';
import { Device } from '../../device.js';
import { Module } from '../../module.js';
import { BusType } from '../base/bus.js';
import type { DeviceDriverInit } from '../base/driver.js';
import { DeviceDriver } from '../base/driver.js';
import type { Hidraw } from './hidraw.js';
import { hidraw_connect, hidraw_disconnect, hidraw_exit, hidraw_init, hidraw_report_event } from './hidraw.js';
import type { HidItem, HidParsedReports, HidReport } from './parser.js';
import {
	fetch_item,
	HID_COLLECTION_APPLICATION,
	HID_COLLECTION_PHYSICAL,
	HID_MAIN_ITEM_CONSTANT,
	HID_MAIN_ITEM_TAG_BEGIN_COLLECTION,
	HID_MAIN_ITEM_TAG_FEATURE,
	HID_MAIN_ITEM_TAG_INPUT,
	HID_MAX_BUFFER_SIZE,
	HidParser,
	parse_report_descriptor,
} from './parser.js';

/** What kind of device a report descriptor is for, so drivers for that kind can match it */
export const HID_GROUP_GENERIC = 0x0001,
	HID_GROUP_MULTITOUCH = 0x0002,
	HID_GROUP_SENSOR_HUB = 0x0003,
	HID_GROUP_MULTITOUCH_WIN_8 = 0x0004,
	HID_GROUP_RMI = 0x0100,
	HID_GROUP_WACOM = 0x0101,
	HID_GROUP_VIVALDI = 0x0105;

/** What to connect a device to when it is started */
export const HID_CONNECT_HIDRAW = 1 << 2,
	HID_CONNECT_DRIVER = 1 << 6,
	HID_CONNECT_DEFAULT = HID_CONNECT_HIDRAW;

/** What a device is connected to */
export const HID_CLAIMED_HIDRAW = 1 << 2,
	HID_CLAIMED_DRIVER = 1 << 3;

const HID_UP_GENDESK = 0x0001,
	HID_UP_SENSOR = 0x0020,
	HID_UP_MSVENDOR = 0xff00,
	HID_UP_GOOGLEVENDOR = 0xffd1,
	HID_GD_POINTER = 0x00010001,
	HID_DG_CONTACTID = 0x000d0051;

const USB_VENDOR_ID_MICROSOFT = 0x045e,
	USB_DEVICE_ID_MS_POWER_COVER = 0x07da,
	USB_VENDOR_ID_WACOM = 0x056a,
	USB_VENDOR_ID_SYNAPTICS = 0x06cb;

/** How reports get to and from a device, i.e. `struct hid_ll_driver` */
export interface HidLowLevelDriver {
	/** @returns the report descriptor */
	parse(device: HidDevice): Uint8Array;
	start?(device: HidDevice): void | Promise<void>;
	stop?(device: HidDevice): void | Promise<void>;
	/** Start delivering input reports */
	open(device: HidDevice): void | Promise<void>;
	/** Stop delivering input reports */
	close(device: HidDevice): void | Promise<void>;
	/**
	 * Transfer a report over the control channel.
	 * @param data the report, starting with its number or 0. This is filled in for `HID_REQ_GET_REPORT`.
	 * @returns how many bytes were transferred, counting the number
	 */
	raw_request(device: HidDevice, report_number: number, data: Uint8Array, type: HidReportType, request: HidClassRequest): number | Promise<number>;
	/**
	 * Send an output report over the interrupt channel.
	 * @param data the report, starting with its number or 0
	 * @returns how many bytes were sent, counting the number
	 * @throws ENOSYS when the device doesn't have the channel
	 */
	output_report?(device: HidDevice, data: Uint8Array): number | Promise<number>;
}

export interface HidDeviceInit extends Pick<DeviceInit, 'parent'> {
	ll_driver: HidLowLevelDriver;
	/** `BUS_*` */
	bustype: number;
	vendor: number;
	product: number;
	version?: number;
	hid_name?: string;
	phys?: string;
	uniq?: string;
}

let last_id = 0;

const hex = (value: number, digits: number): string => value.toString(16).padStart(digits, '0');
const HEX = (value: number, digits: number): string => hex(value, digits).toUpperCase();

/** `struct hid_device`. Add it with `hid_add_device`. */
export class HidDevice extends Device {
	declare public driver?: HidDriver;

	public readonly ll_driver!: HidLowLevelDriver;

	public readonly bustype!: number;
	public readonly vendor!: number;
	public readonly product!: number;
	public readonly version: number;
	public group: number = 0;

	/** What the device calls itself, i.e. `hid->name` */
	public readonly hid_name: string;
	/** Where the device is physically, i.e. `hid->phys` */
	public readonly phys: string;
	/** What tells the device apart from others like it, i.e. `hid->uniq` */
	public readonly uniq: string;

	/** The report descriptor from the transport, i.e. `hid->dev_rdesc` */
	public device_descriptor: Uint8Array = new Uint8Array();

	/** The report descriptor the driver uses, i.e. `hid->rdesc`. This is empty without a driver. */
	public descriptor: Uint8Array = new Uint8Array();

	/** What `descriptor` describes. Only set while a driver has parsed it. */
	public parsed?: HidParsedReports;

	/** `HID_CLAIMED_*` */
	public claimed: number = 0;

	public hidraw?: Hidraw;

	/** @internal */
	public readonly _ll_open_lock = new Semaphore(1);

	/** @internal */
	public _ll_open_count: number = 0;

	public constructor(init: HidDeviceInit) {
		const id = ++last_id;
		super({ name: [init.bustype, init.vendor, init.product].map(part => HEX(part, 4)).join(':') + '.' + HEX(id, 4), bus: hid_bus_type, id });

		Object.assign(this, pick(init, 'parent', 'll_driver', 'bustype', 'vendor', 'product'));
		this.version = init.version ?? 0;
		this.hid_name = init.hid_name ?? '';
		this.phys = init.phys ?? '';
		this.uniq = init.uniq ?? '';

		this.attrs = {
			modalias: { mode: 0o444, show: () => this.modalias + '\n' },
			report_descriptor: { mode: 0o444, size: HID_MAX_DESCRIPTOR_SIZE, show: () => this.descriptor },
		};
		this.groups.id = Object.fromEntries(
			(['bustype', 'vendor', 'product', 'version'] as const).map(name => [name, { mode: 0o444, show: () => hex(this[name], 4) + '\n' }])
		);
	}

	public get modalias(): string {
		return `hid:b${HEX(this.bustype, 4)}g${HEX(this.group, 4)}v${HEX(this.vendor, 8)}p${HEX(this.product, 8)}`;
	}
}

/** What a driver handles, i.e. `struct hid_device_id`. Anything left out matches every device. */
export interface HidDeviceId {
	bus?: number;
	group?: number;
	vendor?: number;
	product?: number;
	driver_data?: number;
}

export interface HidDriverInit extends Omit<DeviceDriverInit<HidDevice>, 'bus' | 'probe' | 'remove' | 'of_match_table'> {
	id_table: readonly HidDeviceId[];

	/** Whether to take a device `id_table` matches. Bound devices are asked about again when a driver is added. */
	match?: (device: HidDevice) => boolean;

	/**
	 * Has to call `hid_parse` and then `hid_hw_start`, which is what happens without this.
	 * The device isn't bound if this throws.
	 */
	probe?: (device: HidDevice, id: HidDeviceId) => void | Promise<void>;

	/** Has to call `hid_hw_stop`, which is what happens without this */
	remove?: (device: HidDevice) => void | Promise<void>;

	/** @returns the report descriptor to use, which can be the one passed after changing it */
	report_fixup?: (device: HidDevice, descriptor: Uint8Array) => Uint8Array;

	/** Called with every report. Nothing else gets it if this returns false. */
	raw_event?: (device: HidDevice, report: HidReport, data: Uint8Array) => boolean | void;
}

/** `struct hid_driver` */
export class HidDriver extends DeviceDriver<HidDevice> {
	public readonly id_table!: readonly HidDeviceId[];

	/** Ids added through the `new_id` attribute */
	public readonly dynamic_ids: HidDeviceId[] = [];

	public readonly match?: HidDriverInit['match'];
	public readonly report_fixup?: HidDriverInit['report_fixup'];
	public readonly raw_event?: HidDriverInit['raw_event'];

	protected readonly _probe?: HidDriverInit['probe'];
	protected readonly _remove?: HidDriverInit['remove'];

	public constructor({ probe, remove, ...init }: HidDriverInit) {
		super({ ...init, bus: hid_bus_type });
		Object.assign(this, pick(init, 'id_table', 'match', 'report_fixup', 'raw_event'));
		this._probe = probe;
		this._remove = remove;
		this.attrs.new_id = { mode: 0o200, store: value => this.add_id(value) };
	}

	/** Handle another device, given as `bus vendor product [driver_data]` in hexadecimal, i.e. `new_id_store` */
	protected add_id(text: string): void {
		const [bus, vendor, product, driver_data = 0] = text
			.trim()
			.split(/\s+/)
			.map(part => (/^(0x)?[\da-f]+$/i.test(part) ? parseInt(part, 16) : NaN));
		if (product === undefined || [bus, vendor, product, driver_data].some(Number.isNaN)) throw withErrno('EINVAL');

		this.dynamic_ids.push({ bus, vendor, product, driver_data });
		this.attach();
	}

	/** `hid_device_probe` */
	public override async probe(device: HidDevice): Promise<boolean> {
		const id = hid_match_device(device, this);
		if (!id || this.match?.(device) === false) return false;

		try {
			if (this._probe) {
				await this._probe(device, id);
			} else {
				hid_parse(device);
				await hid_hw_start(device, HID_CONNECT_DEFAULT);
			}
		} catch (error) {
			hid_close_report(device);
			throw error;
		}

		return true;
	}

	/** `hid_device_remove` */
	public override async remove(device: HidDevice): Promise<void> {
		try {
			await (this._remove ?? hid_hw_stop)(device);
		} finally {
			hid_close_report(device);
		}
	}

	/** Also has drivers with a `match` let go of devices they no longer want, i.e. `__hid_bus_driver_added` */
	public override register(): void {
		super.register();

		for (const device of hid_devices()) {
			if (device.driver?.match?.(device) !== false) continue;
			device.release_driver();
			device.attach();
		}
	}

	public override unregister(): void {
		if (!this.kobject) return;
		super.unregister();
		this.dynamic_ids.length = 0;
		for (const device of hid_devices()) if (!device.driver || device._pending) device.attach();
	}
}

/** `/sys/bus/hid` */
export const hid_bus_type = new BusType<HidDevice, HidDriver>('hid');

function hid_devices(): HidDevice[] {
	return [...hid_bus_type.devices].filter(device => device instanceof HidDevice);
}

hid_bus_type.match = (device, driver) => !!hid_match_device(device, driver);

hid_bus_type.dev_uevent = (device, env) => {
	env.HID_ID = `${HEX(device.bustype, 4)}:${HEX(device.vendor, 8)}:${HEX(device.product, 8)}`;
	env.HID_NAME = device.hid_name;
	env.HID_PHYS = device.phys;
	env.HID_UNIQ = device.uniq;
	env.MODALIAS = device.modalias;
};

export function hid_match_one_id(device: HidDevice, id: HidDeviceId): boolean {
	return (
		(id.bus === undefined || id.bus == device.bustype) &&
		(id.group === undefined || id.group == device.group) &&
		(id.vendor === undefined || id.vendor == device.vendor) &&
		(id.product === undefined || id.product == device.product)
	);
}

/** Find what makes a driver handle a device. Ids added at runtime come first. */
export function hid_match_device(device: HidDevice, driver: Readonly<HidDriver>): HidDeviceId | undefined {
	return [...driver.dynamic_ids, ...driver.id_table].find(id => hid_match_one_id(device, id));
}

/** Looks for what kind of device a descriptor is for, without minding mistakes in it */
class HidScanner extends HidParser {
	protected group: number = HID_GROUP_GENERIC;
	protected windows_8: boolean = false;
	protected pointer: boolean = false;
	protected vendor_specific: boolean = false;

	public constructor(protected readonly device: HidDevice) {
		super();
	}

	protected scan_collection(type: number): void {
		const { usage_page } = this.global;
		const { vendor, product } = this.device;

		if (usage_page == HID_UP_SENSOR && (type == HID_COLLECTION_PHYSICAL || type == HID_COLLECTION_APPLICATION)) this.group = HID_GROUP_SENSOR_HUB;

		if (vendor == USB_VENDOR_ID_MICROSOFT && product == USB_DEVICE_ID_MS_POWER_COVER && this.group == HID_GROUP_MULTITOUCH)
			this.group = HID_GROUP_GENERIC;

		if (usage_page == HID_UP_GENDESK && this.usages.some(usage => usage.hid == HID_GD_POINTER)) this.pointer = true;
		if (usage_page >= HID_UP_MSVENDOR) this.vendor_specific = true;
		if (usage_page == HID_UP_GOOGLEVENDOR && this.usages.some(usage => usage.hid == 0xffd10001)) this.group = HID_GROUP_VIVALDI;
	}

	protected override main_item({ tag, data }: HidItem): void {
		const { report_count, report_size } = this.global;

		switch (tag) {
			case HID_MAIN_ITEM_TAG_BEGIN_COLLECTION:
				this.scan_collection(data & 0xff);
				break;
			case HID_MAIN_ITEM_TAG_INPUT:
				if (!(data & HID_MAIN_ITEM_CONSTANT) && this.usages.some(usage => usage.hid == HID_DG_CONTACTID)) this.group = HID_GROUP_MULTITOUCH;
				break;
			case HID_MAIN_ITEM_TAG_FEATURE:
				if (report_size != 8) break;
				if (this.usages.some(({ hid }) => (hid == 0xff0000c5 && report_count == 256) || (hid == 0xff0000c6 && report_count == 1)))
					this.windows_8 = true;
				break;
		}
	}

	public scan(): number {
		const { device_descriptor, vendor } = this.device;

		for (let offset = 0, item; (item = fetch_item(device_descriptor, offset)); offset += 1 + item.size) {
			try {
				this.item(item);
			} catch {
				continue;
			}
		}

		if (vendor == USB_VENDOR_ID_WACOM) return HID_GROUP_WACOM;
		if (this.windows_8 && this.group == HID_GROUP_MULTITOUCH) return HID_GROUP_MULTITOUCH_WIN_8;
		if (vendor == USB_VENDOR_ID_SYNAPTICS && this.group == HID_GROUP_GENERIC && this.vendor_specific && this.pointer) return HID_GROUP_RMI;
		return this.group;
	}
}

/**
 * Add a device to the bus and look for a driver for it, which finishes in the background.
 * @see wait_for_device_probe
 */
export function hid_add_device(device: HidDevice): void {
	device.device_descriptor = device.ll_driver.parse(device);
	device.group ||= new HidScanner(device).scan();
	device.register();
}

/** Remove a device from the bus, i.e. `hid_destroy_device` */
export function hid_destroy_device(device: HidDevice): void {
	device.unregister();
}

/**
 * Parse a device's report descriptor. Drivers do this before they start the device.
 * @throws EINVAL when it is malformed
 */
export function hid_parse(device: HidDevice): void {
	if (device.parsed) throw withErrno('EBUSY');

	const { device_descriptor, driver } = device;
	device.descriptor = driver?.report_fixup?.(device, device_descriptor.slice()) ?? device_descriptor;
	device.parsed = parse_report_descriptor(device.descriptor);
}

function hid_close_report(device: HidDevice): void {
	delete device.parsed;
	device.descriptor = new Uint8Array();
}

/**
 * Start the device, and connect it to whatever `connect_mask` says.
 * @param connect_mask `HID_CONNECT_*`
 */
export async function hid_hw_start(device: HidDevice, connect_mask: number): Promise<void> {
	await device.ll_driver.start?.(device);

	try {
		hid_connect(device, connect_mask);
	} catch (error) {
		await device.ll_driver.stop?.(device);
		throw error;
	}
}

/** Undo `hid_hw_start` */
export async function hid_hw_stop(device: HidDevice): Promise<void> {
	try {
		await hid_disconnect(device);
	} finally {
		await device.ll_driver.stop?.(device);
	}
}

function hid_connect(device: HidDevice, connect_mask: number): void {
	if (connect_mask & HID_CONNECT_HIDRAW) {
		hidraw_connect(device);
		device.claimed |= HID_CLAIMED_HIDRAW;
	}

	if (connect_mask & HID_CONNECT_DRIVER) device.claimed |= HID_CLAIMED_DRIVER;

	if (!device.claimed && !device.driver?.raw_event) throw withErrno('ENODEV', 'device has no listeners, quitting');

	device.kobject?.create_attribute('country', () => '00\n');
	info(`${device.driver?.name} ${device.name}: ${device.hidraw?.name ?? ''}: HID device [${device.hid_name}] on ${device.phys}`);
}

async function hid_disconnect(device: HidDevice): Promise<void> {
	device.kobject?.children.delete('country');
	device.claimed = 0;
	if (device.hidraw) await hidraw_disconnect(device);
}

/** Have the device start delivering reports, if it isn't already */
export async function hid_hw_open(device: HidDevice): Promise<void> {
	const release = await device._ll_open_lock.get();
	try {
		if (!device._ll_open_count) await device.ll_driver.open(device);
		device._ll_open_count++;
	} finally {
		release();
	}
}

/** Have the device stop delivering reports, once this has been called as often as `hid_hw_open` */
export async function hid_hw_close(device: HidDevice): Promise<void> {
	const release = await device._ll_open_lock.get();
	try {
		if (!--device._ll_open_count) await device.ll_driver.close(device);
	} finally {
		release();
	}
}

/** @see HidLowLevelDriver.raw_request */
export async function hid_hw_raw_request(
	device: HidDevice,
	report_number: number,
	data: Uint8Array,
	type: HidReportType,
	request: HidClassRequest
): Promise<number> {
	if (data.byteLength < 1 || data.byteLength > HID_MAX_BUFFER_SIZE) throw withErrno('EINVAL');
	return await device.ll_driver.raw_request(device, report_number, data, type, request);
}

/**
 * @see HidLowLevelDriver.output_report
 * @throws ENOSYS when the transport doesn't support it
 */
export async function hid_hw_output_report(device: HidDevice, data: Uint8Array): Promise<number> {
	if (data.byteLength < 1 || data.byteLength > HID_MAX_BUFFER_SIZE) throw withErrno('EINVAL');
	if (!device.ll_driver.output_report) throw withErrno('ENOSYS');
	return await device.ll_driver.output_report(device, data);
}

/**
 * Take a report from the transport. Ones the descriptor doesn't describe are ignored.
 * @param data the report, starting with its number if the device uses them
 */
export function hid_input_report(device: HidDevice, data: Uint8Array, type: HidReportType = HID_INPUT_REPORT): void {
	if (!device.driver || !device.parsed || !data.byteLength) return;

	const { numbered, reports } = device.parsed.report_enum[type];
	const report = reports.get(numbered ? data[0] : 0);
	if (!report) return;

	if (device.driver.raw_event?.(device, report, data) === false) return;
	if (device.claimed & HID_CLAIMED_HIDRAW) hidraw_report_event(device, data);
}

/** The HID bus and hidraw */
export const hid: Module = new Module({
	name: 'hid',
	description: 'HID support',
	license: 'LGPL-3.0-or-later',
	init: hidraw_init,
	exit: hidraw_exit,
});
