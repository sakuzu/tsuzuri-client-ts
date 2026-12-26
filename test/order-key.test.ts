// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The keys at the ends of the children, the limit of a key, and the keys made again around a
 * place with no key left. The table of the keys at the ends is in the library that makes them
 */

import { describe, expect, it } from 'vitest';
import { TsuzuriError } from '../src/errors.js';
import { isOrderKey, keyBetween, MAX_STEM_LENGTH, rowKey, spreadKeys } from '../src/order-key.js';

/** The code of the error `f` throws */
function codeOf(f: () => unknown): string | undefined {
  try {
    f();
  } catch (e) {
    if (e instanceof TsuzuriError) return e.code;
    throw e;
  }
  return undefined;
}

/** Runs `next` until the keys are `n`, and gives the longest */
function longest(n: number, next: (key: string | null) => string): number {
  let key: string | null = null;
  let most = 0;
  for (let i = 0; i < n; i++) {
    key = next(key);
    most = Math.max(most, key.length);
  }
  return most;
}

describe('the keys at the ends', () => {
  it('are the whole numbers of the first digit', () => {
    expect(keyBetween(null, null)).toBe('V');
    expect(keyBetween('V', null)).toBe('W1');
    expect(keyBetween('Wz', null)).toBe('X01');
    expect(keyBetween(null, 'V')).toBe('Uz');
    expect(keyBetween(null, 'U1')).toBe('Tzz');
  });

  it('do not grow, at the end and at the start', () => {
    expect(longest(100_000, (key) => keyBetween(key, null))).toBeLessThanOrEqual(5);
    expect(longest(100_000, (key) => keyBetween(null, key ?? 'V'))).toBeLessThanOrEqual(5);
  });

  it('are made from a key that is no whole number', () => {
    const middle = keyBetween('V', 'W1');
    expect(middle).toBe('W');
    expect(keyBetween(middle, null)).toBe('W1');
    expect(keyBetween(null, middle)).toBe('V');
    for (const key of ['zV', 'UzUz', 'UzUzUzUz', 'kk', 'W5abc', 'V00001']) {
      const after = keyBetween(key, null);
      const before = keyBetween(null, key);
      expect(isOrderKey(after) && after > key, `${after} after ${key}`).toBe(true);
      expect(isOrderKey(before) && before < key, `${before} before ${key}`).toBe(true);
    }
  });

  it('are made from the last whole number of all, by the key that grows', () => {
    const top = 'z'.repeat(31);
    expect(keyBetween(top, null)).toBe(`${top}V`);
    const bottom = `${'0'.repeat(31)}1`;
    const under = keyBetween(null, bottom);
    expect(isOrderKey(under) && under < bottom).toBe(true);
  });

  it('come after every row of a block', () => {
    for (const head of ['V', 'W5', 'X0z', 'Uz', 'T1', 'zV']) {
      const rows = 300_000;
      const key = keyBetween(rowKey(head, rows - 1), null);
      for (const row of [0, 1, 60, 61, 3721, 3722, rows - 1]) {
        expect(rowKey(head, row) < key).toBe(true);
      }
    }
  });
});

describe('the limit of a key', () => {
  it('is never passed: no key is made over it', () => {
    let low = 'V';
    let high = 'W';
    let made = 0;
    for (;;) {
      let key: string;
      try {
        key = keyBetween(low, high);
      } catch (e) {
        expect((e as TsuzuriError).code).toBe('keyTooLong');
        break;
      }
      expect(isOrderKey(key)).toBe(true);
      if (++made % 2) low = key;
      else high = key;
    }
    expect(made).toBeGreaterThan(1000);
  });

  it('stops the keys at the ends only past the last whole number', () => {
    expect(codeOf(() => keyBetween('z'.repeat(1024), null))).toBe('keyTooLong');
    expect(codeOf(() => keyBetween(null, `${'0'.repeat(1023)}1`))).toBe('keyTooLong');
    expect(keyBetween(`V${'z'.repeat(1023)}`, null)).toBe('W1');
    expect(keyBetween(null, `V${'z'.repeat(1023)}`)).toBe('Uz');
  });

  it('leaves room for the suffixes of a block and its row', () => {
    const rowOfBlock = 2 ** 53 - 2;
    const key = rowKey(rowKey('V'.repeat(MAX_STEM_LENGTH), rowOfBlock), rowOfBlock);
    expect(key.length).toBeLessThanOrEqual(1024);
    expect(isOrderKey(key)).toBe(true);
  });
});

describe('the keys made again around a place', () => {
  /** Puts the keys made in place of the keys they replace, the new ones among them */
  function applied(keys: readonly string[], at: number, count: number) {
    const spread = spreadKeys(keys, at, count);
    const replaced = spread.keys.length - count;
    const out = [...keys];
    out.splice(spread.start, replaced, ...spread.keys);
    return { out, spread, replaced };
  }

  /** Each key is a key, after the one before it, and those made are short */
  function expectGood(keys: readonly string[], spread: { keys: readonly string[] }) {
    for (const [i, key] of keys.entries()) {
      expect(isOrderKey(key), key).toBe(true);
      if (i > 0) expect((keys[i - 1] as string) < key, `${i}`).toBe(true);
    }
    for (const key of spread.keys) expect(key.length).toBeLessThanOrEqual(512);
  }

  const long = (head: string, tail: string) => head + '1'.repeat(1023 - head.length) + tail;

  it('keep the keys around it when a key fits there', () => {
    const { spread, replaced } = applied(['V', 'W1', 'W2'], 1, 3);
    expect(replaced).toBe(0);
    expect(spread.start).toBe(1);
    expect(spread.keys).toHaveLength(3);
  });

  it('make the fewest keys again in a full gap, for one and for many', () => {
    const keys = ['V', long('W', '2'), long('W', '3'), 'X01', 'X02'];
    for (const count of [1, 2, 50]) {
      const { out, spread, replaced } = applied(keys, 2, count);
      expectGood(out, spread);
      expect(replaced).toBe(1);
      expect(out).toHaveLength(keys.length + count);
    }
  });

  it('go past a run of keys of one long beginning', () => {
    const run = Array.from({ length: 20 }, (_, i) => long('W', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[i]));
    const keys = ['V', ...run, 'X01'];
    const { out, spread, replaced } = applied(keys, 10, 3);
    expectGood(out, spread);
    // The nine keys before it reach the key below the run; none of those after it is written
    expect(replaced).toBe(9);
    expect(spread.start).toBe(1);
  });

  it('reach the ends, and leave no key of the keys of the last whole numbers', () => {
    const top = 'z'.repeat(1024);
    const { out: end, spread: atEnd } = applied(['V', top], 2, 1);
    expectGood(end, atEnd);
    expect(end.at(-1)?.length).toBeLessThanOrEqual(5);
    const bottom = `${'0'.repeat(1023)}1`;
    const { out: start, spread: atStart } = applied([bottom, 'V'], 0, 1);
    expectGood(start, atStart);
    const { out: all, spread: whole } = applied([bottom, top], 1, 4);
    expectGood(all, whole);
    expect(whole.keys).toHaveLength(4);
  });

  it('separate keys that are the same', () => {
    const keys = ['V', 'W', 'W', 'X'];
    const { out, spread, replaced } = applied(keys, 2, 1);
    expectGood(out, spread);
    expect(replaced).toBe(1);
  });

  it('make keys in an empty list', () => {
    expect(spreadKeys([], 0, 3).keys).toEqual(['V', 'W1', 'W2']);
  });

  it('refuse what is no index or number', () => {
    expect(codeOf(() => spreadKeys(['V'], 2, 1))).toBe('invalidInput');
    expect(codeOf(() => spreadKeys(['V'], -1, 1))).toBe('invalidInput');
    expect(codeOf(() => spreadKeys(['V'], 0, -1))).toBe('invalidInput');
    expect(codeOf(() => spreadKeys(['V'], 0.5, 1))).toBe('invalidInput');
  });

  it('always end, whatever the keys', () => {
    let seed = 12345;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const pieces = ['V', 'W', 'z', 'zz', '1', '01', 'y', 'Uz'];
    for (let round = 0; round < 300; round++) {
      const keys = Array.from({ length: 1 + random(12) }, () => {
        const tail = '12yz'[random(4)] as string;
        const head = pieces[random(pieces.length)] as string;
        return random(3) === 0 ? head + '1'.repeat(1023 - head.length) + tail : head;
      }).sort();
      const at = random(keys.length + 1);
      const count = random(5);
      const { out, spread } = applied(keys, at, count);
      expect(out).toHaveLength(keys.length + count);
      for (let i = 1; i < out.length; i++) {
        const made = i >= spread.start && i < spread.start + spread.keys.length;
        if (made) expect((out[i - 1] as string) < (out[i] as string)).toBe(true);
      }
      for (const key of spread.keys) expect(isOrderKey(key) && key.length <= 512).toBe(true);
    }
  });
});
