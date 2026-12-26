// SPDX-License-Identifier: LGPL-3.0-or-later
/** The socket syscalls, as functions. Addresses and options are the bytes of the structures Linux uses for them. */
import { returned, syscall } from './base.js';
import type { Message, ReceivedMessage } from './socket.js';
import { read_received } from './socket.js';

export function socket(family: number, type: number, protocol: number = 0): number {
	return syscall('socket', family, type, protocol);
}

export function bind(fd: number, address: Uint8Array): void {
	syscall('bind', fd, address);
}

export function connect(fd: number, address: Uint8Array): void {
	syscall('connect', fd, address);
}

export function listen(fd: number, backlog: number): void {
	syscall('listen', fd, backlog);
}

/** @param flags `SOCK_NONBLOCK` and `SOCK_CLOEXEC`, i.e. what `accept4` takes */
export function accept(fd: number, flags: number = 0): { fd: number; address: Uint8Array } {
	const accepted = syscall('accept', fd, flags);
	return { fd: accepted, address: returned.slice() };
}

export function sendmsg(fd: number, message: Message, flags: number = 0): number {
	return syscall('sendmsg', fd, message, flags);
}

export function sendto(fd: number, data: Uint8Array, flags: number = 0, name?: Uint8Array): number {
	return sendmsg(fd, { data, name }, flags);
}

/**
 * @param length how much data there is room for
 * @param controllen how much control data there is room for
 */
export function recvmsg(fd: number, length: number, flags: number = 0, controllen: number = 0): Required<ReceivedMessage> {
	const received = syscall('recvmsg', fd, length, controllen, flags);
	return { ...read_received(returned), length: received };
}

export function recvfrom(fd: number, buffer: Uint8Array, flags: number = 0): { length: number; address: Uint8Array } {
	const { data, length, name } = recvmsg(fd, buffer.byteLength, flags);
	buffer.set(data);
	return { length, address: name };
}

export function shutdown(fd: number, how: number): void {
	syscall('shutdown', fd, how);
}

/** @param length how much room there is for the value */
export function getsockopt(fd: number, level: number, option: number, length: number = 4): Uint8Array {
	syscall('getsockopt', fd, level, option, length);
	return returned.slice();
}

export function setsockopt(fd: number, level: number, option: number, value: Uint8Array): void {
	syscall('setsockopt', fd, level, option, value);
}

export function getsockname(fd: number): Uint8Array {
	syscall('getsockname', fd);
	return returned.slice();
}

export function getpeername(fd: number): Uint8Array {
	syscall('getpeername', fd);
	return returned.slice();
}
