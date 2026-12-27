// SPDX-License-Identifier: LGPL-3.0-or-later
import { _version } from '@zenfs/core';
import type { UtsNameFields } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import { FileEvents } from './fs/kernfs.js';
import $pkg from '../package.json' with { type: 'json' };

/**
 * The UTS namespace that processes are in unless they get another, i.e. `init_uts_ns`.
 * `release` is the version of Linux that is emulated, which programs compare with the one they need.
 */
export const init_uts: UtsNameFields = {
	sysname: 'Linux',
	nodename: '(none)',
	release: '7.4.0-zenfs',
	version: `@zenfs/linux ${$pkg.version} (core ${_version})`,
	machine: 'wasm64',
	domainname: '(none)',
};

/** What anyone waiting for the hostname to change polls, i.e. `hostname_poll` */
export const hostname_events = new FileEvents(true);
export const domainname_events = new FileEvents(true);

/** The most bytes there can be in a name, i.e. `__NEW_UTS_LEN` */
const max_length = 64;

function assert_name(name: string): void {
	if (encodeUTF8(name).byteLength > max_length) throw withErrno('EINVAL');
}

export function set_hostname(uts: UtsNameFields, name: string): void {
	assert_name(name);
	uts.nodename = name;
	hostname_events.notify();
}

export function set_domainname(uts: UtsNameFields, name: string): void {
	assert_name(name);
	uts.domainname = name;
	domainname_events.notify();
}
