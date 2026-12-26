// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import { info } from 'kerium/log';
import { Device } from '../../../device.js';
import { Module } from '../../../module.js';
import type { PlatformDevice } from '../../base/platform.js';
import { PlatformDriver } from '../../base/platform.js';
import type { PowerSupplyValue } from './core.js';
import { PowerSupply } from './core.js';

/** The part of `BatteryManager` this driver uses. Times are in seconds. */
export interface BatteryManagerLike {
	readonly charging: boolean;
	readonly chargingTime: number;
	readonly dischargingTime: number;
	/** From 0 to 1 */
	readonly level: number;
	addEventListener(type: string, listener: () => void): void;
	removeEventListener(type: string, listener: () => void): void;
}

interface BatteryHost {
	getBattery?(): Promise<BatteryManagerLike>;
}

const battery_events = ['levelchange', 'chargingtimechange', 'dischargingtimechange'] as const;

/** @throws ENODATA when the time isn't known */
function known_time(time: number): number {
	if (!Number.isFinite(time)) throw withErrno('ENODATA');
	return Math.round(time);
}

/** The supplies described by a `BatteryManager` */
export class WebBattery {
	public readonly battery: PowerSupply;
	public readonly mains: PowerSupply;

	public constructor(
		protected readonly manager: BatteryManagerLike,
		parent: Device
	) {
		this.battery = new PowerSupply(
			{
				name: 'BAT0',
				type: 'Battery',
				properties: {
					status: () => this.status,
					present: () => 1,
					capacity: () => Math.round(manager.level * 100),
					capacity_level: () => this.capacity_level,
					time_to_empty_now: () => known_time(manager.dischargingTime),
					time_to_full_now: () => known_time(manager.chargingTime),
					scope: () => 'System',
				},
			},
			parent
		);

		this.mains = new PowerSupply({ name: 'AC', type: 'Mains', properties: { online: () => Number(manager.charging) } }, parent);
	}

	public get status(): PowerSupplyValue<'status'> {
		if (!this.manager.charging) return 'Discharging';
		return this.manager.level >= 1 ? 'Full' : 'Charging';
	}

	/** This uses the same levels as `hidpp_map_battery_level`, except that only a full battery is full */
	public get capacity_level(): PowerSupplyValue<'capacity_level'> {
		if (this.status == 'Full') return 'Full';
		const capacity = Math.round(this.manager.level * 100);
		if (capacity < 11) return 'Critical';
		return capacity < 30 ? 'Low' : 'Normal';
	}

	/** Whether this is what browsers report when there is no battery, which is also what a full one looks like */
	protected get maybe_absent(): boolean {
		const { charging, chargingTime, dischargingTime, level } = this.manager;
		return charging && chargingTime == 0 && dischargingTime == Infinity && level == 1;
	}

	protected readonly battery_changed = (): void => {
		if (this.battery.registered) this.battery.changed();
		else if (!this.maybe_absent) this.battery.register();
	};

	protected readonly charging_changed = (): void => {
		this.mains.changed();
		this.battery_changed();
	};

	public register(): void {
		try {
			this.mains.register();
			if (!this.maybe_absent) this.battery.register();
		} catch (error) {
			this.unregister();
			throw error;
		}

		this.manager.addEventListener('chargingchange', this.charging_changed);
		for (const type of battery_events) this.manager.addEventListener(type, this.battery_changed);
	}

	public unregister(): void {
		this.manager.removeEventListener('chargingchange', this.charging_changed);
		for (const type of battery_events) this.manager.removeEventListener(type, this.battery_changed);
		this.battery.unregister();
		this.mains.unregister();
	}
}

const host = (): BatteryHost | undefined => (globalThis as { navigator?: BatteryHost }).navigator;

async function probe(device: PlatformDevice): Promise<boolean> {
	let manager: BatteryManagerLike | undefined;

	try {
		manager = await host()?.getBattery?.();
	} catch (error) {
		const { name } = error as { name?: string };
		if (name != 'NotAllowedError' && name != 'SecurityError') throw withErrno('EIO', String(error));
		info('webbattery: this page is not allowed to use the battery');
	}

	if (!manager) return false;

	const web_battery = new WebBattery(manager, device);
	// The device can be gone by now, in which case there is nothing to put the supplies under
	if (!device.registered) return false;
	web_battery.register();
	device.driver_data = web_battery;
	return true;
}

function remove(device: PlatformDevice): void {
	if (device.driver_data instanceof WebBattery) device.driver_data.unregister();
	device.driver_data = undefined;
}

let web_battery_driver: PlatformDriver | undefined;

/** The device standing in for the Battery Status API, which the supplies are under */
let web_battery_device: PlatformDevice | undefined;

/** Power supplies backed by the Battery Status API */
export const web_battery: Module = new Module({
	name: 'webbattery',
	description: 'Power supplies backed by the Battery Status API',
	license: 'LGPL-3.0-or-later',
	init() {
		web_battery_driver = new PlatformDriver({ name: 'webbattery', probe, remove });
		web_battery_driver.register();

		if (!host()?.getBattery) return;
		web_battery_device = new Device({ name: 'webbattery', bus: web_battery_driver.bus }) as PlatformDevice;
		web_battery_device.register();
	},
	exit() {
		web_battery_device?.unregister();
		web_battery_driver?.unregister();
		web_battery_device = undefined;
		web_battery_driver = undefined;
	},
});
