// SPDX-License-Identifier: LGPL-3.0-or-later
// A dynamic linker that can load one library, which is built out of this file as well

#define WALI(name) __attribute__((import_module("wali"), import_name(#name)))
typedef long long i64;

WALI(SYS_write) i64 write(int fd, const void *data, int length);
WALI(SYS_fork) i64 fork(void);
WALI(SYS_wait4) i64 wait4(int pid, int *status, int options, void *usage);
WALI(SYS_exit_group) i64 exit_group(int code);

static void print(const char *text, int number) {
	char line[64];
	int length = 0, digits = 1;
	while (*text) line[length++] = *text++;
	line[length++] = ' ';
	if (number < 0) line[length++] = '-', number = -number;
	while (number / digits >= 10) digits *= 10;
	for (; digits; digits /= 10) line[length++] = '0' + number / digits % 10;
	line[length++] = '\n';
	write(1, line, length);
}

#ifdef LIBRARY

extern int shared;
int twice(int number);
static int calls = 40;

static int count(int number) {
	calls++;
	shared = twice(number);
	if (fork()) {
		int status;
		wait4(-1, &status, 0, 0);
		return status >> 8;
	}
	print("child", calls + shared);
	return calls;
}

__attribute__((visibility("default"))) int (*const functions[])(int) = {count};

__asm__(".section .custom_section.interp,\"\",@\n.ascii \"/lib/linker\"\n.text");

#else

WALI(SYS_read) i64 read(int fd, void *data, int length);
WALI(__dl_load) int dl_load(const void *image, int length, const void *values, int count);

enum { FROM_HOST, FROM_INSTANCE, CONSTANT, VARIABLE };
struct import_value {
	int from, value, instance;
};

int shared = 1;
static char image[65536], data[65536] __attribute__((aligned(16)));

__attribute__((export_name("twice"))) int twice(int number) { return number * 2; }
/* Which export that is */
enum { TWICE = 0 };

static int no_function(int number) { return number; }
int (*volatile table[])(int) = {no_function};

static int is_same(const char *text, const char *other, int length) {
	for (int i = 0; i < length; i++) if (text[i] != other[i]) return 0;
	return !other[length];
}

static const char *at = image + 8;

static int number(void) {
	int value = 0, shift = 0;
	do value |= (*at & 0x7f) << shift, shift += 7; while (*at++ & 0x80);
	return value;
}

static void skip_limits(void) {
	int flags = number();
	number();
	if (flags & 1) number();
}

/* Decide what the library gets for its imports @returns how many there are */
static int resolve(struct import_value *values) {
	enum { FUNCTION, TABLE, MEMORY, GLOBAL, IMPORT_SECTION = 2 };
	while (*at++ != IMPORT_SECTION) {
		int size = number();
		at += size;
	}
	number();

	int count = number();
	for (int i = 0; i < count; i++) {
		int length = number();
		at += length;
		length = number();
		if (is_same(at, "__memory_base", length)) values[i] = (struct import_value){CONSTANT, (int)data};
		if (is_same(at, "__table_base", length)) values[i] = (struct import_value){CONSTANT, (int)table[0]};
		if (is_same(at, "shared", length)) values[i] = (struct import_value){VARIABLE, (int)&shared};
		if (is_same(at, "twice", length)) values[i] = (struct import_value){FROM_INSTANCE, TWICE, 1};
		at += length;

		switch (*at++) {
		case FUNCTION: number(); break;
		case TABLE: at++, skip_limits(); break;
		case MEMORY: skip_limits(); break;
		case GLOBAL: at += 2;
		}
	}
	return count;
}

__attribute__((export_name("_start"))) void _start(int *auxiliary) {
	int fd = -1;
	for (; *auxiliary; auxiliary += 2) if (*auxiliary == 2) fd = auxiliary[1];
	if (fd < 0) {
		print("no program", fd);
		exit_group(1);
	}

	int length = 0, part;
	while ((part = read(fd, image + length, sizeof image - length)) > 0) length += part;

	print("invalid", dl_load(image, 4, 0, 0));
	print("wrong count", dl_load(image, length, 0, 0));

	struct import_value values[32] = {};
	int count = resolve(values);
	print("loaded", dl_load(image, length, values, count));
	int result = table[0](21);
	print("returned", result);
	print("shared", shared);
	exit_group(result);
}

#endif
