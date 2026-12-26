// SPDX-License-Identifier: LGPL-3.0-or-later
import { maxAddressSize, MessageFlag, MSG_CMSG_CLOEXEC, ReceivedHeader, SOCK_TYPE_MASK, SocketFlag, write_received } from '@zenfs/linux/uapi/socket';
import { withErrno } from 'kerium';
import { fget } from '../fs/file.js';
import { scm_destroy, scm_recv } from '../net/core/scm.js';
import type { Socket } from '../net/socket.js';
import {
	sock_accept,
	sock_bind,
	sock_connect,
	sock_create,
	sock_create_pair,
	sock_from_file,
	sock_getname,
	sock_getsockopt,
	sock_listen,
	sock_map_fd,
	sock_recvmsg,
	sock_release,
	sock_sendmsg,
	sock_setsockopt,
	sock_shutdown,
} from '../net/socket.js';
import type { Process } from '../process.js';
import { watch_thread } from '../wait.js';
import { define_syscall, thread_of } from './table.js';

/**
 * The socket behind a descriptor, i.e. `sockfd_lookup`.
 * @throws ENOTSOCK when it is something else
 */
function socket_of(proc: Process, fd: number): Socket {
	const socket = sock_from_file(fget(proc.context, fd));
	if (!socket) throw withErrno('ENOTSOCK');
	return socket;
}

function assert_socket_flags(flags: number): void {
	if (flags & ~(SocketFlag.NonBlocking | SocketFlag.CloseOnExec)) throw withErrno('EINVAL');
}

function give_descriptor(proc: Process, socket: Socket, flags: number): number {
	const fd = sock_map_fd(proc.context, socket, flags);
	proc.set_close_on_exec(fd, !!(flags & SocketFlag.CloseOnExec));
	return fd;
}

define_syscall('socket', (proc, family, type, protocol) => {
	const flags = type & ~SOCK_TYPE_MASK;
	assert_socket_flags(flags);
	return give_descriptor(proc, sock_create(family, type & SOCK_TYPE_MASK, protocol, proc), flags);
});

define_syscall('socketpair', async (proc, family, type, protocol) => {
	const flags = type & ~SOCK_TYPE_MASK;
	assert_socket_flags(flags);
	const sockets = await sock_create_pair(family, type & SOCK_TYPE_MASK, protocol, proc);
	thread_of(proc).put(new Uint8Array(new Int32Array(sockets.map(socket => give_descriptor(proc, socket, flags))).buffer));
	return 0;
});

define_syscall('bind', (proc, fd, address) => sock_bind(socket_of(proc, fd), address, proc));
define_syscall('connect', (proc, fd, address) => sock_connect(socket_of(proc, fd), address, proc));
define_syscall('listen', (proc, fd, backlog) => sock_listen(socket_of(proc, fd), backlog, proc));

define_syscall('accept', async (proc, fd, flags) => {
	const replaced = watch_thread(proc);
	const socket = socket_of(proc, fd);
	assert_socket_flags(flags);

	const accepted = await sock_accept(socket, proc);

	try {
		if (replaced()) throw withErrno('EINTR');
		thread_of(proc).put(sock_getname(accepted, true));
	} catch (error) {
		await sock_release(accepted);
		throw error;
	}

	return give_descriptor(proc, accepted, flags);
});

define_syscall('sendmsg', (proc, fd, message, flags) => sock_sendmsg(socket_of(proc, fd), message, flags, proc));

define_syscall('recvmsg', async (proc, fd, length, controllen, flags) => {
	const replaced = watch_thread(proc);
	const { region } = thread_of(proc);

	const room = region.byteLength - ReceivedHeader.size - maxAddressSize - controllen;
	if (length < 0 || controllen < 0 || room < 0) throw withErrno('EINVAL');

	const message = await sock_recvmsg(socket_of(proc, fd), Math.min(length, room), flags, proc);
	if (replaced()) {
		if (message.scm) scm_destroy(message.scm);
		throw withErrno('EINTR');
	}

	if (message.scm) {
		const { control, truncated } = scm_recv(proc, message.scm, controllen, !!(flags & MSG_CMSG_CLOEXEC));
		message.control = control;
		if (truncated) message.flags |= MessageFlag.ControlTruncated;
	}

	if (message.control && message.control.byteLength > controllen) {
		message.control = message.control.subarray(0, controllen);
		message.flags |= MessageFlag.ControlTruncated;
	}

	thread_of(proc).filled(write_received(region, message));
	return message.length ?? message.data.byteLength;
});

define_syscall('shutdown', (proc, fd, how) => sock_shutdown(socket_of(proc, fd), how));

define_syscall('getsockopt', (proc, fd, level, option, length) => {
	thread_of(proc).put(sock_getsockopt(socket_of(proc, fd), level, option, length, proc));
	return 0;
});

define_syscall('setsockopt', (proc, fd, level, option, value) => sock_setsockopt(socket_of(proc, fd), level, option, value, proc));

define_syscall('getsockname', (proc, fd) => {
	thread_of(proc).put(sock_getname(socket_of(proc, fd), false));
	return 0;
});

define_syscall('getpeername', (proc, fd) => {
	thread_of(proc).put(sock_getname(socket_of(proc, fd), true));
	return 0;
});
