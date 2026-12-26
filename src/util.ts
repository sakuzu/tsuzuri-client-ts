// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Helpers of strings, bytes and own properties that the rules share (the values themselves are
 * those of Tabane, `@sakuzu/tabane`)
 */

import { TsuzuriError } from './errors.js';

const encoder = new TextEncoder();

/** The order of two strings by their UTF-8 bytes */
export function compareUtf8(a: string, b: string): number {
  if (a === b) return 0;
  return compareBytes(encoder.encode(a), encoder.encode(b));
}

/** The order of two arrays of bytes */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** The hex digits of bytes */
export function toHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

/** The bytes of hex digits */
export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || /[^0-9a-f]/.test(hex)) {
    throw new TsuzuriError('invalidInput', `bad hex ${hex}`);
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Sets an own property, `__proto__` included, as JSON.parse does. Any other key is assigned: on an
 * object of the objects the protocol makes, which inherit no setter but `__proto__`, it makes the
 * same own property, many times faster than defining it
 */
export function setOwn<T>(o: Record<string, T>, key: string, v: T): void {
  if (key === '__proto__') {
    Object.defineProperty(o, key, {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    o[key] = v;
  }
}

/** An own property of an object (undefined for a member every object has, such as `toString`) */
export function getOwn<T>(o: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return o !== undefined && Object.hasOwn(o, key) ? o[key] : undefined;
}
