// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import { debug, err, info } from 'kerium/log';
import { Device } from '../../device.js';
import { Module } from '../../module.js';
import { wait_event_any, WaitQueue } from '../../wait.js';
import type { PlatformDevice } from '../base/platform.js';
import { PlatformDriver } from '../base/platform.js';
import type { IIOSamples } from './buffer.js';
import type { IIOChannel, IIOChannelInfo, IIOChannelType, IIOValue } from './channel.js';
import { timestamp_channel } from './channel.js';
import { IIODevice, industrialio } from './core.js';

interface SensorEventLike {
	/** Set for `error` events */
	readonly error?: { readonly name: string; readonly message: string };
}

/** The part of `Sensor` and the classes based on it that this driver uses. */
export interface SensorLike {
	readonly hasReading: boolean;
	readonly timestamp: number | null;
	readonly x?: number | null;
	readonly y?: number | null;
	readonly z?: number | null;
	readonly illuminance?: number | null;
	readonly quaternion?: readonly number[] | null;
	start(): void;
	stop(): void;
	addEventListener(type: string, listener: (event: SensorEventLike) => void): void;
	removeEventListener(type: string, listener: (event: SensorEventLike) => void): void;
}

type SensorConstructor = new (options: { frequency: number }) => SensorLike;

type SensorClass =
	| 'Accelerometer'
	| 'LinearAccelerationSensor'
	| 'GravitySensor'
	| 'Gyroscope'
	| 'Magnetometer'
	| 'AmbientLightSensor'
	| 'AbsoluteOrientationSensor'
	| 'RelativeOrientationSensor';

type SensorPermission = 'accelerometer' | 'gyroscope' | 'magnetometer' | 'ambient-light-sensor';

/** The part of `globalThis` this driver uses. */
export interface SensorHost extends Partial<Record<SensorClass, SensorConstructor>> {
	navigator?: { permissions?: { query(descriptor: { name: string }): Promise<PermissionStatus> } };
}

interface SensorKind {
	readonly api: SensorClass;
	readonly permissions: readonly SensorPermission[];
	readonly channels: readonly IIOChannel[];
	/** What a raw value has to be multiplied with to get the unit IIO uses */
	readonly scale: { value: number; digits: 6 | 9 };
	/** How many raw values there are to the unit the browser uses */
	readonly resolution: number;
	/** The default in Hz */
	readonly sampling_frequency: number;
	/** The values in the order of the channels, in the unit the browser uses */
	values(sensor: SensorLike): readonly (number | readonly number[])[];
}

const shared = { info_separate: ['raw'], info_shared_by_type: ['scale'], info_shared_by_all: ['sampling_frequency'] } as const;

function axes(type: IIOChannelType, prefix: string = ''): Pick<SensorKind, 'channels' | 'values' | 'sampling_frequency'> {
	return {
		sampling_frequency: 60,
		channels: [
			...['x', 'y', 'z'].map((axis, scan_index): IIOChannel => ({
				...shared,
				type,
				modifier: prefix + axis,
				scan_index,
				scan_type: { sign: 's', realbits: 32, storagebits: 32 },
			})),
			timestamp_channel(3),
		],
		values: ({ x, y, z }) => [x ?? 0, y ?? 0, z ?? 0],
	};
}

const rotation: Pick<SensorKind, 'channels' | 'values' | 'sampling_frequency' | 'scale' | 'resolution'> = {
	sampling_frequency: 60,
	scale: { value: 1e-9, digits: 9 },
	resolution: 1e9,
	channels: [
		{
			...shared,
			type: 'rot',
			modifier: 'quaternion',
			scan_index: 0,
			scan_type: { sign: 's', realbits: 32, storagebits: 32, repeat: 4 },
		},
		timestamp_channel(1),
	],
	values: ({ quaternion }) => [quaternion ?? [0, 0, 0, 0]],
};

const micro = { value: 1e-6, digits: 6 } as const;

/** Every kind of sensor, by the name Linux's HID sensor drivers give it */
const kinds = {
	accel_3d: { ...axes('accel'), api: 'Accelerometer', permissions: ['accelerometer'], scale: micro, resolution: 1e6 },
	linear_accel_3d: { ...axes('accel', 'linear_'), api: 'LinearAccelerationSensor', permissions: ['accelerometer'], scale: micro, resolution: 1e6 },
	gravity: { ...axes('gravity'), api: 'GravitySensor', permissions: ['accelerometer'], scale: micro, resolution: 1e6 },
	gyro_3d: { ...axes('anglvel'), api: 'Gyroscope', permissions: ['gyroscope'], scale: micro, resolution: 1e6 },
	// Browsers use microteslas and IIO uses gauss, which is 100 of them
	magn_3d: { ...axes('magn'), api: 'Magnetometer', permissions: ['magnetometer'], scale: micro, resolution: 1e4 },
	als: {
		api: 'AmbientLightSensor',
		permissions: ['ambient-light-sensor'],
		scale: { value: 1e-3, digits: 6 },
		resolution: 1e3,
		sampling_frequency: 10,
		channels: [{ ...shared, type: 'illuminance', scan_index: 0, scan_type: { sign: 'u', realbits: 32, storagebits: 32 } }, timestamp_channel(1)],
		values: ({ illuminance }) => [illuminance ?? 0],
	},
	dev_rotation: { ...rotation, api: 'AbsoluteOrientationSensor', permissions: ['accelerometer', 'gyroscope', 'magnetometer'] },
	relative_orientation: { ...rotation, api: 'RelativeOrientationSensor', permissions: ['accelerometer', 'gyroscope'] },
} as const satisfies Record<string, SensorKind>;

export type SensorName = keyof typeof kinds;

export const sensor_names = Object.keys(kinds) as SensorName[];

const is_sensor_name = (name: string): name is SensorName => Object.hasOwn(kinds, name);

function to_errno(error: { readonly name?: string; readonly message?: string }): Error {
	switch (error.name) {
		case 'SecurityError':
		case 'NotAllowedError':
			return withErrno('EPERM', error.message);
		case 'NotReadableError':
		case 'NotFoundError':
		case 'AbortError':
			return withErrno('ENODEV', error.message);
		case 'NotSupportedError':
			return withErrno('ENOTSUP', error.message);
		case 'TimeoutError':
			return withErrno('ETIMEDOUT', error.message);
		default:
			return withErrno('EIO', error.message);
	}
}

const errno_of = (error: unknown): string | undefined => (error as { code?: string }).code;

function make_sensor(host: SensorHost, name: SensorName, frequency: number = kinds[name].sampling_frequency): SensorLike {
	const Sensor = host[kinds[name].api];
	if (!Sensor) throw withErrno('ENODEV');

	try {
		return new Sensor({ frequency });
	} catch (error) {
		throw to_errno(error as Error);
	}
}

/** Start a sensor to find out whether it is there, which asks for permission if there isn't any yet. */
async function check_sensor(host: SensorHost, name: SensorName, signal: AbortSignal): Promise<void> {
	if (signal.aborted) throw to_errno(signal.reason as Error);

	const sensor = make_sensor(host, name);
	const { promise, resolve, reject } = Promise.withResolvers<void>();

	const activated = (): void => resolve();
	const failed = ({ error }: SensorEventLike): void => reject(to_errno(error ?? {}));
	const aborted = (): void => reject(to_errno(signal.reason as Error));

	sensor.addEventListener('activate', activated);
	sensor.addEventListener('error', failed);
	signal.addEventListener('abort', aborted);

	try {
		sensor.start();
		await promise;
	} finally {
		sensor.removeEventListener('activate', activated);
		sensor.removeEventListener('error', failed);
		signal.removeEventListener('abort', aborted);
		sensor.stop();
	}
}

/** How long to wait for a reading in milliseconds, which is what `hid-sensor-hub` waits for */
const reading_timeout = 5000;

/** An IIO device backed by a `Sensor`, which only runs while something uses it */
export class WebSensor extends IIODevice {
	protected sensor?: SensorLike;

	/** In Hz. The browser can use a lower one. */
	protected sampling_frequency: number;

	/** Set while the sensor is kept running for attributes */
	protected autosuspend?: ReturnType<typeof setTimeout>;

	/** Woken by readings, and by the sensor going away */
	protected readonly read_wait = new WaitQueue();

	/** How many attributes are waiting for the first reading */
	protected waiting: number = 0;

	protected readonly kind: SensorKind;

	public constructor(
		protected readonly host: SensorHost,
		protected readonly kind_name: SensorName,
		parent: Device,
		protected readonly failed: (error: Error) => void
	) {
		super({
			sensor_name: kind_name,
			parent,
			owner: web_sensor,
			channels: kinds[kind_name].channels,
			read_raw: (channel, info, nowait) => this.read_raw(channel, info, nowait),
			write_raw: (channel, info, value) => this.write_raw(info, value),
			enable: () => this.start(),
			disable: () => this.stop_unused(),
		});

		this.kind = kinds[kind_name];
		this.sampling_frequency = this.kind.sampling_frequency;
	}

	protected readonly reading = (): void => {
		this.read_wait.wake_up();
		if (this.sensor && this.buffer.active) this.push_to_buffers(this.raw_values(this.sensor), this.time_ns(this.sensor.timestamp ?? undefined));
	};

	protected readonly error = ({ error }: SensorEventLike): void => this.failed(to_errno(error ?? {}));

	protected start(): void {
		if (this.sensor) return;

		const sensor = make_sensor(this.host, this.kind_name, this.sampling_frequency);
		sensor.addEventListener('reading', this.reading);
		sensor.addEventListener('error', this.error);
		this.sensor = sensor;
		sensor.start();
	}

	protected stop(): void {
		if (!this.sensor) return;
		this.sensor.removeEventListener('reading', this.reading);
		this.sensor.removeEventListener('error', this.error);
		this.sensor.stop();
		this.sensor = undefined;
	}

	protected stop_unused(): void {
		if (!this.buffer.active && !this.waiting && this.autosuspend === undefined) this.stop();
	}

	/** Start the sensor if it isn't running, and keep it running for a while */
	protected keep_running(): void {
		this.start();
		clearTimeout(this.autosuspend);
		this.autosuspend = setTimeout(() => {
			this.autosuspend = undefined;
			this.stop_unused();
		}, web_sensor.param<number>('autosuspend'));
	}

	protected raw_values(sensor: SensorLike): IIOSamples {
		const { sign } = this.kind.channels[0].scan_type!;
		const [least, most] = sign == 'u' ? [0, 2 ** 32 - 1] : [-(2 ** 31), 2 ** 31 - 1];
		// Adding 0 gets rid of negative zeros
		const to_raw = (value: number): number => Math.min(Math.max(Math.round(value * this.kind.resolution), least), most) + 0;
		return this.kind.values(sensor).map(value => (typeof value == 'number' ? to_raw(value) : value.map(to_raw)));
	}

	/**
	 * Start the sensor and wait for its first reading.
	 * @throws ETIMEDOUT when there isn't one in time, like when the page is hidden
	 */
	protected async first_reading({ scan_index }: IIOChannel): Promise<IIOValue> {
		this.waiting++;

		try {
			this.start();
			const ready = await wait_event_any([this.read_wait], () => this.gone || !!this.sensor?.hasReading, undefined, reading_timeout);
			if (this.gone) throw withErrno('ENODEV');
			if (!ready || !this.sensor) throw withErrno('ETIMEDOUT');

			this.keep_running();
			return this.raw_values(this.sensor)[scan_index!];
		} finally {
			this.waiting--;
			this.stop_unused();
		}
	}

	protected read_raw(channel: IIOChannel, info: IIOChannelInfo, nowait: boolean): IIOValue | Promise<IIOValue> {
		switch (info) {
			case 'raw':
				if (!this.sensor?.hasReading) {
					if (nowait) throw withErrno('ENOTSUP');
					return this.first_reading(channel);
				}
				this.keep_running();
				return this.raw_values(this.sensor)[channel.scan_index!];
			case 'scale':
				return this.kind.scale;
			case 'sampling_frequency':
				return { value: this.sampling_frequency, digits: 6 };
			default:
				throw withErrno('EINVAL');
		}
	}

	protected write_raw(info: IIOChannelInfo, value: number): void {
		if (info != 'sampling_frequency' || value <= 0) throw withErrno('EINVAL');

		this.sampling_frequency = value;
		if (!this.sensor) return;
		this.stop();
		this.start();
	}

	public override unregister(): void {
		super.unregister();
		clearTimeout(this.autosuspend);
		this.autosuspend = undefined;
		this.stop();
		this.read_wait.wake_up();
	}
}

/** The sensors of a page, i.e. what is on the bus for a sensor hub */
export class SensorHub {
	public readonly sensors = new Map<SensorName, WebSensor>();

	protected readonly adding = new Map<SensorName, Promise<WebSensor>>();

	protected readonly permissions = new Map<PermissionStatus, () => void>();

	protected readonly stopped = new AbortController();

	public constructor(
		protected readonly parent: Device,
		protected readonly host: SensorHost = globalThis
	) {}

	protected get supported(): SensorName[] {
		return sensor_names.filter(name => this.host[kinds[name].api]);
	}

	protected async query(name: SensorPermission): Promise<PermissionStatus | undefined> {
		try {
			return await this.host.navigator?.permissions?.query({ name });
		} catch {
			// A browser rejects permissions it doesn't know
			return;
		}
	}

	/** Find the sensors the page can already use, and keep up with which ones those are */
	public async scan(): Promise<void> {
		const names = new Set<SensorPermission>(this.supported.flatMap(name => kinds[name].permissions));
		const statuses = new Map<SensorPermission, PermissionStatus>();

		await Promise.all(
			[...names].map(async name => {
				const status = await this.query(name);
				if (status) statuses.set(name, status);
			})
		);

		if (this.stopped.signal.aborted) return;

		const update = async (sensors: readonly SensorName[]): Promise<void> => {
			await Promise.all(
				sensors.map(async name => {
					const granted = kinds[name].permissions.every(permission => statuses.get(permission)?.state == 'granted');
					if (!granted) {
						this.sensors.get(name)?.unregister();
						this.sensors.delete(name);
						return;
					}

					try {
						await this.add(name, AbortSignal.timeout(web_sensor.param<number>('timeout')!));
					} catch (error) {
						const log = errno_of(error) == 'ENODEV' ? debug : err;
						log(`websensor: ${name}: ${String(error)}`);
					}
				})
			);
		};

		for (const [permission, status] of statuses) {
			const affected = this.supported.filter(name => (kinds[name].permissions as readonly string[]).includes(permission));
			const changed = (): void => void update(affected);
			status.addEventListener('change', changed);
			this.permissions.set(status, changed);
		}

		await update(this.supported);
	}

	/** Register a sensor, unless it already is */
	protected add(name: SensorName, signal?: AbortSignal): Promise<WebSensor> {
		const existing = this.sensors.get(name);
		if (existing) return Promise.resolve(existing);

		const pending = this.adding.get(name);
		if (pending) return pending;

		const adding = this.register(name, signal).finally(() => this.adding.delete(name));
		this.adding.set(name, adding);
		return adding;
	}

	protected async register(name: SensorName, signal?: AbortSignal): Promise<WebSensor> {
		const { signal: stopped } = this.stopped;
		await check_sensor(this.host, name, signal ? AbortSignal.any([stopped, signal]) : stopped);

		const sensor: WebSensor = new WebSensor(this.host, name, this.parent, error => {
			info(`websensor: ${name} is gone: ${error.message}`);
			this.sensors.delete(name);
			sensor.unregister();
		});

		sensor.register();
		this.sensors.set(name, sensor);
		return sensor;
	}

	/**
	 * Ask for permission to use sensors, and register the ones that work.
	 * @returns the sensors that can be used now
	 * @throws why the first one doesn't work, when none of them do
	 */
	public async request(names: readonly SensorName[] = []): Promise<WebSensor[]> {
		const wanted = names.length ? names : this.supported;
		const results = await Promise.allSettled(wanted.map(name => this.add(name)));

		const sensors = results.flatMap(result => (result.status == 'fulfilled' ? [result.value] : []));
		if (sensors.length) return sensors;

		for (const result of results) if (result.status == 'rejected') throw result.reason;
		throw withErrno('ENODEV');
	}

	public dispose(): void {
		this.stopped.abort();
		for (const [status, changed] of this.permissions) status.removeEventListener('change', changed);
		this.permissions.clear();
		for (const sensor of this.sensors.values()) sensor.unregister();
		this.sensors.clear();
	}
}

let web_sensor_driver: PlatformDriver | undefined;

/** The device standing in for the Generic Sensor API, which the sensors are under */
let web_sensor_device: PlatformDevice | undefined;

function current_hub(): SensorHub {
	const hub = web_sensor_device?.driver_data;
	if (!(hub instanceof SensorHub)) throw withErrno('ENODEV');
	return hub;
}

/**
 * Ask for permission to use sensors, and register the ones that work.
 * @param names which sensors to ask for, which is all of them by default
 * @returns the sensors that can be used now, including ones that already could
 * @throws EPERM when the user or the page's policy doesn't allow it, ENODEV when there are no such sensors
 */
export async function request_sensors(...names: SensorName[]): Promise<WebSensor[]> {
	return await current_hub().request(names);
}

/** Take the names of sensors, separated by spaces */
function request_store(text: string, nowait: boolean): Promise<void> {
	const names = text.split(/\s+/).filter(Boolean);
	if (!names.every(is_sensor_name)) throw withErrno('EINVAL');
	if (nowait) throw withErrno('ENOTSUP');
	return request_sensors(...names).then(() => {});
}

async function probe(device: PlatformDevice): Promise<boolean> {
	const hub = new SensorHub(device);
	device.driver_data = hub;
	await hub.scan();
	return true;
}

function remove(device: PlatformDevice): void {
	if (device.driver_data instanceof SensorHub) device.driver_data.dispose();
	device.driver_data = undefined;
}

/** IIO devices backed by the Generic Sensor API */
export const web_sensor: Module = new Module({
	name: 'websensor',
	description: 'IIO devices backed by the Generic Sensor API',
	license: 'LGPL-3.0-or-later',
	params: {
		/** How long a sensor keeps running after one of its attributes was read, in milliseconds */
		autosuspend: { value: 3000 },
		/** How long to wait for a sensor when looking for the ones that are there, in milliseconds */
		timeout: { value: 1000 },
	},
	init() {
		this.use(industrialio);

		web_sensor_driver = new PlatformDriver({ name: 'websensor', probe, remove });
		web_sensor_driver.register();

		const host = globalThis as SensorHost;
		if (!sensor_names.some(name => host[kinds[name].api])) return;

		web_sensor_device = new Device({ name: 'websensor', bus: web_sensor_driver.bus }) as PlatformDevice;
		web_sensor_device.attrs.request = { mode: 0o200, store: request_store };
		web_sensor_device.register();
	},
	exit() {
		// A probe that is still running only gets removed once it is done
		if (web_sensor_device) remove(web_sensor_device);
		web_sensor_device?.unregister();
		web_sensor_driver?.unregister();
		web_sensor_device = undefined;
		web_sensor_driver = undefined;
	},
});
