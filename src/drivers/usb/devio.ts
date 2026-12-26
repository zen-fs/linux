// SPDX-License-Identifier: LGPL-3.0-or-later
import { O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import type {
	UsbfsBulkRequest,
	UsbfsConnectInfo,
	UsbfsControlRequest,
	UsbfsDisconnectClaim,
	UsbfsDisconnectSignal,
	UsbfsGetDriver,
	UsbfsIoctlRequest,
	UsbfsReapedUrb,
	UsbfsResult,
	UsbfsSetInterface,
	UsbfsUrbRequest,
} from '@zenfs/linux/uapi/usb';
import * as uapi from '@zenfs/linux/uapi/usb';
import { UsbfsConnectInfoEx, UsbfsIsoPacket, UsbfsUrb, UsbfsUrbType, UsbTransferType } from '@zenfs/linux/uapi/usb';
import { _IOC_SIZE } from '@zenfs/linux/uapi/ioctl';
import { withErrno } from 'kerium';
import type { DevT } from '../../device.js';
import { CharDevice, register_region, unregister_region } from '../../fs/char_dev.js';
import type { DeviceFile, DeviceIoctl, DeviceIoctlContext, FileOperations } from '../../fs/devtmpfs.js';
import { EPOLLERR, EPOLLHUP, EPOLLOUT } from '../../fs/devtmpfs.js';
import type { Process } from '../../process.js';
import { Signal } from '../../signal.js';
import { wait_event, WaitQueue } from '../../wait.js';
import { wait_for_device } from '../base/dd.js';
import { usbcore } from './core.js';
import { usb_driver_claim_interface, usb_driver_release_interface, UsbDriver } from './driver.js';
import { usb_buses, usb_notifiers, usbMaxBus } from './hcd.js';
import { usb_reset_configuration, usb_reset_device, usb_set_configuration, usb_set_interface } from './message.js';
import { usb_descriptors } from './sysfs.js';
import type { UsbControlSetup } from './urb.js';
import { Urb, usb_control_msg, usb_kill_urb, usb_submit_urb, usb_transfer } from './urb.js';
import type { UsbDevice, UsbInterface } from './usb.js';
import { usb_endpoint_interface, usbBusDevices, usbDeviceMajor } from './usb.js';

/** A transfer a program submitted, i.e. `struct async` */
interface AsyncUrb {
	urb: Urb;
	/** What the program knows the transfer by */
	address: number;
	usercontext: number;
	/** The interface the transfer is for, unless it is for the device */
	interface_number?: number;
	/** How much of `usbfs_memory_mb` the transfer takes up, in bytes */
	memory: number;
}

/** What is kept for each open file, i.e. `struct usb_dev_state` */
interface UsbDeviceState {
	readonly udev: UsbDevice;
	readonly pending: Set<AsyncUrb>;
	readonly completed: AsyncUrb[];
	/** Woken when a transfer is done or the device is gone */
	readonly wait: WaitQueue;
	/** The interfaces the file has claimed, by number */
	readonly claimed: Set<number>;
	/** The interfaces that can still be claimed after dropping privileges, as `1 << number` */
	allowed_interfaces: number;
	privileges_dropped: boolean;
	/** Whether the file still has a device, i.e. `!list_empty(&ps->list)` */
	attached: boolean;
	/** Told when the device goes away */
	disconnect_signal?: { signal: Signal; process: Process };
}

type UsbFile = DeviceFile<UsbDeviceState>;

const states = new Map<UsbDevice, Set<UsbDeviceState>>();

/** How many interfaces a file can keep track of, i.e. the bits in `ifclaimed` */
const maxInterfaces = 64;

/** The most a control transfer can move in bytes, i.e. `PAGE_SIZE` */
const maxControlLength = 4096;

const maxPackets = 128,
	/** In bytes */
	maxPacketLength = 98304;

const setupLength = 8;

/** How much of `usbfs_memory_mb` is in use, in bytes */
let memory_usage = 0;

function increase_memory_usage(amount: number): void {
	const limit = usbcore.param<number>('usbfs_memory_mb')! * 1024 * 1024;
	if (limit > 0 && memory_usage + amount > limit) throw withErrno('ENOMEM');
	memory_usage += amount;
}

const is_connected = ({ udev, attached }: UsbDeviceState): boolean => attached && udev.connected;

/** What interfaces that programs claim are bound to */
export let usbfs_driver: UsbDriver;

function usbfs_disconnect(usb_interface: UsbInterface): void {
	const state = usb_interface.driver_data as UsbDeviceState | undefined;
	if (!state) return;
	state.claimed.delete(usb_interface.number);
	kill_pending(state, usb_interface.number);
}

/** @param interface_number which interface's transfers to cancel. The default is all of them. */
function kill_pending(state: UsbDeviceState, interface_number?: number): void {
	for (const pending of [...state.pending]) {
		if (interface_number === undefined || pending.interface_number === interface_number) usb_kill_urb(pending.urb);
	}
}

/** `claimintf`. The device has to be locked. */
async function claim_interface(state: UsbDeviceState, number: number): Promise<void> {
	if (number >= maxInterfaces) throw withErrno('EINVAL');
	if (state.claimed.has(number)) return;
	if (state.privileges_dropped && (number > 31 || !(state.allowed_interfaces & (1 << number)))) throw withErrno('EACCES');

	const usb_interface = state.udev.find_interface(number);
	if (!usb_interface) throw withErrno('ENOENT');

	await usb_driver_claim_interface(usbfs_driver, usb_interface, state);

	state.claimed.add(number);
	if (is_connected(state)) return;
	await release_interface(state, number);
	throw withErrno('ENODEV');
}

/** `releaseintf`. The device has to be locked. */
async function release_interface(state: UsbDeviceState, number: number): Promise<void> {
	if (number >= maxInterfaces) throw withErrno('EINVAL');

	const usb_interface = state.udev.find_interface(number);
	if (!usb_interface) throw withErrno('ENOENT');

	if (!state.claimed.delete(number)) return;
	await usb_driver_release_interface(usbfs_driver, usb_interface);
}

/** Claim an interface a program is about to use, i.e. `checkintf` @returns nothing when it already has */
function check_interface(state: UsbDeviceState, number: number, nowait: boolean): Promise<void> | undefined {
	if (!state.udev.configuration) throw withErrno('EHOSTUNREACH');
	if (number >= maxInterfaces) throw withErrno('EINVAL');
	if (state.claimed.has(number)) return;
	if (nowait) throw withErrno('ENOTSUP');
	return state.udev.locked(() => claim_interface(state, number));
}

/** `findintfep` */
function find_endpoint_interface(udev: UsbDevice, address: number): number {
	if (address & ~(uapi.USB_DIR_IN | 0xf)) throw withErrno('EINVAL');
	if (!udev.configuration) throw withErrno('ESRCH');
	const usb_interface = usb_endpoint_interface(udev, address);
	if (!usb_interface) throw withErrno('ENOENT');
	return usb_interface.number;
}

/**
 * Work out which interface has to be claimed for a control transfer, i.e. `check_ctrlrecip`.
 * @returns nothing when it isn't about one
 */
function control_interface(udev: UsbDevice, { bRequestType, bRequest, wIndex }: UsbControlSetup): number | undefined {
	if (((bRequestType & uapi.USB_TYPE_MASK) as uapi.UsbRequestType) == uapi.UsbRequestType.Vendor) return;

	// Anyone can ask a printer for its device ID
	if (bRequestType == 0xa1 && !bRequest) {
		const setting = udev.find_interface(wIndex >> 8)?.find_altsetting(wIndex & 0xff);
		if (setting?.bInterfaceClass == uapi.UsbClass.Printer) return;
	}

	const index = wIndex & 0xff;
	switch ((bRequestType & uapi.USB_RECIP_MASK) as uapi.UsbRecipient) {
		case uapi.UsbRecipient.Interface:
			return index;
		case uapi.UsbRecipient.Endpoint:
			if (!(index & ~uapi.USB_DIR_IN)) return;
			// Some programs get the direction wrong
			return find_endpoint_interface(udev, usb_endpoint_interface(udev, index) ? index : index ^ uapi.USB_DIR_IN);
	}
}

/** A copy of what a program wants to send, since the web refuses shared memory */
function data_to_send(data: Uint8Array | undefined, length: number): Uint8Array<ArrayBuffer> {
	if ((data?.byteLength ?? 0) < length) throw withErrno('EFAULT');
	return new Uint8Array(data?.subarray(0, length) ?? []);
}

async function with_memory<T>(amount: number, action: () => Promise<T>): Promise<T> {
	increase_memory_usage(amount);
	try {
		return await action();
	} finally {
		memory_usage -= amount;
	}
}

const result_of = ({ actual_length, receives, data }: Urb): UsbfsResult => ({ value: actual_length, data: receives ? data : new Uint8Array() });

async function do_control({ nowait }: DeviceIoctlContext, state: UsbDeviceState, request: UsbfsControlRequest): Promise<UsbfsResult> {
	const { bRequestType, bRequest, wValue, wIndex, wLength, timeout, data } = request;
	const setup = { bRequestType, bRequest, wValue, wIndex };
	const number = control_interface(state.udev, setup);

	if (nowait) throw withErrno('ENOTSUP');
	if (number !== undefined) await check_interface(state, number, nowait);
	if (wLength > maxControlLength) throw withErrno('EINVAL');

	const body = bRequestType & uapi.USB_DIR_IN ? wLength : data_to_send(data, wLength);
	return await with_memory(maxControlLength, async () => result_of(await usb_control_msg(state.udev, setup, body, timeout)));
}

async function do_bulk({ nowait }: DeviceIoctlContext, state: UsbDeviceState, { ep, len, timeout, data }: UsbfsBulkRequest): Promise<UsbfsResult> {
	const number = find_endpoint_interface(state.udev, ep);
	if (nowait) throw withErrno('ENOTSUP');
	await check_interface(state, number, nowait);

	const endpoint = state.udev.find_endpoint(ep);
	if (!endpoint?.wMaxPacketSize) throw withErrno('EINVAL');
	const type = (endpoint.bmAttributes & uapi.USB_ENDPOINT_XFERTYPE_MASK) as UsbTransferType;
	if (type != UsbTransferType.Bulk && type != UsbTransferType.Interrupt) throw withErrno('EINVAL');

	return await with_memory(len, async () => {
		const body = ep & uapi.USB_DIR_IN ? { length: len } : { data: data_to_send(data, len) };
		return result_of(await usb_transfer(state.udev, { type, endpoint: ep, ...body }, timeout));
	});
}

const urb_flags = uapi.UsbfsUrbFlag.ShortNotOk | uapi.UsbfsUrbFlag.NoFsbr | uapi.UsbfsUrbFlag.ZeroPacket | uapi.UsbfsUrbFlag.NoInterrupt;

/** The interface a transfer needs, after checking what can be checked about it already */
function urb_interface(udev: UsbDevice, { type, endpoint, flags = 0, packets = [] }: UsbfsUrbRequest, setup?: UsbControlSetup): number | undefined {
	const allowed_flags = type == UsbfsUrbType.Isochronous ? urb_flags | uapi.UsbfsUrbFlag.IsoAsap : urb_flags;
	if (flags & ~allowed_flags) throw withErrno('EINVAL');
	if (setup) return control_interface(udev, setup);

	if (type == UsbfsUrbType.Isochronous) {
		if (packets.length < 1 || packets.length > maxPackets) throw withErrno('EINVAL');
		if (packets.some(length => length > maxPacketLength)) throw withErrno('EINVAL');
	}

	return find_endpoint_interface(udev, endpoint);
}

function read_setup({ endpoint, buffer, buffer_length = buffer?.byteLength ?? 0 }: UsbfsUrbRequest): UsbControlSetup & { wLength: number } {
	// Only the default endpoint is there for control transfers
	if (endpoint & ~uapi.USB_DIR_IN) throw withErrno('EINVAL');
	if (buffer_length < setupLength) throw withErrno('EINVAL');

	const view = new DataView(data_to_send(buffer, setupLength).buffer);
	const wLength = view.getUint16(6, true);
	if (buffer_length < wLength + setupLength) throw withErrno('EINVAL');

	return {
		bRequestType: view.getUint8(0),
		bRequest: view.getUint8(1),
		wValue: view.getUint16(2, true),
		wIndex: view.getUint16(4, true),
		wLength,
	};
}

/** The type of transfer an endpoint is used for, given what a program thinks it is */
function transfer_type(udev: UsbDevice, { type, endpoint }: UsbfsUrbRequest): UsbTransferType {
	const found = udev.find_endpoint(endpoint);
	if (!found) throw withErrno('ENOENT');

	const actual = (found.bmAttributes & uapi.USB_ENDPOINT_XFERTYPE_MASK) as UsbTransferType;
	const matches =
		(type == UsbfsUrbType.Bulk && (actual == UsbTransferType.Bulk || actual == UsbTransferType.Interrupt)) ||
		(type == UsbfsUrbType.Interrupt && actual == UsbTransferType.Interrupt) ||
		(type == UsbfsUrbType.Isochronous && actual == UsbTransferType.Isochronous);
	if (!matches) throw withErrno('EINVAL');

	return actual;
}

function start_urb(
	state: UsbDeviceState,
	request: UsbfsUrbRequest,
	interface_number?: number,
	setup?: UsbControlSetup & { wLength: number },
	process?: Process
): void {
	const { udev } = state;
	const { address, flags = 0, buffer, packets, signr = 0, usercontext = 0 } = request;

	const type = setup ? UsbTransferType.Control : transfer_type(udev, request);
	const endpoint = setup ? setup.bRequestType & (setup.wLength ? uapi.USB_DIR_IN : 0) : request.endpoint;
	const length = setup?.wLength ?? packets?.reduce((total, size) => total + size, 0) ?? request.buffer_length ?? buffer?.byteLength ?? 0;

	const memory = length + UsbfsUrb.size + (packets?.length ?? 0) * UsbfsIsoPacket.size;
	increase_memory_usage(memory);

	function complete(): void {
		state.pending.delete(pending);
		if (state.attached) state.completed.push(pending);
		else memory_usage -= memory;
		state.wait.wake_up();
		if (signr) process?.kill(signr);
	}

	let pending: AsyncUrb;

	try {
		const urb = new Urb(udev, {
			type,
			endpoint,
			setup,
			length,
			packets,
			data: endpoint & uapi.USB_DIR_IN ? undefined : data_to_send(setup ? buffer?.subarray(setupLength) : buffer, length),
			short_not_ok: !!(flags & uapi.UsbfsUrbFlag.ShortNotOk),
			zero_packet: !!(flags & uapi.UsbfsUrbFlag.ZeroPacket),
			complete,
		});

		pending = { urb, address, usercontext, interface_number, memory };
		state.pending.add(pending);
		usb_submit_urb(urb);
	} catch (error) {
		state.pending.delete(pending!);
		memory_usage -= memory;
		throw error;
	}
}

function submit_urb({ nowait, process }: DeviceIoctlContext, state: UsbDeviceState, request: UsbfsUrbRequest): void | Promise<void> {
	if (request.signr && !(request.signr in Signal)) throw withErrno('EINVAL');

	const setup = request.type == UsbfsUrbType.Control ? read_setup(request) : undefined;
	const number = urb_interface(state.udev, request, setup);
	const start = (): void => start_urb(state, request, setup ? undefined : number, setup, process);

	const claiming = number === undefined ? undefined : check_interface(state, number, nowait);
	return claiming ? claiming.then(start) : start();
}

function reap({ completed }: UsbDeviceState): UsbfsReapedUrb | undefined {
	const done = completed.shift();
	if (!done) return;

	const { urb, address, usercontext, memory } = done;
	memory_usage -= memory;

	const { status, actual_length, error_count, packets, receives, data } = urb;
	return {
		address,
		status,
		actual_length,
		error_count,
		usercontext,
		packets: packets.map(packet => ({ actual_length: packet.actual_length, status: packet.status })),
		data: receives ? data : new Uint8Array(),
	};
}

async function wait_and_reap({ nowait, process }: DeviceIoctlContext, state: UsbDeviceState): Promise<UsbfsReapedUrb> {
	// Another program with the same file can be faster
	for (;;) {
		const reaped = reap(state);
		if (reaped) return reaped;
		if (!is_connected(state)) throw withErrno('ENODEV');
		if (nowait) throw withErrno('ENOTSUP');
		await wait_event(state.wait, () => !!state.completed.length || !is_connected(state), process);
	}
}

function connect_info_ex({ command }: DeviceIoctlContext, { udev }: UsbDeviceState): Uint8Array {
	const size = _IOC_SIZE(command);
	if (size < 4) throw withErrno('EINVAL');

	const info = new UsbfsConnectInfoEx();
	Object.assign(info, { size: UsbfsConnectInfoEx.size, busnum: udev.usb_bus.busnum, devnum: udev.devnum, num_ports: udev.portnum ? 1 : 0 });
	info.ports[0] = udev.portnum;
	return new Uint8Array(info.buffer).subarray(0, size);
}

/** Run a command for whatever drives an interface, i.e. `proc_ioctl`. The device has to be locked. */
async function interface_ioctl(state: UsbDeviceState, { ifno, ioctl_code, data }: UsbfsIoctlRequest): Promise<UsbfsResult> {
	const answer: UsbfsResult = { value: 0, data: new Uint8Array() };
	const { udev } = state;

	if (state.privileges_dropped) throw withErrno('EACCES');
	if (!udev.configuration) throw withErrno('EHOSTUNREACH');

	const usb_interface = udev.find_interface(ifno);
	if (!usb_interface) throw withErrno('EINVAL');
	const { driver } = usb_interface;

	switch (ioctl_code) {
		case uapi.UsbfsCommand.Disconnect:
			if (!driver) throw withErrno('ENODATA');
			await usb_driver_release_interface(driver, usb_interface);
			return answer;
		case uapi.UsbfsCommand.Connect:
			if (driver) throw withErrno('EBUSY');
			usb_interface.attach();
			await wait_for_device(usb_interface);
			answer.value = usb_interface.driver ? 1 : 0;
			return answer;
	}

	if (!(driver instanceof UsbDriver) || !driver.ioctl) throw withErrno('ENOTTY');
	answer.data = (await driver.ioctl(usb_interface, ioctl_code, data)) ?? answer.data;
	return answer;
}

/** `proc_disconnect_claim`. The device has to be locked. */
async function disconnect_claim(state: UsbDeviceState, claim: UsbfsDisconnectClaim): Promise<void> {
	const usb_interface = state.udev.find_interface(claim.interface);
	if (!usb_interface) throw withErrno('EINVAL');

	const { driver } = usb_interface;
	if (driver) {
		if (state.privileges_dropped) throw withErrno('EACCES');
		if (claim.flags & uapi.UsbfsDisconnectClaimFlag.IfDriver && claim.driver != driver.name) throw withErrno('EBUSY');
		if (claim.flags & uapi.UsbfsDisconnectClaimFlag.ExceptDriver && claim.driver == driver.name) throw withErrno('EBUSY');
		await usb_driver_release_interface(driver, usb_interface);
	}

	await claim_interface(state, claim.interface);
}

/** `proc_setconfig`. The device has to be locked. */
async function set_configuration({ udev }: UsbDeviceState, value: number): Promise<void> {
	if (udev.interfaces.some(({ driver }) => driver)) throw withErrno('EBUSY');
	if (udev.configuration?.bConfigurationValue == value) await usb_reset_configuration(udev);
	else await usb_set_configuration(udev, value | 0);
}

/** `proc_resetdevice`. The device has to be locked. */
async function reset_device(state: UsbDeviceState): Promise<void> {
	const { udev, claimed, privileges_dropped } = state;
	if (privileges_dropped && udev.interfaces.some(({ driver, number }) => driver && !claimed.has(number))) throw withErrno('EACCES');
	await usb_reset_device(udev);
}

const capabilities =
	uapi.UsbfsCapability.ZeroPacket |
	uapi.UsbfsCapability.NoPacketSizeLimit |
	uapi.UsbfsCapability.ReapAfterDisconnect |
	uapi.UsbfsCapability.DropPrivileges |
	uapi.UsbfsCapability.ConnectInfoEx;

function assert_writable({ flags }: UsbFile): void {
	if (!(flags & (O_WRONLY | O_RDWR))) throw withErrno('EPERM');
}

/** Make an ioctl fail for files that can't be written to, or that don't have a device anymore */
function connected<Argument>(run: (context: DeviceIoctlContext, state: UsbDeviceState, argument: Argument) => unknown): DeviceIoctl<UsbDeviceState> {
	return (context, file, argument: Argument) => {
		assert_writable(file);
		if (!is_connected(file.private_data)) throw withErrno('ENODEV');
		return run(context, file.private_data, argument);
	};
}

/** The same for one that needs the device to itself */
function exclusive<Argument>(run: (state: UsbDeviceState, argument: Argument) => Promise<unknown>): DeviceIoctl<UsbDeviceState> {
	return connected<Argument>(({ nowait }, state, argument) => {
		if (nowait) throw withErrno('ENOTSUP');
		return state.udev.locked(() => {
			if (!is_connected(state)) throw withErrno('ENODEV');
			return run(state, argument);
		});
	});
}

const usbdev_ioctls: Record<number, DeviceIoctl<UsbDeviceState>> = {
	[uapi.UsbfsCommand.Control]: connected(do_control),
	[uapi.UsbfsCommand.Bulk]: connected(do_bulk),
	[uapi.UsbfsCommand.SubmitUrb]: connected(submit_urb),
	[uapi.UsbfsCommand.DiscardUrb]: connected<number>((context, { pending }, address) => {
		const found = [...pending].find(urb => urb.address === address);
		if (!found) throw withErrno('EINVAL');
		usb_kill_urb(found.urb);
	}),
	// What is done can still be picked up once the device is gone
	[uapi.UsbfsCommand.ReapUrb](context, file) {
		assert_writable(file);
		return wait_and_reap(context, file.private_data);
	},
	[uapi.UsbfsCommand.ReapUrbNoDelay](context, file) {
		assert_writable(file);
		const reaped = reap(file.private_data);
		if (!reaped) throw withErrno(is_connected(file.private_data) ? 'EAGAIN' : 'ENODEV');
		return reaped;
	},
	[uapi.UsbfsCommand.ClaimInterface]: exclusive(claim_interface),
	[uapi.UsbfsCommand.ReleaseInterface]: exclusive(release_interface),
	[uapi.UsbfsCommand.SetInterface]: exclusive<UsbfsSetInterface>(async (state, { interface: number, altsetting }) => {
		if (!state.udev.configuration) throw withErrno('EHOSTUNREACH');
		await claim_interface(state, number);
		kill_pending(state, number);
		await usb_set_interface(state.udev.find_interface(number)!, altsetting);
	}),
	[uapi.UsbfsCommand.SetConfiguration]: exclusive(set_configuration),
	[uapi.UsbfsCommand.ClearHalt]: exclusive<number>(async (state, address) => {
		await claim_interface(state, find_endpoint_interface(state.udev, address));
		await state.udev.operations.clear_halt(state.udev, address);
	}),
	[uapi.UsbfsCommand.Reset]: exclusive(reset_device),
	[uapi.UsbfsCommand.Ioctl]: exclusive(interface_ioctl),
	[uapi.UsbfsCommand.DisconnectClaim]: exclusive(disconnect_claim),
	[uapi.UsbfsCommand.GetDriver]: connected<UsbfsGetDriver>((context, { udev }, { interface: number }) => {
		const driver = udev.find_interface(number)?.driver;
		if (!driver) throw withErrno('ENODATA');
		return { interface: number, driver: driver.name };
	}),
	[uapi.UsbfsCommand.ConnectInfo]: connected((context, { udev }): Pick<UsbfsConnectInfo, 'devnum' | 'slow'> => ({ devnum: udev.devnum, slow: 0 })),
	[uapi.USBDEVFS_CONNINFO_EX(0)]: connected(connect_info_ex),
	[uapi.UsbfsCommand.GetCapabilities]: connected(() => capabilities),
	// `USB_SPEED_UNKNOWN`
	[uapi.UsbfsCommand.GetSpeed]: connected(() => 0),
	[uapi.UsbfsCommand.DropPrivileges]: connected<number>((context, state, mask) => {
		state.allowed_interfaces &= mask;
		state.privileges_dropped = true;
	}),
	[uapi.UsbfsCommand.DisconnectSignal]: connected<UsbfsDisconnectSignal>(({ process }, state, { signr }) => {
		if (signr && !(signr in Signal)) throw withErrno('EINVAL');
		state.disconnect_signal = signr && process ? { signal: signr, process } : undefined;
	}),
};

function find_device({ minor }: DevT): UsbDevice | undefined {
	return usb_buses.get(Math.floor(minor / usbBusDevices) + 1)?.devices.get((minor % usbBusDevices) + 1);
}

const usbdev_file_operations: FileOperations<UsbDeviceState> = {
	// Everything there is to read is known already, `poll` is about transfers
	read_ready: () => true,

	async open(file) {
		const udev = find_device(file.devt);
		if (!udev?.connected) throw withErrno('ENODEV');

		// All a file that can't be written to is good for is reading descriptors
		if (file.flags & (O_WRONLY | O_RDWR)) await udev.resume();
		if (!udev.connected) throw withErrno('ENODEV');

		const state: UsbDeviceState = {
			udev,
			pending: new Set(),
			completed: [],
			wait: new WaitQueue(),
			claimed: new Set(),
			allowed_interfaces: ~0,
			privileges_dropped: false,
			attached: true,
		};

		file.private_data = state;
		states.set(udev, (states.get(udev) ?? new Set()).add(state));
	},

	async release({ private_data: state, flags }) {
		const { udev, claimed, completed } = state;
		detach(state);

		await udev.locked(async () => {
			for (const number of claimed) await release_interface(state, number);
		});

		kill_pending(state);
		for (const { memory } of completed.splice(0)) memory_usage -= memory;
		if (flags & (O_WRONLY | O_RDWR)) await udev.suspend();
	},

	read({ private_data: state }, buffer, start, end) {
		if (!is_connected(state)) throw withErrno('ENODEV');
		const data = usb_descriptors(state.udev).subarray(start, end).subarray(0, buffer.byteLength);
		buffer.set(data);
		return data.byteLength;
	},

	poll({ private_data: state, flags }) {
		let mask = 0;
		if (flags & (O_WRONLY | O_RDWR) && state.completed.length) mask |= EPOLLOUT;
		if (!is_connected(state)) mask |= EPOLLHUP;
		if (!state.attached) mask |= EPOLLERR;
		return mask;
	},

	poll_wait: ({ private_data }) => private_data.wait,

	ioctl: usbdev_ioctls,
};

/** Take a file's device away */
function detach(state: UsbDeviceState): void {
	const { udev, wait } = state;
	kill_pending(state);
	state.attached = false;
	const others = states.get(udev);
	others?.delete(state);
	if (!others?.size) states.delete(udev);
	wait.wake_up();
}

/** `usbdev_remove` */
function usbdev_notify(action: 'add' | 'remove', udev: UsbDevice): void {
	if (action != 'remove') return;

	for (const state of [...(states.get(udev) ?? [])]) {
		detach(state);
		state.disconnect_signal?.process.kill(state.disconnect_signal.signal);
	}
}

const usb_device_dev: DevT = { major: usbDeviceMajor, minor: 0 };

const deviceCount = usbMaxBus * usbBusDevices;

const usb_device_cdev = new CharDevice(usbdev_file_operations);

/** @internal */
export function usb_devio_init(): void {
	register_region(usb_device_dev, deviceCount, 'usb_device');

	try {
		usb_device_cdev.add(usb_device_dev, deviceCount);
		usbfs_driver = new UsbDriver({ name: 'usbfs', mod_name: 'usbcore', uevent_suppress: true, disconnect: usbfs_disconnect });
		usbfs_driver.register();
	} catch (error) {
		usb_devio_exit();
		throw error;
	}

	usb_notifiers.add(usbdev_notify);
}

/** @internal */
export function usb_devio_exit(): void {
	usb_notifiers.delete(usbdev_notify);
	usbfs_driver?.unregister();
	usb_device_cdev.del();
	unregister_region(usb_device_dev, deviceCount);
}
