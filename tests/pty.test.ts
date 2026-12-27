// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_NOCTTY, O_NONBLOCK, O_RDWR, S_IFCHR } from '@zenfs/core/constants';
import type { Process } from '@zenfs/linux';
import { PtyIoctl, tty, TtyIoctl } from '@zenfs/linux';
import { cc, FlowAction, lflags, PacketStatus, tcflush } from '@zenfs/linux/uapi/abi';
import { int32_codec } from '@zenfs/linux/uapi/ioctl';
import { Errno } from 'kerium';
import assert from 'node:assert/strict';
import { before, suite, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import { boot, make_process, region_of, syscall } from './common.ts';

const [EPOLLIN, EPOLLPRI, EPOLLOUT, EPOLLHUP] = [1, 2, 4, 16];
const [FIONBIO, FIONCLEX, FIOCLEX] = [0x5421, 0x5450, 0x5451];

before(async () => {
	await boot();
	await tty.init();
});

const read = async (proc: Process, fd: number, count = 4096): Promise<string | number> => {
	const length = await syscall(proc, 'read', fd, count, -1);
	return length < 0 ? length : decodeUTF8(region_of(proc));
};
const write = (proc: Process, fd: number, text: string): Promise<number> => syscall(proc, 'write', fd, encodeUTF8(text), -1);
const ioctl = (proc: Process, fd: number, command: number, argument?: unknown): Promise<number> =>
	syscall(proc, 'ioctl', fd, command, argument as never);

async function number(proc: Process, fd: number, command: number): Promise<number> {
	assert.equal(await ioctl(proc, fd, command), 0);
	return int32_codec.decode(region_of(proc));
}

async function poll(proc: Process, fd: number, events = EPOLLIN | EPOLLPRI | EPOLLOUT): Promise<number> {
	await syscall(proc, 'poll', [{ fd, events }], 0);
	return new DataView(region_of(proc).buffer).getUint16(0, true);
}

interface Opened {
	proc: Process;
	master: number;
	index: number;
	slave: number;
}

async function open_pty(proc = make_process({ tty: null }), flags = O_RDWR): Promise<Opened> {
	const master = await syscall(proc, 'open', '/dev/ptmx', O_RDWR | O_NOCTTY, 0);
	assert.ok(master >= 0, `opening ptmx failed with ${master}`);
	assert.equal(await ioctl(proc, master, PtyIoctl.SetLock, 0), 0);
	const index = await number(proc, master, PtyIoctl.GetIndex);
	const slave = await syscall(proc, 'open', '/dev/pts/' + index, flags, 0);
	assert.ok(slave >= 0, `opening the slave failed with ${slave}`);
	return { proc, master, index, slave };
}

async function close({ proc, master, slave }: Opened): Promise<void> {
	await syscall(proc, 'close', slave);
	await syscall(proc, 'close', master);
}

const settings = (lflag: number, minimum = 1, time = 0): object => {
	const chars = [...default_cc];
	chars[cc.VMIN] = minimum;
	chars[cc.VTIME] = time;
	return { lflag, cc: chars };
};
const default_cc = [0x03, 0x1c, 0x7f, 0x15, 0x04, 0, 1, 0, 0x11, 0x13, 0x1a, 0, 0x12, 0x0f, 0x17, 0x16, 0, 0, 0];

suite('Pseudo-terminals', () => {
	test('nodes', async () => {
		const proc = make_process({ tty: null });
		const master = await syscall(proc, 'open', '/dev/ptmx', O_RDWR, 0);
		assert.equal(await number(proc, master, PtyIoctl.GetIndex), 0);
		assert.deepEqual(fs.readdirSync('/dev/pts').sort(), ['0', 'ptmx']);
		const { mode, rdev } = fs.statSync('/dev/pts/0');
		assert.deepEqual([mode, rdev], [S_IFCHR | 0o620, (136 << 20) | 0]);

		assert.equal(await syscall(proc, 'open', '/dev/pts/0', O_RDWR, 0), -Errno.EIO);
		assert.equal(await number(proc, master, PtyIoctl.GetLock), 1);
		await syscall(proc, 'close', master);
		assert.deepEqual(fs.readdirSync('/dev/pts'), ['ptmx']);
	});

	test('numbers are used again', async () => {
		const [first, second] = [await open_pty(undefined, O_RDWR | O_NOCTTY), await open_pty()];
		assert.deepEqual([first.index, second.index], [0, 1]);
		assert.equal(fs.readFileSync('/proc/sys/kernel/pty/nr', 'utf8'), '2\n');
		await syscall(first.proc, 'close', first.master);
		const third = await open_pty();
		assert.equal(third.index, 2);
		await syscall(first.proc, 'close', first.slave);
		const fourth = await open_pty();
		assert.equal(fourth.index, 0);
		for (const opened of [second, third, fourth]) await close(opened);
		assert.equal(fs.readFileSync('/proc/sys/kernel/pty/nr', 'utf8'), '0\n');
	});

	test('lines and echo', async () => {
		const opened = await open_pty(undefined, O_RDWR | O_NOCTTY);
		const { proc, master, slave } = opened;
		assert.equal(await write(proc, master, 'one\ntwo\nthr'), 11);
		assert.equal(await read(proc, slave), 'one\n');
		assert.equal(await number(proc, slave, TtyIoctl.InputQueue), 4);
		assert.equal(await read(proc, slave, 2), 'tw');
		assert.equal(await read(proc, slave), 'o\n');
		assert.equal(await read(proc, master), 'one\r\ntwo\r\nthr');

		await write(proc, master, '\x7fx yes\x17no');
		assert.equal(await read(proc, master), '\b \bx yes' + '\b \b'.repeat(3) + 'no');
		await write(proc, master, 'lost\x03');
		assert.equal(await read(proc, master), '^C');
		await write(proc, master, 'a\tb\x15\x16\x03\x04\x04');
		assert.equal(await read(proc, slave), '\x03');
		assert.equal(await read(proc, slave), '');
		await close(opened);
	});

	test('output is processed', async () => {
		const opened = await open_pty();
		const { proc, master, slave } = opened;
		assert.equal(await write(proc, slave, 'a\nb'), 3);
		assert.equal(await read(proc, master), 'a\r\nb');
		await close(opened);
	});

	test('reads wait for the other end', async () => {
		const opened = await open_pty();
		const { proc, master, slave } = opened;
		const other = make_process({ parent: proc });
		const reading = read(other, slave);
		await setTimeout(1);
		await write(proc, master, 'late\n');
		assert.equal(await reading, 'late\n');
		await syscall(other, 'exit', 0);
		await close(opened);
	});

	test('VMIN and VTIME', async () => {
		const opened = await open_pty();
		const { proc, master, slave } = opened;
		const other = make_process({ parent: proc });

		await ioctl(proc, slave, TtyIoctl.SetTermios, settings(0, 3));
		const three = read(other, slave);
		await write(proc, master, 'ab');
		assert.equal(await poll(proc, slave, EPOLLIN), 0);
		await write(proc, master, 'c');
		assert.equal(await three, 'abc');

		await ioctl(proc, slave, TtyIoctl.SetTermios, settings(0, 0, 0));
		assert.equal(await read(proc, slave), '');
		await ioctl(proc, slave, TtyIoctl.SetTermios, settings(0, 0, 1));
		const start = Date.now();
		assert.equal(await read(proc, slave), '');
		assert.ok(Date.now() - start >= 90);
		await ioctl(proc, slave, TtyIoctl.SetTermios, settings(0, 5, 1));
		await write(proc, master, 'xy');
		assert.equal(await read(proc, slave), 'xy');
		await syscall(other, 'exit', 0);
		await close(opened);
	});

	test('a full buffer holds off the master', async () => {
		const opened = await open_pty();
		const { proc, master, slave } = opened;
		await ioctl(proc, slave, TtyIoctl.SetTermios, settings(0));
		const other = make_process({ parent: proc });
		const writing = write(other, master, 'x'.repeat(20000));
		let total = 0;
		while (total < 20000) {
			const got = await read(proc, slave);
			assert.equal(typeof got, 'string');
			total += (got as string).length;
		}
		assert.equal(await writing, 20000);
		await syscall(other, 'exit', 0);

		const { proc: impatient, master: nonblocking, ...rest } = await open_pty();
		await ioctl(impatient, rest.slave, TtyIoctl.SetTermios, settings(0));
		await syscall(impatient, 'fcntl', nonblocking, 4, O_NONBLOCK);
		const written = await write(impatient, nonblocking, 'x'.repeat(20000));
		assert.ok(written > 4096 && written < 20000);
		assert.equal(await write(impatient, nonblocking, 'x'), -Errno.EAGAIN);
		assert.equal(await poll(impatient, nonblocking, EPOLLOUT), 0);
		await close({ proc: impatient, master: nonblocking, ...rest });
		await close(opened);
	});

	test('output can be stopped', async () => {
		const opened = await open_pty();
		const { proc, master, slave } = opened;
		await write(proc, master, '\x13');
		const other = make_process({ parent: proc });
		const writing = write(other, slave, 'held');
		await setTimeout(1);
		assert.equal(await poll(proc, master, EPOLLIN), 0);
		await write(proc, master, '\x11');
		assert.equal(await writing, 4);
		assert.equal(await read(proc, master), 'held');

		await ioctl(proc, slave, TtyIoctl.Flow, FlowAction.StopOutput);
		await write(proc, master, '\x11');
		assert.equal(await poll(proc, slave, EPOLLOUT), 0);
		await ioctl(proc, slave, TtyIoctl.Flow, FlowAction.StartOutput);
		assert.equal(await poll(proc, slave, EPOLLOUT), EPOLLOUT);
		await syscall(other, 'exit', 0);
		await close(opened);
	});

	test('closing the slave', async () => {
		const opened = await open_pty();
		const { proc, master, slave, index } = opened;
		await write(proc, slave, 'bye');
		await syscall(proc, 'close', slave);
		assert.equal(await poll(proc, master, EPOLLIN), EPOLLIN | EPOLLHUP);
		assert.equal(await read(proc, master), 'bye');
		assert.equal(await read(proc, master), -Errno.EIO);
		const again = await syscall(proc, 'open', '/dev/pts/' + index, O_RDWR, 0);
		assert.equal(await poll(proc, master, EPOLLIN), 0);
		await close({ ...opened, slave: again });
	});

	test('closing the master hangs up', async () => {
		const leader = make_process({ tty: null });
		const { proc, master, slave } = await open_pty(leader);
		const signals: string[] = [];
		proc.sig_action('SIGHUP', name => signals.push(name));
		assert.equal(proc.tty?.name, 'pts0');
		assert.equal(await number(proc, master, TtyIoctl.GetPgrp), proc.pid);

		const child = make_process({ parent: proc });
		const reading = read(child, slave);
		await setTimeout(1);
		await syscall(child, 'close', master);
		await syscall(proc, 'close', master);
		assert.equal(await reading, -Errno.EIO);
		assert.equal(await read(child, slave), '');
		assert.deepEqual(signals, ['SIGHUP']);
		assert.equal(proc.tty, null);
		assert.equal(await write(proc, slave, 'x'), -Errno.EIO);
		assert.equal(await read(proc, slave), '');
		await syscall(child, 'exit', 0);
	});

	test('/dev/tty is the terminal of the process', async () => {
		const none = make_process({ tty: null });
		assert.equal(await syscall(none, 'open', '/dev/tty', O_RDWR, 0), -Errno.ENXIO);

		const opened = await open_pty();
		const own = await syscall(opened.proc, 'open', '/dev/tty', O_RDWR, 0);
		await write(opened.proc, own, 'mine');
		assert.equal(await read(opened.proc, opened.master), 'mine');
		await syscall(opened.proc, 'close', own);
		await close(opened);
	});

	test('changing descriptors with ioctls', async () => {
		const opened = await open_pty();
		const { proc, master } = opened;
		assert.equal(await ioctl(proc, master, FIONBIO, new Uint8Array([1, 0, 0, 0])), 0);
		assert.equal(await read(proc, master), -Errno.EAGAIN);
		assert.equal(await ioctl(proc, master, FIOCLEX), 0);
		assert.ok(proc.close_on_exec.has(master));
		assert.equal(await ioctl(proc, master, FIONCLEX), 0);
		assert.ok(!proc.close_on_exec.has(master));
		await close(opened);
	});

	test('sizes', async () => {
		const opened = await open_pty();
		const { proc, master, slave } = opened;
		const signals: string[] = [];
		proc.sig_action('SIGWINCH', name => signals.push(name));
		assert.equal(await ioctl(proc, slave, TtyIoctl.GetWinsize), 0);
		assert.deepEqual([...new Uint16Array(region_of(proc).buffer)], [0, 0, 0, 0]);
		await ioctl(proc, master, TtyIoctl.SetWinsize, { rows: 30, cols: 100 });
		await ioctl(proc, slave, TtyIoctl.GetWinsize);
		assert.deepEqual([...new Uint16Array(region_of(proc).buffer)], [30, 100, 0, 0]);
		await setTimeout(1);
		assert.deepEqual(signals, ['SIGWINCH']);
		await close(opened);
	});

	test('packet mode', async () => {
		const opened = await open_pty();
		const { proc, master, slave } = opened;
		await ioctl(proc, master, PtyIoctl.SetPacketMode, 1);
		await write(proc, slave, 'data');
		assert.equal(await read(proc, master), '\0data');
		await ioctl(proc, slave, TtyIoctl.Flush, tcflush.TCIOFLUSH);
		assert.equal(await poll(proc, master, EPOLLPRI), EPOLLPRI);
		await read(proc, master);
		assert.deepEqual([...region_of(proc)], [PacketStatus.FlushRead | PacketStatus.FlushWrite]);
		await write(proc, master, '\x13');
		await read(proc, master);
		assert.deepEqual([...region_of(proc)], [PacketStatus.Stop]);
		await close(opened);
	});

	test('settings of the master are those of the slave', async () => {
		const opened = await open_pty();
		const { proc, master, slave } = opened;
		await ioctl(proc, master, TtyIoctl.SetTermios, { lflag: lflags.ICANON });
		await write(proc, master, 'quiet\n');
		assert.equal(await poll(proc, master, EPOLLIN), 0);
		assert.equal(await read(proc, slave), 'quiet\n');
		await close(opened);
	});

	test('opening the other end from the master', async () => {
		const opened = await open_pty();
		const { proc, master } = opened;
		const peer = await ioctl(proc, master, PtyIoctl.OpenPeer, O_RDWR | O_NOCTTY);
		assert.ok(peer > master);
		assert.equal(await syscall(proc, 'readlink', `/proc/self/fd/${peer}`), `/dev/pts/${opened.index}`.length);
		await syscall(proc, 'close', peer);
		await close(opened);
	});

	test('hanging up', async () => {
		const opened = await open_pty(undefined, O_RDWR | O_NOCTTY);
		const { proc, master, slave, index } = opened;
		assert.equal(await ioctl(proc, slave, TtyIoctl.HangUp), 0);
		assert.equal(await read(proc, slave), '');
		const again = await syscall(proc, 'open', '/dev/pts/' + index, O_RDWR | O_NOCTTY, 0);
		await syscall(proc, 'close', slave);
		await write(proc, again, 'back');
		assert.equal(await read(proc, master), 'back');
		await close({ ...opened, slave: again });
	});

	test('instances have terminals of their own', async () => {
		const proc = make_process({ tty: null });
		await syscall(proc, 'mkdir', '/other', 0o755);
		await syscall(proc, 'mkdir', '/other/pts', 0o755);
		assert.equal(await syscall(proc, 'mount', 'devpts', '/other/pts', 'devpts', 0, 'max=2,ptmxmode=0666'), 0);
		assert.match(fs.readFileSync(`/proc/${proc.pid}/mounts`, 'utf8'), /\/other\/pts devpts rw,relatime,mode=600,ptmxmode=666,max=2/);

		const outside = await open_pty();
		const master = await syscall(proc, 'open', '/other/pts/ptmx', O_RDWR, 0);
		assert.equal(await number(proc, master, PtyIoctl.GetIndex), 0);
		assert.ok(fs.existsSync('/other/pts/0') && fs.existsSync('/dev/pts/' + outside.index));

		await syscall(proc, 'mknod', '/other/ptmx', S_IFCHR | 0o666, (5 << 8) | 2);
		const beside = await syscall(proc, 'open', '/other/ptmx', O_RDWR, 0);
		assert.equal(await number(proc, beside, PtyIoctl.GetIndex), 1);
		assert.equal(await syscall(proc, 'open', '/other/ptmx', O_RDWR, 0), -Errno.ENOSPC);

		for (const fd of [master, beside]) await syscall(proc, 'close', fd);
		await close(outside);
	});
});
