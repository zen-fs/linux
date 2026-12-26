// SPDX-License-Identifier: LGPL-3.0-or-later
import { O_NONBLOCK } from '@zenfs/core/constants';
import { withErrno } from 'kerium';
import type { DeviceAttribute } from '../../device.js';
import { parse_bool } from '../../param.js';
import { WaitQueue } from '../../wait.js';
import type { IIOScanChannel, IIOScanType } from './channel.js';
import { channel_name, format_scan_type, scan_type_size } from './channel.js';

/** The raw value of each channel, by scan index */
export type IIOSamples = readonly (number | readonly number[])[];

function parse_unsigned(text: string): number {
	if (!/^\+?\d+\n?$/.test(text)) throw withErrno('EINVAL');
	const value = Number(text);
	if (value > 0xffffffff) throw withErrno('ERANGE');
	return value;
}

function put_element(view: DataView, offset: number, value: bigint, { storagebits, realbits, shift = 0, endianness }: IIOScanType): void {
	const bits = BigInt.asUintN(realbits, value) << BigInt(shift);
	const little_endian = endianness != 'be';

	switch (storagebits) {
		case 8:
			return view.setUint8(offset, Number(bits));
		case 16:
			return view.setUint16(offset, Number(bits), little_endian);
		case 32:
			return view.setUint32(offset, Number(bits), little_endian);
		case 64:
			return view.setBigUint64(offset, bits, little_endian);
	}
}

export interface IIOBufferInit {
	channels: readonly IIOScanChannel[];
	/** Start capturing. The buffer stays disabled if this throws. */
	enable(this: void): void;
	disable(this: void): void;
}

/** A queue of scans, i.e. `struct iio_buffer` as `kfifo_buf` implements it */
export class IIOBuffer {
	public readonly queue = new WaitQueue();

	/** How many scans to keep, which is rounded up to a power of two */
	public length: number = 2;

	/** How many scans to wait for */
	public watermark: number = 1;

	public active: boolean = false;

	/** How big a scan is, or 0 before the buffer has been enabled */
	public bytes_per_scan: number = 0;

	protected readonly enabled_channels = new Set<IIOScanChannel>();

	protected scans: Uint8Array[] = [];

	/** The channels in a scan, and where they are in it */
	protected layout: { channel: IIOScanChannel; offset: number }[] = [];

	public constructor(protected readonly init: IIOBufferInit) {}

	public get available(): number {
		return this.scans.length;
	}

	/** i.e. `iio_compute_scan_bytes` */
	protected update_layout(): void {
		this.layout = [];
		let end = 0;
		let largest = 1;

		for (const channel of [...this.enabled_channels].sort((a, b) => a.scan_index - b.scan_index)) {
			const size = scan_type_size(channel.scan_type);
			const offset = Math.ceil(end / size) * size;
			this.layout.push({ channel, offset });
			end = offset + size;
			largest = Math.max(largest, size);
		}

		this.bytes_per_scan = Math.ceil(end / largest) * largest;
	}

	/** @throws EINVAL when no channel other than the timestamp is enabled */
	public enable(): void {
		if (this.active) return;
		if (![...this.enabled_channels].some(channel => channel.type != 'timestamp')) throw withErrno('EINVAL');

		this.update_layout();
		this.scans = [];
		this.init.enable();
		this.active = true;
	}

	public disable(): void {
		if (!this.active) return;
		this.active = false;
		this.init.disable();
		this.queue.wake_up();
	}

	/** Add a scan, which is lost when there is no room for it */
	public push(samples: IIOSamples, timestamp: bigint): void {
		if (!this.active || this.scans.length >= 2 ** Math.ceil(Math.log2(this.length))) return;

		const scan = new Uint8Array(this.bytes_per_scan);
		const view = new DataView(scan.buffer);

		for (const { channel, offset } of this.layout) {
			const { scan_type, type, scan_index } = channel;
			const values = type == 'timestamp' ? [timestamp] : [samples[scan_index]].flat().map(BigInt);
			for (const [i, value] of values.entries()) put_element(view, offset + (i * scan_type.storagebits) / 8, value, scan_type);
		}

		this.scans.push(scan);
		this.queue.wake_up();
	}

	/** Whether there is as much as `wanted`, or anything at all once nothing more is coming, i.e. `iio_buffer_ready` */
	public ready(wanted: number = this.watermark): boolean {
		return this.available >= (this.active ? wanted : Math.min(wanted, 1));
	}

	public read_ready(count: number, flags: number): boolean {
		if (!this.bytes_per_scan || flags & O_NONBLOCK) return true;
		return this.ready(Math.min(Math.floor(count / this.bytes_per_scan), this.watermark));
	}

	/**
	 * Take as many scans as fit.
	 * @returns how many bytes that was
	 */
	public read(into: Uint8Array): number {
		if (!this.bytes_per_scan) return 0;
		if (into.byteLength < this.bytes_per_scan) throw withErrno('EINVAL');
		if (!this.scans.length) throw withErrno('EAGAIN');

		const taken = this.scans.splice(0, Math.floor(into.byteLength / this.bytes_per_scan));
		for (const [i, scan] of taken.entries()) into.set(scan, i * this.bytes_per_scan);
		return taken.length * this.bytes_per_scan;
	}

	protected assert_inactive(): void {
		if (this.active) throw withErrno('EBUSY');
	}

	/** The attributes of `buffer` */
	public get attrs(): Record<string, DeviceAttribute> {
		return {
			length: {
				mode: 0o644,
				show: () => this.length + '\n',
				store: text => {
					const length = parse_unsigned(text);
					if (length == this.length) return;
					this.assert_inactive();
					this.length = Math.max(length, 2);
					this.watermark = Math.min(this.watermark, this.length);
				},
			},
			enable: {
				mode: 0o644,
				show: () => Number(this.active) + '\n',
				store: text => (parse_bool(text) ? this.enable() : this.disable()),
			},
			watermark: {
				mode: 0o644,
				show: () => this.watermark + '\n',
				store: text => {
					const watermark = parse_unsigned(text);
					if (!watermark || watermark > this.length) throw withErrno('EINVAL');
					this.assert_inactive();
					this.watermark = watermark;
				},
			},
			data_available: { mode: 0o444, show: () => this.available + '\n' },
			direction: { mode: 0o444, show: () => 'in\n' },
		};
	}

	/** The attributes of `scan_elements` */
	public get scan_attrs(): Record<string, DeviceAttribute> {
		const attrs: Record<string, DeviceAttribute> = {};

		for (const channel of this.init.channels) {
			const name = channel_name(channel);
			attrs[name + '_index'] = { mode: 0o444, show: () => channel.scan_index + '\n' };
			attrs[name + '_type'] = { mode: 0o444, show: () => format_scan_type(channel.scan_type) };
			attrs[name + '_en'] = {
				mode: 0o644,
				show: () => Number(this.enabled_channels.has(channel)) + '\n',
				store: text => {
					const enabled = parse_bool(text);
					this.assert_inactive();
					if (enabled) this.enabled_channels.add(channel);
					else this.enabled_channels.delete(channel);
				},
			};
		}

		return attrs;
	}
}
