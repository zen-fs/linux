// SPDX-License-Identifier: LGPL-3.0-or-later
import type { UsbClass } from '@zenfs/linux/uapi/usb';
import { UsbConfigDescriptor, UsbDescriptorType, UsbDeviceDescriptor, UsbEndpointDescriptor, UsbInterfaceDescriptor } from '@zenfs/linux/uapi/usb';
import { struct_codec } from '@zenfs/linux/uapi/ioctl';
import type { DeviceType, DevT } from '../../device.js';
import { Device } from '../../device.js';
import { usb_bus_type } from './driver.js';
import type { UsbBus, UsbDeviceOperations } from './hcd.js';
import * as sysfs from './sysfs.js';
import type { Urb } from './urb.js';

/** `USB_DEVICE_MAJOR` */
export const usbDeviceMajor = 189;

/** How many devices there can be on a bus, including its root hub */
export const usbBusDevices = 128;

/** What the device descriptor says. String indexes are 0 when they aren't known. */
export interface UsbDeviceDescriptorFields {
	bcdUSB: number;
	bDeviceClass: UsbClass;
	bDeviceSubClass: number;
	bDeviceProtocol: number;
	/** 0 when it isn't known */
	bMaxPacketSize0?: number;
	idVendor: number;
	idProduct: number;
	bcdDevice: number;
	iManufacturer?: number;
	iProduct?: number;
	iSerialNumber?: number;
}

export interface UsbHostEndpoint {
	bEndpointAddress: number;
	bmAttributes: number;
	wMaxPacketSize: number;
	bInterval?: number;
}

/** An alternate setting of an interface, i.e. `struct usb_host_interface` */
export interface UsbHostInterface {
	bInterfaceNumber: number;
	bAlternateSetting: number;
	bInterfaceClass: number;
	bInterfaceSubClass: number;
	bInterfaceProtocol: number;
	/** What the string descriptor for the setting says */
	string?: string;
	endpoints: UsbHostEndpoint[];
}

/** `struct usb_host_config` */
export interface UsbHostConfig {
	bConfigurationValue: number;
	bmAttributes?: number;
	bMaxPower?: number;
	/** What the string descriptor for the configuration says */
	string?: string;
	/** The alternate settings of each interface */
	interfaces: UsbHostInterface[][];
}

function append(into: number[], Struct: Parameters<typeof struct_codec>[0], fields: object): void {
	const bytes = new Uint8Array(Struct.size);
	struct_codec(Struct).encode(fields, bytes);
	into.push(...bytes);
}

/** The bytes of a configuration descriptor and everything that comes with it. What isn't known is zero. */
function build_configuration(config: UsbHostConfig): Uint8Array {
	const rest: number[] = [];

	for (const setting of config.interfaces.flat()) {
		append(rest, UsbInterfaceDescriptor, {
			bLength: UsbInterfaceDescriptor.size,
			bDescriptorType: UsbDescriptorType.Interface,
			bInterfaceNumber: setting.bInterfaceNumber,
			bAlternateSetting: setting.bAlternateSetting,
			bNumEndpoints: setting.endpoints.length,
			bInterfaceClass: setting.bInterfaceClass,
			bInterfaceSubClass: setting.bInterfaceSubClass,
			bInterfaceProtocol: setting.bInterfaceProtocol,
		});

		for (const endpoint of setting.endpoints)
			append(rest, UsbEndpointDescriptor, { bLength: UsbEndpointDescriptor.size, bDescriptorType: UsbDescriptorType.Endpoint, ...endpoint });
	}

	const bytes: number[] = [];
	append(bytes, UsbConfigDescriptor, {
		bLength: UsbConfigDescriptor.size,
		bDescriptorType: UsbDescriptorType.Configuration,
		wTotalLength: UsbConfigDescriptor.size + rest.length,
		bNumInterfaces: config.interfaces.length,
		bConfigurationValue: config.bConfigurationValue,
		// The top bit is reserved and always set
		bmAttributes: config.bmAttributes ?? 0x80,
		bMaxPower: config.bMaxPower ?? 0,
	});

	return new Uint8Array([...bytes, ...rest]);
}

function build_device(descriptor: UsbDeviceDescriptorFields, configurations: number): Uint8Array {
	const bytes: number[] = [];
	append(bytes, UsbDeviceDescriptor, {
		...descriptor,
		bLength: UsbDeviceDescriptor.size,
		bDescriptorType: UsbDescriptorType.Device,
		bNumConfigurations: configurations,
	});
	return new Uint8Array(bytes);
}

const usb_device_type: DeviceType = {
	name: 'usb_device',
	dev_attrs: {},
	dev_node(device) {
		if (!(device instanceof UsbDevice)) return;
		return { name: `bus/usb/${sysfs.padded(device.usb_bus.busnum)}/${sysfs.padded(device.devnum)}` };
	},
	uevent(device, env) {
		if (!(device instanceof UsbDevice)) return;
		env.BUSNUM = sysfs.padded(device.usb_bus.busnum);
		env.DEVNUM = sysfs.padded(device.devnum);
	},
};

const usb_if_device_type: DeviceType = {
	name: 'usb_interface',
	dev_attrs: {},
	uevent(device, env) {
		if (!(device instanceof UsbInterface)) return;
		const { bInterfaceClass, bInterfaceSubClass, bInterfaceProtocol } = device.cur_altsetting;
		env.INTERFACE = [bInterfaceClass, bInterfaceSubClass, bInterfaceProtocol].join('/');
		env.MODALIAS = sysfs.modalias(device);
	},
};

const usb_ep_device_type: DeviceType = { name: 'usb_endpoint', dev_attrs: {} };

function create_endpoint_device(parent: Device, endpoint: UsbHostEndpoint): Device {
	const device = new Device({ name: 'ep_' + sysfs.hex(endpoint.bEndpointAddress), parent, type: usb_ep_device_type });
	device.attrs = sysfs.endpoint_attributes(endpoint);
	device.register();
	return device;
}

export interface UsbDeviceInit {
	/** The port the device is plugged into, counting from 1. A root hub isn't plugged into one. */
	portnum?: number;
	devnum: number;
	parent: Device;
	operations: UsbDeviceOperations;
	descriptor: UsbDeviceDescriptorFields;
	configurations: UsbHostConfig[];
	/** The value of the configuration the device is already in, if any */
	configuration?: number;
	manufacturer?: string;
	product?: string;
	serial?: string;
}

/** `struct usb_device` */
export class UsbDevice extends Device {
	public readonly devnum: number;

	/** The ports on the way to the device, i.e. `devpath` */
	public readonly devpath: string;

	public readonly portnum: number;

	public readonly operations: UsbDeviceOperations;

	public readonly descriptor: UsbDeviceDescriptorFields;

	public readonly configurations: readonly UsbHostConfig[];

	/** The bytes of the device descriptor and then of each configuration */
	public raw_descriptors: Uint8Array[];

	public readonly manufacturer?: string;
	public readonly product?: string;
	public readonly serial?: string;

	/** The configuration the device is in, i.e. `actconfig` */
	public configuration?: UsbHostConfig;

	/** The interfaces of the configuration the device is in */
	public readonly interfaces: UsbInterface[] = [];

	/** The transfers that aren't done yet */
	public readonly urbs = new Set<Urb>();

	/** How many transfers there have been */
	public urbnum: number = 0;

	/** Whether the device is still there, i.e. its state isn't `USB_STATE_NOTATTACHED` */
	public connected: boolean = true;

	protected users: number = 0;
	protected transition: Promise<void> = Promise.resolve();
	protected lock_queue: Promise<unknown> = Promise.resolve();
	protected control_endpoint?: Device;

	public constructor(
		public readonly usb_bus: UsbBus,
		init: UsbDeviceInit
	) {
		const { portnum = 0, devnum, parent } = init;
		const dev_t: DevT = { major: usbDeviceMajor, minor: (usb_bus.busnum - 1) * usbBusDevices + devnum - 1 };
		super({ name: portnum ? `${usb_bus.busnum}-${portnum}` : `usb${usb_bus.busnum}`, parent, bus: usb_bus_type, type: usb_device_type, dev_t });

		this.portnum = portnum;
		this.devnum = devnum;
		this.devpath = String(portnum);
		this.operations = init.operations;
		this.descriptor = init.descriptor;
		this.configurations = init.configurations;
		this.configuration = init.configurations.find(config => config.bConfigurationValue === init.configuration);
		this.manufacturer = init.manufacturer;
		this.product = init.product;
		this.serial = init.serial;
		this.raw_descriptors = [build_device(init.descriptor, init.configurations.length), ...init.configurations.map(build_configuration)];
		this.attrs = sysfs.device_attributes(this);
	}

	public override register(): void {
		super.register();
		this.control_endpoint = create_endpoint_device(this, { bEndpointAddress: 0, bmAttributes: 0, wMaxPacketSize: 0 });
	}

	public override unregister(): void {
		this.control_endpoint?.unregister();
		super.unregister();
	}

	/**
	 * Keep the device usable until `suspend` is called as many times, i.e. `usb_autoresume_device`.
	 * The host controller has the device open in the meantime.
	 */
	public async resume(): Promise<void> {
		this.users++;
		const opening = this.transition.then(() => this.operations.open?.(this));
		this.transition = opening.catch(() => {});

		try {
			await opening;
		} catch (error) {
			this.users--;
			throw error;
		}
	}

	/** Undo `resume`, i.e. `usb_autosuspend_device` */
	public async suspend(): Promise<void> {
		this.users--;
		this.transition = this.transition
			.then(() => (this.users || !this.connected ? undefined : this.operations.close?.(this)))
			// Whatever is wrong with the device shows the next time it is opened
			.catch(() => {});
		await this.transition;
	}

	/** Run something nothing else that changes the state of the device can be in the middle of, i.e. `usb_lock_device` */
	public async locked<T>(action: () => T | Promise<T>): Promise<T> {
		const result = this.lock_queue.then(action);
		this.lock_queue = result.catch(() => {});
		return await result;
	}

	/** Find an interface of the current configuration by number, i.e. `usb_ifnum_to_if` */
	public find_interface(number: number): UsbInterface | undefined {
		return this.interfaces.find(usb_interface => usb_interface.number == number);
	}

	/** Find an endpoint that can be used right now, i.e. what `ep_in` and `ep_out` hold */
	public find_endpoint(address: number): UsbHostEndpoint | undefined {
		for (const { cur_altsetting } of this.interfaces) {
			const endpoint = cur_altsetting.endpoints.find(({ bEndpointAddress }) => bEndpointAddress == address);
			if (endpoint) return endpoint;
		}
	}
}

/** `struct usb_interface` */
export class UsbInterface extends Device {
	public cur_altsetting: UsbHostInterface;

	/** Whether the host controller has the interface claimed for the driver */
	public claimed: boolean = false;

	protected endpoints: Device[] = [];

	public constructor(
		public readonly usb_device: UsbDevice,
		config: UsbHostConfig,
		/** The alternate settings of the interface, i.e. `altsetting` */
		public readonly altsettings: readonly UsbHostInterface[]
	) {
		const { usb_bus, devpath } = usb_device;
		const name = `${usb_bus.busnum}-${devpath}:${config.bConfigurationValue}.${altsettings[0].bInterfaceNumber}`;
		super({ name, parent: usb_device, bus: usb_bus_type, type: usb_if_device_type });

		this.cur_altsetting = this.find_altsetting(0) ?? altsettings[0];
		this.attrs = sysfs.interface_attributes(this);
	}

	public get number(): number {
		return this.altsettings[0].bInterfaceNumber;
	}

	/** `usb_altnum_to_altsetting` */
	public find_altsetting(number: number): UsbHostInterface | undefined {
		return this.altsettings.find(setting => setting.bAlternateSetting == number);
	}

	public override register(): void {
		super.register();
		this.create_setting_files();
	}

	public override unregister(): void {
		this.remove_setting_files();
		super.unregister();
	}

	/** Take note that the interface has another alternate setting */
	public set_altsetting(setting: UsbHostInterface): void {
		if (setting === this.cur_altsetting) return;
		this.remove_setting_files();
		this.cur_altsetting = setting;
		this.create_setting_files();
	}

	/** Everything in sysfs that comes and goes with the alternate setting */
	protected create_setting_files(): void {
		if (!this.kobject) return;
		const { string, endpoints } = this.cur_altsetting;
		if (string) this.kobject.create_attribute('interface', () => string + '\n');
		this.endpoints = endpoints.map(endpoint => create_endpoint_device(this, endpoint));
	}

	protected remove_setting_files(): void {
		for (const endpoint of this.endpoints.splice(0)) endpoint.unregister();
		this.kobject?.children.delete('interface');
	}
}

/** Find which interface an endpoint is part of, in any of its alternate settings */
export function usb_endpoint_interface(udev: UsbDevice, address: number): UsbInterface | undefined {
	return udev.interfaces.find(({ altsettings }) =>
		altsettings.some(({ endpoints }) => endpoints.some(({ bEndpointAddress }) => bEndpointAddress == address))
	);
}
