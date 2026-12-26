// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Runs every file of `vectors/` from the file alone, as another implementation does: the rules
 * applied to the batches must give the results, the state and the digest the file holds
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { type Value, valueFromJSON, valueToJSON } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { rowSuffix } from '../src/order-key.js';
import { loadSummary, summarize } from '../src/summary.js';
import { BASE_VECTORS, ruleVectorFiles, vectorSchema } from './scenarios/common.js';
import { runBatches, type Vector } from './vector-runner.js';

const files = ruleVectorFiles();

describe('the vectors of the rules', () => {
  it('are there', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const f of files) {
    it(basename(f), () => {
      const v = valueFromJSON(JSON.parse(readFileSync(f, 'utf8'))) as unknown as Vector;
      const s = vectorSchema(v.schema);
      const run = runBatches(s, v.batches, v.blocks, v.snapshots);
      expect(run.results).toEqual(v.results);
      expect(valueToJSON(run.state as unknown as Value)).toEqual(
        valueToJSON(v.state as unknown as Value),
      );
      expect(run.digest).toBe(v.digest);
      // A snapshot is a summary: the state loaded from it gives the same summary
      expect(summarize(loadSummary(v.state, s))).toEqual(run.state);
    });
  }
});

interface KeyVectors {
  rowSuffix: [number, string][];
  ordered: string[];
}

describe('the vectors of keys', () => {
  const v = JSON.parse(readFileSync(`${BASE_VECTORS}keys.json`, 'utf8')) as KeyVectors;
  it('give the suffixes of rows', () => {
    for (const [i, s] of v.rowSuffix) expect(rowSuffix(i)).toBe(s);
  });
  it('are in the order of their bytes', () => {
    const sorted = [...v.ordered].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(sorted).toEqual(v.ordered);
  });
});
