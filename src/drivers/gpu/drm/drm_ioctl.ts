// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/gpu/drm/drm_ioctl.c` */
import type { DrmGetCap, DrmSetClientNameRequest, DrmSetVersion } from '@zenfs/linux/uapi/drm';
import { DRM_IOCTL_BASE, DrmCapability, DrmCommand, DrmPrimeCapability } from '@zenfs/linux/uapi/drm';
import type { StructValue } from '@zenfs/linux/uapi/ioctl';
import { _IOC_ANY_SIZE, _IOC_NR, _IOC_TYPE } from '@zenfs/linux/uapi/ioctl';
import { withErrno } from 'kerium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import type { DeviceIoctl, DeviceIoctlContext } from '../../../fs/devtmpfs.js';
import type { Process } from '../../../process.js';
import { drm_is_current_master } from './drm_auth.js';
import type { DrmDriver } from './drm_drv.js';
import { DrmDriverFeature } from './drm_drv.js';
import type { DrmFile } from './drm_file.js';
import { drm_gem_close } from './drm_gem.js';
import { drm_prime_fd_to_handle, drm_prime_handle_to_fd } from './drm_prime.js';
import * as syncobj from './drm_syncobj.js';

export type DrmIoctlContext = DeviceIoctlContext;

/** Who can use an ioctl, i.e. `enum drm_ioctl_flags` */
export enum DrmIoctlFlag {
	/** On the primary node, only files that are authenticated */
	Auth = 1 << 0,
	/** Only whoever controls the display */
	Master = 1 << 1,
	/** Render nodes too */
	RenderAllow = 1 << 5,
}

/** i.e. `struct drm_ioctl_desc` */
export interface DrmIoctl {
	/** {@link DrmIoctlFlag} */
	readonly flags: number;
	/** @returns the structure for the program, or nothing to leave it as it is */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	run(this: void, file: DrmFile<any>, argument: any, context: DrmIoctlContext): unknown;
}

/** The process making a call that gives it a descriptor @throws ENOTSUP when it isn't a syscall */
export function process_of({ process }: DrmIoctlContext): Process {
	if (!process) throw withErrno('ENOTSUP');
	return process;
}

/** `DRM_IF_*` */
const interface_version = { major: 1, minor: 4 };

function get_version({ dev: { driver } }: DrmFile): object {
	const [name, date, desc] = [driver.name, '0', driver.description].map(text => encodeUTF8(text));
	return {
		version_major: driver.major,
		version_minor: driver.minor,
		version_patchlevel: driver.patchlevel,
		...{ name, name_len: name.byteLength },
		...{ date, date_len: date.byteLength },
		...{ desc, desc_len: desc.byteLength },
	};
}

function get_unique({ master }: DrmFile, { unique_len }: { unique_len: number }): object {
	const unique = encodeUTF8(master?.unique ?? '');
	return { unique_len: unique.byteLength, unique: unique_len >= unique.byteLength ? unique : undefined };
}

function set_version({ dev, master }: DrmFile, version: StructValue<DrmSetVersion>): object {
	const { driver, unique } = dev;

	if (version.drm_di_major != -1) {
		if (version.drm_di_major != interface_version.major) throw withErrno('EINVAL');
		if (version.drm_di_minor < 0 || version.drm_di_minor > interface_version.minor) throw withErrno('EINVAL');
		if (version.drm_di_minor >= 1) master!.unique = unique;
	}

	if (version.drm_dd_major != -1) {
		if (version.drm_dd_major != driver.major) throw withErrno('EINVAL');
		if (version.drm_dd_minor < 0 || version.drm_dd_minor > driver.minor) throw withErrno('EINVAL');
	}

	return {
		drm_di_major: interface_version.major,
		drm_di_minor: interface_version.minor,
		drm_dd_major: driver.major,
		drm_dd_minor: driver.minor,
	};
}

function get_cap({ dev }: DrmFile, { capability }: StructValue<DrmGetCap>): object {
	const answer = (value: number | boolean): object => ({ capability, value: BigInt(value) });

	switch (Number(capability) as DrmCapability) {
		case DrmCapability.TimestampMonotonic:
			return answer(1);
		case DrmCapability.Prime:
			return answer(DrmPrimeCapability.Import | DrmPrimeCapability.Export);
		case DrmCapability.Syncobj:
			return answer(dev.has_feature(DrmDriverFeature.Syncobj));
		case DrmCapability.SyncobjTimeline:
			return answer(dev.has_feature(DrmDriverFeature.SyncobjTimeline));
	}

	throw withErrno(dev.has_feature(DrmDriverFeature.Modeset) ? 'EINVAL' : 'ENOTSUP');
}

/** All of these are about displays */
function set_client_cap({ dev }: DrmFile): never {
	throw withErrno(dev.has_feature(DrmDriverFeature.Modeset) ? 'EINVAL' : 'ENOTSUP');
}

function set_client_name(file: DrmFile, { name_len, name }: DrmSetClientNameRequest): void {
	if (name_len && !name) throw withErrno('EFAULT');
	const text = name && decodeUTF8(name);
	if (text && !/^[!-~]+$/.test(text)) throw withErrno('EINVAL');
	file.client_name = text || undefined;
}

const { RenderAllow, Master } = DrmIoctlFlag;

const core_ioctls: Record<DrmCommand, DrmIoctl> = {
	[DrmCommand.Version]: { flags: RenderAllow, run: get_version },
	[DrmCommand.GetUnique]: { flags: 0, run: get_unique },
	[DrmCommand.SetVersion]: { flags: Master, run: set_version },
	[DrmCommand.GemClose]: { flags: RenderAllow, run: drm_gem_close },
	[DrmCommand.GetCap]: { flags: RenderAllow, run: get_cap },
	[DrmCommand.SetClientCap]: { flags: 0, run: set_client_cap },
	[DrmCommand.PrimeHandleToFd]: { flags: RenderAllow, run: drm_prime_handle_to_fd },
	[DrmCommand.PrimeFdToHandle]: { flags: RenderAllow, run: drm_prime_fd_to_handle },
	[DrmCommand.SyncobjCreate]: { flags: RenderAllow, run: syncobj.create },
	[DrmCommand.SyncobjDestroy]: { flags: RenderAllow, run: syncobj.destroy },
	[DrmCommand.SyncobjHandleToFd]: { flags: RenderAllow, run: syncobj.handle_to_fd },
	[DrmCommand.SyncobjFdToHandle]: { flags: RenderAllow, run: syncobj.fd_to_handle },
	[DrmCommand.SyncobjWait]: { flags: RenderAllow, run: syncobj.wait },
	[DrmCommand.SyncobjReset]: { flags: RenderAllow, run: syncobj.reset },
	[DrmCommand.SyncobjSignal]: { flags: RenderAllow, run: syncobj.signal },
	[DrmCommand.SyncobjTimelineWait]: { flags: RenderAllow, run: syncobj.timeline_wait },
	[DrmCommand.SyncobjQuery]: { flags: RenderAllow, run: syncobj.query },
	[DrmCommand.SyncobjTransfer]: { flags: RenderAllow, run: syncobj.transfer },
	[DrmCommand.SyncobjTimelineSignal]: { flags: RenderAllow, run: syncobj.timeline_signal },
	[DrmCommand.SetClientName]: { flags: RenderAllow, run: set_client_name },
};

/** i.e. `drm_ioctl_permit` */
function assert_permitted(file: DrmFile, flags: number): void {
	if (flags & DrmIoctlFlag.Auth && !file.is_render_client && !file.authenticated) throw withErrno('EACCES');
	if (flags & DrmIoctlFlag.Master && !drm_is_current_master(file)) throw withErrno('EACCES');
	if (!(flags & DrmIoctlFlag.RenderAllow) && file.is_render_client) throw withErrno('EACCES');
}

/** The table of a driver along with what every driver has */
export function drm_ioctls(driver: DrmDriver): Record<number, DeviceIoctl<DrmFile>> {
	const table: Record<number, DeviceIoctl<DrmFile>> = {};

	for (const [command, { flags, run }] of Object.entries({ ...core_ioctls, ...driver.ioctls })) {
		table[_IOC_ANY_SIZE(+command)] = (context, { private_data: file }, argument: unknown) => {
			if (file.dev.unplugged) throw withErrno('ENODEV');
			assert_permitted(file, flags);
			if (argument === undefined) throw withErrno('EFAULT');

			const answer = run(file, argument, context);
			return answer instanceof Promise ? answer.then(value => value ?? argument) : (answer ?? argument);
		};
	}

	return table;
}

/** The numbers of the ioctls for displays, which drivers without one don't support */
const modeset_ioctls: readonly [first: number, last: number][] = [
	[0x3a, 0x3c],
	[0xa0, 0xbe],
	[0xc6, 0xc9],
	[0xce, 0xce],
	[0xd0, 0xd0],
];

/** What is left for `drm_ioctl` to say about ioctls that nothing has */
export const drm_ioctl: DeviceIoctl<DrmFile> = ({ command }, { private_data: file }) => {
	if (file.dev.unplugged) throw withErrno('ENODEV');
	if (_IOC_TYPE(command) != DRM_IOCTL_BASE) throw withErrno('ENOTTY');

	const nr = _IOC_NR(command);
	if (!modeset_ioctls.some(([first, last]) => nr >= first && nr <= last)) throw withErrno('EINVAL');
	throw withErrno(file.is_render_client ? 'EACCES' : 'ENOTSUP');
};
