// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_RDONLY, O_WRONLY } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import { cgroup_root, EPOLLERR, EPOLLPRI, processes } from '@zenfs/linux';
import { InitFlag, Mask, read_events } from '@zenfs/linux/uapi/inotify';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import { Errno } from 'kerium';
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, suite, test } from 'node:test';
import { boot, make_process, region_of, syscall } from './common.ts';

const root = '/sys/fs/cgroup';
const group = root + '/group';

let shell: Process;

before(async () => {
	await boot();
	shell = make_process();
	assert.equal(await syscall(shell, 'mount', 'none', root, 'cgroup2', 0, 'nsdelegate'), 0);
	await write(root + '/cgroup.subtree_control', '+pids');
});
beforeEach(() => fs.mkdirSync(group));
afterEach(() => {
	for (const { members } of [...cgroup_root.children.get('group')!.subtree()]) for (const proc of [...members]) proc.dispose();
	for (const { path } of [...cgroup_root.children.get('group')!.subtree()].reverse()) fs.rmdirSync(root + path);
});
after(() => shell.dispose());

async function write(path: string, value: string | number, by: Process = shell): Promise<number> {
	const fd = await syscall(by, 'open', path, O_WRONLY, 0);
	if (fd < 0) return fd;
	const result = await syscall(by, 'write', fd, encodeUTF8(String(value)), -1);
	await syscall(by, 'close', fd);
	return Math.min(result, 0);
}

async function read(path: string, by: Process = shell): Promise<string> {
	const fd = await syscall(by, 'open', path, O_RDONLY, 0);
	assert.ok(fd >= 0, `opening ${path} failed with ${fd}`);
	assert.ok((await syscall(by, 'read', fd, 4096, -1)) >= 0);
	const text = decodeUTF8(region_of(by));
	await syscall(by, 'close', fd);
	return text;
}

/** Make a process in a cgroup */
async function process_in(path: string): Promise<Process> {
	const proc = make_process({ parent: shell });
	assert.equal(await write(path + '/cgroup.procs', proc.pid), 0);
	return proc;
}

suite('Cgroups', () => {
	test('a directory is a cgroup', async () => {
		assert.equal(await read(group + '/cgroup.type'), 'domain\n');
		assert.equal(await read(group + '/cgroup.procs'), '');
		assert.equal(await read(group + '/cgroup.controllers'), 'pids\n');
		assert.equal(await read(group + '/cgroup.max.depth'), 'max\n');
		assert.ok(!fs.readdirSync(root).includes('cgroup.events'));
		assert.equal(await syscall(shell, 'mkdir', group, 0o755), -Errno.EEXIST);
		assert.equal(await syscall(shell, 'mkdir', root, 0o755), -Errno.EEXIST);
		assert.ok(!fs.readdirSync(root).includes(''));
		assert.equal(await write(group + '/cgroup.events', '1'), -Errno.EACCES);
	});

	test('processes start in the cgroup of their parent, and can be moved', async () => {
		fs.mkdirSync(group + '/inner');
		const proc = await process_in(group + '/inner');
		const child = make_process({ parent: proc });
		assert.equal(await read(group + '/inner/cgroup.procs'), `${proc.pid}\n${child.pid}\n`);
		assert.equal(await read(`/proc/${child.pid}/cgroup`), '0::/group/inner\n');
		assert.equal(await read(group + '/cgroup.procs'), '');
		assert.equal(await syscall(shell, 'rmdir', group + '/inner'), -Errno.EBUSY);

		assert.equal(await write(group + '/cgroup.procs', 0, proc), 0);
		assert.equal(await read('/proc/self/cgroup', proc), '0::/group\n');
		assert.equal(await write(group + '/cgroup.procs', 9999999), -Errno.ESRCH);
		assert.equal(await write(group + '/cgroup.procs', 'x'), -Errno.EINVAL);
	});

	test('only someone who can write to a common ancestor can move a process', async () => {
		for (const name of ['/a', '/b']) fs.mkdirSync(group + name);
		const proc = await process_in(group + '/a');
		Object.assign(proc.context.credentials, { uid: 1000, euid: 1000, suid: 1000 });
		fs.chownSync(group + '/b/cgroup.procs', 1000, 1000);
		assert.equal(await write(group + '/b/cgroup.procs', 0, proc), -Errno.EACCES);
		fs.chownSync(group + '/cgroup.procs', 1000, 1000);
		assert.equal(await write(group + '/b/cgroup.procs', 0, proc), 0);
	});

	test('how many there are can be limited', async () => {
		assert.equal(await write(group + '/cgroup.max.depth', 1), 0);
		assert.equal(await syscall(shell, 'mkdir', group + '/a', 0o755), 0);
		assert.equal(await syscall(shell, 'mkdir', group + '/a/b', 0o755), -Errno.EAGAIN);
		assert.equal(await write(group + '/cgroup.max.descendants', 1), 0);
		assert.equal(await syscall(shell, 'mkdir', group + '/b', 0o755), -Errno.EAGAIN);
	});

	test('a file of a cgroup that is gone can not be read', async () => {
		fs.mkdirSync(group + '/inner');
		const fd = await syscall(shell, 'open', group + '/inner/cgroup.procs', O_RDONLY, 0);
		fs.rmdirSync(group + '/inner');
		assert.equal(await syscall(shell, 'read', fd, 10, -1), -Errno.ENODEV);
		await syscall(shell, 'close', fd);
	});

	test('a zombie does not keep a cgroup around', async () => {
		fs.mkdirSync(group + '/inner');
		const proc = await process_in(group + '/inner');
		proc.exit();
		assert.equal(await read(group + '/inner/cgroup.procs'), '');
		assert.equal(await syscall(shell, 'rmdir', group + '/inner'), 0);
		assert.equal(await read(`/proc/${proc.pid}/cgroup`), '0::/group/inner (deleted)\n');
		proc.reap();
	});

	test('killing one kills everything in it', async () => {
		fs.mkdirSync(group + '/inner');
		const killed = [await process_in(group), await process_in(group + '/inner')];
		assert.equal(await write(group + '/cgroup.kill', 0), -Errno.ERANGE);
		assert.equal(await write(group + '/cgroup.kill', 1), 0);
		assert.ok(killed.every(proc => proc.zombie));
		assert.ok(!shell.zombie);
	});
});

suite('Events', () => {
	test('tell when the last process is gone', async () => {
		fs.mkdirSync(group + '/inner');
		const proc = await process_in(group + '/inner');
		const events = await syscall(shell, 'open', group + '/cgroup.events', O_RDONLY, 0);
		await syscall(shell, 'read', events, 100, -1);
		assert.equal(decodeUTF8(region_of(shell)), 'populated 1\nfrozen 0\n');

		const poll = async (timeout: number): Promise<number> => {
			await syscall(shell, 'poll', [{ fd: events, events: EPOLLPRI }], timeout);
			return new DataView(region_of(shell).buffer).getUint16(0, true);
		};
		assert.equal(await poll(0), 0);
		const watcher = await syscall(shell, 'inotify_init', InitFlag.NonBlocking);
		const wd = await syscall(shell, 'inotify_add_watch', watcher, group + '/cgroup.events', Mask.Modify);

		proc.exit();
		assert.equal(await poll(5000), EPOLLERR | EPOLLPRI);
		assert.equal(await poll(0), EPOLLERR | EPOLLPRI);
		await syscall(shell, 'read', events, 100, 0);
		assert.equal(decodeUTF8(region_of(shell)), 'populated 0\nfrozen 0\n');
		assert.equal(await poll(0), 0);

		await syscall(shell, 'read', watcher, 4096, -1);
		assert.deepEqual(read_events(region_of(shell)), [{ wd, mask: Mask.Modify, cookie: 0, name: '' }]);
		for (const fd of [events, watcher]) await syscall(shell, 'close', fd);
	});

	test('tell when everything is frozen', async () => {
		fs.mkdirSync(group + '/inner');
		const proc = await process_in(group + '/inner');
		assert.equal(await write(group + '/cgroup.freeze', 2), -Errno.ERANGE);
		assert.equal(await write(group + '/cgroup.freeze', 1), 0);
		assert.equal(await read(group + '/cgroup.events'), 'populated 1\nfrozen 0\n');

		let thawed = false;
		const held = proc.hold().then(() => (thawed = true));
		assert.equal(await read(group + '/cgroup.events'), 'populated 1\nfrozen 1\n');
		assert.equal(await read(group + '/inner/cgroup.events'), 'populated 1\nfrozen 1\n');
		assert.equal(await read(group + '/inner/cgroup.freeze'), '0\n');
		assert.equal(thawed, false);

		fs.mkdirSync(group + '/new');
		assert.equal(await read(group + '/new/cgroup.events'), 'populated 0\nfrozen 1\n');

		assert.equal(await write(group + '/cgroup.freeze', 0), 0);
		await held;
		assert.equal(await read(group + '/cgroup.events'), 'populated 1\nfrozen 0\n');
		assert.match(await read(group + '/cgroup.stat.local'), /^frozen_usec [1-9]\d*\n$/);
	});

	test('a frozen process runs again outside of the cgroup, and can be killed inside of it', async () => {
		const moved = await process_in(group);
		const killed = await process_in(group);
		await write(group + '/cgroup.freeze', 1);
		const held = [moved.hold(), killed.hold()];
		assert.equal(await write(root + '/cgroup.procs', moved.pid), 0);
		await held[0];
		killed.kill('SIGKILL');
		await held[1];
		assert.equal(await read(group + '/cgroup.events'), 'populated 0\nfrozen 1\n');
		moved.dispose();
	});
});

suite('Limiting processes', () => {
	test('a fork over the limit fails', async () => {
		fs.mkdirSync(group + '/inner');
		assert.equal(await write(group + '/pids.max', 2), 0);
		const proc = await process_in(group + '/inner');
		const child = make_process({ parent: proc });
		const { size } = processes;
		assert.throws(() => make_process({ parent: proc }), { code: 'EAGAIN' });
		assert.equal(processes.size, size);

		child.exit();
		assert.throws(() => make_process({ parent: proc }), { code: 'EAGAIN' });
		child.reap();
		make_process({ parent: proc });

		assert.equal(await read(group + '/pids.events'), 'max 2\n');
		assert.equal(await read(group + '/pids.current'), '2\n');
		assert.equal(await read(group + '/pids.peak'), '2\n');
		assert.equal(await write(group + '/pids.max', -1), -Errno.EINVAL);
	});

	test('controllers are enabled from the outside in', async () => {
		fs.mkdirSync(group + '/inner');
		fs.mkdirSync(group + '/inner/most');
		assert.equal(await write(group + '/inner/cgroup.subtree_control', '+pids'), -Errno.ENOENT);
		assert.equal(await write(group + '/cgroup.subtree_control', '+nothing'), -Errno.EINVAL);
		assert.ok(!fs.existsSync(group + '/inner/pids.max'));
		assert.equal(await write(group + '/cgroup.subtree_control', '+pids'), 0);
		assert.equal(await read(group + '/inner/pids.max'), 'max\n');
		assert.equal(await write(group + '/inner/cgroup.subtree_control', '+pids'), 0);
		assert.equal(await write(group + '/cgroup.subtree_control', '-pids'), -Errno.EBUSY);
	});

	test('a cgroup can not have processes next to children with processes', async () => {
		fs.mkdirSync(group + '/inner');
		await write(group + '/cgroup.subtree_control', '+pids');
		await process_in(group + '/inner');
		const proc = make_process({ parent: shell });
		assert.equal(await write(group + '/cgroup.procs', proc.pid), -Errno.EBUSY);
		proc.dispose();
	});
});
