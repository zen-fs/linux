// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import type { MachineOps } from '@zenfs/linux';
import { init_uts, machine_ops } from '@zenfs/linux';
import { Command, magic1, magic2 } from '@zenfs/linux/uapi/reboot';
import { Errno } from 'kerium';
import assert from 'node:assert/strict';
import { afterEach, before, suite, test } from 'node:test';
import { boot, make_process, syscall } from './common.ts';

const calls: unknown[][] = [];

before(boot);
afterEach(() => {
	calls.length = 0;
	for (const name of Object.keys(machine_ops) as (keyof MachineOps)[]) delete machine_ops[name];
});

suite('Reboot', () => {
	test('needs the magic numbers and the capability', async () => {
		machine_ops.restart = (...args) => void calls.push(args);
		const proc = make_process();
		assert.equal(await syscall(proc, 'reboot', 1, magic2[0], Command.Restart), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'reboot', magic1, 1, Command.Restart), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'reboot', magic1, magic2[0], Command.Kexec), -Errno.EINVAL);
		assert.equal(await syscall(proc, 'capset', 0, 0n, 0n, 0n), 0);
		assert.equal(await syscall(proc, 'reboot', magic1, magic2[0], Command.Restart), -Errno.EPERM);
		assert.deepEqual(calls, []);
	});

	test('restarts and powers off what the system runs on, without anything still running', async () => {
		const [proc, other] = [make_process(), make_process()];
		let stopped = 0;
		for (const { thread } of [proc, other]) void thread!.exited.then(() => stopped++);

		machine_ops.restart = command => void calls.push(['restart', command]);
		machine_ops.power_off = () => void calls.push(['power off']);
		await syscall(proc, 'reboot', magic1, magic2[0], Command.Restart);
		assert.equal(stopped, 2);
		await syscall(proc, 'reboot', magic1, magic2[1], Command.RestartWith, 'firmware');
		await syscall(proc, 'reboot', magic1, magic2[0], Command.PowerOff);
		assert.deepEqual(calls, [['restart', undefined], ['restart', 'firmware'], ['power off']]);
	});

	test('halts when the power can not be turned off', async () => {
		machine_ops.halt = () => void calls.push(['halt']);
		await syscall(make_process(), 'reboot', magic1, magic2[0], Command.PowerOff);
		await syscall(make_process(), 'reboot', magic1, magic2[0], Command.Halt);
		assert.deepEqual(calls, [['halt'], ['halt']]);
	});

	test('Ctrl-Alt-Delete can be left to init', async () => {
		const proc = make_process();
		const read = () => fs.readFileSync('/proc/sys/kernel/ctrl-alt-del', 'utf8');
		await syscall(proc, 'reboot', magic1, magic2[0], Command.CtrlAltDelOff);
		assert.equal(read(), '0\n');
		fs.writeFileSync('/proc/sys/kernel/ctrl-alt-del', '1');
		assert.equal(read(), '1\n');
	});
});

test('the release is a version of Linux', () => {
	const [major, minor] = init_uts.release.split('.').map(Number);
	assert.ok(major > 5 || (major == 5 && minor >= 14));
	assert.match(fs.readFileSync('/proc/version', 'utf8'), /^Linux version \d+\.\d+\.\d+-zenfs \(@zenfs\/linux \d/);
});
