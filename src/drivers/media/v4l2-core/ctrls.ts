// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/media/v4l2-core/v4l2-ctrls-core.c` */
import type { V4l2EventSubscription, V4l2ExtendedControls, V4l2QueryExtendedControl } from '@zenfs/linux/uapi/videodev2';
import {
	V4L2_CTRL_ID_MASK,
	v4l2_control_class,
	V4l2ControlClass,
	V4l2ControlFlag,
	V4l2ControlId,
	V4l2ControlType,
	V4l2ControlWhich,
	V4l2EventControlChange,
	V4l2EventSubscriptionFlag,
	V4l2EventType,
} from '@zenfs/linux/uapi/videodev2';
import type { Exception } from 'kerium';
import { withErrno } from 'kerium';
import { pick } from 'utilium';
import { AnsweredError } from '../../../fs/ioctl.js';
import type { VideoEventQueue, VideoEvent } from './event.js';

/** i.e. `v4l2_ctrl_get_name` */
const names: Record<V4l2ControlId | V4l2ControlClass, string> = {
	[V4l2ControlClass.User]: 'User Controls',
	[V4l2ControlId.Brightness]: 'Brightness',
	[V4l2ControlId.Contrast]: 'Contrast',
	[V4l2ControlId.Saturation]: 'Saturation',
	[V4l2ControlId.AutoWhiteBalance]: 'White Balance, Automatic',
	[V4l2ControlId.WhiteBalanceTemperature]: 'White Balance Temperature',
	[V4l2ControlId.Sharpness]: 'Sharpness',
	[V4l2ControlClass.Camera]: 'Camera Controls',
	[V4l2ControlId.ExposureAuto]: 'Auto Exposure',
	[V4l2ControlId.ExposureAbsolute]: 'Exposure Time, Absolute',
	[V4l2ControlId.PanAbsolute]: 'Pan, Absolute',
	[V4l2ControlId.TiltAbsolute]: 'Tilt, Absolute',
	[V4l2ControlId.FocusAbsolute]: 'Focus, Absolute',
	[V4l2ControlId.FocusAuto]: 'Focus, Automatic Continuous',
	[V4l2ControlId.ZoomAbsolute]: 'Zoom, Absolute',
};

const sliders: ReadonlySet<number> = new Set([V4l2ControlId.Brightness, V4l2ControlId.Contrast, V4l2ControlId.Saturation, V4l2ControlId.Sharpness]);

/** The items of menus that are always the same, i.e. `v4l2_ctrl_get_menu` */
const menus: Record<number, readonly string[]> = {
	[V4l2ControlId.ExposureAuto]: ['Auto Mode', 'Manual Mode', 'Shutter Priority Mode', 'Aperture Priority Mode'],
};

export interface VideoControlInit {
	id: V4l2ControlId;
	type: V4l2ControlType.Integer | V4l2ControlType.Boolean | V4l2ControlType.Menu;
	minimum: number;
	maximum: number;
	/** @default 1 */
	step?: number;
	default_value: number;
	/** The control that decides whether this one does anything, which it does when that has a value of `manual` */
	master?: { id: V4l2ControlId; manual: number };
}

/** i.e. `struct v4l2_ctrl` */
export class VideoControl {
	public readonly id: number;
	public readonly type: V4l2ControlType;
	public readonly minimum: number;
	public readonly maximum: number;
	public readonly step: number;
	public readonly default_value: number;
	public readonly master?: VideoControlInit['master'];

	/** What a program set it to. Something else can have changed it since. */
	public value: number;

	/** Whether a program ever set it */
	public was_set: boolean = false;

	public constructor(init: Omit<VideoControlInit, 'id' | 'type'> & { id: number; type: V4l2ControlType }) {
		this.id = init.id;
		this.type = init.type;
		this.minimum = init.minimum;
		this.maximum = init.maximum;
		this.step = init.step ?? 1;
		this.default_value = this.value = init.default_value;
		this.master = init.master;
	}

	public get name(): string {
		return names[this.id as V4l2ControlId];
	}

	/** What a value becomes when it is set, i.e. `std_validate` */
	public validate(value: number): number {
		if (this.type == V4l2ControlType.Boolean) return Number(!!value);
		if (this.type == V4l2ControlType.Menu) {
			if (value < this.minimum || value > this.maximum) throw withErrno('ERANGE');
			return value;
		}
		const steps = Math.round((Math.min(Math.max(value, this.minimum), this.maximum) - this.minimum) / this.step);
		return Math.min(this.minimum + steps * this.step, this.minimum + Math.floor((this.maximum - this.minimum) / this.step) * this.step);
	}
}

/** What a driver does for its controls, i.e. `struct v4l2_ctrl_ops` */
export interface VideoControlOps {
	/** @returns what a control is at right now, or nothing if that isn't known */
	get(this: void, control: VideoControl): number | undefined;
	/** Have the device use the values of these controls. None of them changed if this fails. */
	apply(this: void, controls: readonly VideoControl[]): Promise<void>;
}

/** The controls of a device, i.e. `struct v4l2_ctrl_handler` */
export class VideoControlHandler {
	/** In order of their ids, which has the class of controls before the ones in it */
	protected controls: VideoControl[] = [];

	/** Files that can be subscribed to changes */
	public readonly files = new Set<VideoEventQueue>();

	public constructor(protected readonly ops: VideoControlOps) {}

	public find(id: number): VideoControl | undefined {
		return this.controls.find(control => control.id == id);
	}

	/** Add a control, unless there already is one with its id */
	public add(init: VideoControlInit): void {
		if (this.find(init.id)) return;
		this.controls.push(new VideoControl(init));

		const id = v4l2_control_class(init.id) | 1;
		if (!this.find(id))
			this.controls.push(new VideoControl({ id, type: V4l2ControlType.Class, minimum: 0, maximum: 0, step: 0, default_value: 0 }));
		this.controls.sort((a, b) => a.id - b.id);
	}

	/** Whether a control does something, i.e. that nothing sets it automatically */
	protected is_active({ master }: VideoControl): boolean {
		const control = master && this.find(master.id);
		return !control || this.value_of(control) == master.manual;
	}

	protected value_of(control: VideoControl): number {
		return this.ops.get(control) ?? control.value;
	}

	protected flags_of(control: VideoControl): number {
		if (control.type == V4l2ControlType.Class) return V4l2ControlFlag.ReadOnly | V4l2ControlFlag.WriteOnly;

		let flags = 0;
		if (sliders.has(control.id)) flags |= V4l2ControlFlag.Slider;
		if (this.controls.some(({ master }) => master && this.find(master.id) === control)) flags |= V4l2ControlFlag.Update;
		if (!this.is_active(control)) flags |= V4l2ControlFlag.Inactive | V4l2ControlFlag.Volatile;
		return flags;
	}

	/** Find a control, or the next one when the id has one of the `Next` flags, i.e. `v4l2_query_ext_ctrl` */
	public query(wanted: number): Partial<Omit<V4l2QueryExtendedControl, 'constructor'>> {
		const id = wanted & V4L2_CTRL_ID_MASK;
		const control =
			wanted & V4l2ControlFlag.NextControl
				? this.controls.find(control => control.id > id)
				: wanted & V4l2ControlFlag.NextCompound
					? undefined
					: this.find(id);
		if (!control) throw withErrno('EINVAL');

		const { type, name, minimum, maximum, step, default_value } = control;
		return {
			...{ id: control.id, type, name, minimum, maximum, step, default_value },
			flags: this.flags_of(control),
			elem_size: 4,
			elems: 1,
		};
	}

	/** @returns the name of an item of a menu */
	public query_menu(id: number, index: number): string {
		const control = this.find(id);
		if (control?.type != V4l2ControlType.Menu || index < control.minimum || index > control.maximum) throw withErrno('EINVAL');
		return menus[id][index];
	}

	/** Find a control that has a value */
	protected find_readable(id: number): VideoControl {
		const control = this.find(id);
		if (!control) throw withErrno('EINVAL');
		if (control.type == V4l2ControlType.Class) throw withErrno('EACCES');
		return control;
	}

	public get(id: number): number {
		return this.value_of(this.find_readable(id));
	}

	/** @returns what the control was set to, which is the closest value there is */
	public async set(id: number, value: number, file: VideoEventQueue): Promise<number> {
		const control = this.find_readable(id);
		await this.change(new Map([[control, control.validate(value)]]), file);
		return this.get(id);
	}

	protected async change(values: ReadonlyMap<VideoControl, number>, file: VideoEventQueue): Promise<void> {
		const active = new Map(this.controls.map(control => [control, this.is_active(control)]));
		const previous = new Map([...values.keys()].map(control => [control, this.value_of(control)]));
		const wanted = new Map(values);

		// Something that stops being automatic stays where it is
		for (const control of this.controls) {
			const { master } = control;
			if (!master || active.get(control) || values.has(control)) continue;
			if (values.get(this.find(master.id)!) === master.manual) wanted.set(control, control.validate(this.value_of(control)));
		}

		const undo = [...wanted.keys()].map(control => ({ control, ...pick(control, 'value', 'was_set') }));
		for (const [control, value] of wanted) Object.assign(control, { value, was_set: true });

		try {
			await this.ops.apply(this.applicable([...wanted.keys()]));
		} catch (error) {
			for (const { control, value, was_set } of undo) Object.assign(control, { value, was_set });
			throw error;
		}

		for (const control of this.controls) {
			let changes = 0;
			const before = previous.get(control);
			if (values.has(control) && before != this.value_of(control)) changes |= V4l2EventControlChange.Value;
			if (active.get(control) != this.is_active(control)) changes |= V4l2EventControlChange.Flags;
			if (changes) this.notify(control, changes, changes & V4l2EventControlChange.Flags ? undefined : file);
		}
	}

	/** The controls that do something with the values that they were given */
	protected applicable(controls: VideoControl[]): VideoControl[] {
		return controls.filter(({ master }) => !master || (this.find(master.id)?.value ?? master.manual) == master.manual);
	}

	/** Set everything that a program set once more, for a device that forgot about it */
	public async restore(): Promise<void> {
		const controls = this.applicable(this.controls.filter(({ was_set }) => was_set));
		if (controls.length) await this.ops.apply(controls);
	}

	/** @param cause the file that made the change, which only hears about it if it asked to */
	protected notify(control: VideoControl, changes: number, cause?: VideoEventQueue): void {
		for (const file of this.files) {
			const { flags = 0 } = file.find(V4l2EventType.Control, control.id) ?? {};
			if (file !== cause || flags & V4l2EventSubscriptionFlag.AllowFeedback) file.queue(this.event_of(control, changes));
		}
	}

	protected event_of(control: VideoControl, changes: number): VideoEvent {
		const { id, type, minimum, maximum, step, default_value } = control;
		return {
			type: V4l2EventType.Control,
			control_type: type,
			value: this.value_of(control),
			flags: this.flags_of(control),
			...{ id, changes, minimum, maximum, step, default_value },
		};
	}

	/** i.e. `v4l2_ctrl_subscribe_event` */
	public subscribe(file: VideoEventQueue, subscription: V4l2EventSubscription): void {
		const control = this.find(subscription.id);
		if (subscription.type != V4l2EventType.Control || !control) throw withErrno('EINVAL');
		if (!file.subscribe(subscription) || control.type == V4l2ControlType.Class) return;
		if (subscription.flags & V4l2EventSubscriptionFlag.SendInitial)
			file.queue(this.event_of(control, V4l2EventControlChange.Value | V4l2EventControlChange.Flags));
	}

	/** @throws an error that says which control was wrong, i.e. `error_idx` */
	protected find_all<T>({ which, controls }: V4l2ExtendedControls, use: (control: VideoControl, value: number) => T): T[] {
		return controls.map(({ id, value }, i) => {
			try {
				if (which && !(which in V4l2ControlWhich) && v4l2_control_class(id) != which) throw withErrno('EINVAL');
				return use(this.find_readable(id), value);
			} catch (error) {
				throw new AnsweredError(error as Exception, { which, controls, error_idx: i });
			}
		});
	}

	/** With no controls, only check that there are any in the class, i.e. `class_check` */
	protected check_class({ which, controls }: V4l2ExtendedControls): void {
		const known = !which || which == (V4l2ControlWhich.Default as number) || this.find(which | 1);
		if (!controls.length && !known) throw withErrno('EINVAL');
	}

	public get_all(request: V4l2ExtendedControls): V4l2ExtendedControls {
		const { which, controls } = request;
		const error_idx = controls.length;

		switch (which as V4l2ControlWhich) {
			case V4l2ControlWhich.Request:
			case V4l2ControlWhich.Minimum:
			case V4l2ControlWhich.Maximum:
				throw new AnsweredError(withErrno('EINVAL'), { which, controls, error_idx });
		}

		this.check_class(request);
		try {
			const is_default = which == (V4l2ControlWhich.Default as number);
			const values = this.find_all(request, control => (is_default ? control.default_value : this.value_of(control)));
			return { which, error_idx, controls: controls.map(({ id }, i) => ({ id, value: values[i] })) };
		} catch (error) {
			throw new AnsweredError(error as Exception, { which, controls, error_idx });
		}
	}

	/** Work out what each control would be set to */
	protected validate_all({ which, controls }: V4l2ExtendedControls): Map<VideoControl, number> {
		if (which && which in V4l2ControlWhich) throw new AnsweredError(withErrno('EINVAL'), { which, controls, error_idx: controls.length });
		this.check_class({ which, controls });
		return new Map(this.find_all({ which, controls }, (control, value) => [control, control.validate(value)] as const));
	}

	/** Do everything that setting controls does, except for setting them */
	public try_all({ which, controls }: V4l2ExtendedControls): V4l2ExtendedControls {
		const values = this.validate_all({ which, controls });
		return { which, error_idx: controls.length, controls: controls.map(({ id }) => ({ id, value: values.get(this.find(id)!)! })) };
	}

	public async set_all({ which, controls }: V4l2ExtendedControls, file: VideoEventQueue): Promise<V4l2ExtendedControls> {
		const error_idx = controls.length;
		try {
			await this.change(this.validate_all({ which, controls }), file);
			return { which, error_idx, controls: controls.map(({ id }) => ({ id, value: this.get(id) })) };
		} catch (error) {
			throw new AnsweredError(error as Exception, { which, controls, error_idx });
		}
	}
}
