// SPDX-License-Identifier: LGPL-3.0-or-later
// What runs in the browser. Each file of tests gets a page of its own in a frame, and this is both that page and the one around it.
import type { TestResult } from './test.ts';

export interface FileResult {
	file: string;
	results: TestResult[];
}

/** How long a file of tests can take, in milliseconds */
const fileTimeout = 60_000;

async function run_file(file: string): Promise<TestResult[]> {
	const { promise, resolve } = Promise.withResolvers<TestResult[]>();

	const frame = document.createElement('iframe');
	const receive = ({ source, data }: MessageEvent<TestResult[]>): void => {
		if (source === frame.contentWindow) resolve(data);
	};
	addEventListener('message', receive);
	const timer = setTimeout(() => resolve([{ name: file, error: 'The tests never finished' }]), fileTimeout);

	frame.src = '/?file=' + encodeURIComponent(file);
	document.body.append(frame);

	try {
		return await promise;
	} finally {
		clearTimeout(timer);
		removeEventListener('message', receive);
		frame.remove();
	}
}

const file = new URLSearchParams(location.search).get('file');

if (file) {
	const report = (results: TestResult[]): void => parent.postMessage(results);

	try {
		await import(`/${file}.js`);
		const { run_tests } = (await import('/browser/test.js' as string)) as typeof import('./test.ts');
		report(await run_tests());
	} catch (error) {
		report([{ name: file, error: error instanceof Error ? `${error}\n${error.stack}` : String(error) }]);
	}
} else {
	const files = (await (await fetch('/files')).json()) as string[];
	for (const file of files) {
		const result: FileResult = { file, results: await run_file(file) };
		await fetch('/result', { method: 'POST', body: JSON.stringify(result) });
	}
	await fetch('/done', { method: 'POST' });
}
