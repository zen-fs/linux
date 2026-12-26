// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Narrowing down the parameters of a PCM device until there is only one configuration left.
 * @see `<linux>/sound/core/pcm_native.c`
 */
import type { SndPcmAccess, SndPcmHwParams } from '@zenfs/linux/uapi/asound';
import { SndIntervalFlag, sndMaskWords, SndPcmFormat, SndPcmHwParam as Param, SndPcmSubformat } from '@zenfs/linux/uapi/asound';
import { withErrno } from 'kerium';
import { snd_pcm_format_linear, snd_pcm_format_physical_width, snd_pcm_format_width } from './pcm_misc.js';

const uint_max = 0xffffffff;

type MaskParam = Param.Access | Param.Format | Param.Subformat;
type IntervalParam = Exclude<Param, MaskParam>;

const mask_params: readonly MaskParam[] = [Param.Access, Param.Format, Param.Subformat];

const interval_params: readonly IntervalParam[] = [
	Param.SampleBits,
	Param.FrameBits,
	Param.Channels,
	Param.Rate,
	Param.PeriodTime,
	Param.PeriodSize,
	Param.PeriodBytes,
	Param.Periods,
	Param.BufferTime,
	Param.BufferSize,
	Param.BufferBytes,
	Param.TickTime,
];

const all_formats = Object.values(SndPcmFormat).filter(format => typeof format == 'number');

/** A range of numbers that a parameter can be, i.e. `struct snd_interval` */
export interface Interval {
	min: number;
	max: number;
	/** Whether the minimum isn't part of it */
	openmin: boolean;
	openmax: boolean;
	/** Whether it only has integers in it */
	integer: boolean;
	empty: boolean;
}

export function make_interval(init: Partial<Interval> = {}): Interval {
	return { min: 0, max: uint_max, openmin: false, openmax: false, integer: false, empty: false, ...init };
}

function is_empty({ min, max, openmin, openmax, empty }: Interval): boolean {
	return empty || min > max || (min == max && (openmin || openmax));
}

/** Whether there is only one integer in an interval */
function is_single({ min, max, openmin, openmax }: Interval): boolean {
	return min == max || (min + 1 == max && (openmin || openmax));
}

function interval_value({ min, max, openmin, openmax }: Interval): number {
	return openmin && !openmax ? max : min;
}

function includes({ min, max, openmin, openmax }: Interval, value: number): boolean {
	return (openmin ? min < value : min <= value) && (openmax ? value < max : value <= max);
}

/**
 * Leave only what is in both intervals, i.e. `snd_interval_refine`.
 * @returns whether that changed the first one
 * @throws EINVAL if nothing is left
 */
export function refine_interval(interval: Interval, other: Readonly<Interval>): boolean {
	if (interval.empty) throw withErrno('EINVAL');
	let changed = false;

	if (interval.min < other.min || (interval.min == other.min && !interval.openmin && other.openmin)) {
		interval.min = other.min;
		interval.openmin = other.openmin;
		changed = true;
	}

	if (interval.max > other.max || (interval.max == other.max && !interval.openmax && other.openmax)) {
		interval.max = other.max;
		interval.openmax = other.openmax;
		changed = true;
	}

	if (!interval.integer && other.integer) {
		interval.integer = true;
		changed = true;
	}

	if (interval.integer) {
		if (interval.openmin) interval.min++;
		if (interval.openmax) interval.max--;
		interval.openmin = interval.openmax = false;
	} else if (!interval.openmin && !interval.openmax && interval.min == interval.max) interval.integer = true;

	if (!is_empty(interval)) return changed;
	interval.empty = true;
	throw withErrno('EINVAL');
}

/** The products of two intervals, which can be bigger than what fits in an interval */
function multiply(first: Interval, second: Interval): Interval {
	return {
		min: first.min * second.min,
		max: first.max * second.max,
		openmin: first.openmin || second.openmin,
		openmax: first.openmax || second.openmax,
		integer: first.integer && second.integer,
		empty: first.empty || second.empty,
	};
}

function clamp(interval: Interval): Interval {
	return { ...interval, min: Math.min(interval.min, uint_max), max: Math.min(interval.max, uint_max) };
}

function divide_numbers(dividend: number, divisor: number): { quotient: number; exact: boolean } {
	const quotient = divisor ? Math.floor(dividend / divisor) : uint_max;
	return quotient >= uint_max ? { quotient: uint_max, exact: true } : { quotient, exact: dividend % divisor == 0 };
}

/** Bounds that aren't integers are rounded away from the middle, and left open */
function divide(dividend: Interval, divisor: Interval): Interval {
	const low = divide_numbers(dividend.min, divisor.max);
	const result = make_interval({
		min: low.quotient,
		openmin: !low.exact || dividend.openmin || divisor.openmax,
		empty: dividend.empty || divisor.empty,
	});
	if (!divisor.min) return result;

	const high = divide_numbers(dividend.max, divisor.min);
	result.max = high.exact ? high.quotient : high.quotient + 1;
	result.openmax = !high.exact || dividend.openmax || divisor.openmin;
	return result;
}

/** The smallest interval that has everything in a list that is also in `interval` */
function range_of_list(interval: Interval, list: readonly number[]): Interval {
	const possible = list.filter(value => includes(interval, value));
	if (!possible.length) throw withErrno('EINVAL');
	return make_interval({ min: Math.min(...possible), max: Math.max(...possible) });
}

/** Which of up to 256 values a parameter can be, i.e. `struct snd_mask` */
export type Mask = Uint32Array;

export function mask_of(values: Iterable<number>): Mask {
	const mask = new Uint32Array(sndMaskWords);
	for (const value of values) mask[value >> 5] |= 1 << (value & 31);
	return mask;
}

export function test_mask(mask: Mask, value: number): boolean {
	return !!(mask[value >> 5] & (1 << (value & 31)));
}

function mask_values(mask: Mask): number[] {
	return Array.from({ length: mask.length * 32 }, (_, i) => i).filter(value => test_mask(mask, value));
}

/**
 * Leave only what is in both masks, i.e. `snd_mask_refine`.
 * @returns whether that changed the first one
 * @throws EINVAL if nothing is left
 */
function refine_mask(mask: Mask, other: Mask): boolean {
	const changed = mask.some((word, i) => word & ~other[i]);
	for (const [i, word] of other.entries()) mask[i] &= word;
	if (mask.every(word => !word)) throw withErrno('EINVAL');
	return changed;
}

const words_per_interval = 3;

/** What is left of the configurations, i.e. `struct snd_pcm_hw_params` */
export class PcmHwParams {
	public readonly flags: number;

	/** Which parameters to refine, as `1 << Param` */
	public rmask: number;

	/** Which parameters changed */
	public cmask: number;

	/** `SndPcmInfoFlag`s */
	public info: number;
	/** How many bits of a sample are used */
	public msbits: number;
	public rate_num: number;
	public rate_den: number;
	/** In frames */
	public fifo_size: number;

	protected readonly masks: Record<MaskParam, Mask>;
	protected readonly intervals: Record<IntervalParam, Interval>;

	public constructor(protected readonly source: SndPcmHwParams) {
		const { flags, rmask, cmask, info, msbits, rate_num, rate_den, fifo_size, masks, intervals } = source;
		this.flags = flags;
		this.rmask = rmask;
		this.cmask = cmask;
		this.info = info;
		this.msbits = msbits;
		this.rate_num = rate_num;
		this.rate_den = rate_den;
		this.fifo_size = fifo_size;

		const words = Uint32Array.from(masks);
		this.masks = Object.fromEntries(
			mask_params.map((param, i) => [param, words.slice(i * sndMaskWords, (i + 1) * sndMaskWords)])
		) as typeof this.masks;

		this.intervals = Object.fromEntries(
			interval_params.map((param, i) => {
				const [min, max, bits] = Array.from(intervals).slice(i * words_per_interval);
				const interval: Interval = {
					min,
					max,
					openmin: !!(bits & SndIntervalFlag.OpenMin),
					openmax: !!(bits & SndIntervalFlag.OpenMax),
					integer: !!(bits & SndIntervalFlag.Integer),
					empty: !!(bits & SndIntervalFlag.Empty),
				};
				return [param, interval];
			})
		) as typeof this.intervals;
	}

	/** Put everything back into the structure, which keeps what is reserved in it */
	public to_struct(): SndPcmHwParams {
		const { flags, rmask, cmask, info, msbits, rate_num, rate_den, fifo_size } = this;
		const masks = mask_params.flatMap(param => Array.from(this.masks[param]));
		const intervals = interval_params.flatMap(param => {
			const { min, max, openmin, openmax, integer, empty } = this.intervals[param];
			const bits =
				(openmin ? SndIntervalFlag.OpenMin : 0) |
				(openmax ? SndIntervalFlag.OpenMax : 0) |
				(integer ? SndIntervalFlag.Integer : 0) |
				(empty ? SndIntervalFlag.Empty : 0);
			return [min, max, bits];
		});
		return Object.assign(this.source, { flags, rmask, cmask, info, msbits, rate_num, rate_den, fifo_size, masks, intervals });
	}

	public mask(param: MaskParam): Mask {
		return this.masks[param];
	}

	public interval(param: IntervalParam): Interval {
		return this.intervals[param];
	}

	/** What a parameter with only one possibility left is, i.e. `params_*` */
	public value(param: Param): number {
		return is_mask(param) ? mask_values(this.masks[param])[0] : interval_value(this.intervals[param]);
	}

	public get access(): SndPcmAccess {
		return this.value(Param.Access);
	}

	public get format(): SndPcmFormat {
		return this.value(Param.Format);
	}

	/** The only format that is left, if there is only one */
	public single_format(): SndPcmFormat | undefined {
		const formats = mask_values(this.masks[Param.Format]);
		return formats.length == 1 ? formats[0] : undefined;
	}

	/** The only value of an interval that is left, if there is only one */
	public single_value(param: IntervalParam): number | undefined {
		const interval = this.intervals[param];
		return is_single(interval) ? interval_value(interval) : undefined;
	}

	/** Leave only the first possibility for a parameter, or the last, i.e. `_snd_pcm_hw_param_first` */
	public narrow(param: Param, last: boolean): void {
		if (is_mask(param)) {
			const values = mask_values(this.masks[param]);
			if (!values.length) throw withErrno('EINVAL');
			if (values.length == 1) return;
			this.masks[param].set(mask_of([last ? values.at(-1)! : values[0]]));
		} else {
			const interval = this.intervals[param];
			if (interval.empty) throw withErrno('EINVAL');
			if (is_single(interval)) return;

			const { min, max, openmin, openmax } = interval;
			if (last) {
				interval.min = openmax ? max - 1 : max;
				interval.openmin = openmin && interval.min <= min;
			} else {
				interval.max = openmin ? min + 1 : min;
				interval.openmax = openmax && interval.max >= max;
			}
		}

		this.rmask |= 1 << param;
		this.cmask |= 1 << param;
	}
}

function is_mask(param: Param): param is MaskParam {
	return param <= Param.Subformat;
}

/** Narrows a parameter down to what others allow, i.e. `struct snd_pcm_hw_rule` */
interface Rule {
	/** The parameter it is about. Nobody is told that it changed when this is left out. */
	param?: Param;
	/** What it depends on */
	dependencies: readonly Param[];
	/** @returns whether anything changed */
	apply(params: PcmHwParams): boolean;
}

/** What every configuration a substream can have satisfies, i.e. `struct snd_pcm_hw_constraints` */
export class PcmHwConstraints {
	protected readonly masks: Record<MaskParam, Mask>;
	protected readonly intervals: Record<IntervalParam, Interval>;
	protected readonly rules: Rule[] = [];

	/** Starts with how the parameters depend on each other, i.e. `snd_pcm_hw_constraints_init` */
	public constructor() {
		const any = Array.from({ length: sndMaskWords * 32 }, (_, i) => i);
		this.masks = Object.fromEntries(mask_params.map(param => [param, mask_of(any)])) as typeof this.masks;
		this.intervals = Object.fromEntries(interval_params.map(param => [param, make_interval()])) as typeof this.intervals;

		for (const param of [Param.Channels, Param.BufferSize, Param.BufferBytes, Param.PeriodBytes, Param.SampleBits, Param.FrameBits] as const)
			this.integer(param);

		this.add_rule({
			param: Param.Format,
			dependencies: [Param.SampleBits],
			apply(params) {
				const { min, max } = params.interval(Param.SampleBits);
				const wrong = all_formats.filter(format => {
					const bits = snd_pcm_format_physical_width(format);
					return bits && (bits < min || bits > max);
				});
				const removed = mask_of(wrong);
				return refine_mask(
					params.mask(Param.Format),
					removed.map(word => ~word)
				);
			},
		});

		this.add_rule({
			param: Param.SampleBits,
			dependencies: [Param.Format, Param.SampleBits],
			apply(params) {
				const formats = all_formats.filter(format => test_mask(params.mask(Param.Format), format));
				const widths = formats.flatMap(format => snd_pcm_format_physical_width(format) ?? []);
				const range = make_interval({ min: Math.min(uint_max, ...widths), max: Math.max(0, ...widths), integer: true });
				return refine_interval(params.interval(Param.SampleBits), range);
			},
		});

		this.quotient(Param.SampleBits, Param.FrameBits, Param.Channels);
		this.product(Param.FrameBits, Param.SampleBits, Param.Channels);
		this.quotient(Param.FrameBits, Param.PeriodBytes, Param.PeriodSize, 8);
		this.quotient(Param.FrameBits, Param.BufferBytes, Param.BufferSize, 8);
		this.quotient(Param.Channels, Param.FrameBits, Param.SampleBits);
		this.quotient(Param.Rate, Param.PeriodSize, Param.PeriodTime, 1e6);
		this.quotient(Param.Rate, Param.BufferSize, Param.BufferTime, 1e6);
		this.quotient(Param.Periods, Param.BufferSize, Param.PeriodSize);
		this.quotient(Param.PeriodSize, Param.BufferSize, Param.Periods);
		this.quotient(Param.PeriodSize, Param.PeriodBytes, Param.FrameBits, 8);
		this.product(Param.PeriodSize, Param.PeriodTime, Param.Rate, 1e6);
		this.product(Param.BufferSize, Param.PeriodSize, Param.Periods);
		this.quotient(Param.BufferSize, Param.BufferBytes, Param.FrameBits, 8);
		this.product(Param.BufferSize, Param.BufferTime, Param.Rate, 1e6);
		this.product(Param.PeriodBytes, Param.PeriodSize, Param.FrameBits, 8);
		this.product(Param.BufferBytes, Param.BufferSize, Param.FrameBits, 8);
		this.quotient(Param.PeriodTime, Param.PeriodSize, Param.Rate, 1e6);
		this.quotient(Param.BufferTime, Param.BufferSize, Param.Rate, 1e6);
	}

	public add_rule(rule: Rule): void {
		this.rules.push(rule);
	}

	/** `param` is `first * second / divisor` */
	protected product(param: IntervalParam, first: IntervalParam, second: IntervalParam, divisor?: number): void {
		this.add_rule({
			param,
			dependencies: [first, second],
			apply(params) {
				const product = multiply(params.interval(first), params.interval(second));
				const range = divisor ? divide(product, make_interval({ min: divisor, max: divisor })) : clamp(product);
				return refine_interval(params.interval(param), range);
			},
		});
	}

	/** `param` is `dividend * factor / divisor` */
	protected quotient(param: IntervalParam, dividend: IntervalParam, divisor: IntervalParam, factor: number = 1): void {
		this.add_rule({
			param,
			dependencies: [dividend, divisor],
			apply(params) {
				const scaled = multiply(params.interval(dividend), make_interval({ min: factor, max: factor }));
				return refine_interval(params.interval(param), divide(scaled, params.interval(divisor)));
			},
		});
	}

	/** Only allow some values of a mask, i.e. `snd_pcm_hw_constraint_mask` */
	public mask(param: MaskParam, values: Iterable<number>): void {
		refine_mask(this.masks[param], mask_of(values));
	}

	/** i.e. `snd_pcm_hw_constraint_minmax` */
	public minmax(param: IntervalParam, min: number, max: number = uint_max): void {
		refine_interval(this.intervals[param], make_interval({ min, max }));
	}

	/** i.e. `snd_pcm_hw_constraint_integer` */
	public integer(param: IntervalParam): void {
		this.intervals[param].integer = true;
	}

	/** Only allow what is in a list, i.e. `snd_pcm_hw_constraint_list` */
	public list(param: IntervalParam, list: readonly number[]): void {
		this.add_rule({
			param,
			dependencies: [param],
			apply: params => refine_interval(params.interval(param), range_of_list(params.interval(param), list)),
		});
	}

	/** Which subformats there are depends on the formats, i.e. `snd_pcm_hw_constraint_subformats` */
	public subformats(): void {
		this.add_rule({
			dependencies: [Param.Subformat, Param.Format],
			apply(params) {
				const has_linear = all_formats.some(format => test_mask(params.mask(Param.Format), format) && snd_pcm_format_linear(format));
				const subformats = has_linear ? [SndPcmSubformat.STD, SndPcmSubformat.MSBITS_MAX] : [SndPcmSubformat.STD];
				return refine_mask(params.mask(Param.Subformat), mask_of(subformats));
			},
		});
	}

	/**
	 * Remove every configuration that isn't possible, i.e. `snd_pcm_hw_refine`.
	 * @throws EINVAL if none are left
	 */
	public refine(params: PcmHwParams): void {
		const requested = (param: Param): boolean => !!(params.rmask & (1 << param));

		params.info = params.fifo_size = 0;
		if (requested(Param.SampleBits)) params.msbits = 0;
		if (requested(Param.Rate)) params.rate_num = params.rate_den = 0;

		for (const param of mask_params) {
			if (params.mask(param).every(word => !word)) throw withErrno('EINVAL');
			if (requested(param) && refine_mask(params.mask(param), this.masks[param])) params.cmask |= 1 << param;
		}

		for (const param of interval_params) {
			if (params.interval(param).empty) throw withErrno('EINVAL');
			if (requested(param) && refine_interval(params.interval(param), this.intervals[param])) params.cmask |= 1 << param;
		}

		this.apply_rules(params);
		params.rmask = 0;
	}

	/** Apply rules until none of them change anything. One is only needed after something it depends on changed. */
	protected apply_rules(params: PcmHwParams): void {
		const changed_at = Array.from<unknown, number>({ length: Param.TickTime + 1 }, (_, param) => (params.rmask & (1 << param) ? 1 : 0));
		const applied_at = this.rules.map(() => 0);

		let stamp = 2;
		let again = true;
		while (again) {
			again = false;
			for (const [i, rule] of this.rules.entries()) {
				const { param, dependencies } = rule;
				if (!dependencies.some(dependency => changed_at[dependency] > applied_at[i])) continue;

				if (rule.apply(params) && param !== undefined) {
					params.cmask |= 1 << param;
					changed_at[param] = stamp;
					again = true;
				}
				applied_at[i] = stamp++;
			}
		}
	}

	/**
	 * Leave only one configuration, i.e. `snd_pcm_hw_params_choose`.
	 * That is the one with the first of everything, except for the buffer, which is as big as it can be.
	 */
	public choose(params: PcmHwParams): void {
		const order = [Param.Access, Param.Format, Param.Subformat, Param.Channels, Param.Rate, Param.PeriodTime, Param.BufferSize, Param.TickTime];
		for (const param of order) {
			params.narrow(param, param == Param.BufferSize);
			if (params.rmask) this.refine(params);
		}
	}
}

/** Fill in what follows from parameters that only have one possibility left, i.e. `fixup_unreferenced_params` */
export function fixup_params(params: PcmHwParams, info: number): void {
	const format = params.single_format();

	if (!params.msbits) {
		params.msbits = (format === undefined ? undefined : snd_pcm_format_width(format)) ?? params.single_value(Param.SampleBits) ?? 0;
	}

	if (params.msbits && format !== undefined && snd_pcm_format_linear(format) && snd_pcm_format_width(format) != params.msbits) {
		const subformat = params.mask(Param.Subformat);
		subformat[0] &= ~(1 << SndPcmSubformat.MSBITS_MAX);
		if (subformat.every(word => !word)) throw withErrno('EINVAL');
	}

	if (!params.rate_den) {
		const rate = params.single_value(Param.Rate);
		if (rate !== undefined) Object.assign(params, { rate_num: rate, rate_den: 1 });
	}

	params.info ||= info;
}
