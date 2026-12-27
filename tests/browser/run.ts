// SPDX-License-Identifier: LGPL-3.0-or-later
// Usage: node tests/browser/run.ts <command of a Chromium-based browser or Firefox> [test file...]
// Tests in here that need a browser end in `.browser.ts`, which keeps Node from running them.
import { wasm_entry } from '@zenfs/linux/arch/wasm32/entry';
import { pcm_worklet } from '@zenfs/linux/sound/webaudio/entry';
import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { text } from 'node:stream/consumers';
import { setTimeout } from 'node:timers/promises';
import type { FileResult } from './page.ts';

/** How long the browser has to run everything, in milliseconds */
const runTimeout = 300_000;

const [browser, ...only] = process.argv.slice(2);
if (!browser) {
	console.error('Which browser to use is missing, e.g. chromium');
	process.exit(2);
}

const tests = join(import.meta.dirname, '..');
const all = globSync(['*.test.ts', 'browser/*.{test,browser}.ts'], { cwd: tests }).sort();
const files = (only.length ? only.map(path => relative(tests, path)) : all).map(file => file.slice(0, -'.ts'.length));

const { outputFiles } = await build({
	absWorkingDir: tests,
	entryPoints: [
		...[...files, 'browser/page', 'browser/test', 'guest/main', 'guest/net'].map(file => ({ in: file + '.ts', out: file })),
		{ in: fileURLToPath(wasm_entry), out: 'wasm_entry' },
		{ in: fileURLToPath(pcm_worklet), out: 'pcm_worklet' },
	],
	outdir: '/',
	outbase: '.',
	write: false,
	bundle: true,
	splitting: true,
	format: 'esm',
	target: 'esnext',
	sourcemap: 'inline',
	define: { global: 'globalThis' },
	inject: ['browser/process.ts'],
	alias: {
		'node:assert/strict': './browser/assert.ts',
		'node:fs/promises': './browser/fs_promises.ts',
		'node:test': './browser/test.ts',
		'node:timers/promises': './browser/timers_promises.ts',
		'node:worker_threads': './browser/worker_threads.ts',
	},
});
const scripts = new Map(outputFiles.map(({ path, contents }) => [path, contents]));

/** Every module is bundled into something at the root, so that is where programs are looked for */
const programs = new Map(globSync('guest/*.wasm', { cwd: tests }).map(path => ['/' + basename(path), readFileSync(join(tests, path))]));

const done = Promise.withResolvers<void>();
let passed = 0;
let failed = 0;

function report({ file, results }: FileResult): void {
	const failures = results.filter(({ error }) => error);
	passed += results.length - failures.length;
	failed += failures.length;
	console.log(`${failures.length ? '✖' : '✔'} ${file} (${results.length - failures.length}/${results.length})`);
	for (const { name, error } of failures) console.log(`  ✖ ${name}\n${error!.replace(/^/gm, '      ')}`);
}

async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
	const { pathname } = new URL(request.url!, 'http://localhost');

	// `SharedArrayBuffer` is only there for pages that are isolated
	response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
	response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');

	switch (pathname) {
		case '/':
			response.setHeader('Content-Type', 'text/html');
			response.end('<!doctype html><meta charset="utf-8"><body><script type="module" src="/browser/page.js"></script>');
			return;
		case '/files':
			response.end(JSON.stringify(files));
			return;
		case '/result':
			report(JSON.parse(await text(request)) as FileResult);
			response.end();
			return;
		case '/done':
			response.end();
			done.resolve();
			return;
	}

	const program = programs.get(pathname);
	if (program) {
		response.setHeader('Content-Type', 'application/wasm');
		response.end(program);
		return;
	}

	const script = scripts.get(pathname.replace(/\.ts$/, '.js'));
	response.statusCode = script ? 200 : 404;
	response.setHeader('Content-Type', 'text/javascript');
	response.end(script);
}

const server = createServer((request, response) => void respond(request, response).catch(done.reject));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

const profile = mkdtempSync(join(tmpdir(), 'zenfs-linux-'));
const args = browser.includes('firefox')
	? ['--headless', '--no-remote', '--profile', profile, url]
	: ['--headless=new', '--no-first-run', '--disable-background-networking', `--user-data-dir=${profile}`, url];
const child = spawn(browser, args, { stdio: 'ignore' });

try {
	await Promise.race([
		done.promise,
		once(child, 'close').then(([code]) => Promise.reject(new Error(`${browser} exited with ${code}`))),
		setTimeout(runTimeout, undefined, { ref: false }).then(() => Promise.reject(new Error('The tests took too long'))),
	]);
} finally {
	if (child.pid && child.exitCode === null) {
		const closed = once(child, 'close');
		child.kill();
		await closed;
	}
	server.close();
	server.closeAllConnections();
	rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
