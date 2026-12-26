// SPDX-License-Identifier: LGPL-3.0-or-later
/// <reference types="web-bluetooth" preserve="true" />
import { warn } from 'kerium/log';
import type { Attribute, GattDatabase } from './gatt.js';
import { PRIMARY_SERVICE, read_uuid, SECONDARY_SERVICE, uuid_bytes } from './gatt.js';
import { web_error_name } from './errors.js';

/** The method of each PDU, from the Bluetooth Core Specification, Vol 3, Part F, 3.4.8 */
export const enum AttOpcode {
	ErrorResponse = 0x01,
	ExchangeMtu = 0x02,
	FindInformation = 0x04,
	FindByTypeValue = 0x06,
	ReadByType = 0x08,
	Read = 0x0a,
	ReadBlob = 0x0c,
	ReadMultiple = 0x0e,
	ReadByGroupType = 0x10,
	Write = 0x12,
	PrepareWrite = 0x16,
	ExecuteWrite = 0x18,
	Notification = 0x1b,
	Indication = 0x1d,
	Confirmation = 0x1e,
	WriteCommand = 0x52,
}

/** Set in the opcode of a PDU that doesn't get a response */
const commandFlag = 0x40;

/** Error codes, from Vol 3, Part F, 3.4.1.1 */
export const enum AttErrorCode {
	InvalidHandle = 0x01,
	ReadNotPermitted = 0x02,
	WriteNotPermitted = 0x03,
	InvalidPdu = 0x04,
	RequestNotSupported = 0x06,
	InvalidOffset = 0x07,
	InsufficientAuthorization = 0x08,
	PrepareQueueFull = 0x09,
	AttributeNotFound = 0x0a,
	InvalidAttributeValueLength = 0x0d,
	Unlikely = 0x0e,
	UnsupportedGroupType = 0x10,
	/** From the Core Specification Supplement, Part B */
	ImproperConfiguration = 0xfd,
}

const defaultMtu = 23;

/** Enough for the longest value there can be to fit in one PDU */
const serverMtu = 517;

/** How long a value can be */
const maxValueLength = 512;

const maxPreparedWrites = 64;

/** How long the client has to confirm an indication, in milliseconds */
const transactionTimeout = 30_000;

class AttError extends Error {
	public constructor(
		public readonly code: AttErrorCode,
		public readonly handle: number = 0
	) {
		super(`ATT error 0x${code.toString(16)}`);
	}
}

/** Turn what a GATT operation failed with into an ATT error */
function att_error(error: unknown, handle: number): AttError {
	if (error instanceof AttError) return new AttError(error.code, error.handle || handle);

	switch (web_error_name(error)) {
		case 'InvalidStateError':
			return new AttError(AttErrorCode.InvalidHandle, handle);
		case 'SecurityError':
			return new AttError(AttErrorCode.InsufficientAuthorization, handle);
		case 'InvalidModificationError':
			return new AttError(AttErrorCode.InvalidAttributeValueLength, handle);
		default:
			return new AttError(AttErrorCode.Unlikely, handle);
	}
}

function bytes_of(view: DataView): Uint8Array<ArrayBuffer> {
	return new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice();
}

function equal(first: Uint8Array, second: Uint8Array): boolean {
	return first.byteLength == second.byteLength && first.every((byte, i) => byte == second[i]);
}

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	const joined = new Uint8Array(parts.reduce((length, part) => length + part.byteLength, 0));
	let offset = 0;
	for (const part of parts) {
		joined.set(part, offset);
		offset += part.byteLength;
	}
	return joined;
}

function uint16(value: number): Uint8Array {
	return Uint8Array.of(value & 0xff, value >> 8);
}

/** The parameters of a PDU */
class Parameters {
	protected readonly view: DataView;

	public constructor(protected readonly bytes: Uint8Array) {
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}

	/** @throws Invalid PDU when it isn't one of `lengths` long */
	public expect(...lengths: number[]): void {
		if (!lengths.includes(this.bytes.byteLength)) throw new AttError(AttErrorCode.InvalidPdu);
	}

	public expect_at_least(length: number): void {
		if (this.bytes.byteLength < length) throw new AttError(AttErrorCode.InvalidPdu);
	}

	public uint16(offset: number): number {
		return this.view.getUint16(offset, true);
	}

	public rest(offset: number): Uint8Array {
		return this.bytes.subarray(offset);
	}
}

interface Subscription {
	readonly handle: number;
	readonly listener: () => void;
	/** What the client wrote: 1 for notifications, 2 for indications, or both */
	configuration: number;
}

interface PreparedWrite {
	readonly attribute: Attribute;
	readonly offset: number;
	readonly value: Uint8Array;
}

/**
 * Takes the place of a device's ATT server, by doing what the client asks with Web Bluetooth.
 * @see Bluetooth Core Specification, Vol 3, Part F (ATT) and Part G (GATT)
 */
export class AttServer {
	protected mtu: number = defaultMtu;

	protected closed: boolean = false;

	/** The last thing the client asked for, since browsers can refuse to do more than one at a time */
	protected last: Promise<void> = Promise.resolve();

	protected readonly subscriptions = new Map<BluetoothRemoteGATTCharacteristic, Subscription>();

	protected prepared: PreparedWrite[] = [];

	/** The value Read Blob requests get the rest of */
	protected long_value?: { readonly handle: number; readonly value: Uint8Array };

	/** Changes to the characteristics being worked on, which go out after the response */
	protected readonly held = new Map<BluetoothRemoteGATTCharacteristic, DataView[]>();

	/** The first of these has been sent and not confirmed */
	protected readonly indications: Uint8Array[] = [];

	protected timer?: ReturnType<typeof setTimeout>;

	/**
	 * @param send gives a PDU to the client
	 * @param timed_out called when the client doesn't confirm an indication, after which the link is of no use
	 */
	public constructor(
		protected readonly database: GattDatabase,
		protected readonly send: (data: Uint8Array) => void,
		protected readonly timed_out: () => void
	) {}

	/**
	 * Stop doing anything for the client.
	 * @param unsubscribe whether the connection outlives this, so notifications have to be turned off
	 */
	public close(unsubscribe: boolean): void {
		this.closed = true;
		clearTimeout(this.timer);

		for (const [characteristic, { listener }] of this.subscriptions) {
			characteristic.removeEventListener('characteristicvaluechanged', listener);
			if (unsubscribe) characteristic.stopNotifications().catch(() => {});
		}
		this.subscriptions.clear();
	}

	/** Deal with a PDU from the client @returns once that is done, without ever failing */
	public receive(data: Uint8Array): Promise<void> {
		if ((data[0] as AttOpcode) == AttOpcode.Confirmation) {
			this.confirm();
			return Promise.resolve();
		}

		this.last = this.last.then(() => this.process(data));
		return this.last;
	}

	protected async process(data: Uint8Array): Promise<void> {
		if (this.closed || !data.byteLength) return;

		const opcode: AttOpcode = data[0];
		const parameters = new Parameters(data.subarray(1));

		let response: Uint8Array | undefined;
		try {
			const answer = await this.perform(opcode, parameters);
			response = answer && concat([Uint8Array.of(opcode + 1), answer]);
		} catch (error) {
			const { code, handle } = att_error(error, data.byteLength < 3 ? 0 : parameters.uint16(0));
			const about_attribute = code != AttErrorCode.InvalidPdu && code != AttErrorCode.RequestNotSupported;

			if (opcode & commandFlag) warn(`bluetooth: ATT command 0x${opcode.toString(16)} failed: ${String(error)}`);
			else response = concat([Uint8Array.of(AttOpcode.ErrorResponse, opcode), uint16(about_attribute ? handle : 0), Uint8Array.of(code)]);
		}

		if (this.closed) return;
		if (response) this.send(response);

		const held = [...this.held];
		this.held.clear();
		for (const [characteristic, changes] of held) for (const change of changes) this.changed(characteristic, change);
	}

	/** @returns what the response has in it, or nothing when there isn't one */
	protected async perform(opcode: AttOpcode, parameters: Parameters): Promise<Uint8Array | undefined> {
		switch (opcode) {
			case AttOpcode.ExchangeMtu: {
				parameters.expect(2);
				const client = parameters.uint16(0);
				this.mtu = Math.max(defaultMtu, Math.min(client, serverMtu));
				return uint16(serverMtu);
			}
			case AttOpcode.FindInformation:
				parameters.expect(4);
				return this.find_information(this.range(parameters));
			case AttOpcode.FindByTypeValue:
				parameters.expect_at_least(6);
				return this.find_by_type_value(this.range(parameters), read_uuid(parameters.rest(4).subarray(0, 2)), parameters.rest(6));
			case AttOpcode.ReadByType:
				parameters.expect(6, 20);
				return await this.read_by_type(this.range(parameters), read_uuid(parameters.rest(4)));
			case AttOpcode.ReadByGroupType:
				parameters.expect(6, 20);
				return this.read_by_group_type(this.range(parameters), read_uuid(parameters.rest(4)));
			case AttOpcode.Read:
				parameters.expect(2);
				return await this.read_blob(this.find(parameters.uint16(0)), 0);
			case AttOpcode.ReadBlob:
				parameters.expect(4);
				return await this.read_blob(this.find(parameters.uint16(0)), parameters.uint16(2));
			case AttOpcode.ReadMultiple:
				return await this.read_multiple(parameters);
			case AttOpcode.Write:
				parameters.expect_at_least(2);
				await this.write(this.find(parameters.uint16(0)), parameters.rest(2));
				return new Uint8Array();
			case AttOpcode.WriteCommand:
				parameters.expect_at_least(2);
				await this.write_command(this.find(parameters.uint16(0)), parameters.rest(2));
				return;
			case AttOpcode.PrepareWrite:
				parameters.expect_at_least(4);
				this.prepare_write(this.find(parameters.uint16(0)), parameters.uint16(2), parameters.rest(4));
				return parameters.rest(0);
			case AttOpcode.ExecuteWrite:
				parameters.expect(1);
				await this.execute_write(parameters.rest(0)[0]);
				return new Uint8Array();
			default:
				// Commands aren't answered, and neither is anything that only a server sends
				if (opcode & commandFlag || opcode & 1) return;
				throw new AttError(AttErrorCode.RequestNotSupported);
		}
	}

	protected find(handle: number): Attribute {
		const attribute = this.database.attributes.find(attribute => attribute.handle == handle);
		if (!attribute) throw new AttError(AttErrorCode.InvalidHandle, handle);
		return attribute;
	}

	/** The attributes from the first to the second handle in a request */
	protected range(parameters: Parameters): Attribute[] {
		const start = parameters.uint16(0);
		const end = parameters.uint16(2);
		if (!start || start > end) throw new AttError(AttErrorCode.InvalidHandle, start);
		return this.database.attributes.filter(({ handle }) => handle >= start && handle <= end);
	}

	/** Put as many entries as fit after a prefix, stopping at one that isn't as long as the first */
	protected list(entries: Iterable<Uint8Array>, prefix: (length: number) => Uint8Array): Uint8Array {
		const parts: Uint8Array[] = [];
		let room = this.mtu - 1;

		for (const entry of entries) {
			if (!parts.length) {
				parts.push(prefix(entry.byteLength));
				room -= parts[0].byteLength;
			} else if (entry.byteLength != parts[1].byteLength) break;

			if (entry.byteLength > room) break;
			parts.push(entry);
			room -= entry.byteLength;
		}

		if (!parts.length) throw new AttError(AttErrorCode.AttributeNotFound);
		return concat(parts);
	}

	protected find_information(range: Attribute[]): Uint8Array {
		const entries = range.map(({ handle, type }) => concat([uint16(handle), uuid_bytes(type)]));
		return this.list(entries, length => Uint8Array.of(length == 4 ? 1 : 2));
	}

	/** Values that would have to be read from the device don't match */
	protected find_by_type_value(range: Attribute[], type: string, value: Uint8Array): Uint8Array {
		const matches = range.filter(attribute => attribute.type == type && attribute.kind == 'declaration' && equal(attribute.value, value));
		return this.list(
			matches.map(({ handle, group_end }) => concat([uint16(handle), uint16(group_end)])),
			() => new Uint8Array()
		);
	}

	protected async read_by_type(range: Attribute[], type: string): Promise<Uint8Array> {
		const matches = range.filter(attribute => attribute.type == type);

		const entry = (handle: number, value: Uint8Array): Uint8Array =>
			concat([uint16(handle), value.subarray(0, Math.min(this.mtu - 4, 0xff - 2))]);

		// Reading a value the response has no room for could still have an effect on the device
		const [first] = matches;
		const entries =
			first && first.kind != 'declaration'
				? [entry(first.handle, await this.read_value(first))]
				: matches.flatMap(attribute => (attribute.kind == 'declaration' ? [entry(attribute.handle, attribute.value)] : []));

		return this.list(entries, length => Uint8Array.of(length));
	}

	protected read_by_group_type(range: Attribute[], type: string): Uint8Array {
		if (type != PRIMARY_SERVICE && type != SECONDARY_SERVICE) throw new AttError(AttErrorCode.UnsupportedGroupType);

		const entries = range.flatMap(attribute =>
			attribute.type == type && attribute.kind == 'declaration'
				? [concat([uint16(attribute.handle), uint16(attribute.group_end), attribute.value])]
				: []
		);
		return this.list(entries, length => Uint8Array.of(length));
	}

	/** Keep changes to a characteristic until it has been dealt with */
	protected hold(characteristic: BluetoothRemoteGATTCharacteristic): DataView[] {
		const changes = this.held.get(characteristic) ?? [];
		this.held.set(characteristic, changes);
		return changes;
	}

	protected async read_value(attribute: Attribute): Promise<Uint8Array> {
		const { handle } = attribute;

		try {
			switch (attribute.kind) {
				case 'declaration':
					return attribute.value;
				case 'configuration':
					return uint16(this.subscriptions.get(attribute.characteristic)?.configuration ?? 0);
				case 'descriptor':
					return bytes_of(await attribute.descriptor.readValue());
				case 'value': {
					const { characteristic } = attribute;
					if (!characteristic.properties.read) throw new AttError(AttErrorCode.ReadNotPermitted);

					// Reading a value makes the same event as being notified of one
					const changes = this.hold(characteristic);
					const value = await characteristic.readValue();
					const own = changes.indexOf(value);
					if (own >= 0) changes.splice(own, 1);
					return bytes_of(value);
				}
			}
		} catch (error) {
			throw att_error(error, handle);
		}
	}

	protected async read_blob(attribute: Attribute, offset: number): Promise<Uint8Array> {
		const { handle } = attribute;

		if (!offset || this.long_value?.handle != handle) {
			this.long_value = undefined;
			this.long_value = { handle, value: await this.read_value(attribute) };
		}

		const { value } = this.long_value;
		if (offset > value.byteLength) throw new AttError(AttErrorCode.InvalidOffset);
		return value.subarray(offset, offset + this.mtu - 1);
	}

	protected async read_multiple(parameters: Parameters): Promise<Uint8Array> {
		parameters.expect_at_least(4);
		const { byteLength } = parameters.rest(0);
		if (byteLength % 2) throw new AttError(AttErrorCode.InvalidPdu);

		const attributes: Attribute[] = [];
		for (let offset = 0; offset < byteLength; offset += 2) attributes.push(this.find(parameters.uint16(offset)));

		const values: Uint8Array[] = [];
		for (const attribute of attributes) values.push(await this.read_value(attribute));
		return concat(values).subarray(0, this.mtu - 1);
	}

	protected assert_writable(attribute: Attribute): void {
		const { kind, handle } = attribute;
		if (kind == 'declaration' || (kind == 'value' && !attribute.characteristic.properties.write))
			throw new AttError(AttErrorCode.WriteNotPermitted, handle);
	}

	protected async write(attribute: Attribute, value: Uint8Array): Promise<void> {
		this.assert_writable(attribute);
		if (value.byteLength > maxValueLength) throw new AttError(AttErrorCode.InvalidAttributeValueLength, attribute.handle);

		this.long_value = undefined;

		try {
			switch (attribute.kind) {
				case 'value':
					await attribute.characteristic.writeValueWithResponse(value.slice());
					break;
				case 'descriptor':
					await attribute.descriptor.writeValue(value.slice());
					break;
				case 'configuration':
					await this.configure(attribute.characteristic, attribute.handle, value);
			}
		} catch (error) {
			throw att_error(error, attribute.handle);
		}
	}

	protected async write_command(attribute: Attribute, value: Uint8Array): Promise<void> {
		if (attribute.kind != 'value' || !attribute.characteristic.properties.writeWithoutResponse)
			throw new AttError(AttErrorCode.WriteNotPermitted, attribute.handle);

		this.long_value = undefined;
		await attribute.characteristic.writeValueWithoutResponse(value.slice());
	}

	protected prepare_write(attribute: Attribute, offset: number, value: Uint8Array): void {
		this.assert_writable(attribute);
		if (this.prepared.length >= maxPreparedWrites) throw new AttError(AttErrorCode.PrepareQueueFull, attribute.handle);
		this.prepared.push({ attribute, offset, value });
	}

	/** Write what was prepared. Web Bluetooth only writes whole values, so the parts of one have to add up to that. */
	protected async execute_write(flags: number): Promise<void> {
		const prepared = this.prepared.splice(0);
		if (!flags) return;
		if (flags != 1) throw new AttError(AttErrorCode.InvalidPdu);

		const values = new Map<Attribute, Uint8Array[]>();
		for (const { attribute, offset, value } of prepared) {
			const parts = values.get(attribute) ?? [];
			if (offset != concat(parts).byteLength) throw new AttError(AttErrorCode.InvalidOffset, attribute.handle);
			values.set(attribute, [...parts, value]);
		}

		for (const [attribute, parts] of values) await this.write(attribute, concat(parts));
	}

	/** Change what the client is told about. Web Bluetooth doesn't let anyone else write this descriptor. */
	protected async configure(characteristic: BluetoothRemoteGATTCharacteristic, handle: number, value: Uint8Array): Promise<void> {
		if (value.byteLength != 2) throw new AttError(AttErrorCode.InvalidAttributeValueLength);

		const { notify, indicate } = characteristic.properties;
		const configuration = value[0] & 3;
		if ((configuration & 1 && !notify) || (configuration & 2 && !indicate)) throw new AttError(AttErrorCode.ImproperConfiguration);

		const existing = this.subscriptions.get(characteristic);

		if (existing && configuration) {
			existing.configuration = configuration;
			return;
		}

		if (existing) {
			await characteristic.stopNotifications();
			characteristic.removeEventListener('characteristicvaluechanged', existing.listener);
			this.subscriptions.delete(characteristic);
			return;
		}

		if (!configuration) return;

		const value_handle = this.database.attributes.find(
			attribute => attribute.kind == 'value' && attribute.characteristic === characteristic
		)!.handle;

		const listener = (): void => {
			if (characteristic.value) this.changed(characteristic, characteristic.value);
		};

		this.hold(characteristic);
		this.subscriptions.set(characteristic, { handle: value_handle, listener, configuration });
		characteristic.addEventListener('characteristicvaluechanged', listener);

		try {
			await characteristic.startNotifications();
		} catch (error) {
			characteristic.removeEventListener('characteristicvaluechanged', listener);
			this.subscriptions.delete(characteristic);
			throw error;
		}
	}

	/** Tell the client about a new value */
	protected changed(characteristic: BluetoothRemoteGATTCharacteristic, value: DataView): void {
		const held = this.held.get(characteristic);
		if (held) {
			held.push(value);
			return;
		}

		const subscription = this.subscriptions.get(characteristic);
		if (!subscription) return;

		const { handle, configuration } = subscription;
		const contents = concat([uint16(handle), bytes_of(value).subarray(0, this.mtu - 3)]);

		if (configuration & 1) {
			this.send(concat([Uint8Array.of(AttOpcode.Notification), contents]));
			return;
		}

		this.indications.push(concat([Uint8Array.of(AttOpcode.Indication), contents]));
		if (this.indications.length == 1) this.indicate();
	}

	protected indicate(): void {
		this.send(this.indications[0]);
		this.timer = setTimeout(this.timed_out, transactionTimeout);
	}

	protected confirm(): void {
		if (!this.indications.length) return;
		clearTimeout(this.timer);
		this.indications.shift();
		if (this.indications.length) this.indicate();
	}
}
