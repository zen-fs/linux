// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * WebGPU with buffers that have data and shaders that are functions.
 * This follows the specification: errors are only told to error scopes, and what comes out of an error can't be used.
 */
import { setImmediate } from 'node:timers/promises';

const usage = { MapRead: 0x1, CopySource: 0x4, CopyDestination: 0x8 };

/** What a compute shader does to the buffers of its first bind group, by its code */
export const shaders = new Map<string, (buffers: Uint32Array[], groups: number) => void>();

/** What each device was asked to do that has no effect here, like drawing */
export const log: unknown[][] = [];

class FakeObject {
	readonly device: FakeDevice;
	readonly valid: boolean;
	readonly descriptor: any;

	constructor(device: FakeDevice, descriptor: any, problem?: string) {
		this.device = device;
		this.descriptor = descriptor;
		this.valid = !problem;
		if (problem) device.report('validation', problem);
	}
}

export class FakeBuffer extends FakeObject {
	readonly data: Uint8Array;
	readonly size: number;
	destroyed: boolean = false;
	mapped: boolean = false;

	constructor(device: FakeDevice, descriptor: GPUBufferDescriptor) {
		super(device, descriptor, descriptor.size > device.limits.maxBufferSize ? 'The buffer is too big' : undefined);
		this.size = descriptor.size;
		this.data = new Uint8Array(this.valid ? descriptor.size : 0);
		device.buffers.add(this);
	}

	async mapAsync(): Promise<void> {
		if (!(this.descriptor.usage & usage.MapRead)) throw new DOMException('Not mappable', 'OperationError');
		await this.device.queue.onSubmittedWorkDone();
		if (this.device.is_lost) throw new DOMException('The device is lost', 'AbortError');
		this.mapped = true;
	}

	getMappedRange(): ArrayBuffer {
		if (!this.mapped) throw new DOMException('Not mapped', 'OperationError');
		return this.data.buffer as ArrayBuffer;
	}

	destroy(): void {
		this.destroyed = true;
		this.device.buffers.delete(this);
	}
}

class FakeTexture extends FakeObject {
	createView = (descriptor: GPUTextureViewDescriptor): FakeObject => new FakeObject(this.device, { ...descriptor, texture: this });
	destroy = (): void => void log.push(['destroy texture']);
}

class FakeShaderModule extends FakeObject {
	getCompilationInfo = async (): Promise<object> => ({
		messages: this.valid ? [] : [{ type: 'error', lineNum: 1, linePos: 2, message: 'nonsense' }],
	});
}

class FakePipeline extends FakeObject {
	getBindGroupLayout = (index: number): FakeObject => new FakeObject(this.device, { index }, this.valid ? undefined : 'Invalid pipeline');
}

class FakeEncoder {
	readonly device: FakeDevice;
	readonly work: (() => void)[] = [];
	problem?: string;

	constructor(device: FakeDevice) {
		this.device = device;
	}

	protected check(condition: boolean, problem: string): void {
		if (!condition) this.problem ??= problem;
	}

	copyBufferToBuffer(source: FakeBuffer, source_offset: number, destination: FakeBuffer, destination_offset: number, size: number): void {
		this.check(source.valid && destination.valid, 'Invalid buffer');
		this.check(!!(source.descriptor.usage & usage.CopySource && destination.descriptor.usage & usage.CopyDestination), 'Missing usage');
		this.check(source_offset + size <= source.size && destination_offset + size <= destination.size, 'The copy is outside of the buffer');
		this.work.push(() => destination.data.set(source.data.subarray(source_offset, source_offset + size), destination_offset));
	}

	clearBuffer(buffer: FakeBuffer, offset: number, size: number = buffer.size - offset): void {
		this.work.push(() => buffer.data.fill(0, offset, offset + size));
	}

	copyTextureToBuffer(...args: unknown[]): void {
		this.work.push(() => log.push(['copyTextureToBuffer', ...args]));
	}

	beginComputePass(): object {
		let pipeline: FakePipeline | undefined;
		let group: FakeObject | undefined;
		return {
			setPipeline: (value: FakePipeline) => {
				this.check(value.valid, 'Invalid pipeline');
				pipeline = value;
			},
			setBindGroup: (index: number, value: FakeObject) => (group = value),
			dispatchWorkgroups: (groups: number) => {
				this.check(!!pipeline && !!group, 'Nothing to dispatch');
				const { code } = pipeline!.descriptor.compute.module.descriptor;
				const buffers = group!.descriptor.entries.map(({ resource }: any) => resource.buffer as FakeBuffer) as FakeBuffer[];
				this.work.push(() => {
					this.check(!buffers.some(({ destroyed }) => destroyed), 'A buffer was destroyed');
					shaders.get(code)?.(
						buffers.map(({ data }) => new Uint32Array(data.buffer)),
						groups
					);
				});
			},
			end() {},
		};
	}

	beginRenderPass(descriptor: GPURenderPassDescriptor): object {
		const work = this.work;
		work.push(() => log.push(['beginRenderPass', descriptor]));
		return new Proxy(
			{},
			{
				get:
					(_, name) =>
					(...args: unknown[]) =>
						work.push(() => log.push([name, ...args])),
			}
		);
	}

	finish(): FakeObject {
		return new FakeObject(this.device, { work: this.work }, this.problem);
	}
}

export class FakeDevice extends EventTarget {
	readonly limits: Record<string, number> & { maxBufferSize: number };
	readonly features: Set<string>;
	readonly buffers = new Set<FakeBuffer>();
	readonly #lost = Promise.withResolvers<{ reason: string; message: string }>();
	readonly lost = this.#lost.promise;
	is_lost: boolean = false;

	/** Set this to have the GPU stop until it settles */
	stalled?: Promise<void>;

	protected readonly scopes: { filter: string; error?: { message: string } }[] = [];
	protected done: Promise<void> = Promise.resolve();

	constructor({ requiredFeatures = [], requiredLimits = {} }: GPUDeviceDescriptor) {
		super();
		this.features = new Set(requiredFeatures);
		this.limits = { ...requiredLimits } as typeof this.limits;
	}

	pushErrorScope(filter: string): void {
		this.scopes.push({ filter });
	}

	async popErrorScope(): Promise<object | null> {
		const { error } = this.scopes.pop()!;
		await setImmediate();
		return error ?? null;
	}

	report(filter: string, message: string): void {
		const scope = this.scopes.findLast(scope => scope.filter == filter);
		if (!scope) throw new Error(`Uncaptured error: ${message}`);
		scope.error ??= { message };
	}

	lose(reason: string = 'unknown'): void {
		this.is_lost = true;
		this.#lost.resolve({ reason, message: 'For a test' });
	}

	destroy(): void {
		this.lose('destroyed');
	}

	readonly queue = {
		writeBuffer: (buffer: FakeBuffer, offset: number, data: Uint8Array): void => {
			// This has a copy of the data from the start
			const copy = data.slice();
			this.enqueue(() => buffer.data.set(copy, offset));
		},
		submit: (command_buffers: FakeObject[]): void => {
			if (command_buffers.some(({ valid }) => !valid)) return this.report('validation', 'Invalid command buffer');
			for (const { descriptor } of command_buffers) for (const work of descriptor.work) this.enqueue(work);
		},
		onSubmittedWorkDone: (): Promise<void> => this.done,
	};

	protected enqueue(work: () => void): void {
		this.done = this.done.then(async () => {
			await this.stalled;
			if (!this.is_lost) work();
		});
	}

	createBuffer = (descriptor: GPUBufferDescriptor): FakeBuffer => new FakeBuffer(this, descriptor);
	createTexture = (descriptor: GPUTextureDescriptor): FakeTexture => new FakeTexture(this, descriptor);
	createSampler = (descriptor: GPUSamplerDescriptor): FakeObject => new FakeObject(this, descriptor);
	createShaderModule = (descriptor: GPUShaderModuleDescriptor): FakeShaderModule =>
		new FakeShaderModule(this, descriptor, descriptor.code.includes('invalid') ? 'Shader is invalid' : undefined);
	createBindGroupLayout = (descriptor: GPUBindGroupLayoutDescriptor): FakeObject => new FakeObject(this, descriptor);
	createBindGroup = (descriptor: GPUBindGroupDescriptor): FakeObject => new FakeObject(this, descriptor);
	createPipelineLayout = (descriptor: GPUPipelineLayoutDescriptor): FakeObject => new FakeObject(this, descriptor);
	createComputePipeline = (descriptor: any): FakePipeline =>
		new FakePipeline(this, descriptor, descriptor.compute.module.valid ? undefined : 'Invalid shader module');
	createRenderPipeline = (descriptor: any): FakePipeline => new FakePipeline(this, descriptor);
	createQuerySet = (descriptor: any): object => Object.assign(new FakeObject(this, descriptor), { destroy() {} });
	createCommandEncoder = (): FakeEncoder => new FakeEncoder(this);
}

/** What the fake `navigator.gpu` is like */
export class FakeGpu {
	present: boolean = true;

	/** Every device that was given out */
	readonly devices: FakeDevice[] = [];

	get device(): FakeDevice {
		return this.devices.at(-1)!;
	}

	async requestAdapter(): Promise<object | null> {
		await setImmediate();
		if (!this.present) return null;

		return {
			features: new Set(['shader-f16', 'core-features-and-limits', 'something-new']),
			limits: { maxBindGroups: 4, maxBufferSize: 1024 * 1024, maxTextureDimension1D: 8192 },
			info: { vendor: 'zenfs', architecture: 'fake', device: 'Fake GPU', description: 'é', subgroupMinSize: 4, subgroupMaxSize: 128 },
			requestDevice: async (descriptor: GPUDeviceDescriptor) => {
				await setImmediate();
				const device = new FakeDevice(descriptor);
				this.devices.push(device);
				return device;
			},
		};
	}
}
