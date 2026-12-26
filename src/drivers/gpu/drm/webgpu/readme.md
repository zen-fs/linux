# WebGPU

The `webgpu` module has a graphics card for what `navigator.gpu` can do, with ioctls of its own like the ones of any other GPU.
Everything here is in `uapi/webgpu_drm.ts`, which also has the constants. Their numbers are the ones in `webgpu.h`, with 0 for the default.
Usages, shader stages and write masks are the ones that WebGPU has in JavaScript.

The card is there when the browser gives out an adapter. A `GPUDevice` is only requested once a program uses the card,
and destroyed when nothing does anymore. All programs share it, with every feature and the highest limits that the adapter has.

## ioctls

| Number | Name                           |                                                   | Structure                                                                                                                 |
| ------ | ------------------------------ | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 0x40   | `DRM_IOCTL_WEBGPU_QUERY`       | Info, features, limits, or what went wrong        | `u32 query, size; u64 data`                                                                                               |
| 0x41   | `DRM_IOCTL_WEBGPU_CREATE`      | Make a buffer, texture, pipeline or anything else | `u32 type, flags; u64 data; u32 size, struct_size, handle, pad`                                                           |
| 0x42   | `DRM_IOCTL_WEBGPU_DESTROY`     | Let go of what has no GEM handle                  | `u32 handle, pad`                                                                                                         |
| 0x43   | `DRM_IOCTL_WEBGPU_MMAP_OFFSET` | Get the offset to map a buffer with               | `u32 handle, pad; u64 offset`                                                                                             |
| 0x44   | `DRM_IOCTL_WEBGPU_SUBMIT`      | Copy ranges and run commands                      | `u64 commands, syncs, ranges; u32 commands_size, sync_count, sync_stride, range_count, range_stride, flags; u64 sequence` |

Waiting is what sync objects are for. Memory is freed when nothing uses it: not a handle, a mapping, a bind group, or work that didn't start.

### Query

`size` is how much fits at `data`, and is set to how much there is. With a `size` of 0 that is all it does.

| `query` |                                                      |
| ------- | ---------------------------------------------------- |
| 1       | `info`                                               |
| 2       | the features, as a `u32` each                        |
| 3       | `limits`, with the fields that `DrmWebgpuLimits` has |
| 4       | `error`. This starts over once it is read.           |

### Create

`data` has the structure for the type of the object, which is `struct_size` bytes, and then everything that the structure refers to.

Buffers and textures have GEM handles, for `GEM_CLOSE` and PRIME. The rest have handles that are only for this driver, and `DESTROY`.

This waits until the browser has said whether it accepts the object. With flag 1 it doesn't, so what is wrong is only there for
`query` later, and in whatever uses the object. That is for objects that are made all the time, like bind groups.

| `type` |                 | Structure                                                                                                                                                                                                                                                                                                                                                                    |
| ------ | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1      | Buffer          | `u64 size; u32 usage, pad`                                                                                                                                                                                                                                                                                                                                                   |
| 2      | Texture         | `u32 width, height, depth_or_layers, mip_level_count, sample_count, dimension, format, usage; array view_formats; u32 pad`                                                                                                                                                                                                                                                   |
| 3      | TextureView     | `u32 texture, format, dimension, aspect, base_mip_level, mip_level_count, base_array_layer, array_layer_count, usage, pad`                                                                                                                                                                                                                                                   |
| 4      | Sampler         | `u32 address_mode_u, address_mode_v, address_mode_w, mag_filter, min_filter, mipmap_filter; f32 lod_min_clamp, lod_max_clamp; u32 compare, max_anisotropy`                                                                                                                                                                                                                   |
| 5      | ShaderModule    | `string code`                                                                                                                                                                                                                                                                                                                                                                |
| 6      | BindGroupLayout | `array entries; u32 pipeline, index, pad`                                                                                                                                                                                                                                                                                                                                    |
| 7      | BindGroup       | `u32 layout; array entries`                                                                                                                                                                                                                                                                                                                                                  |
| 8      | PipelineLayout  | `array bind_group_layouts; u32 pad`                                                                                                                                                                                                                                                                                                                                          |
| 9      | ComputePipeline | `u32 layout; programmable_stage compute; u32 pad`                                                                                                                                                                                                                                                                                                                            |
| 10     | RenderPipeline  | `u32 layout, flags, topology, strip_index_format, front_face, cull_mode, sample_count, sample_mask; programmable_stage vertex, fragment; array vertex_buffers, targets; u32 depth_stencil_format, depth_compare; stencil_face stencil_front, stencil_back; u32 stencil_read_mask, stencil_write_mask; s32 depth_bias; f32 depth_bias_slope_scale, depth_bias_clamp; u32 pad` |
| 11     | QuerySet        | `u32 type, count`                                                                                                                                                                                                                                                                                                                                                            |

- A bind group layout can be taken from a pipeline that doesn't have a `layout`, which makes one from its shaders.
- A `mip_level_count`, `sample_count`, `array_layer_count` or `size` of 0 is the default. Masks and `lod_max_clamp` aren't: 0 is 0.
- Shaders are WGSL. A `module` of 0 for `fragment` draws nothing but depth.

### Submit

`commands` has commands one after another. Each starts with a header, `u16 type, struct_size; u32 size`: the size of its structure
along with the header, and how far the next command is. What a command refers to is between them. `size` is a multiple of 8.

Passes can't be split between submissions, and commands that aren't for the open pass fail with `EINVAL`.

| `type` |                      | Structure, after the header                                                                                                      |
| ------ | -------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 0x01   | CopyBufferToBuffer   | `u32 source, destination; u64 source_offset, destination_offset, size`                                                           |
| 0x02   | CopyBufferToTexture  | `texel_buffer source; texel_texture destination; u32 width, height, depth_or_layers, pad`                                        |
| 0x03   | CopyTextureToBuffer  | `texel_texture source; texel_buffer destination; u32 width, height, depth_or_layers, pad`                                        |
| 0x04   | CopyTextureToTexture | `texel_texture source, destination; u32 width, height, depth_or_layers, pad`                                                     |
| 0x05   | ClearBuffer          | `u32 handle, pad; u64 offset, size`                                                                                              |
| 0x06   | ResolveQuerySet      | `u32 query_set, first_query, query_count, destination; u64 destination_offset`                                                   |
| 0x07   | BeginComputePass     | `timestamp_writes timestamps; u32 pad`                                                                                           |
| 0x08   | BeginRenderPass      | `array color_attachments; u32 occlusion_query_set; depth_stencil_attachment depth_stencil; timestamp_writes timestamps; u32 pad` |
| 0x09   | EndPass              |                                                                                                                                  |
| 0x10   | SetPipeline          | `u32 pipeline, pad`                                                                                                              |
| 0x11   | SetBindGroup         | `u32 index, bind_group; array dynamic_offsets; u32 pad`                                                                          |
| 0x12   | Dispatch             | `u32 x, y, z, pad`                                                                                                               |
| 0x13   | DispatchIndirect     | `u32 handle, pad; u64 offset`                                                                                                    |
| 0x20   | SetVertexBuffer      | `u32 slot, handle; u64 offset, size`                                                                                             |
| 0x21   | SetIndexBuffer       | `u32 handle, format; u64 offset, size`                                                                                           |
| 0x22   | Draw                 | `u32 vertex_count, instance_count, first_vertex, first_instance`                                                                 |
| 0x23   | DrawIndexed          | `u32 index_count, instance_count, first_index; s32 base_vertex; u32 first_instance, pad`                                         |
| 0x24   | DrawIndirect         | `u32 handle, pad; u64 offset`                                                                                                    |
| 0x25   | DrawIndexedIndirect  | `u32 handle, pad; u64 offset`                                                                                                    |
| 0x26   | SetViewport          | `f32 x, y, width, height, min_depth, max_depth`                                                                                  |
| 0x27   | SetScissor           | `u32 x, y, width, height`                                                                                                        |
| 0x28   | SetBlendConstant     | `f64 color[4]`                                                                                                                   |
| 0x29   | SetStencilReference  | `u32 value, pad`                                                                                                                 |
| 0x2a   | BeginOcclusionQuery  | `u32 value, pad`                                                                                                                 |
| 0x2b   | EndOcclusionQuery    |                                                                                                                                  |

`syncs` are sync objects, with `flags` of 1 to wait for the fence of one before the work starts, and 2 to give one a fence for when it is done.
`point` is for timelines. Work of the same open file always starts in the order it was submitted.

`ranges` say what to copy between buffers and mappings, which is the next section.

### Structures in structures

Offsets are in bytes from the start of the structure or the command. `stride` is the size of each element.

|                            |                                                                                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `array`                    | `u32 offset, count, stride`                                                                                                                                     |
| `string`                   | `u32 offset, length`                                                                                                                                            |
| `programmable_stage`       | `u32 module; string entry_point; array constants`                                                                                                               |
| `constant`                 | `string name; f64 value`                                                                                                                                        |
| `bind_group_layout_entry`  | `u32 binding, visibility, type, kind, flags, view_dimension, format, pad; u64 min_binding_size`                                                                 |
| `bind_group_entry`         | `u32 binding, type, handle, pad; u64 offset, size`                                                                                                              |
| `vertex_buffer_layout`     | `u64 array_stride; u32 step_mode; array attributes`                                                                                                             |
| `vertex_attribute`         | `u32 format, shader_location; u64 offset`                                                                                                                       |
| `color_target`             | `u32 format, write_mask, flags; blend_component color, alpha; u32 pad`                                                                                          |
| `blend_component`          | `u32 src_factor, dst_factor, operation`                                                                                                                         |
| `stencil_face`             | `u32 compare, fail_operation, depth_fail_operation, pass_operation`                                                                                             |
| `texel_buffer`             | `u32 handle, bytes_per_row, rows_per_image, pad; u64 offset`                                                                                                    |
| `texel_texture`            | `u32 texture, mip_level, x, y, z, aspect`                                                                                                                       |
| `color_attachment`         | `u32 view, resolve_target, depth_slice, load_operation, store_operation, pad; f64 clear_value[4]`                                                               |
| `depth_stencil_attachment` | `u32 view, flags, depth_load_operation, depth_store_operation; f32 depth_clear_value; u32 stencil_load_operation, stencil_store_operation, stencil_clear_value` |
| `timestamp_writes`         | `u32 query_set, beginning_index, end_index`                                                                                                                     |
| `sync`                     | `u32 handle, flags; u64 point`                                                                                                                                  |
| `range`                    | `u32 handle, flags; u64 offset, size`                                                                                                                           |
| `info`                     | `char vendor[64], architecture[64], device[64], description[256]; u32 subgroup_min_size, subgroup_max_size, is_fallback, pad`                                   |
| `error`                    | `u64 sequence; u32 code, count; char message[1008]`                                                                                                             |

### Other versions

Structures can only get new fields at the end, which mean what they did before when they are 0. The sizes that a program gives are the ones
it was built with. What it doesn't have is 0, and if it uses something that isn't known here the ioctl fails with `E2BIG`. `pad` has to be 0.

## Mapping buffers

Any buffer can be mapped, with `MAP_SHARED` and the offset from `MMAP_OFFSET`. A GPU can't use the memory of a program,
so a mapping is a copy, and is only made to match the buffer where a submission says so:

- A range with flag 1 is uploaded before the commands. It has what was in memory when `SUBMIT` was called, so the memory can be used again right away.
- A range with flag 2 is downloaded after the commands, before the fence of the submission is signaled. Until then it can change at any time.
- Nothing else is copied. A new mapping is all zero, whatever is in the buffer.

A submission without commands only copies. Offsets and sizes are multiples of 4, and copying costs as much as the ranges are long.
Mappings belong to the open file that they were made with. When it has more than one of a buffer, the newest is uploaded and all of them are downloaded to.

```c
struct drm_webgpu_range range = {.handle = buffer, .flags = 1 | 2, .size = length};
struct drm_webgpu_sync sync = {.handle = done, .flags = 2};
struct drm_webgpu_submit submit = {
	.commands = (uintptr_t)commands, .commands_size = sizeof(commands),
	.syncs = (uintptr_t)&sync, .sync_count = 1, .sync_stride = sizeof(sync),
	.ranges = (uintptr_t)&range, .range_count = 1, .range_stride = sizeof(range),
};
ioctl(fd, DRM_IOCTL_WEBGPU_SUBMIT, &submit);
```

## Errors

|          |                                                                       |
| -------- | --------------------------------------------------------------------- |
| `ENOENT` | there is no such object or sync object                                |
| `EINVAL` | something doesn't make sense, or the browser doesn't accept an object |
| `EFAULT` | a pointer is bad                                                      |
| `ENOMEM` | the GPU doesn't have enough memory                                    |
| `EIO`    | the device was lost                                                   |
| `ENODEV` | the card is gone                                                      |

Browsers check commands after `SUBMIT` has returned. When they don't accept them, none of the commands run and nothing is downloaded, but ranges are still uploaded.
The fence is signaled anyway, like that of any GPU that hangs. It has an error, which a `sync_file` shows, and `query` 4 has the message
and the `sequence` of the first submission that failed. Asking for that after waiting is enough to know whether everything until then worked.

Losing the `GPUDevice` is a reset. Work that isn't done ends with `EIO`, and so does everything else with files that used the device, since what they had is gone.
Opening the card again gets a new one. If there is no adapter anymore the card is unplugged: its nodes are removed, and files that are open fail with `ENODEV`.

## What isn't there

Render bundles, external textures, immediates, labels and debug groups, and displays.
