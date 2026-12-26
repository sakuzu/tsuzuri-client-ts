// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The keys of the order of the children of a parent
 *
 * A key is a fraction between 0 and 1 written in base 62 after the point: a non-empty string of
 * the digits `0-9A-Za-z` that does not end with `0`. Keys compare by their bytes (the digits are
 * in the order of their ASCII codes), so between any two keys there is always another, and two
 * children with the same key are ordered by their ids.
 *
 * Keys made at an end of the children do not grow: the first digit of such a key says how many
 * digits its whole part has (`V` none, `W` one, `X` two and so on, and `U` one, `T` two and so on
 * going down), so its whole part counts up from `V`, `W1`, ... `Wz`, `X01`, ... and down from `V`,
 * `Uz`, ... `U1`, `Tzz`, ... Any key is read so; what follows the whole part is its fraction. A key
 * between two keys is as long as the place calls for and may reach the limit of a key, where
 * {@link spreadKeys} makes the keys around it short again.
 *
 * The rows of a block have no key of their own: row `i` has the key of the block followed by
 * {@link rowSuffix}(i), so the rows keep the order of the block and a key can still be made
 * between two of them.
 */

import { keyAfter, keyBefore } from '@sakuzu/tabane';
import { TsuzuriError } from './errors.js';

/** The digits of a key, in the order of their values and of their ASCII codes */
export const KEY_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** The most digits of a key */
const MAX_KEY_LENGTH = 1024;

/** The most digits of a key made where the keys around it are spread */
const SPREAD_KEY_LENGTH = 512;

/**
 * The most digits of the stem of the rows of a block: the suffixes of a block of an import and
 * of its row, of 10 digits at most each, are left room for
 */
export const MAX_STEM_LENGTH = MAX_KEY_LENGTH - 20;

/** Whether a string is a key */
export function isOrderKey(key: string): boolean {
  if (key.length === 0 || key.length > MAX_KEY_LENGTH || key.endsWith('0')) return false;
  for (const c of key) if (KEY_DIGITS.indexOf(c) < 0) return false;
  return true;
}

/** The order of two keys (their bytes, the order of their digits) */
export function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while ((a[n] ?? '0') === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const da = a.length > 0 ? KEY_DIGITS.indexOf(a[0]) : 0;
  const db = b !== null ? KEY_DIGITS.indexOf(b[0]) : KEY_DIGITS.length;
  if (db - da > 1) return KEY_DIGITS[Math.round((da + db) / 2)];
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return KEY_DIGITS[da] + midpoint(a.slice(1), null);
}

/**
 * A key between two keys: after `a` (or at the start when null) and before `b` (or at the end
 * when null). A key at an end is the one next to the whole part of the key there. When the first
 * digits are used up there, it is a key longer than the one it comes after or before
 *
 * @throws TsuzuriError (`keyTooLong`) when the key would be over the limit of a key:
 *   {@link spreadKeys} makes room for it; (`invalidInput`) when an argument is not a key or
 *   `a` is not before `b`
 */
export function keyBetween(a: string | null, b: string | null): string {
  if (a !== null && !isOrderKey(a)) throw new TsuzuriError('invalidInput', `not a key: ${a}`);
  if (b !== null && !isOrderKey(b)) throw new TsuzuriError('invalidInput', `not a key: ${b}`);
  if (a !== null && b !== null && a >= b)
    throw new TsuzuriError('invalidInput', `${a} is not before ${b}`);
  let key: string | null = null;
  if (a !== null && b === null) key = keyAfter(a);
  if (a === null && b !== null) key = keyBefore(b);
  key ??= midpoint(a ?? '', b);
  if (key.length > MAX_KEY_LENGTH) {
    throw new TsuzuriError('keyTooLong', `no key is left between ${a} and ${b}`);
  }
  return key;
}

/**
 * Puts `n` keys between two keys into `out` in their order; false when one would be over the
 * length of a key spread
 */
function fillGap(a: string, b: string, n: number, out: string[]): boolean {
  if (n === 0) return true;
  const middle = midpoint(a, b);
  if (middle.length > SPREAD_KEY_LENGTH) return false;
  const half = (n - 1) >> 1;
  if (!fillGap(a, middle, half, out)) return false;
  out.push(middle);
  return fillGap(middle, b, n - 1 - half, out);
}

/**
 * `n` keys in their order between two keys, the keys at an end made one after the other; null
 * when there is no room for them in the length of a key spread
 */
function keysInGap(a: string | null, b: string | null, n: number): string[] | null {
  const out: string[] = [];
  if (a !== null && b !== null) {
    return a < b && fillGap(a, b, n, out) ? out : null;
  }
  const next = b === null ? keyAfter : keyBefore;
  let key = a ?? b;
  while (out.length < n) {
    key = key === null ? midpoint('', null) : next(key);
    if (key === null) return null;
    out.push(key);
  }
  return b === null ? out : out.reverse();
}

/** The smallest number from `low` to `high` that holds, `high` holding and any above one too */
function smallestThat(low: number, high: number, holds: (n: number) => boolean): number {
  let from = low;
  let to = high;
  while (from < to) {
    const middle = (from + to) >> 1;
    if (holds(middle)) to = middle;
    else from = middle + 1;
  }
  return to;
}

/** The keys {@link spreadKeys} makes: those of the records from `start` on, in their order */
export interface KeySpread {
  /** The index of the first key the spread replaces */
  readonly start: number;
  /**
   * The keys from `start` on, in their order: the new keys of the records before `at`, the keys of
   * the `count` records put there, and the new keys of the records after them that are replaced
   */
  readonly keys: readonly string[];
}

/**
 * Makes room for `count` records at index `at` of the keys of children in their order, when
 * {@link keyBetween} finds no key there: the keys around it are made again, as few of them as it
 * takes for the keys made to be short (at most half of the limit of a key). The other keys stay.
 * A record that gets a new key keeps its place among the others, so its new place is no edit:
 * the write of it goes on no step of the history (`spread` of `UndoHistory.edit`)
 *
 * @param keys - The keys of the children in their order (two may be the same)
 * @param at - The index in `keys` the new records go before (the length of `keys` for the end)
 * @param count - The number of records put there
 * @throws TsuzuriError (`invalidInput`) when `at` is not an index or `count` not a number
 */
export function spreadKeys(keys: readonly string[], at: number, count: number): KeySpread {
  if (!Number.isSafeInteger(at) || at < 0 || at > keys.length) {
    throw new TsuzuriError('invalidInput', `not an index of the keys: ${at}`);
  }
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new TsuzuriError('invalidInput', `not a number of records: ${count}`);
  }
  const keysFor = (from: number, to: number) =>
    keysInGap(keys[from - 1] ?? null, keys[to] ?? null, to - from + count);
  let start = at;
  let end = at;
  // One key more at a time, on each side in turn, until the keys fit (with every key made again
  // they do). Every key made again is a write of a place, so the side that needed less is then
  // narrowed down
  for (let left = true; keysFor(start, end) === null; left = !left) {
    if ((left && start > 0) || end === keys.length) start--;
    else end++;
  }
  end = smallestThat(at, end, (to) => keysFor(start, to) !== null);
  start = at - smallestThat(0, at - start, (left) => keysFor(at - left, end) !== null);
  return { start, keys: keysFor(start, end) as string[] };
}

/** The digits of the number of a row: base 61, `1` to `z`, never `0` */
const ROW_DIGITS = KEY_DIGITS.slice(1);

/**
 * What follows the key of a block in the key of its row `i`: the number of digits (as one key
 * digit) and the digits of `i` in base 61 written with `1` to `z`. It never holds a `0`, and a
 * larger row gives a larger suffix
 */
export function rowSuffix(i: number): string {
  if (!Number.isSafeInteger(i) || i < 0) throw new TsuzuriError('invalidInput', `not a row: ${i}`);
  let digits = '';
  let rest = i;
  do {
    digits = ROW_DIGITS[rest % 61] + digits;
    rest = Math.floor(rest / 61);
  } while (rest > 0);
  return KEY_DIGITS[digits.length] + digits;
}

/** The key of row `i` of a block placed at `key` */
export function rowKey(key: string, i: number): string {
  return key + rowSuffix(i);
}
