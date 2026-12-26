// SPDX-License-Identifier: LGPL-3.0-or-later
// A WebUSB that behaves like its specification, including what it refuses.
import { setImmediate } from 'node:timers/promises';

const protected_classes = [0x01, 0x03, 0x08, 0x09, 0x0b, 0x0e, 0x10, 0xe0];

const fail = (name: string, message: string = name): never => {
	throw new DOMException(message, name);
};

const view = (bytes: Uint8Array | number[]): DataView => new DataView(new Uint8Array(bytes).buffer);

const bulk = (endpointNumber: number, direction: 'in' | 'out', packetSize = 64) => ({ endpointNumber, direction, packetSize, type: 'bulk' as const });

function alternate(alternateSetting: number, interfaceClass: number, endpoints: USBEndpoint[], interfaceName: string | null = null) {
	return { alternateSetting, interfaceClass, interfaceSubclass: 1, interfaceProtocol: 2, interfaceName, endpoints };
}

interface Configuration extends Omit<USBConfiguration, 'interfaces'> {
	interfaces: Omit<USBInterface, 'alternate' | 'claimed'>[];
}

const configurations: Configuration[] = [
	{
		configurationValue: 1,
		configurationName: 'Main',
		interfaces: [
			{
				interfaceNumber: 0,
				alternates: [
					alternate(0, 0xff, [bulk(1, 'in'), bulk(2, 'out'), { ...bulk(3, 'in', 8), type: 'interrupt' }], 'Data'),
					alternate(1, 0xff, [
						{ ...bulk(4, 'in', 32), type: 'isochronous' },
						{ ...bulk(4, 'out', 32), type: 'isochronous' },
					]),
				],
			},
			{ interfaceNumber: 1, alternates: [alternate(0, 0x03, [{ ...bulk(5, 'in', 8), type: 'interrupt' }])] },
			{ interfaceNumber: 2, alternates: [alternate(0, 0xff, [bulk(6, 'in')])] },
		],
	},
	{ configurationValue: 2, configurationName: null, interfaces: [{ interfaceNumber: 0, alternates: [alternate(0, 0xff, [])] }] },
];

interface PendingIn {
	endpoint: number;
	length: number;
	resolve(result: USBInTransferResult): void;
	reject(error: unknown): void;
}

export class FakeUsbDevice {
	usbVersionMajor = 2;
	usbVersionMinor = 1;
	usbVersionSubminor = 0;
	deviceClass = 0;
	deviceSubclass = 0;
	deviceProtocol = 0;
	vendorId = 0x1209;
	productId = 0xabc;
	deviceVersionMajor = 1;
	deviceVersionMinor = 2;
	deviceVersionSubminor = 3;
	manufacturerName: string | null = 'Maker';
	productName: string | null = 'Widget';
	serialNumber: string | null = null;
	configurations = configurations;
	opened = false;

	connected = true;
	/** Everything that reached the device */
	readonly log: string[] = [];
	readonly claimed = new Set<number>();
	readonly pending: PendingIn[] = [];
	/** What to make `open` reject with */
	open_error?: string;
	/** Keeps control transfers from finishing */
	stuck = false;
	/** Whether another program has the interfaces */
	busy = false;

	protected value: number | null = 1;
	protected readonly alternates = new Map<number, number>();

	get configuration(): Configuration | null {
		return this.configurations.find(({ configurationValue }) => configurationValue == this.value) ?? null;
	}

	/** Have the device send something, which answers the transfer that asked first */
	push(endpoint: number, data: Uint8Array | number[], status: USBTransferStatus = 'ok'): void {
		const index = this.pending.findIndex(pending => pending.endpoint == endpoint);
		if (index < 0) throw new Error(`Nothing is reading from endpoint ${endpoint}`);
		const [{ length, resolve }] = this.pending.splice(index, 1);
		if (data.length > length) resolve({ status: 'babble' });
		else resolve({ status, data: view(data) });
	}

	protected abort(filter: (pending: PendingIn) => boolean = () => true, name = 'AbortError'): void {
		for (const pending of this.pending.filter(filter)) {
			this.pending.splice(this.pending.indexOf(pending), 1);
			pending.reject(new DOMException(name, name));
		}
	}

	unplug(): void {
		this.connected = false;
		this.opened = false;
		this.abort(undefined, 'NetworkError');
	}

	protected find(number: number) {
		if (!this.connected) fail('NotFoundError');
		if (!this.opened || !this.configuration) fail('InvalidStateError');
		return this.configuration!.interfaces.find(({ interfaceNumber }) => interfaceNumber == number) ?? fail('NotFoundError');
	}

	protected check(): void {
		if (!this.connected) fail('NotFoundError');
		if (!this.opened || !this.configuration) fail('InvalidStateError');
	}

	protected endpoint(endpointNumber: number, direction: 'in' | 'out', ...types: string[]) {
		this.check();
		for (const { interfaceNumber, alternates } of this.configuration!.interfaces) {
			if (!this.claimed.has(interfaceNumber)) continue;
			const current = alternates.find(({ alternateSetting }) => alternateSetting == (this.alternates.get(interfaceNumber) ?? 0))!;
			const endpoint = current.endpoints.find(e => e.endpointNumber == endpointNumber && e.direction == direction);
			if (!endpoint) continue;
			if (types.length && !types.includes(endpoint.type)) fail('InvalidAccessError');
			return endpoint;
		}
		return fail('NotFoundError', `endpoint ${endpointNumber} ${direction}`);
	}

	async open(): Promise<void> {
		if (!this.connected) fail('NotFoundError');
		await setImmediate();
		if (this.open_error) fail(this.open_error);
		this.opened = true;
		this.log.push('open');
	}

	async close(): Promise<void> {
		if (!this.connected) fail('NotFoundError');
		if (!this.opened) return;
		this.abort();
		this.claimed.clear();
		this.alternates.clear();
		await setImmediate();
		this.opened = false;
		this.log.push('close');
	}

	async selectConfiguration(value: number): Promise<void> {
		if (!this.configurations.some(({ configurationValue }) => configurationValue == value)) fail('NotFoundError');
		if (!this.opened) fail('InvalidStateError');
		this.abort();
		this.value = value;
		this.claimed.clear();
		this.alternates.clear();
		this.log.push(`configuration ${value}`);
	}

	async claimInterface(number: number): Promise<void> {
		const { alternates } = this.find(number);
		if (alternates.some(({ interfaceClass }) => protected_classes.includes(interfaceClass))) fail('SecurityError');
		await setImmediate();
		if (this.busy) fail('NetworkError');
		this.claimed.add(number);
		this.log.push(`claim ${number}`);
	}

	async releaseInterface(number: number): Promise<void> {
		this.find(number);
		await setImmediate();
		this.claimed.delete(number);
		this.alternates.delete(number);
		this.log.push(`release ${number}`);
	}

	async selectAlternateInterface(number: number, alternateSetting: number): Promise<void> {
		const { alternates } = this.find(number);
		if (!this.claimed.has(number)) fail('InvalidStateError');
		if (!alternates.some(alternate => alternate.alternateSetting == alternateSetting)) fail('NotFoundError');
		this.abort();
		// This device has nothing to switch between here, and says so
		if (alternates.length == 1) fail('NetworkError');
		this.alternates.set(number, alternateSetting);
		this.log.push(`alternate ${number} ${alternateSetting}`);
	}

	protected validate({ requestType, recipient, request, index }: USBControlTransferParameters, direction: 'in' | 'out'): void {
		this.check();
		if (requestType == 'standard' && (direction == 'out' || ![0, 6, 8, 10, 12].includes(request))) fail('SecurityError');
		if (recipient == 'interface') {
			const { alternates } = this.find(index & 0xff);
			if (alternates.some(({ interfaceClass }) => protected_classes.includes(interfaceClass))) fail('SecurityError');
			if (!this.claimed.has(index & 0xff)) fail('InvalidStateError');
		}
		if (recipient == 'endpoint') this.endpoint(index & 0xf, index & 0x80 ? 'in' : 'out');
	}

	/** The descriptors have more in them than WebUSB says, like the ones of a real device */
	descriptor(value: number): number[] | undefined {
		if (value == 0x100) return [18, 1, 0x10, 2, 0, 0, 0, 64, 0x09, 0x12, 0xbc, 0x0a, 0x23, 1, 1, 2, 0, 2];
		if (value == 0x200) return [9, 2, 12, 0, 3, 1, 4, 0x80, 50, 3, 0x24, 7];
		if (value == 0x201) return [9, 2, 9, 0, 1, 2, 0, 0x80, 50];
	}

	async controlTransferIn(setup: USBControlTransferParameters, length: number): Promise<USBInTransferResult> {
		this.validate(setup, 'in');
		if (this.stuck) return await new Promise((resolve, reject) => this.pending.push({ endpoint: 0, length, resolve, reject }));
		await setImmediate();
		if (setup.requestType == 'standard') {
			const answer = this.descriptor(setup.value);
			return answer ? { status: 'ok', data: view(answer.slice(0, length)) } : { status: 'stall' };
		}
		this.log.push(`control in ${JSON.stringify(setup)}`);
		return { status: 'ok', data: view([1, 2, 3].slice(0, length)) };
	}

	async controlTransferOut(setup: USBControlTransferParameters, data: Uint8Array<ArrayBuffer>) {
		this.validate(setup, 'out');
		if (data.buffer instanceof SharedArrayBuffer) throw new TypeError('shared memory');
		await setImmediate();
		this.log.push(`control out ${setup.recipient} ${setup.request} [${data.join()}]`);
		return { status: 'ok', bytesWritten: data.byteLength };
	}

	async clearHalt(direction: 'in' | 'out', number: number): Promise<void> {
		this.endpoint(number, direction);
		this.log.push(`clear ${direction} ${number}`);
	}

	async transferIn(number: number, length: number): Promise<USBInTransferResult> {
		this.endpoint(number, 'in', 'bulk', 'interrupt');
		return await new Promise((resolve, reject) => this.pending.push({ endpoint: number, length, resolve, reject }));
	}

	async transferOut(number: number, data: Uint8Array<ArrayBuffer>) {
		this.endpoint(number, 'out', 'bulk', 'interrupt');
		if (data.buffer instanceof SharedArrayBuffer) throw new TypeError('shared memory');
		const copy = data.slice();
		await setImmediate();
		if (copy[0] == 0xff) return { status: 'stall', bytesWritten: 0 };
		this.log.push(`out ${number} [${copy.join()}]`);
		return { status: 'ok', bytesWritten: copy.byteLength };
	}

	async isochronousTransferIn(number: number, lengths: number[]) {
		this.endpoint(number, 'in', 'isochronous');
		await setImmediate();
		return {
			packets: lengths.map((length, index) => ({ status: index == 1 ? 'babble' : 'ok', data: view(new Array(index + 1).fill(index + 1)) })),
		};
	}

	async isochronousTransferOut(number: number, data: Uint8Array<ArrayBuffer>, lengths: number[]) {
		this.endpoint(number, 'out', 'isochronous');
		await setImmediate();
		this.log.push(`isochronous out [${data.join()}]`);
		return { packets: lengths.map(bytesWritten => ({ status: 'ok', bytesWritten })) };
	}

	async reset(): Promise<void> {
		this.check();
		this.abort();
		this.log.push('reset');
	}
}

type Listener = (event: { device: FakeUsbDevice }) => void;

export class FakeUsb {
	/** What the page can use already */
	readonly granted: FakeUsbDevice[] = [];
	/** What the user can pick from */
	readonly attached: FakeUsbDevice[] = [];
	readonly listeners = { connect: new Set<Listener>(), disconnect: new Set<Listener>() };
	/** Whether the page is handling a click */
	activated = false;
	/** Whether the page's permissions policy has USB */
	allowed = true;
	last_filters?: USBDeviceFilter[];

	async getDevices() {
		await setImmediate();
		if (!this.allowed) fail('SecurityError');
		return [...this.granted];
	}

	async requestDevice({ filters }: { filters: USBDeviceFilter[] }) {
		this.last_filters = filters;
		for (const { vendorId, productId, classCode, subclassCode } of filters) {
			if (productId !== undefined && vendorId === undefined) throw new TypeError('productId without vendorId');
			if (subclassCode !== undefined && classCode === undefined) throw new TypeError('subclassCode without classCode');
		}
		if (!this.activated) fail('SecurityError');
		await setImmediate();

		const picked = this.attached.find(device =>
			filters.some(
				({ vendorId = device.vendorId, productId = device.productId }) => vendorId == device.vendorId && productId == device.productId
			)
		);
		if (!picked) return fail('NotFoundError');
		if (!this.granted.includes(picked)) this.granted.push(picked);
		return picked;
	}

	addEventListener(type: 'connect' | 'disconnect', listener: Listener): void {
		this.listeners[type].add(listener);
	}

	removeEventListener(type: 'connect' | 'disconnect', listener: Listener): void {
		this.listeners[type].delete(listener);
	}

	plug(device: FakeUsbDevice): void {
		this.granted.push(device);
		for (const listener of this.listeners.connect) listener({ device });
	}

	unplug(device: FakeUsbDevice): void {
		this.granted.splice(this.granted.indexOf(device), 1);
		device.unplug();
		for (const listener of this.listeners.disconnect) listener({ device });
	}
}
