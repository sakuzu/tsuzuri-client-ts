// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The entry of the authors of extensions (`@sakuzu/tsuzuri-client/rules`): what the rules of an
 * extension decide in the applying of a batch, each at its step of an operation, with a small
 * extension of the tests. Rules that decide as the protocol says give every vector of the rules
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { type Value, valueFromJSON, valueToJSON } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { type Applied, applyBatch } from '../src/apply.js';
import type { Operation, SequencedBatch } from '../src/batch.js';
import {
  type AddedOperation,
  applyBatchWithRules,
  type BatchRules,
  type OperationContext,
} from '../src/rules.js';
import { MemoryRulesState, type RulesState } from '../src/store.js';
import { type Summary, summarize, summaryDigest } from '../src/summary.js';
import {
  A,
  B,
  DRAWING,
  eid,
  figure,
  L1,
  rec,
  rid,
  ruleVectorFiles,
  S,
  Seq,
  square,
  vectorSchema,
} from './scenarios/common.js';
import { blockRowsOf } from './support/block-rows.js';
import { resultJson, type Vector } from './vector-runner.js';

/** Rules that decide every step as the protocol says */
const NEUTRAL: BatchRules = {
  operations: new Map(),
  settled: () => undefined,
  afterChecks: () => undefined,
  writes: () => true,
  points: (_i, _id, _f, _axes, points) => points,
  unchanged: () => {},
  replace: { instead: () => undefined, after: () => {} },
  skipAlone: false,
};

function run(
  batches: readonly SequencedBatch[],
  rules: (b: SequencedBatch) => BatchRules | undefined,
  state: RulesState = new MemoryRulesState(),
): { applied: Applied[]; summary: Summary } {
  const env = { schema: DRAWING };
  const applied = batches.map((b) => {
    const r = rules(b);
    return r ? applyBatchWithRules(state, b, env, r) : applyBatch(state, b, env);
  });
  return { applied, summary: summarize(state) };
}

/** A layer with a figure X of a square at 0, 0 written by A, and a batch of B after it */
function setup(): { seq: Seq; X: string } {
  const seq = new Seq().setup();
  const X = rid(A, 1);
  seq.add(A, 1, [figure(X, L1, 'V', { geometry: square(), name: 'x' })]);
  return { seq, X };
}

describe('rules that decide as the protocol says', () => {
  const files = ruleVectorFiles();
  for (const f of files) {
    it(`give the vector ${basename(f)}`, () => {
      const v = valueFromJSON(JSON.parse(readFileSync(f, 'utf8'))) as unknown as Vector;
      const schema = vectorSchema(v.schema);
      const env = {
        schema,
        blocks: { getRows: (name: string) => blockRowsOf(v.blocks?.[name]) },
        snapshots: { getSnapshot: (name: string) => v.snapshots?.[name] },
      };
      const store = new MemoryRulesState();
      const results = v.batches.map((b) => resultJson(applyBatchWithRules(store, b, env, NEUTRAL)));
      const state = summarize(store);
      expect(results).toEqual(v.results);
      expect(valueToJSON(state as unknown as Value)).toEqual(
        valueToJSON(v.state as unknown as Value),
      );
      expect(summaryDigest(state)).toBe(v.digest);
    });
  }
});

describe('an operation an extension adds', () => {
  /** `rename`: sets the name of a record to its member `to`, or stops as its member `stop` says */
  const RENAME: AddedOperation = {
    apply: (op, context: OperationContext) => {
      if (typeof op.stop === 'string') return { skip: op.stop as 'invalid' };
      if (op.stop === true) return { alone: 'missing' };
      const w = context.writeWhole(op.id as string);
      w.fields.set('name', op.to as Value);
      return { status: 'applied' };
    },
  };
  const rules: BatchRules = { operations: new Map([['rename', RENAME]]) };

  it('is applied with the rules of the extension, and unsupported without them', () => {
    const { seq, X } = setup();
    seq.add(B, 2, [{ type: 'rename', id: X, to: 'y' } as unknown as Operation]);
    const withRules = run(seq.batches, () => rules);
    expect(withRules.applied[2]?.operations).toEqual([{ status: 'applied' }]);
    expect(rec(withRules.summary, X).fields.name).toBe('y');
    expect(withRules.applied[2]?.touched.has(X)).toBe(true);
    const without = run(seq.batches, () => undefined);
    expect(without.applied[2]?.skipped).toEqual({ reason: 'unsupported', operation: 0 });
  });

  it('skips its batch whole, or itself alone, as it says', () => {
    const { seq, X } = setup();
    seq.add(B, 2, [{ type: 'rename', id: X, to: 'y', stop: 'invalid' } as unknown as Operation]);
    seq.add(B, 3, [
      { type: 'rename', id: X, to: 'z', stop: true } as unknown as Operation,
      { type: 'set', id: X, field: 'name', value: 'w' },
    ]);
    const r = run(seq.batches, () => rules);
    expect(r.applied[2]?.skipped).toEqual({ reason: 'invalid', operation: 0 });
    expect(r.applied[3]?.operations).toEqual([{ status: 'missing' }, { status: 'applied' }]);
    expect(rec(r.summary, X).fields.name).toBe('w');
  });

  it('may carry no condition', () => {
    const { seq, X } = setup();
    seq.add(B, 2, [
      {
        type: 'rename',
        id: X,
        to: 'y',
        condition: { revision: { writer: A, batchNumber: 1 } },
      } as unknown as Operation,
    ]);
    expect(run(seq.batches, () => rules).applied[2]?.skipped).toEqual({
      reason: 'invalid',
      operation: 0,
    });
  });

  it('is left out by its id when the batch is applied again to other records only', () => {
    const { seq, X } = setup();
    const Y = rid(A, 2);
    seq.add(A, 1, [figure(Y, L1, 'W', { geometry: square(20), name: 'y' })]);
    const b = seq.add(B, 3, [{ type: 'rename', id: X, to: 'z' } as unknown as Operation]);
    const state = new MemoryRulesState();
    run(seq.batches.slice(0, 3), () => undefined, state);
    const only = { runs: [{ writer: A, first: 2, count: 1 }], opaque: [] };
    const seen: OperationContext[] = [];
    const selecting: AddedOperation = {
      selects: true,
      apply: (_op, context) => {
        seen.push(context);
        return { status: 'applied' };
      },
    };
    const env = { schema: DRAWING };
    const a = applyBatchWithRules(state, b, env, { ...rules, only });
    expect(a.operations).toEqual([{ status: 'applied' }]);
    expect(rec(summarize(state), X).fields.name).toBe('x');
    // An operation that names its records by selections is given the records instead
    const c = { ...b, serial: 5, batchNumber: 4 };
    applyBatchWithRules(state, { ...c, serial: state.serial + 1 }, env, {
      operations: new Map([['rename', selecting]]),
      only,
    });
    expect(seen.map((x) => x.only)).toEqual([only]);
  });
});

describe('the steps of an operation an extension decides', () => {
  it('decide a status before the checks: the operation is neither checked nor applied', () => {
    const { seq, X } = setup();
    // A set of a field no kind holds would skip the batch (`invalid`) if it were checked
    seq.add(B, 2, [
      { type: 'set', id: X, field: 'name', value: 3 },
      { type: 'set', id: X, field: 'name', value: 'y' },
      { type: 'setMany', selection: { ids: [X] }, field: 'p.a', value: 1 },
    ]);
    const steps: string[] = [];
    const r = run(seq.batches, (b) =>
      b.serial === 3
        ? {
            settled: (i) => {
              steps.push(`settled ${i}`);
              return i === 0 ? 'tombstoned' : undefined;
            },
            afterChecks: (i) => {
              steps.push(`afterChecks ${i}`);
              return undefined;
            },
          }
        : undefined,
    );
    expect(r.applied[2]?.operations).toEqual([
      { status: 'tombstoned' },
      { status: 'applied' },
      { status: 'applied' },
    ]);
    // A setMany is asked as any operation, with the rules of an extension
    expect(steps).toEqual([
      'settled 0',
      'settled 1',
      'afterChecks 1',
      'settled 2',
      'afterChecks 2',
    ]);
    expect(rec(r.summary, X).fields.name).toBe('y');
  });

  it('decide a status after the checks: a check that fails comes first', () => {
    const { seq, X } = setup();
    seq.add(B, 2, [{ type: 'set', id: X, field: 'name', value: 'y' }]);
    seq.add(B, 3, [{ type: 'set', id: X, field: 'name', value: 3 }]);
    const r = run(seq.batches, (b) =>
      b.serial >= 3 ? { afterChecks: () => 'conditionFailed' } : undefined,
    );
    expect(r.applied[2]?.operations).toEqual([{ status: 'conditionFailed' }]);
    expect(r.applied[3]?.skipped).toEqual({ reason: 'invalid', operation: 0 });
    expect(rec(r.summary, X).fields.name).toBe('x');
  });

  it('call the step after the checks for the writes of values and points only', () => {
    const { seq, X } = setup();
    const E = (n: number) => eid(A, 1, n);
    seq.add(B, 2, [
      { type: 'set', id: X, field: 'name', value: 'y' },
      { type: 'setMany', selection: { ids: [X] }, field: 'p.a', value: 1 },
      { type: 'vertexMove', id: X, field: 'geometry', element: E(2), at: [1, 1] },
      { type: 'place', id: X, parent: L1, key: 'W' },
      { type: 'delete', id: X },
    ]);
    const asked: number[] = [];
    run(seq.batches, (b) =>
      b.serial === 3
        ? {
            afterChecks: (i) => {
              asked.push(i);
              return undefined;
            },
          }
        : undefined,
    );
    expect(asked).toEqual([0, 1, 2]);
  });

  it('decide whether a write of a field of a record takes effect, before its points', () => {
    const { seq, X } = setup();
    const Y = rid(A, 2);
    seq.add(A, 1, [figure(Y, L1, 'W', { geometry: square(20), name: 'y' })]);
    seq.add(B, 3, [
      { type: 'set', id: X, field: 'name', value: 'x2' },
      { type: 'setMany', selection: { ids: [X, Y] }, field: 'p.a', value: 1 },
      { type: 'set', id: Y, field: 'geometry', value: square(5) },
    ]);
    const steps: string[] = [];
    const r = run(seq.batches, (b) =>
      b.serial === 4
        ? {
            writes: (i, id, field) => {
              steps.push(`writes ${i} ${id === X ? 'X' : 'Y'} ${field}`);
              return !(i === 1 && id === X) && i !== 0;
            },
            points: (i, _id, _f, _axes, points) => {
              steps.push(`points ${i}`);
              return points;
            },
          }
        : undefined,
    );
    expect(r.applied[3]?.operations).toEqual([
      { status: 'applied' },
      { status: 'applied' },
      { status: 'applied' },
    ]);
    expect(steps).toEqual([
      'writes 0 X name',
      'writes 1 X p.a',
      'writes 1 Y p.a',
      'writes 2 Y geometry',
      'points 2',
    ]);
    expect(rec(r.summary, X).fields.name).toBe('x');
    expect(rec(r.summary, X).fields['p.a']).toBeUndefined();
    expect(rec(r.summary, Y).fields['p.a']).toBe(1);
  });

  it('give the points a write puts, of the structure of those written', () => {
    const { seq, X } = setup();
    const E = (n: number) => eid(A, 1, n);
    seq.add(B, 2, [
      { type: 'vertexMove', id: X, field: 'geometry', element: E(2), at: [1, 1] },
      { type: 'set', id: X, field: 'geometry', value: square(5) },
    ]);
    const moved = (v: Value): Value =>
      Array.isArray(v) && typeof v[0] === 'number'
        ? [(v[0] as number) + 100, v[1] as number]
        : (v as readonly Value[]).map(moved);
    const r = run(seq.batches, (b) =>
      b.serial === 3 ? { points: (_i, _id, _f, _a, p) => moved(p) } : undefined,
    );
    const g = rec(r.summary, X).fields.geometry as { coordinates: number[][][] };
    expect(g.coordinates[0]?.[0]).toEqual([105, 0]);
    const state = new MemoryRulesState();
    run(seq.batches.slice(0, 2), () => undefined, state);
    expect(() =>
      applyBatchWithRules(
        state,
        seq.batches[2] as SequencedBatch,
        { schema: DRAWING },
        {
          points: () => [1, 2, 3],
        },
      ),
    ).toThrow('the point given is not of the numbers of the point written');
  });

  it('tell the records of a setMany that held the value', () => {
    const { seq, X } = setup();
    const Y = rid(A, 2);
    seq.add(A, 1, [figure(Y, L1, 'W', { geometry: square(20), name: 'y', 'p.a': 1 })]);
    seq.add(B, 3, [{ type: 'setMany', selection: { ids: [X, Y] }, field: 'p.a', value: 1 }]);
    const told: string[] = [];
    run(seq.batches, (b) =>
      b.serial === 4 ? { unchanged: (_i, id) => told.push(id) } : undefined,
    );
    expect(told).toEqual([Y]);
  });

  it('skip an operation alone when a check fails, the batch going on', () => {
    const { seq, X } = setup();
    seq.add(B, 2, [
      { type: 'set', id: X, field: 'name', value: 3 },
      { type: 'set', id: X, field: 'name', value: 'y' },
    ]);
    const r = run(seq.batches, (b) => (b.serial === 3 ? { skipAlone: true } : undefined));
    expect(r.applied[2]?.operations).toEqual([{ status: 'invalid' }, { status: 'applied' }]);
    expect(rec(r.summary, X).fields.name).toBe('y');
  });

  it('give what a replace puts back, and are told what it put', () => {
    const { seq, X } = setup();
    const at = new MemoryRulesState();
    run(seq.batches, () => undefined, at);
    const v1 = summarize(at);
    seq.add(B, 2, [{ type: 'set', id: X, field: 'name', value: 'changed' }]);
    const r = seq.add(S, 3, [{ type: 'replace', snapshot: 'v1' }]);
    const env = { schema: DRAWING, snapshots: { getSnapshot: () => v1 } };
    const told: number[] = [];
    const a = new MemoryRulesState();
    for (const b of seq.batches.slice(0, 3)) applyBatch(a, b, env);
    const applied = applyBatchWithRules(a, r, env, {
      replace: { instead: () => undefined, after: (i) => told.push(i) },
    });
    expect(applied.operations).toEqual([{ status: 'applied' }]);
    expect(told).toEqual([0]);
    expect(rec(summarize(a), X).fields.name).toBe('x');
    // What the extension puts back takes the place of the snapshot
    const other = new MemoryRulesState();
    for (const b of seq.batches.slice(0, 3)) applyBatch(other, b, env);
    const kept = a.getRecord(X) as NonNullable<ReturnType<MemoryRulesState['getRecord']>>;
    applyBatchWithRules(other, r, env, {
      replace: {
        instead: () => ({ records: new Map([[X, kept]]), blocks: new Map() }),
        after: () => {
          throw new Error('not told when the extension gives what is put back');
        },
      },
    });
    expect(other.getRecord(X)).toBe(kept);
  });
});
