// SPDX-License-Identifier: LGPL-3.0-or-later
/** Socket control messages, i.e. what is sent along with data. @see `<linux>/net/core/scm.c` */
import type { Handle } from '@zenfs/core/vfs/file';
import type { ControlMessage } from '@zenfs/linux/uapi/socket';
import * as abi from '@zenfs/linux/uapi/socket';
import { Errno, withErrno } from 'kerium';
import { Cap, capable } from '../../capability.js';
import { fd_install } from '../../fs/fcntl.js';
import { fget_raw } from '../../fs/file.js';
import { fput } from '../../fs/file_table.js';
import { pidfd_create } from '../../fs/pidfs.js';
import type { Process } from '../../process.js';
import { processes } from '../../process.js';

/** How many files a message can have, i.e. `SCM_MAX_FD` */
const max_files = 253;

/** Who a process is to the other end of a socket, i.e. `struct scm_creds` */
export interface SocketCredentials {
	readonly pid: number;
	readonly uid: number;
	readonly gid: number;
	/** This is there after the process is gone too */
	readonly process?: Process;
}

/** What is there when nobody is on the other end */
export const no_credentials: SocketCredentials = { pid: 0, uid: 0xffffffff, gid: 0xffffffff };

export function credentials_of(proc: Process | undefined): SocketCredentials {
	const { euid: uid = 0, egid: gid = 0 } = proc?.context.credentials ?? {};
	return { pid: proc?.pid ?? 0, uid, gid, process: proc };
}

/** What is sent along with data, i.e. `struct scm_cookie` */
export interface ControlData {
	/** These are references of their own, which have to be closed */
	files: Handle[];
	credentials?: SocketCredentials;
	/** What to give a descriptor for along with the data */
	process?: Process;
	/** When the data was sent, in milliseconds */
	timestamp?: number;
}

export function scm_destroy({ files }: ControlData): void {
	for (const file of files.splice(0)) fput(file);
}

/** i.e. `scm_check_creds` */
function check_credentials(proc: Process, { pid, uid, gid }: SocketCredentials): void {
	const own = proc.context.credentials;
	if (pid != proc.pid && !capable(proc, Cap.SYS_ADMIN)) throw withErrno('EPERM');
	if (![own.uid, own.euid, own.suid].includes(uid) && !capable(proc, Cap.SETUID)) throw withErrno('EPERM');
	if (![own.gid, own.egid, own.sgid].includes(gid) && !capable(proc, Cap.SETGID)) throw withErrno('EPERM');
}

/** Take what a process wants to send along with data, i.e. `scm_send` */
export function scm_send(proc: Process | undefined, control: Uint8Array | undefined): ControlData {
	const sent: ControlData = { files: [], credentials: undefined };
	if (!control?.byteLength || !proc) return sent;

	try {
		for (const { level, type, data } of abi.read_control(control)) {
			if (level != abi.SOL_SOCKET) continue;

			switch (type as abi.ControlType) {
				case abi.ControlType.Rights:
					for (const fd of new Int32Array(data.slice(0, data.byteLength & ~3).buffer)) sent.files.push(fget_raw(proc.context, fd).ref());
					if (sent.files.length > max_files) throw withErrno('EINVAL');
					break;
				case abi.ControlType.Credentials: {
					if (data.byteLength != abi.UserCredentials.size) throw withErrno('EINVAL');
					const { pid, uid, gid } = new abi.UserCredentials(data.slice().buffer);
					check_credentials(proc, { pid, uid, gid });
					sent.credentials = { pid, uid, gid, process: processes.get(pid) };
					break;
				}
				default:
					throw withErrno('EINVAL');
			}
		}
	} catch (error) {
		scm_destroy(sent);
		throw error;
	}

	return sent;
}

/** A descriptor for what sent something, or the negated errno of what went wrong with it */
function pidfd_bytes(proc: Process, sender: Process): Uint8Array {
	let result: number;
	try {
		result = pidfd_create(proc, sender);
	} catch (error) {
		result = -((error as { errno?: number }).errno ?? Errno.EMFILE);
	}
	return new Uint8Array(new Int32Array([result]).buffer);
}

/**
 * Give a process what came along with data, i.e. `scm_recv`. This uses up the files.
 * @param size how much room there is in bytes
 * @returns nothing for `control` when there is none, and whether something didn't fit
 */
export function scm_recv(proc: Process, received: ControlData, size: number, close_on_exec: boolean): { control?: Uint8Array; truncated: boolean } {
	const { credentials, timestamp, files, process } = received;
	const messages: ControlMessage[] = [];

	if (timestamp !== undefined) messages.push({ level: abi.SOL_SOCKET, type: abi.ControlType.Timestamp, data: abi.timeval_bytes(timestamp) });
	if (credentials) messages.push({ level: abi.SOL_SOCKET, type: abi.ControlType.Credentials, data: abi.credentials_bytes(credentials) });

	const used = abi.write_control(messages).byteLength;
	const room = Math.max(0, Math.floor((size - used - abi.ControlHeader.size) / 4));
	const installed: number[] = [];
	try {
		for (const file of files.slice(0, room)) installed.push(fd_install(proc, file.ref(), close_on_exec));
	} catch {
		// The rest is left out when there are too many descriptors
	}
	let truncated = used > size || files.length > installed.length;
	scm_destroy(received);

	if (installed.length)
		messages.push({ level: abi.SOL_SOCKET, type: abi.ControlType.Rights, data: new Uint8Array(new Int32Array(installed).buffer) });

	if (process) {
		const left = size - abi.write_control(messages).byteLength;
		if (left < abi.ControlHeader.size + 4) truncated = true;
		else messages.push({ level: abi.SOL_SOCKET, type: abi.ControlType.Pidfd, data: pidfd_bytes(proc, process) });
	}

	return { control: messages.length ? abi.write_control(messages).subarray(0, size) : undefined, truncated };
}
