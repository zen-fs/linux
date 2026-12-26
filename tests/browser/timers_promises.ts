// SPDX-License-Identifier: LGPL-3.0-or-later
// Takes the place of `node:timers/promises` in a browser.

/** Unlike a timeout, a message isn't held back after a few of them */
export function setImmediate<T>(value?: T): Promise<T> {
	const { port1, port2 } = new MessageChannel();
	return new Promise(resolve => {
		port1.onmessage = () => {
			port1.close();
			resolve(value as T);
		};
		port2.postMessage(undefined);
	});
}

/** @param delay in milliseconds */
export function setTimeout<T>(delay: number, value?: T): Promise<T> {
	return new Promise(resolve => globalThis.setTimeout(() => resolve(value as T), delay));
}
