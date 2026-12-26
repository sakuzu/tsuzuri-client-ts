// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The digest of a batch (the protocol, section 6.1): the cases of `vectors/batch-digests.json` give
 * a batch as its writer sends it, the canonical bytes the digest is taken of and the digest. The
 * claimed time is not taken, so a resend with another time is the same batch
 */

import { readFileSync } from 'node:fs';
import { encodeCanonicalValue, type Value, valueFromJSON } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { type Batch, batchDigest } from '../src/batch.js';
import { toHex } from '../src/util.js';
import { BASE_VECTORS } from './scenarios/common.js';

interface DigestCase {
  readonly name: string;
  readonly batch: Batch & { readonly time?: number };
  readonly digested: string;
  readonly digest: string;
}

const FILE = JSON.parse(readFileSync(`${BASE_VECTORS}batch-digests.json`, 'utf8')) as {
  readonly protocol: string;
  readonly cases: readonly unknown[];
};
const CASES = FILE.cases.map((c) => valueFromJSON(c as never) as unknown as DigestCase);

describe('the digest of a batch', () => {
  it('has cases', () => {
    expect(CASES.length).toBeGreaterThan(0);
  });

  for (const c of CASES) {
    it(c.name, () => {
      // The bytes digested: the members but `time`, in the readable form
      const { time: _time, ...members } = c.batch as unknown as Record<string, Value>;
      expect(toHex(encodeCanonicalValue(members as Value))).toBe(c.digested);
      expect(toHex(batchDigest(c.batch))).toBe(c.digest);
      // Another claimed time is the same batch
      const later = { ...c.batch, time: (c.batch.time ?? 0) + 1 } as Batch;
      expect(toHex(batchDigest(later))).toBe(c.digest);
    });
  }
});
