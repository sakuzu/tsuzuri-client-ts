// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** Sets of rows as bits: bit `i % 8` of byte `i >> 3` is set for a row `i` of the set */

/** The bits set in a copy of `which` for the rows of `count` */
export function copyBits(which: Uint8Array, count: number): { bits: Uint8Array; set: number } {
  const bits = new Uint8Array((count + 7) >> 3);
  bits.set(which.subarray(0, bits.length));
  if (count & 7 && bits.length > 0) bits[bits.length - 1] &= (1 << (count & 7)) - 1;
  let set = 0;
  for (const byte of bits) {
    let x = byte;
    while (x) {
      x &= x - 1;
      set++;
    }
  }
  return { bits, set };
}

/** The bits of every row of `count` */
export function allBits(count: number): Uint8Array {
  const bits = new Uint8Array((count + 7) >> 3).fill(0xff);
  if (count & 7 && bits.length > 0) bits[bits.length - 1] = (1 << (count & 7)) - 1;
  return bits;
}

/** Whether bit `i` is set */
export function bitOf(bits: Uint8Array, i: number): boolean {
  return ((bits[i >> 3] as number) & (1 << (i & 7))) !== 0;
}

/** Clears bit `i` */
export function clearBit(bits: Uint8Array, i: number): void {
  bits[i >> 3] = (bits[i >> 3] as number) & ~(1 << (i & 7));
}
