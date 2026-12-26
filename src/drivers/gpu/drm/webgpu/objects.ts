// SPDX-License-Identifier: LGPL-3.0-or-later
import type { DrmWebgpuBindGroupLayout, GpuBindGroupEntry, GpuBindGroupLayoutEntry, GpuProgrammableStage } from '@zenfs/linux/uapi/webgpu_drm';
import * as uapi from '@zenfs/linux/uapi/webgpu_drm';
import { GpuBindingFlag, GpuBindingType, GpuObjectType, GpuRenderPipelineFlag, GpuTextureFormat } from '@zenfs/linux/uapi/webgpu_drm';
import { withErrno } from 'kerium';
import type { DeviceMapping } from '../../../../fs/devtmpfs.js';
import { RefCounted } from '../../../../kref.js';
import type { DrmDevice } from '../drm_drv.js';
import type { DrmFile } from '../drm_file.js';
import { drm_gem_object_lookup, GemObject } from '../drm_gem.js';
import type { GpuContext } from './context.js';
import type { StructType } from './data.js';
import { check_flags, name_of, number_of, read_array, read_numbers, read_string, read_struct, required_name } from './data.js';
import type { GpuFile } from './file.js';

/** The parts of `GPUBufferUsage` that the driver uses, which `lib.dom` only has the type of */
export enum GpuBufferUsage {
	MapRead = 0x1,
	MapWrite = 0x2,
	CopySource = 0x4,
	CopyDestination = 0x8,
}

/** Where a buffer is in the memory of a program */
export interface GpuMapping {
	readonly file: DrmFile;
	readonly memory: Uint8Array;
	/** Whether it was unmapped, after which the memory is used for something else */
	closed: boolean;
}

export class GpuBuffer extends GemObject {
	public readonly mappings = new Set<GpuMapping>();

	public constructor(
		dev: DrmDevice,
		public readonly context: GpuContext,
		public readonly resource: GPUBuffer,
		size: number
	) {
		super(dev, size);
		context.ref();
	}

	public override mmap(file: DrmFile, { memory }: DeviceMapping): () => void {
		const mapping: GpuMapping = { file, memory, closed: false };
		this.mappings.add(mapping);

		return () => {
			mapping.closed = true;
			this.mappings.delete(mapping);
		};
	}

	protected override free(): void {
		super.free();
		this.resource.destroy();
		this.context.unref();
	}
}

export class GpuTexture extends GemObject {
	public constructor(
		dev: DrmDevice,
		public readonly context: GpuContext,
		public readonly resource: GPUTexture
	) {
		super(dev, 0);
		context.ref();
	}

	protected override free(): void {
		super.free();
		this.resource.destroy();
		this.context.unref();
	}
}

/** What WebGPU has for each type of object that isn't memory */
export interface GpuResources {
	[GpuObjectType.TextureView]: GPUTextureView;
	[GpuObjectType.Sampler]: GPUSampler;
	[GpuObjectType.ShaderModule]: GPUShaderModule;
	[GpuObjectType.BindGroupLayout]: GPUBindGroupLayout;
	[GpuObjectType.BindGroup]: GPUBindGroup;
	[GpuObjectType.PipelineLayout]: GPUPipelineLayout;
	[GpuObjectType.ComputePipeline]: GPUComputePipeline;
	[GpuObjectType.RenderPipeline]: GPURenderPipeline;
	[GpuObjectType.QuerySet]: GPUQuerySet;
}

export type GpuResourceType = keyof GpuResources;

/** Something other than memory, which can use memory */
export class GpuObject<Type extends GpuResourceType = GpuResourceType> extends RefCounted {
	public constructor(
		public readonly type: Type,
		public readonly resource: GpuResources[Type],
		/** What has to be there for as long as this is */
		protected readonly uses: readonly RefCounted[]
	) {
		super();
	}

	protected override free(): void {
		if (this.type == GpuObjectType.QuerySet) (this.resource as GPUQuerySet).destroy();
		for (const used of this.uses) used.unref();
	}
}

/** Finds what a program refers to by its handles, and keeps all of it from being freed */
export class GpuReferences {
	public readonly used = new Set<RefCounted>();

	public constructor(
		protected readonly drm_file: DrmFile<GpuFile>,
		protected readonly context: GpuContext
	) {}

	protected keep<T extends RefCounted>(object: T): T {
		if (!this.used.has(object)) this.used.add(object.ref());
		return object;
	}

	/** Let go of everything */
	public release(): void {
		for (const object of this.used) object.unref();
		this.used.clear();
	}

	/**
	 * Find a buffer by its GEM handle.
	 * @throws ENOENT when there is no such object
	 * @throws EINVAL when it is something else
	 */
	public buffer(handle: number): GpuBuffer {
		const object = drm_gem_object_lookup(this.drm_file, handle);
		if (!(object instanceof GpuBuffer)) throw withErrno('EINVAL');
		if (object.context !== this.context) throw withErrno('EIO');
		return this.keep(object);
	}

	/** Find a texture by its GEM handle. This fails like `buffer`. */
	public texture(handle: number): GPUTexture {
		const object = drm_gem_object_lookup(this.drm_file, handle);
		if (!(object instanceof GpuTexture)) throw withErrno('EINVAL');
		if (object.context !== this.context) throw withErrno('EIO');
		return this.keep(object).resource;
	}

	/** What a handle that isn't a GEM handle is for, if anything */
	public type_of(handle: number): GpuResourceType | undefined {
		return this.drm_file.driver_data.objects.get(handle)?.type;
	}

	/** Find anything else by its handle. This fails like `buffer`. */
	public find<Type extends GpuResourceType>(type: Type, handle: number): GpuResources[Type] {
		const object = this.drm_file.driver_data.objects.get(handle);
		if (!object) throw withErrno('ENOENT');
		if (object.type != type) throw withErrno('EINVAL');
		return (this.keep(object) as GpuObject<Type>).resource;
	}
}

function layout_entry({
	binding,
	visibility,
	type,
	kind,
	flags,
	view_dimension,
	format,
	min_binding_size,
}: GpuBindGroupLayoutEntry): GPUBindGroupLayoutEntry {
	const viewDimension = name_of(uapi.GpuTextureViewDimension, view_dimension);

	switch (type as GpuBindingType) {
		case GpuBindingType.Buffer: {
			check_flags(flags, GpuBindingFlag.DynamicOffset);
			const buffer = {
				type: name_of(uapi.GpuBufferBindingType, kind),
				hasDynamicOffset: !!(flags & GpuBindingFlag.DynamicOffset),
				minBindingSize: number_of(min_binding_size),
			};
			return { binding, visibility, buffer };
		}
		case GpuBindingType.Sampler:
			check_flags(flags, 0);
			return { binding, visibility, sampler: { type: name_of(uapi.GpuSamplerBindingType, kind) } };
		case GpuBindingType.Texture: {
			check_flags(flags, GpuBindingFlag.Multisampled);
			const texture = {
				sampleType: name_of(uapi.GpuTextureSampleType, kind),
				viewDimension,
				multisampled: !!(flags & GpuBindingFlag.Multisampled),
			};
			return { binding, visibility, texture };
		}
		case GpuBindingType.StorageTexture: {
			check_flags(flags, 0);
			const storageTexture = {
				access: name_of(uapi.GpuStorageTextureAccess, kind),
				format: required_name(GpuTextureFormat, format),
				viewDimension,
			};
			return { binding, visibility, storageTexture };
		}
	}

	throw withErrno('EINVAL');
}

function bind_group_entry(references: GpuReferences, { binding, type, handle, offset, size }: GpuBindGroupEntry): GPUBindGroupEntry {
	switch (type as GpuBindingType) {
		case GpuBindingType.Buffer: {
			const { resource: buffer } = references.buffer(handle);
			return { binding, resource: { buffer, offset: number_of(offset), size: number_of(size) || undefined } };
		}
		case GpuBindingType.Sampler:
			return { binding, resource: references.find(GpuObjectType.Sampler, handle) };
		case GpuBindingType.Texture:
			return { binding, resource: references.find(GpuObjectType.TextureView, handle) };
	}

	throw withErrno('EINVAL');
}

/** What is needed to make an object */
interface CreateContext {
	device: GPUDevice;
	references: GpuReferences;
	/** What the program gave, which the structure is at the start of */
	data: Uint8Array;
}

function stage({ references, data }: CreateContext, { module, entry_point, constants }: GpuProgrammableStage): GPUProgrammableStage {
	return {
		module: references.find(GpuObjectType.ShaderModule, module),
		entryPoint: read_string(data, entry_point) || undefined,
		constants: Object.fromEntries(read_array(uapi.GpuConstant, data, constants).map(({ name, value }) => [read_string(data, name), value])),
	};
}

function get_bind_group_layout({ references }: CreateContext, { pipeline, index }: DrmWebgpuBindGroupLayout): GPUBindGroupLayout {
	const { RenderPipeline, ComputePipeline } = GpuObjectType;
	const type = references.type_of(pipeline) == RenderPipeline ? RenderPipeline : ComputePipeline;
	return references.find(type, pipeline).getBindGroupLayout(index);
}

function vertex_buffer(data: Uint8Array, { array_stride, step_mode, attributes }: uapi.GpuVertexBufferLayout): GPUVertexBufferLayout | null {
	if (!array_stride && !step_mode && !attributes.count) return null;
	return {
		arrayStride: number_of(array_stride),
		stepMode: name_of(uapi.GpuVertexStepMode, step_mode),
		attributes: read_array(uapi.GpuVertexAttribute, data, attributes).map(({ format, offset, shader_location }) => ({
			format: required_name(uapi.GpuVertexFormat, format) as GPUVertexFormat,
			offset: number_of(offset),
			shaderLocation: shader_location,
		})),
	};
}

const blend_component = ({ src_factor, dst_factor, operation }: uapi.GpuBlendComponent): GPUBlendComponent => ({
	srcFactor: name_of(uapi.GpuBlendFactor, src_factor) as GPUBlendFactor | undefined,
	dstFactor: name_of(uapi.GpuBlendFactor, dst_factor) as GPUBlendFactor | undefined,
	operation: name_of(uapi.GpuBlendOperation, operation),
});

function color_target({ format, write_mask, flags, color, alpha }: uapi.GpuColorTarget): GPUColorTargetState | null {
	check_flags(flags, uapi.GpuColorTargetFlag.Blend);
	if (!format) return null;
	const blend = flags & uapi.GpuColorTargetFlag.Blend ? { color: blend_component(color), alpha: blend_component(alpha) } : undefined;
	return { format: required_name(GpuTextureFormat, format), writeMask: write_mask, blend };
}

const stencil_face = ({ compare, fail_operation, depth_fail_operation, pass_operation }: uapi.GpuStencilFace): GPUStencilFaceState => ({
	compare: name_of(uapi.GpuCompareFunction, compare),
	failOp: name_of(uapi.GpuStencilOperation, fail_operation),
	depthFailOp: name_of(uapi.GpuStencilOperation, depth_fail_operation),
	passOp: name_of(uapi.GpuStencilOperation, pass_operation),
});

function depth_stencil(pipeline: uapi.DrmWebgpuRenderPipeline): GPUDepthStencilState | undefined {
	const format = name_of(GpuTextureFormat, pipeline.depth_stencil_format);
	if (!format) return;
	return {
		format,
		depthWriteEnabled: !!(pipeline.flags & GpuRenderPipelineFlag.DepthWrite),
		depthCompare: name_of(uapi.GpuCompareFunction, pipeline.depth_compare),
		stencilFront: stencil_face(pipeline.stencil_front),
		stencilBack: stencil_face(pipeline.stencil_back),
		stencilReadMask: pipeline.stencil_read_mask,
		stencilWriteMask: pipeline.stencil_write_mask,
		depthBias: pipeline.depth_bias,
		depthBiasSlopeScale: pipeline.depth_bias_slope_scale,
		depthBiasClamp: pipeline.depth_bias_clamp,
	};
}

/** How to make each type of object out of its structure */
interface GpuObjectFactory<T, Resource> {
	Struct: StructType<T>;
	create(this: void, structure: T, context: CreateContext): Resource;
}

const factory = <T, Resource>(Struct: StructType<T>, create: GpuObjectFactory<T, Resource>['create']): GpuObjectFactory<T, Resource> => ({
	Struct,
	create,
});

const all_pipeline_flags = GpuRenderPipelineFlag.UnclippedDepth | GpuRenderPipelineFlag.AlphaToCoverage | GpuRenderPipelineFlag.DepthWrite;

const factories = {
	[GpuObjectType.Buffer]: factory(uapi.DrmWebgpuBuffer, ({ size, usage }, { device }) => {
		if (!size || size % 4n || usage & (GpuBufferUsage.MapRead | GpuBufferUsage.MapWrite)) throw withErrno('EINVAL');
		// Mappings are copied from and to
		return device.createBuffer({ size: number_of(size), usage: usage | GpuBufferUsage.CopySource | GpuBufferUsage.CopyDestination });
	}),

	[GpuObjectType.Texture]: factory(uapi.DrmWebgpuTexture, (texture, { device, data }) =>
		device.createTexture({
			size: [texture.width, texture.height, texture.depth_or_layers],
			mipLevelCount: texture.mip_level_count || undefined,
			sampleCount: texture.sample_count || undefined,
			dimension: name_of(uapi.GpuTextureDimension, texture.dimension),
			format: required_name(GpuTextureFormat, texture.format),
			usage: texture.usage,
			viewFormats: read_numbers(data, texture.view_formats).map(format => required_name(GpuTextureFormat, format)),
		})
	),

	[GpuObjectType.TextureView]: factory(uapi.DrmWebgpuTextureView, (view, { references }) =>
		references.texture(view.texture).createView({
			format: name_of(GpuTextureFormat, view.format),
			dimension: name_of(uapi.GpuTextureViewDimension, view.dimension),
			aspect: name_of(uapi.GpuTextureAspect, view.aspect),
			baseMipLevel: view.base_mip_level,
			mipLevelCount: view.mip_level_count || undefined,
			baseArrayLayer: view.base_array_layer,
			arrayLayerCount: view.array_layer_count || undefined,
			usage: view.usage,
		})
	),

	[GpuObjectType.Sampler]: factory(uapi.DrmWebgpuSampler, (sampler, { device }) =>
		device.createSampler({
			addressModeU: name_of(uapi.GpuAddressMode, sampler.address_mode_u),
			addressModeV: name_of(uapi.GpuAddressMode, sampler.address_mode_v),
			addressModeW: name_of(uapi.GpuAddressMode, sampler.address_mode_w),
			magFilter: name_of(uapi.GpuFilterMode, sampler.mag_filter),
			minFilter: name_of(uapi.GpuFilterMode, sampler.min_filter),
			mipmapFilter: name_of(uapi.GpuFilterMode, sampler.mipmap_filter),
			lodMinClamp: sampler.lod_min_clamp,
			lodMaxClamp: sampler.lod_max_clamp,
			compare: name_of(uapi.GpuCompareFunction, sampler.compare),
			maxAnisotropy: sampler.max_anisotropy || undefined,
		})
	),

	[GpuObjectType.ShaderModule]: factory(uapi.DrmWebgpuShaderModule, ({ code }, { device, data }) =>
		device.createShaderModule({ code: read_string(data, code) })
	),

	[GpuObjectType.BindGroupLayout]: factory(uapi.DrmWebgpuBindGroupLayout, (layout, context) => {
		if (layout.pipeline) return get_bind_group_layout(context, layout);
		const entries = read_array(uapi.GpuBindGroupLayoutEntry, context.data, layout.entries).map(layout_entry);
		return context.device.createBindGroupLayout({ entries });
	}),

	[GpuObjectType.BindGroup]: factory(uapi.DrmWebgpuBindGroup, ({ layout, entries }, { device, references, data }) =>
		device.createBindGroup({
			layout: references.find(GpuObjectType.BindGroupLayout, layout),
			entries: read_array(uapi.GpuBindGroupEntry, data, entries).map(entry => bind_group_entry(references, entry)),
		})
	),

	[GpuObjectType.PipelineLayout]: factory(uapi.DrmWebgpuPipelineLayout, ({ bind_group_layouts }, { device, references, data }) =>
		device.createPipelineLayout({
			bindGroupLayouts: read_numbers(data, bind_group_layouts).map(
				handle => handle && references.find(GpuObjectType.BindGroupLayout, handle)
			) as (GPUBindGroupLayout | null)[],
		})
	),

	[GpuObjectType.ComputePipeline]: factory(uapi.DrmWebgpuComputePipeline, ({ layout, compute }, context) =>
		context.device.createComputePipeline({
			layout: layout ? context.references.find(GpuObjectType.PipelineLayout, layout) : 'auto',
			compute: stage(context, compute),
		})
	),

	[GpuObjectType.RenderPipeline]: factory(uapi.DrmWebgpuRenderPipeline, (pipeline, context) => {
		const { layout, flags, vertex, fragment } = pipeline;
		const { device, references, data } = context;
		check_flags(flags, all_pipeline_flags);

		return device.createRenderPipeline({
			layout: layout ? references.find(GpuObjectType.PipelineLayout, layout) : 'auto',
			vertex: {
				...stage(context, vertex),
				buffers: read_array(uapi.GpuVertexBufferLayout, data, pipeline.vertex_buffers).map(buffer => vertex_buffer(data, buffer)),
			},
			fragment: fragment.module
				? { ...stage(context, fragment), targets: read_array(uapi.GpuColorTarget, data, pipeline.targets).map(color_target) }
				: undefined,
			primitive: {
				topology: name_of(uapi.GpuPrimitiveTopology, pipeline.topology),
				stripIndexFormat: name_of(uapi.GpuIndexFormat, pipeline.strip_index_format),
				frontFace: name_of(uapi.GpuFrontFace, pipeline.front_face),
				cullMode: name_of(uapi.GpuCullMode, pipeline.cull_mode),
				unclippedDepth: !!(flags & GpuRenderPipelineFlag.UnclippedDepth),
			},
			depthStencil: depth_stencil(pipeline),
			multisample: {
				count: pipeline.sample_count || undefined,
				mask: pipeline.sample_mask,
				alphaToCoverageEnabled: !!(flags & GpuRenderPipelineFlag.AlphaToCoverage),
			},
		});
	}),

	[GpuObjectType.QuerySet]: factory(uapi.DrmWebgpuQuerySet, ({ type, count }, { device }) =>
		device.createQuerySet({ type: required_name(uapi.GpuQueryType, type), count })
	),
};

/**
 * Make an object that a program described.
 * @throws whatever is wrong with the description. What WebGPU finds wrong with it is for an error scope.
 */
export function create_object(
	file: DrmFile<GpuFile>,
	context: GpuContext,
	type: GpuObjectType,
	data: Uint8Array,
	struct_size: number
): GemObject | GpuObject {
	const { Struct, create } = factories[type] as GpuObjectFactory<object, unknown>;
	const structure = read_struct(Struct, data, 0, struct_size);
	const references = new GpuReferences(file, context);

	try {
		const resource = create(structure, { device: context.device, references, data });
		if (type == GpuObjectType.Buffer) return new GpuBuffer(file.dev, context, resource as GPUBuffer, (resource as GPUBuffer).size);
		if (type == GpuObjectType.Texture) return new GpuTexture(file.dev, context, resource as GPUTexture);
		return new GpuObject(type, resource as GpuResources[GpuResourceType], [...references.used]);
	} catch (error) {
		references.release();
		throw error;
	}
}

/** What is wrong with a shader that has errors, which not every browser says in the error itself */
export async function shader_errors(object: GemObject | GpuObject | undefined): Promise<string> {
	if (!(object instanceof GpuObject) || object.type != GpuObjectType.ShaderModule) return '';
	const { messages } = await (object.resource as GPUShaderModule).getCompilationInfo();
	return messages
		.filter(({ type }) => type == 'error')
		.map(({ lineNum, linePos, message }) => `${lineNum}:${linePos}: ${message}\n`)
		.join('');
}
