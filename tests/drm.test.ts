// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_RDWR } from '@zenfs/core/constants';
import type { IoctlContext } from '@zenfs/core/internal/ioctl';
import type { DrmFile, DrmIoctl } from '@zenfs/linux';
import {
	Device,
	dma_fence_context_alloc,
	DmaFence,
	DmaFenceChain,
	drm,
	drm_gem_handle_create,
	DrmDevice,
	DrmDriverFeature,
	DrmIoctlFlag,
	EPOLLIN,
	GemObject,
	Signal,
} from '@zenfs/linux';
import { ktime_get } from '@zenfs/linux/timer';
import { O_CLOEXEC } from '@zenfs/linux/uapi/abi';
import * as drm_uapi from '@zenfs/linux/uapi/drm';
import { _IO } from '@zenfs/linux/uapi/ioctl';
import { SyncFenceInfo, SyncFileCommand, SyncFileInfo, SyncMergeData } from '@zenfs/linux/uapi/sync_file';
import { Errno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { after, before, suite, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { boot } from './common.ts';
import { Program } from './guest/drm.ts';

const page = 4096;

/** `SEEK_END` */
const seek_end = 2;

const events: string[] = [];

class FakeObject extends GemObject {
	override mmap = (): (() => void) => () => void events.push('unmapped');

	protected override free(): void {
		super.free();
		events.push('freed');
	}
}

const card_ioctls: Record<number, DrmIoctl> = {
	[drm_uapi.IO(drm_uapi.COMMAND_BASE)]: { flags: DrmIoctlFlag.RenderAllow, run: () => 0 },
};

const driver = {
	name: 'fake',
	description: 'A fake card',
	major: 2,
	minor: 3,
	patchlevel: 4,
	features: DrmDriverFeature.Gem | DrmDriverFeature.Render | DrmDriverFeature.Syncobj | DrmDriverFeature.SyncobjTimeline,
	ioctls: card_ioctls,
	open: (file: DrmFile) => void files.push(file),
};

/** The files that are open, for doing what the ioctls of a driver would */
const files: DrmFile[] = [];

const parent = new Device({ name: 'fake-gpu' });
let card: DrmDevice;

const render = '/dev/dri/renderD128';
const primary = '/dev/dri/card0';

before(async () => {
	await boot();
	await drm.init();
	parent.register();
	card = new DrmDevice(driver, parent, undefined);
	card.register();
});

after(async () => {
	card.unplug();
	parent.unregister();
	await drm.dispose();
});

async function open(path: string = render): Promise<{ program: Program; fd: number; file: DrmFile }> {
	const program = new Program();
	const fd = await program.open(path);
	assert.ok(fd >= 0);
	return { program, fd, file: files.at(-1)! };
}

const new_fence = (): DmaFence => new DmaFence(dma_fence_context_alloc(), 1n, 'fake', 'test');

/** A time from now in nanoseconds, given in milliseconds */
const deadline = (delay: number): bigint => BigInt(Math.round((ktime_get() + delay) * 1e6));

suite('Nodes', () => {
	test('are in /dev and /sys', () => {
		assert.deepEqual(fs.readdirSync('/dev/dri').sort(), ['card0', 'renderD128']);
		assert.equal(fs.readFileSync('/sys/class/drm/renderD128/dev', 'utf8'), '226:128\n');
		assert.equal(fs.readFileSync('/sys/class/drm/card0/dev', 'utf8'), '226:0\n');
		assert.equal(fs.readFileSync('/sys/class/drm/version', 'utf8'), 'drm 1.1.0 20060810\n');
		assert.equal(fs.realpathSync('/sys/class/drm/card0'), '/sys/devices/fake-gpu/drm/card0');
		assert.match(fs.readFileSync('/sys/class/drm/card0/uevent', 'utf8'), /DEVTYPE=drm_minor\n(.*\n)*DEVNAME=dri\/card0/);
		assert.deepEqual([fs.statSync(render).mode & 0o777, fs.statSync(primary).mode & 0o777], [0o666, 0o600]);
	});

	test('have nothing to read', async () => {
		const { program, fd } = await open();
		assert.equal(await program.poll(fd, EPOLLIN, 10), 0);
	});

	test('of a card that was unplugged', async () => {
		const other = new DrmDevice(driver, parent, undefined);
		other.register();
		assert.deepEqual(
			other.minors.map(({ device }) => device.name),
			['renderD129', 'card1']
		);
		const { program, fd } = await open('/dev/dri/renderD129');
		other.unplug();
		assert.equal(fs.existsSync('/dev/dri/renderD129'), false);
		assert.equal((await program.try_ioctl(fd, drm_uapi.Ioctl.GetCap, drm_uapi.GetCapArgs)).result, -Errno.ENODEV);
		assert.equal((await program.try_ioctl(fd, drm_uapi.IO(0x9f), drm_uapi.GetCapArgs)).result, -Errno.ENODEV);
		assert.equal(await program.map(fd, page, 0n), -Errno.ENODEV);
	});
});

suite('Core ioctls', () => {
	test('numbers match Linux', () => {
		assert.equal(drm_uapi.Ioctl.GetCap, 0xc010640c);
		assert.equal(drm_uapi.Ioctl.GemClose, 0x40086409);
		assert.equal(drm_uapi.Ioctl.PrimeHandleToFd, 0xc00c642d);
		assert.equal(drm_uapi.Ioctl.SyncobjCreate, 0xc00864bf);
		assert.equal(drm_uapi.Ioctl.SyncobjHandleToFd, 0xc01864c1);
		assert.equal(drm_uapi.Ioctl.SyncobjWait, 0xc02864c3);
		assert.equal(drm_uapi.Ioctl.SyncobjTimelineWait, 0xc03064ca);
		assert.equal(drm_uapi.Ioctl.SyncobjTransfer, 0xc02064cc);
		assert.equal(drm_uapi.Ioctl.SyncobjQuery, 0xc01864cb);
	});

	test('VERSION', async () => {
		const { program, fd } = await open();
		const lengths = await program.ioctl(fd, drm_uapi.Ioctl.Version, drm_uapi.VersionArgs);
		assert.deepEqual([lengths.version_major, lengths.version_minor, lengths.version_patchlevel], [2, 3, 4]);
		assert.deepEqual([lengths.name_len, lengths.date_len, lengths.desc_len], [4, 1, 11]);

		const [name, desc] = [program.put(8), program.put(16)];
		const version = await program.ioctl(fd, drm_uapi.Ioctl.Version, drm_uapi.VersionArgs, { name, name_len: 2, desc, desc_len: 16 });
		assert.deepEqual([version.name_len, version.name, version.desc], [4, name, desc]);
		assert.equal(program.memory.read_string(name), 'fa');
		assert.equal(program.memory.read_string(desc), 'A fake card');
	});

	test('GET_UNIQUE and SET_VERSION', async () => {
		const { program, fd } = await open(primary);
		const get = (length: number, unique: number) => program.ioctl(fd, drm_uapi.Ioctl.GetUnique, drm_uapi.Unique, { unique_len: length, unique });
		assert.equal((await get(0, 0)).unique_len, 0);

		const newest = { drm_di_major: 1, drm_di_minor: 4, drm_dd_major: -1, drm_dd_minor: -1 };
		const version = await program.ioctl(fd, drm_uapi.Ioctl.SetVersion, drm_uapi.SetVersionArgs, newest);
		assert.deepEqual([version.drm_di_major, version.drm_di_minor, version.drm_dd_major, version.drm_dd_minor], [1, 4, 2, 3]);
		const bad = await program.try_ioctl(fd, drm_uapi.Ioctl.SetVersion, drm_uapi.SetVersionArgs, { ...newest, drm_di_minor: 5 });
		assert.equal(bad.result, -Errno.EINVAL);

		const address = program.put(16);
		assert.equal((await get(16, address)).unique_len, 8);
		assert.equal(program.memory.read_string(address), 'fake-gpu');

		const second = await program.open(primary);
		assert.equal((await program.try_ioctl(second, drm_uapi.Ioctl.SetVersion, drm_uapi.SetVersionArgs, newest)).result, -Errno.EACCES);
		await program.call('SYS_close', second);
		await program.call('SYS_close', fd);

		const next = await program.open(primary);
		assert.equal((await program.try_ioctl(next, drm_uapi.Ioctl.SetVersion, drm_uapi.SetVersionArgs, newest)).result, 0);
	});

	test('capabilities', async () => {
		const { program, fd } = await open();
		const get = async (capability: drm_uapi.Capability) => {
			const { result, value } = await program.try_ioctl(fd, drm_uapi.Ioctl.GetCap, drm_uapi.GetCapArgs, { capability: BigInt(capability) });
			return result || Number(value.value);
		};
		assert.equal(await get(drm_uapi.Capability.TimestampMonotonic), 1);
		assert.equal(await get(drm_uapi.Capability.Prime), 3);
		assert.equal(await get(drm_uapi.Capability.Syncobj), 1);
		assert.equal(await get(drm_uapi.Capability.SyncobjTimeline), 1);
		assert.equal(await get(drm_uapi.Capability.DumbBuffer), -Errno.ENOTSUP);

		const card_fd = await program.open(primary);
		const set = (on: number) => program.try_ioctl(on, drm_uapi.Ioctl.SetClientCap, drm_uapi.GetCapArgs, { capability: 3n, value: 1n });
		assert.equal((await set(fd)).result, -Errno.EACCES);
		assert.equal((await set(card_fd)).result, -Errno.ENOTSUP);
	});

	test('names of clients', async () => {
		const { program, fd, file } = await open();
		const set = async (name: string) => {
			const fields = { name: BigInt(program.put(encodeUTF8(name))), name_len: BigInt(name.length) };
			return (await program.try_ioctl(fd, drm_uapi.Ioctl.SetClientName, drm_uapi.SetClientNameArgs, fields)).result;
		};
		assert.equal(await set('mesa'), 0);
		assert.equal(file.client_name, 'mesa');
		assert.equal(await set('two words'), -Errno.EINVAL);
		assert.equal(await set('x'.repeat(65)), -Errno.EINVAL);
		assert.equal(await set(''), 0);
		assert.equal(file.client_name, undefined);
	});

	test('structures of other sizes', async () => {
		const { program, fd } = await open();
		const address = program.put(new BigUint64Array([BigInt(drm_uapi.Capability.Syncobj), 7n, 9n]));
		const words = (): number[] => Array.from(new BigUint64Array(program.memory.read(address, 24).buffer), Number);

		assert.equal(await program.call('SYS_ioctl', fd, drm_uapi.IOWR(0x0c, 24), address), 0);
		assert.deepEqual(words(), [drm_uapi.Capability.Syncobj, 1, 9]);
		program.memory.write(address + 8, new Uint8Array([7]));
		assert.equal(await program.call('SYS_ioctl', fd, drm_uapi.IOWR(0x0c, 8), address), 0);
		assert.deepEqual(words(), [drm_uapi.Capability.Syncobj, 7, 9]);
	});

	test('what there is not', async () => {
		const { program, fd } = await open();
		const card_fd = await program.open(primary);
		const run = (on: number, command: number) => program.call('SYS_ioctl', on, command, program.put(64));
		assert.equal(await run(fd, drm_uapi.IOWR(0xa0, 64)), -Errno.EACCES);
		assert.equal(await run(card_fd, drm_uapi.IOWR(0xa0, 64)), -Errno.ENOTSUP);
		assert.equal(await run(fd, drm_uapi.IO(0x9f)), -Errno.EINVAL);
		assert.equal(await run(fd, _IO('x', 1)), -Errno.ENOTTY);
		assert.equal(await program.call('SYS_ioctl', fd, drm_uapi.Ioctl.GetCap, 0), -Errno.EFAULT);
		assert.equal(await program.call('SYS_ioctl', fd, drm_uapi.Ioctl.GetCap, -8), -Errno.EFAULT);
	});

	test('can be made without a process', () => {
		const request = { capability: BigInt(drm_uapi.Capability.Syncobj), value: 0n };
		const answer = fs.ioctlSync<number, Record<number, (context: IoctlContext, request: object) => { value: bigint }>>(
			render,
			drm_uapi.Ioctl.GetCap,
			request
		);
		assert.equal(answer.value, 1n);
	});
});

suite('Memory', () => {
	test('handles are released with the file', async () => {
		const { program, fd, file } = await open();
		const object = new FakeObject(card, page);
		assert.deepEqual([drm_gem_handle_create(file, object), drm_gem_handle_create(file, object)], [1, 2]);
		object.unref();

		const close = (handle: number) => program.try_ioctl(fd, drm_uapi.Ioctl.GemClose, drm_uapi.GemCloseArgs, { handle });
		assert.equal((await close(1)).result, 0);
		assert.equal((await close(1)).result, -Errno.EINVAL);
		assert.equal(drm_gem_handle_create(file, object), 1);
		assert.deepEqual(events.splice(0), []);
		await program.call('SYS_close', fd);
		assert.deepEqual(events.splice(0), ['freed']);
	});

	test('mapping', async () => {
		const { program, fd, file } = await open();
		const object = new FakeObject(card, page + 1);
		const handle = drm_gem_handle_create(file, object);
		object.unref();
		const offset = BigInt(object.mmap_offset());
		assert.ok(offset >= 2n ** 32n);

		assert.equal(await program.map(fd, 3 * page, offset), -Errno.EINVAL);
		assert.equal(await program.map(fd, page, offset + BigInt(page)), -Errno.EINVAL);
		assert.equal(await program.map(fd, page, offset, 2), -Errno.EINVAL);
		assert.equal(await program.map(await program.open(render), page, offset), -Errno.EACCES);

		const address = await program.map(fd, 2 * page, offset);
		assert.ok(address > 0);
		await program.ioctl(fd, drm_uapi.Ioctl.GemClose, drm_uapi.GemCloseArgs, { handle });
		assert.deepEqual(events.splice(0), []);
		assert.equal(await program.call('SYS_munmap', address, 2 * page), 0);
		assert.deepEqual(events.splice(0), ['unmapped', 'freed']);
	});

	test('sharing by descriptor', async () => {
		const { program, fd, file } = await open();
		const object = new FakeObject(card, 3 * page);
		const handle = drm_gem_handle_create(file, object);
		object.unref();

		const shared = await program.ioctl(fd, drm_uapi.Ioctl.PrimeHandleToFd, drm_uapi.PrimeHandle, { handle, flags: O_CLOEXEC | O_RDWR });
		assert.ok(program.proc.close_on_exec.has(shared.fd));
		assert.equal(await program.call('SYS_lseek', shared.fd, 0, seek_end), 3 * page);
		const again = await program.ioctl(fd, drm_uapi.Ioctl.PrimeHandleToFd, drm_uapi.PrimeHandle, { handle });
		assert.ok(again.fd != shared.fd && !program.proc.close_on_exec.has(again.fd));

		const to_handle = (on: number, prime: number) => program.try_ioctl(on, drm_uapi.Ioctl.PrimeFdToHandle, drm_uapi.PrimeHandle, { fd: prime });
		assert.equal((await to_handle(fd, shared.fd)).value.handle, handle);
		assert.equal((await to_handle(fd, fd)).result, -Errno.EINVAL);
		assert.equal((await to_handle(fd, 99)).result, -Errno.EBADF);

		const other = await program.open(render);
		await program.call('SYS_close', fd);
		assert.deepEqual(events.splice(0), []);
		assert.equal((await to_handle(other, again.fd)).value.handle, 1);
		assert.equal(files.at(-1)!.objects.get(1), object);

		for (const each of [shared.fd, again.fd]) assert.equal(await program.call('SYS_close', each), 0);
		assert.equal(object.dma_buf, undefined);
		assert.deepEqual(events.splice(0), []);
		await program.call('SYS_close', other);
		assert.deepEqual(events.splice(0), ['freed']);
	});
});

suite('Sync objects', () => {
	const create = async ({ program, fd }: Awaited<ReturnType<typeof open>>, flags: number = 0): Promise<number> =>
		(await program.ioctl(fd, drm_uapi.Ioctl.SyncobjCreate, drm_uapi.SyncobjCreateArgs, { flags })).handle;

	function helpers({ program, fd }: Awaited<ReturnType<typeof open>>) {
		const array = (handles: number[]) => ({ handles: BigInt(program.put(new Uint32Array(handles))), count_handles: handles.length });
		const points_of = (points: number[]) => BigInt(program.put(new BigUint64Array(points.map(BigInt))));
		return {
			wait: (handles: number[], flags: number = 0, timeout_nsec: bigint = 0n) =>
				program.try_ioctl(fd, drm_uapi.Ioctl.SyncobjWait, drm_uapi.SyncobjWaitArgs, { ...array(handles), flags, timeout_nsec }),
			timeline_wait: (handles: number[], points: number[], flags: number = 0, timeout_nsec: bigint = 0n) =>
				program.try_ioctl(fd, drm_uapi.Ioctl.SyncobjTimelineWait, drm_uapi.SyncobjTimelineWaitArgs, {
					...array(handles),
					...{ points: points_of(points), flags, timeout_nsec },
				}),
			run: async (command: number, handles: number[]) => (await program.try_ioctl(fd, command, drm_uapi.SyncobjArray, array(handles))).result,
			timeline_signal: (handles: number[], points: number[]) =>
				program.ioctl(fd, drm_uapi.Ioctl.SyncobjTimelineSignal, drm_uapi.SyncobjTimelineArray, {
					...array(handles),
					points: points_of(points),
				}),
			async query(handle: number, flags: number = 0) {
				const points = points_of([99]);
				await program.ioctl(fd, drm_uapi.Ioctl.SyncobjQuery, drm_uapi.SyncobjTimelineArray, { ...array([handle]), points, flags });
				return Number(new BigUint64Array(program.memory.read(Number(points), 8).buffer)[0]);
			},
		};
	}

	test('creating and destroying', async () => {
		const opened = await open();
		const { program, fd } = opened;
		assert.deepEqual([await create(opened), await create(opened, 1)], [1, 2]);
		assert.equal((await program.try_ioctl(fd, drm_uapi.Ioctl.SyncobjCreate, drm_uapi.SyncobjCreateArgs, { flags: 2 })).result, -Errno.EINVAL);

		const destroy = async (handle: number, pad: number = 0) =>
			(await program.try_ioctl(fd, drm_uapi.Ioctl.SyncobjDestroy, drm_uapi.SyncobjDestroyArgs, { handle, pad })).result;
		assert.equal(await destroy(1, 1), -Errno.EINVAL);
		assert.equal(await destroy(1), 0);
		assert.equal(await destroy(1), -Errno.EINVAL);
		assert.equal(await create(opened), 1);
	});

	test('signaling and resetting', async () => {
		const opened = await open();
		const { wait, run } = helpers(opened);
		const [first, second] = [await create(opened), await create(opened, 1)];

		assert.equal((await wait([first])).result, -Errno.EINVAL);
		assert.equal((await wait([99])).result, -Errno.ENOENT);
		assert.equal((await wait([second], 1 << 7)).result, -Errno.EINVAL);
		assert.equal((await wait([])).result, 0);
		assert.equal((await wait([second])).result, 0);
		assert.equal(await run(drm_uapi.Ioctl.SyncobjSignal, [first]), 0);
		const both = await wait([first, second], drm_uapi.SyncobjWaitFlag.WaitAll);
		assert.deepEqual([both.result, both.value.first_signaled], [0, 0]);
		assert.equal(await run(drm_uapi.Ioctl.SyncobjReset, [first, second]), 0);
		assert.equal(await run(drm_uapi.Ioctl.SyncobjReset, []), -Errno.EINVAL);
		assert.equal((await wait([second])).result, -Errno.EINVAL);
	});

	test('waiting', async () => {
		const opened = await open();
		const { wait } = helpers(opened);
		const handles = [await create(opened), await create(opened)];
		const fences = handles.map(handle => (opened.file.syncobjs.get(handle)!.fence = new_fence()));

		assert.equal((await wait(handles)).result, -Errno.ETIME);
		const start = Date.now();
		assert.equal((await wait(handles, 0, deadline(30))).result, -Errno.ETIME);
		assert.ok(Date.now() - start >= 25);

		const any = wait(handles, 0, 2n ** 63n - 1n);
		const all = wait(handles, drm_uapi.SyncobjWaitFlag.WaitAll, 2n ** 63n - 1n);
		await setTimeout(5);
		fences[1].signal();
		const { result, value } = await any;
		assert.deepEqual([result, value.first_signaled], [0, 1]);
		fences[0].signal();
		assert.equal((await all).result, 0);
	});

	test('waiting for something to be submitted', async () => {
		const opened = await open();
		const { wait } = helpers(opened);
		const handle = await create(opened);
		const waiting = wait([handle], drm_uapi.SyncobjWaitFlag.WaitForSubmit, deadline(5000));
		await setTimeout(5);
		const fence = (opened.file.syncobjs.get(handle)!.fence = new_fence());
		// The wait is for the first fence, whatever happens to the object
		opened.file.syncobjs.get(handle)!.fence = undefined;
		fence.signal();
		assert.equal((await waiting).result, 0);
	});

	test('waiting is interrupted by signals', async () => {
		const opened = await open();
		const { wait } = helpers(opened);
		const handle = await create(opened);
		opened.program.proc.catch_signal(Signal.USR1);
		const waiting = wait([handle], drm_uapi.SyncobjWaitFlag.WaitForSubmit, deadline(5000));
		await setTimeout(5);
		opened.program.proc.kill(Signal.USR1);
		assert.equal((await waiting).result, -Errno.EINTR);
	});

	test('timelines', async () => {
		const opened = await open();
		const { timeline_wait, timeline_signal, query, wait } = helpers(opened);
		const handle = await create(opened);
		const syncobj = opened.file.syncobjs.get(handle)!;

		assert.equal(await query(handle), 0);
		await timeline_signal([handle], [5]);
		assert.equal(await query(handle), 5);

		const [first, second] = [new_fence(), new_fence()];
		syncobj.add_point(first, 7n);
		syncobj.add_point(second, 9n);
		assert.deepEqual([await query(handle), await query(handle, drm_uapi.SyncobjQueryFlag.LastSubmitted)], [5, 9]);

		assert.equal((await timeline_wait([handle], [5])).result, 0);
		assert.equal((await timeline_wait([handle], [6])).result, -Errno.ETIME);
		assert.equal((await timeline_wait([handle], [8], drm_uapi.SyncobjWaitFlag.WaitAvailable)).result, 0);
		assert.equal((await timeline_wait([handle], [10])).result, -Errno.EINVAL);

		second.signal();
		assert.equal(await query(handle), 5);
		const waiting = timeline_wait([handle], [8], 0, deadline(5000));
		const available = timeline_wait([handle], [12], drm_uapi.SyncobjWaitFlag.WaitForSubmit, deadline(5000));
		await setTimeout(5);
		first.signal();
		assert.equal((await waiting).result, 0);
		assert.equal(await query(handle), 9);
		assert.equal((await wait([handle])).result, 0);
		await timeline_signal([handle], [12]);
		assert.equal((await available).result, 0);
	});

	test('transfers', async () => {
		const opened = await open();
		const { program, fd } = opened;
		const { query, timeline_signal, wait } = helpers(opened);
		const [timeline, binary] = [await create(opened), await create(opened)];
		await timeline_signal([timeline], [3]);

		const transfer = async (fields: object) =>
			(await program.try_ioctl(fd, drm_uapi.Ioctl.SyncobjTransfer, drm_uapi.SyncobjTransferArgs, fields)).result;
		assert.equal(await transfer({ src_handle: timeline, src_point: 4n, dst_handle: binary }), -Errno.EINVAL);
		assert.equal(await transfer({ src_handle: timeline, src_point: 3n, dst_handle: binary }), 0);
		assert.equal((await wait([binary])).result, 0);
		assert.equal(await transfer({ src_handle: binary, dst_handle: timeline, dst_point: 8n }), 0);
		assert.equal(await query(timeline), 8);
		assert.equal(await transfer({ src_handle: 99, dst_handle: timeline }), -Errno.ENOENT);
	});

	test('sharing by descriptor', async () => {
		const opened = await open();
		const { program, fd, file } = opened;
		const handle = await create(opened);
		const { fd: shared } = await program.ioctl(fd, drm_uapi.Ioctl.SyncobjHandleToFd, drm_uapi.SyncobjHandle, { handle });
		const imported = await program.ioctl(fd, drm_uapi.Ioctl.SyncobjFdToHandle, drm_uapi.SyncobjHandle, { fd: shared });
		assert.equal(imported.handle, 2);
		assert.equal(file.syncobjs.get(2), file.syncobjs.get(1));
		const bad = await program.try_ioctl(fd, drm_uapi.Ioctl.SyncobjFdToHandle, drm_uapi.SyncobjHandle, { fd });
		assert.equal(bad.result, -Errno.EINVAL);
	});

	test('fences as descriptors', async () => {
		const opened = await open();
		const { program, fd, file } = opened;
		const handle = await create(opened);
		const flags = drm_uapi.SyncobjHandleFlag.SyncFile;
		const nothing = await program.try_ioctl(fd, drm_uapi.Ioctl.SyncobjHandleToFd, drm_uapi.SyncobjHandle, { handle, flags });
		assert.equal(nothing.result, -Errno.EINVAL);

		const [first, second] = [new_fence(), new_fence()];
		const export_fence = async (fence: DmaFence) => {
			file.syncobjs.get(handle)!.fence = fence;
			return (await program.ioctl(fd, drm_uapi.Ioctl.SyncobjHandleToFd, drm_uapi.SyncobjHandle, { handle, flags })).fd;
		};
		const [first_fd, second_fd] = [await export_fence(first), await export_fence(second)];
		const { fence: merged } = await program.ioctl(first_fd, SyncFileCommand.Merge, SyncMergeData, { name: 'both', fd2: second_fd });

		assert.equal(await program.poll(merged, EPOLLIN, 0), 0);
		const polling = program.poll(merged, EPOLLIN, 5000);
		first.signal();
		second.signal(Errno.EIO);
		assert.equal(await polling, 1);

		const { num_fences } = await program.ioctl(merged, SyncFileCommand.FileInfo, SyncFileInfo);
		assert.equal(num_fences, 2);
		const address = program.put(2 * SyncFenceInfo.size);
		const info = await program.ioctl(merged, SyncFileCommand.FileInfo, SyncFileInfo, { num_fences, sync_fence_info: BigInt(address) });
		assert.deepEqual([info.name, info.status], ['both', -Errno.EIO]);
		const each = [0, 1].map(i => program.memory.struct(SyncFenceInfo, address + i * SyncFenceInfo.size));
		assert.deepEqual(
			each.map(({ status, driver_name, obj_name }) => [status, driver_name, obj_name]),
			[
				[1, 'fake', 'test'],
				[-Errno.EIO, 'fake', 'test'],
			]
		);

		const other = await create(opened);
		await program.ioctl(fd, drm_uapi.Ioctl.SyncobjFdToHandle, drm_uapi.SyncobjHandle, { handle: other, fd: merged, flags });
		assert.ok(file.syncobjs.get(other)!.fence!.signaled);
		assert.equal(fs.readlinkSync(`/proc/${program.proc.pid}/fd/${merged}`), 'anon_inode:sync_file');
	});

	test('points that are out of order', () => {
		const first = new DmaFenceChain(undefined, new_fence(), 5n);
		const second = new DmaFenceChain(first, new_fence(), 3n);
		assert.equal(second.seqno, 5n);
		assert.notEqual(second.context, first.context);
		assert.equal([...second.unwrap()].length, 2);
	});
});
