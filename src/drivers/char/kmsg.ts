// SPDX-License-Identifier: LGPL-3.0-or-later
/** The kernel log for programs, i.e. the part of `<linux>/kernel/printk/printk.c` behind `/dev/kmsg` */
import { withErrno } from 'kerium';
import type { Entry } from 'kerium/log';
import { entries, Level, log } from 'kerium/log';
import { decodeUTF8, encodeUTF8 } from 'utilium';
import type { FileOperations } from '../../fs/devtmpfs.js';
import { EPOLLERR, EPOLLIN } from '../../fs/devtmpfs.js';
import { WaitQueue } from '../../wait.js';

/** What a message is about, i.e. `LOG_KERN` and `LOG_USER`. The others only matter to programs. */
enum Facility {
	Kernel = 0,
	User = 1,
}

interface Message {
	facility: number;
	entry: Entry;
}

/** How many messages are kept */
const max_messages = 4096;

/** The longest message that can be written, i.e. `PRINTKRB_RECORD_MAX` */
const max_size = 1024;

const messages: Message[] = [];

/** The number of the first message that is still there */
let first = 0;

const log_wait = new WaitQueue();

/** What the message that is being logged is about */
let facility: Facility = Facility.Kernel;

entries.on('add', entry => {
	if (facility == Facility.Kernel && entry.level == Level.DEBUG) return;
	messages.push({ facility, entry });
	if (messages.length > max_messages) {
		messages.shift();
		first++;
	}
	log_wait.wake_up();
});

/** Replace what isn't printable, which has every byte of a character outside of ASCII */
function escape(text: string): string {
	let escaped = '';
	for (const byte of encodeUTF8(text)) {
		const is_printable = byte >= 0x20 && byte < 0x7f && byte != 0x5c;
		escaped += is_printable ? String.fromCharCode(byte) : '\\x' + byte.toString(16).padStart(2, '0');
	}
	return escaped;
}

interface Reader {
	/** The number of the message to read next */
	next: number;
}

export const kmsg_ops: FileOperations<Reader> = {
	stream: true,
	open(file) {
		file.private_data = { next: first };
	},
	read({ private_data: reader }, buffer, start, end) {
		if (reader.next < first) {
			reader.next = first;
			throw withErrno('EPIPE');
		}

		const { facility, entry } = messages[reader.next - first];
		const header = [(facility << 3) | entry.level, reader.next, Math.round(entry.elapsedMs * 1000), '-'].join(',');
		const record = encodeUTF8(`${header};${escape(entry.message)}\n`);
		reader.next++;
		if (record.byteLength > end - start) throw withErrno('EINVAL');
		buffer.set(record);
		return record.byteLength;
	},
	write(file, buffer) {
		if (buffer.byteLength > max_size) throw withErrno('EINVAL');

		const [prefix = '', priority = String(Level.WARN)] = /^<(\d+)>/.exec(decodeUTF8(buffer)) ?? [];
		const message = decodeUTF8(buffer).slice(prefix.length).replace(/\n$/, '');

		facility = Number(priority) >> 3 || Facility.User;
		try {
			log(Number(priority) & 7, message);
		} finally {
			facility = Facility.Kernel;
		}
	},
	poll({ private_data: { next } }) {
		if (next < first) return EPOLLIN | EPOLLERR;
		return next < first + messages.length ? EPOLLIN : 0;
	},
	poll_wait: () => log_wait,
	write_ready: () => true,
};
