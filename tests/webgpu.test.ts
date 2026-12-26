// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { O_RDWR } from '@zenfs/core/constants';
import { drm, wait_for_device_probe, web_gpu } from '@zenfs/linux';
import { MapFlag } from '@zenfs/linux/uapi/abi';
import * as drm_uapi from '@zenfs/linux/uapi/drm';
import * as webgpu from '@zenfs/linux/uapi/webgpu_drm';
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

	async try_create(type: webgpu.ObjectType, Struct: Parameters<typeof encode>[0], fields: Fields, flags: number = 0) {
		const data = encode(Struct, fields);
		return await this.try_ioctl(this.fd, webgpu.Ioctl.Create, webgpu.CreateArgs, {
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
		const buffer = await this.create(webgpu.ObjectType.Buffer, webgpu.Buffer, { size: BigInt(size), usage: storage });
		return { buffer, address: await this.map(this.fd, size, await this.offset_of(buffer)) };
	}

	async offset_of(handle: number): Promise<bigint> {
		return (await this.ioctl(this.fd, webgpu.Ioctl.MmapOffset, webgpu.MmapOffsetArgs, { handle })).offset;
	}

	async create_syncobj(): Promise<number> {
		return (await this.ioctl(this.fd, drm_uapi.Ioctl.SyncobjCreate, drm_uapi.SyncobjCreateArgs)).handle;
	}

	async create_compute(code: string, buffer: number): Promise<{ pipeline: number; group: number }> {
		const module = await this.create(webgpu.ObjectType.ShaderModule, webgpu.ShaderModule, { code: text(code) });
		const pipeline = await this.create(webgpu.ObjectType.ComputePipeline, webgpu.ComputePipeline, {
			compute: { module, entry_point: text('main'), constants: list(webgpu.Constant, { name: text('scale'), value: 1.5 }) },
		});
		const layout = await this.create(webgpu.ObjectType.BindGroupLayout, webgpu.BindGroupLayout, { pipeline });
		const entries = list(webgpu.BindGroupEntry, { type: webgpu.BindingType.Buffer, handle: buffer });
		return { pipeline, group: await this.create(webgpu.ObjectType.BindGroup, webgpu.BindGroup, { layout, entries }) };
	}

	try_submit(commands: Uint8Array[], ranges: Fields[] = [], syncs: Fields[] = []) {
		const data = concat(...commands);
		const array = (Struct: Parameters<typeof encode>[0], items: Fields[]): bigint =>
			BigInt(this.put(concat(...items.map(item => encode(Struct, item)))));
		return this.try_ioctl(this.fd, webgpu.Ioctl.Submit, webgpu.SubmitArgs, {
			...{ commands: BigInt(this.put(data)), commands_size: data.byteLength },
			...{ syncs: array(webgpu.Sync, syncs), sync_count: syncs.length, sync_stride: webgpu.Sync.size },
			...{ ranges: array(webgpu.Range, ranges), range_count: ranges.length, range_stride: webgpu.Range.size },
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
		return (await this.try_ioctl(this.fd, drm_uapi.Ioctl.SyncobjWait, drm_uapi.SyncobjWaitArgs, fields)).result;
	}

	/** Submit something and wait for it */
	async run(commands: Uint8Array[], ranges: Fields[] = []): Promise<void> {
		const syncobj = await this.create_syncobj();
		await this.submit(commands, ranges, [{ handle: syncobj, flags: webgpu.SyncFlag.Signal }]);
		assert.equal(await this.wait(syncobj), 0);
	}

	async query(query: webgpu.QuerySubject, size: number = 4096): Promise<Uint8Array> {
		const data = this.put(size);
		const answer = await this.ioctl(this.fd, webgpu.Ioctl.Query, webgpu.QueryArgs, { query, size, data: BigInt(data) });
		return this.memory.read(data, answer.size);
	}

	async take_error(): Promise<webgpu.Error> {
		return new webgpu.Error((await this.query(webgpu.QuerySubject.Error)).buffer, 0);
	}

	numbers(address: number, count: number): number[] {
		return [...new Uint32Array(this.memory.read(address, count * 4).buffer)];
	}
}

const compute = ({ pipeline, group }: { pipeline: number; group: number }): Uint8Array[] => [
	command(webgpu.Command.BeginComputePass, webgpu.BeginComputePass),
	command(webgpu.Command.SetPipeline, webgpu.SetPipeline, { pipeline }),
	command(webgpu.Command.SetBindGroup, webgpu.SetBindGroup, { bind_group: group }),
	command(webgpu.Command.Dispatch, webgpu.Dispatch, { x: 1, y: 1, z: 1 }),
	command(webgpu.Command.EndPass),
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
		await client.query(webgpu.QuerySubject.Info);
		const other = await Client.open();
		await other.query(webgpu.QuerySubject.Info);
		assert.equal(gpu.devices.length, 1);

		await client.call('SYS_close', client.fd);
		assert.equal(gpu.device.is_lost, false);
		await other.call('SYS_close', other.fd);
		assert.equal(gpu.device.is_lost, true);

		await (await Client.open()).query(webgpu.QuerySubject.Info);
		assert.equal(gpu.devices.length, 2);
	});

	test('queries', async () => {
		const client = await Client.open();
		const info = new webgpu.Info((await client.query(webgpu.QuerySubject.Info)).buffer, 0);
		assert.deepEqual([info.vendor, info.device, info.description, info.subgroup_max_size], ['zenfs', 'Fake GPU', 'é', 128]);

		const features = new Uint32Array((await client.query(webgpu.QuerySubject.Features)).buffer);
		assert.deepEqual([...features], [webgpu.Feature['core-features-and-limits'], webgpu.Feature['shader-f16']]);

		const limits = new webgpu.Limits((await client.query(webgpu.QuerySubject.Limits)).buffer, 0);
		assert.deepEqual([limits.maxBindGroups, limits.maxTextureDimension1D, limits.maxBufferSize, limits.maxVertexBuffers], [4, 8192, 1048576n, 0]);

		const size = await client.ioctl(client.fd, webgpu.Ioctl.Query, webgpu.QueryArgs, { query: webgpu.QuerySubject.Error });
		assert.equal(size.size, webgpu.Error.size);
		const bad = await client.try_ioctl(client.fd, webgpu.Ioctl.Query, webgpu.QueryArgs, { query: 99 });
		assert.equal(bad.result, -Errno.EINVAL);
	});
});

suite('Objects', () => {
	test('are described to WebGPU', async () => {
		const client = await Client.open();
		const texture = await client.create(webgpu.ObjectType.Texture, webgpu.Texture, {
			...{ width: 16, height: 8, depth_or_layers: 1, usage: 0x10 },
			format: webgpu.TextureFormat.rgba8unorm,
			view_formats: numbers(webgpu.TextureFormat['rgba8unorm-srgb']),
		});
		const view = await client.create(webgpu.ObjectType.TextureView, webgpu.TextureView, { texture });
		const module = await client.create(webgpu.ObjectType.ShaderModule, webgpu.ShaderModule, { code: text('triangle') });
		const vertex_buffer = {
			array_stride: 12n,
			attributes: list(webgpu.VertexAttribute, { format: webgpu.VertexFormat.float32x3, shader_location: 1, offset: 4n }),
		};
		const pipeline = await client.create(webgpu.ObjectType.RenderPipeline, webgpu.RenderPipeline, {
			vertex: { module, entry_point: text('vertex') },
			vertex_buffers: list(webgpu.VertexBufferLayout, {}, vertex_buffer),
			fragment: { module, entry_point: text('fragment') },
			targets: list(webgpu.ColorTarget, {
				...{ format: webgpu.TextureFormat.rgba8unorm, write_mask: 15, flags: 1 },
				color: { src_factor: webgpu.BlendFactor['src-alpha'], operation: webgpu.BlendOperation.max },
			}),
			sample_mask: 0xffffffff,
			topology: webgpu.PrimitiveTopology['triangle-strip'],
		});

		await client.run([
			command(webgpu.Command.BeginRenderPass, webgpu.BeginRenderPass, {
				color_attachments: list(webgpu.ColorAttachment, {
					...{ view, depth_slice: webgpu.UNDEFINED, clear_value: [0.25, 0.5, 0.75, 1] },
					...{ load_operation: webgpu.LoadOp.clear, store_operation: webgpu.StoreOp.store },
				}),
			}),
			command(webgpu.Command.SetPipeline, webgpu.SetPipeline, { pipeline }),
			command(webgpu.Command.SetViewport, webgpu.SetViewport, { width: 16, height: 8, max_depth: 1 }),
			command(webgpu.Command.Draw, webgpu.Draw, { vertex_count: 3, instance_count: 1 }),
			command(webgpu.Command.EndPass),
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
		const { Buffer, Texture, TextureView, ShaderModule, Sampler, BindGroup } = webgpu.ObjectType;

		assert.equal(await attempt(Buffer, webgpu.Buffer, { size: 0n }), -Errno.EINVAL);
		assert.equal(await attempt(Buffer, webgpu.Buffer, { size: 6n }), -Errno.EINVAL);
		assert.equal(await attempt(Buffer, webgpu.Buffer, { size: 2n ** 60n }), -Errno.EINVAL);
		assert.equal(await attempt(Buffer, webgpu.Buffer, { size: 4n, usage: 1 }), -Errno.EINVAL);
		assert.equal(await attempt(Buffer, webgpu.Buffer, { size: 4n, pad: 1 }), -Errno.EINVAL);
		assert.equal(await attempt(Buffer, webgpu.Buffer, { size: 4n }, 1 << 5), -Errno.EINVAL);
		assert.equal(await attempt(99 as webgpu.ObjectType, webgpu.Buffer, { size: 4n }), -Errno.EINVAL);
		assert.equal(await attempt(Texture, webgpu.Texture, { width: 1, height: 1, depth_or_layers: 1, format: 999 }), -Errno.EINVAL);
		assert.equal(await attempt(TextureView, webgpu.TextureView, { texture: 1 }), -Errno.ENOENT);
		assert.equal(await attempt(Sampler, webgpu.Sampler, { compare: 100 }), -Errno.EINVAL);
		assert.equal(await attempt(ShaderModule, webgpu.ShaderModule, { code: { offset: 8, length: 1 } }), -Errno.EINVAL);
		assert.equal(await attempt(BindGroup, webgpu.BindGroup, { layout: 1 }), -Errno.ENOENT);

		const module = await client.create(ShaderModule, webgpu.ShaderModule, { code: text('') });
		assert.equal(await attempt(BindGroup, webgpu.BindGroup, { layout: module }), -Errno.EINVAL);

		const missing = { type: Buffer, size: 16, struct_size: 16 };
		assert.equal((await client.try_ioctl(client.fd, webgpu.Ioctl.Create, webgpu.CreateArgs, missing)).result, -Errno.EFAULT);
		const outside = { ...missing, data: BigInt(client.memory.byteLength - 8) };
		assert.equal((await client.try_ioctl(client.fd, webgpu.Ioctl.Create, webgpu.CreateArgs, outside)).result, -Errno.EFAULT);
		const beyond = { ...missing, data: 2n ** 40n };
		assert.equal((await client.try_ioctl(client.fd, webgpu.Ioctl.Create, webgpu.CreateArgs, beyond)).result, -Errno.EFAULT);
	});

	test('structures of other versions', async () => {
		const client = await Client.open();
		const create = async (bytes: Uint8Array, struct_size: number) => {
			const fields = { type: webgpu.ObjectType.QuerySet, data: BigInt(client.put(bytes)), size: bytes.byteLength, struct_size };
			return (await client.try_ioctl(client.fd, webgpu.Ioctl.Create, webgpu.CreateArgs, fields)).result;
		};
		const known = encode(webgpu.QuerySet, { type: webgpu.QueryType.timestamp, count: 2 });
		assert.equal(await create(known.subarray(0, 4), 4), 0);
		assert.equal(await create(concat(known, new Uint8Array(8)), 16), 0);
		assert.equal(await create(concat(known, new Uint8Array(8).fill(1)), 16), -Errno.E2BIG);
		assert.equal(await create(known, 16), -Errno.EINVAL);
	});

	test('that WebGPU does not accept', async () => {
		const client = await Client.open();
		const { result } = await client.try_create(webgpu.ObjectType.ShaderModule, webgpu.ShaderModule, { code: text('invalid') });
		assert.equal(result, -Errno.EINVAL);
		const error = await client.take_error();
		assert.deepEqual([error.code, error.count, error.sequence, error.message], [Errno.EINVAL, 1, 0n, '1:2: nonsense\nShader is invalid']);
		assert.deepEqual([(await client.take_error()).code, (await client.take_error()).count], [0, 0]);

		const module = await client.create(webgpu.ObjectType.ShaderModule, webgpu.ShaderModule, { code: text('invalid') }, webgpu.CreateFlag.Async);
		await setTimeout(5);
		assert.equal((await client.take_error()).message, '1:2: nonsense\nShader is invalid');
		const pipeline = await client.try_create(webgpu.ObjectType.ComputePipeline, webgpu.ComputePipeline, { compute: { module } });
		assert.equal(pipeline.result, -Errno.EINVAL);
	});

	test('memory is freed when nothing uses it anymore', async () => {
		const client = await Client.open();
		const { buffer, address } = await client.create_mapped(page);
		const { group } = await client.create_compute('double', buffer);
		const { buffers } = gpu.device;

		const destroy = async (handle: number) => (await client.try_ioctl(client.fd, webgpu.Ioctl.Destroy, webgpu.DestroyArgs, { handle })).result;
		await client.ioctl(client.fd, drm_uapi.Ioctl.GemClose, drm_uapi.GemCloseArgs, { handle: buffer });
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
		const range = { handle: buffer, flags: webgpu.RangeFlag.Upload | webgpu.RangeFlag.Download, offset: 0n, size: 16n };
		await client.run(compute(await client.create_compute('double', buffer)), [range]);
		assert.deepEqual(client.numbers(address, 4), [2, 4, 6, 8]);
	});

	test('only the ranges that were asked for are copied', async () => {
		const client = await Client.open();
		const { buffer, address } = await client.create_mapped(16);
		const { Upload, Download } = webgpu.RangeFlag;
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
				command(webgpu.Command.CopyBufferToBuffer, webgpu.CopyBufferToBuffer, {
					...{ source: source.buffer, destination: destination.buffer },
					...{ source_offset: 4n, destination_offset: 8n, size: 8n },
				}),
				command(webgpu.Command.ClearBuffer, webgpu.ClearBuffer, { handle: destination.buffer, offset: 12n }),
			],
			[
				{ handle: source.buffer, flags: webgpu.RangeFlag.Upload, offset: 0n, size: 16n },
				{ handle: destination.buffer, flags: webgpu.RangeFlag.Download, offset: 0n, size: 16n },
			]
		);
		assert.deepEqual(client.numbers(destination.address, 4), [0, 0, 0x07070707, 0]);
	});

	test('wait for each other', async () => {
		const client = await Client.open();
		const { buffer, address } = await client.create_mapped(4);
		const work = compute(await client.create_compute('double', buffer));
		const [gate, first, second] = [await client.create_syncobj(), await client.create_syncobj(), await client.create_syncobj()];
		const { Wait, Signal } = webgpu.SyncFlag;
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
		const sequence = await client.submit(work, [{ ...range, flags: webgpu.RangeFlag.Upload }], [{ handle: first, flags: Signal }]);
		client.memory.write(address, new Uint8Array(4));
		const next = await client.submit(
			work,
			[{ ...range, flags: webgpu.RangeFlag.Download }],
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
		const unmapped = await client.create(webgpu.ObjectType.Buffer, webgpu.Buffer, { size: 16n });
		const attempt = async (...args: Parameters<Client['try_submit']>) => (await client.try_submit(...args)).result;
		const range = { handle: buffer, flags: webgpu.RangeFlag.Upload, offset: 0n, size: 16n };

		assert.equal(await attempt([command(webgpu.Command.EndPass)]), -Errno.EINVAL);
		assert.equal(await attempt([command(webgpu.Command.BeginComputePass, webgpu.BeginComputePass)]), -Errno.EINVAL);
		assert.equal(await attempt([command(webgpu.Command.Draw, webgpu.Draw)]), -Errno.EINVAL);
		assert.equal(await attempt([command(99 as webgpu.Command)]), -Errno.EINVAL);
		assert.equal(await attempt([command(webgpu.Command.EndPass).subarray(0, 4)]), -Errno.EINVAL);
		assert.equal(await attempt([new Uint8Array(8)]), -Errno.EINVAL);
		assert.equal(await attempt([command(webgpu.Command.ClearBuffer, webgpu.ClearBuffer, { handle: 99 })]), -Errno.ENOENT);
		assert.equal(await attempt([], [{ ...range, handle: 99 }]), -Errno.ENOENT);
		assert.equal(await attempt([], [{ ...range, handle: unmapped }]), -Errno.EINVAL);
		assert.equal(await attempt([], [{ ...range, size: 20n }]), -Errno.EINVAL);
		assert.equal(await attempt([], [{ ...range, offset: 2n, size: 4n }]), -Errno.EINVAL);
		assert.equal(await attempt([], [{ ...range, flags: 0 }]), -Errno.EINVAL);
		assert.equal(await attempt([], [], [{ handle: 1, flags: webgpu.SyncFlag.Signal }]), -Errno.ENOENT);
		assert.equal((await client.take_error()).count, 0);
	});

	test('that WebGPU does not accept', async () => {
		const client = await Client.open();
		const { buffer, address } = await client.create_mapped(16);
		client.memory.write(address, new Uint8Array(16).fill(1));
		const copy = { source: buffer, destination: buffer, size: 64n };
		const syncobj = await client.create_syncobj();
		const sequence = await client.submit(
			[command(webgpu.Command.CopyBufferToBuffer, webgpu.CopyBufferToBuffer, copy)],
			[{ handle: buffer, flags: webgpu.RangeFlag.Download, offset: 0n, size: 16n }],
			[{ handle: syncobj, flags: webgpu.SyncFlag.Signal }]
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
			[{ handle: buffer, flags: webgpu.RangeFlag.Download, offset: 0n, size: 16n }],
			[{ handle: syncobj, flags: webgpu.SyncFlag.Signal }]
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
		await client.submit([command(webgpu.Command.ClearBuffer, webgpu.ClearBuffer, { handle: buffer })]);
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
		await first.run([], [{ handle: buffer, flags: webgpu.RangeFlag.Upload, offset: 0n, size: 16n }]);

		const { fd } = await first.ioctl(first.fd, drm_uapi.Ioctl.PrimeHandleToFd, drm_uapi.PrimeHandle, { handle: buffer });
		second.proc.context.descriptors.set(50, first.proc.context.descriptors.get(fd)!.ref());
		const { handle } = await second.ioctl(second.fd, drm_uapi.Ioctl.PrimeFdToHandle, drm_uapi.PrimeHandle, { fd: 50 });

		// A file that hasn't used the GPU yet gets the device that the buffer is on
		const mapped = await second.map(second.fd, 16, await second.offset_of(handle));
		await second.run([], [{ handle, flags: webgpu.RangeFlag.Download, offset: 0n, size: 16n }]);
		assert.deepEqual(second.numbers(mapped, 1), [0x03030303]);
	});
});

suite('Losing the device', () => {
	test('is a reset when there is still a GPU', async () => {
		const client = await Client.open();
		const { buffer } = await client.create_mapped(16);
		gpu.device.stalled = new Promise(() => {});
		const syncobj = await client.create_syncobj();
		const sequence = await client.submit([], [], [{ handle: syncobj, flags: webgpu.SyncFlag.Signal }]);
		const waiting = client.wait(syncobj);
		gpu.device.lose();

		assert.equal(await waiting, 0);
		await setTimeout(5);
		const error = await client.take_error();
		assert.deepEqual([error.sequence, error.code], [sequence, Errno.EIO]);
		const clear = command(webgpu.Command.ClearBuffer, webgpu.ClearBuffer, { handle: buffer });
		assert.equal((await client.try_submit([clear])).result, -Errno.EIO);
		assert.equal((await client.try_create(webgpu.ObjectType.Buffer, webgpu.Buffer, { size: 4n })).result, -Errno.EIO);

		const next = await Client.open();
		await next.create_mapped(16);
		assert.equal(gpu.devices.length, 2);
		await setTimeout(5);
		assert.ok(fs.existsSync(render));
	});

	test('unplugs the card when there is no GPU anymore', async () => {
		const client = await Client.open();
		await client.query(webgpu.QuerySubject.Info);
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
	const { Upload, Download } = webgpu.RangeFlag;

	put(at.path, encodeUTF8(render + '\0'));
	put(at.create, encode(webgpu.CreateArgs, { type: webgpu.ObjectType.Buffer, data: BigInt(at.buffer), size: 16, struct_size: 16 }));
	put(at.buffer, encode(webgpu.Buffer, { size: 16n }));
	put(at.offset, encode(webgpu.MmapOffsetArgs, { handle: 1 }));
	put(at.range, encode(webgpu.Range, { handle: 1, flags: Upload | Download, size: 16n }));
	put(at.sync, encode(webgpu.Sync, { handle: 1, flags: webgpu.SyncFlag.Signal }));
	put(at.handles, new Uint8Array([1]));
	put(at.wait, encode(drm_uapi.SyncobjWaitArgs, { handles: BigInt(at.handles), count_handles: 1, timeout_nsec: forever }));
	const clear = command(webgpu.Command.ClearBuffer, webgpu.ClearBuffer, { handle: 1, offset: 8n });
	put(at.commands, clear);
	put(
		at.submit,
		encode(webgpu.SubmitArgs, {
			...{ commands: BigInt(at.commands), commands_size: clear.byteLength },
			...{ syncs: BigInt(at.sync), sync_count: 1, sync_stride: webgpu.Sync.size },
			...{ ranges: BigInt(at.range), range_count: 1, range_stride: webgpu.Range.size },
		})
	);

	// Mappings start at an offset that the kernel gives, which is the next one here
	const probe = await Client.open();
	const next = (await probe.offset_of((await probe.create_mapped(page)).buffer)) + BigInt(page);

	const program = assemble(
		[
			{ name: 'SYS_open', args: [at.path, O_RDWR, 0] },
			{ name: 'SYS_ioctl', args: [fd, webgpu.Ioctl.Create, at.create] },
			{ name: 'SYS_ioctl', args: [fd, webgpu.Ioctl.MmapOffset, at.offset] },
			{ name: 'SYS_mmap', args: [0, page, 3, MapFlag.Shared, fd, next] },
			{ name: 'SYS_getcwd', args: [mapped, 16] },
			{ name: 'SYS_ioctl', args: [fd, drm_uapi.Ioctl.SyncobjCreate, at.syncobj] },
			{ name: 'SYS_ioctl', args: [fd, webgpu.Ioctl.Submit, at.submit] },
			{ name: 'SYS_ioctl', args: [fd, drm_uapi.Ioctl.SyncobjWait, at.wait] },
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
