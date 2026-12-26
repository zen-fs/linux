// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ChildCode, SignalCode } from '@zenfs/linux/uapi/signal';
import { withErrno } from 'kerium';

/**
 * The signals, like from `<asm-generic/signal.h>`.
 * The names are without their `SIG` prefix, which {@link signal_name} puts back.
 */
export enum Signal {
	HUP = 1,
	INT,
	QUIT,
	ILL,
	TRAP,
	ABRT,
	BUS,
	FPE,
	KILL,
	USR1,
	SEGV,
	USR2,
	PIPE,
	ALRM,
	TERM,
	STKFLT,
	CHLD,
	CONT,
	STOP,
	TSTP,
	TTIN,
	TTOU,
	URG,
	XCPU,
	XFSZ,
	VTALRM,
	PROF,
	WINCH,
	IO,
	PWR,
	SYS,
	/** The first of the real-time signals, which can be pending more than once */
	RTMIN,
}

/** How many signals there are, i.e. `_NSIG` */
export const signal_count = 64;

/** A signal the way it is spelled outside the kernel, e.g. `SIGINT` */
export type SignalName = `SIG${keyof typeof Signal}` | `SIGRTMIN+${number}`;

/** What a signal may be given as: a number, `SIGINT`, or `INT` */
export type SignalLike = Signal | SignalName | keyof typeof Signal | number;

export function signal_name(signal: Signal): SignalName {
	if (signal > Signal.RTMIN) return `SIGRTMIN+${signal - Signal.RTMIN}`;
	return `SIG${Signal[signal] as keyof typeof Signal}`;
}

/**
 * Work out which signal something names.
 * @throws EINVAL when it doesn't name one
 */
export function signal_of(signal: SignalLike): Signal {
	if (typeof signal == 'number') {
		if (!Number.isInteger(signal) || signal < 1 || signal > signal_count) throw withErrno('EINVAL', `Unknown signal ${signal}`);
		return signal;
	}

	const value = Signal[(signal.startsWith('SIG') ? signal.slice(3) : signal) as keyof typeof Signal];
	if (value === undefined) throw withErrno('EINVAL', `Unknown signal ${signal}`);
	return value;
}

export const SIG_DFL = 0,
	/** WALI's, since a function can be at 1 in the table of a program */
	SIG_IGN = 0xfffffffe;

/** What a program with linear memory wants done with a signal, i.e. `struct k_sigaction` */
export interface SignalDisposition {
	/** Which function in the table of the program, `SIG_DFL` or `SIG_IGN` */
	handler: number;
	flags: number;
	restorer: number;
	/** What else to block while the handler runs */
	mask: SignalSet;
}

/** Any number of signals, as `1n << sig`, i.e. `sigset_t` */
export type SignalSet = bigint;

export function sigset_of(...signals: Signal[]): SignalSet {
	return signals.reduce((set, signal) => set | (1n << BigInt(signal)), 0n);
}

export function sig_in_set(set: SignalSet, signal: Signal): boolean {
	return !!(set & sigset_of(signal));
}

/** Why a signal was sent, i.e. `kernel_siginfo_t` */
export interface SignalInfo {
	code: SignalCode | ChildCode;
	/** The process that it is from or about, along with who runs it */
	pid?: number;
	uid?: number;
	/** What a child exited with, or the signal that did something to it */
	status?: number;
	/** What `sigqueue` or the timer was given */
	value?: number;
}

/** A signal that wasn't handled yet, i.e. `struct sigqueue` */
export interface PendingSignal extends SignalInfo {
	signal: Signal;
}

export type SignalHandler = (name: SignalName, signal: Signal) => void;

export type SignalAction = 'term' | 'core' | 'ign' | 'stop' | 'cont';

const coredump = new Set([
	Signal.QUIT,
	Signal.ILL,
	Signal.TRAP,
	Signal.ABRT,
	Signal.BUS,
	Signal.FPE,
	Signal.SEGV,
	Signal.SYS,
	Signal.XCPU,
	Signal.XFSZ,
]);
const ignored = new Set([Signal.CHLD, Signal.URG, Signal.WINCH]);
const stopping = new Set([Signal.STOP, Signal.TSTP, Signal.TTIN, Signal.TTOU]);
const kernel_only = new Set([Signal.KILL, Signal.STOP]);

/** Whether the kernel is the only one that acts on this signal, i.e. `sig_kernel_only` */
export function sig_kernel_only(signal: Signal): boolean {
	return kernel_only.has(signal);
}

/** What a signal does to a process that hasn't installed a handler for it */
export function default_action(signal: Signal): SignalAction {
	if (signal == Signal.CONT) return 'cont';
	if (ignored.has(signal)) return 'ign';
	if (stopping.has(signal)) return 'stop';
	if (coredump.has(signal)) return 'core';
	return 'term';
}
