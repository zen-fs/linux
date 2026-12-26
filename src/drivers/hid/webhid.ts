// SPDX-License-Identifier: LGPL-3.0-or-later
/// <reference types="w3c-web-hid" preserve="true" />
import type { HidClassRequest, HidReportType } from '@zenfs/linux/uapi/hidraw';
import {
	BUS_USB,
	HID_FEATURE_REPORT,
	HID_MAX_DESCRIPTOR_SIZE,
	HID_OUTPUT_REPORT,
	HID_REQ_GET_REPORT,
	HID_REQ_SET_REPORT,
} from '@zenfs/linux/uapi/hidraw';
import type { Exception } from 'kerium';
import { withErrno } from 'kerium';
import { err, warn } from 'kerium/log';
import { Device } from '../../device.js';
import { Module } from '../../module.js';
import { wait_for_device } from '../base/dd.js';
import type { PlatformDevice } from '../base/platform.js';
import { PlatformDriver } from '../base/platform.js';
import { build_report_descriptor } from './descriptor.js';
import type { HidLowLevelDriver } from './hid.js';
import { hid, hid_add_device, hid_destroy_device, hid_input_report, HidDevice } from './hid.js';

/** `@types/w3c-web-hid` doesn't have `exclusionFilters` */
export interface RequestHIDOptions extends HIDDeviceRequestOptions {
	exclusionFilters?: HIDDeviceFilter[];
}

/** Turn what WebHID rejects with into what Linux fails with */
function hid_error(error: unknown): Exception {
	const { name, message } = error as Error;

	switch (name) {
		case 'SecurityError':
		case 'NotAllowedError':
			return withErrno('EPERM', message);
		// The device was closed or forgotten by the page, or is gone
		case 'AbortError':
		case 'InvalidStateError':
		case 'NotFoundError':
			return withErrno('ENODEV', message);
		case 'NotSupportedError':
			return withErrno('ENOTSUP', message);
		case 'TypeError':
			return withErrno('EINVAL', message);
		default:
			return withErrno('EIO', message);
	}
}

/** Moves reports to and from one `HIDDevice` */
class WebHIDTransport implements HidLowLevelDriver {
	protected listener?: (event: HIDInputReportEvent) => void;

	public constructor(protected readonly device: HIDDevice) {}

	public parse(): Uint8Array {
		const descriptor = build_report_descriptor(this.device.collections);
		if (descriptor.byteLength > HID_MAX_DESCRIPTOR_SIZE) throw withErrno('EINVAL', 'report descriptor is too long');
		return descriptor;
	}

	/** @throws EBUSY when the page has the device open */
	public async open(hid_device: HidDevice): Promise<void> {
		if (this.device.opened) throw withErrno('EBUSY');

		this.listener = ({ reportId, data }) => {
			const report = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
			hid_input_report(hid_device, reportId ? new Uint8Array([reportId, ...report]) : report.slice());
		};
		this.device.addEventListener('inputreport', this.listener);

		try {
			await this.device.open();
		} catch (error) {
			this.stop_listening();
			throw hid_error(error);
		}
	}

	public async close(): Promise<void> {
		this.stop_listening();
		if (!this.device.opened) return;

		try {
			await this.device.close();
		} catch (error) {
			throw hid_error(error);
		}
	}

	protected stop_listening(): void {
		if (this.listener) this.device.removeEventListener('inputreport', this.listener);
		delete this.listener;
	}

	/** WebHID only has requests for setting output reports, and for getting and setting feature reports */
	public async raw_request(
		hid_device: HidDevice,
		report_number: number,
		data: Uint8Array,
		type: HidReportType,
		request: HidClassRequest
	): Promise<number> {
		if (type == HID_OUTPUT_REPORT && request == HID_REQ_SET_REPORT) return await this.output_report(hid_device, data);
		if (type != HID_FEATURE_REPORT) throw withErrno('EINVAL');

		try {
			if (request == HID_REQ_GET_REPORT) return this.fill_report(report_number, data, await this.device.receiveFeatureReport(report_number));
			await this.device.sendFeatureReport(report_number, data.slice(1));
			return data.byteLength;
		} catch (error) {
			throw hid_error(error);
		}
	}

	/** @param received starts with the number of the report, unless the device doesn't number them */
	protected fill_report(report_number: number, data: Uint8Array, received: DataView): number {
		const start = report_number ? 0 : 1;
		const report = new Uint8Array(received.buffer, received.byteOffset, received.byteLength).subarray(0, data.byteLength - start);
		data[0] = report_number;
		data.set(report, start);
		return start + report.byteLength;
	}

	public async output_report(hid_device: HidDevice, data: Uint8Array): Promise<number> {
		try {
			await this.device.sendReport(data[0], data.slice(1));
			return data.byteLength;
		} catch (error) {
			throw hid_error(error);
		}
	}
}

/** The device standing in for the WebHID API itself, like a controller the devices hang off */
export let webhid_device: PlatformDevice | undefined;

/** The driver, created when the module is loaded since the platform bus does not exist before then */
export let webhid_driver: PlatformDriver | undefined;

const devices = new Map<HIDDevice, HidDevice>();

let next_index = 0;

/** Add a device unless it was already */
function add_device(device: HIDDevice): HidDevice {
	const existing = devices.get(device);
	if (existing) return existing;

	const { vendorId, productId, productName } = device;

	const hid_device = new HidDevice({
		ll_driver: new WebHIDTransport(device),
		parent: webhid_device,
		bustype: BUS_USB,
		vendor: vendorId,
		product: productId,
		hid_name: productName || `HID ${[vendorId, productId].map(part => part.toString(16).padStart(4, '0')).join(':')}`,
		phys: `webhid-${next_index++}/input0`,
	});

	hid_add_device(hid_device);
	devices.set(device, hid_device);
	return hid_device;
}

function plug(device: HIDDevice): void {
	try {
		add_device(device);
	} catch (error) {
		err(`webhid: failed to add ${device.productName}: ${String(error)}`);
	}
}

function unplug(device: HIDDevice): void {
	const hid_device = devices.get(device);
	if (!hid_device) return;
	devices.delete(device);
	hid_destroy_device(hid_device);
}

const connected = (event: HIDConnectionEvent): void => plug(event.device);
const disconnected = (event: HIDConnectionEvent): void => unplug(event.device);

/** This takes the device even without permission, since a request says what is wrong */
async function probe(device: PlatformDevice): Promise<boolean> {
	navigator.hid.addEventListener('connect', connected);
	navigator.hid.addEventListener('disconnect', disconnected);

	try {
		const granted = await navigator.hid.getDevices();
		if (device.registered) for (const hid_device of granted) plug(hid_device);
	} catch (error) {
		warn(`webhid: ${String(hid_error(error))}`);
	}

	return true;
}

function remove(): void {
	navigator.hid.removeEventListener('connect', connected);
	navigator.hid.removeEventListener('disconnect', disconnected);
	for (const device of [...devices.keys()]) unplug(device);
}

/**
 * Ask the user for a device. This has to be called because of a user gesture, e.g. from a click handler.
 * One that the user picks can turn out to be several devices.
 * @throws EPERM without a user gesture or permission
 * @throws ENODEV when the user doesn't pick anything
 */
export async function request_hid(options: RequestHIDOptions = { filters: [] }): Promise<HidDevice[]> {
	if (!webhid_device?.driver) throw withErrno('ENODEV');
	if (!navigator.hid.requestDevice) throw withErrno('ENOTSUP');

	let selected: HIDDevice[];
	try {
		selected = await navigator.hid.requestDevice(options);
	} catch (error) {
		throw hid_error(error);
	}

	if (!selected.length || !webhid_device?.driver) throw withErrno('ENODEV');

	const added = selected.map(add_device);
	await Promise.all(added.map(wait_for_device));
	return added;
}

const filter_keys = { vendor: 'vendorId', product: 'productId', usage_page: 'usagePage', usage: 'usage' } as const;

/**
 * Parse filters, one on each line, e.g. `vendor=046d product=c52b usage_page=1 usage=6`. Values are hexadecimal.
 * @throws EINVAL
 */
function parse_filters(text: string): HIDDeviceFilter[] {
	return text
		.split('\n')
		.filter(line => line.trim())
		.map(line => {
			const filter: HIDDeviceFilter = {};

			for (const word of line.trim().split(/\s+/)) {
				const [, key, value] = /^(vendor|product|usage_page|usage)=(?:0x)?([\da-fA-F]{1,4})$/.exec(word) ?? [];
				if (!key) throw withErrno('EINVAL');
				filter[filter_keys[key as keyof typeof filter_keys]] = parseInt(value, 16);
			}

			if (filter.vendorId === undefined && filter.productId !== undefined) throw withErrno('EINVAL');
			if (filter.usagePage === undefined && filter.usage !== undefined) throw withErrno('EINVAL');
			return filter;
		});
}

async function request_store(text: string, nowait: boolean): Promise<void> {
	const filters = parse_filters(text);
	if (nowait) throw withErrno('ENOTSUP');
	await request_hid({ filters });
}

function unregister(): void {
	webhid_device?.unregister();
	webhid_driver?.unregister();
	webhid_device = undefined;
	webhid_driver = undefined;
}

/** HID devices from the WebHID API */
export const webhid: Module = new Module({
	name: 'webhid',
	description: 'HID devices from the WebHID API',
	license: 'LGPL-3.0-or-later',
	init() {
		this.use(hid);

		try {
			webhid_driver = new PlatformDriver({ name: 'webhid', owner: this, probe, remove });
			webhid_driver.register();
			if (!navigator.hid) return;

			webhid_device = new Device({ name: 'webhid', bus: webhid_driver.bus }) as PlatformDevice;
			webhid_device.attrs.request = { mode: 0o200, store: request_store };
			webhid_device.register();
		} catch (error) {
			unregister();
			throw error;
		}
	},
	async exit() {
		const removed = [...devices.values(), ...(webhid_device ? [webhid_device] : [])];
		unregister();
		await Promise.all(removed.map(wait_for_device));
	},
});
