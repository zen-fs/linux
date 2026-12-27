// SPDX-License-Identifier: LGPL-3.0-or-later
import { configure, InMemory } from '@zenfs/core';
import { setupLogs } from '@zenfs/devel/tests/logs';
import type { DeviceDriverInit, FileOperations, ProcessInit } from '@zenfs/linux';
import {
	BusType,
	char_dev,
	char_dev_init,
	CharDevice,
	Class,
	ConfigFS,
	Device,
	DeviceDriver,
	DevPTS,
	DevTmpFS,
	dispatch,
	driver_init,
	Process,
	ProcFS,
	SysFS,
	Thread,
} from '@zenfs/linux';
import type { Syscalls } from '@zenfs/linux/uapi/abi';
import { regionOffset, SyscallData } from '@zenfs/linux/uapi/abi';
import type { GuestMemory } from '@zenfs/linux/uapi/ioctl';

setupLogs();

/** Bring up everything `init` does before it loads modules and starts a program */
export async function boot(): Promise<void> {
	driver_init();
	char_dev_init();

	await configure({
		mounts: {
			'/': InMemory,
			'/dev': new DevTmpFS(),
			'/dev/pts': new DevPTS({ mode: 0o620, ptmxmode: 0o666, reserve: true }),
			'/proc': new ProcFS(),
			'/sys': new SysFS(),
			'/sys/kernel/config': new ConfigFS(),
		},
		defaultDirectories: true,
	});
}

/** Make a process that can make syscalls, without anything running on its thread */
export function make_process(init: ProcessInit = {}): Process {
	const proc = new Process({ console: '/dev/null', ...init });
	proc.thread = new Thread(proc);
	return proc;
}

/** Make a syscall for a process @returns what it returned, so `-errno` if it failed */
export function syscall<K extends keyof Syscalls>(proc: Process, name: K, ...args: Parameters<Syscalls[K]>): Promise<number> {
	return dispatch(proc, name, args);
}

/** A copy of what the last syscall left in the region */
export function region_of(proc: Process): Uint8Array {
	const { page } = proc.thread!;
	return new Uint8Array(page, regionOffset, new SyscallData(page).length).slice();
}

const test_class = new Class('test');

export interface FakeDevice {
	path: string;
	device: Device;
	unregister(): void;
}

/** Register a character device that does what `ops` says, which is there as `path` */
export function register_device(name: string, ops: FileOperations): FakeDevice {
	const dev_t = char_dev.alloc_region(0, 1, name);
	const cdev = new CharDevice(ops);
	cdev.add(dev_t, 1);

	const device = new Device({ name, class: test_class, dev_t });
	device.register();

	return {
		path: '/dev/' + name,
		device,
		unregister() {
			device.unregister();
			cdev.del();
			char_dev.unregister_region(dev_t, 1);
		},
	};
}

/** A bus with nothing on it. Every driver on it matches every device. */
export function make_bus(name: string): BusType {
	return new BusType(name);
}

export function register_driver(bus: BusType, name: string, init: Omit<DeviceDriverInit, 'bus' | 'name'>): DeviceDriver {
	const driver = new DeviceDriver({ bus, name, ...init });
	driver.register();
	return driver;
}

/** Memory for the parts of the ABI that take pointers */
export function make_memory(size: number = 1024): GuestMemory & { bytes: Uint8Array } {
	const bytes = new Uint8Array(size);
	return {
		bytes,
		range: (pointer, length) => bytes.subarray(pointer, pointer + length),
		read: (pointer, length) => bytes.slice(pointer, pointer + length),
		write: (pointer, data) => bytes.set(data, pointer),
		view: pointer => bytes.subarray(pointer),
	};
}
