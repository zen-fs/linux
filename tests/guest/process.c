// SPDX-License-Identifier: LGPL-3.0-or-later
// A program for testing what needs a real call stack. `process.wasm` is the result of building it with `process.sh`.

#define WALI(name) __attribute__((import_module("wali"), import_name(#name)))

typedef long long i64;
typedef unsigned long long u64;

WALI(__cl_copy_argv) int copy_argument(char *into, int index);
WALI(SYS_exit_group) i64 exit_group(int code);
WALI(SYS_write) i64 write(int fd, const void *data, int length);
WALI(SYS_read) i64 read(int fd, void *data, int length);
WALI(SYS_close) i64 close(int fd);
WALI(SYS_pipe) i64 pipe(int *fds);
WALI(SYS_fork) i64 fork(void);
WALI(SYS_vfork) i64 wait_fork(void);
WALI(SYS_clone) i64 clone(unsigned flags, void *stack, int *parent_tid, int *child_tid, void *tls);
WALI(SYS_clone3) i64 clone3(const void *args, int size);
WALI(SYS_open) i64 open(const char *path, int flags, int mode);
WALI(SYS_mkdir) i64 mkdir(const char *path, int mode);
WALI(SYS_execve) i64 execve(const char *path, const char **argv, const char **envp);
WALI(SYS_wait4) i64 wait4(int pid, int *status, int options, void *usage);
WALI(SYS_kill) i64 kill(int pid, int signal);
WALI(SYS_mmap) i64 mmap(void *address, int length, int protection, int flags, int fd, i64 offset);
WALI(SYS_msync) i64 msync(void *address, int length, int flags);
WALI(SYS_munmap) i64 munmap(void *address, int length);
WALI(SYS_ftruncate) i64 ftruncate(int fd, i64 length);
WALI(SYS_pread64) i64 pread(int fd, void *data, int length, i64 offset);
WALI(SYS_pwrite64) i64 pwrite(int fd, const void *data, int length, i64 offset);
WALI(SYS_getpid) i64 getpid(void);
WALI(SYS_getppid) i64 getppid(void);
WALI(SYS_rt_sigaction) i64 rt_sigaction(int signal, const void *action, void *old, int size);
WALI(SYS_rt_sigprocmask) i64 rt_sigprocmask(int how, const u64 *set, u64 *old, int size);
WALI(SYS_rt_sigpending) i64 rt_sigpending(u64 *set, int size);
WALI(SYS_rt_sigsuspend) i64 rt_sigsuspend(const u64 *set, int size);

struct jump {
	u64 registers[26], has_mask, mask[16];
};
WALI(sigsetjmp) int sigsetjmp(struct jump *, int save_mask) __attribute__((returns_twice));
WALI(longjmp) _Noreturn void longjmp(struct jump *, int value);

enum { SIGUSR1 = 10, SIGUSR2 = 12, SIGCHLD = 17, SIGCONT = 18, SIGSTOP = 19 };
enum { WUNTRACED = 2, WCONTINUED = 8 };
enum { SA_RESTART = 0x10000000 };

static void print(const char *name, i64 value) {
	char text[64];
	int length = 0, digits = 0;
	while (name[length]) text[length] = name[length], length++;
	text[length++] = ' ';
	if (value < 0) text[length++] = '-', value = -value;
	for (i64 rest = value; rest || !digits; rest /= 10) digits++;
	for (int i = digits; i--; value /= 10) text[length + i] = '0' + value % 10;
	length += digits;
	text[length++] = '\n';
	write(1, text, length);
}

static void on_signal(int signal, void (*handler)(int), u64 flags) {
	struct __attribute__((packed)) {
		void (*handler)(int);
		u64 flags;
		void *restorer;
		u64 mask;
	} action = {handler, flags, 0, 0};
	rt_sigaction(signal, &action, 0, 8);
}

static u64 bit(int signal) { return 1ull << (signal - 1); }

static volatile int counter, handled;

static void count(int signal) {
	handled = signal;
	counter++;
}

static __attribute__((noinline)) int fork_deep(int depth, volatile int *local) {
	if (!depth) return fork();
	int pid = fork_deep(depth - 1, local);
	*local += 1;
	return pid;
}

static void test_fork(void) {
	volatile int local = 0;
	int status, ends[2];
	pipe(ends);
	counter = 1;

	int parent = getpid();
	int pid = fork_deep(3, &local);
	if (!pid) {
		counter += 10;
		char byte;
		read(ends[0], &byte, 1);
		print("child is a child", getppid() == parent);
		print("child counter", counter);
		print("child local", local);
		exit_group(7);
	}

	counter += 100;
	write(ends[1], "x", 1);
	print("same pid", wait4(-1, &status, 0, 0) == pid);
	print("status", status);
	print("parent counter", counter);
	print("parent local", local);
	print("no children", wait4(-1, &status, 0, 0));
}

static void test_exec(void) {
	int status;
	if (!fork()) {
		const char *argv[] = {"again", "exited", 0}, *envp[] = {"A=1", 0};
		print("missing", execve("/bin/nothing", argv, envp));
		execve("/bin/program", argv, envp);
	}
	wait4(-1, &status, 0, 0);
	print("status", status);
}

static void interrupt_read(u64 flags) {
	int ends[2], ready[2], status;
	char byte = 0;
	pipe(ends);
	pipe(ready);
	on_signal(SIGUSR1, count, flags);
	int parent = getpid();
	if (!fork()) {
		read(ready[0], &byte, 1);
		for (volatile int i = 0; i < 20000000; i++);
		kill(parent, SIGUSR1);
		for (volatile int i = 0; i < 20000000; i++);
		write(ends[1], "y", 1);
		exit_group(0);
	}
	write(ready[1], "x", 1);
	print("read", read(ends[0], &byte, 1));
	print("byte", byte);
	print("handled", handled);
	wait4(-1, &status, 0, 0);
}

static void test_signals(void) {
	interrupt_read(0);
	interrupt_read(SA_RESTART);

	counter = 0;
	u64 set = bit(SIGUSR1) | bit(SIGUSR2), old = 0;
	on_signal(SIGUSR1, count, 0);
	rt_sigprocmask(0, &set, 0, 8);
	kill(getpid(), SIGUSR1);
	rt_sigpending(&old, 8);
	print("blocked", counter);
	print("pending", old == bit(SIGUSR1));

	set = 0;
	print("suspend", rt_sigsuspend(&set, 8));
	print("suspended", counter);
	rt_sigprocmask(0, 0, &old, 8);
	print("mask is back", old == (bit(SIGUSR1) | bit(SIGUSR2)));

	kill(getpid(), SIGUSR1);
	rt_sigprocmask(2, &set, 0, 8);
	print("unblocked", counter);

	on_signal(SIGUSR1, (void (*)(int))-2, 0);
	kill(getpid(), SIGUSR1);
	print("ignored", counter);
}

static struct jump target;

static __attribute__((noinline)) void jump_from(int depth, int value) {
	if (depth) jump_from(depth - 1, value);
	longjmp(&target, value);
}

static void jump_out(int signal) { longjmp(&target, signal); }

static void test_jumps(void) {
	volatile int times = 0;
	int value = sigsetjmp(&target, 0);
	times++;
	print("jumped", value);
	if (value < 3) jump_from(4, value + 1);
	print("times", times);

	struct jump copy;
	if (!sigsetjmp(&target, 0)) {
		copy = target;
		if (!sigsetjmp(&target, 0)) {
			target = copy;
			jump_from(1, 1);
		}
		print("the wrong one", 1);
	}
	print("copied", 1);

	on_signal(SIGUSR1, jump_out, 0);
	if (!(value = sigsetjmp(&target, 1))) kill(getpid(), SIGUSR1), print("not reached", 1);
	print("out of a handler", value);
	u64 mask = 1;
	rt_sigprocmask(0, 0, &mask, 8);
	print("mask", mask);

	int status;
	if (!sigsetjmp(&target, 0)) {
		if (!fork()) jump_from(2, 1);
		wait4(-1, &status, 0, 0);
		print("status", status);
	} else {
		print("jumped in a child", 1);
		exit_group(4);
	}
}

static void test_stop(void) {
	int status, ends[2];
	pipe(ends);
	on_signal(SIGCHLD, count, SA_RESTART);
	int pid = fork();
	if (!pid) {
		char byte;
		kill(getpid(), SIGSTOP);
		read(ends[0], &byte, 1);
		exit_group(5);
	}
	wait4(pid, &status, WUNTRACED, 0);
	print("stopped", status);
	kill(pid, SIGCONT);
	wait4(pid, &status, WCONTINUED, 0);
	print("continued", status);
	write(ends[1], "x", 1);
	wait4(pid, &status, 0, 0);
	print("exited", status);
	print("told", handled == SIGCHLD);
}

struct clone_args {
	u64 flags, pidfd, child_tid, parent_tid, exit_signal, stack, stack_size, tls, set_tid, set_tid_size, cgroup;
};
enum { CLONE_VM = 0x100, CLONE_PIDFD = 0x1000, CLONE_VFORK = 0x4000, CLONE_THREAD = 0x10000 };
enum { CLONE_PARENT_SETTID = 0x100000, CLONE_CHILD_SETTID = 0x1000000 };
#define CLONE_INTO_CGROUP 0x200000000ull
enum { __WALL = 0x40000000, WNOHANG = 1 };

static void test_clone(void) {
	int status, pid, ends[2];
	static int parent_tid, child_tid, pidfd;
	char byte = 0;

	struct clone_args args = {CLONE_THREAD};
	print("thread", clone3(&args, sizeof args));
	print("small", clone3(&args, 32));

	args = (struct clone_args){CLONE_PIDFD | CLONE_PARENT_SETTID | CLONE_CHILD_SETTID};
	args.pidfd = (int)&pidfd, args.child_tid = (int)&child_tid, args.parent_tid = (int)&parent_tid, args.exit_signal = SIGCHLD;
	pid = clone3(&args, sizeof args);
	if (!pid) {
		print("child has its id", child_tid == getpid());
		exit_group(1);
	}
	wait4(pid, &status, 0, 0);
	print("status", status);
	print("parent has it too", parent_tid == pid && !child_tid);
	print("descriptor", pidfd);

	args = (struct clone_args){0};
	pid = clone3(&args, 64);
	if (!pid) exit_group(2);
	print("not found", wait4(pid, &status, 0, 0));
	print("found", wait4(pid, &status, __WALL, 0) == pid);

	pipe(ends);
	pid = clone(CLONE_VM | CLONE_VFORK | SIGCHLD, 0, 0, 0, 0);
	if (!pid) {
		write(ends[1], "x", 1);
		exit_group(0);
	}
	print("waited", wait4(pid, &status, WNOHANG, 0) == pid);

	pid = wait_fork();
	if (!pid) exit_group(3);
	print("vfork waited", wait4(pid, &status, WNOHANG, 0) == pid);
	print("vfork status", status);

	mkdir("/cgroup/cloned", 0755);
	args = (struct clone_args){CLONE_INTO_CGROUP};
	args.exit_signal = SIGCHLD, args.cgroup = open("/cgroup/cloned", 0, 0);
	pid = clone3(&args, sizeof args);
	if (!pid) {
		char path[64];
		int length = read(open("/proc/self/cgroup", 0, 0), path, sizeof path);
		write(1, path, length);
		exit_group(0);
	}
	wait4(pid, &status, 0, 0);
	print("done", status);
}

enum { PROT_READ = 1, PROT_WRITE = 2, MAP_SHARED = 1, MAP_ANONYMOUS = 0x20, MS_SYNC = 4 };

static volatile char *map_shared(int protection, int fd, int length) {
	return (volatile char *)(int)mmap(0, length, protection, MAP_SHARED | (fd < 0 ? MAP_ANONYMOUS : 0), fd, 0);
}

static void test_shared(void) {
	char byte = 0;
	int status, to_child[2], to_parent[2];
	int fd = open("/shared", 0102, 0644);
	ftruncate(fd, 6000);

	volatile char *file = map_shared(PROT_READ | PROT_WRITE, fd, 8192);
	volatile char *anonymous = map_shared(PROT_READ | PROT_WRITE, -1, 4096);

	file[10] = 'a';
	pread(fd, &byte, 1, 10);
	print("read what was mapped", byte);
	pwrite(fd, "bc", 2, 4095);
	print("mapped what was written", file[4095] == 'b' && file[4096] == 'c');
	ftruncate(fd, 4096);
	ftruncate(fd, 6000);
	print("cut off", file[4096]);

	pipe(to_child);
	pipe(to_parent);
	anonymous[0] = 1;
	if (!fork()) {
		anonymous[1] = anonymous[0] + 1;
		file[20] = 'd';
		write(to_parent[1], "x", 1);
		read(to_child[0], &byte, 1);
		print("child sees", anonymous[2]);
		print("child sees the file", file[30]);
		file[40] = 'f';
		exit_group(0);
	}

	read(to_parent[0], &byte, 1);
	print("parent sees", anonymous[1]);
	print("parent sees the file", file[20]);
	anonymous[2] = 3;
	file[30] = 'e';
	write(to_child[1], "x", 1);
	wait4(-1, &status, 0, 0);
	print("after the child", file[40]);

	print("synced", msync((void *)file, 8192, MS_SYNC));
	int reader = open("/shared", 0, 0);
	print("read only", mmap(0, 4096, PROT_WRITE, MAP_SHARED, reader, 0));
	volatile char *again = map_shared(PROT_READ, reader, 4096);
	print("mapped twice", again[30]);
	file[50] = 'g';
	getpid();
	print("both", again[50]);
	munmap((void *)again, 4096);
	file[60] = 'h';
	munmap((void *)file, 8192);
	pread(fd, &byte, 1, 60);
	print("unmapped", byte);
}

void _start(void) {
	char name[16];
	copy_argument(name, 1);
	switch (name[0]) {
	case 'f': test_fork(); break;
	case 'e':
		if (name[2] == 'i') exit_group(9);
		test_exec();
		break;
	case 's':
		if (name[1] == 'i') test_signals();
		else test_stop();
		break;
	case 'j': test_jumps(); break;
	case 'c': test_clone(); break;
	case 'm': test_shared(); break;
	}
}
