// SPDX-License-Identifier: LGPL-3.0-or-later

/** Where the script that runs on the audio thread is. Bundlers have to put it next to what this ends up in. */
export const pcm_worklet: URL = new URL('./pcm_worklet.js', import.meta.url);
