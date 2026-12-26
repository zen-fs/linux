// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import { wait_for_device } from '../base/dd.js';
import { usb_driver_release_interface } from './driver.js';
import { usb_flush_endpoints } from './urb.js';
import type { UsbDevice } from './usb.js';
import { UsbInterface } from './usb.js';

/** Add the interfaces of the configuration a device is in, which offers them to drivers */
export function usb_enable_device(udev: UsbDevice): void {
	const { configuration } = udev;
	if (!configuration) return;

	udev.interfaces.push(...configuration.interfaces.map(altsettings => new UsbInterface(udev, configuration, altsettings)));
	for (const usb_interface of udev.interfaces) usb_interface.register();
}

/** Take the interfaces of a device away from their drivers and remove them */
export async function usb_disable_device(udev: UsbDevice): Promise<void> {
	const interfaces = udev.interfaces.splice(0);
	for (const usb_interface of interfaces) usb_interface.unregister();
	await Promise.all(interfaces.map(wait_for_device));
}

/**
 * Put a device in another configuration.
 * @throws EINVAL when there is no such configuration, ENOTSUP for 0 and -1, which leave a device without one
 */
export async function usb_set_configuration(udev: UsbDevice, value: number): Promise<void> {
	const configuration = udev.configurations.find(({ bConfigurationValue }) => bConfigurationValue == value);
	if (!configuration) throw withErrno(value > 0 ? 'EINVAL' : 'ENOTSUP');

	await udev.resume();
	try {
		await usb_disable_device(udev);
		udev.configuration = undefined;
		await udev.operations.set_configuration(udev, value);
		if (!udev.connected) throw withErrno('ENODEV');
		udev.configuration = configuration;
		usb_enable_device(udev);
	} finally {
		await udev.suspend();
	}
}

/** Put a device in the configuration it is already in, which only resets the state of its interfaces */
export async function usb_reset_configuration(udev: UsbDevice): Promise<void> {
	if (!udev.configuration) throw withErrno('EHOSTUNREACH');

	for (const usb_interface of udev.interfaces) usb_flush_endpoints(usb_interface);

	await udev.resume();
	try {
		await udev.operations.set_configuration(udev, udev.configuration.bConfigurationValue);
	} finally {
		await udev.suspend();
	}

	for (const usb_interface of udev.interfaces) {
		usb_interface.set_altsetting(usb_interface.find_altsetting(0) ?? usb_interface.altsettings[0]);
	}
}

/**
 * Switch an interface to another of its alternate settings
 * @throws EINVAL when it doesn't have that one
 */
export async function usb_set_interface(usb_interface: UsbInterface, alternate: number): Promise<void> {
	const { usb_device, altsettings } = usb_interface;
	const setting = usb_interface.find_altsetting(alternate);
	if (!setting) throw withErrno('EINVAL');

	usb_flush_endpoints(usb_interface);

	try {
		await usb_device.operations.set_interface(usb_interface, alternate);
	} catch (error) {
		// A device is free to refuse this when there is nothing to choose from
		if ((error as { code?: string }).code != 'EPIPE' || altsettings.length > 1) throw error;
		for (const { bEndpointAddress } of setting.endpoints) await usb_device.operations.clear_halt(usb_device, bEndpointAddress);
	}

	usb_interface.set_altsetting(setting);
}

/**
 * Reset a device.
 * Drivers lose its interfaces, which are then offered to all of them again.
 */
export async function usb_reset_device(udev: UsbDevice): Promise<void> {
	if (!udev.portnum) throw withErrno('EISDIR');

	const bound = udev.interfaces.filter(({ driver }) => driver);
	for (const usb_interface of bound) await usb_driver_release_interface(usb_interface.driver!, usb_interface);

	await udev.operations.reset(udev);

	for (const usb_interface of bound) if (usb_interface.registered && !usb_interface.driver) usb_interface.attach();
}
