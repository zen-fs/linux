// SPDX-License-Identifier: LGPL-3.0-or-later
import type { HidrawDescriptorFields, HidReportType } from '@zenfs/linux/uapi/hidraw';
import {
	HID_FEATURE_REPORT,
	HID_INPUT_REPORT,
	HID_MAX_DESCRIPTOR_SIZE,
	HID_OUTPUT_REPORT,
	HID_REQ_GET_REPORT,
	HID_REQ_SET_REPORT,
	HIDIOCGFEATURE,
	HIDIOCGINPUT,
	HIDIOCGOUTPUT,
	HIDIOCGRAWINFO,
	HIDIOCGRAWNAME,
	HIDIOCGRAWPHYS,
	HIDIOCGRAWUNIQ,
	HIDIOCGRDESC,
	HIDIOCGRDESCSIZE,
	HIDIOCREVOKE,
	HIDIOCSFEATURE,
	HIDIOCSINPUT,
	HIDIOCSOUTPUT,
	HIDRAW_BUFFER_SIZE,
	HIDRAW_MAX_DEVICES,
} from '@zenfs/linux/uapi/hidraw';
import { _IOC_SIZE } from '@zenfs/linux/uapi/ioctl';
import { Exception, withErrno } from 'kerium';
import type { DevT } from '../../device.js';
import { Device } from '../../device.js';
import * as char_dev from '../../fs/char_dev.js';
import { CharDevice } from '../../fs/char_dev.js';
import type { DeviceFile, DeviceIoctl, DeviceIoctlContext, FileOperations } from '../../fs/devtmpfs.js';
import { EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLOUT } from '../../fs/devtmpfs.js';
import { WaitQueue } from '../../wait.js';
import { Class } from '../base/class.js';
import type { HidDevice } from './hid.js';
import { hid_hw_close, hid_hw_open, hid_hw_output_report, hid_hw_raw_request } from './hid.js';
import { HID_MAX_BUFFER_SIZE } from './parser.js';

/** `/sys/class/hidraw` */
export const hidraw_class = new Class('hidraw');

/** An open file, i.e. `struct hidraw_list` */
interface HidrawList {
	readonly hidraw: Hidraw;
	/** Reports that haven't been read yet */
	readonly reports: Uint8Array[];
	/** Whether this counts towards the device being open */
	opened: boolean;
	revoked: boolean;
}

/** `struct hidraw` */
export class Hidraw extends Device {
	/** Whether the device is still there */
	public exist: boolean = true;

	public readonly wait = new WaitQueue();

	public readonly files = new Set<HidrawList>();

	public constructor(
		public readonly hid: HidDevice,
		dev_t: DevT
	) {
		super({ name: 'hidraw' + dev_t.minor, class: hidraw_class, parent: hid, dev_t });
	}
}

/** By minor. A device that is gone stays here until its last file is closed, so nothing else gets the number. */
const hidraw_table: (Hidraw | undefined)[] = Array.from({ length: HIDRAW_MAX_DEVICES });

function drop_file(list: HidrawList): void {
	const { hidraw } = list;
	hidraw.files.delete(list);
	free_minor(hidraw);
}

function free_minor(hidraw: Hidraw): void {
	if (!hidraw.exist && !hidraw.files.size) hidraw_table[hidraw.dev_t!.minor] = undefined;
}

/** @throws ENODEV when the device is gone or the file was revoked */
function device_of({ private_data: { hidraw, revoked } }: DeviceFile<HidrawList>): HidDevice {
	if (!hidraw.exist || revoked) throw withErrno('ENODEV');
	return hidraw.hid;
}

function check_length(length: number): void {
	if (length > HID_MAX_BUFFER_SIZE || length < 2) throw withErrno('EINVAL');
}

/** @param data the report, starting with its number or 0 */
async function hidraw_send_report(file: DeviceFile<HidrawList>, data: Uint8Array, type: HidReportType, nowait: boolean): Promise<number> {
	const hid = device_of(file);
	check_length(data.byteLength);
	if (nowait) throw withErrno('ENOTSUP');

	const report = data.slice();

	if (type == HID_OUTPUT_REPORT) {
		try {
			return await hid_hw_output_report(hid, report);
		} catch (error) {
			if (!(error instanceof Exception) || error.code != 'ENOSYS') throw error;
		}
	}

	return await hid_hw_raw_request(hid, report[0], report, type, HID_REQ_SET_REPORT);
}

async function hidraw_get_report(
	file: DeviceFile<HidrawList>,
	report_number: number,
	length: number,
	type: HidReportType,
	nowait: boolean
): Promise<Uint8Array> {
	const hid = device_of(file);
	check_length(length);
	if (nowait) throw withErrno('ENOTSUP');

	const report = new Uint8Array(length);
	const count = await hid_hw_raw_request(hid, report_number, report, type, HID_REQ_GET_REPORT);
	return report.subarray(0, count);
}

/** The memory a command points at */
function argument_of({ command }: DeviceIoctlContext, data: Uint8Array | undefined): Uint8Array {
	const length = _IOC_SIZE(command);
	if (!data || data.byteLength < length) throw withErrno('EFAULT');
	return data.subarray(0, length);
}

function send_report_ioctl(type: HidReportType): DeviceIoctl<HidrawList> {
	return (context, file, data?: Uint8Array) => hidraw_send_report(file, argument_of(context, data), type, context.nowait);
}

function get_report_ioctl(type: HidReportType): DeviceIoctl<HidrawList> {
	return (context, file, data?: Uint8Array) => {
		const argument = argument_of(context, data);
		return hidraw_get_report(file, argument[0], argument.byteLength, type, context.nowait);
	};
}

const hidraw_ops: FileOperations<HidrawList> = {
	async open(file) {
		const hidraw = hidraw_table[file.devt.minor];
		if (!hidraw?.exist) throw withErrno('ENODEV');

		const list: HidrawList = { hidraw, reports: [], opened: false, revoked: false };
		hidraw.files.add(list);

		try {
			await hid_hw_open(hidraw.hid);
		} catch (error) {
			drop_file(list);
			throw error;
		}

		if (!hidraw.exist) {
			drop_file(list);
			await hid_hw_close(hidraw.hid);
			throw withErrno('ENODEV');
		}

		list.opened = true;
		file.private_data = list;
	},
	release({ private_data: list }) {
		drop_file(list);
		if (list.hidraw.exist) return hid_hw_close(list.hidraw.hid);
	},
	read({ private_data: { hidraw, reports, revoked } }, buffer, start, end) {
		if (revoked) throw withErrno('ENODEV');

		const report = reports.shift();
		if (!report) throw withErrno(hidraw.exist ? 'EAGAIN' : 'EIO');

		const data = report.subarray(0, end - start);
		buffer.set(data);
		return data.byteLength;
	},
	write: (file, buffer, offset, nowait) => hidraw_send_report(file, buffer, HID_OUTPUT_REPORT, nowait),
	poll({ private_data: { hidraw, reports, revoked } }) {
		return EPOLLOUT | (reports.length ? EPOLLIN : 0) | (!hidraw.exist || revoked ? EPOLLERR | EPOLLHUP : 0);
	},
	poll_wait: ({ private_data }) => private_data.hidraw.wait,
	ioctl: {
		[HIDIOCGRDESCSIZE]: (context, file) => device_of(file).descriptor.byteLength,
		[HIDIOCGRDESC](context, file, argument?: HidrawDescriptorFields): HidrawDescriptorFields {
			const { descriptor } = device_of(file);
			if (!argument) throw withErrno('EFAULT');
			if (argument.size > HID_MAX_DESCRIPTOR_SIZE - 1) throw withErrno('EINVAL');
			return { size: argument.size, value: descriptor.slice(0, argument.size) };
		},
		[HIDIOCGRAWINFO](context, file) {
			const { bustype, vendor, product } = device_of(file);
			return { bustype, vendor, product };
		},
		[HIDIOCGRAWNAME(0)]: (context, file) => device_of(file).hid_name,
		[HIDIOCGRAWPHYS(0)]: (context, file) => device_of(file).phys,
		[HIDIOCGRAWUNIQ(0)]: (context, file) => device_of(file).uniq,
		[HIDIOCSFEATURE(0)]: send_report_ioctl(HID_FEATURE_REPORT),
		[HIDIOCGFEATURE(0)]: get_report_ioctl(HID_FEATURE_REPORT),
		[HIDIOCSINPUT(0)]: send_report_ioctl(HID_INPUT_REPORT),
		[HIDIOCGINPUT(0)]: get_report_ioctl(HID_INPUT_REPORT),
		[HIDIOCSOUTPUT(0)]: send_report_ioctl(HID_OUTPUT_REPORT),
		[HIDIOCGOUTPUT(0)]: get_report_ioctl(HID_OUTPUT_REPORT),
		[HIDIOCREVOKE](context, file, argument?: number) {
			device_of(file);
			if (argument) throw withErrno('EINVAL');
			file.private_data.revoked = true;
		},
	},
};

/** Queue a report for every file that has room for it */
export function hidraw_report_event({ hidraw }: HidDevice, data: Uint8Array): void {
	if (!hidraw) return;

	for (const { reports, revoked } of hidraw.files) {
		if (!revoked && reports.length < HIDRAW_BUFFER_SIZE - 1) reports.push(data);
	}

	hidraw.wait.wake_up();
}

let first_devt: DevT | undefined;

const hidraw_cdev = new CharDevice(hidraw_ops);

/**
 * Give a device a `/dev/hidraw<n>`.
 * @throws EINVAL when there are no numbers left
 */
export function hidraw_connect(hid: HidDevice): void {
	const minor = hidraw_table.indexOf(undefined);
	if (minor < 0 || !first_devt) throw withErrno('EINVAL');

	const hidraw = new Hidraw(hid, { major: first_devt.major, minor });
	hidraw.register();
	hidraw_table[minor] = hidraw;
	hid.hidraw = hidraw;
}

/** Take away a device's `/dev/hidraw<n>`. Files that are still open stop working right away. */
export async function hidraw_disconnect(hid: HidDevice): Promise<void> {
	const { hidraw } = hid;
	if (!hidraw) return;
	delete hid.hidraw;

	hidraw.exist = false;
	const closing = [...hidraw.files].filter(list => list.opened).map(() => hid_hw_close(hid));
	hidraw.wait.wake_up();
	hidraw.unregister();
	free_minor(hidraw);
	await Promise.all(closing);
}

/** @internal */
export function hidraw_init(): void {
	first_devt = char_dev.alloc_region(0, HIDRAW_MAX_DEVICES, 'hidraw');
	hidraw_cdev.add(first_devt, HIDRAW_MAX_DEVICES);
}

/** @internal */
export function hidraw_exit(): void {
	hidraw_cdev.del();
	if (first_devt) char_dev.unregister_region(first_devt, HIDRAW_MAX_DEVICES);
	first_devt = undefined;
}
