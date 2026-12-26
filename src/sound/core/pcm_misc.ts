// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What the sample formats look like.
 * @see `<linux>/sound/core/pcm_misc.c`
 */
import * as asound from '@zenfs/linux/uapi/asound';

interface FormatData {
	/** How many bits of a sample are used */
	width: number;
	/** How many bits a sample takes up */
	physical_width: number;
	/** Whether samples are integers that are proportional to the amplitude */
	linear: boolean;
	/** The bytes of a sample without any sound, when they aren't all zero */
	silence?: number[];
}

function linear(width: number, physical_width: number, silence?: number[]): FormatData {
	return { width, physical_width, linear: true, silence };
}

function other(width: number, physical_width: number, silence?: number[]): FormatData {
	return { width, physical_width, linear: false, silence };
}

const dsd = 0x69;

const formats: Partial<Record<asound.PcmFormat, FormatData>> = {
	[asound.PcmFormat.S8]: linear(8, 8),
	[asound.PcmFormat.U8]: linear(8, 8, [0x80]),
	[asound.PcmFormat.S16_LE]: linear(16, 16),
	[asound.PcmFormat.S16_BE]: linear(16, 16),
	[asound.PcmFormat.U16_LE]: linear(16, 16, [0, 0x80]),
	[asound.PcmFormat.U16_BE]: linear(16, 16, [0x80, 0]),
	[asound.PcmFormat.S24_LE]: linear(24, 32),
	[asound.PcmFormat.S24_BE]: linear(24, 32),
	[asound.PcmFormat.U24_LE]: linear(24, 32, [0, 0, 0x80, 0]),
	[asound.PcmFormat.U24_BE]: linear(24, 32, [0, 0x80, 0, 0]),
	[asound.PcmFormat.S32_LE]: linear(32, 32),
	[asound.PcmFormat.S32_BE]: linear(32, 32),
	[asound.PcmFormat.U32_LE]: linear(32, 32, [0, 0, 0, 0x80]),
	[asound.PcmFormat.U32_BE]: linear(32, 32, [0x80, 0, 0, 0]),
	[asound.PcmFormat.FLOAT_LE]: other(32, 32),
	[asound.PcmFormat.FLOAT_BE]: other(32, 32),
	[asound.PcmFormat.FLOAT64_LE]: other(64, 64),
	[asound.PcmFormat.FLOAT64_BE]: other(64, 64),
	[asound.PcmFormat.IEC958_SUBFRAME_LE]: other(32, 32),
	[asound.PcmFormat.IEC958_SUBFRAME_BE]: other(32, 32),
	[asound.PcmFormat.MU_LAW]: other(8, 8, [0x7f]),
	[asound.PcmFormat.A_LAW]: other(8, 8, [0x55]),
	[asound.PcmFormat.IMA_ADPCM]: other(4, 4),
	[asound.PcmFormat.S20_LE]: linear(20, 32),
	[asound.PcmFormat.S20_BE]: linear(20, 32),
	[asound.PcmFormat.U20_LE]: linear(20, 32, [0, 0, 8, 0]),
	[asound.PcmFormat.U20_BE]: linear(20, 32, [0, 8, 0, 0]),
	[asound.PcmFormat.S24_3LE]: linear(24, 24),
	[asound.PcmFormat.S24_3BE]: linear(24, 24),
	[asound.PcmFormat.U24_3LE]: linear(24, 24, [0, 0, 0x80]),
	[asound.PcmFormat.U24_3BE]: linear(24, 24, [0x80, 0, 0]),
	[asound.PcmFormat.S20_3LE]: linear(20, 24),
	[asound.PcmFormat.S20_3BE]: linear(20, 24),
	[asound.PcmFormat.U20_3LE]: linear(20, 24, [0, 0, 8]),
	[asound.PcmFormat.U20_3BE]: linear(20, 24, [8, 0, 0]),
	[asound.PcmFormat.S18_3LE]: linear(18, 24),
	[asound.PcmFormat.S18_3BE]: linear(18, 24),
	[asound.PcmFormat.U18_3LE]: linear(18, 24, [0, 0, 2]),
	[asound.PcmFormat.U18_3BE]: linear(18, 24, [2, 0, 0]),
	[asound.PcmFormat.G723_24]: other(3, 3),
	[asound.PcmFormat.G723_24_1B]: other(3, 8),
	[asound.PcmFormat.G723_40]: other(5, 5),
	[asound.PcmFormat.G723_40_1B]: other(5, 8),
	[asound.PcmFormat.DSD_U8]: linear(8, 8, [dsd]),
	[asound.PcmFormat.DSD_U16_LE]: linear(16, 16, [dsd, dsd]),
	[asound.PcmFormat.DSD_U32_LE]: linear(32, 32, [dsd, dsd, dsd, dsd]),
	[asound.PcmFormat.DSD_U16_BE]: linear(16, 16, [dsd, dsd]),
	[asound.PcmFormat.DSD_U32_BE]: linear(32, 32, [dsd, dsd, dsd, dsd]),
};

/** @returns nothing for a format whose samples don't have a size */
export function snd_pcm_format_width(format: asound.PcmFormat): number | undefined {
	return formats[format]?.width;
}

/** @returns nothing for a format whose samples don't have a size */
export function snd_pcm_format_physical_width(format: asound.PcmFormat): number | undefined {
	return formats[format]?.physical_width;
}

export function snd_pcm_format_linear(format: asound.PcmFormat): boolean {
	return !!formats[format]?.linear;
}

/** Fill whole samples with silence */
export function snd_pcm_format_set_silence(format: asound.PcmFormat, data: Uint8Array): void {
	const silence = formats[format]?.silence;
	data.fill(0);
	if (!silence) return;
	for (const [i, byte] of silence.entries()) if (byte) for (let at = i; at < data.byteLength; at += silence.length) data[at] = byte;
}
