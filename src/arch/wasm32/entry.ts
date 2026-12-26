// SPDX-License-Identifier: LGPL-3.0-or-later

/** Where the script for threads with a WebAssembly program is. Bundlers have to put it next to what this ends up in. */
export const wasm_entry: URL = new URL('./wasm_entry.js', import.meta.url);
