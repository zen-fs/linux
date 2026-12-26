// SPDX-License-Identifier: LGPL-3.0-or-later
// Takes the place of `node:test` in a browser, with the parts of it that the tests use.
import { MockTimers } from './timers.ts';

export interface TestResult {
	name: string;
	/** The stack of the error the test failed with */
	error?: string;
}

class TestContext {
	public readonly mock = { timers: new MockTimers() };
}

type TestFunction = (context: TestContext) => unknown;
type Hook = () => unknown;

class Suite {
	public readonly before: Hook[] = [];
	public readonly after: Hook[] = [];
	public readonly beforeEach: Hook[] = [];
	public readonly afterEach: Hook[] = [];
	public readonly entries: (() => Promise<void>)[] = [];

	public readonly name: string;
	public readonly parent?: Suite;

	public constructor(name: string = '', parent?: Suite) {
		this.name = name;
		this.parent = parent;
	}
}

/** How long a test can take, in milliseconds */
const testTimeout = 30_000;

const root = new Suite();
let current = root;

const results: TestResult[] = [];

const { setTimeout, clearTimeout } = globalThis;

function describe_error(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	return error.stack?.includes(error.message) ? error.stack : `${error}\n${error.stack}`;
}

/** Do something, adding a result only if it fails or is a test */
async function attempt(name: string, is_test: boolean, action: () => unknown): Promise<void> {
	const { promise, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(new Error('The test took too long')), testTimeout);

	try {
		await Promise.race([action(), promise]);
		if (is_test) results.push({ name });
	} catch (error) {
		results.push({ name, error: describe_error(error) });
	} finally {
		clearTimeout(timer);
	}
}

function lineage(suite: Suite): Suite[] {
	return suite.parent ? [...lineage(suite.parent), suite] : [suite];
}

export function test(name: string, ...args: [TestFunction] | [options: { skip?: boolean }, TestFunction]): void {
	const [options, run] = args.length == 1 ? [{}, args[0]] : args;
	if (options.skip) return;

	const suite = current;
	const suites = lineage(suite);
	const full_name = [...suites.map(({ name }) => name), name].filter(Boolean).join(' > ');

	suite.entries.push(() =>
		attempt(full_name, true, async () => {
			const context = new TestContext();
			try {
				for (const { beforeEach } of suites) for (const hook of beforeEach) await hook();
				await run(context);
			} finally {
				context.mock.timers.reset();
				for (const { afterEach } of suites) for (const hook of afterEach) await hook();
			}
		})
	);
}

async function run_suite(suite: Suite): Promise<void> {
	await attempt(`${suite.name} (before)`, false, async () => {
		for (const hook of suite.before) await hook();
	});
	for (const entry of suite.entries) await entry();
	await attempt(`${suite.name} (after)`, false, async () => {
		for (const hook of suite.after) await hook();
	});
}

export function suite(name: string, define: () => void): void {
	const parent = current;
	const added = new Suite(name, parent);
	parent.entries.push(() => run_suite(added));

	current = added;
	try {
		define();
	} finally {
		current = parent;
	}
}

export const before = (hook: Hook): void => void current.before.push(hook);
export const after = (hook: Hook): void => void current.after.push(hook);
export const beforeEach = (hook: Hook): void => void current.beforeEach.push(hook);
export const afterEach = (hook: Hook): void => void current.afterEach.push(hook);

/** Run everything that was defined */
export async function run_tests(): Promise<TestResult[]> {
	await run_suite(root);
	return results;
}
