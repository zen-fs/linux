// SPDX-License-Identifier: LGPL-3.0-or-later
import { Module } from '../../../module.js';
import { videodev_exit, videodev_init } from './dev.js';

export * from '../common/videobuf2.js';
export * from './ctrls.js';
export * from './dev.js';
export * from './event.js';

/** The part of Video for Linux that every video driver needs */
export const videodev: Module = new Module({
	name: 'videodev',
	description: 'Video4Linux2 core driver',
	license: 'LGPL-3.0-or-later',
	init: videodev_init,
	exit: videodev_exit,
});
