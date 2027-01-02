// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_DIRECTORY, O_RDONLY, O_RDWR } from '@zenfs/core/constants';
import type { DeviceMapping } from '@zenfs/linux';
import { execve, Signal, spawn, unix } from '@zenfs/linux';
import { AT_FDCWD, MapFlag, MremapFlag, read_dirents } from '@zenfs/linux/uapi/abi';
import { Errno, withErrno } from 'kerium';
import assert from 'node:assert/strict';
import { before, suite, test } from 'node:test';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import { boot, make_process, register_device, syscall } from './common.ts';
import type { Call } from './guest/wasm.ts';
import { assemble, read_program, run_program, start_program } from './guest/wasm.ts';

before(boot);

const wasm_page = 65536;
const page = 4096;

/** Where the results of the calls end, at most */
const scratch = 256;

/** The first descriptor that isn't a standard one */
const opened = 3;

/** Text in memory at an address, with a NUL after it */
function memory_with(texts: Record<number, string>): Uint8Array {
	const data = new Uint8Array(1024);
	for (const [address, text] of Object.entries(texts)) data.set(encodeUTF8(text), Number(address));
	return data;
}

async function run(calls: Call[], data: Uint8Array = new Uint8Array()): Promise<{ results: number[]; memory: Uint8Array }> {
	const memory = await run_program(assemble(calls, data, 1024));
	return { results: Array.from(new BigInt64Array(memory.buffer, 0, calls.length), Number), memory };
}

const map = (length: number, flags: number, fd: number = -1, offset: number = 0): Call => ({
	name: 'SYS_mmap',
	args: [0, length, 3, flags, fd, BigInt(offset)],
});
const anonymous = MapFlag.Private | MapFlag.Anonymous;

suite('Running', () => {
	test('arguments and environment', async () => {
		fs.mkdirSync('/tmp', { recursive: true });
		const calls = [
			{ name: '__cl_get_argc', args: [] },
			{ name: '__cl_get_argv_len', args: [1] },
			{ name: '__cl_copy_argv', args: [scratch, 1] },
			{ name: '__get_init_envfile', args: [scratch + 32, 100] },
			{ name: 'SYS_open', args: [scratch + 32, O_RDONLY, 0] },
			{ name: 'SYS_read', args: [opened, scratch + 200, 100] },
		];
		const memory = await run_program(assemble(calls, new Uint8Array(), 1024), { argv: ['program', 'é!'], env: { HOME: '/root', TERM: 'dumb' } });
		const results = new Int32Array(memory.buffer, 0, 12);
		assert.deepEqual([results[0], results[2], results[4], results[6]], [2, 3, 0, 1]);
		assert.equal(decodeUTF8(memory.subarray(scratch, scratch + 4)), 'é!\0');
		assert.equal(decodeUTF8(memory.subarray(scratch + 200, scratch + 200 + results[10])), 'HOME=/root\nTERM=dumb\n');
	});

	test('a mount can be used before it is anywhere', async () => {
		fs.mkdirSync('/mounted');
		const { results } = await run(
			[
				{ name: 'SYS_fsopen', args: [512, 0] },
				{ name: 'SYS_fsconfig', args: [opened, 1, 520, 528, 0] },
				{ name: 'SYS_fsconfig', args: [opened, 6, 0, 0, 0] },
				{ name: 'SYS_fsmount', args: [opened, 0, 0] },
				{ name: 'SYS_mkdirat', args: [opened + 1, 536, 0o755] },
				{ name: 'SYS_renameat', args: [opened + 1, 536, opened + 1, 544] },
				{ name: 'SYS_renameat', args: [opened + 1, 544, AT_FDCWD, 536] },
				{ name: 'SYS_move_mount', args: [opened + 1, 0, AT_FDCWD, 552, 4] },
				{ name: 'SYS_mkdirat', args: [opened + 1, 536, 0o755] },
				{ name: 'SYS_mount_setattr', args: [opened + 1, 600, 0x1000, 608, 32] },
				{ name: 'SYS_mount_setattr', args: [opened + 1, 600, 0x1000, 608, 24] },
				{ name: 'SYS_mkdirat', args: [opened + 1, 512, 0o755] },
			],
			memory_with({ 512: 'tmpfs', 520: 'size', 528: '64k', 536: 'first', 544: 'second', 552: '/mounted', 608: '\x01' })
		);
		assert.deepEqual(results, [opened, 0, 0, opened + 1, 0, 0, -Errno.EXDEV, 0, 0, 0, -Errno.EINVAL, -Errno.EROFS]);
		assert.deepEqual(fs.readdirSync('/mounted').sort(), ['first', 'second']);
	});

	test('which mount a file is on', async () => {
		fs.mkdirSync('/other');
		await syscall(make_process(), 'mount', 'other', '/other', 'tmpfs', 0, '');
		const [request, path, status, list] = [900, 960, 128, 2048];
		const { results, memory } = await run(
			[
				{ name: 'SYS_statx', args: [AT_FDCWD, path, 0, 0x4000, status] },
				{ name: 'SYS_open', args: [path, O_RDONLY, 0] },
				{ name: 'SYS_statmount', args: [request, status + 256, 1000, 1] },
				{ name: 'SYS_listmount', args: [request + 100, list, 100, 0] },
				{ name: 'SYS_statmount', args: [request + 132, status, 1000, 0] },
			],
			memory_with({ [request]: '\x20\0\0\0\x03\0\0\0'.padEnd(16, '\0') + '\x02', [path]: '/other', [request + 100]: '\x18' })
		);
		assert.deepEqual(results.slice(0, 3), [0, opened, 0]);
		// No mount has the id 0, and the size of the structure can't be 0 either
		assert.deepEqual(results.slice(3), [-Errno.EINVAL, -Errno.EINVAL]);
		const view = new DataView(memory.buffer, memory.byteOffset);
		assert.equal(view.getUint32(status, true) & 0x5000, 0x4000);
		assert.equal(view.getBigUint64(status + 8, true), 0x2000n);
		assert.equal(view.getBigUint64(status + 0x90, true), view.getBigUint64(status + 256 + 40, true));
	});

	test('exit codes', async () => {
		const { proc } = await start_program(assemble([{ name: 'SYS_exit_group', args: [7] }], new Uint8Array(), 0));
		assert.equal(await proc.exited, 7);
	});

	test('modules that are not programs', async () => {
		const other = assemble([], new Uint8Array(), 0);
		// The name of the module that the first import is from
		other[encodeUTF8('wali').byteLength + other.indexOf(encodeUTF8('w')[0]) - 1]++;

		for (const program of [other, Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0), Uint8Array.of(0, 0x61, 0x73, 0x6d, 9)]) {
			fs.writeFileSync('/bin/broken', program, { mode: 0o755 });
			const proc = make_process();
			const { thread } = proc;
			await assert.rejects(execve(proc, '/bin/broken'), { code: 'ENOEXEC' });
			assert.equal(proc.thread, thread);
			await assert.rejects(spawn(proc, '/bin/broken'), { code: 'ENOEXEC' });
			assert.equal(proc.children.size, 0);
		}
	});

	test('faults', async () => {
		const { proc } = await start_program(assemble([], new Uint8Array(), 0, false));
		assert.equal(await proc.exited, 128 + Signal.SEGV);
		assert.equal(proc.killed_by, Signal.SEGV);
	});

	test('a program that replaces another', async () => {
		const { proc } = await start_program(assemble([{ name: 'SYS_poll', args: [0, 0, -1] }], new Uint8Array(), 0));
		fs.writeFileSync('/bin/next', assemble([{ name: 'SYS_exit_group', args: [3] }], new Uint8Array(), 0), { mode: 0o755 });
		await execve(proc, '/bin/next');
		assert.equal(await proc.exited, 3);
	});
});

suite('Syscalls', () => {
	test('bad pointers and missing syscalls', async () => {
		const { results } = await run([
			{ name: 'SYS_open', args: [0, 0, 0] },
			{ name: 'SYS_write', args: [1, wasm_page - 1, 2] },
			{ name: 'SYS_uname', args: [-1] },
			{ name: 'SYS_nonsense', args: [1, 2n] },
		]);
		assert.deepEqual(results, [-Errno.EFAULT, -Errno.EFAULT, -Errno.EFAULT, -Errno.ENOSYS]);
	});

	test('reading a directory', async () => {
		fs.mkdirSync('/listed', { recursive: true });
		for (const name of ['one', 'two', 'three']) fs.writeFileSync('/listed/' + name, name);

		const { results, memory } = await run(
			[
				{ name: 'SYS_open', args: [scratch, O_DIRECTORY, 0] },
				{ name: 'SYS_getdents64', args: [opened, 512, 8] },
				{ name: 'SYS_getdents64', args: [opened, 512, 60] },
				{ name: 'SYS_getdents64', args: [opened, 600, 400] },
				{ name: 'SYS_getdents64', args: [opened, 512, 8] },
			],
			memory_with({ [scratch]: '/listed' })
		);

		assert.deepEqual([results[0], results[1], results[4]], [opened, -Errno.EINVAL, 0]);
		const parts = [memory.subarray(512, 512 + results[2]), memory.subarray(600, 600 + results[3])].map(part => read_dirents(part));
		assert.ok(parts.every(entries => entries.length));
		assert.deepEqual(
			parts
				.flat()
				.map(({ name }) => name)
				.sort(),
			['one', 'three', 'two']
		);
	});

	test('waiting for events', async () => {
		const setting = new Uint8Array(new BigInt64Array([0n, 0n, 0n, 1_000_000n]).buffer);
		const event = Uint8Array.of(1, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8);
		const data = new Uint8Array(1024);
		data.set(setting, scratch);
		data.set(event, scratch + 32);

		const { results, memory } = await run(
			[
				{ name: 'SYS_timerfd_create', args: [1, 0] },
				{ name: 'SYS_timerfd_settime', args: [opened, 0, scratch, 0] },
				{ name: 'SYS_epoll_create1', args: [0] },
				{ name: 'SYS_epoll_ctl', args: [opened + 1, 1, opened, scratch + 32] },
				{ name: 'SYS_epoll_pwait', args: [opened + 1, 512, 4, -1, 0, 8] },
				{ name: 'SYS_read', args: [opened, 600, 8] },
				{ name: 'SYS_timerfd_gettime', args: [opened, 512 + 32] },
			],
			data
		);

		assert.deepEqual(results, [opened, 0, opened + 1, 0, 1, 8, 0]);
		assert.deepEqual(memory.slice(512, 512 + 12), event);
		assert.equal(memory[600], 1);
		assert.ok(memory.subarray(544, 544 + 32).every(byte => !byte));
	});

	test('paths relative to a directory', async () => {
		fs.mkdirSync('/relative/inner', { recursive: true });
		fs.writeFileSync('/relative/inner/file', 'two');

		const { results, memory } = await run(
			[
				{ name: 'SYS_open', args: [scratch, O_DIRECTORY, 0] },
				{ name: 'SYS_openat', args: [opened, scratch + 32, O_RDONLY, 0] },
				{ name: 'SYS_read', args: [opened + 1, scratch + 64, 16] },
				{ name: 'SYS_openat', args: [99, scratch + 32, O_RDONLY, 0] },
			],
			memory_with({ [scratch]: '/relative', [scratch + 32]: 'inner/file' })
		);

		assert.deepEqual(results, [opened, opened + 1, 3, -Errno.EBADF]);
		assert.equal(decodeUTF8(memory.subarray(scratch + 64, scratch + 67)), 'two');
	});

	test('receiving without asking who sent it', async () => {
		await unix.init();
		const [text, header, vector, received] = [512, 600, 768, 800];
		const { results, memory } = await run(
			[
				{ name: 'SYS_socketpair', args: [1, 2, 0, 700] },
				{ name: 'SYS_write', args: [opened, text, 5] },
				{ name: 'SYS_recvmsg', args: [opened + 1, header, 0] },
			],
			memory_with({ [text]: 'hello', [header]: '\0\0\0\0\x07\0\0\0\0\x03\0\0\x01', [vector]: '\x20\x03\0\0\x10' })
		);
		assert.deepEqual(results, [0, 5, 5]);
		assert.equal(decodeUTF8(memory.subarray(received, received + 5)), 'hello');
		assert.equal(new DataView(memory.buffer, memory.byteOffset).getInt32(header + 4, true), 7);
	});

	test('vectors at an offset', async () => {
		const [path, vector, text, received] = [512, 600, 700, 800];
		const data = memory_with({ [path]: '/vectors', [text]: 'abcdef' });
		new Uint32Array(data.buffer, vector, 8).set([text, 2, text + 2, 4, received, 3, received + 10, 10]);
		const { results, memory } = await run(
			[
				{ name: 'SYS_open', args: [path, 0o102, 0o644] },
				{ name: 'SYS_pwritev', args: [opened, vector, 2, 2n, 0n] },
				{ name: 'SYS_preadv', args: [opened, vector + 16, 2, 3n, 0n] },
				{ name: 'SYS_lseek', args: [opened, 0n, 1] },
				{ name: 'SYS_preadv', args: [opened, vector, 2, -1n, 0n] },
				{ name: 'SYS_pwritev', args: [99, vector, 2, -1n, 0n] },
				{ name: 'SYS_pipe', args: [900] },
				{ name: 'SYS_preadv', args: [opened + 1, vector, 2, 0n, 0n] },
				{ name: 'SYS_pwritev', args: [opened + 2, vector, 2, 0n, 0n] },
			],
			data
		);
		assert.deepEqual(results, [opened, 6, 5, 0, -Errno.EINVAL, -Errno.EBADF, 0, -Errno.ESPIPE, -Errno.ESPIPE]);
		assert.equal(fs.readFileSync('/vectors', 'utf8'), '\0\0abcdef');
		assert.equal(decodeUTF8(memory.subarray(received, received + 3)), 'bcd');
		assert.equal(decodeUTF8(memory.subarray(received + 10, received + 12)), 'ef');
	});

	test('sending a file', async () => {
		const contents = new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251);
		fs.writeFileSync('/sent', contents);
		const [from, to, offset, received] = [512, 530, 600, 800];
		const { results, memory } = await run(
			[
				{ name: 'SYS_open', args: [from, O_RDONLY, 0] },
				{ name: 'SYS_open', args: [to, 0o102, 0o644] },
				{ name: 'SYS_sendfile', args: [opened + 1, opened, 0, 0x7fffffff] },
				{ name: 'SYS_sendfile', args: [opened + 1, opened, 0, 10] },
				{ name: 'SYS_lseek', args: [opened, 0n, 1] },
				{ name: 'SYS_pipe', args: [900] },
				{ name: 'SYS_sendfile', args: [opened + 3, opened, offset, 4] },
				{ name: 'SYS_read', args: [opened + 2, received, 10] },
				{ name: 'SYS_sendfile', args: [opened + 1, opened + 2, 0, 4] },
				{ name: 'SYS_sendfile', args: [opened + 1, opened + 2, offset, 4] },
				{ name: 'SYS_sendfile', args: [opened, opened + 1, 0, 4] },
				{ name: 'SYS_open', args: [to, 0o2001, 0] },
				{ name: 'SYS_sendfile', args: [opened + 4, opened, 0, 4] },
				{ name: 'SYS_sendfile', args: [opened + 1, opened + 4, 0, 4] },
			],
			memory_with({ [from]: '/sent', [to]: '/sent_copy', [offset]: '\x05' })
		);
		assert.deepEqual(results, [
			...[opened, opened + 1, contents.length, 0, contents.length, 0, 4, 4],
			...[-Errno.EINVAL, -Errno.ESPIPE, -Errno.EBADF, opened + 4, -Errno.EINVAL, -Errno.EBADF],
		]);
		assert.deepEqual(new Uint8Array(fs.readFileSync('/sent_copy')), contents);
		assert.deepEqual([...memory.subarray(received, received + 4)], [5, 6, 7, 8]);
		assert.equal(memory[offset], 9);
	});

	test('interrupting', async () => {
		const data = new Uint8Array(1024);
		new Uint32Array(data.buffer)[scratch / 4] = 5; // the handler of a struct k_sigaction
		new BigInt64Array(data.buffer)[(scratch + 64 + 24) / 8] = 20_000n; // it_value.tv_usec of a struct itimerval
		data.fill(0xff, 512, 544);

		const { results, memory } = await run(
			[
				{ name: 'SYS_rt_sigaction', args: [Signal.ALRM, scratch, 0, 8] },
				{ name: 'SYS_rt_sigaction', args: [Signal.ALRM, 0, 512, 8] },
				{ name: 'SYS_setitimer', args: [0, scratch + 64, 0] },
				{ name: 'SYS_poll', args: [0, 0, -1] },
			],
			data
		);
		assert.deepEqual(results, [0, 0, 0, -Errno.EINTR]);
		assert.deepEqual([...memory.subarray(512, 544)], [5, ...new Uint8Array(23), ...new Uint8Array(8).fill(0xff)]);
	});

	test('clocks', async () => {
		const start = Date.now();
		const { results, memory } = await run([
			{ name: 'SYS_clock_gettime', args: [0, scratch] },
			{ name: 'SYS_clock_gettime', args: [1, scratch + 16] },
			{ name: 'SYS_clock_gettime', args: [99, scratch] },
		]);
		assert.deepEqual(results, [0, 0, -Errno.EINVAL]);
		const [seconds, nanoseconds] = new BigInt64Array(memory.buffer, scratch, 2);
		const time = Number(seconds) * 1000 + Number(nanoseconds) / 1e6;
		assert.ok(time >= start && time <= Date.now());
	});
});

suite('File handles', () => {
	const [small, large, mount] = [600, 640, 800];

	/** Name a file, and then open it with what that gives */
	async function reopen(path: string, directory: string): Promise<{ results: number[]; memory: Uint8Array }> {
		const data = memory_with({ [scratch]: path, [scratch + 100]: directory });
		new DataView(data.buffer).setUint32(large, 128, true);
		return await run(
			[
				{ name: 'SYS_name_to_handle_at', args: [AT_FDCWD, scratch, small, mount, 0] },
				{ name: 'SYS_name_to_handle_at', args: [AT_FDCWD, scratch, large, mount, 0] },
				{ name: 'SYS_open', args: [scratch + 100, O_RDONLY, 0] },
				{ name: 'SYS_open_by_handle_at', args: [opened, large, O_RDONLY] },
				{ name: 'SYS_open_by_handle_at', args: [opened, small, O_RDONLY] },
				{ name: 'SYS_read', args: [opened + 1, scratch + 200, 5] },
			],
			data
		);
	}

	test('find a file again', async () => {
		fs.mkdirSync('/handles');
		fs.writeFileSync('/handles/file', 'hello');
		const { results, memory } = await reopen('/handles/file', '/');
		assert.deepEqual(results, [-Errno.EOVERFLOW, 0, opened, opened + 1, -Errno.ESTALE, 5]);
		assert.equal(decodeUTF8(memory.slice(scratch + 200, scratch + 205)), 'hello');

		const view = new DataView(memory.buffer);
		assert.deepEqual([view.getUint32(small, true), view.getUint32(small + 4, true)], [12, 0xff]);
		assert.deepEqual([view.getUint32(large, true), view.getUint32(large + 4, true)], [12, 1]);
	});

	test('find a cgroup by its number', async () => {
		const proc = make_process();
		await syscall(proc, 'mkdir', '/groups', 0o755);
		await syscall(proc, 'mount', '', '/groups', 'cgroup2', 0, '');
		await syscall(proc, 'mkdir', '/groups/named', 0o755);
		const { results, memory } = await reopen('/groups/named', '/groups');
		assert.deepEqual(results.slice(0, 4), [-Errno.EOVERFLOW, 0, opened, opened + 1]);
		assert.equal(new DataView(memory.buffer).getBigUint64(large + 8, true), fs.statSync('/groups/named', { bigint: true }).ino);
	});

	test('are not there for files that are made up', async () => {
		const { results } = await reopen('/proc/version', '/proc');
		assert.deepEqual(results.slice(0, 2), [-Errno.ENOTSUP, -Errno.ENOTSUP]);
	});
});

suite('Processes', () => {
	/** Run part of `guest/process.c` @returns what it printed */
	async function run_part(name: string): Promise<string[]> {
		const output = await run_program(await read_program('process'), { argv: ['program', name] });
		return decodeUTF8(output).trim().split('\n');
	}

	test('fork', async () => {
		assert.deepEqual(await run_part('fork'), [
			...['child is a child 1', 'child counter 11', 'child local 3'],
			...['same pid 1', 'status 1792', 'parent counter 101', 'parent local 3', 'no children -10'],
		]);
	});

	test('clone', async () => {
		const proc = make_process();
		await syscall(proc, 'mkdir', '/cgroup', 0o755);
		assert.equal(await syscall(proc, 'mount', '', '/cgroup', 'cgroup2', 0, ''), 0);
		assert.deepEqual(await run_part('clone'), [
			...['thread -22', 'small -22', 'child has its id 1', 'status 256', 'parent has it too 1', 'descriptor 3'],
			...['not found -10', 'found 1', 'waited 1', 'vfork waited 1', 'vfork status 768', '0::/cloned', 'done 0'],
		]);
	});

	test('execve', async () => {
		assert.deepEqual(await run_part('exec'), ['missing -2', 'status 2304']);
	});

	test('signals', async () => {
		assert.deepEqual(await run_part('signals'), [
			...['read -4', 'byte 0', 'handled 10'],
			...['read 1', 'byte 121', 'handled 10'],
			...['blocked 0', 'pending 1', 'suspend -4', 'suspended 1', 'mask is back 1', 'unblocked 2', 'ignored 2'],
		]);
	});

	test('setjmp and longjmp', async () => {
		assert.deepEqual(await run_part('jumps'), [
			...['jumped 0', 'jumped 1', 'jumped 2', 'jumped 3', 'times 4', 'copied 1'],
			...['out of a handler 10', 'mask 0', 'jumped in a child 1', 'status 1024'],
		]);
	});

	test('stopping and continuing', async () => {
		assert.deepEqual(await run_part('stop'), ['stopped 4991', 'continued 65535', 'exited 1280', 'told 1']);
	});

	test('sharing memory', async () => {
		assert.deepEqual(await run_part('memory'), [
			...['read what was mapped 97', 'mapped what was written 1', 'cut off 0'],
			...['parent sees 2', 'parent sees the file 100', 'child sees 3', 'child sees the file 101', 'after the child 102'],
			...['synced 0', 'read only -13', 'mapped twice 101', 'both 103', 'unmapped 104'],
		]);
		const contents = fs.readFileSync('/shared');
		assert.deepEqual([contents.length, contents[50], contents[60], contents[4095]], [6000, 103, 104, 98]);
	});

	test('shared libraries', async () => {
		fs.mkdirSync('/lib', { recursive: true });
		fs.writeFileSync('/lib/linker', await read_program('linker'), { mode: 0o755 });

		const { proc, output } = await start_program(await read_program('library'));
		assert.equal(await proc.exited, 41);
		assert.deepEqual(decodeUTF8(new Uint8Array(output)).trim().split('\n'), [
			...['invalid -8', 'wrong count -8', 'loaded 2'],
			...['child 83', 'returned 41', 'shared 42', 'returned 41', 'shared 42'],
		]);

		const alone = await start_program(await read_program('linker'));
		assert.equal(await alone.proc.exited, 1);
		assert.equal(decodeUTF8(new Uint8Array(alone.output)), 'no program -1\n');
	});

	test('a missing dynamic linker', async () => {
		fs.rmSync('/lib/linker', { force: true });
		await assert.rejects(start_program(await read_program('library')), { code: 'ENOENT' });
	});

	test('fork in a program without Asyncify', async () => {
		const { results } = await run([{ name: 'SYS_fork', args: [] }]);
		assert.deepEqual(results, [-Errno.ENOSYS]);
	});
});

suite('Memory', () => {
	test('anonymous', async () => {
		const { results } = await run([
			map(page + 1, anonymous),
			map(page, anonymous),
			{ name: 'SYS_mremap', args: [wasm_page, 2 * page, page, 0] },
			{ name: 'SYS_mremap', args: [wasm_page, page, 3 * page, 0] },
			{ name: 'SYS_mremap', args: [wasm_page, page, 3 * page, MremapFlag.MayMove] },
			{ name: 'SYS_munmap', args: [wasm_page + 3 * page, 3 * page] },
			{ name: 'SYS_munmap', args: [wasm_page + 3 * page, 3 * page] },
			{ name: 'SYS_munmap', args: [0, page] },
			map(0, anonymous),
			map(page, anonymous | MapFlag.Fixed),
			map(1024 * wasm_page, anonymous),
		]);

		assert.deepEqual(results, [
			...[wasm_page, wasm_page + 2 * page, wasm_page, -Errno.ENOMEM, wasm_page + 3 * page, 0],
			...[-Errno.EINVAL, -Errno.EINVAL, -Errno.EINVAL, -Errno.EINVAL, -Errno.ENOMEM],
		]);
	});

	test('is zeroed when it is used again', async () => {
		const { results, memory } = await run(
			[
				map(page, anonymous),
				{ name: 'SYS_getcwd', args: [wasm_page, page] },
				{ name: 'SYS_munmap', args: [wasm_page, page] },
				map(page, anonymous),
				{ name: 'SYS_open', args: [scratch, 0o102, 0o644] },
				{ name: 'SYS_write', args: [opened, wasm_page, 4] },
				{ name: 'SYS_pread64', args: [opened, scratch + 64, 4, 0n] },
			],
			memory_with({ [scratch]: '/zeroed', [scratch + 64]: 'full' })
		);
		assert.deepEqual(results, [wasm_page, 2, 0, wasm_page, opened, 4, 4]);
		assert.deepEqual([...memory.subarray(scratch + 64, scratch + 68)], [0, 0, 0, 0]);
	});

	test('files', async () => {
		const contents = new Uint8Array(2 * page).map((_, i) => i / page + 1);
		fs.writeFileSync('/mapped', contents);

		const { results, memory } = await run(
			[
				{ name: 'SYS_open', args: [scratch, O_RDONLY, 0] },
				map(3 * page, MapFlag.Private, opened, page),
				{ name: 'SYS_open', args: [scratch + 32, 0o102, 0o644] },
				{ name: 'SYS_write', args: [opened + 1, wasm_page + page - 2, 4] },
				{ name: 'SYS_pread64', args: [opened + 1, scratch + 64, 4, 0n] },
				map(page, MapFlag.Shared, opened),
				map(page, MapFlag.Private, 1),
				map(page, MapFlag.Private, opened, 1),
				map(page, MapFlag.Private, 99),
			],
			memory_with({ [scratch]: '/mapped', [scratch + 32]: '/copied' })
		);
		assert.deepEqual(results, [opened, wasm_page, opened + 1, 4, 4, -Errno.EACCES, -Errno.ENODEV, -Errno.EINVAL, -Errno.EBADF]);
		assert.deepEqual([...memory.subarray(scratch + 64, scratch + 68)], [2, 2, 0, 0]);
	});

	test('sharing a later part of a file', async () => {
		const contents = new Uint8Array(3 * page).map((_, i) => i / page + 1);
		fs.writeFileSync('/shared_part', contents);

		const { results } = await run(
			[
				{ name: 'SYS_open', args: [scratch, O_RDWR, 0] },
				map(2 * page, MapFlag.Shared, opened, page),
				{ name: 'SYS_open', args: [scratch + 32, 0o102, 0o644] },
				{ name: 'SYS_write', args: [opened + 1, wasm_page + page - 1, 2] },
				{ name: 'SYS_pread64', args: [opened, wasm_page, 4, 0n] },
			],
			memory_with({ [scratch]: '/shared_part', [scratch + 32]: '/written_part' })
		);
		assert.deepEqual(results, [opened, wasm_page, opened + 1, 2, 4]);
		assert.deepEqual([...fs.readFileSync('/written_part')], [2, 3]);
		assert.deepEqual([...fs.readFileSync('/shared_part').subarray(page, page + 5)], [1, 1, 1, 1, 2]);
	});

	test('devices', async () => {
		const areas: DeviceMapping[] = [];
		let closed = 0;
		const { path } = register_device('mapped', {
			mmap(file, area) {
				if (area.offset) throw withErrno('EINVAL');
				areas.push(area);
				area.memory.set([1, 2, 3, 4]);
				return () => void closed++;
			},
			ioctl: { 0x1234: () => void areas[0].memory.fill(9, 0, 2) },
			release: () => void closed++,
		});

		const { results, memory } = await run(
			[
				{ name: 'SYS_open', args: [scratch, O_RDWR, 0] },
				map(page, MapFlag.Shared, opened),
				map(page, MapFlag.Shared, opened, page),
				{ name: 'SYS_ioctl', args: [opened, 0x1234, 0] },
				{ name: 'SYS_mremap', args: [wasm_page, page, 2 * page, MremapFlag.MayMove] },
				{ name: 'SYS_munmap', args: [wasm_page, 2 * page] },
				{ name: 'SYS_close', args: [opened] },
				{ name: 'SYS_open', args: [scratch + 32, 0o102, 0o644] },
				{ name: 'SYS_write', args: [opened, wasm_page, 4] },
				{ name: 'SYS_munmap', args: [wasm_page, page] },
				{ name: 'SYS_pread64', args: [opened, scratch + 64, 4, 0n] },
			],
			memory_with({ [scratch]: path, [scratch + 32]: '/from_device' })
		);
		assert.deepEqual(results, [opened, wasm_page, -Errno.EINVAL, 0, -Errno.EINVAL, -Errno.EINVAL, 0, opened, 4, 0, 4]);
		assert.deepEqual([...memory.subarray(scratch + 64, scratch + 68)], [9, 9, 3, 4]);
		assert.deepEqual([areas[0].memory.byteLength, areas[0].shared, closed], [page, true, 2]);
	});

	test('devices are let go of when a program exits', async () => {
		const events: string[] = [];
		const { path } = register_device('mapped_at_exit', {
			mmap: () => () => void events.push('closed'),
			release: () => void events.push('released'),
		});
		await run([{ name: 'SYS_open', args: [scratch, O_RDWR, 0] }, map(page, MapFlag.Shared, opened)], memory_with({ [scratch]: path }));
		assert.deepEqual(events, ['closed', 'released']);
	});

	test('reads bigger than the region', async () => {
		const size = 3 * 1024 * 1024;
		fs.writeFileSync('/big', new Uint8Array(size));
		const { results } = await run(
			[map(size, anonymous), { name: 'SYS_open', args: [scratch, O_RDONLY, 0] }, { name: 'SYS_read', args: [opened, wasm_page, size] }],
			memory_with({ [scratch]: '/big' })
		);
		assert.deepEqual(results, [wasm_page, opened, size]);
	});
});
