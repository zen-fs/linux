// SPDX-License-Identifier: LGPL-3.0-or-later
import * as uapi from '@zenfs/linux/uapi/webgpu_drm';
import { GpuCommand, GpuDepthStencilFlag, GpuObjectType, gpuUndefined } from '@zenfs/linux/uapi/webgpu_drm';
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

const texel_buffer = (references: GpuReferences, { handle, bytes_per_row, rows_per_image, offset }: uapi.GpuTexelBuffer): GPUTexelCopyBufferInfo => ({
	buffer: references.buffer(handle).resource,
	bytesPerRow: bytes_per_row || undefined,
	rowsPerImage: rows_per_image || undefined,
	offset: number_of(offset),
});

const texel_texture = (references: GpuReferences, { texture, mip_level, x, y, z, aspect }: uapi.GpuTexelTexture): GPUTexelCopyTextureInfo => ({
	texture: references.texture(texture),
	mipLevel: mip_level,
	origin: [x, y, z],
	aspect: name_of(uapi.GpuTextureAspect, aspect),
});

const defined = (value: number): number | undefined => (value == gpuUndefined ? undefined : value);

function timestamp_writes(
	references: GpuReferences,
	{ query_set, beginning_index, end_index }: uapi.GpuTimestampWrites
): GPUComputePassTimestampWrites | undefined {
	if (!query_set) return;
	return {
		querySet: references.find(GpuObjectType.QuerySet, query_set),
		beginningOfPassWriteIndex: defined(beginning_index),
		endOfPassWriteIndex: defined(end_index),
	};
}

function color_attachment(references: GpuReferences, attachment: uapi.GpuColorAttachment): GPURenderPassColorAttachment | null {
	const { view, resolve_target, depth_slice, load_operation, store_operation, clear_value } = attachment;
	if (!view) return null;
	return {
		view: references.find(GpuObjectType.TextureView, view),
		resolveTarget: resolve_target ? references.find(GpuObjectType.TextureView, resolve_target) : undefined,
		depthSlice: defined(depth_slice),
		loadOp: required_name(uapi.GpuLoadOp, load_operation),
		storeOp: required_name(uapi.GpuStoreOp, store_operation),
		clearValue: [...clear_value],
	};
}

function depth_stencil_attachment(
	references: GpuReferences,
	attachment: uapi.GpuDepthStencilAttachment
): GPURenderPassDepthStencilAttachment | undefined {
	const { view, flags } = attachment;
	check_flags(flags, GpuDepthStencilFlag.DepthReadOnly | GpuDepthStencilFlag.StencilReadOnly);
	if (!view) return;
	return {
		view: references.find(GpuObjectType.TextureView, view),
		depthLoadOp: name_of(uapi.GpuLoadOp, attachment.depth_load_operation),
		depthStoreOp: name_of(uapi.GpuStoreOp, attachment.depth_store_operation),
		depthClearValue: attachment.depth_clear_value,
		depthReadOnly: !!(flags & GpuDepthStencilFlag.DepthReadOnly),
		stencilLoadOp: name_of(uapi.GpuLoadOp, attachment.stencil_load_operation),
		stencilStoreOp: name_of(uapi.GpuStoreOp, attachment.stencil_store_operation),
		stencilClearValue: attachment.stencil_clear_value,
		stencilReadOnly: !!(flags & GpuDepthStencilFlag.StencilReadOnly),
	};
}

const copy_size = ({ width, height, depth_or_layers }: { width: number; height: number; depth_or_layers: number }): number[] => [
	width,
	height,
	depth_or_layers,
];

const commands = {
	[GpuCommand.CopyBufferToBuffer]: command(CommandScope.Encoder, uapi.GpuCopyBufferToBuffer, (copy, references) => {
		const { resource: source } = references.buffer(copy.source);
		const { resource: destination } = references.buffer(copy.destination);
		const [source_offset, destination_offset, size] = [copy.source_offset, copy.destination_offset, copy.size].map(number_of);
		return ({ encoder }) => encoder.copyBufferToBuffer(source, source_offset, destination, destination_offset, size);
	}),

	[GpuCommand.CopyBufferToTexture]: command(CommandScope.Encoder, uapi.GpuCopyBufferToTexture, (copy, references) => {
		const source = texel_buffer(references, copy.source);
		const destination = texel_texture(references, copy.destination);
		return ({ encoder }) => encoder.copyBufferToTexture(source, destination, copy_size(copy));
	}),

	[GpuCommand.CopyTextureToBuffer]: command(CommandScope.Encoder, uapi.GpuCopyTextureToBuffer, (copy, references) => {
		const source = texel_texture(references, copy.source);
		const destination = texel_buffer(references, copy.destination);
		return ({ encoder }) => encoder.copyTextureToBuffer(source, destination, copy_size(copy));
	}),

	[GpuCommand.CopyTextureToTexture]: command(CommandScope.Encoder, uapi.GpuCopyTextureToTexture, (copy, references) => {
		const source = texel_texture(references, copy.source);
		const destination = texel_texture(references, copy.destination);
		return ({ encoder }) => encoder.copyTextureToTexture(source, destination, copy_size(copy));
	}),

	[GpuCommand.ClearBuffer]: command(CommandScope.Encoder, uapi.GpuClearBuffer, (clear, references) => {
		const { resource } = references.buffer(clear.handle);
		const [offset, size] = [clear.offset, clear.size].map(number_of);
		return ({ encoder }) => encoder.clearBuffer(resource, offset, size || undefined);
	}),

	[GpuCommand.ResolveQuerySet]: command(CommandScope.Encoder, uapi.GpuResolveQuerySet, (resolve, references) => {
		const query_set = references.find(GpuObjectType.QuerySet, resolve.query_set);
		const { resource: destination } = references.buffer(resolve.destination);
		const { first_query, query_count } = resolve;
		const offset = number_of(resolve.destination_offset);
		return ({ encoder }) => encoder.resolveQuerySet(query_set, first_query, query_count, destination, offset);
	}),

	[GpuCommand.BeginComputePass]: command(CommandScope.Encoder, uapi.GpuBeginComputePass, ({ timestamps }, references) => {
		const timestampWrites = timestamp_writes(references, timestamps);
		return recorder => void (recorder.compute = recorder.encoder.beginComputePass({ timestampWrites }));
	}),

	[GpuCommand.BeginRenderPass]: command(CommandScope.Encoder, uapi.GpuBeginRenderPass, (pass, references, data) => {
		const { occlusion_query_set } = pass;
		const descriptor: GPURenderPassDescriptor = {
			colorAttachments: read_array(uapi.GpuColorAttachment, data, pass.color_attachments).map(each => color_attachment(references, each)),
			depthStencilAttachment: depth_stencil_attachment(references, pass.depth_stencil),
			occlusionQuerySet: occlusion_query_set ? references.find(GpuObjectType.QuerySet, occlusion_query_set) : undefined,
			timestampWrites: timestamp_writes(references, pass.timestamps),
		};
		return recorder => void (recorder.render = recorder.encoder.beginRenderPass(descriptor));
	}),

	[GpuCommand.EndPass]: command(CommandScope.Pass, uapi.GpuCommandHeader, () => recorder => {
		(recorder.compute ?? recorder.render)!.end();
		recorder.compute = recorder.render = undefined;
	}),

	[GpuCommand.SetPipeline]: command(CommandScope.Pass, uapi.GpuSetPipeline, ({ pipeline }, references, data, scope) => {
		if (scope == CommandScope.Compute) {
			const resource = references.find(GpuObjectType.ComputePipeline, pipeline);
			return ({ compute }) => compute!.setPipeline(resource);
		}
		const resource = references.find(GpuObjectType.RenderPipeline, pipeline);
		return ({ render }) => render!.setPipeline(resource);
	}),

	[GpuCommand.SetBindGroup]: command(CommandScope.Pass, uapi.GpuSetBindGroup, ({ index, bind_group, dynamic_offsets }, references, data) => {
		const resource = bind_group ? references.find(GpuObjectType.BindGroup, bind_group) : null;
		const offsets = read_numbers(data, dynamic_offsets);
		return ({ compute, render }) => (compute ?? render)!.setBindGroup(index, resource, offsets);
	}),

	[GpuCommand.Dispatch]: command(
		CommandScope.Compute,
		uapi.GpuDispatch,
		({ x, y, z }) =>
			({ compute }) =>
				compute!.dispatchWorkgroups(x, y, z)
	),

	[GpuCommand.DispatchIndirect]: command(CommandScope.Compute, uapi.GpuIndirect, (indirect, references) => {
		const { resource } = references.buffer(indirect.handle);
		const offset = number_of(indirect.offset);
		return ({ compute }) => compute!.dispatchWorkgroupsIndirect(resource, offset);
	}),

	[GpuCommand.SetVertexBuffer]: command(CommandScope.Render, uapi.GpuSetVertexBuffer, ({ slot, handle, ...range }, references) => {
		const resource = handle ? references.buffer(handle).resource : null;
		const [offset, size] = [range.offset, range.size].map(number_of);
		return ({ render }) => render!.setVertexBuffer(slot, resource, offset, size || undefined);
	}),

	[GpuCommand.SetIndexBuffer]: command(CommandScope.Render, uapi.GpuSetIndexBuffer, ({ handle, format, ...range }, references) => {
		const { resource } = references.buffer(handle);
		const index_format = required_name(uapi.GpuIndexFormat, format);
		const [offset, size] = [range.offset, range.size].map(number_of);
		return ({ render }) => render!.setIndexBuffer(resource, index_format, offset, size || undefined);
	}),

	[GpuCommand.Draw]: command(CommandScope.Render, uapi.GpuDraw, ({ vertex_count, instance_count, first_vertex, first_instance }) => {
		return ({ render }) => render!.draw(vertex_count, instance_count, first_vertex, first_instance);
	}),

	[GpuCommand.DrawIndexed]: command(CommandScope.Render, uapi.GpuDrawIndexed, draw => {
		const { index_count, instance_count, first_index, base_vertex, first_instance } = draw;
		return ({ render }) => render!.drawIndexed(index_count, instance_count, first_index, base_vertex, first_instance);
	}),

	[GpuCommand.DrawIndirect]: command(CommandScope.Render, uapi.GpuIndirect, (indirect, references) => {
		const { resource } = references.buffer(indirect.handle);
		const offset = number_of(indirect.offset);
		return ({ render }) => render!.drawIndirect(resource, offset);
	}),

	[GpuCommand.DrawIndexedIndirect]: command(CommandScope.Render, uapi.GpuIndirect, (indirect, references) => {
		const { resource } = references.buffer(indirect.handle);
		const offset = number_of(indirect.offset);
		return ({ render }) => render!.drawIndexedIndirect(resource, offset);
	}),

	[GpuCommand.SetViewport]: command(CommandScope.Render, uapi.GpuSetViewport, ({ x, y, width, height, min_depth, max_depth }) => {
		return ({ render }) => render!.setViewport(x, y, width, height, min_depth, max_depth);
	}),

	[GpuCommand.SetScissor]: command(CommandScope.Render, uapi.GpuSetScissor, ({ x, y, width, height }) => {
		return ({ render }) => render!.setScissorRect(x, y, width, height);
	}),

	[GpuCommand.SetBlendConstant]: command(CommandScope.Render, uapi.GpuSetBlendConstant, ({ color }) => {
		const values = [...color];
		return ({ render }) => render!.setBlendConstant(values);
	}),

	[GpuCommand.SetStencilReference]: command(CommandScope.Render, uapi.GpuSetNumber, ({ value }) => {
		return ({ render }) => render!.setStencilReference(value);
	}),

	[GpuCommand.BeginOcclusionQuery]: command(CommandScope.Render, uapi.GpuSetNumber, ({ value }) => {
		return ({ render }) => render!.beginOcclusionQuery(value);
	}),

	[GpuCommand.EndOcclusionQuery]: command(
		CommandScope.Render,
		uapi.GpuCommandHeader,
		() =>
			({ render }) =>
				render!.endOcclusionQuery()
	),
} satisfies Record<GpuCommand, unknown>;

/**
 * Read the commands of a submission.
 * @throws EINVAL when they don't make sense, ENOENT when they use something that isn't there
 */
export function read_commands(bytes: Uint8Array, references: GpuReferences): RecordCommand[] {
	const recorded: RecordCommand[] = [];
	let scope = CommandScope.Encoder;

	for (let start = 0; start < bytes.byteLength;) {
		const { type, struct_size, size } = read_struct(uapi.GpuCommandHeader, bytes, start, uapi.GpuCommandHeader.size);
		if (size % 8 || struct_size < uapi.GpuCommandHeader.size || struct_size > size) throw withErrno('EINVAL');
		if (start + size > bytes.byteLength) throw withErrno('EINVAL');

		const found = (commands as unknown as Partial<Record<number, CommandType<object>>>)[type];
		if (!found) throw withErrno('EINVAL');

		const in_pass = found.scope == CommandScope.Pass && scope != CommandScope.Encoder;
		if (found.scope != scope && !in_pass) throw withErrno('EINVAL');

		const data = bytes.subarray(start, start + size);
		recorded.push(found.read(read_struct(found.Struct, data, 0, struct_size), references, data, scope));
		start += size;

		if ((type as GpuCommand) == GpuCommand.BeginComputePass) scope = CommandScope.Compute;
		else if ((type as GpuCommand) == GpuCommand.BeginRenderPass) scope = CommandScope.Render;
		else if ((type as GpuCommand) == GpuCommand.EndPass) scope = CommandScope.Encoder;
	}

	if (scope != CommandScope.Encoder) throw withErrno('EINVAL');
	return recorded;
}
