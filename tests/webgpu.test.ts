// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_RDWR } from '@zenfs/core/constants';
import { drm, wait_for_device_probe, web_gpu } from '@zenfs/linux';
import { MapFlag } from '@zenfs/linux/uapi/abi';
import { DrmCommand, DrmSyncobjCreate, DrmSyncobjWait, DrmGemClose, DrmPrimeHandle } from '@zenfs/linux/uapi/drm';
import * as uapi from '@zenfs/linux/uapi/webgpu_drm';
import { DrmWebgpuCommand, GpuCommand, GpuCreateFlag, GpuObjectType, GpuQuery, GpuRangeFlag, GpuSyncFlag } from '@zenfs/linux/uapi/webgpu_drm';
import { Errno } from 'kerium';
import { encodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { afterEach, before, beforeEach, suite, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { boot } from './common.ts';
import type { FakeBuffer } from './fakes/webgpu.ts';
import { FakeGpu, log, shaders } from './fakes/webgpu.ts';
import { Program } from './guest/drm.ts';
import { assemble, run_program } from './guest/wasm.ts';
import type { Fields } from './guest/webgpu.ts';
import { command, concat, encode, list, numbers, text } from './guest/webgpu.ts';

const page = 4096;
const render = '/dev/dri/renderD128';
const storage = 0x80;
const forever = 2n ** 63n - 1n;

let gpu: FakeGpu;

before(async () => {
	await boot();
	await drm.init();
	shaders.set('double', ([values]) => values.forEach((value, i) => (values[i] = value * 2)));
});

beforeEach(async () => {
	gpu = new FakeGpu();
	Object.defineProperty(navigator, 'gpu', { value: gpu, configurable: true });
	log.length = 0;
	await web_gpu.init();
	await wait_for_device_probe();
});

afterEach(async () => {
	await web_gpu.dispose();
	delete (navigator as { gpu?: unknown }).gpu;
});

/** What a small library for the driver would have */
class Client extends Program {
	fd: number = -1;

	static async open(): Promise<Client> {
		const client = new Client();
		client.fd = await client.open(render);
		assert.ok(client.fd >= 0);
		return client;
	}

	async try_create(type: GpuObjectType, Struct: Parameters<typeof encode>[0], fields: Fields, flags: number = 0) {
		const data = encode(Struct, fields);
		return await this.try_ioctl(this.fd, DrmWebgpuCommand.Create, uapi.DrmWebgpuCreate, {
			...{ type, flags, size: data.byteLength, struct_size: Struct.size },
			data: BigInt(this.put(data)),
		});
	}

	async create(...args: Parameters<Client['try_create']>): Promise<number> {
		const { result, value } = await this.try_create(...args);
		assert.equal(result, 0, `Creating an object failed with ${Errno[-result]}`);
		return value.handle;
	}

	async create_mapped(size: number): Promise<{ buffer: number; address: number }> {
		const buffer = await this.create(GpuObjectType.Buffer, uapi.DrmWebgpuBuffer, { size: BigInt(size), usage: storage });
		return { buffer, address: await this.map(this.fd, size, await this.offset_of(buffer)) };
	}

	async offset_of(handle: number): Promise<bigint> {
		return (await this.ioctl(this.fd, DrmWebgpuCommand.MmapOffset, uapi.DrmWebgpuMmapOffset, { handle })).offset;
	}

	async create_syncobj(): Promise<number> {
		return (await this.ioctl(this.fd, DrmCommand.SyncobjCreate, DrmSyncobjCreate)).handle;
	}

	async create_compute(code: string, buffer: number): Promise<{ pipeline: number; group: number }> {
		const module = await this.create(GpuObjectType.ShaderModule, uapi.DrmWebgpuShaderModule, { code: text(code) });
		const pipeline = await this.create(GpuObjectType.ComputePipeline, uapi.DrmWebgpuComputePipeline, {
			compute: { module, entry_point: text('main'), constants: list(uapi.GpuConstant, { name: text('scale'), value: 1.5 }) },
		});
		const layout = await this.create(GpuObjectType.BindGroupLayout, uapi.DrmWebgpuBindGroupLayout, { pipeline });
		const entries = list(uapi.GpuBindGroupEntry, { type: uapi.GpuBindingType.Buffer, handle: buffer });
		return { pipeline, group: await this.create(GpuObjectType.BindGroup, uapi.DrmWebgpuBindGroup, { layout, entries }) };
	}

	try_submit(commands: Uint8Array[], ranges: Fields[] = [], syncs: Fields[] = []) {
		const data = concat(...commands);
		const array = (Struct: Parameters<typeof encode>[0], items: Fields[]): bigint =>
			BigInt(this.put(concat(...items.map(item => encode(Struct, item)))));
		return this.try_ioctl(this.fd, DrmWebgpuCommand.Submit, uapi.DrmWebgpuSubmit, {
			...{ commands: BigInt(this.put(data)), commands_size: data.byteLength },
			...{ syncs: array(uapi.DrmWebgpuSync, syncs), sync_count: syncs.length, sync_stride: uapi.DrmWebgpuSync.size },
			...{ ranges: array(uapi.DrmWebgpuRange, ranges), range_count: ranges.length, range_stride: uapi.DrmWebgpuRange.size },
		});
	}

	async submit(...args: Parameters<Client['try_submit']>): Promise<bigint> {
		const { result, value } = await this.try_submit(...args);
		assert.equal(result, 0, `Submitting failed with ${Errno[-result]}`);
		return value.sequence;
	}

	async wait(handle: number, timeout_nsec: bigint = forever): Promise<number> {
		const handles = BigInt(this.put(new Uint32Array([handle])));
		const fields = { handles, count_handles: 1, timeout_nsec };
		return (await this.try_ioctl(this.fd, DrmCommand.SyncobjWait, DrmSyncobjWait, fields)).result;
	}

	/** Submit something and wait for it */
	async run(commands: Uint8Array[], ranges: Fields[] = []): Promise<void> {
		const syncobj = await this.create_syncobj();
		await this.submit(commands, ranges, [{ handle: syncobj, flags: GpuSyncFlag.Signal }]);
		assert.equal(await this.wait(syncobj), 0);
	}

	async query(query: GpuQuery, size: number = 4096): Promise<Uint8Array> {
		const data = this.put(size);
		const answer = await this.ioctl(this.fd, DrmWebgpuCommand.Query, uapi.DrmWebgpuQuery, { query, size, data: BigInt(data) });
		return this.memory.read(data, answer.size);
	}

	async take_error(): Promise<uapi.DrmWebgpuError> {
		return new uapi.DrmWebgpuError((await this.query(GpuQuery.Error)).buffer, 0);
	}

	numbers(address: number, count: number): number[] {
		return [...new Uint32Array(this.memory.read(address, count * 4).buffer)];
	}
}

const compute = ({ pipeline, group }: { pipeline: number; group: number }): Uint8Array[] => [
	command(GpuCommand.BeginComputePass, uapi.GpuBeginComputePass),
	command(GpuCommand.SetPipeline, uapi.GpuSetPipeline, { pipeline }),
	command(GpuCommand.SetBindGroup, uapi.GpuSetBindGroup, { bind_group: group }),
	command(GpuCommand.Dispatch, uapi.GpuDispatch, { x: 1, y: 1, z: 1 }),
	command(GpuCommand.EndPass),
];

suite('The card', () => {
	test('is there when there is a GPU', async () => {
		assert.equal(fs.readlinkSync('/sys/bus/platform/devices/webgpu/driver').split('/').at(-1), 'webgpu');
		assert.ok(fs.existsSync(render));
		await web_gpu.dispose();
		assert.equal(fs.existsSync(render), false);

		gpu.present = false;
		await web_gpu.init();
		await wait_for_device_probe();
		assert.equal(fs.existsSync(render), false);
	});

	test('only uses the GPU while something needs it', async () => {
		const client = await Client.open();
		assert.equal(gpu.devices.length, 0);
		await client.query(GpuQuery.Info);
		const other = await Client.open();
		await other.query(GpuQuery.Info);
		assert.equal(gpu.devices.length, 1);

		await client.call('SYS_close', client.fd);
		assert.equal(gpu.device.is_lost, false);
		await other.call('SYS_close', other.fd);
		assert.equal(gpu.device.is_lost, true);

		await (await Client.open()).query(GpuQuery.Info);
		assert.equal(gpu.devices.length, 2);
	});

	test('queries', async () => {
		const client = await Client.open();
		const info = new uapi.DrmWebgpuInfo((await client.query(GpuQuery.Info)).buffer, 0);
		assert.deepEqual([info.vendor, info.device, info.description, info.subgroup_max_size], ['zenfs', 'Fake GPU', 'é', 128]);

		const features = new Uint32Array((await client.query(GpuQuery.Features)).buffer);
		assert.deepEqual([...features], [uapi.GpuFeature['core-features-and-limits'], uapi.GpuFeature['shader-f16']]);

		const limits = new uapi.DrmWebgpuLimits((await client.query(GpuQuery.Limits)).buffer, 0);
		assert.deepEqual([limits.maxBindGroups, limits.maxTextureDimension1D, limits.maxBufferSize, limits.maxVertexBuffers], [4, 8192, 1048576n, 0]);

		const size = await client.ioctl(client.fd, DrmWebgpuCommand.Query, uapi.DrmWebgpuQuery, { query: GpuQuery.Error });
		assert.equal(size.size, uapi.DrmWebgpuError.size);
		const bad = await client.try_ioctl(client.fd, DrmWebgpuCommand.Query, uapi.DrmWebgpuQuery, { query: 99 });
		assert.equal(bad.result, -Errno.EINVAL);
	});
});

suite('Objects', () => {
	test('are described to WebGPU', async () => {
		const client = await Client.open();
		const texture = await client.create(GpuObjectType.Texture, uapi.DrmWebgpuTexture, {
			...{ width: 16, height: 8, depth_or_layers: 1, usage: 0x10 },
			format: uapi.GpuTextureFormat.rgba8unorm,
			view_formats: numbers(uapi.GpuTextureFormat['rgba8unorm-srgb']),
		});
		const view = await client.create(GpuObjectType.TextureView, uapi.DrmWebgpuTextureView, { texture });
		const module = await client.create(GpuObjectType.ShaderModule, uapi.DrmWebgpuShaderModule, { code: text('triangle') });
		const vertex_buffer = {
			array_stride: 12n,
			attributes: list(uapi.GpuVertexAttribute, { format: uapi.GpuVertexFormat.float32x3, shader_location: 1, offset: 4n }),
		};
		const pipeline = await client.create(GpuObjectType.RenderPipeline, uapi.DrmWebgpuRenderPipeline, {
			vertex: { module, entry_point: text('vertex') },
			vertex_buffers: list(uapi.GpuVertexBufferLayout, {}, vertex_buffer),
			fragment: { module, entry_point: text('fragment') },
			targets: list(uapi.GpuColorTarget, {
				...{ format: uapi.GpuTextureFormat.rgba8unorm, write_mask: 15, flags: 1 },
				color: { src_factor: uapi.GpuBlendFactor['src-alpha'], operation: uapi.GpuBlendOperation.max },
			}),
			sample_mask: 0xffffffff,
			topology: uapi.GpuPrimitiveTopology['triangle-strip'],
		});

		await client.run([
			command(GpuCommand.BeginRenderPass, uapi.GpuBeginRenderPass, {
				color_attachments: list(uapi.GpuColorAttachment, {
					...{ view, depth_slice: uapi.gpuUndefined, clear_value: [0.25, 0.5, 0.75, 1] },
					...{ load_operation: uapi.GpuLoadOp.clear, store_operation: uapi.GpuStoreOp.store },
				}),
			}),
			command(GpuCommand.SetPipeline, uapi.GpuSetPipeline, { pipeline }),
			command(GpuCommand.SetViewport, uapi.GpuSetViewport, { width: 16, height: 8, max_depth: 1 }),
			command(GpuCommand.Draw, uapi.GpuDraw, { vertex_count: 3, instance_count: 1 }),
			command(GpuCommand.EndPass),
		]);

		const [[, { colorAttachments }], [, used], viewport, draw] = log as any[];
		const { loadOp, clearValue, depthSlice, view: attachment } = colorAttachments[0];
		assert.deepEqual([loadOp, clearValue, depthSlice], ['clear', [0.25, 0.5, 0.75, 1], undefined]);
		assert.deepEqual(attachment.descriptor.texture.descriptor.size, [16, 8, 1]);
		assert.deepEqual(attachment.descriptor.texture.descriptor.viewFormats, ['rgba8unorm-srgb']);
		assert.deepEqual(
			[viewport, draw],
			[
				['setViewport', 0, 0, 16, 8, 0, 1],
				['draw', 3, 1, 0, 0],
			]
		);

		const { vertex, fragment, primitive } = used.descriptor;
		assert.deepEqual([vertex.entryPoint, fragment.entryPoint, primitive.topology], ['vertex', 'fragment', 'triangle-strip']);
		const attributes = [{ format: 'float32x3', offset: 4, shaderLocation: 1 }];
		assert.deepEqual(vertex.buffers, [null, { arrayStride: 12, stepMode: undefined, attributes }]);
		assert.deepEqual(fragment.targets[0].blend.color, { srcFactor: 'src-alpha', dstFactor: undefined, operation: 'max' });
	});

	test('the constants and layout of a compute pipeline', async () => {
		const client = await Client.open();
		const { buffer } = await client.create_mapped(16);
		await client.create_compute('double', buffer);
		assert.equal(await client.call('SYS_close', client.fd), 0);
	});

	test('that are described wrong', async () => {
		const client = await Client.open();
		const attempt = async (...args: Parameters<Client['try_create']>) => (await client.try_create(...args)).result;
		const { Buffer, Texture, TextureView, ShaderModule, Sampler, BindGroup } = GpuObjectType;

		assert.equal(await attempt(Buffer, uapi.DrmWebgpuBuffer, { size: 0n }), -Errno.EINVAL);
		assert.equal(await attempt(Buffer, uapi.DrmWebgpuBuffer, { size: 6n }), -Errno.EINVAL);
		assert.equal(await attempt(Buffer, uapi.DrmWebgpuBuffer, { size: 2n ** 60n }), -Errno.EINVAL);
		assert.equal(await attempt(Buffer, uapi.DrmWebgpuBuffer, { size: 4n, usage: 1 }), -Errno.EINVAL);
		assert.equal(await attempt(Buffer, uapi.DrmWebgpuBuffer, { size: 4n, pad: 1 }), -Errno.EINVAL);
		assert.equal(await attempt(Buffer, uapi.DrmWebgpuBuffer, { size: 4n }, 1 << 5), -Errno.EINVAL);
		assert.equal(await attempt(99 as GpuObjectType, uapi.DrmWebgpuBuffer, { size: 4n }), -Errno.EINVAL);
		assert.equal(await attempt(Texture, uapi.DrmWebgpuTexture, { width: 1, height: 1, depth_or_layers: 1, format: 999 }), -Errno.EINVAL);
		assert.equal(await attempt(TextureView, uapi.DrmWebgpuTextureView, { texture: 1 }), -Errno.ENOENT);
		assert.equal(await attempt(Sampler, uapi.DrmWebgpuSampler, { compare: 100 }), -Errno.EINVAL);
		assert.equal(await attempt(ShaderModule, uapi.DrmWebgpuShaderModule, { code: { offset: 8, length: 1 } }), -Errno.EINVAL);
		assert.equal(await attempt(BindGroup, uapi.DrmWebgpuBindGroup, { layout: 1 }), -Errno.ENOENT);

		const module = await client.create(ShaderModule, uapi.DrmWebgpuShaderModule, { code: text('') });
		assert.equal(await attempt(BindGroup, uapi.DrmWebgpuBindGroup, { layout: module }), -Errno.EINVAL);

		const missing = { type: Buffer, size: 16, struct_size: 16 };
		assert.equal((await client.try_ioctl(client.fd, DrmWebgpuCommand.Create, uapi.DrmWebgpuCreate, missing)).result, -Errno.EFAULT);
		const outside = { ...missing, data: BigInt(client.memory.byteLength - 8) };
		assert.equal((await client.try_ioctl(client.fd, DrmWebgpuCommand.Create, uapi.DrmWebgpuCreate, outside)).result, -Errno.EFAULT);
		const beyond = { ...missing, data: 2n ** 40n };
		assert.equal((await client.try_ioctl(client.fd, DrmWebgpuCommand.Create, uapi.DrmWebgpuCreate, beyond)).result, -Errno.EFAULT);
	});

	test('structures of other versions', async () => {
		const client = await Client.open();
		const create = async (bytes: Uint8Array, struct_size: number) => {
			const fields = { type: GpuObjectType.QuerySet, data: BigInt(client.put(bytes)), size: bytes.byteLength, struct_size };
			return (await client.try_ioctl(client.fd, DrmWebgpuCommand.Create, uapi.DrmWebgpuCreate, fields)).result;
		};
		const known = encode(uapi.DrmWebgpuQuerySet, { type: uapi.GpuQueryType.timestamp, count: 2 });
		assert.equal(await create(known.subarray(0, 4), 4), 0);
		assert.equal(await create(concat(known, new Uint8Array(8)), 16), 0);
		assert.equal(await create(concat(known, new Uint8Array(8).fill(1)), 16), -Errno.E2BIG);
		assert.equal(await create(known, 16), -Errno.EINVAL);
	});

	test('that WebGPU does not accept', async () => {
		const client = await Client.open();
		const { result } = await client.try_create(GpuObjectType.ShaderModule, uapi.DrmWebgpuShaderModule, { code: text('invalid') });
		assert.equal(result, -Errno.EINVAL);
		const error = await client.take_error();
		assert.deepEqual([error.code, error.count, error.sequence, error.message], [Errno.EINVAL, 1, 0n, '1:2: nonsense\nShader is invalid']);
		assert.deepEqual([(await client.take_error()).code, (await client.take_error()).count], [0, 0]);

		const module = await client.create(GpuObjectType.ShaderModule, uapi.DrmWebgpuShaderModule, { code: text('invalid') }, GpuCreateFlag.Async);
		await setTimeout(5);
		assert.equal((await client.take_error()).message, '1:2: nonsense\nShader is invalid');
		const pipeline = await client.try_create(GpuObjectType.ComputePipeline, uapi.DrmWebgpuComputePipeline, { compute: { module } });
		assert.equal(pipeline.result, -Errno.EINVAL);
	});

	test('memory is freed when nothing uses it anymore', async () => {
		const client = await Client.open();
		const { buffer, address } = await client.create_mapped(page);
		const { group } = await client.create_compute('double', buffer);
		const { buffers } = gpu.device;

		const destroy = async (handle: number) =>
			(await client.try_ioctl(client.fd, DrmWebgpuCommand.Destroy, uapi.DrmWebgpuDestroy, { handle })).result;
		await client.ioctl(client.fd, DrmCommand.GemClose, DrmGemClose, { handle: buffer });
		assert.equal(buffers.size, 1);
		assert.equal(await destroy(group), 0);
		assert.equal(await destroy(group), -Errno.ENOENT);
		assert.equal(buffers.size, 1);
		await client.call('SYS_munmap', address, page);
		assert.equal(buffers.size, 0);
	});
});

suite('Submissions', () => {
	test('a compute shader on a mapped buffer', async () => {
		const client = await Client.open();
		const { buffer, address } = await client.create_mapped(16);
		client.memory.write(address, new Uint8Array(new Uint32Array([1, 2, 3, 4]).buffer));
		const range = { handle: buffer, flags: GpuRangeFlag.Upload | GpuRangeFlag.Download, offset: 0n, size: 16n };
		await client.run(compute(await client.create_compute('double', buffer)), [range]);
		assert.deepEqual(client.numbers(address, 4), [2, 4, 6, 8]);
	});

	test('only the ranges that were asked for are copied', async () => {
		const client = await Client.open();
		const { buffer, address } = await client.create_mapped(16);
		const { Upload, Download } = GpuRangeFlag;
		client.memory.write(address, new Uint8Array(new Uint32Array([1, 2, 3, 4]).buffer));

		await client.run(compute(await client.create_compute('double', buffer)), [
			{ handle: buffer, flags: Upload, offset: 0n, size: 8n },
			{ handle: buffer, flags: Download, offset: 4n, size: 8n },
		]);
		assert.deepEqual(client.numbers(address, 4), [1, 4, 0, 4]);

		await client.run([], [{ handle: buffer, flags: Download, offset: 0n, size: 16n }]);
		assert.deepEqual(client.numbers(address, 4), [2, 4, 0, 0]);
	});

	test('copies and clears', async () => {
		const client = await Client.open();
		const [source, destination] = [await client.create_mapped(16), await client.create_mapped(16)];
		client.memory.write(source.address, new Uint8Array(16).fill(7));
		await client.run(
			[
				command(GpuCommand.CopyBufferToBuffer, uapi.GpuCopyBufferToBuffer, {
					...{ source: source.buffer, destination: destination.buffer },
					...{ source_offset: 4n, destination_offset: 8n, size: 8n },
				}),
				command(GpuCommand.ClearBuffer, uapi.GpuClearBuffer, { handle: destination.buffer, offset: 12n }),
			],
			[
				{ handle: source.buffer, flags: GpuRangeFlag.Upload, offset: 0n, size: 16n },
				{ handle: destination.buffer, flags: GpuRangeFlag.Download, offset: 0n, size: 16n },
			]
		);
		assert.deepEqual(client.numbers(destination.address, 4), [0, 0, 0x07070707, 0]);
	});

	test('wait for each other', async () => {
		const client = await Client.open();
		const { buffer, address } = await client.create_mapped(4);
		const work = compute(await client.create_compute('double', buffer));
		const [gate, first, second] = [await client.create_syncobj(), await client.create_syncobj(), await client.create_syncobj()];
		const { Wait, Signal } = GpuSyncFlag;
		const range = { handle: buffer, offset: 0n, size: 4n };

		const early = await client.try_submit([], [], [{ handle: gate, flags: Wait }]);
		assert.equal(early.result, -Errno.EINVAL);

		// Something else that isn't done, which is a fence from a GPU that is busy
		const { promise, resolve } = Promise.withResolvers<void>();
		gpu.device.stalled = promise;
		const other = await Client.open();
		const other_done = await other.create_syncobj();
		await other.submit([], [], [{ handle: other_done, flags: Signal }]);

		client.memory.write(address, new Uint8Array(new Uint32Array([5]).buffer));
		const sequence = await client.submit(work, [{ ...range, flags: GpuRangeFlag.Upload }], [{ handle: first, flags: Signal }]);
		client.memory.write(address, new Uint8Array(4));
		const next = await client.submit(
			work,
			[{ ...range, flags: GpuRangeFlag.Download }],
			[
				{ handle: first, flags: Wait },
				{ handle: second, flags: Signal, point: 3n },
			]
		);
		assert.equal(next, sequence + 1n);
		assert.equal(await client.wait(second, 1n), -Errno.ETIME);

		resolve();
		assert.equal(await client.wait(second), 0);
		assert.deepEqual(client.numbers(address, 1), [20]);
		assert.equal(await other.wait(other_done), 0);
	});

	test('that use something wrong', async () => {
		const client = await Client.open();
		const { buffer } = await client.create_mapped(16);
		const unmapped = await client.create(GpuObjectType.Buffer, uapi.DrmWebgpuBuffer, { size: 16n });
		const attempt = async (...args: Parameters<Client['try_submit']>) => (await client.try_submit(...args)).result;
		const range = { handle: buffer, flags: GpuRangeFlag.Upload, offset: 0n, size: 16n };

		assert.equal(await attempt([command(GpuCommand.EndPass)]), -Errno.EINVAL);
		assert.equal(await attempt([command(GpuCommand.BeginComputePass, uapi.GpuBeginComputePass)]), -Errno.EINVAL);
		assert.equal(await attempt([command(GpuCommand.Draw, uapi.GpuDraw)]), -Errno.EINVAL);
		assert.equal(await attempt([command(99 as GpuCommand)]), -Errno.EINVAL);
		assert.equal(await attempt([command(GpuCommand.EndPass).subarray(0, 4)]), -Errno.EINVAL);
		assert.equal(await attempt([new Uint8Array(8)]), -Errno.EINVAL);
		assert.equal(await attempt([command(GpuCommand.ClearBuffer, uapi.GpuClearBuffer, { handle: 99 })]), -Errno.ENOENT);
		assert.equal(await attempt([], [{ ...range, handle: 99 }]), -Errno.ENOENT);
		assert.equal(await attempt([], [{ ...range, handle: unmapped }]), -Errno.EINVAL);
		assert.equal(await attempt([], [{ ...range, size: 20n }]), -Errno.EINVAL);
		assert.equal(await attempt([], [{ ...range, offset: 2n, size: 4n }]), -Errno.EINVAL);
		assert.equal(await attempt([], [{ ...range, flags: 0 }]), -Errno.EINVAL);
		assert.equal(await attempt([], [], [{ handle: 1, flags: GpuSyncFlag.Signal }]), -Errno.ENOENT);
		assert.equal((await client.take_error()).count, 0);
	});

	test('that WebGPU does not accept', async () => {
		const client = await Client.open();
		const { buffer, address } = await client.create_mapped(16);
		client.memory.write(address, new Uint8Array(16).fill(1));
		const copy = { source: buffer, destination: buffer, size: 64n };
		const syncobj = await client.create_syncobj();
		const sequence = await client.submit(
			[command(GpuCommand.CopyBufferToBuffer, uapi.GpuCopyBufferToBuffer, copy)],
			[{ handle: buffer, flags: GpuRangeFlag.Download, offset: 0n, size: 16n }],
			[{ handle: syncobj, flags: GpuSyncFlag.Signal }]
		);

		assert.equal(await client.wait(syncobj), 0);
		const error = await client.take_error();
		assert.deepEqual([error.sequence, error.code, error.count], [sequence, Errno.EINVAL, 1]);
		assert.deepEqual(client.numbers(address, 1), [0x01010101]);
	});

	test('do not write to memory that was unmapped', async () => {
		const client = await Client.open();
		const { buffer, address } = await client.create_mapped(16);
		const { promise, resolve } = Promise.withResolvers<void>();
		gpu.device.stalled = promise;
		const syncobj = await client.create_syncobj();
		await client.submit(
			[],
			[{ handle: buffer, flags: GpuRangeFlag.Download, offset: 0n, size: 16n }],
			[{ handle: syncobj, flags: GpuSyncFlag.Signal }]
		);
		await client.call('SYS_munmap', address, 16);
		const reused = await client.map(-1, page, 0n, MapFlag.Private | MapFlag.Anonymous);
		assert.equal(reused, address);
		client.memory.write(address, new Uint8Array(16).fill(1));
		resolve();
		assert.equal(await client.wait(syncobj), 0);
		assert.deepEqual(client.numbers(address, 1), [0x01010101]);
	});

	test('of a file that is closed are finished', async () => {
		const client = await Client.open();
		const { buffer } = await client.create_mapped(16);
		const { promise, resolve } = Promise.withResolvers<void>();
		gpu.device.stalled = promise;
		await client.submit([command(GpuCommand.ClearBuffer, uapi.GpuClearBuffer, { handle: buffer })]);
		await client.call('SYS_close', client.fd);
		client.memory.release();
		assert.equal(gpu.device.is_lost, false);
		resolve();
		await setTimeout(10);
		assert.equal(gpu.device.is_lost, true);
	});
});

suite('Sharing', () => {
	test('a buffer between programs', async () => {
		const [first, second] = [await Client.open(), await Client.open()];
		const { buffer, address } = await first.create_mapped(16);
		first.memory.write(address, new Uint8Array(16).fill(3));
		await first.run([], [{ handle: buffer, flags: GpuRangeFlag.Upload, offset: 0n, size: 16n }]);

		const { fd } = await first.ioctl(first.fd, DrmCommand.PrimeHandleToFd, DrmPrimeHandle, { handle: buffer });
		second.proc.context.descriptors.set(50, first.proc.context.descriptors.get(fd)!.ref());
		const { handle } = await second.ioctl(second.fd, DrmCommand.PrimeFdToHandle, DrmPrimeHandle, { fd: 50 });

		// A file that hasn't used the GPU yet gets the device that the buffer is on
		const mapped = await second.map(second.fd, 16, await second.offset_of(handle));
		await second.run([], [{ handle, flags: GpuRangeFlag.Download, offset: 0n, size: 16n }]);
		assert.deepEqual(second.numbers(mapped, 1), [0x03030303]);
	});
});

suite('Losing the device', () => {
	test('is a reset when there is still a GPU', async () => {
		const client = await Client.open();
		const { buffer } = await client.create_mapped(16);
		gpu.device.stalled = new Promise(() => {});
		const syncobj = await client.create_syncobj();
		const sequence = await client.submit([], [], [{ handle: syncobj, flags: GpuSyncFlag.Signal }]);
		const waiting = client.wait(syncobj);
		gpu.device.lose();

		assert.equal(await waiting, 0);
		await setTimeout(5);
		const error = await client.take_error();
		assert.deepEqual([error.sequence, error.code], [sequence, Errno.EIO]);
		const clear = command(GpuCommand.ClearBuffer, uapi.GpuClearBuffer, { handle: buffer });
		assert.equal((await client.try_submit([clear])).result, -Errno.EIO);
		assert.equal((await client.try_create(GpuObjectType.Buffer, uapi.DrmWebgpuBuffer, { size: 4n })).result, -Errno.EIO);

		const next = await Client.open();
		await next.create_mapped(16);
		assert.equal(gpu.devices.length, 2);
		await setTimeout(5);
		assert.ok(fs.existsSync(render));
	});

	test('unplugs the card when there is no GPU anymore', async () => {
		const client = await Client.open();
		await client.query(GpuQuery.Info);
		gpu.present = false;
		gpu.device.lose();
		await setTimeout(5);
		assert.equal(fs.existsSync(render), false);
		assert.equal((await client.try_submit([])).result, -Errno.ENODEV);
	});
});

test('a WebAssembly program', async () => {
	const at = {
		path: 480,
		create: 528,
		buffer: 560,
		offset: 576,
		submit: 592,
		range: 656,
		syncobj: 696,
		sync: 704,
		wait: 720,
		handles: 760,
		commands: 768,
	};
	const data = new Uint8Array(1024);
	const put = (address: number, bytes: Uint8Array): void => data.set(bytes, address);
	const fd = 3;
	const mapped = 65536;
	const { Upload, Download } = GpuRangeFlag;

	put(at.path, encodeUTF8(render + '\0'));
	put(at.create, encode(uapi.DrmWebgpuCreate, { type: GpuObjectType.Buffer, data: BigInt(at.buffer), size: 16, struct_size: 16 }));
	put(at.buffer, encode(uapi.DrmWebgpuBuffer, { size: 16n }));
	put(at.offset, encode(uapi.DrmWebgpuMmapOffset, { handle: 1 }));
	put(at.range, encode(uapi.DrmWebgpuRange, { handle: 1, flags: Upload | Download, size: 16n }));
	put(at.sync, encode(uapi.DrmWebgpuSync, { handle: 1, flags: GpuSyncFlag.Signal }));
	put(at.handles, new Uint8Array([1]));
	put(at.wait, encode(DrmSyncobjWait, { handles: BigInt(at.handles), count_handles: 1, timeout_nsec: forever }));
	const clear = command(GpuCommand.ClearBuffer, uapi.GpuClearBuffer, { handle: 1, offset: 8n });
	put(at.commands, clear);
	put(
		at.submit,
		encode(uapi.DrmWebgpuSubmit, {
			...{ commands: BigInt(at.commands), commands_size: clear.byteLength },
			...{ syncs: BigInt(at.sync), sync_count: 1, sync_stride: uapi.DrmWebgpuSync.size },
			...{ ranges: BigInt(at.range), range_count: 1, range_stride: uapi.DrmWebgpuRange.size },
		})
	);

	// Mappings start at an offset that the kernel gives, which is the next one here
	const probe = await Client.open();
	const next = (await probe.offset_of((await probe.create_mapped(page)).buffer)) + BigInt(page);

	const program = assemble(
		[
			{ name: 'SYS_open', args: [at.path, O_RDWR, 0] },
			{ name: 'SYS_ioctl', args: [fd, DrmWebgpuCommand.Create, at.create] },
			{ name: 'SYS_ioctl', args: [fd, DrmWebgpuCommand.MmapOffset, at.offset] },
			{ name: 'SYS_mmap', args: [0, page, 3, MapFlag.Shared, fd, next] },
			{ name: 'SYS_getcwd', args: [mapped, 16] },
			{ name: 'SYS_ioctl', args: [fd, DrmCommand.SyncobjCreate, at.syncobj] },
			{ name: 'SYS_ioctl', args: [fd, DrmWebgpuCommand.Submit, at.submit] },
			{ name: 'SYS_ioctl', args: [fd, DrmCommand.SyncobjWait, at.wait] },
			{ name: 'SYS_write', args: [1, mapped, 16] },
		],
		data,
		1024
	);
	const memory = await run_program(program);
	const [buffer, output] = [memory.subarray(0, 16), memory.subarray(16)];
	const results = Array.from(new BigInt64Array(output.slice().buffer, 0, 8), Number);
	assert.deepEqual(results, [fd, 0, 0, mapped, 2, 0, 0, 0]);
	assert.deepEqual([...buffer], [...encodeUTF8('/'), ...new Uint8Array(15)]);
	assert.ok([...gpu.device.buffers].every((buffer: FakeBuffer) => !buffer.destroyed));
});
