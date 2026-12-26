// SPDX-License-Identifier: LGPL-3.0-or-later
import type { StructValue } from '@zenfs/linux/uapi/ioctl';
import type {
	DrmWebgpuCreateRequest,
	DrmWebgpuDestroy,
	DrmWebgpuMmapOffset,
	DrmWebgpuQuery,
	DrmWebgpuSubmitRequest,
} from '@zenfs/linux/uapi/webgpu_drm';
import {
	DrmWebgpuCommand,
	DrmWebgpuError,
	DrmWebgpuInfo,
	DrmWebgpuLimits,
	GpuCreateFlag,
	GpuFeature,
	GpuObjectType,
	GpuQuery,
} from '@zenfs/linux/uapi/webgpu_drm';
import { withErrno } from 'kerium';
import { Device } from '../../../../device.js';
import { Module } from '../../../../module.js';
import { finish_later } from '../../../../wait.js';
import { wait_for_device } from '../../../base/dd.js';
import type { PlatformDevice } from '../../../base/platform.js';
import { PlatformDriver } from '../../../base/platform.js';
import type { DrmDriver } from '../drm_drv.js';
import { drm, DrmDevice, DrmDriverFeature } from '../drm_drv.js';
import type { DrmFile } from '../drm_file.js';
import { drm_gem_handle_create, drm_gem_object_lookup, GemObject } from '../drm_gem.js';
import type { DrmIoctl, DrmIoctlContext } from '../drm_ioctl.js';
import { DrmIoctlFlag } from '../drm_ioctl.js';
import { gpu_error, GpuContext, limit_names } from './context.js';
import { GpuFile } from './file.js';
import { create_object, shader_errors } from './objects.js';
import { submit } from './submit.js';

type File = DrmFile<GpuFile>;

/** What WebGPU gives access to, as one graphics card */
class GpuCard {
	/** The card for programs */
	public readonly drm: DrmDevice<GpuCard>;

	/** What everything that uses the GPU shares, while something does */
	protected context?: Promise<GpuContext | undefined>;

	public constructor(
		protected readonly gpu: GPU,
		device: PlatformDevice
	) {
		this.drm = new DrmDevice(webgpu_drm_driver, device, this);
	}

	/** Get the device for the first thing that uses the GPU, or share the one there is */
	protected async power_on(): Promise<GpuContext> {
		while (true) {
			this.context ??= GpuContext.request(this.gpu, () => void this.reset()).catch(error => {
				this.context = undefined;
				throw withErrno('EIO', String(error));
			});

			const requested = this.context;
			const context = await requested;

			if (!context) {
				this.context = undefined;
				this.drm.unplug();
				throw withErrno('ENODEV');
			}

			if (!context.lost) return context;
			if (this.context === requested) this.context = undefined;
		}
	}

	/** Get the device that a file uses @throws EIO when it was lost, after which the file has to be opened again */
	public context_of({ driver_data: file }: File, { nowait }: DrmIoctlContext): GpuContext | Promise<GpuContext> {
		if (file.context) {
			file.context.assert_usable();
			return file.context;
		}

		if (nowait) throw withErrno('ENOTSUP');

		return this.power_on().then(context => {
			if (!file.closed) return (file.context ??= context.ref());
			context.ref().unref();
			throw withErrno('ENODEV');
		});
	}

	/** Find out whether the GPU is still there after its device was lost */
	protected async reset(): Promise<void> {
		const adapter = await this.gpu.requestAdapter().catch(() => null);
		if (!adapter) this.drm.unplug();
	}

	public remove(): void {
		this.drm.unplug();
	}
}

const card_of = ({ dev }: File): GpuCard => dev.driver_data as GpuCard;

/** Do something with the device of a file, which is only waited for if the file doesn't have one yet */
function with_context<T>(file: File, context: DrmIoctlContext, action: (gpu: GpuContext) => T): T | Promise<Awaited<T>> {
	const found = card_of(file).context_of(file, context);
	return found instanceof GpuContext ? action(found) : (found.then(action) as Promise<Awaited<T>>);
}

const bytes_of = <T extends object>(Struct: { new (): T; readonly size: number }, fields: Partial<StructValue<T>>): Uint8Array => {
	const { buffer, byteOffset } = Object.assign(new Struct(), fields) as T & ArrayBufferView;
	return new Uint8Array(buffer, byteOffset, Struct.size);
};

function show_info({ info }: GpuContext): Uint8Array {
	const { vendor, architecture, device, description, subgroupMinSize = 0, subgroupMaxSize = 0, isFallbackAdapter } = info;
	return bytes_of(DrmWebgpuInfo, {
		...{ vendor, architecture, device, description },
		subgroup_min_size: subgroupMinSize,
		subgroup_max_size: subgroupMaxSize,
		is_fallback: Number(!!isFallbackAdapter),
	});
}

function show_features({ device }: GpuContext): Uint8Array {
	const features = [...device.features].flatMap(name => GpuFeature[name as keyof typeof GpuFeature] ?? []);
	return new Uint8Array(new Uint32Array(features.sort((a, b) => a - b)).buffer);
}

function show_limits({ device }: GpuContext): Uint8Array {
	const limits = new DrmWebgpuLimits();
	for (const name of limit_names) {
		const limit = device.limits[name] ?? 0;
		Object.assign(limits, { [name]: typeof limits[name] == 'bigint' ? BigInt(limit) : limit });
	}
	return bytes_of(DrmWebgpuLimits, limits);
}

function query(file: File, request: StructValue<DrmWebgpuQuery>, context: DrmIoctlContext): unknown {
	const answer = (data: Uint8Array): object => ({ ...request, size: data.byteLength, data });

	switch (request.query as GpuQuery) {
		case GpuQuery.Info:
			return with_context(file, context, gpu => answer(show_info(gpu)));
		case GpuQuery.Features:
			return with_context(file, context, gpu => answer(show_features(gpu)));
		case GpuQuery.Limits:
			return with_context(file, context, gpu => answer(show_limits(gpu)));
		case GpuQuery.Error:
			if (request.size) return answer(bytes_of(DrmWebgpuError, file.driver_data.take_error()));
			return { ...request, size: DrmWebgpuError.size, data: undefined };
	}

	throw withErrno('EINVAL');
}

/** Make an object, and wait to find out whether the browser could unless the program doesn't want to */
function create(file: File, request: DrmWebgpuCreateRequest, context: DrmIoctlContext): unknown {
	const { type, flags, data, struct_size, pad } = request;
	const { driver_data: gpu_file } = file;
	if (pad || flags & ~GpuCreateFlag.Async || !(type in GpuObjectType)) throw withErrno('EINVAL');
	if (!data) throw withErrno('EFAULT');
	if (context.nowait && !(flags & GpuCreateFlag.Async)) throw withErrno('ENOTSUP');

	const install = (object: ReturnType<typeof create_object>): object => {
		if (!(object instanceof GemObject)) return { ...request, handle: gpu_file.objects.allocate(object) };
		const handle = drm_gem_handle_create(file, object);
		object.unref();
		return { ...request, handle };
	};

	return with_context(file, context, gpu => {
		const { result, failure } = gpu.attempt(() => create_object(file, gpu, type, data, struct_size));

		const failing = failure.then(async failed => {
			if (!failed) return;
			failed.message = (await shader_errors(result)) + failed.message;
			gpu_file.failed(failed);
			return failed;
		});

		if (flags & GpuCreateFlag.Async && result) {
			finish_later(failing, 'webgpu');
			return install(result);
		}

		return failing.then(failed => {
			if (!failed && result && !gpu_file.closed) return install(result);
			result?.unref();
			throw failed ? gpu_error(failed) : withErrno('ENODEV');
		});
	});
}

function destroy({ driver_data: { objects } }: File, { handle, pad }: StructValue<DrmWebgpuDestroy>): void {
	if (pad) throw withErrno('EINVAL');
	const object = objects.get(handle);
	if (!object) throw withErrno('ENOENT');
	objects.delete(handle);
	object.unref();
}

function get_mmap_offset(file: File, request: StructValue<DrmWebgpuMmapOffset>): object {
	if (request.pad) throw withErrno('EINVAL');
	return { ...request, offset: BigInt(drm_gem_object_lookup(file, request.handle).mmap_offset()) };
}

const flags = DrmIoctlFlag.RenderAllow;

const webgpu_ioctls: Record<DrmWebgpuCommand, DrmIoctl> = {
	[DrmWebgpuCommand.Query]: { flags, run: query },
	[DrmWebgpuCommand.Create]: { flags, run: create },
	[DrmWebgpuCommand.Destroy]: { flags, run: destroy },
	[DrmWebgpuCommand.MmapOffset]: { flags, run: get_mmap_offset },
	[DrmWebgpuCommand.Submit]: {
		flags,
		run: (file: File, request: DrmWebgpuSubmitRequest, context) => with_context(file, context, gpu => submit(file, gpu, request)),
	},
};

export const webgpu_drm_driver: DrmDriver = {
	name: 'webgpu',
	description: 'WebGPU',
	major: 1,
	minor: 0,
	patchlevel: 0,
	features: DrmDriverFeature.Gem | DrmDriverFeature.Render | DrmDriverFeature.Syncobj | DrmDriverFeature.SyncobjTimeline,
	ioctls: webgpu_ioctls,
	open: file => void (file.driver_data = new GpuFile()),
	postclose: file => (file.driver_data as GpuFile).release(),
};

/** The driver, created when the module is loaded since the platform bus does not exist before then. */
export let web_gpu_driver: PlatformDriver | undefined;

/** The device standing in for WebGPU itself. There is none when the host doesn't have it. */
export let web_gpu_device: PlatformDevice | undefined;

function find_gpu(): GPU | undefined {
	return (globalThis as { navigator?: Partial<Navigator> }).navigator?.gpu;
}

/** This only takes the device when there is a GPU to use. The GPU isn't used until a program does. */
async function probe(device: PlatformDevice): Promise<boolean> {
	const gpu = find_gpu();
	if (!(await gpu?.requestAdapter())) return false;

	const card = new GpuCard(gpu!, device);
	card.drm.register();
	device.driver_data = card;
	return true;
}

function remove(device: PlatformDevice): void {
	(device.driver_data as GpuCard).remove();
	device.driver_data = undefined;
}

/** A graphics card for what WebGPU can do */
export const web_gpu: Module = new Module({
	name: 'webgpu',
	description: 'WebGPU graphics driver',
	license: 'LGPL-3.0-or-later',
	init() {
		this.use(drm);
		if (!find_gpu()) return;

		web_gpu_driver = new PlatformDriver({ name: 'webgpu', owner: this, probe, remove });
		web_gpu_driver.register();
		web_gpu_device = new Device({ name: 'webgpu', bus: web_gpu_driver.bus }) as PlatformDevice;

		try {
			web_gpu_device.register();
		} catch (error) {
			web_gpu_driver.unregister();
			web_gpu_driver = web_gpu_device = undefined;
			throw error;
		}
	},

	async exit() {
		if (!web_gpu_device) return;

		web_gpu_device.unregister();
		await wait_for_device(web_gpu_device);
		web_gpu_driver?.unregister();
		web_gpu_driver = web_gpu_device = undefined;
	},
});
