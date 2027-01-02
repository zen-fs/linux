# ZenFS Backends and Emulation of Linux

> [!CAUTION]
> This is still being developed and the API is not completely stable yet.

This package serves as a best-effort emulation of Linux-specific behavior for ZenFS.

## Kernel modules

The foundational part of `@zenfs/linux` is it's kernel module API.

Modules are loaded with `init` and unloaded with `dispose`. Unlike Linux, both are
async, since a module may need to do something asynchronous before it is ready. While `init` runs,
the module is in the `init` state (Linux calls this `COMING`).

```ts
import { Module } from '@zenfs/linux';

const mod = new Module({
	name: 'example',
	version: '1.0.0',
	license: 'GPL',
	params: {
		debug: { value: false, changed: value => console.log('debug is now', value) },
	},
	init() {
		if (this.param('debug')) console.log('loading');
	},
	exit() {
		// clean up
	},
});

await mod.init();

await mod.dispose();
```

Modules can depend on each other using their `use` method, which takes a reference on the target and adds
a link in its `holders` directory. A module that is still referenced can't be unloaded without
forcing, which taints it with `F`.

## Filesystems

The following filesystems are (will be) provided:

- sysfs (`/sys`)
- debugfs (`/sys/kernel/debug`)
- configfs (`/sys/kernel/config`)
- procfs (`/proc`)
- devtmpfs (`/dev`)

### Device files

A process that opens a device gets an open file of its own, which is released when it closes the last descriptor for it.

`fs` calls that a page makes itself, like `fs.readSync` or `fs.promises.writeFile`, share one open file for each device.
That file is released once it hasn't been used for 5 seconds, and the next call opens the device again.
Everything the driver keeps with an open file is gone then: input that wasn't read is lost, claimed USB interfaces are given up, and a serial port is closed.
A device that only one file can have open is busy for processes until that happens. An operation that takes longer than 5 seconds isn't cut off.

## Programs

`execve` and `spawn` run three kinds of programs, each on a thread of its own:

- Scripts with a `#!` line
- WebAssembly programs for the [WebAssembly Linux Interface](https://github.com/Wasm-Thin-Kernel-Interfaces/WALI), which don't need an interpreter
- JavaScript, using `/bin/node`

WebAssembly programs have to use shared memory, which browsers only allow on pages that are [cross-origin isolated](https://developer.mozilla.org/docs/Web/API/Window/crossOriginIsolated).
Memory can be mapped with `mmap`, but only anonymously, as a private copy of a file, or to a device with a driver that supports it.

`fork`, `setjmp` and `longjmp` need the program to be built with Binaryen's [Asyncify](https://github.com/WebAssembly/binaryen/blob/main/src/passes/Asyncify.cpp), which can be done to one that is already compiled:

```sh
wasm-opt program.wasm --asyncify --pass-arg=asyncify-imports@wali.SYS_fork,wali.SYS_vfork,wali.SYS_clone,wali.SYS_clone3,wali.setjmp,wali.sigsetjmp -o program
```

`clone` and `clone3` make processes with their own copy of the memory, so they can't be used for threads.
`CLONE_VM` is only allowed along with `CLONE_VFORK`, where the difference rarely matters.

Without Asyncify `fork` fails with `ENOSYS`, `setjmp` always returns 0, and `longjmp` ends the program.
If the program calls functions through pointers with the wrong type, like Bash does, add `--fpcast-emu` before `--asyncify`.

Signal handlers run when a program returns from a syscall, so one that never makes any only notices signals that end it.

Threads for these programs are started with a script of their own.
If you use a bundler that doesn't handle `new URL('./wasm_entry.js', import.meta.url)`, add `@zenfs/linux/arch/wasm32/wasm_entry` as an entry point and put the result next to the script that has `@zenfs/linux` in it, as `wasm_entry.js`.
[Audio](src/sound/readme.md#web-audio) needs the same for `pcm_worklet.js`.

## License

[@zenfs/linux](https://github.com/zen-fs/linux) is licensed under the [LGPL 3.0 or later](https://www.gnu.org/licenses/lgpl-3.0.html) and [COPYING.md](https://github.com/zen-fs/linux/blob/main/COPYING.md).
Copyright © James Prevett and other ZenFS contributors.
