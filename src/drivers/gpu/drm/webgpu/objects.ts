// SPDX-License-Identifier: LGPL-3.0-or-later
import * as webgpu from '@zenfs/linux/uapi/webgpu_drm';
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
	[webgpu.ObjectType.TextureView]: GPUTextureView;
	[webgpu.ObjectType.Sampler]: GPUSampler;
	[webgpu.ObjectType.ShaderModule]: GPUShaderModule;
	[webgpu.ObjectType.BindGroupLayout]: GPUBindGroupLayout;
	[webgpu.ObjectType.BindGroup]: GPUBindGroup;
	[webgpu.ObjectType.PipelineLayout]: GPUPipelineLayout;
	[webgpu.ObjectType.ComputePipeline]: GPUComputePipeline;
	[webgpu.ObjectType.RenderPipeline]: GPURenderPipeline;
	[webgpu.ObjectType.QuerySet]: GPUQuerySet;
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
		if (this.type == webgpu.ObjectType.QuerySet) (this.resource as GPUQuerySet).destroy();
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
}: webgpu.BindGroupLayoutEntry): GPUBindGroupLayoutEntry {
	const viewDimension = name_of(webgpu.TextureViewDimension, view_dimension);

	switch (type as webgpu.BindingType) {
		case webgpu.BindingType.Buffer: {
			check_flags(flags, webgpu.BindingFlag.DynamicOffset);
			const buffer = {
				type: name_of(webgpu.BufferBindingType, kind),
				hasDynamicOffset: !!(flags & webgpu.BindingFlag.DynamicOffset),
				minBindingSize: number_of(min_binding_size),
			};
			return { binding, visibility, buffer };
		}
		case webgpu.BindingType.Sampler:
			check_flags(flags, 0);
			return { binding, visibility, sampler: { type: name_of(webgpu.SamplerBindingType, kind) } };
		case webgpu.BindingType.Texture: {
			check_flags(flags, webgpu.BindingFlag.Multisampled);
			const texture = {
				sampleType: name_of(webgpu.TextureSampleType, kind),
				viewDimension,
				multisampled: !!(flags & webgpu.BindingFlag.Multisampled),
			};
			return { binding, visibility, texture };
		}
		case webgpu.BindingType.StorageTexture: {
			check_flags(flags, 0);
			const storageTexture = {
				access: name_of(webgpu.StorageTextureAccess, kind),
				format: required_name(webgpu.TextureFormat, format),
				viewDimension,
			};
			return { binding, visibility, storageTexture };
		}
	}

	throw withErrno('EINVAL');
}

function bind_group_entry(references: GpuReferences, { binding, type, handle, offset, size }: webgpu.BindGroupEntry): GPUBindGroupEntry {
	switch (type as webgpu.BindingType) {
		case webgpu.BindingType.Buffer: {
			const { resource: buffer } = references.buffer(handle);
			return { binding, resource: { buffer, offset: number_of(offset), size: number_of(size) || undefined } };
		}
		case webgpu.BindingType.Sampler:
			return { binding, resource: references.find(webgpu.ObjectType.Sampler, handle) };
		case webgpu.BindingType.Texture:
			return { binding, resource: references.find(webgpu.ObjectType.TextureView, handle) };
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

function stage({ references, data }: CreateContext, { module, entry_point, constants }: webgpu.ProgrammableStage): GPUProgrammableStage {
	return {
		module: references.find(webgpu.ObjectType.ShaderModule, module),
		entryPoint: read_string(data, entry_point) || undefined,
		constants: Object.fromEntries(read_array(webgpu.Constant, data, constants).map(({ name, value }) => [read_string(data, name), value])),
	};
}

function get_bind_group_layout({ references }: CreateContext, { pipeline, index }: webgpu.BindGroupLayout): GPUBindGroupLayout {
	const { RenderPipeline, ComputePipeline } = webgpu.ObjectType;
	const type = references.type_of(pipeline) == RenderPipeline ? RenderPipeline : ComputePipeline;
	return references.find(type, pipeline).getBindGroupLayout(index);
}

function vertex_buffer(data: Uint8Array, { array_stride, step_mode, attributes }: webgpu.VertexBufferLayout): GPUVertexBufferLayout | null {
	if (!array_stride && !step_mode && !attributes.count) return null;
	return {
		arrayStride: number_of(array_stride),
		stepMode: name_of(webgpu.VertexStepMode, step_mode),
		attributes: read_array(webgpu.VertexAttribute, data, attributes).map(({ format, offset, shader_location }) => ({
			format: required_name(webgpu.VertexFormat, format) as GPUVertexFormat,
			offset: number_of(offset),
			shaderLocation: shader_location,
		})),
	};
}

const blend_component = ({ src_factor, dst_factor, operation }: webgpu.BlendComponent): GPUBlendComponent => ({
	srcFactor: name_of(webgpu.BlendFactor, src_factor) as GPUBlendFactor | undefined,
	dstFactor: name_of(webgpu.BlendFactor, dst_factor) as GPUBlendFactor | undefined,
	operation: name_of(webgpu.BlendOperation, operation),
});

function color_target({ format, write_mask, flags, color, alpha }: webgpu.ColorTarget): GPUColorTargetState | null {
	check_flags(flags, webgpu.ColorTargetFlag.Blend);
	if (!format) return null;
	const blend = flags & webgpu.ColorTargetFlag.Blend ? { color: blend_component(color), alpha: blend_component(alpha) } : undefined;
	return { format: required_name(webgpu.TextureFormat, format), writeMask: write_mask, blend };
}

const stencil_face = ({ compare, fail_operation, depth_fail_operation, pass_operation }: webgpu.StencilFace): GPUStencilFaceState => ({
	compare: name_of(webgpu.CompareFunction, compare),
	failOp: name_of(webgpu.StencilOperation, fail_operation),
	depthFailOp: name_of(webgpu.StencilOperation, depth_fail_operation),
	passOp: name_of(webgpu.StencilOperation, pass_operation),
});

function depth_stencil(pipeline: webgpu.RenderPipeline): GPUDepthStencilState | undefined {
	const format = name_of(webgpu.TextureFormat, pipeline.depth_stencil_format);
	if (!format) return;
	return {
		format,
		depthWriteEnabled: !!(pipeline.flags & webgpu.RenderPipelineFlag.DepthWrite),
		depthCompare: name_of(webgpu.CompareFunction, pipeline.depth_compare),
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

const all_pipeline_flags =
	webgpu.RenderPipelineFlag.UnclippedDepth | webgpu.RenderPipelineFlag.AlphaToCoverage | webgpu.RenderPipelineFlag.DepthWrite;

const factories = {
	[webgpu.ObjectType.Buffer]: factory(webgpu.Buffer, ({ size, usage }, { device }) => {
		if (!size || size % 4n || usage & (GpuBufferUsage.MapRead | GpuBufferUsage.MapWrite)) throw withErrno('EINVAL');
		// Mappings are copied from and to
		return device.createBuffer({ size: number_of(size), usage: usage | GpuBufferUsage.CopySource | GpuBufferUsage.CopyDestination });
	}),

	[webgpu.ObjectType.Texture]: factory(webgpu.Texture, (texture, { device, data }) =>
		device.createTexture({
			size: [texture.width, texture.height, texture.depth_or_layers],
			mipLevelCount: texture.mip_level_count || undefined,
			sampleCount: texture.sample_count || undefined,
			dimension: name_of(webgpu.TextureDimension, texture.dimension),
			format: required_name(webgpu.TextureFormat, texture.format),
			usage: texture.usage,
			viewFormats: read_numbers(data, texture.view_formats).map(format => required_name(webgpu.TextureFormat, format)),
		})
	),

	[webgpu.ObjectType.TextureView]: factory(webgpu.TextureView, (view, { references }) =>
		references.texture(view.texture).createView({
			format: name_of(webgpu.TextureFormat, view.format),
			dimension: name_of(webgpu.TextureViewDimension, view.dimension),
			aspect: name_of(webgpu.TextureAspect, view.aspect),
			baseMipLevel: view.base_mip_level,
			mipLevelCount: view.mip_level_count || undefined,
			baseArrayLayer: view.base_array_layer,
			arrayLayerCount: view.array_layer_count || undefined,
			usage: view.usage,
		})
	),

	[webgpu.ObjectType.Sampler]: factory(webgpu.Sampler, (sampler, { device }) =>
		device.createSampler({
			addressModeU: name_of(webgpu.AddressMode, sampler.address_mode_u),
			addressModeV: name_of(webgpu.AddressMode, sampler.address_mode_v),
			addressModeW: name_of(webgpu.AddressMode, sampler.address_mode_w),
			magFilter: name_of(webgpu.FilterMode, sampler.mag_filter),
			minFilter: name_of(webgpu.FilterMode, sampler.min_filter),
			mipmapFilter: name_of(webgpu.FilterMode, sampler.mipmap_filter),
			lodMinClamp: sampler.lod_min_clamp,
			lodMaxClamp: sampler.lod_max_clamp,
			compare: name_of(webgpu.CompareFunction, sampler.compare),
			maxAnisotropy: sampler.max_anisotropy || undefined,
		})
	),

	[webgpu.ObjectType.ShaderModule]: factory(webgpu.ShaderModule, ({ code }, { device, data }) =>
		device.createShaderModule({ code: read_string(data, code) })
	),

	[webgpu.ObjectType.BindGroupLayout]: factory(webgpu.BindGroupLayout, (layout, context) => {
		if (layout.pipeline) return get_bind_group_layout(context, layout);
		const entries = read_array(webgpu.BindGroupLayoutEntry, context.data, layout.entries).map(layout_entry);
		return context.device.createBindGroupLayout({ entries });
	}),

	[webgpu.ObjectType.BindGroup]: factory(webgpu.BindGroup, ({ layout, entries }, { device, references, data }) =>
		device.createBindGroup({
			layout: references.find(webgpu.ObjectType.BindGroupLayout, layout),
			entries: read_array(webgpu.BindGroupEntry, data, entries).map(entry => bind_group_entry(references, entry)),
		})
	),

	[webgpu.ObjectType.PipelineLayout]: factory(webgpu.PipelineLayout, ({ bind_group_layouts }, { device, references, data }) =>
		device.createPipelineLayout({
			bindGroupLayouts: read_numbers(data, bind_group_layouts).map(
				handle => handle && references.find(webgpu.ObjectType.BindGroupLayout, handle)
			) as (GPUBindGroupLayout | null)[],
		})
	),

	[webgpu.ObjectType.ComputePipeline]: factory(webgpu.ComputePipeline, ({ layout, compute }, context) =>
		context.device.createComputePipeline({
			layout: layout ? context.references.find(webgpu.ObjectType.PipelineLayout, layout) : 'auto',
			compute: stage(context, compute),
		})
	),

	[webgpu.ObjectType.RenderPipeline]: factory(webgpu.RenderPipeline, (pipeline, context) => {
		const { layout, flags, vertex, fragment } = pipeline;
		const { device, references, data } = context;
		check_flags(flags, all_pipeline_flags);

		return device.createRenderPipeline({
			layout: layout ? references.find(webgpu.ObjectType.PipelineLayout, layout) : 'auto',
			vertex: {
				...stage(context, vertex),
				buffers: read_array(webgpu.VertexBufferLayout, data, pipeline.vertex_buffers).map(buffer => vertex_buffer(data, buffer)),
			},
			fragment: fragment.module
				? { ...stage(context, fragment), targets: read_array(webgpu.ColorTarget, data, pipeline.targets).map(color_target) }
				: undefined,
			primitive: {
				topology: name_of(webgpu.PrimitiveTopology, pipeline.topology),
				stripIndexFormat: name_of(webgpu.IndexFormat, pipeline.strip_index_format),
				frontFace: name_of(webgpu.FrontFace, pipeline.front_face),
				cullMode: name_of(webgpu.CullMode, pipeline.cull_mode),
				unclippedDepth: !!(flags & webgpu.RenderPipelineFlag.UnclippedDepth),
			},
			depthStencil: depth_stencil(pipeline),
			multisample: {
				count: pipeline.sample_count || undefined,
				mask: pipeline.sample_mask,
				alphaToCoverageEnabled: !!(flags & webgpu.RenderPipelineFlag.AlphaToCoverage),
			},
		});
	}),

	[webgpu.ObjectType.QuerySet]: factory(webgpu.QuerySet, ({ type, count }, { device }) =>
		device.createQuerySet({ type: required_name(webgpu.QueryType, type), count })
	),
};

/**
 * Make an object that a program described.
 * @throws whatever is wrong with the description. What WebGPU finds wrong with it is for an error scope.
 */
export function create_object(
	file: DrmFile<GpuFile>,
	context: GpuContext,
	type: webgpu.ObjectType,
	data: Uint8Array,
	struct_size: number
): GemObject | GpuObject {
	const { Struct, create } = factories[type] as GpuObjectFactory<object, unknown>;
	const structure = read_struct(Struct, data, 0, struct_size);
	const references = new GpuReferences(file, context);

	try {
		const resource = create(structure, { device: context.device, references, data });
		if (type == webgpu.ObjectType.Buffer) return new GpuBuffer(file.dev, context, resource as GPUBuffer, (resource as GPUBuffer).size);
		if (type == webgpu.ObjectType.Texture) return new GpuTexture(file.dev, context, resource as GPUTexture);
		return new GpuObject(type, resource as GpuResources[GpuResourceType], [...references.used]);
	} catch (error) {
		references.release();
		throw error;
	}
}

/** What is wrong with a shader that has errors, which not every browser says in the error itself */
export async function shader_errors(object: GemObject | GpuObject | undefined): Promise<string> {
	if (!(object instanceof GpuObject) || object.type != webgpu.ObjectType.ShaderModule) return '';
	const { messages } = await (object.resource as GPUShaderModule).getCompilationInfo();
	return messages
		.filter(({ type }) => type == 'error')
		.map(({ lineNum, linePos, message }) => `${lineNum}:${linePos}: ${message}\n`)
		.join('');
}
