// SPDX-License-Identifier: LGPL-3.0-or-later
import { Module } from '../../module.js';
import { hid, hid_bus_type, hid_match_device, HidDriver } from './hid.js';

/** Drives every device that no other driver wants */
export const hid_generic_driver: HidDriver = new HidDriver({
	name: 'hid-generic',
	id_table: [{}],
	match(device) {
		for (const driver of hid_bus_type.drivers) {
			if (driver !== hid_generic_driver && driver instanceof HidDriver && hid_match_device(device, driver)) return false;
		}
		return true;
	},
});

export const hid_generic: Module = new Module({
	name: 'hid_generic',
	description: 'HID generic driver',
	license: 'LGPL-3.0-or-later',
	init() {
		this.use(hid);
		hid_generic_driver.owner = this;
		hid_generic_driver.register();
	},
	exit() {
		hid_generic_driver.unregister();
	},
});
