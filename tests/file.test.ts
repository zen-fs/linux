// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import {
	O_CREAT,
	O_DIRECTORY,
	O_NOFOLLOW,
	O_NONBLOCK,
	O_RDONLY,
	O_RDWR,
	O_WRONLY,
	S_IFCHR,
	S_IFDIR,
	S_IFIFO,
	S_IFLNK,
	S_IFMT,
} from '@zenfs/core/constants';
import type { IoctlOps } from '@zenfs/core/internal/ioctl';
import type { DeviceFile, FileOperations, Process } from '@zenfs/linux';
import { devtmpfs, EPOLLHUP, EPOLLIN, Signal, toDev, WaitQueue } from '@zenfs/linux';
import { shared_file_timeout } from '@zenfs/linux/fs/file';
import { pipeCapacity } from '@zenfs/linux/fs/pipe';
import { decode_dev, encode_dev } from '@zenfs/linux/device';
import { FallocateFlag, RenameFlag, Stat } from '@zenfs/linux/uapi/abi';
import { Errno, withErrno } from 'kerium';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { before, suite, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { boot, make_process, region_of, register_device, syscall } from './common.ts';

before(boot);

/** Operations that count how often files are opened and released */
function counted(extra: FileOperations = {}) {
	const counts = { open: 0, release: 0, files: [] as DeviceFile[] };
	const ops: FileOperations = {
		open(file) {
			file.private_data = ++counts.open;
			counts.files.push(file);
		},
		release: () => void counts.release++,
		...extra,
	};
	return { counts, ops };
}

suite('Names', () => {
	test('can have backslashes', async () => {
		const proc = make_process();
		assert.equal(await syscall(proc, 'mkdir', '/dev\\x2ddisk', 0o755), 0);
		assert(fs.readdirSync('/').includes('dev\\x2ddisk'));
	});
});

suite('stat', () => {
	test('each file system is its own device', async () => {
		const proc = make_process();
		fs.writeFileSync('/on_root', '');
		fs.symlinkSync('/dev', '/to_dev');

		async function device_of(name: 'stat' | 'lstat', path: string): Promise<number> {
			assert.equal(await syscall(proc, name, path), Stat.size);
			const region = region_of(proc);
			return new Stat(region.buffer, region.byteOffset).dev;
		}

		const root = await device_of('stat', '/');
		const dev = await device_of('stat', '/dev');
		assert.notEqual(root, 0);
		assert.notEqual(dev, root);
		assert.notEqual(await device_of('stat', '/proc'), dev);
		assert.equal(await device_of('stat', '/on_root'), root);
		assert.equal(await device_of('stat', '/dev/null'), dev);
		assert.equal(await device_of('stat', '/to_dev'), dev);
		assert.equal(await device_of('lstat', '/to_dev'), root);

		const fd = await syscall(proc, 'open', '/dev/null', O_RDONLY, 0);
		assert.equal(await syscall(proc, 'fstat', fd), Stat.size);
		const region = region_of(proc);
		assert.equal(new Stat(region.buffer, region.byteOffset).dev, dev);
	});
});

suite('Open device files', () => {
	test('each open has a file of its own', async () => {
		const seen: unknown[] = [];
		const { counts, ops } = counted({
			read: file => (seen.push(file.private_data), 0),
			write: file => void seen.push(file.private_data),
			sync: file => void seen.push(file.private_data),
			ioctl: { 0x1234: ($, file) => void seen.push(file.private_data) },
			poll: file => (seen.push(file.private_data), EPOLLIN),
		});
		const { path } = register_device('own', ops);
		const proc = make_process();

		const first = await syscall(proc, 'open', path, O_RDWR, 0);
		const second = await syscall(proc, 'open', path, O_RDONLY | O_NONBLOCK, 0);
		assert.equal(counts.files[0].flags, O_RDWR);
		assert.equal(counts.files[1].flags, O_RDONLY | O_NONBLOCK);
		assert.equal(counts.files[0].shared, false);
		assert.equal(counts.files[0].path, '/own');

		await syscall(proc, 'read', second, 1, -1);
		await syscall(proc, 'write', first, new Uint8Array(1), -1);
		await syscall(proc, 'fsync', first);
		await syscall(proc, 'ioctl', second, 0x1234, undefined);
		await syscall(proc, 'poll', [{ fd: second, events: EPOLLIN }], 0);
		assert.deepEqual(seen, [2, 1, 1, 2, 2]);

		assert.equal(await syscall(proc, 'close', first), 0);
		assert.equal(await syscall(proc, 'close', first), -Errno.EBADF);
		assert.equal(counts.release, 1);
		proc.exit();
		assert.equal(counts.release, 2);
	});

	test('dup, dup2 and children share the file', async () => {
		const { counts, ops } = counted();
		const { path } = register_device('shared', ops);
		const proc = make_process();

		const fd = await syscall(proc, 'open', path, O_RDWR, 0);
		await syscall(proc, 'dup', fd);
		await syscall(proc, 'dup2', fd, 20);
		const child = make_process({ parent: proc });
		assert.equal(counts.open, 1);

		await syscall(proc, 'close', fd);
		await syscall(proc, 'dup2', 0, 20);
		child.exit();
		assert.equal(counts.release, 0);

		proc.exit();
		assert.equal(counts.release, 1);
	});

	test('dup2 releases what it replaces', async () => {
		const { counts, ops } = counted();
		const { path } = register_device('replaced', ops);
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);
		assert.equal(await syscall(proc, 'dup2', 0, fd), fd);
		assert.equal(counts.release, 1);
	});

	test('closing outside of a syscall releases too', async () => {
		const { counts, ops } = counted();
		const { path } = register_device('outside', ops);
		const proc = make_process();
		fs.closeSync.call(proc.context, await syscall(proc, 'open', path, O_RDWR, 0));
		assert.equal(counts.release, 1);
	});

	for (const [name, open] of [
		[
			'throws',
			() => {
				throw withErrno('EACCES');
			},
		],
		['rejects', () => Promise.reject(withErrno('EACCES'))],
	] as const) {
		test(`an open that ${name} fails the syscall`, async () => {
			const { counts, ops } = counted({ open });
			const device = register_device('failed-' + name, ops);
			const proc = make_process();
			const descriptors = proc.context.descriptors.size;
			assert.equal(await syscall(proc, 'open', device.path, O_RDWR, 0), -Errno.EACCES);
			assert.equal(proc.context.descriptors.size, descriptors);
			assert.equal(counts.release, 0);
		});
	}

	test('ENXIO when nothing drives the node', async () => {
		devtmpfs!.mknodSync('/driverless', S_IFCHR | 0o666, toDev({ major: 400, minor: 0 }));
		assert.equal(await syscall(make_process(), 'open', '/dev/driverless', O_RDWR, 0), -Errno.ENXIO);
	});

	test('open and close wait for the driver', async () => {
		const events: string[] = [];
		const { path } = register_device('slow', {
			async open() {
				await setImmediate();
				events.push('opened');
			},
			async release() {
				await setImmediate();
				events.push('released');
			},
		});
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);
		assert.deepEqual(events, ['opened']);
		await syscall(proc, 'close', fd);
		assert.deepEqual(events, ['opened', 'released']);

		await syscall(proc, 'open', path, O_RDWR, 0);
		proc.exit(3);
		assert.equal(events.length, 3);
		assert.equal(await proc.exited, 3);
		assert.equal(events.length, 4);
	});

	test('a process that stops while opening leaves nothing open', async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const { counts, ops } = counted({ open: () => promise });
		const { path } = register_device('abandoned', ops);
		const proc = make_process();
		const opening = syscall(proc, 'open', path, O_RDWR, 0);
		proc.exit();
		resolve();
		assert.equal(await opening, -Errno.EINTR);
		assert.equal(counts.release, 1);
		assert.equal(proc.context.descriptors.size, 0);
	});

	test('a signal while opening leaves nothing open', async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const { counts, ops } = counted({ open: () => promise });
		const { path } = register_device('signaled', ops);
		const proc = make_process();
		proc.catch_signal(Signal.USR1);
		const descriptors = proc.context.descriptors.size;
		const opening = syscall(proc, 'open', path, O_RDWR, 0);
		proc.kill(Signal.USR1);
		resolve();
		assert.equal(await opening, -Errno.EINTR);
		assert.equal(counts.release, 1);
		assert.equal(proc.context.descriptors.size, descriptors);
	});

	test('a console that opens slowly', async () => {
		const opening = Promise.withResolvers<void>();
		const written: string[] = [];
		const { counts, ops } = counted({ open: () => opening.promise, write: (file, data) => void written.push(decodeUTF8(data)) });
		const { path } = register_device('slow-console', ops);
		const proc = make_process({ console: path });
		const writing = syscall(proc, 'write', 1, encodeUTF8('hello'), -1);
		await setImmediate();
		assert.deepEqual(written, []);
		opening.resolve();
		assert.equal(await writing, 5);
		assert.deepEqual(written, ['hello']);
		proc.exit();
		assert.equal(counts.release, 1);
	});

	test('a console that fails to open', async () => {
		const { path } = register_device('failed-console', { open: () => Promise.reject(withErrno('EACCES')) });
		const proc = make_process({ console: path });
		assert.equal(await syscall(proc, 'write', 1, new Uint8Array(1), -1), -Errno.EACCES);
		assert.equal(proc.context.descriptors.size, 0);
	});

	test('access modes and positions', async () => {
		const starts: number[] = [];
		const { path } = register_device('position', {
			read: (file, buffer, start) => (starts.push(start), buffer.fill(7, 0, 3), 3),
			write: (file, buffer, offset) => (starts.push(offset), 2),
		});
		const proc = make_process();

		const reader = await syscall(proc, 'open', path, O_RDONLY, 0);
		assert.equal(await syscall(proc, 'write', reader, new Uint8Array(4), -1), -Errno.EBADF);
		assert.equal(await syscall(proc, 'read', reader, 10, -1), 3);
		assert.deepEqual(region_of(proc), new Uint8Array([7, 7, 7]));
		assert.equal(await syscall(proc, 'read', reader, 10, 50), 3);
		assert.equal(await syscall(proc, 'read', reader, 10, -1), 3);
		assert.deepEqual(starts.splice(0), [0, 50, 3]);

		const writer = await syscall(proc, 'open', path, O_WRONLY, 0);
		assert.equal(await syscall(proc, 'read', writer, 4, -1), -Errno.EBADF);
		assert.equal(await syscall(proc, 'write', writer, new Uint8Array(4), -1), 2);
		assert.equal(await syscall(proc, 'write', writer, new Uint8Array(4), -1), 2);
		assert.deepEqual(starts, [0, 2]);
	});

	test('a blocked read wakes up when the device goes away', async () => {
		const queue = new WaitQueue();
		let gone = false;
		const { path } = register_device('unplugged', {
			poll: () => (gone ? EPOLLHUP : 0),
			poll_wait: () => queue,
			read() {
				throw withErrno('ENODEV');
			},
		});
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDONLY, 0);
		const reading = syscall(proc, 'read', fd, 1, -1);
		await setImmediate();
		gone = true;
		queue.wake_up();
		assert.equal(await reading, -Errno.ENODEV);
		assert.equal(await syscall(proc, 'poll', [{ fd, events: 0 }], 0), 1);
	});

	test('a blocked read sleeps again when another reader was first', async () => {
		const queue = new WaitQueue();
		const available: number[] = [];
		const { path } = register_device('contended', {
			poll: () => (available.length ? EPOLLIN : 0),
			poll_wait: () => queue,
			read(file, buffer) {
				const value = available.shift();
				if (value === undefined) throw withErrno('EAGAIN');
				buffer[0] = value;
				return 1;
			},
		});
		const proc = make_process();
		const child = make_process();
		const readings = await Promise.all(
			[proc, child].map(async reader => {
				const fd = await syscall(reader, 'open', path, O_RDONLY, 0);
				return { reading: syscall(reader, 'read', fd, 1, -1) };
			})
		);

		for (const value of [1, 2]) {
			await setImmediate();
			available.push(value);
			queue.wake_up();
		}
		for (const { reading } of readings) assert.equal(await reading, 1);
		assert.deepEqual([...region_of(proc), ...region_of(child)], [1, 2]);
	});
});

suite('Contended pipes', () => {
	async function make_pipe(proc: Process): Promise<[read: number, write: number]> {
		await syscall(proc, 'pipe', 0);
		const [read, write] = new Int32Array(region_of(proc).buffer);
		return [read, write];
	}

	test('a reader that was too late keeps waiting', async () => {
		const proc = make_process();
		const [read, write] = await make_pipe(proc);
		const child = make_process({ parent: proc });
		const readings = [proc, child].map(reader => syscall(reader, 'read', read, 1, -1));

		for (let i = 0; i < 2; i++) {
			await setImmediate();
			await syscall(proc, 'write', write, new Uint8Array(1), -1);
		}
		assert.deepEqual(await Promise.all(readings), [1, 1]);
	});

	test('a writer that was too late keeps waiting', async () => {
		const proc = make_process();
		const [read, write] = await make_pipe(proc);
		const child = make_process({ parent: proc });
		await syscall(proc, 'write', write, new Uint8Array(pipeCapacity), -1);
		const writings = [proc, child].map(writer => syscall(writer, 'write', write, new Uint8Array(1), -1));

		for (let i = 0; i < 2; i++) {
			await setImmediate();
			await syscall(proc, 'read', read, 1, -1);
		}
		assert.deepEqual(await Promise.all(writings), [1, 1]);
	});
});

suite('The file the kernel opens', () => {
	test('is shared and released with the device', async () => {
		const { counts, ops } = counted({ read: file => file.private_data as number, write() {} });
		const device = register_device('kernel', ops);
		assert.equal(counts.open, 0);

		const fd = fs.openSync(device.path, 'r+');
		assert.equal(fs.readSync(fd, new Uint8Array(4)), 1);
		fs.closeSync(fd);
		fs.writeFileSync(device.path, 'a');
		await fs.promises.writeFile(device.path, 'a');
		assert.equal(counts.open, 1);
		assert.equal(counts.release, 0);
		assert.equal(counts.files[0].shared, true);

		device.unregister();
		assert.equal(counts.release, 1);
	});

	test('EAGAIN while it is opening', async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const device = register_device('opening', { open: () => promise, write() {} });

		assert.throws(() => fs.writeFileSync(device.path, 'a'), { code: 'EAGAIN' });
		const writing = fs.promises.writeFile(device.path, 'a');
		resolve();
		await writing;
		fs.writeFileSync(device.path, 'a');
	});

	test('is tried again after failing', async () => {
		let attempts = 0;
		const device = register_device('retried', {
			async open() {
				await setImmediate();
				if (++attempts == 1) throw withErrno('EACCES');
			},
			write() {},
		});
		await assert.rejects(fs.promises.writeFile(device.path, 'a'), { code: 'EACCES' });
		await fs.promises.writeFile(device.path, 'a');
		assert.equal(attempts, 2);
	});

	test('is released when the device goes away while it is opening', async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const { counts, ops } = counted({ open: () => promise, write() {} });
		const device = register_device('yanked', ops);
		assert.throws(() => fs.writeFileSync(device.path, 'a'), { code: 'EAGAIN' });
		device.unregister();
		assert.equal(counts.release, 0);
		resolve();
		await setImmediate();
		assert.equal(counts.release, 1);
	});
});

suite('The shared file while it is idle', () => {
	/** Let promises settle without the timers that are mocked */
	const settle = (): Promise<unknown> => setImmediate();

	test('is released and opened again', async context => {
		context.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
		const { counts, ops } = counted({
			read: file => file.private_data as number,
			write() {},
			ioctl: { 5: ($, file) => file.private_data as number },
		});
		const device = register_device('idle', ops);

		fs.writeFileSync(device.path, 'a');
		context.mock.timers.tick(shared_file_timeout - 1);
		assert.equal(counts.release, 0);
		await fs.promises.writeFile(device.path, 'a');
		context.mock.timers.tick(shared_file_timeout - 1);
		assert.equal(counts.release, 0);
		context.mock.timers.tick(1);
		assert.equal(counts.release, 1);

		assert.equal(await fs.promises.readFile(device.path).then(() => counts.open), 2);
		context.mock.timers.tick(shared_file_timeout);
		assert.equal(counts.release, 2);

		device.unregister();
		assert.equal(counts.release, 2);
	});

	test('leaves an exclusive device to processes', async context => {
		context.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
		let busy = false;
		const { path } = register_device('exclusive', {
			open() {
				if (busy) throw withErrno('EBUSY');
				busy = true;
			},
			release: () => void (busy = false),
			write() {},
		});
		const proc = make_process();
		fs.writeFileSync(path, 'a');
		assert.equal(await syscall(proc, 'open', path, O_RDWR, 0), -Errno.EBUSY);

		context.mock.timers.tick(shared_file_timeout);
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);
		assert(fd >= 0);
		assert.throws(() => fs.writeFileSync(path, 'a'), { code: 'EBUSY' });

		context.mock.timers.tick(shared_file_timeout * 3);
		assert.equal(await syscall(proc, 'write', fd, new Uint8Array(1), -1), 1);
		await syscall(proc, 'close', fd);
		fs.writeFileSync(path, 'a');
	});

	test("doesn't cut off an operation", async context => {
		context.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
		const { promise, resolve } = Promise.withResolvers<void>();
		const { counts, ops } = counted({ write: (file, buffer, offset, nowait) => (nowait ? undefined : promise) });
		const { path } = register_device('long', ops);

		fs.writeFileSync(path, 'a');
		const writing = fs.promises.writeFile(path, 'a');
		await settle();
		for (let i = 0; i < 4; i++) context.mock.timers.tick(shared_file_timeout);
		assert.equal(counts.release, 0);

		resolve();
		await writing;
		context.mock.timers.tick(shared_file_timeout - 1);
		assert.equal(counts.release, 0);
		context.mock.timers.tick(1);
		assert.equal(counts.release, 1);
	});

	test('operations wait for the release', async context => {
		context.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
		const { promise, resolve } = Promise.withResolvers<void>();
		const { counts, ops } = counted({ write() {}, ioctl: { 5: ($, file) => file.private_data as number } });
		const { path } = register_device('releasing', {
			...ops,
			release() {
				counts.release++;
				return promise;
			},
		});
		fs.writeFileSync(path, 'a');
		context.mock.timers.tick(shared_file_timeout);
		assert.equal(counts.release, 1);

		assert.throws(() => fs.writeFileSync(path, 'a'), { code: 'EAGAIN' });
		const writings = [fs.promises.writeFile(path, 'a'), fs.promises.writeFile(path, 'a')];
		await settle();
		assert.equal(counts.open, 1);
		resolve();
		await Promise.all(writings);
		assert.equal(counts.open, 2);
		fs.writeFileSync(path, 'a');
	});

	test('is not released while it is opening', async context => {
		context.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
		const { promise, resolve } = Promise.withResolvers<void>();
		const { counts, ops } = counted({ open: () => promise, write() {} });
		const { path } = register_device('slowly-opened', ops);
		assert.throws(() => fs.writeFileSync(path, 'a'), { code: 'EAGAIN' });
		context.mock.timers.tick(shared_file_timeout * 2);
		resolve();
		await settle();
		fs.writeFileSync(path, 'a');
		assert.equal(counts.release, 0);
		context.mock.timers.tick(shared_file_timeout);
		assert.equal(counts.release, 1);
	});

	test('unregistering while it is releasing', async context => {
		context.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
		const { promise, resolve } = Promise.withResolvers<void>();
		let releases = 0;
		const device = register_device('releasing-gone', { write() {}, release: () => (releases++, promise) });
		fs.writeFileSync(device.path, 'a');
		context.mock.timers.tick(shared_file_timeout);
		const writing = assert.rejects(fs.promises.writeFile(device.path, 'a'));
		await settle();
		device.unregister();
		resolve();
		await writing;
		assert.equal(releases, 1);
	});
});

interface SleepyIoctls extends IoctlOps {
	1(): number;
	2(): void;
}

suite('Operations that wait', () => {
	const written: number[] = [];

	function sleepy(): FileOperations {
		return {
			async read(file, buffer) {
				await setImmediate();
				buffer[0] = 9;
				return 1;
			},
			write(file, buffer, offset, nowait) {
				if (nowait) throw withErrno('ENOTSUP');
				return setImmediate().then(() => void written.push(buffer.byteLength));
			},
			ioctl: { 1: ({ nowait }) => (nowait ? 1 : setImmediate(2)), 2: () => Promise.reject(withErrno('EIO')) },
		};
	}

	test('syscalls and promises wait', async () => {
		const { path } = register_device('sleepy', sleepy());
		const proc = make_process();
		const fd = await syscall(proc, 'open', path, O_RDWR, 0);
		assert.equal(await syscall(proc, 'read', fd, 5, -1), 1);
		assert.deepEqual(region_of(proc), new Uint8Array([9]));
		assert.equal(await syscall(proc, 'write', fd, new Uint8Array(3), -1), 3);
		assert.equal(await syscall(proc, 'ioctl', fd, 1, undefined), 2);
		assert.equal(await syscall(proc, 'ioctl', fd, 2, undefined), -Errno.EIO);

		await fs.promises.writeFile(path, 'four');
		assert.deepEqual(written.splice(0), [3, 4]);
	});

	test('synchronous calls refuse to', async () => {
		const { path } = register_device('refusing', sleepy());
		assert.throws(() => fs.writeFileSync(path, 'a'), { code: 'ENOTSUP' });
		await setImmediate();
		assert.deepEqual(written, []);

		const fd = fs.openSync(path, 'r');
		assert.throws(() => fs.readSync(fd, new Uint8Array(1)), { code: 'ENOTSUP' });
		assert.equal(fs.ioctlSync<1, SleepyIoctls>(path, 1), 1);
		// An unhandled rejection would fail the test
		assert.throws(() => fs.ioctlSync<2, SleepyIoctls>(path, 2), { code: 'ENOTSUP' });
		await setImmediate();
	});
});

suite('Pipes', () => {
	test('have no position', async () => {
		const proc = make_process();
		await syscall(proc, 'pipe', 0);
		const [read, write] = new Int32Array(region_of(proc).buffer);
		assert.equal(await syscall(proc, 'lseek', read, 0, 1), -Errno.ESPIPE);
		assert.equal(await syscall(proc, 'read', read, 1, 0), -Errno.ESPIPE);
		assert.equal(await syscall(proc, 'write', write, new Uint8Array(1), 0), -Errno.ESPIPE);
	});

	test('move data and end', async () => {
		const proc = make_process();
		await syscall(proc, 'pipe', 0);
		const [read, write] = new Int32Array(region_of(proc).buffer);

		const reading = syscall(proc, 'read', read, 10, -1);
		assert.equal(await syscall(proc, 'write', write, new Uint8Array([1, 2]), -1), 2);
		assert.equal(await reading, 2);

		const ending = syscall(proc, 'read', read, 10, -1);
		await syscall(proc, 'close', write);
		assert.equal(await ending, 0);
	});

	test('EPIPE without a reader', async () => {
		const proc = make_process();
		await syscall(proc, 'pipe', 0);
		const [read, write] = new Int32Array(region_of(proc).buffer);
		await syscall(proc, 'close', read);
		assert.equal(await syscall(proc, 'write', write, new Uint8Array(1), -1), -Errno.EPIPE);
	});
});

suite('Named pipes', () => {
	const make_fifo = async (proc: Process, path: string): Promise<void> => {
		assert.equal(await syscall(proc, 'mknod', path, S_IFIFO | 0o666, 0), 0);
	};

	test('opening waits for the other end', async () => {
		const [reader, writer] = [make_process(), make_process()];
		await make_fifo(reader, '/fifo');
		assert.ok(fs.statSync('/fifo').isFIFO());

		let opened = false;
		const opening = syscall(reader, 'open', '/fifo', O_RDONLY, 0).finally(() => (opened = true));
		await setImmediate();
		assert.equal(opened, false);

		const output = await syscall(writer, 'open', '/fifo', O_WRONLY, 0);
		const input = await opening;
		assert.equal(await syscall(writer, 'write', output, encodeUTF8('hello'), -1), 5);
		assert.equal(await syscall(reader, 'read', input, 10, -1), 5);
		assert.equal(decodeUTF8(region_of(reader)), 'hello');

		await syscall(writer, 'close', output);
		assert.equal(await syscall(reader, 'read', input, 10, -1), 0);
	});

	test('a signal interrupts opening', async () => {
		const proc = make_process();
		await make_fifo(proc, '/interrupted');
		proc.catch_signal(Signal.USR1);
		const opening = syscall(proc, 'open', '/interrupted', O_RDONLY, 0);
		await setImmediate();
		proc.kill(Signal.USR1);
		assert.equal(await opening, -Errno.EINTR);
		assert.equal(await syscall(proc, 'open', '/interrupted', O_WRONLY | O_NONBLOCK, 0), -Errno.ENXIO);
	});

	test('without waiting', async () => {
		const proc = make_process();
		await make_fifo(proc, '/nonblocking');
		const input = await syscall(proc, 'open', '/nonblocking', O_RDONLY | O_NONBLOCK, 0);
		assert.equal(await syscall(proc, 'read', input, 1, -1), 0);
		const both = await syscall(proc, 'open', '/nonblocking', O_RDWR, 0);
		await syscall(proc, 'write', both, new Uint8Array(3), -1);
		assert.equal(await syscall(proc, 'read', input, 10, -1), 3);
		assert.equal(await syscall(proc, 'read', input, 10, -1), -Errno.EAGAIN);
	});
});

suite('Links to descriptors', () => {
	test('open the same pipe again', async () => {
		const proc = make_process();
		await syscall(proc, 'pipe', 0);
		const [read, write] = new Int32Array(region_of(proc).buffer);
		fs.symlinkSync('/proc/self/fd', '/descriptors');

		await syscall(proc, 'stat', `/descriptors/${read}`);
		const region = region_of(proc);
		assert.equal(new Stat(region.buffer, region.byteOffset).mode & S_IFMT, S_IFIFO);

		const again = await syscall(proc, 'open', `/descriptors/${read}`, O_RDONLY, 0);
		await syscall(proc, 'write', write, new Uint8Array(4), -1);
		await syscall(proc, 'close', write);
		assert.equal(await syscall(proc, 'read', again, 10, -1), 4);
		assert.equal(await syscall(proc, 'read', read, 10, -1), 0);
		assert.equal(await syscall(proc, 'open', '/descriptors/99', O_RDONLY, 0), -Errno.ENOENT);
	});
});

suite('Paths', () => {
	test('directories can be opened to read', async () => {
		const proc = make_process();
		fs.mkdirSync('/directory');
		fs.writeFileSync('/regular', '');
		const fd = await syscall(proc, 'open', '/directory', O_RDONLY, 0);
		assert.equal(await syscall(proc, 'read', fd, 1, -1), -Errno.EISDIR);
		assert.equal(await syscall(proc, 'open', '/directory', O_WRONLY, 0), -Errno.EISDIR);
		assert.equal(await syscall(proc, 'open', '/regular', O_RDONLY | O_DIRECTORY, 0), -Errno.ENOTDIR);
		assert.equal(await syscall(proc, 'fchdir', fd), 0);
		assert.equal(proc.cwd, '/directory');
	});

	test('symbolic links that are not followed', async () => {
		const proc = make_process();
		fs.mkdirSync('/target');
		fs.symlinkSync('/target', '/link');
		assert.equal(await syscall(proc, 'open', '/link', O_RDONLY | O_NOFOLLOW, 0), -Errno.ELOOP);

		const type_of = async (path: string): Promise<number> => {
			await syscall(proc, 'lstat', path);
			const region = region_of(proc);
			return new Stat(region.buffer, region.byteOffset).mode & S_IFMT;
		};
		assert.equal(await type_of('/link'), S_IFLNK);
		assert.equal(await type_of('/link/'), S_IFDIR);
	});

	test('renaming without replacing', async () => {
		const proc = make_process();
		fs.writeFileSync('/from', 'a');
		fs.writeFileSync('/to', 'b');
		assert.equal(await syscall(proc, 'rename', '/from', '/to', RenameFlag.NoReplace), -Errno.EEXIST);
		assert.equal(await syscall(proc, 'rename', '/from', '/to', RenameFlag.Exchange), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'rename', '/from', '/to'), 0);
		assert.equal(fs.readFileSync('/to', 'utf8'), 'a');
	});

	test('umask', async () => {
		const proc = make_process();
		assert.equal(await syscall(proc, 'umask', 0o27), 0o22);
		await syscall(proc, 'mkdir', '/masked', 0o777);
		assert.equal(fs.statSync('/masked').mode & 0o777, 0o750);
		assert.equal(await syscall(make_process({ parent: proc }), 'umask', 0), 0o27);
	});
});

suite('Metadata', () => {
	test('times', async () => {
		const proc = make_process();
		fs.writeFileSync('/times', '');
		fs.symlinkSync('/times', '/times_link');
		assert.equal(await syscall(proc, 'utimes', '/times_link', 1500, 2500), 0);
		assert.equal(await syscall(proc, 'utimes', '/times_link', undefined, 5000, true), 0);
		const { atimeMs, mtimeMs } = fs.statSync('/times');
		assert.deepEqual([atimeMs, mtimeMs], [1500, 2500]);
		assert.equal(fs.lstatSync('/times_link').mtimeMs, 5000);
	});

	test('device numbers are packed like on Linux', async () => {
		const proc = make_process();
		assert.equal(await syscall(proc, 'mknod', '/null', S_IFCHR | 0o666, 0x103), 0);
		assert.equal(fs.statSync('/null').rdev, toDev({ major: 1, minor: 3 }));
		await syscall(proc, 'stat', '/null');
		const region = region_of(proc);
		assert.equal(new Stat(region.buffer, region.byteOffset).rdev, 0x103);
		assert.deepEqual(decode_dev(encode_dev({ major: 259, minor: 70000 })), { major: 259, minor: 70000 });
	});

	test('only root can add to /dev', () => {
		assert.equal(fs.statSync('/dev').mode, S_IFDIR | 0o755);
	});

	test('fallocate', async () => {
		const proc = make_process();
		const fd = await syscall(proc, 'open', '/allocated', O_RDWR | O_CREAT, 0o644);
		await syscall(proc, 'write', fd, encodeUTF8('abcdef'), -1);
		assert.equal(await syscall(proc, 'fallocate', fd, 0, 0, 8), 0);
		assert.equal(await syscall(proc, 'fallocate', fd, FallocateFlag.KeepSize | FallocateFlag.PunchHole, 1, 2), 0);
		assert.equal(await syscall(proc, 'fallocate', fd, FallocateFlag.PunchHole, 1, 2), -Errno.ENOTSUP);
		assert.equal(fs.readFileSync('/allocated', 'utf8'), 'a\0\0def\0\0');
	});
});
