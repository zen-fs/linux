// SPDX-License-Identifier: LGPL-3.0-or-later
import * as v4l2 from '@zenfs/linux/uapi/videodev2';
import type { FrameSize } from '../v4l2-core/dev.js';

/** The formats a camera's frames can have. Many programs only know the first one. */
export const pixel_formats: readonly number[] = [
	v4l2.PixelFormat.Yuyv,
	v4l2.PixelFormat.Nv12,
	v4l2.PixelFormat.Yuv420,
	v4l2.PixelFormat.Bgrx,
	v4l2.PixelFormat.Bgra,
	v4l2.PixelFormat.Rgbx,
	v4l2.PixelFormat.Rgba,
];

/** What the browser calls the formats with colors that aren't split into planes */
const rgb_formats: Record<number, VideoPixelFormat> = {
	[v4l2.PixelFormat.Bgrx]: 'BGRX',
	[v4l2.PixelFormat.Bgra]: 'BGRA',
	[v4l2.PixelFormat.Rgbx]: 'RGBX',
	[v4l2.PixelFormat.Rgba]: 'RGBA',
};

/** The distance between rows of the first plane in bytes */
export function bytes_per_line(pixelformat: number, { width }: FrameSize): number {
	if (rgb_formats[pixelformat]) return width * 4;
	return pixelformat == v4l2.PixelFormat.Yuyv ? width * 2 : width;
}

/** In bytes */
export function image_size(pixelformat: number, size: FrameSize): number {
	const bytes = bytes_per_line(pixelformat, size) * size.height;
	return pixelformat == v4l2.PixelFormat.Nv12 || pixelformat == v4l2.PixelFormat.Yuv420 ? bytes * 1.5 : bytes;
}

/** Part of the colors of an image */
interface ColorPlane {
	offset: number;
	/** The distance between rows in bytes */
	stride: number;
	/** The distance between samples in bytes */
	step: number;
}

/** An image with its brightness and colors apart */
interface PlanarImage {
	bytes: Uint8Array;
	luma: { offset: number; stride: number };
	blue: ColorPlane;
	red: ColorPlane;
	/** How many pixels share a color sample in each direction */
	shared: { x: number; y: number };
}

/** How many pixels share a color sample in each direction, for every format of the browser that has them apart */
const shared_colors: Partial<Record<VideoPixelFormat, PlanarImage['shared']>> = {
	I420: { x: 2, y: 2 },
	I420A: { x: 2, y: 2 },
	NV12: { x: 2, y: 2 },
	I422: { x: 2, y: 1 },
	I444: { x: 1, y: 1 },
};

function planar_image(bytes: Uint8Array, format: VideoPixelFormat, [luma, blue, red]: PlaneLayout[]): PlanarImage {
	const shared = shared_colors[format]!;
	if (format == 'NV12') return { bytes, luma, shared, blue: { ...blue, step: 2 }, red: { ...blue, offset: blue.offset + 1, step: 2 } };
	return { bytes, luma, shared, blue: { ...blue, step: 1 }, red: { ...red, step: 1 } };
}

/** Convert to Rec. 601 with a limited range, which is what V4L2 takes YUV to be unless a driver says otherwise */
function planar_from_rgba(pixels: Uint8ClampedArray, { width, height }: FrameSize): PlanarImage {
	const bytes = new Uint8Array(image_size(v4l2.PixelFormat.Yuv420, { width, height }));
	const layout = [
		{ offset: 0, stride: width },
		{ offset: width * height, stride: width / 2 },
		{ offset: width * height * 1.25, stride: width / 2 },
	];
	const [luma, blue, red] = layout;

	for (let y = 0, at = 0; y < height; y++) {
		for (let x = 0; x < width; x++, at += 4) {
			const r = pixels[at];
			const g = pixels[at + 1];
			const b = pixels[at + 2];
			bytes[luma.offset + y * width + x] = (66 * r + 129 * g + 25 * b + 4224) >> 8;
			if (x & 1 || y & 1) continue;
			const color = (y >> 1) * blue.stride + (x >> 1);
			bytes[blue.offset + color] = (-38 * r - 74 * g + 112 * b + 32896) >> 8;
			bytes[red.offset + color] = (112 * r - 94 * g - 18 * b + 32896) >> 8;
		}
	}

	return planar_image(bytes, 'I420', layout);
}

function write_colors({ bytes, shared }: PlanarImage, from: ColorPlane, into: Uint8Array, to: ColorPlane, { width, height }: FrameSize): void {
	const x_step = (2 / shared.x) * from.step;
	const y_step = (2 / shared.y) * from.stride;

	for (let y = 0; y < height / 2; y++) {
		let source = from.offset + y * y_step;
		let target = to.offset + y * to.stride;
		for (let x = 0; x < width / 2; x++, source += x_step, target += to.step) into[target] = bytes[source];
	}
}

function write_yuyv({ bytes, luma, blue, red, shared }: PlanarImage, { width, height }: FrameSize): Uint8Array {
	const into = new Uint8Array(width * height * 2);
	const color_step = (2 / shared.x) * blue.step;

	for (let y = 0, at = 0; y < height; y++) {
		const row = luma.offset + y * luma.stride;
		const color_row = Math.floor(y / shared.y) * blue.stride;
		for (let x = 0, color = color_row; x < width; x += 2, color += color_step, at += 4) {
			into[at] = bytes[row + x];
			into[at + 1] = bytes[blue.offset + color];
			into[at + 2] = bytes[row + x + 1];
			into[at + 3] = bytes[red.offset + color];
		}
	}

	return into;
}

function write_planar(image: PlanarImage, pixelformat: number, size: FrameSize): Uint8Array {
	if (pixelformat == v4l2.PixelFormat.Yuyv) return write_yuyv(image, size);

	const { width, height } = size;
	const { bytes, luma } = image;
	const into = new Uint8Array(image_size(pixelformat, size));
	for (let y = 0; y < height; y++) {
		const row = luma.offset + y * luma.stride;
		into.set(bytes.subarray(row, row + width), y * width);
	}

	const is_interleaved = pixelformat == v4l2.PixelFormat.Nv12;
	const colors = width * height;
	const stride = is_interleaved ? width : width / 2;
	const step = is_interleaved ? 2 : 1;
	write_colors(image, image.blue, into, { offset: colors, stride, step }, size);
	write_colors(image, image.red, into, { offset: is_interleaved ? colors + 1 : colors * 1.25, stride, step }, size);
	return into;
}

/** A frame, or a video that is showing one when the browser has no way to get at them */
export type FrameSource = VideoFrame | HTMLVideoElement;

/** `lib.dom` doesn't have `rotation` */
type RotatedFrame = VideoFrame & { readonly rotation?: number };

/** Whether the pixels of a frame are the ones that are wanted, without having to be cropped, scaled or turned */
function is_size({ visibleRect, displayWidth, displayHeight, rotation }: RotatedFrame, { width, height }: FrameSize): boolean {
	if (rotation || displayWidth != width || displayHeight != height) return false;
	return visibleRect?.width == width && visibleRect.height == height;
}

/** Copy the pixels of a frame @returns nothing when the browser can't */
async function copy_frame(frame: VideoFrame, pixelformat: number, size: FrameSize): Promise<Uint8Array | undefined> {
	if (!frame.format || !is_size(frame, size)) return;

	const format = rgb_formats[pixelformat];
	if (!format && !shared_colors[frame.format]) return;
	const options = format && format != frame.format ? { format } : {};

	let bytes: Uint8Array;
	try {
		bytes = new Uint8Array(frame.allocationSize(options));
	} catch {
		// The browser doesn't convert to this format
		return;
	}

	const layout = await frame.copyTo(bytes, options);
	return format ? bytes : write_planar(planar_image(bytes, frame.format, layout), pixelformat, size);
}

let canvas: OffscreenCanvas | undefined;

/** Draw a frame in the middle of an image that it fills, and get the pixels of that */
function draw_frame(source: FrameSource, { width, height }: FrameSize): Uint8ClampedArray {
	const [source_width, source_height] =
		'displayWidth' in source ? [source.displayWidth, source.displayHeight] : [source.videoWidth, source.videoHeight];

	canvas ??= new OffscreenCanvas(width, height);
	if (canvas.width != width || canvas.height != height) Object.assign(canvas, { width, height });

	const context = canvas.getContext('2d', { willReadFrequently: true })!;
	const scale = Math.max(width / source_width, height / source_height);
	const [drawn_width, drawn_height] = [source_width * scale, source_height * scale];
	context.drawImage(source, (width - drawn_width) / 2, (height - drawn_height) / 2, drawn_width, drawn_height);
	return context.getImageData(0, 0, width, height).data;
}

/** Get the pixels of a frame the way a program wants them. One with another size is scaled and cropped. */
export async function read_frame(source: FrameSource, pixelformat: number, size: FrameSize): Promise<Uint8Array> {
	const copied = 'copyTo' in source ? await copy_frame(source, pixelformat, size) : undefined;
	if (copied) return copied;

	const pixels = draw_frame(source, size);
	if (!rgb_formats[pixelformat]) return write_planar(planar_from_rgba(pixels, size), pixelformat, size);
	if (pixelformat == v4l2.PixelFormat.Bgrx || pixelformat == v4l2.PixelFormat.Bgra)
		for (let i = 0; i < pixels.length; i += 4) [pixels[i], pixels[i + 2]] = [pixels[i + 2], pixels[i]];
	return new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
}
