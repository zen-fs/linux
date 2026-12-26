// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';

/** What a channel measures, i.e. `enum iio_chan_type` */
export type IIOChannelType =
	| 'voltage'
	| 'current'
	| 'power'
	| 'accel'
	| 'anglvel'
	| 'magn'
	| 'illuminance'
	| 'intensity'
	| 'proximity'
	| 'temp'
	| 'incli'
	| 'rot'
	| 'angl'
	| 'timestamp'
	| 'capacitance'
	| 'altvoltage'
	| 'cct'
	| 'pressure'
	| 'humidityrelative'
	| 'activity'
	| 'steps'
	| 'energy'
	| 'distance'
	| 'velocity'
	| 'concentration'
	| 'resistance'
	| 'ph'
	| 'uvindex'
	| 'electricalconductivity'
	| 'count'
	| 'index'
	| 'gravity'
	| 'positionrelative'
	| 'phase'
	| 'massconcentration'
	| 'deltaangl'
	| 'deltavelocity'
	| 'colortemp'
	| 'chromaticity'
	| 'attention'
	| 'altcurrent'
	| 'coverage'
	| 'volumeflow'
	| 'frequency';

/** Something about a channel that has an attribute, by the end of the attribute's name, i.e. `enum iio_chan_info_enum` */
export type IIOChannelInfo =
	| 'raw'
	| 'input'
	| 'scale'
	| 'offset'
	| 'calibscale'
	| 'calibbias'
	| 'sampling_frequency'
	| 'integration_time'
	| 'hysteresis'
	| 'oversampling_ratio';

/** How a channel is stored in a scan, i.e. `struct iio_scan_type` */
export interface IIOScanType {
	/** `s` for signed, `u` for unsigned */
	sign: 's' | 'u';
	/** How many bits of the value are valid */
	realbits: number;
	/** How many bits the value takes up */
	storagebits: 8 | 16 | 32 | 64;
	/** How far the value is shifted left in those */
	shift?: number;
	/** How many values the channel has */
	repeat?: number;
	/** @default 'le' */
	endianness?: 'le' | 'be';
}

/** i.e. `struct iio_chan_spec` */
export interface IIOChannel {
	type: IIOChannelType;
	/** Tells channels of the same type apart, e.g. `x` or `quaternion` */
	modifier?: string;
	/** The number of the channel, if its type is numbered */
	index?: number;
	/** Where the channel goes in a scan. Channels without one can't be buffered. */
	scan_index?: number;
	scan_type?: IIOScanType;
	info_separate?: readonly IIOChannelInfo[];
	info_shared_by_type?: readonly IIOChannelInfo[];
	info_shared_by_all?: readonly IIOChannelInfo[];
}

/** A channel that can be in a scan */
export type IIOScanChannel = IIOChannel & Required<Pick<IIOChannel, 'scan_index' | 'scan_type'>>;

/** The channel for the time of a scan, i.e. `IIO_CHAN_SOFT_TIMESTAMP`. Its index has to be the last. */
export function timestamp_channel(scan_index: number): IIOChannel {
	return { type: 'timestamp', scan_index, scan_type: { sign: 's', realbits: 64, storagebits: 64 } };
}

/** An integer, several of them, or a value with a fixed number of digits after the decimal point */
export type IIOValue = number | readonly number[] | { value: number; digits: 6 | 9 };

/** i.e. `iio_format_value` */
export function format_value(value: IIOValue): string {
	if (typeof value == 'number') return value + '\n';
	if ('digits' in value) return value.value.toFixed(value.digits) + '\n';
	return value.map(element => element + ' ').join('') + '\n';
}

/** i.e. `iio_str_to_fixpoint` */
export function parse_value(text: string): number {
	if (!/^[+-]?(\d+\.?\d*|\.\d+)\n?$/.test(text)) throw withErrno('EINVAL');
	return Number(text);
}

export function channel_name({ type, index, modifier }: IIOChannel): string {
	return `in_${type}${index ?? ''}${modifier ? '_' + modifier : ''}`;
}

/** What `scan_elements/<channel>_type` shows */
export function format_scan_type({ endianness = 'le', sign, realbits, storagebits, repeat = 1, shift = 0 }: IIOScanType): string {
	return `${endianness}:${sign}${realbits}/${storagebits}${repeat > 1 ? 'X' + repeat : ''}>>${shift}\n`;
}

/** How many bytes a channel takes up in a scan, which is also what it is aligned to */
export function scan_type_size({ storagebits, repeat = 1 }: IIOScanType): number {
	return (storagebits / 8) * 2 ** Math.ceil(Math.log2(repeat));
}
