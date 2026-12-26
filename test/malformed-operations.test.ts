// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * What is not an operation, and an operation of a type no one defines, skip their batch and nothing
 * else, for a replica and its history that receive them, whose confirmed state goes on
 */

import { describe, expect, it } from 'vitest';
import type { Batch, Operation, SequencedBatch } from '../src/batch.js';
import { UndoHistory } from '../src/history.js';
import { FIXED_WRITER } from '../src/ids.js';
import { Replica } from '../src/replica.js';
import { A, B, DRAWING, rid } from './scenarios/common.js';

describe('a replica that receives what is not an operation', () => {
  const cases: [string, unknown, string][] = [
    ['null', null, 'invalid'],
    ['a number', 1, 'invalid'],
    ['an object without a type', {}, 'invalid'],
    ['a type no one defines', { type: 'nope' }, 'unsupported'],
  ];

  for (const [name, op, reason] of cases) {
    it(`skips the batch of ${name} and goes on`, () => {
      const replica = new Replica({ schema: DRAWING, writer: B });
      const history = new UndoHistory(replica);
      const serial = replica.confirmed.serial + 1;
      const batch = (n: number, operations: readonly unknown[]) =>
        ({
          writer: A,
          batchNumber: n,
          seen: 0,
          purpose: 'edit',
          operations: operations as Operation[],
          serial: serial + n - 1,
        }) as Batch as SequencedBatch;
      const r = replica.receive(batch(1, [op]));
      history.receive(r);
      expect(r.applied.skipped).toEqual({ reason, operation: 0 });
      expect(replica.confirmed.serial).toBe(serial);
      // After an operation that is one, the batch is skipped whole all the same
      const id = rid(A, 1);
      const create = { type: 'create', id, kind: 'layer', place: { parent: null, key: 'V' } };
      const after = replica.receive(batch(2, [create, op]));
      history.receive(after);
      expect(after.applied.skipped).toEqual({ reason, operation: 1 });
      expect(replica.confirmed.getRecord(id)).toBeUndefined();
      const good = replica.receive(batch(3, [create]));
      history.receive(good);
      expect(good.applied.skipped).toBeUndefined();
      expect(replica.confirmed.getRecord(id)).toBeDefined();
    });
  }
});

describe('the writer id a replica writes under', () => {
  it('is one that writes, for a new replica and for a change', () => {
    for (const writer of [FIXED_WRITER, 'nope', '']) {
      expect(() => new Replica({ schema: DRAWING, writer })).toThrow(/not a writer id/);
      const replica = new Replica({ schema: DRAWING, writer: B });
      expect(() => replica.changeWriter(writer)).toThrow(/not a new writer id/);
    }
  });
});
