// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { recordId } from '../src/ids.js';
import type { RecordRun } from '../src/record-sets.js';
import { RunCover } from '../src/run-table.js';

const WRITERS = ['1AAAAAAAAAAAA', '1BBBBBBBBBBBB'] as const;

describe('RunCover', () => {
  it('tells what its runs hold, as a look at each of them does, while they are taken out', () => {
    let n = 1;
    const below = (max: number) => {
      n = Math.imul(n ^ (n >>> 15), 0x2c1b3c6d) + 0x6d2b79f5;
      return (n >>> 8) % max;
    };
    const run = (): RecordRun => ({
      writer: WRITERS[below(2)] as string,
      first: below(30),
      count: 1 + below(8),
    });
    let shared = 0;
    for (let round = 0; round < 200; round++) {
      const runs = Array.from({ length: below(7) }, run);
      const cover = new RunCover(runs);
      for (;;) {
        for (const writer of WRITERS) {
          for (let i = 0; i < 40; i++) {
            const held = runs.some(
              (r) => r.writer === writer && i >= r.first && i < r.first + r.count,
            );
            expect(cover.has(recordId(writer, i))).toBe(held);
          }
        }
        const x = run();
        const meets = runs.some(
          (r) =>
            r.writer === x.writer && r.first < x.first + x.count && x.first < r.first + r.count,
        );
        if (meets) shared++;
        expect(cover.overlaps(x)).toBe(meets);
        const out = runs.pop();
        if (!out) break;
        cover.delete(out);
      }
    }
    expect(shared).toBeGreaterThan(50);
  });
});
