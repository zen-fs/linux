# Terminals

The `tty` module is built in. Loading it registers `/dev/tty` (5:0) and `/dev/console` (5:1), then
looks for a terminal to be the console.

A terminal is split the way Linux splits one:

- **the driver** moves bytes to and from whatever the terminal really is
- **the line discipline** (`n_tty.ts`) does everything else: echo, line editing, turning `\n` into `\r\n`, etc.

So a driver only has to implement `write`, and call `TTY.receive` when someone types.

## Drivers

| Driver              | Node            | Backed by                                               |
| ------------------- | --------------- | ------------------------------------------------------- |
| `console` (dynamic) | `/dev/console0` | the host's `process.stdout`/`stdin`                     |
| `xterm` (4:192+)    | `/dev/xterm<n>` | an xterm.js `Terminal`                                  |
| `ttyS` (4:64+)      | `/dev/ttyS<n>`  | a serial port, see `serial`                             |
| `tty` (5:0)         | `/dev/tty`      | the terminal of the process, or the console without one |
| `tty` (5:1)         | `/dev/console`  | whichever terminal is the console                       |
| `pts` (136:0+)      | `/dev/pts/<n>`  | whatever has the other end open, see below              |

A driver with a `major` of 0 has one allocated when it registers.

On Node the host's streams are found on their own, the way a driver probes for hardware.
In a browser there is nothing to find, so an xterm.js terminal has to be handed over:

```ts
import { attach_xterm } from '@zenfs/linux';
import { Terminal } from '@xterm/xterm';

const terminal = new Terminal();
terminal.open(document.getElementById('terminal')!);

const tty = attach_xterm(terminal); // `/dev/xterm0`

fs.writeFileSync('/dev/tty', 'hello\n');
```

## Pseudo-terminals

A pseudo-terminal has a program where the hardware would be, which is how terminal emulators, `tmux` and `ssh` work.
Opening `/dev/ptmx` makes one, and gives the master. The slave is an ordinary terminal at `/dev/pts/<n>`.
What is written to one end is what the other end reads, with the line discipline of the slave in between.

The slaves are on a `devpts` file system (`src/fs/devpts.ts`). Every mount of one has its own terminals, and
opening a `ptmx` node uses the one at `pts` beside it. The slave can't be opened until `TIOCSPTLCK` unlocks it,
which `unlockpt` does, and it is hung up when the master closes.
