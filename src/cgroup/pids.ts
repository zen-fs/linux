// SPDX-License-Identifier: LGPL-3.0-or-later
/** Limiting how many processes there are. @see `<linux>/kernel/cgroup/pids.c` */
import { withErrno } from 'kerium';
import { info } from 'kerium/log';
import { kstrtoint } from '../kstrtox.js';
import type { Cgroup, Controller, ControllerState } from './cgroup.js';
import { mount_options } from './cgroup.js';

/** The most processes there can be, i.e. `PID_MAX_LIMIT` */
const max_pids = 0x400000;

/** `struct pids_cgroup` */
class PidsState implements ControllerState {
	public limit: number = Infinity;
	public peak: number;

	/** How often the limit of this cgroup or one inside of it kept a process from being made */
	public rejected: number = 0;

	/** How often the limit of this cgroup itself did */
	public rejected_local: number = 0;

	/** How often a process in this cgroup itself could not be made */
	public failed_forks: number = 0;

	public constructor(protected readonly cgroup: Cgroup) {
		this.peak = this.count;
	}

	public get count(): number {
		return this.cgroup.subtree().reduce((count, { members }) => count + members.size, 0);
	}

	public charged(): void {
		this.peak = Math.max(this.peak, this.count);
	}

	public can_fork(forking: Cgroup): void {
		if (this.count < this.limit) {
			this.peak = Math.max(this.peak, this.count + 1);
			return;
		}

		const source = forking.ancestors().find(({ states }) => states.has(pids.name))!;
		if (!state_of(source)!.failed_forks++) info(`cgroup: fork rejected by pids controller in ${source.path}`);

		if (mount_options.has('pids_localevents')) {
			source.notify('pids.events');
			source.notify('pids.events.local');
			throw withErrno('EAGAIN');
		}

		this.rejected_local++;
		this.cgroup.notify('pids.events.local');
		for (const cgroup of this.cgroup.ancestors()) {
			const state = state_of(cgroup);
			if (!state) continue;
			state.rejected++;
			cgroup.notify('pids.events');
		}
		throw withErrno('EAGAIN');
	}
}

const state_of = ({ states }: Cgroup): PidsState | undefined => states.get(pids.name) as PidsState | undefined;

/** The files are only there while the state is */
const show =
	(value: (state: PidsState) => string) =>
	(cgroup: Cgroup): string =>
		value(state_of(cgroup)!);

export const pids: Controller = {
	name: 'pids',
	create: cgroup => new PidsState(cgroup),
	files: {
		'pids.max': {
			show: show(({ limit }) => (limit == Infinity ? 'max' : limit) + '\n'),
			store(cgroup, value) {
				const text = value.trim();
				const limit = text == 'max' ? Infinity : kstrtoint(text, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
				if (limit < 0 || (limit > max_pids && limit != Infinity)) throw withErrno('EINVAL');
				state_of(cgroup)!.limit = limit;
			},
		},
		'pids.current': { show: show(({ count }) => count + '\n') },
		'pids.peak': { show: show(({ peak }) => peak + '\n') },
		'pids.events': {
			notifies: true,
			show: show(({ failed_forks, rejected }) => `max ${mount_options.has('pids_localevents') ? failed_forks : rejected}\n`),
		},
		'pids.events.local': {
			notifies: true,
			show: show(({ failed_forks, rejected_local }) => `max ${mount_options.has('pids_localevents') ? failed_forks : rejected_local}\n`),
		},
	},
};
