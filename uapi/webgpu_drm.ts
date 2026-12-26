// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The ioctls of the `webgpu` DRM driver, which `src/drivers/gpu/drm/webgpu/readme.md` documents.
 *
 * The numbers of constants are the ones in `webgpu.h`, with 0 for the default. Their names are the ones WebGPU has.
 */
import { struct, types as t } from 'memium';
import { cstring } from './abi.js';
import { define_drm_ioctl, DRM_COMMAND_BASE, DRM_IOW, DRM_IOWR } from './drm.js';
import type { StructValue } from './ioctl.js';

/** What `DRM_IOCTL_WEBGPU_QUERY` can ask for */
export enum GpuQuery {
	/** {@link DrmWebgpuInfo} */
	Info = 1,
	/** The {@link GpuFeature} that there are, with 32 bits each */
	Features = 2,
	/** {@link DrmWebgpuLimits} */
	Limits = 3,
	/** {@link DrmWebgpuError}. Reading it clears it. */
	Error = 4,
}

export class DrmWebgpuQuery extends struct('drm_webgpu_query', {
	/** {@link GpuQuery} */
	query: t.uint32,
	/** How many bytes fit at `data`. Set to how many there are. */
	size: t.uint32,
	data: t.uint64,
}) {}

export class DrmWebgpuInfo extends struct('drm_webgpu_info', {
	vendor: cstring(64),
	architecture: cstring(64),
	device: cstring(64),
	description: cstring(256),
	subgroup_min_size: t.uint32,
	subgroup_max_size: t.uint32,
	/** 1 when the CPU does everything */
	is_fallback: t.uint32,
	pad: t.uint32,
}) {}

/** The fields have the names that WebGPU has for them. Limits that the browser doesn't know are 0. */
export class DrmWebgpuLimits extends struct('drm_webgpu_limits', {
	maxTextureDimension1D: t.uint32,
	maxTextureDimension2D: t.uint32,
	maxTextureDimension3D: t.uint32,
	maxTextureArrayLayers: t.uint32,
	maxBindGroups: t.uint32,
	maxBindGroupsPlusVertexBuffers: t.uint32,
	maxBindingsPerBindGroup: t.uint32,
	maxDynamicUniformBuffersPerPipelineLayout: t.uint32,
	maxDynamicStorageBuffersPerPipelineLayout: t.uint32,
	maxSampledTexturesPerShaderStage: t.uint32,
	maxSamplersPerShaderStage: t.uint32,
	maxStorageBuffersPerShaderStage: t.uint32,
	maxStorageTexturesPerShaderStage: t.uint32,
	maxUniformBuffersPerShaderStage: t.uint32,
	maxUniformBufferBindingSize: t.uint64,
	maxStorageBufferBindingSize: t.uint64,
	maxBufferSize: t.uint64,
	minUniformBufferOffsetAlignment: t.uint32,
	minStorageBufferOffsetAlignment: t.uint32,
	maxVertexBuffers: t.uint32,
	maxVertexAttributes: t.uint32,
	maxVertexBufferArrayStride: t.uint32,
	maxInterStageShaderVariables: t.uint32,
	maxColorAttachments: t.uint32,
	maxColorAttachmentBytesPerSample: t.uint32,
	maxComputeWorkgroupStorageSize: t.uint32,
	maxComputeInvocationsPerWorkgroup: t.uint32,
	maxComputeWorkgroupSizeX: t.uint32,
	maxComputeWorkgroupSizeY: t.uint32,
	maxComputeWorkgroupSizeZ: t.uint32,
	maxComputeWorkgroupsPerDimension: t.uint32,
}) {}

/** The first thing that went wrong since the last time this was read */
export class DrmWebgpuError extends struct('drm_webgpu_error', {
	/** The submission that failed, or 0 when it was something else */
	sequence: t.uint64,
	/** An errno, or 0 when nothing went wrong */
	code: t.uint32,
	/** How many things went wrong */
	count: t.uint32,
	/** What the browser said, cut short if it doesn't fit */
	message: cstring(1008),
}) {}

/** What `DRM_IOCTL_WEBGPU_CREATE` can make */
export enum GpuObjectType {
	/** {@link DrmWebgpuBuffer}, with a GEM handle */
	Buffer = 1,
	/** {@link DrmWebgpuTexture}, with a GEM handle */
	Texture = 2,
	TextureView = 3,
	Sampler = 4,
	ShaderModule = 5,
	BindGroupLayout = 6,
	BindGroup = 7,
	PipelineLayout = 8,
	ComputePipeline = 9,
	RenderPipeline = 10,
	QuerySet = 11,
}

export enum GpuCreateFlag {
	/** Don't wait to find out whether it worked. Using an object that didn't fails. */
	Async = 1 << 0,
}

export class DrmWebgpuCreate extends struct('drm_webgpu_create', {
	/** {@link GpuObjectType} */
	type: t.uint32,
	/** {@link GpuCreateFlag} */
	flags: t.uint32,
	/** The structure for the type, and after it everything that it refers to */
	data: t.uint64,
	/** How many bytes there are at `data` */
	size: t.uint32,
	/** How many of them are the structure */
	struct_size: t.uint32,
	/** Set to the handle */
	handle: t.uint32,
	pad: t.uint32,
}) {}

/** For what doesn't have a GEM handle */
export class DrmWebgpuDestroy extends struct('drm_webgpu_destroy', { handle: t.uint32, pad: t.uint32 }) {}

export class DrmWebgpuMmapOffset extends struct('drm_webgpu_mmap_offset', {
	/** The GEM handle of a buffer */
	handle: t.uint32,
	pad: t.uint32,
	/** Set to what `mmap` takes */
	offset: t.uint64,
}) {}

export enum GpuSyncFlag {
	/** Start after the fence of the sync object */
	Wait = 1 << 0,
	/** Give the sync object a fence for when the submission is done */
	Signal = 1 << 1,
}

export class DrmWebgpuSync extends struct('drm_webgpu_sync', {
	/** A sync object */
	handle: t.uint32,
	/** {@link GpuSyncFlag} */
	flags: t.uint32,
	/** A point on its timeline, or 0 when it doesn't have one */
	point: t.uint64,
}) {}

export enum GpuRangeFlag {
	/** Copy from the mapping to the buffer before the commands */
	Upload = 1 << 0,
	/** Copy from the buffer to the mapping after the commands */
	Download = 1 << 1,
}

/** A part of a buffer that has to be the same in the mapping */
export class DrmWebgpuRange extends struct('drm_webgpu_range', {
	/** The GEM handle of a buffer */
	handle: t.uint32,
	/** {@link GpuRangeFlag} */
	flags: t.uint32,
	/** In bytes, like `size`. Both have to be multiples of 4. */
	offset: t.uint64,
	size: t.uint64,
}) {}

export class DrmWebgpuSubmit extends struct('drm_webgpu_submit', {
	/** {@link GpuCommand}s one after another */
	commands: t.uint64,
	/** {@link DrmWebgpuSync} */
	syncs: t.uint64,
	/** {@link DrmWebgpuRange} */
	ranges: t.uint64,
	/** In bytes */
	commands_size: t.uint32,
	sync_count: t.uint32,
	/** The size of each element of `syncs` in bytes */
	sync_stride: t.uint32,
	range_count: t.uint32,
	/** The size of each element of `ranges` in bytes */
	range_stride: t.uint32,
	flags: t.uint32,
	/** Set to the number that `DrmWebgpuError` has for the submission */
	sequence: t.uint64,
}) {}

/** `DRM_IOCTL_WEBGPU_*` */
export enum DrmWebgpuCommand {
	Query = DRM_IOWR(DRM_COMMAND_BASE + 0x00, DrmWebgpuQuery.size),
	Create = DRM_IOWR(DRM_COMMAND_BASE + 0x01, DrmWebgpuCreate.size),
	Destroy = DRM_IOW(DRM_COMMAND_BASE + 0x02, DrmWebgpuDestroy.size),
	MmapOffset = DRM_IOWR(DRM_COMMAND_BASE + 0x03, DrmWebgpuMmapOffset.size),
	Submit = DRM_IOWR(DRM_COMMAND_BASE + 0x04, DrmWebgpuSubmit.size),
}

export type DrmWebgpuCreateRequest = Omit<StructValue<DrmWebgpuCreate>, 'data'> & { data?: Uint8Array };

export type DrmWebgpuSubmitRequest = Omit<StructValue<DrmWebgpuSubmit>, 'commands' | 'syncs' | 'ranges'> & {
	commands?: Uint8Array;
	syncs?: Uint8Array;
	ranges?: Uint8Array;
};

/** The most bytes that a descriptor or the commands of a submission can have */
export const maxGpuDataSize = 256 * 1024 * 1024;

/** The most sync objects or ranges that a submission can have */
export const maxGpuSubmitCount = 65536;

define_drm_ioctl(DrmWebgpuCommand.Query, DrmWebgpuQuery, { data: { type: Uint8Array, count: 'size', out: true } });
define_drm_ioctl(DrmWebgpuCommand.Create, DrmWebgpuCreate, { data: { type: Uint8Array, count: 'size', max: maxGpuDataSize } });
define_drm_ioctl(DrmWebgpuCommand.Destroy, DrmWebgpuDestroy);
define_drm_ioctl(DrmWebgpuCommand.MmapOffset, DrmWebgpuMmapOffset);
define_drm_ioctl(DrmWebgpuCommand.Submit, DrmWebgpuSubmit, {
	commands: { type: Uint8Array, count: 'commands_size', max: maxGpuDataSize },
	syncs: { type: Uint8Array, count: 'sync_count', stride: 'sync_stride', max: maxGpuSubmitCount },
	ranges: { type: Uint8Array, count: 'range_count', stride: 'range_stride', max: maxGpuSubmitCount },
});

/*
 * What is in the data of an object or a command.
 * Everything a structure refers to is in the same data, and offsets are from where the structure starts.
 */

export class GpuArrayRef extends struct('drm_webgpu_array', {
	/** In bytes */
	offset: t.uint32,
	count: t.uint32,
	/** The size of each element in bytes */
	stride: t.uint32,
}) {}

/** UTF-8 without a NUL */
export class GpuStringRef extends struct('drm_webgpu_string', {
	/** In bytes, like `length` */
	offset: t.uint32,
	length: t.uint32,
}) {}

export enum GpuFeature {
	'core-features-and-limits' = 1,
	'depth-clip-control' = 2,
	'depth32float-stencil8' = 3,
	'texture-compression-bc' = 4,
	'texture-compression-bc-sliced-3d' = 5,
	'texture-compression-etc2' = 6,
	'texture-compression-astc' = 7,
	'texture-compression-astc-sliced-3d' = 8,
	'timestamp-query' = 9,
	'indirect-first-instance' = 10,
	'shader-f16' = 11,
	'rg11b10ufloat-renderable' = 12,
	'bgra8unorm-storage' = 13,
	'float32-filterable' = 14,
	'float32-blendable' = 15,
	'clip-distances' = 16,
	'dual-source-blending' = 17,
	subgroups = 18,
	'texture-formats-tier1' = 19,
	'texture-formats-tier2' = 20,
	'primitive-index' = 21,
	'texture-component-swizzle' = 22,
	'subgroup-size-control' = 23,
	'texture-compression-unaligned' = 24,
	'atomic-vec2u-min-max' = 25,
}

export enum GpuTextureFormat {
	r8unorm = 1,
	r8snorm = 2,
	r8uint = 3,
	r8sint = 4,
	r16unorm = 5,
	r16snorm = 6,
	r16uint = 7,
	r16sint = 8,
	r16float = 9,
	rg8unorm = 10,
	rg8snorm = 11,
	rg8uint = 12,
	rg8sint = 13,
	r32float = 14,
	r32uint = 15,
	r32sint = 16,
	rg16unorm = 17,
	rg16snorm = 18,
	rg16uint = 19,
	rg16sint = 20,
	rg16float = 21,
	rgba8unorm = 22,
	'rgba8unorm-srgb' = 23,
	rgba8snorm = 24,
	rgba8uint = 25,
	rgba8sint = 26,
	bgra8unorm = 27,
	'bgra8unorm-srgb' = 28,
	rgb10a2uint = 29,
	rgb10a2unorm = 30,
	rg11b10ufloat = 31,
	rgb9e5ufloat = 32,
	rg32float = 33,
	rg32uint = 34,
	rg32sint = 35,
	rgba16unorm = 36,
	rgba16snorm = 37,
	rgba16uint = 38,
	rgba16sint = 39,
	rgba16float = 40,
	rgba32float = 41,
	rgba32uint = 42,
	rgba32sint = 43,
	stencil8 = 44,
	depth16unorm = 45,
	depth24plus = 46,
	'depth24plus-stencil8' = 47,
	depth32float = 48,
	'depth32float-stencil8' = 49,
	'bc1-rgba-unorm' = 50,
	'bc1-rgba-unorm-srgb' = 51,
	'bc2-rgba-unorm' = 52,
	'bc2-rgba-unorm-srgb' = 53,
	'bc3-rgba-unorm' = 54,
	'bc3-rgba-unorm-srgb' = 55,
	'bc4-r-unorm' = 56,
	'bc4-r-snorm' = 57,
	'bc5-rg-unorm' = 58,
	'bc5-rg-snorm' = 59,
	'bc6h-rgb-ufloat' = 60,
	'bc6h-rgb-float' = 61,
	'bc7-rgba-unorm' = 62,
	'bc7-rgba-unorm-srgb' = 63,
	'etc2-rgb8unorm' = 64,
	'etc2-rgb8unorm-srgb' = 65,
	'etc2-rgb8a1unorm' = 66,
	'etc2-rgb8a1unorm-srgb' = 67,
	'etc2-rgba8unorm' = 68,
	'etc2-rgba8unorm-srgb' = 69,
	'eac-r11unorm' = 70,
	'eac-r11snorm' = 71,
	'eac-rg11unorm' = 72,
	'eac-rg11snorm' = 73,
	'astc-4x4-unorm' = 74,
	'astc-4x4-unorm-srgb' = 75,
	'astc-5x4-unorm' = 76,
	'astc-5x4-unorm-srgb' = 77,
	'astc-5x5-unorm' = 78,
	'astc-5x5-unorm-srgb' = 79,
	'astc-6x5-unorm' = 80,
	'astc-6x5-unorm-srgb' = 81,
	'astc-6x6-unorm' = 82,
	'astc-6x6-unorm-srgb' = 83,
	'astc-8x5-unorm' = 84,
	'astc-8x5-unorm-srgb' = 85,
	'astc-8x6-unorm' = 86,
	'astc-8x6-unorm-srgb' = 87,
	'astc-8x8-unorm' = 88,
	'astc-8x8-unorm-srgb' = 89,
	'astc-10x5-unorm' = 90,
	'astc-10x5-unorm-srgb' = 91,
	'astc-10x6-unorm' = 92,
	'astc-10x6-unorm-srgb' = 93,
	'astc-10x8-unorm' = 94,
	'astc-10x8-unorm-srgb' = 95,
	'astc-10x10-unorm' = 96,
	'astc-10x10-unorm-srgb' = 97,
	'astc-12x10-unorm' = 98,
	'astc-12x10-unorm-srgb' = 99,
	'astc-12x12-unorm' = 100,
	'astc-12x12-unorm-srgb' = 101,
}

export enum GpuVertexFormat {
	uint8 = 1,
	uint8x2 = 2,
	uint8x4 = 3,
	sint8 = 4,
	sint8x2 = 5,
	sint8x4 = 6,
	unorm8 = 7,
	unorm8x2 = 8,
	unorm8x4 = 9,
	snorm8 = 10,
	snorm8x2 = 11,
	snorm8x4 = 12,
	uint16 = 13,
	uint16x2 = 14,
	uint16x4 = 15,
	sint16 = 16,
	sint16x2 = 17,
	sint16x4 = 18,
	unorm16 = 19,
	unorm16x2 = 20,
	unorm16x4 = 21,
	snorm16 = 22,
	snorm16x2 = 23,
	snorm16x4 = 24,
	float16 = 25,
	float16x2 = 26,
	float16x4 = 27,
	float32 = 28,
	float32x2 = 29,
	float32x3 = 30,
	float32x4 = 31,
	uint32 = 32,
	uint32x2 = 33,
	uint32x3 = 34,
	uint32x4 = 35,
	sint32 = 36,
	sint32x2 = 37,
	sint32x3 = 38,
	sint32x4 = 39,
	'unorm10-10-10-2' = 40,
	'unorm8x4-bgra' = 41,
	'snorm10-10-10-2' = 42,
}

export enum GpuTextureDimension {
	'1d' = 1,
	'2d' = 2,
	'3d' = 3,
}

export enum GpuTextureViewDimension {
	'1d' = 1,
	'2d' = 2,
	'2d-array' = 3,
	cube = 4,
	'cube-array' = 5,
	'3d' = 6,
}

export enum GpuTextureAspect {
	all = 1,
	'stencil-only' = 2,
	'depth-only' = 3,
}

export enum GpuAddressMode {
	'clamp-to-edge' = 1,
	repeat = 2,
	'mirror-repeat' = 3,
}

export enum GpuFilterMode {
	nearest = 1,
	linear = 2,
}

export enum GpuCompareFunction {
	never = 1,
	less = 2,
	equal = 3,
	'less-equal' = 4,
	greater = 5,
	'not-equal' = 6,
	'greater-equal' = 7,
	always = 8,
}

export enum GpuBufferBindingType {
	uniform = 2,
	storage = 3,
	'read-only-storage' = 4,
}

export enum GpuSamplerBindingType {
	filtering = 2,
	'non-filtering' = 3,
	comparison = 4,
}

export enum GpuTextureSampleType {
	float = 2,
	'unfilterable-float' = 3,
	depth = 4,
	sint = 5,
	uint = 6,
}

export enum GpuStorageTextureAccess {
	'write-only' = 2,
	'read-only' = 3,
	'read-write' = 4,
}

export enum GpuPrimitiveTopology {
	'point-list' = 1,
	'line-list' = 2,
	'line-strip' = 3,
	'triangle-list' = 4,
	'triangle-strip' = 5,
}

export enum GpuIndexFormat {
	uint16 = 1,
	uint32 = 2,
}

export enum GpuFrontFace {
	ccw = 1,
	cw = 2,
}

export enum GpuCullMode {
	none = 1,
	front = 2,
	back = 3,
}

export enum GpuVertexStepMode {
	vertex = 1,
	instance = 2,
}

export enum GpuStencilOperation {
	keep = 1,
	zero = 2,
	replace = 3,
	invert = 4,
	'increment-clamp' = 5,
	'decrement-clamp' = 6,
	'increment-wrap' = 7,
	'decrement-wrap' = 8,
}

export enum GpuBlendFactor {
	zero = 1,
	one = 2,
	src = 3,
	'one-minus-src' = 4,
	'src-alpha' = 5,
	'one-minus-src-alpha' = 6,
	dst = 7,
	'one-minus-dst' = 8,
	'dst-alpha' = 9,
	'one-minus-dst-alpha' = 10,
	'src-alpha-saturated' = 11,
	constant = 12,
	'one-minus-constant' = 13,
	src1 = 14,
	'one-minus-src1' = 15,
	'src1-alpha' = 16,
	'one-minus-src1-alpha' = 17,
}

export enum GpuBlendOperation {
	add = 1,
	subtract = 2,
	'reverse-subtract' = 3,
	min = 4,
	max = 5,
}

export enum GpuLoadOp {
	load = 1,
	clear = 2,
}

export enum GpuStoreOp {
	store = 1,
	discard = 2,
}

export enum GpuQueryType {
	occlusion = 1,
	timestamp = 2,
}

export class DrmWebgpuBuffer extends struct('drm_webgpu_buffer', {
	/** In bytes, which has to be a multiple of 4 */
	size: t.uint64,
	/** `GPUBufferUsage`, without the ones for mapping. Any buffer can be mapped with `mmap`. */
	usage: t.uint32,
	pad: t.uint32,
}) {}

export class DrmWebgpuTexture extends struct('drm_webgpu_texture', {
	width: t.uint32,
	height: t.uint32,
	depth_or_layers: t.uint32,
	/** 0 for 1, like `sample_count` */
	mip_level_count: t.uint32,
	sample_count: t.uint32,
	/** {@link GpuTextureDimension} */
	dimension: t.uint32,
	/** {@link GpuTextureFormat} */
	format: t.uint32,
	/** `GPUTextureUsage` */
	usage: t.uint32,
	/** The other {@link GpuTextureFormat} that views can have, with 32 bits each */
	view_formats: GpuArrayRef,
	pad: t.uint32,
}) {}

export class DrmWebgpuTextureView extends struct('drm_webgpu_texture_view', {
	/** A GEM handle */
	texture: t.uint32,
	/** {@link GpuTextureFormat} */
	format: t.uint32,
	/** {@link GpuTextureViewDimension} */
	dimension: t.uint32,
	/** {@link GpuTextureAspect} */
	aspect: t.uint32,
	base_mip_level: t.uint32,
	/** 0 for the rest, like `array_layer_count` */
	mip_level_count: t.uint32,
	base_array_layer: t.uint32,
	array_layer_count: t.uint32,
	/** 0 for what the texture has */
	usage: t.uint32,
	pad: t.uint32,
}) {}

export class DrmWebgpuSampler extends struct('drm_webgpu_sampler', {
	/** {@link GpuAddressMode} */
	address_mode_u: t.uint32,
	address_mode_v: t.uint32,
	address_mode_w: t.uint32,
	/** {@link GpuFilterMode} */
	mag_filter: t.uint32,
	min_filter: t.uint32,
	mipmap_filter: t.uint32,
	lod_min_clamp: t.float32,
	lod_max_clamp: t.float32,
	/** {@link GpuCompareFunction}, or 0 for a sampler that doesn't compare */
	compare: t.uint32,
	/** 0 for 1 */
	max_anisotropy: t.uint32,
}) {}

export class DrmWebgpuShaderModule extends struct('drm_webgpu_shader_module', {
	/** WGSL */
	code: GpuStringRef,
}) {}

/** What a binding is */
export enum GpuBindingType {
	Buffer = 1,
	Sampler = 2,
	Texture = 3,
	StorageTexture = 4,
}

export enum GpuBindingFlag {
	/** For buffers */
	DynamicOffset = 1 << 0,
	/** For textures */
	Multisampled = 1 << 1,
}

export class GpuBindGroupLayoutEntry extends struct('drm_webgpu_bind_group_layout_entry', {
	binding: t.uint32,
	/** `GPUShaderStage` */
	visibility: t.uint32,
	/** {@link GpuBindingType} */
	type: t.uint32,
	/** {@link GpuBufferBindingType}, {@link GpuSamplerBindingType}, {@link GpuTextureSampleType} or {@link GpuStorageTextureAccess} */
	kind: t.uint32,
	/** {@link GpuBindingFlag} */
	flags: t.uint32,
	/** {@link GpuTextureViewDimension} for textures and storage textures */
	view_dimension: t.uint32,
	/** {@link GpuTextureFormat} for storage textures */
	format: t.uint32,
	pad: t.uint32,
	/** For buffers, in bytes */
	min_binding_size: t.uint64,
}) {}

export class DrmWebgpuBindGroupLayout extends struct('drm_webgpu_bind_group_layout', {
	/** {@link GpuBindGroupLayoutEntry} */
	entries: GpuArrayRef,
	/** Take the layout from this pipeline instead of `entries`, unless it is 0 */
	pipeline: t.uint32,
	/** Which of the layouts of the pipeline to take */
	index: t.uint32,
	pad: t.uint32,
}) {}

export class GpuBindGroupEntry extends struct('drm_webgpu_bind_group_entry', {
	binding: t.uint32,
	/** {@link GpuBindingType}, where storage textures are textures */
	type: t.uint32,
	/** The GEM handle of a buffer, or a sampler or texture view */
	handle: t.uint32,
	pad: t.uint32,
	/** For buffers, in bytes */
	offset: t.uint64,
	/** For buffers, in bytes, or 0 for the rest of it */
	size: t.uint64,
}) {}

export class DrmWebgpuBindGroup extends struct('drm_webgpu_bind_group', {
	layout: t.uint32,
	/** {@link GpuBindGroupEntry} */
	entries: GpuArrayRef,
}) {}

export class DrmWebgpuPipelineLayout extends struct('drm_webgpu_pipeline_layout', {
	/** Handles of bind group layouts with 32 bits each, where 0 is a group that isn't used */
	bind_group_layouts: GpuArrayRef,
	pad: t.uint32,
}) {}

/** The value of an `override` in a shader */
export class GpuConstant extends struct('drm_webgpu_constant', { name: GpuStringRef, value: t.float64 }) {}

export class GpuProgrammableStage extends struct('drm_webgpu_programmable_stage', {
	module: t.uint32,
	/** Can be empty when the module only has one for the stage */
	entry_point: GpuStringRef,
	/** {@link GpuConstant} */
	constants: GpuArrayRef,
}) {}

export class DrmWebgpuComputePipeline extends struct('drm_webgpu_compute_pipeline', {
	/** 0 to have one made from the shader */
	layout: t.uint32,
	compute: GpuProgrammableStage,
	pad: t.uint32,
}) {}

export class GpuVertexAttribute extends struct('drm_webgpu_vertex_attribute', {
	/** {@link GpuVertexFormat} */
	format: t.uint32,
	shader_location: t.uint32,
	/** In bytes */
	offset: t.uint64,
}) {}

/** One where everything is 0 is a slot that isn't used */
export class GpuVertexBufferLayout extends struct('drm_webgpu_vertex_buffer_layout', {
	/** In bytes */
	array_stride: t.uint64,
	/** {@link GpuVertexStepMode} */
	step_mode: t.uint32,
	/** {@link GpuVertexAttribute} */
	attributes: GpuArrayRef,
}) {}

export class GpuBlendComponent extends struct('drm_webgpu_blend_component', {
	/** {@link GpuBlendFactor} */
	src_factor: t.uint32,
	dst_factor: t.uint32,
	/** {@link GpuBlendOperation} */
	operation: t.uint32,
}) {}

export enum GpuColorTargetFlag {
	/** Use `color` and `alpha` */
	Blend = 1 << 0,
}

export class GpuColorTarget extends struct('drm_webgpu_color_target', {
	/** {@link GpuTextureFormat}, or 0 for an attachment that isn't used */
	format: t.uint32,
	/** `GPUColorWrite`, where 0 is nothing */
	write_mask: t.uint32,
	/** {@link GpuColorTargetFlag} */
	flags: t.uint32,
	color: GpuBlendComponent,
	alpha: GpuBlendComponent,
	pad: t.uint32,
}) {}

export class GpuStencilFace extends struct('drm_webgpu_stencil_face', {
	/** {@link GpuCompareFunction} */
	compare: t.uint32,
	/** {@link GpuStencilOperation} */
	fail_operation: t.uint32,
	depth_fail_operation: t.uint32,
	pass_operation: t.uint32,
}) {}

export enum GpuRenderPipelineFlag {
	UnclippedDepth = 1 << 0,
	AlphaToCoverage = 1 << 1,
	DepthWrite = 1 << 2,
}

export class DrmWebgpuRenderPipeline extends struct('drm_webgpu_render_pipeline', {
	/** 0 to have one made from the shaders */
	layout: t.uint32,
	/** {@link GpuRenderPipelineFlag} */
	flags: t.uint32,
	/** {@link GpuPrimitiveTopology} */
	topology: t.uint32,
	/** {@link GpuIndexFormat} */
	strip_index_format: t.uint32,
	/** {@link GpuFrontFace} */
	front_face: t.uint32,
	/** {@link GpuCullMode} */
	cull_mode: t.uint32,
	/** 0 for 1 */
	sample_count: t.uint32,
	/** Usually `0xffffffff` */
	sample_mask: t.uint32,
	vertex: GpuProgrammableStage,
	/** Nothing is drawn when its module is 0 */
	fragment: GpuProgrammableStage,
	/** {@link GpuVertexBufferLayout} */
	vertex_buffers: GpuArrayRef,
	/** {@link GpuColorTarget} */
	targets: GpuArrayRef,
	/** {@link GpuTextureFormat}, or 0 for no depth or stencil */
	depth_stencil_format: t.uint32,
	/** {@link GpuCompareFunction} */
	depth_compare: t.uint32,
	stencil_front: GpuStencilFace,
	stencil_back: GpuStencilFace,
	/** Usually `0xffffffff`, like `stencil_write_mask` */
	stencil_read_mask: t.uint32,
	stencil_write_mask: t.uint32,
	depth_bias: t.int32,
	depth_bias_slope_scale: t.float32,
	depth_bias_clamp: t.float32,
	pad: t.uint32,
}) {}

export class DrmWebgpuQuerySet extends struct('drm_webgpu_query_set', {
	/** {@link GpuQueryType} */
	type: t.uint32,
	count: t.uint32,
}) {}

/** What a command is */
export enum GpuCommand {
	CopyBufferToBuffer = 0x01,
	CopyBufferToTexture = 0x02,
	CopyTextureToBuffer = 0x03,
	CopyTextureToTexture = 0x04,
	ClearBuffer = 0x05,
	ResolveQuerySet = 0x06,
	BeginComputePass = 0x07,
	BeginRenderPass = 0x08,
	/** This only has a header */
	EndPass = 0x09,

	SetPipeline = 0x10,
	SetBindGroup = 0x11,
	Dispatch = 0x12,
	DispatchIndirect = 0x13,

	SetVertexBuffer = 0x20,
	SetIndexBuffer = 0x21,
	Draw = 0x22,
	DrawIndexed = 0x23,
	DrawIndirect = 0x24,
	DrawIndexedIndirect = 0x25,
	SetViewport = 0x26,
	SetScissor = 0x27,
	SetBlendConstant = 0x28,
	SetStencilReference = 0x29,
	BeginOcclusionQuery = 0x2a,
	/** This only has a header */
	EndOcclusionQuery = 0x2b,
}

/** What every command starts with */
export class GpuCommandHeader extends struct('drm_webgpu_command', {
	/** {@link GpuCommand} */
	type: t.uint16,
	/** The size of the structure in bytes, along with this header */
	struct_size: t.uint16,
	/** How far the next command is in bytes, which is a multiple of 8. What the command refers to is between them. */
	size: t.uint32,
}) {}

/** The query index of a pass that doesn't have one, and the slice of an attachment that isn't 3D */
export const gpuUndefined = 0xffffffff;

const header = { header: GpuCommandHeader };

export class GpuCopyBufferToBuffer extends struct('drm_webgpu_copy_buffer_to_buffer', {
	...header,
	source: t.uint32,
	destination: t.uint32,
	/** Everything is in bytes */
	source_offset: t.uint64,
	destination_offset: t.uint64,
	size: t.uint64,
}) {}

export class GpuTexelBuffer extends struct('drm_webgpu_texel_buffer', {
	/** The GEM handle of a buffer */
	handle: t.uint32,
	/** 0 when there is only one row */
	bytes_per_row: t.uint32,
	/** 0 when there is only one image */
	rows_per_image: t.uint32,
	pad: t.uint32,
	/** In bytes */
	offset: t.uint64,
}) {}

export class GpuTexelTexture extends struct('drm_webgpu_texel_texture', {
	texture: t.uint32,
	mip_level: t.uint32,
	x: t.uint32,
	y: t.uint32,
	z: t.uint32,
	/** {@link GpuTextureAspect} */
	aspect: t.uint32,
}) {}

const copy_size = { width: t.uint32, height: t.uint32, depth_or_layers: t.uint32, pad: t.uint32 };

export class GpuCopyBufferToTexture extends struct('drm_webgpu_copy_buffer_to_texture', {
	...header,
	source: GpuTexelBuffer,
	destination: GpuTexelTexture,
	...copy_size,
}) {}

export class GpuCopyTextureToBuffer extends struct('drm_webgpu_copy_texture_to_buffer', {
	...header,
	source: GpuTexelTexture,
	destination: GpuTexelBuffer,
	...copy_size,
}) {}

export class GpuCopyTextureToTexture extends struct('drm_webgpu_copy_texture_to_texture', {
	...header,
	source: GpuTexelTexture,
	destination: GpuTexelTexture,
	...copy_size,
}) {}

export class GpuClearBuffer extends struct('drm_webgpu_clear_buffer', {
	...header,
	/** The GEM handle of a buffer */
	handle: t.uint32,
	pad: t.uint32,
	/** In bytes */
	offset: t.uint64,
	/** In bytes, or 0 for the rest of it */
	size: t.uint64,
}) {}

export class GpuResolveQuerySet extends struct('drm_webgpu_resolve_query_set', {
	...header,
	query_set: t.uint32,
	first_query: t.uint32,
	query_count: t.uint32,
	destination: t.uint32,
	/** In bytes */
	destination_offset: t.uint64,
}) {}

/** Queries to write the time to, with `gpuUndefined` for ones that aren't needed */
export class GpuTimestampWrites extends struct('drm_webgpu_timestamp_writes', {
	/** 0 for none */
	query_set: t.uint32,
	beginning_index: t.uint32,
	end_index: t.uint32,
}) {}

export class GpuBeginComputePass extends struct('drm_webgpu_begin_compute_pass', {
	...header,
	timestamps: GpuTimestampWrites,
	pad: t.uint32,
}) {}

export class GpuColorAttachment extends struct('drm_webgpu_color_attachment', {
	/** A texture view, or 0 for an attachment that isn't used */
	view: t.uint32,
	/** A texture view, or 0 for none */
	resolve_target: t.uint32,
	/** `gpuUndefined` unless the view is 3D */
	depth_slice: t.uint32,
	/** {@link GpuLoadOp} */
	load_operation: t.uint32,
	/** {@link GpuStoreOp} */
	store_operation: t.uint32,
	pad: t.uint32,
	/** Red, green, blue and alpha */
	clear_value: t.float64(4),
}) {}

export enum GpuDepthStencilFlag {
	DepthReadOnly = 1 << 0,
	StencilReadOnly = 1 << 1,
}

export class GpuDepthStencilAttachment extends struct('drm_webgpu_depth_stencil_attachment', {
	/** A texture view, or 0 for none */
	view: t.uint32,
	/** {@link GpuDepthStencilFlag} */
	flags: t.uint32,
	/** {@link GpuLoadOp} */
	depth_load_operation: t.uint32,
	/** {@link GpuStoreOp} */
	depth_store_operation: t.uint32,
	depth_clear_value: t.float32,
	/** {@link GpuLoadOp} */
	stencil_load_operation: t.uint32,
	/** {@link GpuStoreOp} */
	stencil_store_operation: t.uint32,
	stencil_clear_value: t.uint32,
}) {}

export class GpuBeginRenderPass extends struct('drm_webgpu_begin_render_pass', {
	...header,
	/** {@link GpuColorAttachment} */
	color_attachments: GpuArrayRef,
	/** 0 for none */
	occlusion_query_set: t.uint32,
	depth_stencil: GpuDepthStencilAttachment,
	timestamps: GpuTimestampWrites,
	pad: t.uint32,
}) {}

export class GpuSetPipeline extends struct('drm_webgpu_set_pipeline', { ...header, pipeline: t.uint32, pad: t.uint32 }) {}

export class GpuSetBindGroup extends struct('drm_webgpu_set_bind_group', {
	...header,
	index: t.uint32,
	/** 0 for none */
	bind_group: t.uint32,
	/** In bytes, with 32 bits each */
	dynamic_offsets: GpuArrayRef,
	pad: t.uint32,
}) {}

export class GpuDispatch extends struct('drm_webgpu_dispatch', { ...header, x: t.uint32, y: t.uint32, z: t.uint32, pad: t.uint32 }) {}

/** Also for `DrawIndirect` and `DrawIndexedIndirect` */
export class GpuIndirect extends struct('drm_webgpu_indirect', {
	...header,
	/** The GEM handle of a buffer */
	handle: t.uint32,
	pad: t.uint32,
	/** In bytes */
	offset: t.uint64,
}) {}

export class GpuSetVertexBuffer extends struct('drm_webgpu_set_vertex_buffer', {
	...header,
	slot: t.uint32,
	/** The GEM handle of a buffer, or 0 for none */
	handle: t.uint32,
	/** In bytes */
	offset: t.uint64,
	/** In bytes, or 0 for the rest of it */
	size: t.uint64,
}) {}

export class GpuSetIndexBuffer extends struct('drm_webgpu_set_index_buffer', {
	...header,
	/** The GEM handle of a buffer */
	handle: t.uint32,
	/** {@link GpuIndexFormat} */
	format: t.uint32,
	/** In bytes */
	offset: t.uint64,
	/** In bytes, or 0 for the rest of it */
	size: t.uint64,
}) {}

export class GpuDraw extends struct('drm_webgpu_draw', {
	...header,
	vertex_count: t.uint32,
	instance_count: t.uint32,
	first_vertex: t.uint32,
	first_instance: t.uint32,
}) {}

export class GpuDrawIndexed extends struct('drm_webgpu_draw_indexed', {
	...header,
	index_count: t.uint32,
	instance_count: t.uint32,
	first_index: t.uint32,
	base_vertex: t.int32,
	first_instance: t.uint32,
	pad: t.uint32,
}) {}

export class GpuSetViewport extends struct('drm_webgpu_set_viewport', {
	...header,
	x: t.float32,
	y: t.float32,
	width: t.float32,
	height: t.float32,
	min_depth: t.float32,
	max_depth: t.float32,
}) {}

export class GpuSetScissor extends struct('drm_webgpu_set_scissor', {
	...header,
	x: t.uint32,
	y: t.uint32,
	width: t.uint32,
	height: t.uint32,
}) {}

export class GpuSetBlendConstant extends struct('drm_webgpu_set_blend_constant', {
	...header,
	/** Red, green, blue and alpha */
	color: t.float64(4),
}) {}

/** Also for `BeginOcclusionQuery`, with the index of the query */
export class GpuSetNumber extends struct('drm_webgpu_set_number', { ...header, value: t.uint32, pad: t.uint32 }) {}
