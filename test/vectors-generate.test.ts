// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The test vectors are made from the scenarios: each scenario is applied, checked against what
 * it expects (written by hand), and compared with its file in `vectors/`.
 * When a scenario changes, its file is changed by hand, in the clone of `../tsuzuri`, to the JSON
 * the failing test shows.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { rowSuffix } from '../src/order-key.js';
import { prettyJson } from './pretty-json.js';
import {
  AXES,
  BASE_VECTORS,
  DRAWING,
  DRAWING_11,
  PLANE,
  RULE_VECTORS,
  SPACE_TIME,
} from './scenarios/common.js';
import { allScenarios } from './scenarios/index.js';
import { toVector } from './vector-runner.js';

const SCHEMAS = {
  drawing: DRAWING,
  'drawing-1.1': DRAWING_11,
  plane: PLANE,
  'space-time': SPACE_TIME,
  axes: AXES,
};

describe('the scenarios of the vectors', () => {
  it('have names of their own', () => {
    const names = allScenarios.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
  });

  for (const s of allScenarios) {
    it(s.name, () => {
      const name = s.schema ?? 'drawing';
      const v = toVector(s, SCHEMAS[name], name);
      const file = `${RULE_VECTORS}${s.name}.json`;
      const text = `${prettyJson(v)}\n`;
      expect(existsSync(file), file).toBe(true);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(JSON.parse(text));
    });
  }

  it('leave no file of a scenario that is gone', () => {
    const files = new Set(allScenarios.map((s) => `${RULE_VECTORS}${s.name}.json`));
    const stale = readdirSync(RULE_VECTORS)
      .filter((f) => f.endsWith('.json'))
      .map((f) => `${RULE_VECTORS}${f}`)
      .filter((f) => !files.has(f));
    expect(stale).toEqual([]);
  });
});

/** The values of the vectors of values: a name, the value (or the bits of a float64) */
describe('the vectors of keys', () => {
  it('keys.json', () => {
    const file = `${BASE_VECTORS}keys.json`;
    const rows = [0, 1, 2, 60, 61, 62, 3720, 3721, 226980, 226981];
    const v = {
      protocol: 'tsuzuri/1.0',
      rowSuffix: rows.map((i) => [i, rowSuffix(i)]),
      ordered: ['0V', 'V', 'V11', 'V12', 'V1z', 'V221', 'V2zz', 'V3211', 'VV', 'W', 'a', 'z', 'zV'],
    };
    const text = `${prettyJson(v)}\n`;
    expect(readFileSync(file, 'utf8')).toBe(text);
  });
});
