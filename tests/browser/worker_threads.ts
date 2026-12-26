// SPDX-License-Identifier: LGPL-3.0-or-later
// Takes the place of `node:worker_threads` in a browser.

const in_worker = !('document' in globalThis);

function receive_worker_data(): Promise<unknown> {
	return new Promise(resolve => globalThis.addEventListener('message', event => resolve(event.data), { once: true }));
}

/** The first message to a worker is its data */
export const workerData: unknown = in_worker ? await receive_worker_data() : undefined;

export class Worker {
	protected readonly worker: globalThis.Worker;

	public constructor(url: URL, { workerData }: { workerData?: unknown } = {}) {
		this.worker = new globalThis.Worker(url, { type: 'module' });
		this.worker.postMessage(workerData);
	}

	public postMessage(message: unknown): void {
		this.worker.postMessage(message);
	}

	public terminate(): void {
		this.worker.terminate();
	}

	/** There is nothing in a browser that says when a worker exits */
	public on(event: string, handler: (value: unknown) => void): void {
		if (event == 'message') this.worker.addEventListener('message', ({ data }) => handler(data));
		if (event == 'error') this.worker.addEventListener('error', ({ message }) => handler(new Error(message)));
	}
}
