// SPDX-License-Identifier: LGPL-3.0-or-later
import * as webgpu from '@zenfs/linux/uapi/webgpu_drm';
import { withErrno } from 'kerium';
import type { StructType } from './data.js';
import { check_flags, name_of, number_of, read_array, read_numbers, read_struct, required_name } from './data.js';
import type { GpuReferences } from './objects.js';

/** What commands are recorded with */
export interface GpuRecorder {
	encoder: GPUCommandEncoder;
	/** The pass that is open, if any */
	compute?: GPUComputePassEncoder;
	render?: GPURenderPassEncoder;
}

/** Records a command that was read */
export type RecordCommand = (recorder: GpuRecorder) => void;

/** Where a command can be, i.e. which pass has to be open */
enum CommandScope {
	/** Outside of passes */
	Encoder,
	Compute,
	Render,
	/** In either type of pass */
	Pass,
}

/** @param data the command, which what it refers to is in */
type ReadCommand<T> = (command: T, references: GpuReferences, data: Uint8Array, scope: CommandScope) => RecordCommand;

interface CommandType<T> {
	scope: CommandScope;
	Struct: StructType<T>;
	read: ReadCommand<T>;
}

const command = <T>(scope: CommandScope, Struct: StructType<T>, read: ReadCommand<T>): CommandType<T> => ({ scope, Struct, read });

const texel_buffer = (references: GpuReferences, { handle, bytes_per_row, rows_per_image, offset }: webgpu.TexelBuffer): GPUTexelCopyBufferInfo => ({
	buffer: references.buffer(handle).resource,
	bytesPerRow: bytes_per_row || undefined,
	rowsPerImage: rows_per_image || undefined,
	offset: number_of(offset),
});

const texel_texture = (references: GpuReferences, { texture, mip_level, x, y, z, aspect }: webgpu.TexelTexture): GPUTexelCopyTextureInfo => ({
	texture: references.texture(texture),
	mipLevel: mip_level,
	origin: [x, y, z],
	aspect: name_of(webgpu.TextureAspect, aspect),
});

const defined = (value: number): number | undefined => (value == webgpu.UNDEFINED ? undefined : value);

function timestamp_writes(
	references: GpuReferences,
	{ query_set, beginning_index, end_index }: webgpu.TimestampWrites
): GPUComputePassTimestampWrites | undefined {
	if (!query_set) return;
	return {
		querySet: references.find(webgpu.ObjectType.QuerySet, query_set),
		beginningOfPassWriteIndex: defined(beginning_index),
		endOfPassWriteIndex: defined(end_index),
	};
}

function color_attachment(references: GpuReferences, attachment: webgpu.ColorAttachment): GPURenderPassColorAttachment | null {
	const { view, resolve_target, depth_slice, load_operation, store_operation, clear_value } = attachment;
	if (!view) return null;
	return {
		view: references.find(webgpu.ObjectType.TextureView, view),
		resolveTarget: resolve_target ? references.find(webgpu.ObjectType.TextureView, resolve_target) : undefined,
		depthSlice: defined(depth_slice),
		loadOp: required_name(webgpu.LoadOp, load_operation),
		storeOp: required_name(webgpu.StoreOp, store_operation),
		clearValue: [...clear_value],
	};
}

function depth_stencil_attachment(
	references: GpuReferences,
	attachment: webgpu.DepthStencilAttachment
): GPURenderPassDepthStencilAttachment | undefined {
	const { view, flags } = attachment;
	check_flags(flags, webgpu.DepthStencilFlag.DepthReadOnly | webgpu.DepthStencilFlag.StencilReadOnly);
	if (!view) return;
	return {
		view: references.find(webgpu.ObjectType.TextureView, view),
		depthLoadOp: name_of(webgpu.LoadOp, attachment.depth_load_operation),
		depthStoreOp: name_of(webgpu.StoreOp, attachment.depth_store_operation),
		depthClearValue: attachment.depth_clear_value,
		depthReadOnly: !!(flags & webgpu.DepthStencilFlag.DepthReadOnly),
		stencilLoadOp: name_of(webgpu.LoadOp, attachment.stencil_load_operation),
		stencilStoreOp: name_of(webgpu.StoreOp, attachment.stencil_store_operation),
		stencilClearValue: attachment.stencil_clear_value,
		stencilReadOnly: !!(flags & webgpu.DepthStencilFlag.StencilReadOnly),
	};
}

const copy_size = ({ width, height, depth_or_layers }: { width: number; height: number; depth_or_layers: number }): number[] => [
	width,
	height,
	depth_or_layers,
];

const commands = {
	[webgpu.Command.CopyBufferToBuffer]: command(CommandScope.Encoder, webgpu.CopyBufferToBuffer, (copy, references) => {
		const { resource: source } = references.buffer(copy.source);
		const { resource: destination } = references.buffer(copy.destination);
		const [source_offset, destination_offset, size] = [copy.source_offset, copy.destination_offset, copy.size].map(number_of);
		return ({ encoder }) => encoder.copyBufferToBuffer(source, source_offset, destination, destination_offset, size);
	}),

	[webgpu.Command.CopyBufferToTexture]: command(CommandScope.Encoder, webgpu.CopyBufferToTexture, (copy, references) => {
		const source = texel_buffer(references, copy.source);
		const destination = texel_texture(references, copy.destination);
		return ({ encoder }) => encoder.copyBufferToTexture(source, destination, copy_size(copy));
	}),

	[webgpu.Command.CopyTextureToBuffer]: command(CommandScope.Encoder, webgpu.CopyTextureToBuffer, (copy, references) => {
		const source = texel_texture(references, copy.source);
		const destination = texel_buffer(references, copy.destination);
		return ({ encoder }) => encoder.copyTextureToBuffer(source, destination, copy_size(copy));
	}),

	[webgpu.Command.CopyTextureToTexture]: command(CommandScope.Encoder, webgpu.CopyTextureToTexture, (copy, references) => {
		const source = texel_texture(references, copy.source);
		const destination = texel_texture(references, copy.destination);
		return ({ encoder }) => encoder.copyTextureToTexture(source, destination, copy_size(copy));
	}),

	[webgpu.Command.ClearBuffer]: command(CommandScope.Encoder, webgpu.ClearBuffer, (clear, references) => {
		const { resource } = references.buffer(clear.handle);
		const [offset, size] = [clear.offset, clear.size].map(number_of);
		return ({ encoder }) => encoder.clearBuffer(resource, offset, size || undefined);
	}),

	[webgpu.Command.ResolveQuerySet]: command(CommandScope.Encoder, webgpu.ResolveQuerySet, (resolve, references) => {
		const query_set = references.find(webgpu.ObjectType.QuerySet, resolve.query_set);
		const { resource: destination } = references.buffer(resolve.destination);
		const { first_query, query_count } = resolve;
		const offset = number_of(resolve.destination_offset);
		return ({ encoder }) => encoder.resolveQuerySet(query_set, first_query, query_count, destination, offset);
	}),

	[webgpu.Command.BeginComputePass]: command(CommandScope.Encoder, webgpu.BeginComputePass, ({ timestamps }, references) => {
		const timestampWrites = timestamp_writes(references, timestamps);
		return recorder => void (recorder.compute = recorder.encoder.beginComputePass({ timestampWrites }));
	}),

	[webgpu.Command.BeginRenderPass]: command(CommandScope.Encoder, webgpu.BeginRenderPass, (pass, references, data) => {
		const { occlusion_query_set } = pass;
		const descriptor: GPURenderPassDescriptor = {
			colorAttachments: read_array(webgpu.ColorAttachment, data, pass.color_attachments).map(each => color_attachment(references, each)),
			depthStencilAttachment: depth_stencil_attachment(references, pass.depth_stencil),
			occlusionQuerySet: occlusion_query_set ? references.find(webgpu.ObjectType.QuerySet, occlusion_query_set) : undefined,
			timestampWrites: timestamp_writes(references, pass.timestamps),
		};
		return recorder => void (recorder.render = recorder.encoder.beginRenderPass(descriptor));
	}),

	[webgpu.Command.EndPass]: command(CommandScope.Pass, webgpu.CommandHeader, () => recorder => {
		(recorder.compute ?? recorder.render)!.end();
		recorder.compute = recorder.render = undefined;
	}),

	[webgpu.Command.SetPipeline]: command(CommandScope.Pass, webgpu.SetPipeline, ({ pipeline }, references, data, scope) => {
		if (scope == CommandScope.Compute) {
			const resource = references.find(webgpu.ObjectType.ComputePipeline, pipeline);
			return ({ compute }) => compute!.setPipeline(resource);
		}
		const resource = references.find(webgpu.ObjectType.RenderPipeline, pipeline);
		return ({ render }) => render!.setPipeline(resource);
	}),

	[webgpu.Command.SetBindGroup]: command(CommandScope.Pass, webgpu.SetBindGroup, ({ index, bind_group, dynamic_offsets }, references, data) => {
		const resource = bind_group ? references.find(webgpu.ObjectType.BindGroup, bind_group) : null;
		const offsets = read_numbers(data, dynamic_offsets);
		return ({ compute, render }) => (compute ?? render)!.setBindGroup(index, resource, offsets);
	}),

	[webgpu.Command.Dispatch]: command(
		CommandScope.Compute,
		webgpu.Dispatch,
		({ x, y, z }) =>
			({ compute }) =>
				compute!.dispatchWorkgroups(x, y, z)
	),

	[webgpu.Command.DispatchIndirect]: command(CommandScope.Compute, webgpu.Indirect, (indirect, references) => {
		const { resource } = references.buffer(indirect.handle);
		const offset = number_of(indirect.offset);
		return ({ compute }) => compute!.dispatchWorkgroupsIndirect(resource, offset);
	}),

	[webgpu.Command.SetVertexBuffer]: command(CommandScope.Render, webgpu.SetVertexBuffer, ({ slot, handle, ...range }, references) => {
		const resource = handle ? references.buffer(handle).resource : null;
		const [offset, size] = [range.offset, range.size].map(number_of);
		return ({ render }) => render!.setVertexBuffer(slot, resource, offset, size || undefined);
	}),

	[webgpu.Command.SetIndexBuffer]: command(CommandScope.Render, webgpu.SetIndexBuffer, ({ handle, format, ...range }, references) => {
		const { resource } = references.buffer(handle);
		const index_format = required_name(webgpu.IndexFormat, format);
		const [offset, size] = [range.offset, range.size].map(number_of);
		return ({ render }) => render!.setIndexBuffer(resource, index_format, offset, size || undefined);
	}),

	[webgpu.Command.Draw]: command(CommandScope.Render, webgpu.Draw, ({ vertex_count, instance_count, first_vertex, first_instance }) => {
		return ({ render }) => render!.draw(vertex_count, instance_count, first_vertex, first_instance);
	}),

	[webgpu.Command.DrawIndexed]: command(CommandScope.Render, webgpu.DrawIndexed, draw => {
		const { index_count, instance_count, first_index, base_vertex, first_instance } = draw;
		return ({ render }) => render!.drawIndexed(index_count, instance_count, first_index, base_vertex, first_instance);
	}),

	[webgpu.Command.DrawIndirect]: command(CommandScope.Render, webgpu.Indirect, (indirect, references) => {
		const { resource } = references.buffer(indirect.handle);
		const offset = number_of(indirect.offset);
		return ({ render }) => render!.drawIndirect(resource, offset);
	}),

	[webgpu.Command.DrawIndexedIndirect]: command(CommandScope.Render, webgpu.Indirect, (indirect, references) => {
		const { resource } = references.buffer(indirect.handle);
		const offset = number_of(indirect.offset);
		return ({ render }) => render!.drawIndexedIndirect(resource, offset);
	}),

	[webgpu.Command.SetViewport]: command(CommandScope.Render, webgpu.SetViewport, ({ x, y, width, height, min_depth, max_depth }) => {
		return ({ render }) => render!.setViewport(x, y, width, height, min_depth, max_depth);
	}),

	[webgpu.Command.SetScissor]: command(CommandScope.Render, webgpu.SetScissor, ({ x, y, width, height }) => {
		return ({ render }) => render!.setScissorRect(x, y, width, height);
	}),

	[webgpu.Command.SetBlendConstant]: command(CommandScope.Render, webgpu.SetBlendConstant, ({ color }) => {
		const values = [...color];
		return ({ render }) => render!.setBlendConstant(values);
	}),

	[webgpu.Command.SetStencilReference]: command(CommandScope.Render, webgpu.SetNumber, ({ value }) => {
		return ({ render }) => render!.setStencilReference(value);
	}),

	[webgpu.Command.BeginOcclusionQuery]: command(CommandScope.Render, webgpu.SetNumber, ({ value }) => {
		return ({ render }) => render!.beginOcclusionQuery(value);
	}),

	[webgpu.Command.EndOcclusionQuery]: command(
		CommandScope.Render,
		webgpu.CommandHeader,
		() =>
			({ render }) =>
				render!.endOcclusionQuery()
	),
} satisfies Record<webgpu.Command, unknown>;

/**
 * Read the commands of a submission.
 * @throws EINVAL when they don't make sense, ENOENT when they use something that isn't there
 */
export function read_commands(bytes: Uint8Array, references: GpuReferences): RecordCommand[] {
	const recorded: RecordCommand[] = [];
	let scope = CommandScope.Encoder;

	for (let start = 0; start < bytes.byteLength;) {
		const { type, struct_size, size } = read_struct(webgpu.CommandHeader, bytes, start, webgpu.CommandHeader.size);
		if (size % 8 || struct_size < webgpu.CommandHeader.size || struct_size > size) throw withErrno('EINVAL');
		if (start + size > bytes.byteLength) throw withErrno('EINVAL');

		const found = (commands as unknown as Partial<Record<number, CommandType<object>>>)[type];
		if (!found) throw withErrno('EINVAL');

		const in_pass = found.scope == CommandScope.Pass && scope != CommandScope.Encoder;
		if (found.scope != scope && !in_pass) throw withErrno('EINVAL');

		const data = bytes.subarray(start, start + size);
		recorded.push(found.read(read_struct(found.Struct, data, 0, struct_size), references, data, scope));
		start += size;

		if ((type as webgpu.Command) == webgpu.Command.BeginComputePass) scope = CommandScope.Compute;
		else if ((type as webgpu.Command) == webgpu.Command.BeginRenderPass) scope = CommandScope.Render;
		else if ((type as webgpu.Command) == webgpu.Command.EndPass) scope = CommandScope.Encoder;
	}

	if (scope != CommandScope.Encoder) throw withErrno('EINVAL');
	return recorded;
}
