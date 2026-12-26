// SPDX-License-Identifier: LGPL-3.0-or-later
// A fake of the Web Bluetooth API with the restrictions its specification has.
import { setImmediate } from 'node:timers/promises';

const base = '-0000-1000-8000-00805f9b34fb';

export const uuid = (alias: number): string => alias.toString(16).padStart(8, '0') + base;

const canonical = (alias: string | number): string => {
	if (typeof alias == 'number') return uuid(alias);
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(alias)) throw new TypeError('Invalid Service name');
	return alias;
};

const blocked_services = [uuid(0x1812)];
const blocked_writes = [uuid(0x2902), uuid(0x2903)];

function fail(name: string, message: string = name): never {
	throw new DOMException(message, name);
}

function copy(data: ArrayLike<number>): DataView {
	return new DataView(Uint8Array.from(data).buffer);
}

export interface FakeDescriptor {
	uuid: string;
	value: number[];
}

export interface FakeCharacteristic {
	uuid: string;
	properties: string[];
	value: number[];
	descriptors?: FakeDescriptor[];
	/** What operations fail with */
	error?: string;
	/** Notify once with this while the characteristic is being read or subscribed to */
	interrupt?: number[];
}

export interface FakeService {
	uuid: string;
	secondary?: boolean;
	includes?: FakeService[];
	characteristics: FakeCharacteristic[];
}

/** The device itself, which carries on when the page isn't connected */
export class FakePeripheral {
	/** What was done to the device, e.g. `write 2a37` */
	public readonly log: string[] = [];

	public in_range: boolean = true;

	/** Set to hold up operations and connections */
	public gate?: Promise<void>;

	public object?: WebDevice;

	public readonly id: string;
	public readonly name: string | undefined;
	public services: FakeService[];

	public constructor(id: string, name: string | undefined, services: FakeService[]) {
		this.id = id;
		this.name = name;
		this.services = services;
	}

	public notify(characteristic: FakeCharacteristic, value: number[]): void {
		this.object?.gatt.notify(characteristic, value);
	}
}

const property_names = [
	'broadcast',
	'read',
	'writeWithoutResponse',
	'write',
	'notify',
	'indicate',
	'authenticatedSignedWrites',
	'reliableWrite',
	'writableAuxiliaries',
];

class WebDescriptor {
	public readonly uuid: string;

	protected readonly gatt: WebServer;
	protected readonly fake: FakeDescriptor;

	public constructor(gatt: WebServer, fake: FakeDescriptor) {
		this.gatt = gatt;
		this.fake = fake;
		this.uuid = fake.uuid;
	}

	public readValue(): Promise<DataView> {
		return this.gatt.operate(this, `read ${this.uuid.slice(4, 8)}`, () => copy(this.fake.value));
	}

	public async writeValue(value: Uint8Array): Promise<void> {
		if (blocked_writes.includes(this.uuid)) fail('SecurityError');
		await this.gatt.operate(this, `write ${this.uuid.slice(4, 8)}`, () => void (this.fake.value = [...value]));
	}
}

class WebCharacteristic extends EventTarget {
	public readonly uuid: string;
	public readonly properties: Record<string, boolean>;
	public value: DataView | null = null;

	protected readonly gatt: WebServer;
	public readonly fake: FakeCharacteristic;

	public constructor(gatt: WebServer, fake: FakeCharacteristic) {
		super();
		this.gatt = gatt;
		this.fake = fake;
		this.uuid = fake.uuid;
		this.properties = Object.fromEntries(property_names.map(name => [name, fake.properties.includes(name)]));
	}

	public change(value: DataView): void {
		this.value = value;
		this.dispatchEvent(new Event('characteristicvaluechanged', { bubbles: true }));
	}

	protected interrupt(): void {
		const { interrupt } = this.fake;
		if (!interrupt) return;
		delete this.fake.interrupt;
		this.change(copy(interrupt));
	}

	public async getDescriptors(): Promise<WebDescriptor[]> {
		const found = await this.gatt.operate(this, '', () => (this.fake.descriptors ?? []).map(fake => new WebDescriptor(this.gatt, fake)));
		return found.length ? found : fail('NotFoundError');
	}

	public async readValue(): Promise<DataView> {
		return await this.gatt.operate(this, `read ${this.uuid.slice(4, 8)}`, () => {
			if (!this.properties.read) fail('NotSupportedError');
			if (this.fake.error) fail(this.fake.error);
			this.interrupt();
			const value = copy(this.fake.value);
			this.change(value);
			return value;
		});
	}

	protected async write(kind: string, property: string, value: ArrayBufferView): Promise<void> {
		if (value.buffer instanceof SharedArrayBuffer) throw new TypeError('The value must not be shared');
		if (value.byteLength > 512) fail('InvalidModificationError');
		const bytes = [...new Uint8Array(value.buffer, value.byteOffset, value.byteLength)];
		await this.gatt.operate(this, `${kind} ${this.uuid.slice(4, 8)}`, () => {
			if (!this.properties[property]) fail('NotSupportedError');
			if (this.fake.error) fail(this.fake.error);
			this.fake.value = bytes;
		});
	}

	public writeValueWithResponse(value: ArrayBufferView): Promise<void> {
		return this.write('write', 'write', value);
	}

	public writeValueWithoutResponse(value: ArrayBufferView): Promise<void> {
		return this.write('command', 'writeWithoutResponse', value);
	}

	public async startNotifications(): Promise<this> {
		return await this.gatt.operate(this, `start ${this.uuid.slice(4, 8)}`, () => {
			if (!this.properties.notify && !this.properties.indicate) fail('NotSupportedError');
			if (this.fake.error) fail(this.fake.error);
			this.gatt.notifying.add(this);
			this.interrupt();
			return this;
		});
	}

	public async stopNotifications(): Promise<this> {
		return await this.gatt.operate(this, `stop ${this.uuid.slice(4, 8)}`, () => {
			this.gatt.notifying.delete(this);
			return this;
		});
	}
}

class WebService {
	public readonly uuid: string;
	public readonly isPrimary: boolean;

	protected readonly gatt: WebServer;
	protected readonly fake: FakeService;

	public constructor(gatt: WebServer, fake: FakeService) {
		this.gatt = gatt;
		this.fake = fake;
		this.uuid = fake.uuid;
		this.isPrimary = !fake.secondary;
	}

	public async getCharacteristics(): Promise<WebCharacteristic[]> {
		const found = await this.gatt.operate(this, '', () => this.fake.characteristics.map(fake => new WebCharacteristic(this.gatt, fake)));
		return found.length ? found : fail('NotFoundError');
	}

	public async getIncludedServices(): Promise<WebService[]> {
		const found = await this.gatt.operate(this, '', () => (this.fake.includes ?? []).map(fake => this.gatt.service_for(fake)));
		return found.length ? found : fail('NotFoundError');
	}
}

class WebServer {
	public connected: boolean = false;

	public readonly notifying = new Set<WebCharacteristic>();

	/** Bumped by a disconnect, which nothing from before survives */
	protected session = 0;
	protected attempt = 0;
	protected busy = false;

	protected readonly sessions = new WeakMap<object, number>();
	protected services = new Map<FakeService, WebService>();

	public readonly device: WebDevice;

	public constructor(device: WebDevice) {
		this.device = device;
	}

	public async connect(): Promise<this> {
		if (this.connected) return this;
		const attempt = ++this.attempt;
		await setImmediate();
		await this.device.fake.gate;
		if (attempt != this.attempt) fail('AbortError');
		if (!this.device.fake.in_range) fail('NetworkError', 'Connection attempt failed.');
		this.connected = true;
		this.device.fake.log.push('connect');
		return this;
	}

	public disconnect(): void {
		this.attempt++;
		if (!this.connected) return;
		this.connected = false;
		this.session++;
		this.services.clear();
		this.notifying.clear();
		this.device.fake.log.push('disconnect');
		this.device.dispatchEvent(new Event('gattserverdisconnected', { bubbles: true }));
	}

	public async operate<T>(attribute: object, entry: string, action: () => T): Promise<T> {
		if (!this.connected) fail('NetworkError', 'GATT Server is disconnected.');
		if (!this.sessions.has(attribute)) this.sessions.set(attribute, this.session);
		if (this.sessions.get(attribute) != this.session) fail('InvalidStateError');
		if (this.busy) fail('NetworkError', 'GATT operation already in progress.');

		const { session } = this;
		this.busy = true;
		try {
			await setImmediate();
			await this.device.fake.gate;
			if (session != this.session) fail('NetworkError', 'GATT Server is disconnected.');
			if (entry) this.device.fake.log.push(entry);
			return action();
		} finally {
			this.busy = false;
		}
	}

	public service_for(fake: FakeService): WebService {
		let service = this.services.get(fake);
		if (!service) this.services.set(fake, (service = new WebService(this, fake)));
		this.sessions.set(service, this.session);
		return service;
	}

	public async getPrimaryServices(): Promise<WebService[]> {
		const { allowed, fake } = this.device;
		if (!allowed.size) fail('SecurityError', 'Origin is not allowed to access any service.');
		const visible = fake.services.filter(({ uuid, secondary }) => !secondary && allowed.has(uuid) && !blocked_services.includes(uuid));
		const found = await this.operate({}, '', () => visible.map(service => this.service_for(service)));
		return found.length ? found : fail('NotFoundError', 'No Services found in device.');
	}

	public notify(fake: FakeCharacteristic, value: number[]): void {
		for (const characteristic of this.notifying) if (characteristic.fake === fake) characteristic.change(copy(value));
	}
}

class WebDevice extends EventTarget {
	public readonly gatt: WebServer;
	public readonly id: string;
	public readonly name?: string;
	public readonly allowed = new Set<string>();

	public readonly fake: FakePeripheral;

	public constructor(fake: FakePeripheral) {
		super();
		this.fake = fake;
		this.gatt = new WebServer(this);
		this.id = fake.id;
		this.name = fake.name;
	}
}

export class FakeBluetooth extends EventTarget {
	/** Whether the page is handling something the user did */
	public gesture: boolean = false;

	/** What the user picks */
	public choice?: FakePeripheral;

	public available: boolean = true;

	public last_request?: RequestDeviceOptions;

	/** Keeps the chooser open */
	public choosing?: Promise<void>;

	/** Only there after `grant`, since most browsers have it behind a flag */
	public getDevices?: () => Promise<WebDevice[]>;

	/** Have devices the page can already use */
	public grant(devices: FakePeripheral[], services: number[]): void {
		this.getDevices = () => Promise.resolve(devices.map(fake => this.allow(fake, services)));
	}

	public getAvailability(): Promise<boolean> {
		return Promise.resolve(this.available);
	}

	public set_available(value: boolean): void {
		this.available = value;
		this.dispatchEvent(Object.assign(new Event('availabilitychanged'), { value }));
	}

	protected allow(fake: FakePeripheral, services: (string | number)[]): WebDevice {
		fake.object ??= new WebDevice(fake);
		for (const service of services) fake.object.allowed.add(canonical(service));
		return fake.object;
	}

	public async requestDevice(options: RequestDeviceOptions): Promise<WebDevice> {
		this.last_request = options;
		const { filters, acceptAllDevices } = { filters: undefined, acceptAllDevices: false, ...options };
		if (!filters == !acceptAllDevices) throw new TypeError('Either filters or acceptAllDevices');
		if (!this.gesture) fail('SecurityError', 'Must be handling a user gesture to show a permission request.');
		this.gesture = false;

		const filtered = (filters ?? []).flatMap(({ services }) => services ?? []);
		const services = [...filtered, ...(options.optionalServices ?? [])].map(canonical);
		for (const service of filtered) if (blocked_services.includes(canonical(service))) fail('SecurityError');

		await setImmediate();
		await this.choosing;
		if (!this.available || !this.choice) fail('NotFoundError', 'User cancelled the requestDevice() chooser.');
		return this.allow(this.choice, services);
	}
}

/** Put a fake where the driver looks for the API, or take it away */
export function install_bluetooth(bluetooth?: FakeBluetooth): void {
	Object.defineProperty(navigator, 'bluetooth', { value: bluetooth, configurable: true });
	Object.defineProperty(navigator, 'userActivation', {
		value: bluetooth && {
			get isActive() {
				return bluetooth.gesture;
			},
		},
		configurable: true,
	});
}
