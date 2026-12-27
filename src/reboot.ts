// SPDX-License-Identifier: LGPL-3.0-or-later
/** Stopping and restarting the system. @see `<linux>/kernel/reboot.c` */
import * as reboot from '@zenfs/linux/uapi/reboot';
import { withErrno } from 'kerium';
import { emerg } from 'kerium/log';
import { processes } from './process.js';

/** What stops and restarts whatever the system runs on. Without one of these, the system is only halted. */
export interface MachineOps {
	/** @param command what the program asked for, if anything */
	restart?(command?: string): void;
	power_off?(): void;
	halt?(): void;
}

/** Set by whoever boots the system, since only they know what it runs on */
export const machine_ops: MachineOps = {};

/** Whether Ctrl-Alt-Delete restarts right away instead of telling init, i.e. `C_A_D` */
export let ctrl_alt_del_restarts: boolean = true;

export function set_ctrl_alt_del(restarts: boolean): void {
	ctrl_alt_del_restarts = restarts;
}

/** Nothing runs after this, i.e. what stopping the CPUs does */
function stop_processes(): void {
	for (const { thread } of processes.values()) thread?.kill();
}

export function kernel_restart(command?: string): void {
	stop_processes();
	emerg(command === undefined ? 'Restarting system' : `Restarting system with command '${command}'`);
	if (machine_ops.restart) machine_ops.restart(command);
	else emerg('Reboot failed -- System halted');
}

export function kernel_halt(): void {
	stop_processes();
	emerg('System halted');
	machine_ops.halt?.();
}

export function kernel_power_off(): void {
	stop_processes();
	if (!machine_ops.power_off) {
		emerg('Power off not available: System halted instead');
		machine_ops.halt?.();
		return;
	}
	emerg('Power down');
	machine_ops.power_off();
}

/** @param argument the command to restart with */
export function do_reboot(command: number, argument?: string): void {
	switch (command as reboot.Command) {
		case reboot.Command.Restart:
			return kernel_restart();
		case reboot.Command.RestartWith:
			return kernel_restart(argument);
		case reboot.Command.Halt:
			return kernel_halt();
		case reboot.Command.PowerOff:
			return kernel_power_off();
		case reboot.Command.CtrlAltDelOn:
		case reboot.Command.CtrlAltDelOff:
			return set_ctrl_alt_del(command == (reboot.Command.CtrlAltDelOn as number));
		default:
			throw withErrno('EINVAL');
	}
}
