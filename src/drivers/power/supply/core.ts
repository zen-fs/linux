// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import type { DeviceType } from '../../../device.js';
import { Device } from '../../../device.js';
import type { UEventEnv } from '../../../kobject.js';
import { Class } from '../../base/class.js';

const charge_types = ['Unknown', 'N/A', 'Trickle', 'Fast', 'Standard', 'Adaptive', 'Custom', 'Long Life', 'Bypass'] as const;

export const power_supply_types = [
	'Unknown',
	'Battery',
	'UPS',
	'Mains',
	'USB',
	'USB_DCP',
	'USB_CDP',
	'USB_ACA',
	'USB_C',
	'USB_PD',
	'USB_PD_DRP',
	'BrickID',
	'Wireless',
] as const;

export type PowerSupplyType = (typeof power_supply_types)[number];

/**
 * Every property a supply can have, with the values it can take or what kind of value it is.
 * Voltages, currents, charges, energies and powers are in µV, µA, µAh, µWh and µW. Times are in seconds,
 * temperatures in tenths of a degree Celsius, and capacities in percent.
 */
export const power_supply_properties = {
	status: ['Unknown', 'Charging', 'Discharging', 'Not charging', 'Full'],
	charge_type: charge_types,
	health: [
		'Unknown',
		'Good',
		'Overheat',
		'Dead',
		'Over voltage',
		'Under voltage',
		'Unspecified failure',
		'Cold',
		'Watchdog timer expire',
		'Safety timer expire',
		'Over current',
		'Calibration required',
		'Warm',
		'Cool',
		'Hot',
		'No battery',
		'Blown fuse',
		'Cell imbalance',
	],
	present: 'number',
	online: 'number',
	authentic: 'number',
	technology: ['Unknown', 'NiMH', 'Li-ion', 'Li-poly', 'LiFe', 'NiCd', 'LiMn', 'PbAc', 'NiZn', 'RAM', 'ZnAr'],
	cycle_count: 'number',
	voltage_max: 'number',
	voltage_min: 'number',
	voltage_max_design: 'number',
	voltage_min_design: 'number',
	voltage_now: 'number',
	voltage_avg: 'number',
	voltage_ocv: 'number',
	voltage_boot: 'number',
	current_max: 'number',
	current_now: 'number',
	current_avg: 'number',
	current_boot: 'number',
	power_now: 'number',
	power_avg: 'number',
	charge_full_design: 'number',
	charge_empty_design: 'number',
	charge_full: 'number',
	charge_empty: 'number',
	charge_now: 'number',
	charge_avg: 'number',
	charge_counter: 'number',
	constant_charge_current: 'number',
	constant_charge_current_max: 'number',
	constant_charge_voltage: 'number',
	constant_charge_voltage_max: 'number',
	charge_control_limit: 'number',
	charge_control_limit_max: 'number',
	charge_control_start_threshold: 'number',
	charge_control_end_threshold: 'number',
	charge_behaviour: ['auto', 'inhibit-charge', 'inhibit-charge-awake', 'force-discharge'],
	charge_types,
	input_current_limit: 'number',
	input_voltage_limit: 'number',
	input_power_limit: 'number',
	energy_full_design: 'number',
	energy_empty_design: 'number',
	energy_full: 'number',
	energy_empty: 'number',
	energy_now: 'number',
	energy_avg: 'number',
	capacity: 'number',
	capacity_alert_min: 'number',
	capacity_alert_max: 'number',
	capacity_error_margin: 'number',
	capacity_level: ['Unknown', 'Critical', 'Low', 'Normal', 'High', 'Full'],
	temp: 'number',
	temp_max: 'number',
	temp_min: 'number',
	temp_alert_min: 'number',
	temp_alert_max: 'number',
	temp_ambient: 'number',
	temp_ambient_alert_min: 'number',
	temp_ambient_alert_max: 'number',
	time_to_empty_now: 'number',
	time_to_empty_avg: 'number',
	time_to_full_now: 'number',
	time_to_full_avg: 'number',
	usb_type: ['Unknown', 'SDP', 'DCP', 'CDP', 'ACA', 'C', 'PD', 'PD_DRP', 'PD_PPS', 'PD_SPR_AVS', 'PD_PPS_SPR_AVS', 'BrickID'],
	scope: ['Unknown', 'System', 'Device'],
	precharge_current: 'number',
	charge_term_current: 'number',
	calibrate: 'number',
	manufacture_year: 'number',
	manufacture_month: 'number',
	manufacture_day: 'number',
	internal_resistance: 'number',
	state_of_health: 'number',
	load_switch: ['Unknown', 'On', 'Off', 'Standby', 'Ship'],
	model_name: 'string',
	manufacturer: 'string',
	serial_number: 'string',
} as const satisfies Record<string, readonly string[] | 'number' | 'string'>;

type PropertyTable = typeof power_supply_properties;

export type PowerSupplyProperty = keyof PropertyTable;

export type PowerSupplyValue<P extends PowerSupplyProperty> = PropertyTable[P] extends readonly (infer Text)[]
	? Text
	: PropertyTable[P] extends 'string'
		? string
		: number;

const property_names = Object.keys(power_supply_properties) as PowerSupplyProperty[];

/** What a driver provides for a supply, i.e. `struct power_supply_desc` */
export interface PowerSupplyDescription {
	name: string;
	type: PowerSupplyType;
	/** How to get each property the supply has. These throw `ENODATA` when there is no value right now. */
	properties: { readonly [P in PowerSupplyProperty]?: () => PowerSupplyValue<P> };
	/** How to set the properties that can be written */
	writable?: { readonly [P in PowerSupplyProperty]?: (value: PowerSupplyValue<P>, nowait: boolean) => void | Promise<void> };
	/** The values that properties like `usb_type` and `charge_types` list next to the current one */
	available?: { readonly [P in PowerSupplyProperty]?: readonly PowerSupplyValue<P>[] };
}

const escape_spaces = (text: string): string => text.replaceAll(' ', '_');

/** `/sys/class/power_supply` */
export const power_supply_class = new Class('power_supply');

export const power_supply_dev_type: DeviceType = {
	name: 'power_supply',
	dev_attrs: {},
	uevent(device, env) {
		if (device instanceof PowerSupply) device.add_uevent_vars(env);
	},
};

/** A battery, charger or other source of power, i.e. `struct power_supply` */
export class PowerSupply extends Device {
	protected change_pending: boolean = false;

	protected removing: boolean = false;

	public constructor(
		public readonly description: PowerSupplyDescription,
		parent?: Device
	) {
		super({ name: description.name, parent, class: power_supply_class, type: power_supply_dev_type });

		this.attrs.type = { mode: 0o444, show: () => description.type + '\n' };

		for (const property of property_names) {
			if (!description.properties[property]) continue;

			const writable = !!description.writable?.[property];
			this.attrs[property] = {
				mode: writable ? 0o644 : 0o444,
				show: () => this.format(property) + '\n',
				store: writable ? (text, nowait) => this.store(property, text, nowait) : undefined,
			};
		}
	}

	/** @throws EINVAL when the supply doesn't have the property */
	public get_property<P extends PowerSupplyProperty>(property: P): PowerSupplyValue<P> {
		const get = this.description.properties[property];
		if (!get) throw withErrno('EINVAL');
		return get();
	}

	protected format(property: PowerSupplyProperty): string {
		const value = String(this.get_property(property));

		const available: readonly (string | number)[] | undefined = this.description.available?.[property];
		if (!available) return value;
		if (!available.includes(value)) throw withErrno('EINVAL');

		return available.map(choice => escape_spaces(choice == value ? `[${choice}]` : String(choice))).join(' ');
	}

	protected store<P extends PowerSupplyProperty>(property: P, text: string, nowait: boolean): void | Promise<void> {
		const trimmed = text.replace(/\n$/, '');
		const values: readonly string[] | string = power_supply_properties[property];

		let value: string | number | undefined;
		if (typeof values != 'string') value = values.find(choice => choice == trimmed) ?? values.find(choice => escape_spaces(choice) == trimmed);

		if (value === undefined) {
			if (!/^[+-]?\d+$/.test(trimmed)) throw withErrno('EINVAL');
			value = typeof values == 'string' ? Number(trimmed) : values[Number(trimmed)];
			if (value === undefined) throw withErrno('EINVAL');
		}

		return this.description.writable?.[property]?.(value as PowerSupplyValue<P>, nowait);
	}

	/** @internal */
	public add_uevent_vars(env: UEventEnv): void {
		env.POWER_SUPPLY_NAME = this.description.name;
		if (this.removing) return;

		env.POWER_SUPPLY_TYPE = this.description.type;

		for (const property of property_names) {
			if (!this.description.properties[property]) continue;

			try {
				env['POWER_SUPPLY_' + property.toUpperCase()] = property == 'usb_type' ? this.format(property) : String(this.get_property(property));
			} catch (error) {
				if (!['ENODEV', 'ENODATA', 'EINVAL'].includes((error as { code?: string }).code ?? '')) throw error;
			}
		}
	}

	/**
	 * Tell user space that properties changed, i.e. `power_supply_changed`.
	 * Changes reported at the same time are sent as one uevent.
	 */
	public changed(): void {
		if (this.change_pending) return;
		this.change_pending = true;

		queueMicrotask(() => {
			this.change_pending = false;
			this.kobject?.notify_uevent('change');
		});
	}

	public override register(): void {
		this.removing = false;
		super.register();
	}

	public override unregister(): void {
		this.removing = true;
		super.unregister();
	}
}
