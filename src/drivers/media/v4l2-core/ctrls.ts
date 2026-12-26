// SPDX-License-Identifier: LGPL-3.0-or-later
/** @see `<linux>/drivers/media/v4l2-core/v4l2-ctrls-core.c` */
import * as v4l2 from '@zenfs/linux/uapi/videodev2';
import type { Exception } from 'kerium';
import { withErrno } from 'kerium';
import { pick } from 'utilium';
import { AnsweredError } from '../../../fs/ioctl.js';
import type { VideoEventQueue, VideoEvent } from './event.js';

/** i.e. `v4l2_ctrl_get_name` */
const names: Record<v4l2.ControlId | v4l2.ControlClass, string> = {
	[v4l2.ControlClass.User]: 'User Controls',
	[v4l2.ControlId.Brightness]: 'Brightness',
	[v4l2.ControlId.Contrast]: 'Contrast',
	[v4l2.ControlId.Saturation]: 'Saturation',
	[v4l2.ControlId.AutoWhiteBalance]: 'White Balance, Automatic',
	[v4l2.ControlId.WhiteBalanceTemperature]: 'White Balance Temperature',
	[v4l2.ControlId.Sharpness]: 'Sharpness',
	[v4l2.ControlClass.Camera]: 'Camera Controls',
	[v4l2.ControlId.ExposureAuto]: 'Auto Exposure',
	[v4l2.ControlId.ExposureAbsolute]: 'Exposure Time, Absolute',
	[v4l2.ControlId.PanAbsolute]: 'Pan, Absolute',
	[v4l2.ControlId.TiltAbsolute]: 'Tilt, Absolute',
	[v4l2.ControlId.FocusAbsolute]: 'Focus, Absolute',
	[v4l2.ControlId.FocusAuto]: 'Focus, Automatic Continuous',
	[v4l2.ControlId.ZoomAbsolute]: 'Zoom, Absolute',
};

const sliders: ReadonlySet<number> = new Set([
	v4l2.ControlId.Brightness,
	v4l2.ControlId.Contrast,
	v4l2.ControlId.Saturation,
	v4l2.ControlId.Sharpness,
]);

/** The items of menus that are always the same, i.e. `v4l2_ctrl_get_menu` */
const menus: Record<number, readonly string[]> = {
	[v4l2.ControlId.ExposureAuto]: ['Auto Mode', 'Manual Mode', 'Shutter Priority Mode', 'Aperture Priority Mode'],
};

export interface VideoControlInit {
	id: v4l2.ControlId;
	type: v4l2.ControlType.Integer | v4l2.ControlType.Boolean | v4l2.ControlType.Menu;
	minimum: number;
	maximum: number;
	/** @default 1 */
	step?: number;
	default_value: number;
	/** The control that decides whether this one does anything, which it does when that has a value of `manual` */
	master?: { id: v4l2.ControlId; manual: number };
}

/** i.e. `struct v4l2_ctrl` */
export class VideoControl {
	public readonly id: number;
	public readonly type: v4l2.ControlType;
	public readonly minimum: number;
	public readonly maximum: number;
	public readonly step: number;
	public readonly default_value: number;
	public readonly master?: VideoControlInit['master'];

	/** What a program set it to. Something else can have changed it since. */
	public value: number;

	/** Whether a program ever set it */
	public was_set: boolean = false;

	public constructor(init: Omit<VideoControlInit, 'id' | 'type'> & { id: number; type: v4l2.ControlType }) {
		this.id = init.id;
		this.type = init.type;
		this.minimum = init.minimum;
		this.maximum = init.maximum;
		this.step = init.step ?? 1;
		this.default_value = this.value = init.default_value;
		this.master = init.master;
	}

	public get name(): string {
		return names[this.id as v4l2.ControlId];
	}

	/** What a value becomes when it is set, i.e. `std_validate` */
	public validate(value: number): number {
		if (this.type == v4l2.ControlType.Boolean) return Number(!!value);
		if (this.type == v4l2.ControlType.Menu) {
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

		const id = v4l2.control_class(init.id) | 1;
		if (!this.find(id))
			this.controls.push(new VideoControl({ id, type: v4l2.ControlType.Class, minimum: 0, maximum: 0, step: 0, default_value: 0 }));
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
		if (control.type == v4l2.ControlType.Class) return v4l2.ControlFlag.ReadOnly | v4l2.ControlFlag.WriteOnly;

		let flags = 0;
		if (sliders.has(control.id)) flags |= v4l2.ControlFlag.Slider;
		if (this.controls.some(({ master }) => master && this.find(master.id) === control)) flags |= v4l2.ControlFlag.Update;
		if (!this.is_active(control)) flags |= v4l2.ControlFlag.Inactive | v4l2.ControlFlag.Volatile;
		return flags;
	}

	/** Find a control, or the next one when the id has one of the `Next` flags, i.e. `v4l2_query_ext_ctrl` */
	public query(wanted: number): Partial<Omit<v4l2.QueryExtendedControlArgs, 'constructor'>> {
		const id = wanted & v4l2.CTRL_ID_MASK;
		const control =
			wanted & v4l2.ControlFlag.NextControl
				? this.controls.find(control => control.id > id)
				: wanted & v4l2.ControlFlag.NextCompound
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
		if (control?.type != v4l2.ControlType.Menu || index < control.minimum || index > control.maximum) throw withErrno('EINVAL');
		return menus[id][index];
	}

	/** Find a control that has a value */
	protected find_readable(id: number): VideoControl {
		const control = this.find(id);
		if (!control) throw withErrno('EINVAL');
		if (control.type == v4l2.ControlType.Class) throw withErrno('EACCES');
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
			if (values.has(control) && before != this.value_of(control)) changes |= v4l2.EventControlChange.Value;
			if (active.get(control) != this.is_active(control)) changes |= v4l2.EventControlChange.Flags;
			if (changes) this.notify(control, changes, changes & v4l2.EventControlChange.Flags ? undefined : file);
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
			const { flags = 0 } = file.find(v4l2.EventType.Control, control.id) ?? {};
			if (file !== cause || flags & v4l2.EventSubscriptionFlag.AllowFeedback) file.queue(this.event_of(control, changes));
		}
	}

	protected event_of(control: VideoControl, changes: number): VideoEvent {
		const { id, type, minimum, maximum, step, default_value } = control;
		return {
			type: v4l2.EventType.Control,
			control_type: type,
			value: this.value_of(control),
			flags: this.flags_of(control),
			...{ id, changes, minimum, maximum, step, default_value },
		};
	}

	/** i.e. `v4l2_ctrl_subscribe_event` */
	public subscribe(file: VideoEventQueue, subscription: v4l2.EventSubscription): void {
		const control = this.find(subscription.id);
		if (subscription.type != v4l2.EventType.Control || !control) throw withErrno('EINVAL');
		if (!file.subscribe(subscription) || control.type == v4l2.ControlType.Class) return;
		if (subscription.flags & v4l2.EventSubscriptionFlag.SendInitial)
			file.queue(this.event_of(control, v4l2.EventControlChange.Value | v4l2.EventControlChange.Flags));
	}

	/** @throws an error that says which control was wrong, i.e. `error_idx` */
	protected find_all<T>({ which, controls }: v4l2.ExtendedControls, use: (control: VideoControl, value: number) => T): T[] {
		return controls.map(({ id, value }, i) => {
			try {
				if (which && !(which in v4l2.ControlWhich) && v4l2.control_class(id) != which) throw withErrno('EINVAL');
				return use(this.find_readable(id), value);
			} catch (error) {
				throw new AnsweredError(error as Exception, { which, controls, error_idx: i });
			}
		});
	}

	/** With no controls, only check that there are any in the class, i.e. `class_check` */
	protected check_class({ which, controls }: v4l2.ExtendedControls): void {
		const known = !which || which == (v4l2.ControlWhich.Default as number) || this.find(which | 1);
		if (!controls.length && !known) throw withErrno('EINVAL');
	}

	public get_all(request: v4l2.ExtendedControls): v4l2.ExtendedControls {
		const { which, controls } = request;
		const error_idx = controls.length;

		switch (which as v4l2.ControlWhich) {
			case v4l2.ControlWhich.Request:
			case v4l2.ControlWhich.Minimum:
			case v4l2.ControlWhich.Maximum:
				throw new AnsweredError(withErrno('EINVAL'), { which, controls, error_idx });
		}

		this.check_class(request);
		try {
			const is_default = which == (v4l2.ControlWhich.Default as number);
			const values = this.find_all(request, control => (is_default ? control.default_value : this.value_of(control)));
			return { which, error_idx, controls: controls.map(({ id }, i) => ({ id, value: values[i] })) };
		} catch (error) {
			throw new AnsweredError(error as Exception, { which, controls, error_idx });
		}
	}

	/** Work out what each control would be set to */
	protected validate_all({ which, controls }: v4l2.ExtendedControls): Map<VideoControl, number> {
		if (which && which in v4l2.ControlWhich) throw new AnsweredError(withErrno('EINVAL'), { which, controls, error_idx: controls.length });
		this.check_class({ which, controls });
		return new Map(this.find_all({ which, controls }, (control, value) => [control, control.validate(value)] as const));
	}

	/** Do everything that setting controls does, except for setting them */
	public try_all({ which, controls }: v4l2.ExtendedControls): v4l2.ExtendedControls {
		const values = this.validate_all({ which, controls });
		return { which, error_idx: controls.length, controls: controls.map(({ id }) => ({ id, value: values.get(this.find(id)!)! })) };
	}

	public async set_all({ which, controls }: v4l2.ExtendedControls, file: VideoEventQueue): Promise<v4l2.ExtendedControls> {
		const error_idx = controls.length;
		try {
			await this.change(this.validate_all({ which, controls }), file);
			return { which, error_idx, controls: controls.map(({ id }) => ({ id, value: this.get(id) })) };
		} catch (error) {
			throw new AnsweredError(error as Exception, { which, controls, error_idx });
		}
	}
}
