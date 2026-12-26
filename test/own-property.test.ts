// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { getOwn, setOwn } from '../src/util.js';

describe('setOwn', () => {
  it('makes the own properties JSON.parse makes, __proto__ and the members of every object among them', () => {
    const keys = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', '0', 'a'];
    const o: Record<string, number> = {};
    for (const [i, key] of keys.entries()) setOwn(o, key, i);
    const parsed = JSON.parse(`{${keys.map((key, i) => `"${key}":${i}`).join(',')}}`);
    expect(Object.getPrototypeOf(o)).toBe(Object.prototype);
    expect(Object.keys(o)).toEqual(Object.keys(parsed));
    for (const key of keys) {
      expect(Object.getOwnPropertyDescriptor(o, key)).toEqual(
        Object.getOwnPropertyDescriptor(parsed, key),
      );
      expect(getOwn(o, key)).toBe(parsed[key]);
    }
  });

  it('writes again a property it made, in the place it had', () => {
    const o: Record<string, number> = {};
    setOwn(o, 'a', 1);
    setOwn(o, '__proto__', 2);
    setOwn(o, 'b', 3);
    setOwn(o, 'a', 4);
    setOwn(o, '__proto__', 5);
    expect(Object.entries(o)).toEqual([
      ['a', 4],
      ['__proto__', 5],
      ['b', 3],
    ]);
  });
});
