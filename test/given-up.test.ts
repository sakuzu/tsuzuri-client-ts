// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The records whose values an extension gave up (the protocol, section 22): an operation of a small
 * extension of the tests, `sweep`, gives up everything that is not live and keeps the ids, and every
 * operation of the protocol that names one is answered as one on something that is not live
 */

import { describe, expect, it } from 'vitest';
import type { Applied } from '../src/apply.js';
import type { Operation, Selection, SequencedBatch } from '../src/batch.js';
import { GivenUpIds } from '../src/given-up.js';
import { elementId, rowIdsOf } from '../src/ids.js';
import { Replica, type ReplicaOptions } from '../src/replica.js';
import {
  type AddedOperation,
  applyBatchWithRules,
  type BatchRules,
  EMPTY_SET,
  hasId,
  hiddenRecords,
  idsOf,
  OverlayRulesState,
  RecordingState,
  type RecordSet,
  rowRunOf,
  setOf,
  setOfIds,
  useReplicaRules,
} from '../src/rules.js';
import { isLive, MemoryRulesState, type RulesState } from '../src/store.js';
import { summarize } from '../src/summary.js';
import { A, B, C, DRAWING, figure, L1, rid, S, Seq, square } from './scenarios/common.js';
import { protocolRules } from './support/replica-rules.js';

const SWEEP = { type: 'sweep' } as unknown as Operation;

/** Gives up every record that is not live, and the attaches none of whose rows is one any more */
const sweep: AddedOperation = {
  apply(_op, { state, batch, giveUp }) {
    const records = hiddenRecords(state);
    const blocks = [...state.listBlockNames()].filter((name) => {
      const b = state.getBlock(name);
      if (!b) return false;
      const rows = rowIdsOf(b.writer, b.first, b.count);
      return rows.every((id) => hasId(records, id) || !state.getRecord(id));
    });
    const { serial } = batch as SequencedBatch;
    giveUp(
      {
        ids: (state.givenUp?.ids ?? GivenUpIds.NONE)
          .put(serial, records)
          .put(serial, setOfIds(blocks)),
      },
      records,
      blocks,
    );
    return { status: 'applied' };
  },
};

const RULES: BatchRules = { operations: new Map([['sweep', sweep]]) };

const ENV = {
  schema: DRAWING,
  blocks: { getRows: () => ({ count: 4, getRow: (i: number) => ({ 'p.n': i }) }) },
};

const L2 = rid(B, 1);
/** A figure deleted, one under a deleted layer, and one that is live */
const [GONE, UNDER, LIVE] = [rid(B, 2), rid(B, 3), rid(B, 4)];
/** The attach of two rows, detached, and that of two rows of which the second is deleted */
const [OUT, HALF] = [rid(A, 1), rid(A, 11)];

const attach = (first: number, parent: string | null = L1): Operation => ({
  type: 'attach',
  block: 'blk',
  kind: 'figure',
  writer: A,
  first,
  count: 2,
  parent,
  key: 'k',
});

/** The document before the sweep, with the sweep at serial 7 */
function swept(state: RulesState = new MemoryRulesState()): {
  seq: Seq;
  state: RulesState;
  applied: Applied;
  before: ReturnType<typeof summarize>;
} {
  const seq = new Seq().setup();
  seq.add(B, 1, [
    { type: 'create', id: L2, kind: 'layer', place: { parent: null, key: 'W' } },
    figure(GONE, L1, 'V', { geometry: square(), 'p.n': 1 }),
    figure(UNDER, L2, 'V', { 'p.n': 2 }),
    figure(LIVE, L1, 'W', { 'p.n': 3 }),
  ]);
  seq.add(A, 2, [attach(1)]);
  seq.add(A, 3, [attach(11)]);
  seq.add(B, 4, [
    { type: 'delete', id: GONE },
    { type: 'delete', id: L2 },
    { type: 'delete', id: rid(A, 12) },
  ]);
  seq.add(A, 5, [{ type: 'detach', attach: OUT }]);
  for (const b of seq.batches) applyBatchWithRules(state, b, ENV, RULES);
  const before = summarize(state);
  const applied = applyBatchWithRules(state, seq.add(S, 0, [SWEEP]), ENV, RULES);
  return { seq, state, applied, before };
}

/** The records that are live, as a summary has them */
const live = (s: ReturnType<typeof summarize>) => s.records.filter((r) => r.live);

describe('the ids of what was given up', () => {
  const run = (first: number, count: number) => setOf([{ writer: A, first, count }]);

  it('are each at one serial, found and taken away by runs', () => {
    const one = GivenUpIds.NONE.put(5, run(1, 10)).put(3, setOfIds(['some-id', rid(B, 1)]));
    expect(one.groups.map((g) => g.serial)).toEqual([3, 5]);
    expect([rid(A, 1), rid(A, 10), 'some-id', rid(A, 11)].map((id) => one.serialOf(id))).toEqual([
      5,
      5,
      3,
      undefined,
    ]);
    expect([one.overlaps(A, 10, 5), one.overlaps(A, 11, 5), one.overlaps(B, 1, 1)]).toEqual([
      true,
      false,
      true,
    ]);
    // An id given again moves to the serial given last
    const two = one.put(8, run(4, 1));
    expect(two.groups.map((g) => [g.serial, g.records.runs.length])).toEqual([
      [3, 1],
      [5, 2],
      [8, 1],
    ]);
    expect(one.serialOf(rid(A, 4))).toBe(5);
    expect(two.delete(run(4, 1)).groups.map((g) => g.serial)).toEqual([3, 5]);
    expect(two.deleteUpTo(5, run(1, 1)).groups).toEqual([
      { serial: 5, records: run(1, 1) },
      { serial: 8, records: run(4, 1) },
    ]);
    expect(two.delete(run(20, 5))).toBe(two);
    expect(two.put(9, EMPTY_SET)).toBe(two);
  });

  it('are found among many runs without reading each of them', () => {
    let read = 0;
    const { runs } = setOf(
      Array.from({ length: 10_000 }, (_, i) => ({ writer: B, first: 3 * i + 1, count: 2 })),
    );
    const counted = new Proxy(runs, {
      get(list, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) read++;
        return Reflect.get(list, key, receiver);
      },
    });
    const ids = new GivenUpIds([{ serial: 5, records: { runs: counted, opaque: [] } }]);
    const state = new MemoryRulesState();
    state.givenUp = { ids };
    const overlaps: [string, number, number, boolean][] = [
      [B, 1, 1, true],
      [B, 3, 1, false],
      [B, 3, 2, true],
      [B, 15_000, 1, false],
      [B, 14_999, 100, true],
      [B, 29_999, 1, true],
      [B, 30_000, 9, false],
      [B, 2, 0, false],
      [A, 1, 99_999, false],
      [C, 1, 99_999, false],
    ];
    for (const [writer, first, count, found] of overlaps) {
      expect([writer, first, count, ids.overlaps(writer, first, count)]).toEqual([
        writer,
        first,
        count,
        found,
      ]);
    }
    // The rows of an attach given up, whose name is the first of the run of 13,000 and 13,001
    const name = rid(B, 13_000);
    expect(rowRunOf(state, name, 0, 2)).toEqual({ writer: B, first: 13_000, count: 2 });
    expect(rowRunOf(state, name, 1, 1)).toEqual({ writer: B, first: 13_001, count: 1 });
    expect(rowRunOf(state, name, 1, 2)).toBeUndefined();
    expect(rowRunOf(state, name, 2, 1)).toBeUndefined();
    expect(read).toBeLessThan(20 * (overlaps.length + 4));
  });
});

describe('records given up', () => {
  it('leave the state with the attaches none of whose rows is a record, and what is live stays', () => {
    const { state, applied, before } = swept();
    expect(applied.operations).toEqual([{ status: 'applied' }]);
    const ids = [L2, GONE, UNDER, rid(A, 1), rid(A, 2), rid(A, 12)];
    expect([...idsOf(applied.gaveUp?.records as RecordSet)].sort()).toEqual([...ids].sort());
    expect(applied.gaveUp?.blocks).toEqual([OUT]);
    expect([applied.touched.size, applied.blocks.size]).toEqual([0, 0]);
    for (const id of ids) {
      expect(state.getRecord(id)).toBeUndefined();
      expect(state.givenUp?.ids.serialOf(id)).toBe(7);
    }
    expect(state.getBlock(OUT)).toBeUndefined();
    expect(state.getBlock(HALF)?.attached).toBe(true);
    const after = summarize(state);
    expect(live(after)).toEqual(live(before));
    expect(after.records.every((r) => r.live)).toBe(true);
  });

  it('are the same in a state over another, which the state underneath does not see', () => {
    const under = new MemoryRulesState();
    const over = new OverlayRulesState(under, { serial: 0 });
    const { state } = swept(over);
    expect(under.givenUp).toBeUndefined();
    expect(over.holdsGivenUp).toBe(true);
    expect(summarize(state)).toEqual(summarize(swept().state));
    over.clear();
    expect(over.givenUp).toBeUndefined();
  });

  it('are taken away at once by a state that can', () => {
    const taken: RecordSet[] = [];
    class TakingState extends MemoryRulesState {
      takeRecords(records: RecordSet): void {
        taken.push(records);
        for (const id of idsOf(records)) this.putRecord(id, undefined);
      }
    }
    const { state, applied } = swept(new TakingState());
    expect(taken).toEqual([applied.gaveUp?.records]);
    expect(summarize(state)).toEqual(summarize(swept().state));
  });

  it('are kept by a recording state as they were before, once', () => {
    const { seq, state } = swept();
    const had = state.givenUp;
    seq.add(B, 7, [{ type: 'delete', id: LIVE }]);
    applyBatchWithRules(state, seq.batches[7] as SequencedBatch, ENV, RULES);
    const rec = new RecordingState(state);
    applyBatchWithRules(rec, seq.add(S, 0, [SWEEP]), ENV, RULES);
    expect(rec.givenUpBefore?.value).toBe(had);
    expect(state.givenUp?.ids.serialOf(LIVE)).toBe(9);
    expect(state.givenUp?.ids.serialOf(GONE)).toBe(7);
  });
});

/** What a batch of one operation, or more, of B gives after the sweep */
function answer(...operations: Operation[]): {
  skipped?: string;
  statuses: string[];
  applied: Applied;
  state: RulesState;
  same: boolean;
} {
  const { seq, state } = swept();
  const was = summarize(state);
  const ids = state.givenUp;
  const applied = applyBatchWithRules(state, seq.add(B, 7, operations), ENV, RULES);
  const now = summarize(state);
  return {
    ...(applied.skipped && { skipped: applied.skipped.reason }),
    statuses: applied.operations.map((o) => o.status),
    applied,
    state,
    same: state.givenUp === ids && JSON.stringify(now.records) === JSON.stringify(was.records),
  };
}

const revision = { writer: B, batchNumber: 2 };
const set = (id: string): Operation => ({ type: 'set', id, field: 'p.n', value: 9 });

describe('an operation on a record given up', () => {
  const many = (selection: Selection, type = 'setMany'): Operation =>
    ({
      type,
      selection,
      ...(type === 'setMany' && { field: 'p.n', value: 9 }),
      ...(type === 'restoreMany' && { condition: { revision } }),
    }) as unknown as Operation;

  it.each([
    ['set', set(GONE), 'tombstoned'],
    ['set of a value of no form, not looked at', { ...set(GONE), value: 'x' }, 'tombstoned'],
    ['max', { type: 'max', id: GONE, field: 'p.n', value: 9 }, 'tombstoned'],
    [
      'vertexMove',
      { type: 'vertexMove', id: GONE, field: 'geometry', element: 'x', at: [1, 2] },
      'tombstoned',
    ],
    ['partDelete', { type: 'partDelete', id: GONE, field: 'geometry', part: 'x' }, 'tombstoned'],
    [
      'textInsert',
      {
        type: 'textInsert',
        id: GONE,
        field: 'name',
        character: elementId(B, 3, 0),
        text: 'x',
      },
      'tombstoned',
    ],
    ['delete', { type: 'delete', id: GONE }, 'unchanged'],
    ['restore', { type: 'restore', id: GONE, condition: { revision } }, 'conditionFailed'],
    ['place', { type: 'place', id: GONE, parent: L1, key: 'X' }, 'notLive'],
    ['place under one', { type: 'place', id: LIVE, parent: L2, key: 'X' }, 'notLive'],
    [
      'place under one that never held the kind',
      { type: 'place', id: LIVE, parent: GONE, key: 'X' },
      'notLive',
    ],
    ['detach', { type: 'detach', attach: OUT }, 'unchanged'],
    ['setMany', many({ ids: [GONE, UNDER] }), 'tombstoned'],
    ['setMany of rows of an attach given up', many({ rows: [[OUT, [[0, 2]]]] }), 'tombstoned'],
    ['deleteMany', many({ ids: [GONE], rows: [[OUT, [1]]] }, 'deleteMany'), 'unchanged'],
    ['restoreMany', many({ ids: [GONE] }, 'restoreMany'), 'conditionFailed'],
  ] as [string, Operation, string][])('%s is answered alone', (_name, op, status) => {
    const r = answer(op, set(LIVE));
    expect(r.skipped).toBeUndefined();
    expect(r.statuses).toEqual([status, 'applied']);
    expect(answer(op).same).toBe(true);
  });

  it('beside others passes it over', () => {
    const r = answer(many({ ids: [GONE, LIVE], rows: [[HALF, [[0, 2]]]] }));
    expect(r.statuses).toEqual(['applied']);
    expect([LIVE, HALF].map((id) => r.state.getRecord(id)?.fields.get('p.n'))).toEqual([9, 9]);
    expect(r.state.getRecord(GONE)).toBeUndefined();
    const d = answer(many({ ids: [GONE, LIVE] }, 'deleteMany'));
    expect(d.statuses).toEqual(['applied']);
    expect(d.state.getRecord(LIVE)?.deleted).toBe(true);
  });

  it('a restoreMany names it among those lost', () => {
    const r = answer({ type: 'delete', id: LIVE }, {
      type: 'restoreMany',
      selection: { ids: [GONE, LIVE] },
      condition: { revision: { writer: B, batchNumber: 3 } },
    } as unknown as Operation);
    expect(r.applied.operations[1]).toEqual({ status: 'applied', lost: [GONE] });
  });

  it('a textRestore names no character it lost', () => {
    const r = answer({
      type: 'textRestore',
      id: GONE,
      field: 'name',
      characters: [elementId(B, 1, 0)],
      condition: { revision },
    });
    expect(r.applied.operations).toEqual([{ status: 'tombstoned', lost: [] }]);
  });

  it('a setMany of those only is answered before the rules of an extension look at it', () => {
    const { seq, state } = swept();
    const rules: BatchRules = { ...RULES, afterChecks: () => 'conditionFailed' };
    const b = seq.add(B, 7, [many({ ids: [GONE] }), many({ ids: [GONE, LIVE] })]);
    const r = applyBatchWithRules(state, b, ENV, rules);
    expect(r.operations.map((o) => o.status)).toEqual(['tombstoned', 'conditionFailed']);
  });

  it('a create of its id, and an attach of a row of its id, skip the batch whole', () => {
    expect(answer(figure(GONE, L1, 'X')).skipped).toBe('exists');
    const { seq, state } = swept();
    const op = { ...attach(2), count: 3 } as Operation;
    const r = applyBatchWithRules(state, seq.add(A, 7, [op]), ENV, RULES);
    // The name of this attach is the second row of the one given up: it is no attach of its own
    expect(r.operations).toEqual([{ status: 'notLive' }]);
    const other = { ...attach(0), first: 13, count: 2 } as Operation;
    expect(applyBatchWithRules(state, seq.add(A, 7, [other]), ENV, RULES).skipped).toBeUndefined();
  });

  it('an attach of new ids, one of which was given up, exists', () => {
    const { seq, state } = swept();
    const ids = state.givenUp?.ids ?? GivenUpIds.NONE;
    state.givenUp = { ids: ids.put(7, setOfIds([rid(A, 21)])) };
    const r = applyBatchWithRules(state, seq.add(A, 7, [attach(20)]), ENV, RULES);
    expect(r.skipped).toEqual({ reason: 'exists', operation: 0 });
  });

  it('an attach again of one given up, and one under a record given up, are not live', () => {
    const { seq, state } = swept();
    const b = seq.add(A, 7, [attach(1), attach(30, L2), attach(40, GONE)], 'redo');
    const r = applyBatchWithRules(state, b, ENV, RULES);
    expect(r.operations.map((o) => o.status)).toEqual(['notLive', 'notLive', 'notLive']);
    expect(state.getBlock(OUT)).toBeUndefined();
  });

  it('a create under it makes a record that is not live, whatever the kinds', () => {
    const [a, b] = [rid(B, 10), rid(B, 11)];
    const r = answer(figure(a, L2, 'V'), figure(b, GONE, 'V'));
    expect(r.statuses).toEqual(['tombstoned', 'tombstoned']);
    expect([a, b].map((id) => [!!r.state.getRecord(id), isLive(r.state, id)])).toEqual([
      [true, false],
      [true, false],
    ]);
  });

  it('a row no attach has, whose id was not given up, is missing', () => {
    expect(answer(many({ rows: [[OUT, [2]]] })).skipped).toBe('missing');
    expect(answer(many({ rows: [[OUT, [10]]] })).skipped).toBe('missing');
    expect(answer(set(rid(B, 99))).skipped).toBe('missing');
  });
});

describe('a batch an extension skips whole', () => {
  it('is skipped after the checks of its header, before its operations', () => {
    const state = new MemoryRulesState();
    const rules = { ...RULES, skipsWhole: () => 'unsupported' as const };
    const [setup] = new Seq().setup().batches as [SequencedBatch];
    const r = applyBatchWithRules(state, setup, ENV, rules);
    expect(r.skipped).toEqual({ reason: 'unsupported', operation: -1 });
    expect(state.serial).toBe(1);
    const malformed = { ...setup, serial: 2, seen: -1 };
    expect(applyBatchWithRules(state, malformed, ENV, rules).skipped?.reason).toBe('invalid');
  });
});

describe('a replica over which another writer gives records up', () => {
  it('shows its waiting batches again, answered as they are now', () => {
    const options: ReplicaOptions = { schema: DRAWING, writer: C, blocks: ENV.blocks };
    const replica = new Replica(options);
    useReplicaRules(replica, protocolRules(options, { follows: true, rules: RULES }));
    const { seq } = swept();
    for (const b of seq.batches.slice(0, 6)) replica.receive(b);
    replica.write([set(GONE), figure(rid(C, 1), L2, 'V'), set(LIVE)], 'edit');
    expect(replica.shown.getRecord(GONE)?.fields.get('p.n')).toBe(9);
    replica.receive(seq.batches[6] as SequencedBatch);
    expect(replica.waiting).toHaveLength(1);
    expect(replica.shown.getRecord(GONE)).toBeUndefined();
    expect(replica.shown.getRecord(LIVE)?.fields.get('p.n')).toBe(9);
    expect(isLive(replica.shown, rid(C, 1))).toBe(false);
  });
});
