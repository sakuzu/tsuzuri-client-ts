// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { canPlace, checkSchema, isSameMajor, parseVersion } from '../src/schema.js';
import { DRAWING, DRAWING_11 } from './scenarios/common.js';

describe('the versions of a schema', () => {
  it('are MAJOR.MINOR', () => {
    expect(parseVersion('1.0')).toEqual({ major: 1, minor: 0 });
    expect(parseVersion('2.13')).toEqual({ major: 2, minor: 13 });
    expect(parseVersion('1')).toBeNull();
    expect(parseVersion('01.0')).toBeNull();
  });

  it('let replicas of one major version work together', () => {
    expect(isSameMajor(DRAWING, DRAWING_11)).toBe(true);
    expect(isSameMajor(DRAWING, { name: DRAWING.name, version: '2.0' })).toBe(false);
    expect(isSameMajor(DRAWING, { name: 'other', version: '1.0' })).toBe(false);
  });

  it('mark what a minor version added, which the rules leave open', () => {
    expect(canPlace(DRAWING_11, 'note', null)).toBe(true);
    expect(() =>
      checkSchema({ ...DRAWING, kinds: { ...DRAWING.kinds, x: { parents: [], addedIn: 1 } } }),
    ).toThrow(/since/);
  });
});
