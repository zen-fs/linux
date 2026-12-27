// SPDX-License-Identifier: LGPL-3.0-or-later
// Takes the place of `node:fs/promises` in a browser.

export async function readFile(url: URL): Promise<ArrayBuffer> {
	const response = await fetch(url);
	if (!response.ok) throw new Error(`${url.pathname} is missing`);
	return response.arrayBuffer();
}
