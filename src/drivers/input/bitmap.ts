// SPDX-License-Identifier: LGPL-3.0-or-later
/** Bits laid out like an array of 64-bit `unsigned long`s, i.e. what `DECLARE_BITMAP` declares */
export class Bitmap implements Iterable<number> {
	public readonly bytes: Uint8Array<ArrayBuffer>;

	/** @param count how many bits there are */
	public constructor(public readonly count: number) {
		this.bytes = new Uint8Array(Math.ceil(count / 64) * 8);
	}

	public test(bit: number): boolean {
		return !!(this.bytes[bit >> 3] & (1 << (bit & 7)));
	}

	public assign(bit: number, value: boolean): void {
		if (value) this.bytes[bit >> 3] |= 1 << (bit & 7);
		else this.bytes[bit >> 3] &= ~(1 << (bit & 7));
	}

	public set(bit: number): void {
		this.assign(bit, true);
	}

	public clear(): void {
		this.bytes.fill(0);
	}

	/** Whether these are exactly the bits that are set */
	public equals(bits: readonly number[]): boolean {
		return [...this].length == bits.length && bits.every(bit => this.test(bit));
	}

	/** Every bit that is set, lowest first */
	public *[Symbol.iterator](): Iterator<number> {
		for (let bit = 0; bit < this.count; bit++) if (this.test(bit)) yield bit;
	}

	/** The way sysfs shows it: the longs in hexadecimal, highest first */
	public toString(): string {
		const longs = [...new BigUint64Array(this.bytes.buffer)].reverse();
		const first = longs.findIndex(long => long);
		if (first < 0) return '0';
		return longs
			.slice(first)
			.map(long => long.toString(16))
			.join(' ');
	}
}
