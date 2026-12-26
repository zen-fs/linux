// SPDX-License-Identifier: LGPL-3.0-or-later
/// <reference types="web-bluetooth" preserve="true" />
import { web_error_name } from './errors.js';

/** What a 16-bit UUID is short for, without the 16 bits */
const uuid_base = '-0000-1000-8000-00805f9b34fb';

/** Write out a 16-bit UUID in full */
export function uuid16(short: number): string {
	return short.toString(16).padStart(8, '0') + uuid_base;
}

export const PRIMARY_SERVICE = uuid16(0x2800),
	SECONDARY_SERVICE = uuid16(0x2801),
	INCLUDE = uuid16(0x2802),
	CHARACTERISTIC = uuid16(0x2803),
	CLIENT_CONFIGURATION = uuid16(0x2902);

/** A UUID the way it goes over the air: 2 bytes if there is a short form, or 16 */
export function uuid_bytes(uuid: string): Uint8Array {
	const short = uuid.startsWith('0000') && uuid.endsWith(uuid_base);
	const digits = short ? uuid.slice(4, 8) : uuid.replaceAll('-', '');
	return Uint8Array.from(digits.match(/../g)!, byte => parseInt(byte, 16)).reverse();
}

/** @param bytes 2 or 16 of them */
export function read_uuid(bytes: Uint8Array): string {
	const digits = Array.from(bytes, byte => byte.toString(16).padStart(2, '0'))
		.reverse()
		.join('');
	if (bytes.byteLength == 2) return '0000' + digits + uuid_base;
	return digits.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

function uint16(value: number): [number, number] {
	return [value & 0xff, value >> 8];
}

interface AttributeInfo {
	readonly handle: number;
	readonly type: string;
	/** The last handle of the service or characteristic a declaration starts, or the attribute's own */
	readonly group_end: number;
}

/** One entry of the table a GATT client sees */
export type Attribute = AttributeInfo &
	(
		| { readonly kind: 'declaration'; readonly value: Uint8Array }
		| { readonly kind: 'value' | 'configuration'; readonly characteristic: BluetoothRemoteGATTCharacteristic }
		| { readonly kind: 'descriptor'; readonly descriptor: BluetoothRemoteGATTDescriptor }
	);

interface CharacteristicDefinition {
	characteristic: BluetoothRemoteGATTCharacteristic;
	descriptors: (BluetoothRemoteGATTDescriptor | 'configuration')[];
}

interface ServiceDefinition {
	service: BluetoothRemoteGATTService;
	includes: BluetoothRemoteGATTService[];
	characteristics: CharacteristicDefinition[];
}

/** Properties in the order of their bits */
const property_bits: (keyof BluetoothCharacteristicProperties)[] = [
	'broadcast',
	'read',
	'writeWithoutResponse',
	'write',
	'notify',
	'indicate',
	'authenticatedSignedWrites',
];

function property_mask(properties: BluetoothCharacteristicProperties): number {
	const extended = properties.reliableWrite || properties.writableAuxiliaries ? 0x80 : 0;
	return property_bits.reduce((mask, name, bit) => mask | (Number(properties[name]) << bit), extended);
}

/** Having nothing to list is an error to Web Bluetooth */
async function list<T>(found: Promise<T[]>, ...ignored: string[]): Promise<T[]> {
	try {
		return await found;
	} catch (error) {
		if (['NotFoundError', ...ignored].includes(web_error_name(error)!)) return [];
		throw error;
	}
}

/** Find everything a server lets the page see. The calls go one at a time since browsers can refuse any others. */
async function discover(server: BluetoothRemoteGATTServer): Promise<ServiceDefinition[]> {
	const definitions: ServiceDefinition[] = [];

	// A SecurityError is what a page that didn't ask for any services gets
	const services = new Set(await list(server.getPrimaryServices(), 'SecurityError'));

	// Included services are added to the set as they are found
	for (const service of services) {
		// The specification has this, but not every browser does
		const includes = 'getIncludedServices' in service ? await list(service.getIncludedServices()) : [];
		for (const included of includes) services.add(included);

		const characteristics: CharacteristicDefinition[] = [];
		for (const characteristic of await list(service.getCharacteristics())) {
			const { notify, indicate } = characteristic.properties;
			const found = await list(characteristic.getDescriptors());
			const descriptors = found.map(descriptor => (descriptor.uuid == CLIENT_CONFIGURATION ? 'configuration' : descriptor));
			if ((notify || indicate) && !descriptors.includes('configuration')) descriptors.push('configuration');
			characteristics.push({ characteristic, descriptors });
		}

		definitions.push({ service, includes, characteristics });
	}

	return definitions;
}

function descriptor_uuid(descriptor: BluetoothRemoteGATTDescriptor | 'configuration'): string {
	return descriptor == 'configuration' ? CLIENT_CONFIGURATION : descriptor.uuid;
}

/** The same for services with the same definition, which is what it takes to keep their handles */
function signature_of({ service, includes, characteristics }: ServiceDefinition): string {
	return JSON.stringify([
		service.uuid,
		service.isPrimary,
		includes.map(({ uuid }) => uuid),
		characteristics.map(({ characteristic, descriptors }) => [
			characteristic.uuid,
			property_mask(characteristic.properties),
			descriptors.map(descriptor_uuid),
		]),
	]);
}

function size_of({ includes, characteristics }: ServiceDefinition): number {
	return characteristics.reduce((size, { descriptors }) => size + 2 + descriptors.length, 1 + includes.length);
}

interface HandleRange {
	readonly signature: string;
	readonly start: number;
	readonly end: number;
}

/**
 * The attributes of a device.
 *
 * Web Bluetooth doesn't say which handles the device uses, so these are made up in the order things are discovered.
 * A service keeps its handles when the device is connected to again, and handles of a service that changed aren't used again.
 */
export class GattDatabase {
	/** Sorted by handle */
	public attributes: Attribute[] = [];

	protected readonly ranges: HandleRange[] = [];

	/** Discover the attributes again, which the ones from before a disconnect don't survive */
	public async update(server: BluetoothRemoteGATTServer): Promise<void> {
		const definitions = await discover(server);

		const unused = new Set(this.ranges);
		const located = new Map<BluetoothRemoteGATTService, { definition: ServiceDefinition; range: HandleRange }>();
		for (const definition of definitions) {
			const range = this.locate(definition, unused);
			unused.delete(range);
			located.set(definition.service, { definition, range });
		}

		this.attributes = [];
		for (const { definition, range } of located.values()) {
			this.add_service(definition, range, service => located.get(service)!.range);
		}
		this.attributes.sort((first, second) => first.handle - second.handle);
	}

	protected locate(definition: ServiceDefinition, unused: Set<HandleRange>): HandleRange {
		const signature = signature_of(definition);
		for (const range of unused) if (range.signature == signature) return range;

		const start = (this.ranges.at(-1)?.end ?? 0) + 1;
		const range: HandleRange = { signature, start, end: start + size_of(definition) - 1 };
		this.ranges.push(range);
		return range;
	}

	protected add_service(
		{ service, includes, characteristics }: ServiceDefinition,
		{ start, end }: HandleRange,
		range_of: (service: BluetoothRemoteGATTService) => HandleRange
	): void {
		let handle = start;

		const declare = (type: string, group_end: number, value: Iterable<number>): void => {
			this.attributes.push({ kind: 'declaration', handle: handle++, type, group_end, value: Uint8Array.from(value) });
		};

		declare(service.isPrimary ? PRIMARY_SERVICE : SECONDARY_SERVICE, end, uuid_bytes(service.uuid));

		for (const included of includes) {
			const range = range_of(included);
			const uuid = uuid_bytes(included.uuid);
			declare(INCLUDE, handle, [...uint16(range.start), ...uint16(range.end), ...(uuid.byteLength == 2 ? uuid : [])]);
		}

		for (const { characteristic, descriptors } of characteristics) {
			const value = [property_mask(characteristic.properties), ...uint16(handle + 1), ...uuid_bytes(characteristic.uuid)];
			declare(CHARACTERISTIC, handle + 1 + descriptors.length, value);

			this.attributes.push({ kind: 'value', handle, type: characteristic.uuid, group_end: handle++, characteristic });

			for (const descriptor of descriptors) {
				const info = { handle, type: descriptor_uuid(descriptor), group_end: handle++ };
				this.attributes.push(
					descriptor == 'configuration' ? { kind: 'configuration', ...info, characteristic } : { kind: 'descriptor', ...info, descriptor }
				);
			}
		}
	}
}
