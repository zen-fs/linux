// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Errno } from 'kerium';
import { withErrno } from 'kerium';

/** What the exceptions of `getUserMedia` and `applyConstraints` mean */
const errors: Record<string, keyof typeof Errno> = {
	NotAllowedError: 'EACCES',
	SecurityError: 'EPERM',
	NotFoundError: 'ENODEV',
	// This is how opening a camera that another application is using fails
	NotReadableError: 'EBUSY',
	AbortError: 'EIO',
	OverconstrainedError: 'EINVAL',
	TypeError: 'EINVAL',
	InvalidStateError: 'EIO',
};

export function camera_error(error: unknown): Error {
	const { name, message } = error as Error;
	return withErrno(errors[name] ?? 'EIO', message);
}

/** The Image Capture properties of a camera that are a number */
export type CameraRange =
	'brightness' | 'contrast' | 'saturation' | 'sharpness' | 'colorTemperature' | 'exposureTime' | 'focusDistance' | 'pan' | 'tilt' | 'zoom';

/** The Image Capture properties of a camera that can be automatic */
export type CameraMode = 'exposureMode' | 'focusMode' | 'whiteBalanceMode';

/** `lib.dom` doesn't have what Image Capture adds to these */
export type CameraCapabilities = MediaTrackCapabilities &
	Partial<Record<CameraRange, DoubleRange & { step?: number }> & Record<CameraMode, string[]>>;
export type CameraSettings = MediaTrackSettings & Partial<Record<CameraRange, number> & Record<CameraMode, string>>;
export type CameraConstraints = MediaTrackConstraintSet &
	Partial<Record<CameraRange, ConstrainDouble | boolean> & Record<CameraMode, ConstrainDOMString>>;

/** What has to be in the constraints for a camera to be moved, which needs a permission of its own */
export const movement_constraints: CameraConstraints = { pan: true, tilt: true, zoom: true };

/** `lib.dom` doesn't have `panTiltZoom` */
interface CameraPermissionDescriptor extends PermissionDescriptor {
	name: 'camera';
	panTiltZoom: boolean;
}

/** @returns nothing when the browser doesn't know about the permission */
export async function camera_permission(panTiltZoom: boolean = false): Promise<PermissionStatus | undefined> {
	try {
		return await navigator.permissions?.query({ name: 'camera', panTiltZoom } as CameraPermissionDescriptor);
	} catch {
		return undefined;
	}
}
