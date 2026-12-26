// SPDX-License-Identifier: LGPL-3.0-or-later

/** Something that is freed along with the last reference to it, i.e. what has a `struct kref`. Making one is the first reference. */
export abstract class RefCounted {
	protected references: number = 1;

	public ref(): this {
		this.references++;
		return this;
	}

	public unref(): void {
		if (!--this.references) this.free();
	}

	protected abstract free(): void;
}
