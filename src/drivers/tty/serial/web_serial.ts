// SPDX-License-Identifier: LGPL-3.0-or-later
/// <reference types="w3c-web-serial" preserve="true" />
import type { Termios2 } from '@zenfs/linux/uapi/abi';
import { cflags } from '@zenfs/linux/uapi/abi';
import { modem_lines } from '@zenfs/linux/uapi/serial';
import type { Errno } from 'kerium';
import { withErrno } from 'kerium';
import { err, warn } from 'kerium/log';
import { wait } from 'utilium';
import { Device } from '../../../device.js';
import { Module } from '../../../module.js';
import { finish_later } from '../../../wait.js';
import { wait_for_device_probe } from '../../base/dd.js';
import type { PlatformDevice } from '../../base/platform.js';
import { PlatformDriver } from '../../base/platform.js';
import type { ReceiveError } from '../n_tty.js';
import { encode_baud_rate, termios_baud_rate, termios_copy_hw } from '../termios.js';
import type { TTY } from '../tty.js';
import { uart_xmit_size, UartDriver, UartPort } from './serial_core.js';

/** Not every browser has the Web Serial API, whatever its types say */
export function find_web_serial(): Serial | undefined {
	return navigator.serial;
}

/** What the errors of the API mean, by name */
const errnos: Record<string, keyof typeof Errno> = {
	SecurityError: 'EPERM',
	NotFoundError: 'ENODEV',
	InvalidStateError: 'EBUSY',
	TypeError: 'EINVAL',
	NetworkError: 'EIO',
	UnknownError: 'EIO',
};

function error_name(error: unknown): string {
	return (error as { name?: string } | undefined)?.name ?? '';
}

function serial_error(error: unknown): ReturnType<typeof withErrno> {
	return withErrno(errnos[error_name(error)] ?? 'EIO', String(error));
}

/** The errors reading can recover from, by name */
const receive_errors: Record<string, ReceiveError> = {
	BreakError: 'break',
	ParityError: 'parity',
	FramingError: 'frame',
	BufferOverrunError: 'overrun',
};

/** How long nothing has to arrive before the port can be reopened, in milliseconds */
const quiet_time = 20;

/** How long to wait for that, in milliseconds */
const quiet_timeout = 1000;

/** How long to wait after an error of the host's, in milliseconds */
const retry_delay = 100;

/** Ports that are being stopped after they were removed, which have to finish before they can be opened again */
const removals = new WeakMap<SerialPort, Promise<void>>();

/** A `SerialPort`, which has to be closed and opened again to change its settings */
export class WebSerialPort extends UartPort {
	/** What the port is open with, or will be */
	protected options?: Required<SerialOptions>;

	/** Whether the `SerialPort` is open */
	public opened: boolean = false;

	protected reader?: ReadableStreamDefaultReader<Uint8Array>;

	/** Settles once nothing is being read anymore */
	protected receiving?: Promise<void>;

	protected stop_receiving: boolean = false;

	/** Set while input has to be taken even if nobody is reading it */
	protected unthrottled: boolean = false;

	protected writer?: WritableStreamDefaultWriter<Uint8Array>;

	/** Writers whose output was thrown away */
	protected readonly discarded = new WeakSet<WritableStreamDefaultWriter<Uint8Array>>();

	/** Whether something was written since the last time everything was sent */
	protected unsent: boolean = false;

	/** Set while nothing can be written. This never rejects. */
	protected held?: Promise<void>;

	/** Whether a break is being sent */
	protected break_state: boolean = false;

	public chars_in_buffer: number = 0;

	public constructor(public readonly serial_port: SerialPort) {
		super();
	}

	/** Work out the options for some settings, and correct the ones there are no options for */
	protected options_for(termios: Termios2): Required<SerialOptions> {
		const speed = termios_baud_rate(termios);
		if (speed) encode_baud_rate(termios, speed);

		if ((termios.cflag & cflags.CSIZE) != cflags.CS8) termios.cflag = (termios.cflag & ~cflags.CSIZE) | cflags.CS7;
		termios.cflag = (termios.cflag & ~cflags.CMSPAR) >>> 0;

		const { cflag } = termios;
		const parity = cflag & cflags.PARODD ? 'odd' : 'even';

		return {
			baudRate: speed || (this.options?.baudRate ?? 9600),
			dataBits: (cflag & cflags.CSIZE) == cflags.CS7 ? 7 : 8,
			stopBits: cflag & cflags.CSTOPB ? 2 : 1,
			parity: cflag & cflags.PARENB ? parity : 'none',
			flowControl: cflag & cflags.CRTSCTS ? 'hardware' : 'none',
			bufferSize: uart_xmit_size,
		};
	}

	protected set_termios(termios: Termios2, old: Termios2, nowait: boolean): void | Promise<void> {
		const options = this.options_for(termios);

		if (!this.initialized) {
			this.options = options;
			return;
		}

		const { options: current } = this;
		if (this.opened && current && Object.entries(options).every(([key, value]) => current[key as keyof SerialOptions] === value)) return;

		if (nowait) throw withErrno('ENOTSUP');
		return this.reopen(options, termios, old);
	}

	protected async startup(): Promise<void> {
		await removals.get(this.serial_port);
		await this.open_port(this.options!);
	}

	protected async shutdown(): Promise<void> {
		await this.discard();
		await this.cancel_reader();
		await this.close_port();
	}

	protected async open_port(options: Required<SerialOptions>): Promise<void> {
		if (this.dead) throw withErrno('EIO');

		try {
			await this.serial_port.open(options);
		} catch (error) {
			throw serial_error(error);
		}

		this.opened = true;
		this.stop_receiving = false;
		this.receiving = this.receive_all();
	}

	protected async close_port(): Promise<void> {
		if (!this.opened) return;
		this.opened = false;

		try {
			await this.serial_port.close();
		} catch (error) {
			if (!this.dead) warn(`${this.tty?.name}: failed to close: ${String(error)}`);
		}
	}

	/** Stop writes until something is done @returns `work` */
	protected hold(work: Promise<void>): Promise<void> {
		const held = work
			.catch(() => {})
			.then(() => {
				if (this.held === held) this.held = undefined;
			});
		this.held = held;
		return work;
	}

	protected async reopen(options: Required<SerialOptions>, termios: Termios2, old: Termios2): Promise<void> {
		while (this.held) await this.held;
		await this.hold(this.change_options(options, termios, old));
	}

	protected async change_options(options: Required<SerialOptions>, termios: Termios2, old: Termios2): Promise<void> {
		await this.finish_output(() => this.close_writer());

		// Closing the port throws away what the host has received but not handed over
		await this.catch_up();
		await this.cancel_reader();
		await this.close_port();

		try {
			await this.open_port(options);
			this.options = options;
		} catch (error) {
			if (this.dead) throw error;
			warn(`${this.tty?.name}: keeping the old settings: ${String(error)}`);
			termios_copy_hw(termios, old);
			await this.open_port(this.options!).catch(error => {
				lose_port(this);
				throw error;
			});
		}

		try {
			await this.set_mctrl(this.mctrl);
			if (this.break_state) await this.break_ctl(true);
		} catch (error) {
			warn(`${this.tty?.name}: failed to restore the modem lines: ${String(error)}`);
		}
	}

	/** Take input until there is a pause in it */
	protected async catch_up(): Promise<void> {
		this.unthrottled = true;
		this.tty?.wake_unthrottle();

		try {
			for (let waited = 0; waited < quiet_timeout; waited += quiet_time) {
				const { rx } = this.icount;
				await wait(quiet_time);
				if (this.icount.rx == rx) return;
			}
			warn(`${this.tty?.name}: changing settings during input, some of it can be lost`);
		} finally {
			this.unthrottled = false;
		}
	}

	/** Take input for as long as the port is open */
	protected async receive_all(): Promise<void> {
		while (!this.stop_receiving) {
			const { readable } = this.serial_port;
			if (!readable) break;

			const reader = readable.getReader();
			this.reader = reader;

			try {
				await this.receive_from(reader);
			} catch (error) {
				if (this.stop_receiving) break;

				const name = error_name(error);
				if (name == 'NetworkError') break;
				if (name in receive_errors) {
					this.receive_error(receive_errors[name]);
					continue;
				}

				warn(`${this.tty?.name}: failed to read: ${String(error)}`);
				await wait(retry_delay);
			} finally {
				reader.releaseLock();
			}
		}

		if (!this.stop_receiving && !this.dead) lose_port(this);
	}

	protected async receive_from(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
		while (true) {
			const { value, done } = await reader.read();
			if (value) this.receive(value);
			if (done) return;
			await this.tty?.throttle(() => !this.stop_receiving && !this.unthrottled);
		}
	}

	protected async cancel_reader(): Promise<void> {
		this.stop_receiving = true;
		this.tty?.wake_unthrottle();
		// This fails if reading already did
		await this.reader?.cancel().catch(() => {});
		await this.receiving;
		this.reader = undefined;
	}

	protected release_writer(writer: WritableStreamDefaultWriter<Uint8Array>): void {
		writer.releaseLock();
		if (this.writer === writer) this.writer = undefined;
	}

	public write(data: Uint8Array, nowait: boolean): void | Promise<void> {
		if (!nowait) return this.write_when_ready(data);

		if (this.held || this.chars_in_buffer >= uart_xmit_size) throw withErrno('ENOTSUP');
		if (!this.opened) throw withErrno('EIO');
		finish_later(this.send(data), `${this.tty?.name}: failed to write`);
	}

	protected async write_when_ready(data: Uint8Array): Promise<void> {
		while (this.held) await this.held;
		await this.send(data);
	}

	protected async send(data: Uint8Array): Promise<void> {
		const writer = (this.writer ??= this.serial_port.writable?.getWriter());
		if (this.dead || !writer) throw withErrno('EIO');

		// The caller can change its buffer, or share it
		const chunk = data.slice();
		this.unsent = true;
		this.chars_in_buffer += chunk.byteLength;

		try {
			await writer.write(chunk);
			this.icount.tx += chunk.byteLength;
		} catch (error) {
			if (this.dead) throw withErrno('EIO');
			if (this.discarded.has(writer)) return;
			this.release_writer(writer);
			throw serial_error(error);
		} finally {
			this.chars_in_buffer -= chunk.byteLength;
			this.tty?.wake_write();
		}
	}

	public wait_until_sent(nowait: boolean): void | Promise<void> {
		if (!this.unsent && !this.held) return;
		if (nowait) throw withErrno('ENOTSUP');
		return this.send_everything();
	}

	protected async send_everything(): Promise<void> {
		while (this.held) await this.held;
		if (this.dead) throw withErrno('EIO');
		if (this.unsent) await this.hold(this.close_writer());
	}

	/** Closing the stream is the only way to know when everything is sent. The port has a new one afterwards. */
	protected async close_writer(): Promise<void> {
		const { writer } = this;
		this.unsent = false;
		if (!writer) return;

		try {
			await writer.close();
		} catch (error) {
			if (this.dead || !this.discarded.has(writer)) throw serial_error(error);
		} finally {
			this.release_writer(writer);
		}
	}

	public flush_buffer(nowait: boolean): void | Promise<void> {
		if (!this.writer) return;
		if (nowait) throw withErrno('ENOTSUP');
		return this.discard();
	}

	/** Throw away output that wasn't sent yet */
	protected async discard(): Promise<void> {
		const { writer } = this;
		if (!writer) return;

		this.discarded.add(writer);
		this.unsent = false;

		// This fails if writing already did
		const aborting = writer
			.abort()
			.catch(() => {})
			.then(() => this.release_writer(writer));
		await this.hold(Promise.all([this.held, aborting]).then(() => {}));
	}

	protected abort(): void {
		void this.discard();
	}

	protected async set_mctrl(mctrl: number): Promise<void> {
		const dataTerminalReady = !!(mctrl & modem_lines.DTR);
		const requestToSend = !!(mctrl & modem_lines.RTS);

		try {
			// With hardware flow control RTS belongs to the host
			await this.serial_port.setSignals(this.options?.flowControl == 'hardware' ? { dataTerminalReady } : { dataTerminalReady, requestToSend });
		} catch (error) {
			throw serial_error(error);
		}
	}

	protected async get_mctrl(): Promise<number> {
		try {
			const { dataCarrierDetect, clearToSend, ringIndicator, dataSetReady } = await this.serial_port.getSignals();

			return (
				(dataCarrierDetect ? modem_lines.CAR : 0) |
				(clearToSend ? modem_lines.CTS : 0) |
				(ringIndicator ? modem_lines.RNG : 0) |
				(dataSetReady ? modem_lines.DSR : 0)
			);
		} catch (error) {
			throw serial_error(error);
		}
	}

	protected async break_ctl(active: boolean): Promise<void> {
		try {
			await this.serial_port.setSignals({ break: active });
			this.break_state = active;
		} catch (error) {
			throw serial_error(error);
		}
	}
}

/** The driver behind `/dev/ttyS<n>` */
export const web_serial_driver = new UartDriver({ name: 'ttyS', major: 4, minor_start: 64, lines: 128 });

interface AttachedPort {
	port: WebSerialPort;
	/** What the terminal hangs off, and what says which USB device this is */
	device: Device;
}

/** The ports that have a terminal */
const attached = new Map<SerialPort, AttachedPort>();

function port_attrs(serial_port: SerialPort): Device['attrs'] {
	const { usbVendorId, usbProductId, bluetoothServiceClassId } = serial_port.getInfo();
	const attrs: Device['attrs'] = {};

	const id = (value: number): string => value.toString(16).padStart(4, '0') + '\n';
	if (usbVendorId !== undefined) attrs.idVendor = { mode: 0o444, show: () => id(usbVendorId) };
	if (usbProductId !== undefined) attrs.idProduct = { mode: 0o444, show: () => id(usbProductId) };
	if (bluetoothServiceClassId !== undefined) attrs.service_class_id = { mode: 0o444, show: () => bluetoothServiceClassId + '\n' };

	return attrs;
}

/** Give a port a terminal, unless it has one */
function attach_port(serial_port: SerialPort): TTY {
	const existing = attached.get(serial_port);
	if (existing) return existing.port.tty!;

	const port = new WebSerialPort(serial_port);
	const device = new Device({ name: 'webserial:' + web_serial_driver.free_line(), parent: web_serial_device });
	device.attrs = port_attrs(serial_port);
	device.register();

	try {
		const tty = web_serial_driver.add_one_port(port, device);
		attached.set(serial_port, { port, device });
		return tty;
	} catch (error) {
		device.unregister();
		throw error;
	}
}

/** Hang up a port and take its terminal away @returns once the port is closed */
function detach_port(serial_port: SerialPort): Promise<void> {
	const found = attached.get(serial_port);
	if (!found) return Promise.resolve();
	attached.delete(serial_port);

	const removing = web_serial_driver.remove_one_port(found.port);
	removals.set(serial_port, removing);
	found.device.unregister();
	return removing;
}

function try_attach_port(serial_port: SerialPort): void {
	try {
		attach_port(serial_port);
	} catch (error) {
		err(`webserial: failed to add a port: ${String(error)}`);
	}
}

/** Hang up a port that stopped working, and give it a new terminal if it can still be opened */
function lose_port({ serial_port }: WebSerialPort): void {
	finish_later(detach_port(serial_port), 'webserial: failed to remove a port');
	// Opening a Bluetooth port is what connects it
	if (serial_port.connected || serial_port.getInfo().bluetoothServiceClassId !== undefined) try_attach_port(serial_port);
}

const on_connect = ({ target }: Event): void => try_attach_port(target as SerialPort);

const on_disconnect = ({ target }: Event): void => {
	const serial_port = target as SerialPort;
	const found = attached.get(serial_port);
	if (!found || serial_port.connected) return;

	// Closing a Bluetooth port disconnects it
	if (!found.port.opened && serial_port.getInfo().bluetoothServiceClassId !== undefined) return;
	lose_port(found.port);
};

const usb_filter = /^([\da-f]{4})(?::([\da-f]{4}))?$/i;
const bluetooth_filter = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;

/**
 * Parse what was written to `request`: any number of `vendor`, `vendor:product` or Bluetooth service class UUIDs.
 * @throws EINVAL
 */
function parse_filters(text: string): SerialPortRequestOptions {
	const filters: SerialPortFilter[] = [];
	const allowedBluetoothServiceClassIds: string[] = [];

	for (const word of text.split(/\s+/).filter(Boolean)) {
		if (bluetooth_filter.test(word)) {
			const bluetoothServiceClassId = word.toLowerCase();
			filters.push({ bluetoothServiceClassId });
			allowedBluetoothServiceClassIds.push(bluetoothServiceClassId);
			continue;
		}

		const [, vendor, product] = usb_filter.exec(word) ?? [];
		if (!vendor) throw withErrno('EINVAL', `Invalid filter "${word}"`);
		filters.push({ usbVendorId: parseInt(vendor, 16), ...(product && { usbProductId: parseInt(product, 16) }) });
	}

	return { ...(filters.length && { filters }), ...(allowedBluetoothServiceClassIds.length && { allowedBluetoothServiceClassIds }) };
}

/**
 * Ask the user for a serial port. This has to be called from a user gesture, e.g. a click.
 * @returns the port's terminal, which it can already have had
 * @throws EPERM when this isn't a user gesture, or the page isn't allowed to use serial ports
 * @throws ENODEV when the user didn't choose a port, or the browser doesn't have any support for them
 */
export async function request_serial_port(options: SerialPortRequestOptions = {}): Promise<TTY> {
	const device = web_serial_device;
	const serial = device?.driver_data as Serial | undefined;
	if (!serial) throw withErrno('ENODEV');

	const serial_port = await serial.requestPort(options).catch(error => {
		throw serial_error(error);
	});

	if (device?.driver_data !== serial) throw withErrno('ENODEV');
	return attach_port(serial_port);
}

/** The device standing in for the Web Serial API itself, which the ports hang off */
export let web_serial_device: PlatformDevice | undefined;

/** Created when the module loads, since the platform bus does not exist before then */
let platform_driver: PlatformDriver | undefined;

async function probe(device: PlatformDevice): Promise<boolean> {
	const serial = find_web_serial();
	if (!serial) return false;

	device.driver_data = serial;
	serial.addEventListener('connect', on_connect);
	serial.addEventListener('disconnect', on_disconnect);

	try {
		for (const serial_port of await serial.getPorts()) {
			if (device.driver_data === serial) try_attach_port(serial_port);
		}
	} catch (error) {
		warn(`webserial: can't look for ports: ${String(error)}`);
	}

	return true;
}

async function remove(device: PlatformDevice): Promise<void> {
	const serial = device.driver_data as Serial | undefined;
	delete device.driver_data;
	serial?.removeEventListener('connect', on_connect);
	serial?.removeEventListener('disconnect', on_disconnect);

	await Promise.all([...attached.keys()].map(detach_port));
}

/** Serial ports, using the Web Serial API */
export const web_serial: Module = new Module({
	name: 'webserial',
	description: 'Serial ports, using the Web Serial API',
	license: 'LGPL-3.0-or-later',
	init() {
		if (!find_web_serial()) return;

		web_serial_driver.owner = web_serial;
		web_serial_driver.register();

		try {
			platform_driver = new PlatformDriver({ name: 'webserial', owner: web_serial, probe, remove });
			platform_driver.register();

			web_serial_device = new Device({ name: 'webserial', bus: platform_driver.bus }) as PlatformDevice;
			web_serial_device.attrs = {
				request: {
					mode: 0o200,
					async store(value, nowait) {
						if (nowait) throw withErrno('ENOTSUP');
						await request_serial_port(parse_filters(value));
					},
				},
			};
			web_serial_device.register();
		} catch (error) {
			platform_driver?.unregister();
			platform_driver = undefined;
			web_serial_device = undefined;
			web_serial_driver.unregister();
			throw error;
		}
	},
	async exit() {
		web_serial_device?.unregister();
		await wait_for_device_probe();
		platform_driver?.unregister();
		web_serial_driver.unregister();
		web_serial_device = undefined;
		platform_driver = undefined;
	},
});
