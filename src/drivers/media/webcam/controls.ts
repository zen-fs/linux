// SPDX-License-Identifier: LGPL-3.0-or-later
import * as v4l2 from '@zenfs/linux/uapi/videodev2';
import type { VideoControl, VideoControlInit } from '../v4l2-core/ctrls.js';
import type { CameraCapabilities, CameraConstraints, CameraMode, CameraRange, CameraSettings } from './api.js';

interface ModeControl {
	name: CameraMode;
	manual: number;
	automatic: number;
}

/** Whether something is automatic, by id */
const modes: Partial<Record<v4l2.ControlId, ModeControl>> = {
	[v4l2.ControlId.AutoWhiteBalance]: { name: 'whiteBalanceMode', manual: 0, automatic: 1 },
	[v4l2.ControlId.ExposureAuto]: { name: 'exposureMode', manual: v4l2.ExposureAuto.Manual, automatic: v4l2.ExposureAuto.Auto },
	[v4l2.ControlId.FocusAuto]: { name: 'focusMode', manual: 0, automatic: 1 },
};

interface RangeControl {
	name: CameraRange;
	/** Which mode has to be manual for this to be used */
	master?: v4l2.ControlId;
	/** Set when V4L2 doesn't say what the unit is, so that steps smaller than 1 can be made bigger */
	unitless?: boolean;
}

/** Everything that is a number, by id. The units are the same ones that the browser uses. */
const ranges: Partial<Record<v4l2.ControlId, RangeControl>> = {
	[v4l2.ControlId.Brightness]: { name: 'brightness', unitless: true },
	[v4l2.ControlId.Contrast]: { name: 'contrast', unitless: true },
	[v4l2.ControlId.Saturation]: { name: 'saturation', unitless: true },
	[v4l2.ControlId.Sharpness]: { name: 'sharpness', unitless: true },
	[v4l2.ControlId.WhiteBalanceTemperature]: { name: 'colorTemperature', master: v4l2.ControlId.AutoWhiteBalance },
	[v4l2.ControlId.ExposureAbsolute]: { name: 'exposureTime', master: v4l2.ControlId.ExposureAuto },
	[v4l2.ControlId.PanAbsolute]: { name: 'pan' },
	[v4l2.ControlId.TiltAbsolute]: { name: 'tilt' },
	[v4l2.ControlId.FocusAbsolute]: { name: 'focusDistance', master: v4l2.ControlId.FocusAuto, unitless: true },
	[v4l2.ControlId.ZoomAbsolute]: { name: 'zoom', unitless: true },
};

/** How many of a control's units there are in one of the browser's */
function scale_of({ name, unitless }: RangeControl, capabilities: CameraCapabilities): number {
	const step = capabilities[name]?.step || 1;
	return unitless && step < 1 ? Math.round(1 / step) : 1;
}

function* mode_controls(capabilities: CameraCapabilities, settings: CameraSettings): Generator<VideoControlInit> {
	for (const [key, { name, manual, automatic }] of Object.entries(modes)) {
		const id: v4l2.ControlId = Number(key);
		const available = capabilities[name] ?? [];
		if (!available.includes('continuous') || !available.includes('manual')) continue;

		const type = id == v4l2.ControlId.ExposureAuto ? v4l2.ControlType.Menu : v4l2.ControlType.Boolean;
		yield { id, type, minimum: 0, maximum: 1, default_value: settings[name] == 'continuous' ? automatic : manual };
	}
}

function* range_controls(capabilities: CameraCapabilities, settings: CameraSettings): Generator<VideoControlInit> {
	for (const [key, range] of Object.entries(ranges)) {
		const { min = 0, max = min, step = 1 } = capabilities[range.name] ?? {};
		if (max <= min) continue;

		const scale = scale_of(range, capabilities);
		const minimum = Math.ceil(min * scale);
		const maximum = Math.floor(max * scale);
		const value = Math.round((settings[range.name] ?? min) * scale);
		const mode = range.master && modes[range.master];
		const has_mode = mode && capabilities[mode.name]?.includes('continuous');

		yield {
			id: Number(key),
			type: v4l2.ControlType.Integer,
			minimum,
			maximum,
			step: Math.max(1, Math.round(step * scale)),
			default_value: Math.min(Math.max(value, minimum), maximum),
			master: has_mode ? { id: range.master!, manual: mode.manual } : undefined,
		};
	}
}

/** The controls that a camera has */
export function camera_controls(capabilities: CameraCapabilities, settings: CameraSettings): VideoControlInit[] {
	return [...mode_controls(capabilities, settings), ...range_controls(capabilities, settings)];
}

/** What a control is at, according to the settings of the camera */
export function control_value({ id }: VideoControl, capabilities: CameraCapabilities, settings: CameraSettings): number | undefined {
	const mode = modes[id as v4l2.ControlId];
	if (mode) return settings[mode.name] == 'continuous' ? mode.automatic : mode.manual;

	const range = ranges[id as v4l2.ControlId];
	const value = range && settings[range.name];
	return value === undefined ? undefined : Math.round(value * scale_of(range!, capabilities));
}

/** What to ask the browser for so that a camera uses the values of its controls */
export function control_constraints(controls: readonly VideoControl[], capabilities: CameraCapabilities): CameraConstraints {
	const constraints: CameraConstraints = {};

	for (const { id, value } of controls) {
		const mode = modes[id as v4l2.ControlId];
		const range = ranges[id as v4l2.ControlId];
		if (mode) constraints[mode.name] = value == mode.automatic ? 'continuous' : 'manual';
		if (range) constraints[range.name] = value / scale_of(range, capabilities);
	}

	return constraints;
}
