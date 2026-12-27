// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What `reboot` takes.
 * @see `<linux>/include/uapi/linux/reboot.h`
 */

/** What the first argument has to be */
export const magic1 = 0xfee1dead;

/** What the second argument can be */
export const magic2: readonly number[] = [672274793, 85072278, 369367448, 537993216];

export enum Command {
	Restart = 0x01234567,
	Halt = 0xcdef0123,
	/** Restart right away on Ctrl-Alt-Delete */
	CtrlAltDelOn = 0x89abcdef,
	/** Send `SIGINT` to init on Ctrl-Alt-Delete */
	CtrlAltDelOff = 0,
	PowerOff = 0x4321fedc,
	/** Restart with a command for whatever does it */
	RestartWith = 0xa1b2c3d4,
	Suspend = 0xd000fce2,
	Kexec = 0x45584543,
}
