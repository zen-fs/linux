// SPDX-License-Identifier: LGPL-3.0-or-later
import { IioIoctl } from '@zenfs/linux/uapi/iio';
import { withErrno } from 'kerium';
import type { DeviceAttribute, DeviceType, DevT } from '../../device.js';
import { Device } from '../../device.js';
import { alloc_region, CharDevice, unregister_region } from '../../fs/char_dev.js';
import type { FileOperations } from '../../fs/devtmpfs.js';
import { EPOLLERR, EPOLLHUP, EPOLLIN } from '../../fs/devtmpfs.js';
import { Module } from '../../module.js';
import { boot_time } from '../../timer.js';
import { BusType } from '../base/bus.js';
import type { IIOSamples } from './buffer.js';
import { IIOBuffer } from './buffer.js';
import type { IIOChannel, IIOChannelInfo, IIOScanChannel, IIOValue } from './channel.js';
import { channel_name, format_value, parse_value } from './channel.js';

/** How many devices there can be, i.e. `IIO_DEV_MAX` */
const max_devices = 256;

/** `/sys/bus/iio` */
export const iio_bus_type = new BusType('iio');

const iio_device_type: DeviceType = { name: 'iio_device', dev_attrs: {} };

/** The first device number for `/dev/iio:device<n>`, set while `industrialio` is loaded */
let first_dev_t: DevT | undefined;

const used_ids = new Set<number>();

/** The clocks a device can take timestamps from, and whether each counts from the epoch rather than from boot */
const clocks = {
	realtime: true,
	monotonic: false,
	monotonic_raw: false,
	realtime_coarse: true,
	monotonic_coarse: false,
	boottime: false,
	tai: true,
} as const;

export type IIOClock = keyof typeof clocks;

const is_clock = (name: string): name is IIOClock => Object.hasOwn(clocks, name);

/** @param time in milliseconds */
const microseconds = (time: number): bigint => BigInt(Math.round(time * 1000));

function has_scan_type(channel: IIOChannel): channel is IIOScanChannel {
	return channel.scan_index !== undefined && !!channel.scan_type;
}

export interface IIODeviceInit {
	/** What kind of sensor this is, which is not the name of the device */
	sensor_name: string;
	parent?: Device;
	owner?: Module;
	channels: readonly IIOChannel[];
	/** @param nowait whether the caller can't wait, so this has to finish right away or throw `ENOTSUP` before it has done anything */
	read_raw(this: void, channel: IIOChannel, info: IIOChannelInfo, nowait: boolean): IIOValue | Promise<IIOValue>;
	write_raw?(this: void, channel: IIOChannel, info: IIOChannelInfo, value: number): void;
	/** Start giving scans to `push_to_buffers`. The buffer stays disabled if this throws. */
	enable(this: void): void;
	disable(this: void): void;
}

/** An industrial I/O device, i.e. `struct iio_dev` */
export class IIODevice extends Device {
	/** What the device measures, as shown in its `name` attribute, i.e. `iio_dev->name` */
	public readonly sensor_name: string;

	public clock: IIOClock = 'realtime';

	public readonly buffer: IIOBuffer;

	protected readonly char_device: CharDevice;

	/** Set while a file is open, since there can only be one */
	protected busy: boolean = false;

	/** Set once the device is on its way out */
	protected gone: boolean = false;

	public constructor(init: IIODeviceInit) {
		super({ name: 'iio:device', parent: init.parent, bus: iio_bus_type, type: iio_device_type });

		this.sensor_name = init.sensor_name;
		this.buffer = new IIOBuffer({ channels: init.channels.filter(has_scan_type), enable: init.enable, disable: init.disable });
		this.char_device = new CharDevice(this.file_operations(), init.owner);
		this.attrs = this.device_attrs(init);

		this.groups = {
			buffer0: { ...this.buffer.attrs, ...this.buffer.scan_attrs },
			// From before a device could have more than one buffer
			buffer: this.buffer.attrs,
			scan_elements: this.buffer.scan_attrs,
		};
	}

	protected device_attrs({ channels, read_raw, write_raw }: IIODeviceInit): Record<string, DeviceAttribute> {
		const attrs: Record<string, DeviceAttribute> = { name: { mode: 0o444, show: () => this.sensor_name + '\n' } };

		for (const channel of channels) {
			const infos = [
				[channel_name(channel) + '_', channel.info_separate],
				[`in_${channel.type}_`, channel.info_shared_by_type],
				['', channel.info_shared_by_all],
			] as const;

			for (const [prefix, names = []] of infos) {
				for (const name of names) {
					attrs[prefix + name] ??= {
						mode: 0o644,
						show(nowait) {
							const value = read_raw(channel, name, nowait);
							return value instanceof Promise ? value.then(format_value) : format_value(value);
						},
						store(text) {
							if (!write_raw) throw withErrno('EINVAL');
							write_raw(channel, name, parse_value(text));
						},
					};
				}
			}
		}

		if (channels.some(channel => channel.type == 'timestamp')) {
			attrs.current_timestamp_clock = {
				mode: 0o644,
				show: () => this.clock + '\n',
				store: text => {
					const clock = text.replace(/\n$/, '');
					if (!is_clock(clock)) throw withErrno('EINVAL');
					if (this.buffer.active) throw withErrno('EBUSY');
					this.clock = clock;
				},
			};
		}

		return attrs;
	}

	protected file_operations(): FileOperations {
		const { buffer } = this;

		const assert_present = (): void => {
			if (this.gone) throw withErrno('ENODEV');
		};

		// Linux answers with this for devices without events, and libiio takes it to mean the legacy interface has to be used
		const unsupported = (): never => {
			throw withErrno('ENODEV');
		};

		return {
			open: () => {
				assert_present();
				if (this.busy) throw withErrno('EBUSY');
				this.busy = true;
			},
			release: () => void (this.busy = false),
			read: (file, into) => {
				assert_present();
				return buffer.read(into);
			},
			read_ready: (file, count) => buffer.read_ready(count, file.flags),
			poll: () => (this.gone ? EPOLLERR | EPOLLHUP : buffer.ready() ? EPOLLIN : 0),
			poll_wait: () => buffer.queue,
			ioctl: { [IioIoctl.GetBufferDescriptor]: unsupported, [IioIoctl.GetEventDescriptor]: unsupported },
		};
	}

	/**
	 * What the device's clock says, i.e. `iio_get_time_ns`.
	 * @param time a `DOMHighResTimeStamp`, so in milliseconds since the page started
	 * @returns nanoseconds
	 */
	public time_ns(time: number = performance.now()): bigint {
		const origin = microseconds(clocks[this.clock] ? performance.timeOrigin : -boot_time);
		return (origin + microseconds(time)) * 1000n;
	}

	/** i.e. `iio_push_to_buffers_with_timestamp` */
	public push_to_buffers(samples: IIOSamples, timestamp: bigint): void {
		this.buffer.push(samples, timestamp);
	}

	/** @throws ENODEV when `industrialio` isn't loaded */
	public override register(): void {
		if (this.registered) throw withErrno('EEXIST');
		if (this.gone || !first_dev_t) throw withErrno('ENODEV');

		let id = 0;
		while (used_ids.has(id)) id++;
		if (id >= max_devices) throw withErrno('ENOSPC');

		this.id = id;
		this.name = 'iio:device' + id;
		this.dev_t = { major: first_dev_t.major, minor: first_dev_t.minor + id };
		used_ids.add(id);

		try {
			this.char_device.add(this.dev_t, 1);
			super.register();
		} catch (error) {
			this.unregister();
			throw error;
		}
	}

	/** A device can't be registered again after this */
	public override unregister(): void {
		if (this.gone || this.id === undefined) return;
		this.gone = true;

		this.buffer.disable();
		this.buffer.queue.wake_up();

		super.unregister();
		this.char_device.del();
		used_ids.delete(this.id);
	}
}

/** The industrial I/O core */
export const industrialio: Module = new Module({
	name: 'industrialio',
	description: 'Industrial I/O core',
	license: 'LGPL-3.0-or-later',
	init() {
		first_dev_t = alloc_region(0, max_devices, 'iio');
	},
	exit() {
		if (first_dev_t) unregister_region(first_dev_t, max_devices);
		first_dev_t = undefined;
	},
});
