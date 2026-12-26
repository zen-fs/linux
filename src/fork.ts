// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ProgramState } from '@zenfs/linux/uapi/abi';
import { withErrno } from 'kerium';
import { Process } from './process.js';
import { thread_of } from './syscall/table.js';
import { Thread } from './thread.js';

/**
 * Copy a process, which goes on from wherever `state` is, i.e. `kernel_clone`.
 * @returns the copy, once its thread is starting
 */
export async function fork(parent: Process, state: ProgramState): Promise<Process> {
	const { image } = thread_of(parent);
	if (!image || !parent.mm) throw withErrno('ENOSYS', 'Only programs with linear memory can be copied');

	const { memory, sections } = parent.mm.duplicate();
	const child = new Process({ parent, argv: [...parent.argv], env: { ...parent.env } });

	child.exe = parent.exe;
	child.blocked = parent.blocked;
	for (const signal of parent.caught) child.caught.add(signal);
	for (const signal of parent.ignored) child.ignored.add(signal);
	for (const [signal, action] of parent.actions) child.actions.set(signal, action);

	child.thread = new Thread(child);

	try {
		await child.thread.start({ ...image, state: { ...state, memory }, sections });
	} catch (error) {
		child.dispose();
		throw error;
	}

	return child;
}
