// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Writers, records and elements are named by numbers a writer can make on its own
 *
 * - A writer id is a 64-bit number, written as 13 characters of Crockford's base 32 (the first
 *   carries 4 bits, so it is 0 to F). A writer is an instance of a client or a role of a server
 * - Writer 0 (`0000000000000`) never writes: its range names the records whose ids are fixed
 *   by the product (the first container of a document, for instance)
 * - The writers whose top bit is set (first character 8 to F) are the writers of servers. A
 *   server hands them out; a client never uses one
 * - A record id is a writer id, `-`, and the number the writer gave the record, in base 32
 *   without leading zeros: `0K5Z2M7Q1ABCD-1F`. A record moved in from another system may keep
 *   an id of another form (any non-empty string without a `-` followed by base-32 digits only
 *   after 13 base-32 characters); such an id is opaque
 * - An element id (a vertex or a part of a shape) is the writer id, the number of the batch of
 *   the writer that made it, and the number of the element in that batch: `W-B-I`, each number
 *   in base 32. Elements read from a block have the batch number 0
 */

import { TsuzuriError } from './errors.js';

/** Crockford's base 32, in the order of the values (and of the ASCII codes) */
export const BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * The value of each character of {@link BASE32}, by its code (-1 for none): read by the code of
 * the character, as the presence of a client reads an id of every feature of a large selection
 */
const DIGIT: Int8Array = (() => {
  const out = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE32.length; i++) out[BASE32.charCodeAt(i)] = i;
  return out;
})();

/** The value of the character at a position of a string in {@link BASE32}, -1 for none */
function digitAt(s: string, at: number): number {
  return DIGIT[s.charCodeAt(at)] ?? -1;
}

/** The writer that never writes, whose range names the fixed records */
export const FIXED_WRITER = '0000000000000';

/** Whether something is a writer id */
export function isWriterId(s: unknown): s is string {
  if (typeof s !== 'string' || s.length !== 13) return false;
  for (let i = 0; i < 13; i++) {
    const d = digitAt(s, i);
    if (d < 0 || (i === 0 && d > 15)) return false;
  }
  return true;
}

/** Whether a writer id is one of a server (its top bit set) */
export function isServerWriter(writer: string): boolean {
  return isWriterId(writer) && digitAt(writer, 0) >= 8;
}

/** A non-negative integer in base 32 without leading zeros */
export function base32(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new TsuzuriError('invalidInput', `not a number of an id: ${n}`);
  }
  if (n === 0) return '0';
  let s = '';
  let rest = n;
  while (rest > 0) {
    s = BASE32[rest % 32] + s;
    rest = Math.floor(rest / 32);
  }
  return s;
}

/** The number of base-32 digits without leading zeros, or -1 */
export function parseBase32(s: string): number {
  return parseBase32From(s, 0);
}

/**
 * The number of the base-32 digits of a string from a position to its end, or -1 (an id of rows
 * reads its number in place with it)
 *
 * @internal
 */
export function parseBase32From(s: string, from: number): number {
  if (from >= s.length || (s.length - from > 1 && s.charCodeAt(from) === 48)) return -1;
  let n = 0;
  for (let i = from; i < s.length; i++) {
    const d = digitAt(s, i);
    if (d < 0) return -1;
    n = n * 32 + d;
  }
  return Number.isSafeInteger(n) ? n : -1;
}

/**
 * A record id of the current form: the writer id and the number the writer gives the record
 * (a fixed id when the writer is {@link FIXED_WRITER})
 */
export function recordId(writer: string, number: number): string {
  if (!isWriterId(writer)) throw new TsuzuriError('invalidInput', `not a writer id: ${writer}`);
  return `${writer}-${base32(number)}`;
}

/**
 * The record ids of a run of numbers of a writer, in their order: the ids of the rows of a block
 * (the writer is checked once)
 */
export function rowIdsOf(writer: string, first: number, count: number): string[] {
  if (!isWriterId(writer)) throw new TsuzuriError('invalidInput', `not a writer id: ${writer}`);
  const prefix = `${writer}-`;
  const out = new Array<string>(count);
  for (let i = 0; i < count; i++) out[i] = prefix + base32(first + i);
  return out;
}

/** The last record id read, and what it reads as: a write of many rows reads each several times */
let lastId = '';
let lastParsed: { readonly writer: string; readonly number: number } | null = null;

/** The writer and the number of a record id of the current form (null for an opaque id) */
export function parseRecordId(id: string): {
  /** The writer id */
  readonly writer: string;
  /** The number the writer gave it */
  readonly number: number;
} | null {
  if (id === lastId) return lastParsed;
  if (id.length < 15 || id[13] !== '-') return null;
  const writer = id.slice(0, 13);
  const number = parseBase32From(id, 14);
  if (number < 0 || !(writer === lastParsed?.writer || isWriterId(writer))) return null;
  lastId = id;
  lastParsed = { writer, number };
  return lastParsed;
}

/**
 * Whether a string is of 1 to 256 characters, a character being a Unicode code point: the length
 * of a record id and of the name of a field (the protocol, sections 3.2 and 5.1)
 */
export function isNameLength(s: string): boolean {
  // A code point is one or two units of a string
  if (s.length <= 256) return s.length > 0;
  if (s.length > 512) return false;
  let characters = 0;
  for (const _ of s) characters++;
  return characters <= 256;
}

/** Whether a string can be a record id (of the current form, or opaque) */
export function isRecordId(id: string): boolean {
  // The names that start with `$` belong to the protocol: `$root` names the root in a summary
  if (!isNameLength(id) || id.startsWith('$')) return false;
  if (parseRecordId(id)) return true;
  // An id that looks like the current form but is not one is refused rather than opaque
  return !(id.length >= 14 && id[13] === '-' && isWriterId(id.slice(0, 13)));
}

/** An element id */
export function elementId(writer: string, batchNumber: number, index: number): string {
  return `${writer}-${base32(batchNumber)}-${base32(index)}`;
}

/** The parts of an element id (null when the string is not one) */
export function parseElementId(id: string): {
  /** The writer id */
  writer: string;
  /** The number of the batch */
  batchNumber: number;
  /** The number of the element in the batch */
  index: number;
} | null {
  const parts = id.split('-');
  if (parts.length !== 3 || !isWriterId(parts[0])) return null;
  const batch = parseBase32(parts[1]);
  const index = parseBase32(parts[2]);
  if (batch < 0 || index < 0) return null;
  return { writer: parts[0], batchNumber: batch, index };
}

/** Makes a new writer id of a client: 63 random bits, never 0 */
export function generateClientWriterId(
  random: (bytes: Uint8Array) => Uint8Array = defaultRandom,
): string {
  for (;;) {
    const b = random(new Uint8Array(8));
    b[0] &= 0x7f;
    let n = 0n;
    for (const x of b) n = (n << 8n) | BigInt(x);
    if (n === 0n) continue;
    let s = '';
    for (let i = 0; i < 13; i++) {
      s = BASE32[Number(n & 31n)] + s;
      n >>= 5n;
    }
    return s;
  }
}

function defaultRandom(bytes: Uint8Array): Uint8Array {
  globalThis.crypto.getRandomValues(bytes as Uint8Array<ArrayBuffer>);
  return bytes;
}
