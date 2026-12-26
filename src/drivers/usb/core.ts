// SPDX-License-Identifier: LGPL-3.0-or-later
import { Module } from '../../module.js';
import { usb_devio_exit, usb_devio_init } from './devio.js';
import { hub_driver, usb_bus_init, usb_bus_type, usb_driver_init, usb_generic_driver } from './driver.js';

/** The USB subsystem: `/sys/bus/usb`, and the device nodes in `/dev/bus/usb` */
export const usbcore: Module = new Module({
	name: 'usbcore',
	description: 'USB core',
	license: 'LGPL-3.0-or-later',
	params: {
		/** The most memory transfers made through `/dev/bus/usb` can take up in MiB, or 0 for no limit */
		usbfs_memory_mb: { value: 16 },
	},
	init() {
		usb_bus_init();

		try {
			usb_devio_init();
			usb_driver_init();
		} catch (error) {
			usb_bus_type.dispose();
			throw error;
		}
	},
	exit() {
		hub_driver.unregister();
		usb_generic_driver.unregister();
		usb_devio_exit();
		usb_bus_type.dispose();
	},
});
