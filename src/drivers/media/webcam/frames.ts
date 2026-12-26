// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FrameSource } from './convert.js';

/** `lib.dom` doesn't have this, and neither does every browser */
type TrackProcessor = new (init: { track: MediaStreamTrack }) => { readonly readable: ReadableStream<VideoFrame> };

async function* processor_frames(Processor: TrackProcessor, track: MediaStreamTrack, signal: AbortSignal): AsyncGenerator<FrameSource> {
	const reader = new Processor({ track }).readable.getReader();
	const cancel = (): void => void reader.cancel().catch(() => {});
	signal.addEventListener('abort', cancel);

	try {
		while (!signal.aborted) {
			const { done, value } = await reader.read();
			if (done) return;
			try {
				yield value;
			} finally {
				value.close();
			}
		}
	} finally {
		signal.removeEventListener('abort', cancel);
		cancel();
	}
}

/** Play the track, and take what it shows. The browser doesn't do this for pages that nobody can see. */
async function* video_frames(track: MediaStreamTrack, signal: AbortSignal): AsyncGenerator<FrameSource> {
	const video = document.createElement('video');
	video.muted = video.playsInline = true;
	video.srcObject = new MediaStream([track]);

	const aborted = Promise.withResolvers<void>();
	const abort = (): void => aborted.resolve();
	signal.addEventListener('abort', abort);

	try {
		// This is rejected when playing stops first
		void video.play().catch(() => {});

		while (!signal.aborted) {
			const { promise, resolve } = Promise.withResolvers<unknown>();
			const callback = video.requestVideoFrameCallback(resolve);
			await Promise.race([promise, aborted.promise]);
			if (signal.aborted) return video.cancelVideoFrameCallback(callback);

			if (typeof VideoFrame == 'undefined') {
				yield video;
				continue;
			}

			const frame = new VideoFrame(video);
			try {
				yield frame;
			} finally {
				frame.close();
			}
		}
	} finally {
		signal.removeEventListener('abort', abort);
		video.srcObject = null;
	}
}

/** Everything that a camera captures until the signal aborts. A frame can only be used until the next one is asked for. */
export function track_frames(track: MediaStreamTrack, signal: AbortSignal): AsyncGenerator<FrameSource> {
	const { MediaStreamTrackProcessor: Processor } = globalThis as { MediaStreamTrackProcessor?: TrackProcessor };
	return Processor ? processor_frames(Processor, track, signal) : video_frames(track, signal);
}
