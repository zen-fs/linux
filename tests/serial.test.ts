// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_NONBLOCK, O_RDWR } from '@zenfs/core/constants';
import {
	char_dev,
	console_tty,
	request_serial_port,
	set_console,
	Signal,
	TtyIoctl,
	tty as tty_module,
	uart_port_of,
	wait_for_device_probe,
	web_serial,
	web_serial_driver,
} from '@zenfs/linux';
import { cc, cflags, iflags, Termios2Abi, TermiosAbi, tcflush } from '@zenfs/linux/uapi/abi';
import { ioctl_layout } from '@zenfs/linux/uapi/ioctl';
import { modem_lines, SerialIcounter, SerialStruct } from '@zenfs/linux/uapi/serial';
import { Errno } from 'kerium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { after, before, beforeEach, suite, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { boot, make_process, region_of, syscall } from './common.ts';

/** A `SerialPort` that behaves like the specification says, and what is on the other end of it */
class FakePort extends EventTarget {
	connected = true;
	state: 'closed' | 'opening' | 'opened' | 'closing' = 'closed';
	readonly opens: SerialOptions[] = [];
	readonly sent: number[] = [];
	readonly signals: object[] = [];
	readonly lines = { dataCarrierDetect: false, clearToSend: true, ringIndicator: false, dataSetReady: false };
	/** Speeds that can't be opened with */
	readonly refused = new Set<number>();
	/** Set to keep output from being sent */
	stuck?: PromiseWithResolvers<void>;
	/** What the host has received but not handed over */
	received: number[] = [];
	/** What was thrown away by `close` */
	lost: number[] = [];

	#readable: ReadableStream | null = null;
	#writable: WritableStream | null = null;
	#fatal = false;
	#error?: string;
	#arrived = Promise.withResolvers<void>();

	readonly info: { usbVendorId?: number; usbProductId?: number; bluetoothServiceClassId?: string };

	constructor(info: FakePort['info'] = {}) {
		super();
		this.info = info;
	}

	getInfo() {
		return this.info;
	}

	#wake(): void {
		this.#arrived.resolve();
		this.#arrived = Promise.withResolvers();
	}

	/** Have the other end send something */
	type(data: string | number[]): void {
		this.received.push(...(typeof data == 'string' ? encodeUTF8(data) : data));
		this.#wake();
	}

	fail(name: string): void {
		this.#error = name;
		this.#wake();
	}

	unplug(): void {
		this.connected = false;
		this.stuck?.resolve();
		this.#wake();
	}

	async open(options: SerialOptions): Promise<void> {
		if (this.state != 'closed') throw new DOMException('The port is already open.', 'InvalidStateError');
		if (!options.baudRate || !options.bufferSize || ![7, 8].includes(options.dataBits ?? 8) || ![1, 2].includes(options.stopBits ?? 1))
			throw new TypeError();
		this.state = 'opening';
		await setTimeout(1);
		if (!this.connected || this.refused.has(options.baudRate)) {
			this.state = 'closed';
			throw new DOMException('Failed to open serial port.', 'NetworkError');
		}
		this.state = 'opened';
		this.opens.push(options);
	}

	get readable(): ReadableStream | null {
		if (this.#readable || this.state != 'opened' || this.#fatal) return this.#readable;

		const fail = (controller: ReadableByteStreamController, name: string): void => {
			controller.error(new DOMException(name, name));
			this.#readable = null;
		};

		return (this.#readable = new ReadableStream({
			type: 'bytes',
			pull: async controller => {
				while (this.connected && !this.received.length && !this.#error && this.state == 'opened') await this.#arrived.promise;
				if (this.state != 'opened') return;
				if (!this.connected) {
					this.#fatal = true;
					return fail(controller, 'NetworkError');
				}
				if (this.received.length) return controller.enqueue(new Uint8Array(this.received.splice(0)));
				const name = this.#error!;
				this.#error = undefined;
				fail(controller, name);
			},
			cancel: async () => {
				await setTimeout(1);
				this.lost.push(...this.received.splice(0));
				this.#readable = null;
			},
		}));
	}

	get writable(): WritableStream | null {
		if (this.#writable || this.state != 'opened' || this.#fatal) return this.#writable;

		const send = async (signal: AbortSignal): Promise<void> => {
			const aborted = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve()));
			await Promise.race([this.stuck?.promise, aborted]);
			if (signal.aborted) throw signal.reason;
			if (this.connected) return;
			this.#fatal = true;
			this.#writable = null;
			throw new DOMException('The device has been lost.', 'NetworkError');
		};

		return (this.#writable = new WritableStream({
			write: async (chunk: Uint8Array, controller) => {
				assert.ok(!(chunk.buffer instanceof SharedArrayBuffer));
				await send(controller.signal);
				this.sent.push(...chunk);
			},
			abort: () => void (this.#writable = null),
			close: () => void (this.#writable = null),
		}));
	}

	async setSignals(signals: object): Promise<void> {
		if (this.state != 'opened') throw new DOMException('The port is closed.', 'InvalidStateError');
		if (!Object.keys(signals).length) throw new TypeError();
		if (!this.connected) throw new DOMException('Failed to set control signals.', 'NetworkError');
		this.signals.push(signals);
	}

	async getSignals() {
		if (this.state != 'opened') throw new DOMException('The port is closed.', 'InvalidStateError');
		if (!this.connected) throw new DOMException('Failed to get control signals.', 'NetworkError');
		return { ...this.lines };
	}

	async close(): Promise<void> {
		if (this.state != 'opened') throw new DOMException('The port is already closed.', 'InvalidStateError');
		await Promise.all([this.#readable?.cancel(), this.#writable?.abort()]);
		this.state = 'closing';
		this.#wake();
		await setTimeout(1);
		this.state = 'closed';
		this.#fatal = false;
	}
}

class FakeSerial extends EventTarget {
	granted: FakePort[] = [];
	/** What the user picks. Without one the chooser is cancelled. */
	choice?: FakePort;
	gesture = false;
	requested?: SerialPortRequestOptions;

	async getPorts(): Promise<FakePort[]> {
		return [...this.granted];
	}

	async requestPort(options?: SerialPortRequestOptions): Promise<FakePort> {
		if (!this.gesture) throw new DOMException('Must be handling a user gesture.', 'SecurityError');
		this.requested = options;
		if (!this.choice) throw new DOMException('No port selected by the user.', 'NotFoundError');
		if (!this.granted.includes(this.choice)) this.granted.push(this.choice);
		return this.choice;
	}

	#fire(type: string, port: FakePort): void {
		const event = new Event(type);
		Object.defineProperty(event, 'target', { value: port });
		this.dispatchEvent(event);
	}

	connect(port: FakePort): void {
		port.connected = true;
		this.#fire('connect', port);
	}

	disconnect(port: FakePort): void {
		port.unplug();
		this.#fire('disconnect', port);
	}
}

let serial: FakeSerial;
let port: FakePort;

async function load(...granted: FakePort[]): Promise<void> {
	serial = new FakeSerial();
	serial.granted = granted;
	Object.defineProperty(navigator, 'serial', { value: serial, configurable: true });
	await web_serial.init();
	await wait_for_device_probe();
}

const raw = { iflag: 0, oflag: 0, lflag: 0 };

async function open(proc = make_process(), flags = O_RDWR, settings: object = raw) {
	const fd = await syscall(proc, 'open', '/dev/ttyS0', flags, 0);
	assert.ok(fd >= 0, `open: ${fd}`);
	const ioctl = (command: TtyIoctl, argument?: unknown) => syscall(proc, 'ioctl', fd, command as number, argument);
	assert.equal(await ioctl(TtyIoctl.SetTermios, settings), 0);

	return {
		proc,
		fd,
		ioctl,
		async termios(): Promise<Termios2Abi> {
			assert.equal(await ioctl(TtyIoctl.GetTermios2), 0);
			return new Termios2Abi(region_of(proc).buffer, 0);
		},
		async number(command: TtyIoctl): Promise<number> {
			assert.equal(await ioctl(command), 0);
			return new Int32Array(region_of(proc).buffer)[0];
		},
		async read(count = 100): Promise<string | number> {
			const got = await syscall(proc, 'read', fd, count, -1);
			return got < 0 ? got : decodeUTF8(region_of(proc));
		},
		write: (text: string) => syscall(proc, 'write', fd, encodeUTF8(text), -1),
		close: () => syscall(proc, 'close', fd),
	};
}

const speed = (baud: number) => ({ cflag: cflags.BOTHER | cflags.CS8 | cflags.CREAD | cflags.HUPCL | cflags.CLOCAL, ospeed: baud });

before(async () => {
	await boot();
	await tty_module.init();
});

suite('Without the Web Serial API', () => {
	test('the module does nothing', async () => {
		Object.defineProperty(navigator, 'serial', { value: undefined, configurable: true });
		await web_serial.init();
		assert.equal(char_dev.name({ major: 4, minor: 64 }), undefined);
		await assert.rejects(request_serial_port(), { code: 'ENODEV' });
		await web_serial.dispose();
	});
});

suite('Web Serial', () => {
	beforeEach(async () => {
		if (web_serial.state == 'live') await web_serial.dispose();
		await load((port = new FakePort({ usbVendorId: 0x2341, usbProductId: 0x43 })));
	});

	after(() => web_serial.dispose());

	test('devices', async () => {
		assert.equal(fs.readFileSync('/sys/class/tty/ttyS0/dev', 'utf8'), '4:64\n');
		assert.equal(fs.readFileSync('/sys/class/tty/ttyS0/device/idVendor', 'utf8'), '2341\n');
		assert.equal(fs.readFileSync('/sys/class/tty/ttyS0/device/idProduct', 'utf8'), '0043\n');
		assert.equal(fs.realpathSync('/sys/class/tty/ttyS0'), '/sys/devices/platform/webserial/webserial:0/tty/ttyS0');
		assert.notEqual(console_tty?.name, 'ttyS0');
		assert.equal(port.opens.length, 0);

		await web_serial.dispose();
		assert.ok(!fs.existsSync('/dev/ttyS0'));
		assert.ok(!fs.existsSync('/sys/devices/platform/webserial'));
		assert.equal(char_dev.name({ major: 4, minor: 64 }), undefined);
		serial.connect(port);
		assert.ok(!fs.existsSync('/dev/ttyS0'));
	});

	test('opening and closing', async () => {
		const first = await open();
		const second = await open();
		const options = { baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', bufferSize: 4096 };
		assert.deepEqual(port.opens, [options]);
		assert.deepEqual(port.signals, [{ dataTerminalReady: true, requestToSend: true }]);

		await first.close();
		assert.equal(port.state, 'opened');
		await second.close();
		assert.equal(port.state, 'closed');
		assert.deepEqual(port.signals.at(-1), { dataTerminalReady: false, requestToSend: false });

		await (await open()).close();
		assert.equal(port.opens.length, 2);
	});

	test('two opens at once', async () => {
		const [first, second] = await Promise.all([open(), open()]);
		assert.equal(port.opens.length, 1);
		await first.close();
		assert.equal(await second.write('x'), 1);
	});

	test('a port that is in use', async () => {
		port.refused.add(9600);
		assert.equal(await syscall(make_process(), 'open', '/dev/ttyS0', O_RDWR, 0), -Errno.EIO);
		port.refused.clear();
		await open();

		await web_serial.dispose();
		await port.open({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', bufferSize: 255 });
		await load(port);
		assert.equal(await syscall(make_process(), 'open', '/dev/ttyS0', O_RDWR, 0), -Errno.EBUSY);
		assert.equal(web_serial_driver.ttys.get(0)?.count, 0);
	});

	test('reading and writing', async () => {
		const line = await open();
		assert.equal(await line.write('hello\n'), 6);
		assert.equal(decodeUTF8(new Uint8Array(port.sent)), 'hello\n');

		const reading = line.read();
		port.type('world');
		assert.equal(await reading, 'world');

		const nonblocking = await open(make_process(), O_RDWR | O_NONBLOCK);
		assert.equal(await nonblocking.read(), -Errno.EAGAIN);
	});

	test('two readers', async () => {
		const [first, second] = [await open(), await open()];
		const reads = [first.read(1), second.read(1)];
		port.type('ab');
		assert.deepEqual((await Promise.all(reads)).sort(), ['a', 'b']);
	});

	test('canonical mode', async () => {
		const line = await open(undefined, O_RDWR, {});
		const reading = line.read();
		port.type('helo\x7f\x7flo\r');
		assert.equal(await reading, 'hello\n'.replace('ll', 'l'));
	});

	test('settings', async () => {
		const line = await open();
		assert.equal(await line.ioctl(TtyIoctl.SetTermios2, speed(250000)), 0);
		assert.equal(port.opens.at(-1)?.baudRate, 250000);
		assert.deepEqual(port.signals.at(-1), { dataTerminalReady: true, requestToSend: true });

		const { cflag, ispeed, ospeed } = await line.termios();
		assert.deepEqual([cflag & cflags.CBAUD, ispeed, ospeed], [cflags.BOTHER, 250000, 250000]);

		const count = port.opens.length;
		await line.ioctl(TtyIoctl.SetTermios2, { ...speed(250000), iflag: iflags.ICRNL });
		assert.equal(port.opens.length, count);

		await line.ioctl(TtyIoctl.SetTermios, {
			cflag: 0x1002 | cflags.CS7 | cflags.CSTOPB | cflags.PARENB | cflags.PARODD | cflags.CRTSCTS | cflags.CREAD,
		});
		const { bufferSize: _, ...options } = port.opens.at(-1)!;
		assert.deepEqual(options, { baudRate: 115200, dataBits: 7, stopBits: 2, parity: 'odd', flowControl: 'hardware' });
		assert.deepEqual(port.signals.at(-1), { dataTerminalReady: true });
		assert.equal(await line.write('x'), 1);
	});

	test('settings the port can not do', async () => {
		const line = await open();
		await line.ioctl(TtyIoctl.SetTermios, { cflag: 0xd | cflags.CS5 | cflags.CREAD | cflags.CMSPAR });
		assert.equal((await line.termios()).cflag, 0xd | cflags.CS7 | cflags.CREAD);

		port.refused.add(12345678);
		assert.equal(await line.ioctl(TtyIoctl.SetTermios2, speed(12345678)), 0);
		const { ospeed, cflag } = await line.termios();
		assert.deepEqual([ospeed, cflag & cflags.CSIZE], [9600, cflags.CS7]);
		assert.equal(port.opens.at(-1)?.baudRate, 9600);
		assert.equal(await line.write('x'), 1);
	});

	test('changing settings keeps input and output', async () => {
		const line = await open();
		port.stuck = Promise.withResolvers();
		const writing = line.write('before');
		await setTimeout(5);
		assert.equal(await line.number(TtyIoctl.OutputQueue), 6);

		const setting = line.ioctl(TtyIoctl.SetTermios2, speed(19200));
		const late = line.write(' after');
		port.type('in');
		await setTimeout(5);
		assert.equal(port.opens.length, 1);

		port.stuck.resolve();
		port.type('put');
		assert.deepEqual(await Promise.all([writing, setting, late]), [6, 0, 6]);
		assert.equal(port.opens.length, 2);
		assert.equal(decodeUTF8(new Uint8Array(port.sent)), 'before after');
		assert.equal(await line.read(), 'input');
		assert.deepEqual(port.lost, []);
	});

	test('a speed of 0 lowers DTR and RTS', async () => {
		const line = await open();
		await line.ioctl(TtyIoctl.SetTermios, { cflag: cflags.CS8 | cflags.CREAD });
		assert.deepEqual(port.signals.at(-1), { dataTerminalReady: false, requestToSend: false });
		assert.equal(port.opens.length, 1);
		assert.equal((await line.termios()).ospeed, 0);
		await line.ioctl(TtyIoctl.SetTermios, { cflag: 0xd | cflags.CS8 | cflags.CREAD });
		assert.deepEqual(port.signals.at(-1), { dataTerminalReady: true, requestToSend: true });
	});

	test('draining and flushing', async () => {
		const line = await open();
		port.stuck = Promise.withResolvers();
		const writing = line.write('x'.repeat(5000));
		await setTimeout(1);

		let drained = false;
		const draining = line.ioctl(TtyIoctl.SendBreak, 1).then(value => ((drained = true), value));
		const nonblocking = await open(make_process(), O_RDWR | O_NONBLOCK);
		assert.equal(await nonblocking.write('y'), -Errno.EAGAIN);
		assert.equal(drained, false);

		port.stuck.resolve();
		assert.deepEqual(await Promise.all([writing, draining]), [5000, 0]);
		assert.equal(await line.number(TtyIoctl.OutputQueue), 0);

		port.stuck = Promise.withResolvers();
		port.sent.length = 0;
		const dropped = line.write('dropped');
		await setTimeout(1);
		assert.equal(await line.ioctl(TtyIoctl.Flush, tcflush.TCOFLUSH), 0);
		assert.equal(await dropped, 7);
		port.stuck = undefined;
		assert.equal(await line.write('kept'), 4);
		assert.equal(decodeUTF8(new Uint8Array(port.sent)), 'kept');
	});

	test('output that is stuck when closing', async () => {
		const line = await open();
		uart_port_of(web_serial_driver.line(0)).closing_wait = 20;
		port.stuck = Promise.withResolvers();
		const writing = line.write('stuck');
		await setTimeout(1);
		assert.equal(await line.close(), 0);
		assert.equal(await writing, 5);
		assert.equal(port.state, 'closed');
		assert.deepEqual(port.sent, []);

		const again = await open();
		const lost = again.write('lost');
		await setTimeout(1);
		await web_serial.dispose();
		assert.equal(await lost, -Errno.EIO);
		assert.equal(port.state, 'closed');
	});

	test('input errors', async () => {
		const line = await open(undefined, O_RDWR, { ...raw, iflag: iflags.INPCK | iflags.PARMRK });
		const read_bytes = async () => (assert.ok(((await line.read()) as string).length), [...region_of(line.proc)]);

		port.type([1]);
		assert.deepEqual(await read_bytes(), [1]);
		port.fail('BreakError');
		assert.deepEqual(await read_bytes(), [0xff, 0, 0]);
		port.fail('ParityError');
		assert.deepEqual(await read_bytes(), [0xff, 0, 0]);
		port.fail('BufferOverrunError');
		port.type([0xff]);
		assert.deepEqual(await read_bytes(), [0xff, 0xff]);

		await line.ioctl(TtyIoctl.SetTermios, { iflag: iflags.INPCK | iflags.IGNPAR | iflags.IGNBRK });
		port.fail('FramingError');
		await setTimeout(1);
		port.fail('BreakError');
		await setTimeout(1);
		port.type([2]);
		assert.deepEqual(await read_bytes(), [2]);

		await line.ioctl(TtyIoctl.GetSerialCounts);
		const { rx, brk, parity, frame, overrun } = new SerialIcounter(region_of(line.proc).buffer, 0);
		assert.deepEqual([rx, brk, parity, frame, overrun], [3, 2, 1, 1, 1]);
		assert.equal(port.opens.length, 1);
	});

	test('a break can interrupt', async () => {
		const line = await open(undefined, O_RDWR, { ...raw, iflag: iflags.BRKINT });
		const signals: string[] = [];
		line.proc.sig_action('SIGINT', name => signals.push(name));
		line.proc.tty = null;
		await line.ioctl(TtyIoctl.SetControlling, 0);
		port.fail('BreakError');
		await setTimeout(5);
		assert.deepEqual(signals, ['SIGINT']);
	});

	test('input nobody reads is held off', async () => {
		const line = await open();
		port.type(new Array<number>(4096).fill(0x61));
		await setTimeout(1);
		port.type('rest');
		await setTimeout(5);
		assert.equal(await line.number(TtyIoctl.InputQueue), 4095);

		assert.equal(((await line.read(4096)) as string).length, 4095);
		assert.equal(await line.read(), 'arest');
	});

	test('modem lines', async () => {
		const line = await open();
		const { DTR, RTS, CTS, DSR } = modem_lines;
		assert.equal(await line.number(TtyIoctl.GetModemLines), DTR | RTS | CTS);
		await line.ioctl(TtyIoctl.LowerModemLines, RTS);
		assert.deepEqual(port.signals.at(-1), { dataTerminalReady: true, requestToSend: false });
		await line.ioctl(TtyIoctl.SetModemLines, RTS);
		assert.deepEqual(port.signals.at(-1), { dataTerminalReady: false, requestToSend: true });
		await line.ioctl(TtyIoctl.RaiseModemLines, DTR);
		assert.equal(await line.number(TtyIoctl.GetModemLines), DTR | RTS | CTS);

		const waiting = line.ioctl(TtyIoctl.WaitModemLines, DSR);
		await setTimeout(5);
		port.lines.dataSetReady = true;
		assert.equal(await waiting, 0);
	});

	test('breaks', async () => {
		const line = await open();
		port.signals.length = 0;
		const started = Date.now();
		const sending = line.ioctl(TtyIoctl.SendLongBreak, 1);
		await setTimeout(5);
		const writing = line.write('x');
		assert.equal(await sending, 0);
		assert.ok(Date.now() - started >= 95);
		assert.equal(await writing, 1);
		assert.deepEqual(port.signals, [{ break: true }, { break: false }]);

		await line.ioctl(TtyIoctl.StartBreak);
		await line.ioctl(TtyIoctl.StopBreak);
		assert.equal(port.signals.length, 4);
	});

	test('signals', async () => {
		const line = await open();
		line.proc.catch_signal('SIGUSR1');
		const interrupt = async (command: TtyIoctl, argument: unknown): Promise<number> => {
			const waiting = line.ioctl(command, argument);
			await setTimeout(30);
			line.proc.kill('SIGUSR1');
			return await waiting;
		};

		assert.equal(await interrupt(TtyIoctl.WaitModemLines, modem_lines.DSR), -Errno.EINTR);

		port.signals.length = 0;
		assert.equal(await interrupt(TtyIoctl.SendBreak, 0), -Errno.EINTR);
		assert.deepEqual(port.signals, [{ break: true }, { break: false }]);

		port.stuck = Promise.withResolvers();
		const writing = line.write('x');
		await setTimeout(1);
		assert.equal(await interrupt(TtyIoctl.SendBreak, 1), -Errno.EINTR);
		assert.equal(await interrupt(TtyIoctl.SetTermios2Drain, speed(19200)), -Errno.EINTR);
		assert.equal((await line.termios()).ospeed, 9600);
		assert.equal(port.opens.length, 1);

		port.stuck.resolve();
		assert.equal(await writing, 1);
		assert.equal(await line.ioctl(TtyIoctl.SendBreak, 1), 0);
	});

	test('one of two readers is left waiting', async () => {
		const [first, second] = [await open(), await open()];
		const done: (string | number)[] = [];
		const reads = [first, second].map(async line => done.push(await line.read()));
		port.type('a');
		await setTimeout(10);
		assert.deepEqual(done, ['a']);
		port.type('b');
		await Promise.all(reads);
		assert.deepEqual(done, ['a', 'b']);
	});

	test('TIOCGSERIAL', async () => {
		const line = await open();
		assert.equal(await line.ioctl(TtyIoctl.GetSerial), 0);
		const { line: index, xmit_fifo_size, closing_wait, irq } = new SerialStruct(region_of(line.proc).buffer, 0);
		assert.deepEqual([index, xmit_fifo_size, closing_wait, irq], [0, 4096, 3000, 0]);
	});

	test('calls that can not wait', async () => {
		assert.throws(() => fs.writeFileSync('/dev/ttyS0', 'x'), { code: 'EAGAIN' });
		await fs.promises.writeFile('/dev/ttyS0', '');
		fs.writeFileSync('/dev/ttyS0', 'x');
		while (!port.sent.length) await setTimeout(1);
		assert.deepEqual(port.sent, [0x78]);

		const { ioctlSync } = fs as unknown as { ioctlSync(path: string, command: number, argument?: unknown): unknown };
		ioctlSync('/dev/ttyS0', TtyIoctl.SetTermios, raw);
		assert.throws(() => ioctlSync('/dev/ttyS0', TtyIoctl.SetTermios2, speed(1234)), { code: 'ENOTSUP' });
		assert.throws(() => ioctlSync('/dev/ttyS0', TtyIoctl.GetModemLines), { code: 'ENOTSUP' });
		assert.equal(web_serial_driver.ttys.get(0)?.termios.ospeed, 9600);
		assert.equal(port.opens.length, 1);
	});

	test('unplugging', async () => {
		const [line, other] = [await open(), await open()];
		const signals: string[] = [];
		line.proc.sig_action('SIGHUP', name => signals.push(name));
		line.proc.tty = null;
		await line.ioctl(TtyIoctl.SetControlling, 0);

		port.stuck = Promise.withResolvers();
		const pending = [line.read(), other.read(), line.write('lost'), other.ioctl(TtyIoctl.WaitModemLines, modem_lines.DSR)];
		await setTimeout(5);
		serial.disconnect(port);
		assert.deepEqual(await Promise.all(pending), ['', '', -Errno.EIO, -Errno.EIO]);
		assert.deepEqual(signals, ['SIGHUP']);
		assert.ok(!fs.existsSync('/dev/ttyS0'));
		assert.ok(!fs.existsSync('/sys/class/tty/ttyS0'));

		serial.connect(port);
		port.stuck = undefined;
		assert.ok(fs.existsSync('/dev/ttyS0'));
		const again = await open();
		assert.equal(await line.read(), '');
		assert.equal(await line.write('x'), -Errno.EIO);
		assert.equal(await line.ioctl(TtyIoctl.GetTermios), -Errno.EIO);
		assert.equal(await line.ioctl(TtyIoctl.SetPgrp, line.proc.pid), -Errno.ENOTTY);

		await line.close();
		await other.close();
		assert.equal(web_serial_driver.ttys.get(0)?.count, 1);
		assert.equal(await again.write('x'), 1);
	});

	test('unplugging the console', async () => {
		const previous = console_tty;
		set_console(web_serial_driver.line(0));
		const proc = make_process();
		proc.sig_action('SIGHUP', () => {});
		const fd = await syscall(proc, 'open', '/dev/tty', O_RDWR, 0);
		const reading = syscall(proc, 'read', fd, 10, -1);
		await setTimeout(5);
		serial.disconnect(port);
		assert.equal(await reading, 0);
		assert.ok(!console_tty);
		assert.equal(await syscall(proc, 'write', fd, encodeUTF8('x'), -1), -Errno.EIO);
		set_console(previous);
	});

	test('unplugging without an event', async () => {
		const line = await open();
		line.proc.sig_action('SIGHUP', () => {});
		const reading = line.read();
		port.unplug();
		assert.equal(await reading, '');
		assert.ok(!fs.existsSync('/dev/ttyS0'));
		serial.disconnect(port);
	});

	test('unplugging while settings change', async () => {
		const line = await open();
		port.stuck = Promise.withResolvers();
		const writing = line.write('x');
		await setTimeout(1);
		const setting = line.ioctl(TtyIoctl.SetTermios2, speed(19200));
		await setTimeout(1);
		serial.disconnect(port);
		assert.deepEqual(await Promise.all([writing, setting]), [-Errno.EIO, -Errno.EIO]);
		await setTimeout(10);
		assert.equal(port.state, 'closed');
	});

	test('Bluetooth ports stay when they disconnect', async () => {
		const bluetooth = new FakePort({ bluetoothServiceClassId: '00001101-0000-1000-8000-00805f9b34fb' });
		serial.connect(bluetooth);
		assert.equal(fs.readFileSync('/sys/class/tty/ttyS1/device/service_class_id', 'utf8'), '00001101-0000-1000-8000-00805f9b34fb\n');
		serial.disconnect(bluetooth);
		assert.ok(fs.existsSync('/dev/ttyS1'));
	});

	test('requesting', async () => {
		const proc = make_process();
		const attribute = '/sys/devices/platform/webserial/request';
		const fd = await syscall(proc, 'open', attribute, 1, 0);
		const request = (text: string) => syscall(proc, 'write', fd, encodeUTF8(text), 0);

		assert.equal(await request('\n'), -Errno.EPERM);
		serial.gesture = true;
		assert.equal(await request('\n'), -Errno.ENODEV);
		assert.equal(await request('nonsense\n'), -Errno.EINVAL);
		assert.throws(() => fs.writeFileSync(attribute, '\n'), { code: 'ENOTSUP' });

		serial.choice = port;
		assert.equal((await request_serial_port()).name, 'ttyS0');
		assert.deepEqual(serial.requested, {});

		serial.choice = new FakePort();
		assert.equal(await request('2341:0043 1a86\n'), 15);
		assert.deepEqual(serial.requested, { filters: [{ usbVendorId: 0x2341, usbProductId: 0x43 }, { usbVendorId: 0x1a86 }] });
		assert.ok(fs.existsSync('/dev/ttyS1'));
		assert.ok(!fs.existsSync('/sys/class/tty/ttyS1/device/idVendor'));
	});

	test('a page that is not allowed to use it', async () => {
		await web_serial.dispose();
		const { getPorts } = FakeSerial.prototype;
		FakeSerial.prototype.getPorts = () => Promise.reject(new DOMException('Disallowed by permissions policy.', 'SecurityError'));
		await load(port);
		FakeSerial.prototype.getPorts = getPorts;
		assert.equal(web_serial.state, 'live');
		assert.ok(!fs.existsSync('/dev/ttyS0'));
	});
});

test('structures and numbers match Linux', () => {
	assert.deepEqual([TermiosAbi.size, Termios2Abi.size, SerialStruct.size, SerialIcounter.size], [36, 44, 60, 80]);
	assert.equal(cc.VSUSP, 10);
	assert.ok(ioctl_layout(TtyIoctl.GetTermios2)?.answer);
	assert.equal(Signal.HUP, 1);
});
