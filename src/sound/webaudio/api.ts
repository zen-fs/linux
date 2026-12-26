// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Errno } from 'kerium';
import { withErrno } from 'kerium';

/** What the exceptions of the Web Audio API and `getUserMedia` mean */
const audio_errors: Record<string, keyof typeof Errno> = {
	SecurityError: 'EPERM',
	NotAllowedError: 'EACCES',
	NotFoundError: 'ENODEV',
	NotReadableError: 'EBUSY',
	NotSupportedError: 'EINVAL',
	OverconstrainedError: 'EINVAL',
};

export function audio_error(error: unknown): Error {
	const { name, message, errno } = error as Error & { errno?: number };
	return errno === undefined ? withErrno(audio_errors[name] ?? 'EIO', message) : (error as Error);
}

/**
 * Get what the microphone records, as it is.
 * @param channels how many channels to record, if the microphone has that many
 */
export async function open_microphone(channels: number): Promise<MediaStream> {
	const { mediaDevices } = navigator as Partial<Navigator>;
	if (!mediaDevices) throw withErrno('ENODEV');

	try {
		return await mediaDevices.getUserMedia({
			audio: { channelCount: channels, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
		});
	} catch (error) {
		throw audio_error(error);
	}
}

export function close_microphone(media: MediaStream): void {
	for (const track of media.getTracks()) track.stop();
}
