// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import { warn } from 'kerium/log';
import { Device } from '../../../device.js';
import { Module } from '../../../module.js';
import type { PlatformDevice } from '../../base/platform.js';
import { PlatformDriver } from '../../base/platform.js';
import { videodev } from '../v4l2-core/index.js';
import { camera_error, camera_permission, movement_constraints } from './api.js';
import type { CameraDetails } from './camera.js';
import { Camera } from './camera.js';

/** The cameras that have a device, by the id the browser gives them */
const cameras = new Map<string, Camera>();

/** What is known about cameras that were used */
const known = new Map<string, CameraDetails>();

/** The driver, created when the module is loaded since the platform bus does not exist before then. */
let webcam_driver: PlatformDriver | undefined;

/** The device standing in for the Media Capture API, which the cameras are under */
let webcam_device: PlatformDevice | undefined;

/** Settles once every scan that was started is done */
let scanning: Promise<void> = Promise.resolve();

let watched_permission: PermissionStatus | undefined;

function add_camera(info: MediaDeviceInfo, parent: PlatformDevice): void {
	const used = new Set([...cameras.values()].map(({ device }) => device.bus_info));
	const locations = Array.from({ length: cameras.size + 1 }, (_, i) => `platform:webcam-${String(i).padStart(3, '0')}`);

	try {
		const camera = new Camera(
			info,
			parent,
			locations.find(location => !used.has(location))!,
			known.get(info.deviceId)
		);
		camera.device.register();
		cameras.set(info.deviceId, camera);
	} catch (error) {
		warn(`webcam: ${info.label}: ${String(error)}`);
	}
}

function remove_cameras(gone: (id: string) => boolean): void {
	for (const [id, { device }] of cameras) {
		if (!gone(id)) continue;
		cameras.delete(id);
		device.unregister();
	}
}

/** Have a device for each camera the page can use. Browsers don't give the others an id. */
async function do_scan(parent: PlatformDevice): Promise<void> {
	const devices = await navigator.mediaDevices.enumerateDevices();
	if (webcam_device !== parent || !parent.driver) return;

	const present = new Map(devices.filter(({ kind, deviceId }) => kind == 'videoinput' && deviceId).map(info => [info.deviceId, info]));
	remove_cameras(id => !present.has(id));
	for (const [id, info] of present) if (!cameras.has(id)) add_camera(info, parent);
}

function scan(): Promise<void> {
	const parent = webcam_device;
	if (parent) scanning = scanning.then(() => do_scan(parent)).catch(error => void warn(`webcam: ${String(error)}`));
	return scanning;
}

/** This is an event listener, so it can't return the promise */
function rescan(): void {
	void scan();
}

export interface CameraAccessOptions {
	/** Whether to also ask for permission to pan, tilt and zoom, which only some browsers have */
	movement?: boolean;
}

/**
 * Ask for access to cameras, which then get video devices.
 * This turns on the camera that is picked for a moment, since there is no other way to ask.
 * @throws ENODEV when there is no camera, the browser can't use them, or the driver isn't loaded
 * @throws EACCES when the user or the browser refuses
 */
export async function request_camera_access({ movement = false }: CameraAccessOptions = {}): Promise<void> {
	const device = webcam_device;
	if (!device?.driver) throw withErrno('ENODEV');

	let stream: MediaStream;
	try {
		stream = await navigator.mediaDevices.getUserMedia({ video: movement ? movement_constraints : true });
	} catch (error) {
		throw camera_error(error);
	}

	const [track] = stream.getVideoTracks();
	const details: CameraDetails = { capabilities: track.getCapabilities(), settings: track.getSettings() };
	track.stop();

	if (webcam_device !== device || !device.driver) throw withErrno('ENODEV');
	const { deviceId } = details.settings;
	if (deviceId) {
		known.set(deviceId, details);
		cameras.get(deviceId)?.learn(details);
	}
	await scan();
}

/** Write an empty line or `movement` to this to call `request_camera_access` */
async function store_request(value: string, nowait: boolean): Promise<void> {
	const option = value.trim();
	if (option && option != 'movement') throw withErrno('EINVAL');
	if (nowait) throw withErrno('ENOTSUP');
	await request_camera_access({ movement: option == 'movement' });
}

/** This takes the device even without permission, since that can still be requested */
async function probe(): Promise<boolean> {
	navigator.mediaDevices.addEventListener('devicechange', rescan);
	watched_permission = await camera_permission();
	watched_permission?.addEventListener('change', rescan);
	if (watched_permission?.state == 'granted') await scan();
	return true;
}

function remove(): void {
	navigator.mediaDevices.removeEventListener('devicechange', rescan);
	watched_permission?.removeEventListener('change', rescan);
	watched_permission = undefined;
	remove_cameras(() => true);
	known.clear();
}

function unregister(): void {
	webcam_device?.unregister();
	webcam_driver?.unregister();
	webcam_device = undefined;
	webcam_driver = undefined;
}

/** Video devices for cameras the Media Capture API gives access to */
export const webcam: Module = new Module({
	name: 'webcam',
	description: 'Video devices backed by the Media Capture API',
	license: 'LGPL-3.0-or-later',
	init() {
		webcam.use(videodev);

		try {
			webcam_driver = new PlatformDriver({ name: 'webcam', probe, remove, owner: webcam });
			webcam_driver.register();

			if (!navigator.mediaDevices) return;

			webcam_device = new Device({ name: 'webcam', bus: webcam_driver.bus }) as PlatformDevice;
			webcam_device.attrs = { request: { mode: 0o200, store: store_request } };
			webcam_device.register();
		} catch (error) {
			unregister();
			throw error;
		}
	},
	exit: unregister,
});
