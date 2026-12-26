// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A batch taken in parts (`receiveInParts`, `readableMessageInParts`), so that a task that takes
 * them lets the page go on: it gives what it gives taken at once
 */

import type { Value, ValueObject } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { Operation, SequencedBatch } from '../src/batch.js';
import {
  compactMessage,
  readableMessage,
  readableMessageInParts,
  WriterTable,
} from '../src/compact.js';
import { recordId } from '../src/ids.js';
import { Replica } from '../src/replica.js';
import { summarize, summaryDigest } from '../src/summary.js';
import { A, B, DRAWING, figure, L1, S, SETTINGS } from './scenarios/common.js';

const ROWS = 3000;
const ids = Array.from({ length: ROWS }, (_, i) => recordId(A, i + 1));

/** The batches of a document of many records */
function documentBatches(): SequencedBatch[] {
  const made: Operation[] = ids.map((id, i) => figure(id, L1, `V${i + 10000}1`));
  return [
    {
      writer: S,
      batchNumber: 1,
      seen: 0,
      serial: 1,
      purpose: 'setup',
      operations: [
        { type: 'create', id: SETTINGS, kind: 'settings', fields: { background: 'white' } },
        {
          type: 'create',
          id: L1,
          kind: 'layer',
          place: { parent: null, key: 'V' },
          fields: { name: 'Layer 1' },
        },
      ],
    },
    { writer: A, batchNumber: 1, seen: 1, serial: 2, purpose: 'edit', operations: made },
  ];
}

const batchOf = (serial: number, operations: Operation[]): SequencedBatch => ({
  writer: A,
  batchNumber: serial,
  seen: serial - 1,
  serial,
  purpose: 'edit',
  operations,
});

/** The parts a batch took, and what it gave */
function run<T>(parts: Generator<void, T, void>): { value: T; parts: number } {
  for (let n = 0; ; n++) {
    const part = parts.next();
    if (part.done) return { value: part.value, parts: n };
  }
}

function replicaOf(batches: readonly SequencedBatch[]): Replica {
  const replica = new Replica({ schema: DRAWING, writer: B });
  for (const b of batches) replica.receive(b);
  return replica;
}

describe('a batch received in parts', () => {
  const edits: [string, Operation[]][] = [
    [
      'a set of each record',
      ids.map((id, i) => ({ type: 'set', id, field: 's.color', value: `c${i}` })),
    ],
    ['a set-many', [{ type: 'setMany', selection: { ids }, field: 's.color', value: 'red' }]],
    ['a delete of each record', ids.map((id) => ({ type: 'delete', id }))],
  ];

  it.each(edits)('gives what it gives at once: %s', (_name, operations) => {
    const batches = documentBatches();
    const at = replicaOf(batches);
    const inParts = replicaOf(batches);
    const batch = batchOf(3, operations);
    const whole = at.receive(batch);
    const { value, parts } = run(inParts.receiveInParts(batch));
    expect(parts).toBeGreaterThan(1);
    expect(value.applied.operations).toEqual(whole.applied.operations);
    expect(value.applied.touched).toEqual(whole.applied.touched);
    expect(inParts.confirmed.serial).toBe(3);
    expect(summaryDigest(summarize(inParts.confirmed))).toBe(
      summaryDigest(summarize(at.confirmed)),
    );
    expect(summaryDigest(summarize(inParts.shown))).toBe(summaryDigest(summarize(at.shown)));
  });

  it('puts nothing of a batch skipped whole', () => {
    const replica = replicaOf(documentBatches());
    const before = summaryDigest(summarize(replica.confirmed));
    const operations: Operation[] = [
      ...ids.map((id): Operation => ({ type: 'set', id, field: 's.color', value: 'red' })),
      { type: 'set', id: recordId(A, ROWS + 1), field: 's.color', value: 'red' },
    ];
    const { value } = run(replica.receiveInParts(batchOf(3, operations)));
    expect(value.applied.skipped?.reason).toBe('missing');
    expect(replica.confirmed.serial).toBe(3);
    const after = summarize(replica.confirmed);
    expect(summaryDigest({ ...after, serial: 2 })).toBe(before);
  });

  it('refuses a serial out of its order', () => {
    const replica = replicaOf(documentBatches());
    expect(() => run(replica.receiveInParts(batchOf(5, [])))).toThrow(/serial/);
  });

  it('takes the batches of its writer at once', () => {
    const replica = new Replica({ schema: DRAWING, writer: A });
    for (const b of documentBatches().slice(0, 1)) replica.receive(b);
    const own = replica.write([figure(ids[0] as string, L1, 'V')]);
    const { parts } = run(replica.receiveInParts({ ...own, serial: 2 }));
    expect(parts).toBe(0);
    expect(replica.waiting).toHaveLength(0);
  });
});

describe('a message made readable in parts', () => {
  it('gives what it gives at once, the writers it adds among them', () => {
    const operations = ids.map(
      (id): Operation => ({ type: 'set', id, field: 's.color', value: 'x' }),
    );
    const message = {
      type: 'batches',
      batches: [
        { ...batchOf(3, operations) },
        { ...batchOf(4, [{ type: 'delete', id: ids[0] as string }]), writer: B },
      ],
    } as unknown as ValueObject;
    const compact = compactMessage(message, new WriterTable());
    const once = new WriterTable();
    const parted = new WriterTable();
    const whole = readableMessage(compact, once);
    const { value, parts } = run(readableMessageInParts(compact, parted));
    expect(parts).toBeGreaterThan(2);
    expect(value).toEqual(whole);
    expect(value).toEqual(message);
    expect(parted.ids).toEqual(once.ids);
  });

  it('reads a message of no batches as at once', () => {
    const message = { type: 'accepted', writer: A, batchNumber: 1, serial: 2 } as ValueObject;
    const compact = compactMessage(message, new WriterTable());
    const { value } = run(readableMessageInParts(compact, new WriterTable()));
    expect(value).toEqual(message);
    expect(value as Value).toEqual(readableMessage(compact, new WriterTable()));
  });
});
