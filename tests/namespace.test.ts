// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_CREAT, O_RDONLY, O_RDWR, O_WRONLY } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import { EPOLLERR, EPOLLPRI } from '@zenfs/linux';
import { _IOR } from '@zenfs/linux/uapi/ioctl';
import { all_events, InitFlag, Mask, read_events } from '@zenfs/linux/uapi/inotify';
import { CloneFlag, MountNamespaceInfo, NamespaceIoctl } from '@zenfs/linux/uapi/sched';
import { Errno } from 'kerium';
import assert from 'node:assert/strict';
import { before, beforeEach, suite, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import { boot, make_process, region_of, syscall } from './common.ts';

let proc: Process, child: Process;

before(boot);
beforeEach(() => {
	proc = make_process();
	child = make_process({ parent: proc });
});

async function read(path: string, by: Process): Promise<string> {
	const fd = await syscall(by, 'open', path, O_RDONLY, 0);
	assert.ok(fd >= 0, `opening ${path} failed with ${fd}`);
	await syscall(by, 'read', fd, 4096, -1);
	const text = decodeUTF8(region_of(by));
	await syscall(by, 'close', fd);
	return text;
}

async function write(path: string, text: string, by: Process): Promise<number> {
	const fd = await syscall(by, 'open', path, O_WRONLY, 0);
	if (fd < 0) return fd;
	const result = await syscall(by, 'write', fd, encodeUTF8(text), -1);
	await syscall(by, 'close', fd);
	return Math.min(result, 0);
}

async function namespace(name: string, of: Process): Promise<string> {
	await syscall(proc, 'readlink', `/proc/${of.pid}/ns/${name}`);
	return decodeUTF8(region_of(proc));
}

suite('Namespaces', () => {
	test('are shared with children until they are unshared', async () => {
		assert.equal(await namespace('uts', proc), 'uts:[4026531838]');
		assert.equal(await namespace('uts', child), 'uts:[4026531838]');
		assert.equal(await syscall(child, 'unshare', CloneFlag.NewHostname), 0);
		assert.notEqual(await namespace('uts', child), await namespace('uts', proc));
		assert.equal(await namespace('mnt', child), await namespace('mnt', proc));
		assert.equal(await namespace('uts', make_process({ parent: child })), await namespace('uts', child));
	});

	test('mount namespaces can be gone through', async () => {
		const sized = (command: NamespaceIoctl): number => (command | _IOR(0, 0, MountNamespaceInfo.size)) >>> 0;
		const id_of = async (fd: number): Promise<bigint> => {
			assert.equal(await syscall(proc, 'ioctl', fd, NamespaceIoctl.GetMountNamespaceId, undefined), 0);
			return new BigUint64Array(region_of(proc).buffer)[0];
		};

		await syscall(child, 'unshare', CloneFlag.NewMounts);
		const own = await syscall(proc, 'open', '/proc/self/ns/mnt', O_RDONLY, 0);
		const other = await syscall(proc, 'open', `/proc/${child.pid}/ns/mnt`, O_RDONLY, 0);
		const id = await id_of(other);
		assert.equal(await id_of(own), 8n);
		assert.ok(id > 8n);

		const next = await syscall(proc, 'ioctl', own, sized(NamespaceIoctl.GetNextMounts), undefined);
		const info = new MountNamespaceInfo(region_of(proc).buffer);
		assert.ok(info.mnt_ns_id > 8n && info.mnt_ns_id <= id);
		assert.equal(await id_of(next), info.mnt_ns_id);
		assert.equal(await syscall(proc, 'ioctl', other, sized(NamespaceIoctl.GetNextMounts), undefined), -Errno.ENOENT);
		assert.equal(await syscall(proc, 'ioctl', own, sized(NamespaceIoctl.GetPreviousMounts), undefined), -Errno.ENOENT);

		assert.equal(await syscall(proc, 'ioctl', other, sized(NamespaceIoctl.GetMountInfo), undefined), 0);
		assert.equal(new MountNamespaceInfo(region_of(proc).buffer).nr_mounts, (await read('/proc/self/mountinfo', child)).trim().split('\n').length);

		// It has an id of its own for each mount
		const request = { mount_id: 0xffffffffffffffffn, parameter: 0n, namespace_id: 0n, fd: 0 };
		await syscall(proc, 'listmount', request, 100, 0);
		const mounts = new BigUint64Array(region_of(proc).buffer);
		assert.equal(await syscall(proc, 'listmount', { ...request, namespace_id: id }, 100, 0), mounts.length);
		assert.ok(new BigUint64Array(region_of(proc).buffer).every(mount => !mounts.includes(mount)));
		assert.equal(await syscall(proc, 'listmount', { ...request, fd: other }, 100, 0), mounts.length);
	});

	test('mistakes', async () => {
		assert.equal(await syscall(child, 'unshare', CloneFlag.NewUsers), -Errno.EINVAL);
		assert.equal(await syscall(child, 'unshare', 1), -Errno.EINVAL);
		assert.equal(await syscall(child, 'unshare', CloneFlag.SharedFiles), 0);
		assert.equal(await syscall(child, 'setns', 99, 0), -Errno.EBADF);
		assert.equal(await syscall(child, 'setns', 0, 0), -Errno.EINVAL);
		child.caps.effective = 0n;
		assert.equal(await syscall(child, 'unshare', CloneFlag.NewHostname), -Errno.EPERM);
	});

	test('can be opened and joined', async () => {
		await syscall(child, 'unshare', CloneFlag.NewHostname);
		await syscall(child, 'sethostname', 'inside');
		const fd = await syscall(proc, 'open', `/proc/${child.pid}/ns/uts`, O_RDONLY, 0);
		assert.equal(await syscall(proc, 'ioctl', fd, NamespaceIoctl.GetType, undefined), CloneFlag.NewHostname);
		assert.equal(await syscall(proc, 'setns', fd, CloneFlag.NewMounts), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'open', `/proc/${child.pid}/ns/uts`, O_WRONLY, 0), -Errno.EPERM);

		child.dispose();
		assert.equal(await syscall(proc, 'setns', fd, CloneFlag.NewHostname), 0);
		assert.equal(await read('/proc/sys/kernel/hostname', proc), 'inside\n');
	});

	test('of a process can be joined', async () => {
		await syscall(child, 'unshare', CloneFlag.NewHostname | CloneFlag.NewMounts);
		const fd = await syscall(proc, 'pidfd_open', child.pid, 0);
		assert.equal(await syscall(proc, 'setns', fd, 0), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'setns', fd, CloneFlag.NewHostname | CloneFlag.NewMounts), 0);
		for (const name of ['uts', 'mnt']) assert.equal(await namespace(name, proc), await namespace(name, child));
	});
});

suite('Host names', () => {
	test('are different in each namespace', async () => {
		await syscall(proc, 'sethostname', 'outside');
		await syscall(child, 'unshare', CloneFlag.NewHostname);
		assert.equal(await read('/proc/sys/kernel/hostname', child), 'outside\n');
		await syscall(child, 'sethostname', 'inside');
		assert.equal(await read('/proc/sys/kernel/hostname', child), 'inside\n');
		assert.equal(await read('/proc/sys/kernel/hostname', proc), 'outside\n');
		assert.equal(await syscall(proc, 'sethostname', 'a'.repeat(65)), -Errno.EINVAL);
	});

	test('can be polled for changes', async () => {
		const fd = await syscall(proc, 'open', '/proc/sys/kernel/hostname', O_RDONLY, 0);
		const poll = async (): Promise<number> => {
			await syscall(proc, 'poll', [{ fd, events: EPOLLPRI }], 0);
			return new DataView(region_of(proc).buffer).getUint16(0, true);
		};
		assert.equal(await poll(), 0);
		await syscall(proc, 'sethostname', 'changed');
		assert.equal(await poll(), EPOLLERR | EPOLLPRI);
		assert.equal(await poll(), 0);
	});
});

suite('Mounts', () => {
	test('go away with the last process that has them', async () => {
		fs.mkdirSync('/private', { recursive: true });
		await syscall(child, 'unshare', CloneFlag.NewMounts);
		await syscall(child, 'mount', 'none', '/private', 'tmpfs', 0, '');
		await syscall(child, 'close', await syscall(child, 'open', '/private/file', O_CREAT | O_RDWR, 0o644));
		assert.deepEqual(fs.readdirSync('/private'), []);

		const grandchild = make_process({ parent: child });
		const joined = make_process({ parent: proc });
		const pidfd = await syscall(joined, 'pidfd_open', grandchild.pid, 0);
		await syscall(joined, 'setns', pidfd, CloneFlag.NewMounts);
		const fd = await syscall(joined, 'inotify_init', InitFlag.NonBlocking);
		await syscall(joined, 'inotify_add_watch', fd, '/private', all_events & ~(Mask.Open | Mask.CloseNoWrite));
		const notifier = joined.context.descriptors.get(fd)!.ref();

		for (const each of [child, grandchild]) each.exit();
		await setTimeout(1);
		assert.equal(await syscall(joined, 'read', fd, 100, -1), -Errno.EAGAIN);

		proc.context.descriptors.set(50, notifier);
		joined.exit();
		await setTimeout(1);
		await syscall(proc, 'read', 50, 100, -1);
		assert.ok(read_events(region_of(proc)).some(({ mask }) => mask & Mask.Unmount));
	});
});

suite('Cgroups', () => {
	test('start from where the namespace was made', async () => {
		const root = '/sys/fs/cgroup';
		await syscall(proc, 'mount', 'none', root, 'cgroup2', 0, 'nsdelegate');
		for (const path of ['/a', '/a/inner', '/b']) fs.mkdirSync(root + path);
		await write(root + '/b/cgroup.procs', String(proc.pid), proc);
		await write(root + '/a/cgroup.procs', String(child.pid), proc);
		await syscall(child, 'unshare', CloneFlag.NewCgroup);

		assert.equal(await read('/proc/self/cgroup', child), '0::/\n');
		assert.equal(await read(`/proc/${proc.pid}/cgroup`, child), '0::/../b\n');
		assert.equal(await read(`/proc/${child.pid}/cgroup`, proc), '0::/a\n');

		fs.mkdirSync('/cgroup');
		await syscall(child, 'mount', 'none', '/cgroup', 'cgroup2', 0, '');
		assert.ok(fs.existsSync('/cgroup/inner') && !fs.existsSync('/cgroup/b'));
		assert.match(await read('/proc/self/mountinfo', child), / \/ \/cgroup rw/);
		assert.match(await read('/proc/self/mountinfo', proc), / \/a \/cgroup rw/);

		assert.equal(await write('/cgroup/cgroup.freeze', '0', child), -Errno.EPERM);
		assert.equal(await write('/cgroup/inner/cgroup.freeze', '0', child), 0);
		assert.equal(await write('/cgroup/cgroup.procs', String(proc.pid), child), -Errno.ENOENT);
		assert.equal(await write('/cgroup/inner/cgroup.procs', '0', child), 0);
	});
});
