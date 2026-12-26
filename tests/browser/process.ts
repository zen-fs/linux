// SPDX-License-Identifier: LGPL-3.0-or-later
// Takes the place of Node's `process` in a browser, for the packages that expect one.
export const process = { env: {}, emitWarning: console.warn };
