// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A move of a document to a new major version of its schema (`migrate`, the protocol, section
 * 7.4): one batch of a server that names a snapshot changed to the new major version. Applied, it
 * puts the state of the snapshot in the place of the state and keeps the last writes the snapshot
 * holds; it is not put back by an undo; a replica of the major version before applies no batch
 * from it on, and the waiting batches of a replica closed with `schema` are kept for its writer
 */

import { type Value, valueToJSON } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { applyBatch } from '../src/apply.js';
import type { Operation, SequencedBatch } from '../src/batch.js';
import { compactOperations, readableOperations, WriterTable } from '../src/compact.js';
import { TsuzuriError } from '../src/errors.js';
import { UndoHistory } from '../src/history.js';
import { Replica } from '../src/replica.js';
import { checkSchema, type Schema } from '../src/schema.js';
import { MemoryRulesState } from '../src/store.js';
import { type RecordSummary, type Summary, summarize } from '../src/summary.js';
import { A, B, DRAWING, L1, rid, S } from './scenarios/common.js';

/** The example product at its next major version: the same kinds, read as 2.0 */
const DRAWING_2: Schema = checkSchema({ ...DRAWING, version: '2.0' });

const MIGRATE: Operation = {
  type: 'migrate',
  snapshot: 'v2',
  schema: { name: DRAWING.name, version: '2.0' },
};

/** The batches before the migrate: a layer, a figure deleted by A, another figure */
const BEFORE: SequencedBatch[] = [
  {
    serial: 1,
    writer: S,
    batchNumber: 1,
    seen: 0,
    purpose: 'setup',
    operations: [
      {
        type: 'create',
        id: L1,
        kind: 'layer',
        place: { parent: null, key: 'V' },
        fields: { name: 'Layer 1' },
      },
    ],
  },
  {
    serial: 2,
    writer: A,
    batchNumber: 1,
    seen: 1,
    purpose: 'edit',
    operations: [
      {
        type: 'create',
        id: rid(A, 1),
        kind: 'figure',
        place: { parent: L1, key: 'V' },
        fields: { 'p.n': 1 },
      },
      {
        type: 'create',
        id: rid(A, 2),
        kind: 'figure',
        place: { parent: L1, key: 'W' },
        fields: { 'p.n': 2 },
      },
    ],
  },
  {
    serial: 3,
    writer: A,
    batchNumber: 2,
    seen: 2,
    purpose: 'edit',
    operations: [{ type: 'delete', id: rid(A, 1) }],
  },
];

/** The state at the serial before the migrate, and the snapshot of it changed to 2.0 */
function prepared() {
  const state = new MemoryRulesState();
  for (const b of BEFORE) applyBatch(state, b, { schema: DRAWING });
  const before = summarize(state);
  // The product changes the records to the new major version: `p.n` is now `p.number`, and the
  // second figure is not kept
  const records = before.records
    .filter((r) => r.id !== rid(A, 2))
    .map((r): RecordSummary => {
      if (r.kind !== 'figure') return r;
      const { 'p.n': n, ...fields } = r.fields as Record<string, Value>;
      const { 'p.n': w, ...writes } = r.writes ?? {};
      return {
        ...r,
        fields: { ...fields, 'p.number': n as Value },
        ...(w !== undefined && { writes: { ...writes, 'p.number': w } }),
      };
    });
  const snapshot: Summary = { ...before, records };
  return { state, snapshot };
}

const migrateBatch = (
  serial: number,
  ops: Operation[] = [MIGRATE],
  writer = S,
): SequencedBatch => ({
  serial,
  writer,
  batchNumber: serial,
  seen: serial - 1,
  purpose: 'migrate',
  operations: ops,
});

describe('a migrate', () => {
  it('puts the state of its snapshot in the place of the state, with its last writes', () => {
    const { state, snapshot } = prepared();
    const deletedBy = state.getRecord(rid(A, 1))?.writes.get('$deleted');
    const r = applyBatch(state, migrateBatch(4), {
      schema: DRAWING_2,
      snapshots: { getSnapshot: (name) => (name === 'v2' ? snapshot : undefined) },
    });
    expect(r.operations).toEqual([{ status: 'applied' }]);
    const figure = state.getRecord(rid(A, 1));
    expect(figure?.fields.get('p.number')).toBe(1);
    expect(figure?.fields.has('p.n')).toBe(false);
    // The record the snapshot does not hold is no longer in the state
    expect(state.getRecord(rid(A, 2))).toBeUndefined();
    // Every target keeps the last write the snapshot holds: the migrate is the last write of nothing
    expect(figure?.writes.get('$deleted')).toEqual(deletedBy);
    expect(figure?.base).toBeNull();
    // So a condition written before it holds as it did
    const restored = applyBatch(
      state,
      {
        serial: 5,
        writer: A,
        batchNumber: 3,
        seen: 3,
        purpose: 'undo',
        operations: [
          {
            type: 'restore',
            id: rid(A, 1),
            condition: { revision: { writer: A, batchNumber: 2 } },
          },
        ],
      },
      { schema: DRAWING_2 },
    );
    expect(restored.operations).toEqual([{ status: 'applied' }]);
  });

  it('is of a writer of a server, and names a snapshot and a schema of its form', () => {
    const bad: [Operation, string][] = [
      [MIGRATE, A],
      [{ type: 'migrate', schema: { name: DRAWING.name, version: '2.0' } } as never, S],
      [{ type: 'migrate', snapshot: 'v2' } as never, S],
      [{ ...MIGRATE, schema: { name: DRAWING.name, version: '2' } } as never, S],
      [{ ...MIGRATE, schema: { name: DRAWING.name, version: '2.0', more: 1 } } as never, S],
    ];
    for (const [op, writer] of bad) {
      const { state, snapshot } = prepared();
      const r = applyBatch(state, migrateBatch(4, [op], writer), {
        schema: DRAWING_2,
        snapshots: { getSnapshot: () => snapshot },
      });
      expect(r.skipped?.reason, JSON.stringify(op)).toBe('invalid');
    }
  });

  it('is written in the compact form with the members of its schema named', () => {
    const table = new WriterTable();
    const compact = compactOperations([MIGRATE] as unknown as Value, table);
    expect(valueToJSON(compact)).toEqual([
      { '0': 'migrate', '26': 'v2', '38': { '39': DRAWING.name, '40': '2.0' } },
    ]);
    expect(readableOperations(compact, new WriterTable())).toEqual([MIGRATE]);
  });

  it('is not put back by an undo, and what came before it is not undone after it', () => {
    const { snapshot } = prepared();
    const replica = new Replica({
      schema: DRAWING_2,
      writer: B,
      snapshots: { getSnapshot: () => snapshot },
    });
    const history = new UndoHistory(replica);
    for (const b of BEFORE) history.receive(replica.receive(b));
    history.edit([{ type: 'set', id: rid(A, 2), field: 'p.n', value: 5 }]);
    replica.takeOutgoing();
    history.receive(replica.accept(1, 4).received as never);
    expect(history.canUndo).toBe(true);
    history.receive(replica.receive(migrateBatch(5)));
    expect(history.canUndo).toBe(false);
  });
});

describe('a replica', () => {
  it('of the major version before applies no batch from the migrate on', () => {
    const { snapshot } = prepared();
    const replica = new Replica({
      schema: DRAWING,
      writer: B,
      snapshots: { getSnapshot: () => snapshot },
    });
    for (const b of BEFORE) replica.receive(b);
    const before = summarize(replica.confirmed);
    const thrown = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return e instanceof TsuzuriError ? e.code : e;
      }
      return null;
    };
    expect(thrown(() => replica.receive(migrateBatch(4)))).toBe('schema');
    expect(summarize(replica.confirmed)).toEqual(before);
    expect(thrown(() => replica.receive(migrateBatch(5, [])))).toBe('schema');
  });

  it('of the new major version applies the migrate', () => {
    const { snapshot } = prepared();
    const replica = new Replica({
      schema: DRAWING_2,
      writer: B,
      snapshots: { getSnapshot: () => snapshot },
    });
    for (const b of BEFORE) replica.receive(b);
    replica.receive(migrateBatch(4));
    expect(replica.confirmed.getRecord(rid(A, 1))?.fields.get('p.number')).toBe(1);
  });

  it('closed with schema keeps its waiting batches for its writer', () => {
    const replica = new Replica({ schema: DRAWING, writer: B });
    for (const b of BEFORE) replica.receive(b);
    replica.write([{ type: 'set', id: rid(A, 2), field: 'p.n', value: 7 }]);
    replica.write([{ type: 'set', id: rid(A, 2), field: 'p.n', value: 8 }]);
    expect(replica.shown.getRecord(rid(A, 2))?.fields.get('p.n')).toBe(8);
    const kept = replica.close('schema');
    expect(kept.map((f) => [f.batch.batchNumber, f.reason])).toEqual([
      [1, 'schema'],
      [2, 'schema'],
    ]);
    expect(replica.failed).toEqual(kept);
    expect(replica.waiting).toEqual([]);
    expect(replica.shown.getRecord(rid(A, 2))?.fields.get('p.n')).toBe(2);
    expect(() => replica.receive(migrateBatch(4, []))).toThrow(TsuzuriError);
  });
});

describe('the extensions of a schema', () => {
  it('are checked for their form', () => {
    for (const extensions of [[], { marks: '1' }, { marks: -1 }, { '': 1 }]) {
      expect(() => checkSchema({ ...DRAWING, extensions } as unknown as Schema)).toThrow(
        TsuzuriError,
      );
    }
    expect(checkSchema({ ...DRAWING, extensions: { marks: 1 } })).toBeTruthy();
  });
});
