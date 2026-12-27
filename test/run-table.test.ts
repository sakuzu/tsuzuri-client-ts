// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The tables looked up by a record id or by a run of numbers give what looking at every entry gives:
 * the attaches of two writers, with gaps between their numbers, detached, attached again, taken away
 * and with rows written one by one; and an import of many attaches looks at what grows as their
 * number does, not as its square
 */

import { describe, expect, it, vi } from 'vitest';
import { applyBatch } from '../src/apply.js';
import type { AttachOperation, Operation, SequencedBatch } from '../src/batch.js';
import { elementId, parseRecordId, recordId } from '../src/ids.js';
import { PreviousRecords } from '../src/previous-records.js';
import type { RecordRun } from '../src/record-sets.js';
import { remapOperation, rowsOf } from '../src/remap.js';
import { RecordMap, RecordNumbers, RunTable } from '../src/run-table.js';
import {
  AttachedRows,
  attachOver,
  type BlockState,
  type DocumentRecord,
  MemoryRulesState,
  mayHoldRecords,
  OverlayRulesState,
  RecordingState,
  type RulesState,
} from '../src/store.js';
import { A, B, DRAWING, L1, rid } from './scenarios/common.js';

/** Numbers from 0 to 1, the same for a seed */
function randomOf(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    return s / 2 ** 31;
  };
}

const WRITERS = [A, B];

/** Runs of two writers apart, some with a gap between them, some not */
function runsOf(random: () => number, count: number): RecordRun[] {
  const next = new Map(WRITERS.map((w) => [w, 1]));
  return Array.from({ length: count }, () => {
    const writer = WRITERS[Math.floor(random() * 2)] as string;
    const first = (next.get(writer) as number) + (random() < 0.5 ? 0 : Math.floor(random() * 400));
    const run = { writer, first, count: 1 + Math.floor(random() * (random() < 0.2 ? 700 : 9)) };
    next.set(writer, first + run.count);
    return run;
  });
}

function shuffled<T>(random: () => number, list: readonly T[]): T[] {
  return list
    .map((x) => ({ x, at: random() }))
    .sort((a, b) => a.at - b.at)
    .map(({ x }) => x);
}

const overlap = (a: RecordRun, b: RecordRun) =>
  a.writer === b.writer && a.first < b.first + b.count && b.first < a.first + a.count;

/** A run of numbers to ask for, near those of some runs */
function askedRun(random: () => number, runs: readonly RecordRun[]): RecordRun {
  const near = runs[Math.floor(random() * runs.length)] as RecordRun;
  const first = Math.max(0, near.first - 3 + Math.floor(random() * (near.count + 6)));
  return {
    writer: random() < 0.9 ? near.writer : (WRITERS[Math.floor(random() * 2)] as string),
    first,
    count: 1 + Math.floor(random() * (random() < 0.2 ? 900 : 4)),
  };
}

describe('RunTable', () => {
  it('gives what looking at every run gives, whatever the order they are put in', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const random = randomOf(seed);
      const runs = runsOf(random, 60);
      const table = new RunTable<RecordRun>();
      const held = new Map<string, RecordRun>();
      const key = (r: RecordRun) => `${r.writer}/${r.first}`;
      for (const run of shuffled(random, [...runs, ...runs.slice(0, 20)])) {
        // The same run put again is another value
        const value = { ...run };
        if (random() < 0.2) {
          table.delete(run.writer, run.first);
          held.delete(key(run));
        } else {
          table.put(run, value);
          held.set(key(run), value);
        }
        if (random() < 0.5) continue;
        for (let k = 0; k < 10; k++) {
          const asked = askedRun(random, runs);
          const all = [...held.values()].sort((a, b) => a.first - b.first);
          expect(table.over(asked.writer, asked.first, asked.count)).toBe(
            all.find((r) => overlap(r, asked)),
          );
          const one = { ...asked, count: 1 };
          expect(table.at(one.writer, one.first)).toBe(all.find((r) => overlap(r, one)));
          expect(table.of(recordId(one.writer, one.first))).toBe(all.find((r) => overlap(r, one)));
        }
      }
    }
  });

  it('gives the same for runs put later together, and for those put after', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const random = randomOf(seed);
      const runs = shuffled(random, runsOf(random, 40));
      const table = new RunTable<RecordRun>();
      for (const [i, run] of runs.entries()) {
        if (i < 20) table.putLater(run, run);
        else table.put(run, run);
      }
      for (const run of runs) {
        expect(table.at(run.writer, run.first)).toBe(run);
        expect(table.at(run.writer, run.first + run.count - 1)).toBe(run);
      }
    }
  });

  it('puts a run in place of those it overlaps', () => {
    const table = new RunTable<string>();
    const at = (...numbers: number[]) => numbers.map((n) => table.at(A, n));
    for (const first of [10, 20, 30, 40]) table.put({ writer: A, first, count: 5 }, `${first}`);
    table.put({ writer: A, first: 22, count: 10 }, 'wide');
    expect(at(14, 15, 20, 22, 31, 32, 40)).toEqual([
      '10',
      undefined,
      undefined,
      'wide',
      'wide',
      undefined,
      '40',
    ]);
    table.put({ writer: A, first: 15, count: 7 }, 'between');
    expect(at(14, 15, 21, 22)).toEqual(['10', 'between', 'between', 'wide']);
    table.put({ writer: A, first: 1, count: 100 }, 'all');
    expect(at(1, 14, 40, 100, 101)).toEqual(['all', 'all', 'all', 'all', undefined]);
  });

  it('gives none for an id of another form, for a run of no number and once cleared', () => {
    const table = new RunTable<string>();
    expect(table.of(rid(A, 1))).toBeUndefined();
    table.put({ writer: A, first: 1, count: 3 }, 'x');
    expect(table.of('opaque')).toBeUndefined();
    expect(table.over(A, 2, 0)).toBeUndefined();
    expect(table.over(A, 3, 1)).toBe('x');
    expect(table.over(A, 4, 1)).toBeUndefined();
    table.clear();
    expect(table.over(A, 1, 3)).toBeUndefined();
  });
});

describe('RecordNumbers and RecordMap', () => {
  it('give what looking at every id gives', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const random = randomOf(seed);
      const runs = runsOf(random, 20);
      const numbers = new RecordNumbers(['opaque']);
      const map = new RecordMap<number>();
      map.set('opaque', 0);
      const held = new Set<string>();
      for (let k = 0; k < 300; k++) {
        const of = runs[Math.floor(random() * runs.length)] as RecordRun;
        // Numbers past 32 bits too
        const far = random() < 0.1 ? 2 ** 40 : 0;
        const id = recordId(of.writer, far + of.first + Math.floor(random() * of.count));
        if (random() < 0.3) {
          numbers.delete(id);
          map.delete(id);
          held.delete(id);
        } else {
          numbers.add(id);
          map.set(id, k);
          held.add(id);
        }
        const asked = { ...askedRun(random, runs) };
        if (random() < 0.1) asked.first += 2 ** 40;
        if (random() < 0.05) asked.count = 2 ** 41;
        const expected = [...held].filter((x) => {
          const p = parseRecordId(x) as { writer: string; number: number };
          return overlap({ writer: p.writer, first: p.number, count: 1 }, asked);
        });
        expect(numbers.idsIn(asked.writer, asked.first, asked.count).sort()).toEqual(
          expected.sort(),
        );
        expect(map.idsIn(asked.writer, asked.first, asked.count).sort()).toEqual(expected);
        expect(numbers.overlaps(asked.writer, asked.first, asked.count)).toBe(expected.length > 0);
        expect(map.overlaps(asked.writer, asked.first, asked.count)).toBe(expected.length > 0);
      }
      map.clear();
      expect(map.overlaps(A, 0, 2 ** 41)).toBe(false);
      map.set(rid(A, 5), 1);
      expect(map.overlaps(A, 5, 1)).toBe(true);
    }
  });
});

const REVISION = { serial: 1, writer: A, batchNumber: 1 };

function blockOf(run: RecordRun, attached = true): BlockState {
  return {
    name: recordId(run.writer, run.first),
    block: 'b',
    kind: 'figure',
    writer: run.writer,
    first: run.first,
    count: run.count,
    row: 0,
    parent: L1,
    key: 'V',
    attached,
    revision: REVISION,
  };
}

function rowsOfRun(run: RecordRun): AttachedRows {
  return new AttachedRows(DRAWING, blockOf(run), { count: run.count, getRow: () => ({}) });
}

function recordOf(id: string, deleted = false): DocumentRecord {
  return {
    id,
    kind: 'figure',
    fields: new Map(),
    shapes: new Map(),
    place: { parent: L1, key: 'V' },
    deleted,
    created: REVISION,
    base: null,
    writes: new Map(),
    block: null,
  };
}

/** A state read without the entries that answer by a run: every attach and every record is asked */
function withoutRuns(state: RulesState): RulesState {
  return {
    serial: state.serial,
    getRecord: (id) => state.getRecord(id),
    putRecord: () => {},
    listChildIds: (parent) => state.listChildIds(parent),
    listRecordIds: () => state.listRecordIds(),
    getBlock: (name) => state.getBlock(name),
    putBlock: () => {},
    listBlockNames: () => state.listBlockNames(),
  };
}

const ALL_SET = (count: number) => new Uint8Array((count + 7) >> 3).fill(0xff);

describe('what a state tells of a run of numbers', () => {
  it('is what its attaches and its records are, in memory and over another state', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const random = randomOf(seed);
      const runs = runsOf(random, 24);
      const memory = new MemoryRulesState();
      const shown = new OverlayRulesState(memory);
      const batch = new OverlayRulesState(shown);
      const states = [memory, shown, batch];
      const change = (state: MemoryRulesState | OverlayRulesState): void => {
        const run = runs[Math.floor(random() * runs.length)] as RecordRun;
        const block = blockOf(run);
        const id = recordId(run.writer, run.first + Math.floor(random() * run.count));
        const what = random();
        if (what < 0.35) {
          state.putAttachedRows(rowsOfRun(run), ALL_SET(run.count));
          state.putBlock(block.name, block);
        } else if (what < 0.5) state.putBlock(block.name, blockOf(run, random() < 0.5));
        else if (what < 0.6) state.putBlock(block.name, undefined);
        else if (what < 0.8) state.putRecord(id, recordOf(id, random() < 0.5));
        else if (what < 0.9) state.putRecord(id, undefined);
        else if (state instanceof OverlayRulesState) {
          if (random() < 0.5) state.drop(id);
          else state.dropBlock(block.name);
        }
      };
      for (let k = 0; k < 120; k++) {
        change(states[Math.floor(random() * 3)] as MemoryRulesState | OverlayRulesState);
        if (random() < 0.02) batch.clear();
        for (const state of states) {
          const { writer, first, count } = askedRun(random, runs);
          const plain = withoutRuns(state);
          expect(attachOver(state, writer, first, count)).toEqual(
            attachOver(plain, writer, first, count),
          );
          // It never tells there is none when there is one
          if (!mayHoldRecords(state, writer, first, count)) {
            for (let i = 0; i < count; i++) {
              expect(state.getRecord(recordId(writer, first + i))).toBeUndefined();
            }
          }
        }
      }
    }
  });

  it('puts many runs over those it holds, which keep the numbers left of them', () => {
    const random = randomOf(11);
    const table = new RunTable<string>();
    const plain = new Map<string, string>();
    for (let k = 0; k < 300; k++) {
      const value = `v${k}`;
      const runs: [RecordRun, string][] = [];
      for (const writer of [A, B]) {
        let first = 1 + Math.floor(random() * 30);
        while (first < 200 && random() < 0.8) {
          const count = 1 + Math.floor(random() * 12);
          runs.push([{ writer, first, count }, value]);
          for (let i = 0; i < count; i++) plain.set(`${writer}/${first + i}`, value);
          first += count + Math.floor(random() * 20);
        }
      }
      table.putAll(shuffled(random, runs));
      if (random() < 0.2) {
        const gone = `v${Math.floor(random() * (k + 1))}`;
        for (const writer of [A, B]) table.deleteWhere(writer, (v) => v === gone);
        for (const [key, v] of [...plain]) if (v === gone) plain.delete(key);
      }
      for (const writer of [A, B]) {
        const numbers = Array.from({ length: 260 }, (_, n) => n);
        expect(numbers.map((n) => table.at(writer, n))).toEqual(
          numbers.map((n) => plain.get(`${writer}/${n}`)),
        );
      }
    }
  });

  it('tells there is none of a run that nothing was put of', () => {
    const memory = new MemoryRulesState();
    const shown = new OverlayRulesState(memory);
    memory.putRecord(rid(A, 9), recordOf(rid(A, 9)));
    shown.putRecord(rid(A, 20), recordOf(rid(A, 20)));
    expect(mayHoldRecords(shown, A, 10, 10)).toBe(false);
    expect(mayHoldRecords(shown, B, 9, 1)).toBe(false);
    expect(mayHoldRecords(shown, A, 9, 1)).toBe(true);
    expect(mayHoldRecords(shown, A, 10, 11)).toBe(true);
    expect(mayHoldRecords(withoutRuns(memory), A, 10, 10)).toBe(true);
  });

  it('holds the rows of a snapshot, put in any order of their numbers', () => {
    const memory = new MemoryRulesState();
    const runs = [5, 1, 9].map((first) => ({ writer: A, first, count: 2 }));
    memory.putSnapshotRows({
      parents: [{ parent: L1, count: 7 }],
      count: 7,
      runs: [...runs, { writer: 'opaque', first: 0, count: 1 }],
      getHead: () => {
        throw new Error('not read');
      },
      getRecord: (i) => recordOf(String(i)),
    });
    expect(memory.getRecord(rid(A, 6))?.id).toBe('1');
    expect(memory.getRecord(rid(A, 1))?.id).toBe('2');
    expect(memory.getRecord('opaque')?.id).toBe('6');
    expect(memory.getRecord(rid(A, 3))).toBeUndefined();
    expect(mayHoldRecords(memory, A, 3, 2)).toBe(false);
    expect(mayHoldRecords(memory, A, 3, 3)).toBe(true);
  });
});

/** The attaches of an import of `count` runs of `size` rows, over a layer it makes */
function importOf(count: number, size: number): Operation[] {
  const attaches = Array.from(
    { length: count },
    (_, k): AttachOperation => ({
      type: 'attach',
      block: `b${k}`,
      kind: 'figure',
      writer: A,
      first: 10 + k * size,
      count: size,
      parent: rid(A, 1),
      key: `W${String(k).padStart(6, '0')}V`,
    }),
  );
  return [
    {
      type: 'create',
      id: rid(A, 1),
      kind: 'layer',
      fields: {},
      place: { parent: null, key: 'V' },
    },
    ...attaches,
  ];
}

const batchOf = (operations: Operation[], serial = 1): SequencedBatch => ({
  serial,
  writer: A,
  batchNumber: serial,
  seen: 0,
  purpose: 'import',
  operations,
});

const environment = (size: number) => ({
  schema: DRAWING,
  blocks: { getRows: () => ({ count: size, getRow: () => ({}) }) },
});

describe('an attach of ids there were', () => {
  const size = 4;
  const attach = (first: number): Operation => ({
    type: 'attach',
    block: 'b',
    kind: 'figure',
    writer: A,
    first,
    count: size,
    parent: rid(A, 1),
    key: 'X',
  });
  const opened = (): MemoryRulesState => {
    const state = new MemoryRulesState();
    applyBatch(state, batchOf(importOf(2, size)), environment(size));
    return state;
  };
  const skipped = (state: RulesState, first: number) =>
    applyBatch(state, batchOf([attach(first)], state.serial + 1), environment(size)).skipped
      ?.reason;

  it('is skipped for one record of them, a tombstone, and an attach of one row of them', () => {
    expect(skipped(opened(), 100)).toBeUndefined();
    const one = opened();
    one.putRecord(rid(A, 103), recordOf(rid(A, 103)));
    expect(skipped(one, 100)).toBe('exists');
    expect(skipped(one, 104)).toBeUndefined();
    const deleted = opened();
    deleted.putRecord(rid(A, 100), recordOf(rid(A, 100), true));
    expect(skipped(deleted, 100)).toBe('exists');
    // The attaches of the import hold 10 to 17
    expect(skipped(opened(), 17)).toBe('exists');
    expect(skipped(opened(), 18)).toBeUndefined();
    expect(skipped(opened(), 7)).toBe('exists');
    expect(skipped(opened(), 6)).toBeUndefined();
  });

  it('is skipped for the ids of a detached attach, and of one the batch made', () => {
    const state = opened();
    applyBatch(state, batchOf([{ type: 'detach', attach: rid(A, 10) }], 2), environment(size));
    expect(applyBatch(state, batchOf([attach(11)], 3), environment(size)).skipped?.reason).toBe(
      'exists',
    );
    const twice = applyBatch(opened(), batchOf([attach(100), attach(103)], 2), environment(size));
    expect(twice.skipped?.reason).toBe('exists');
    const made = applyBatch(
      opened(),
      batchOf(
        [
          {
            type: 'create',
            id: rid(A, 102),
            kind: 'figure',
            fields: {},
            place: { parent: rid(A, 1), key: 'X' },
          },
          attach(100),
        ],
        2,
      ),
      environment(size),
    );
    expect(made.skipped?.reason).toBe('exists');
  });
});

/** A state in memory that counts what the rules look at */
class CountedState extends MemoryRulesState {
  looks = 0;

  override getRecord(id: string): DocumentRecord | undefined {
    this.looks++;
    return super.getRecord(id);
  }

  override getBlock(name: string): BlockState | undefined {
    this.looks++;
    return super.getBlock(name);
  }

  override *listBlockNames(): Iterable<string> {
    for (const name of super.listBlockNames()) {
      this.looks++;
      yield name;
    }
  }

  override getOverlappingAttach(
    writer: string,
    first: number,
    count: number,
  ): BlockState | undefined {
    this.looks++;
    return super.getOverlappingAttach(writer, first, count);
  }

  override canHoldRecords(writer: string, first: number, count: number): boolean {
    this.looks++;
    return super.canHoldRecords(writer, first, count);
  }
}

describe('an import of many attaches', () => {
  it('looks ten times for ten times the attaches, and not at each row', () => {
    const looksOf = (count: number): number => {
      const state = new CountedState();
      const applied = applyBatch(state, batchOf(importOf(count, 20)), environment(20));
      expect(applied.skipped).toBeUndefined();
      expect(applied.rows).toHaveLength(count);
      return state.looks;
    };
    const few = looksOf(100);
    expect(few).toBeLessThan(100 * 20);
    expect(looksOf(1000)).toBeLessThan(few * 11);
  });

  it('asks the state a recording state writes to, and never reads the names of the attaches', () => {
    const counted = new CountedState();
    const names = vi.spyOn(counted, 'listBlockNames');
    const recording = new RecordingState(counted);
    const applied = applyBatch(recording, batchOf(importOf(10, 20)), environment(20));
    expect(applied.skipped).toBeUndefined();
    expect(attachOver(recording, A, 10, 1)?.first).toBe(10);
    expect(mayHoldRecords(recording, A, 5, 5)).toBe(false);
    expect(names).not.toHaveBeenCalled();
  });
});

describe('PreviousRecords', () => {
  it('reads the runs of the records there were not in the order they were kept', () => {
    const before = new PreviousRecords();
    before.setNone(A, 20, 3);
    before.setNone(B, 1, 2);
    before.setNone(A, 10, 3);
    expect(before.size).toBe(8);
    const ids = (w: string, ...numbers: number[]) => numbers.map((n) => rid(w, n));
    expect([...before.keys()]).toEqual([
      ...ids(A, 20, 21, 22),
      ...ids(B, 1, 2),
      ...ids(A, 10, 11, 12),
    ]);
    // One taken out splits its run, and one put after is read after the runs
    expect(before.delete(rid(A, 21))).toBe(true);
    expect(before.delete(rid(A, 21))).toBe(false);
    before.set(rid(A, 10), recordOf(rid(A, 10)));
    expect(before.has(rid(A, 21))).toBe(false);
    expect(before.has(rid(A, 22))).toBe(true);
    expect(before.get(rid(A, 10))?.id).toBe(rid(A, 10));
    expect([...before.keys()]).toEqual([...ids(A, 20, 22), ...ids(B, 1, 2), ...ids(A, 11, 12, 10)]);
    expect(before.size).toBe(7);
  });

  it('holds what a list of every id holds', () => {
    for (let seed = 1; seed <= 10; seed++) {
      const random = randomOf(seed);
      const runs = shuffled(random, runsOf(random, 15));
      const before = new PreviousRecords();
      const held = new Set<string>();
      for (const run of runs) {
        before.setNone(run.writer, run.first, run.count);
        for (let i = 0; i < run.count; i++) held.add(recordId(run.writer, run.first + i));
      }
      for (let k = 0; k < 200; k++) {
        const { writer, first } = askedRun(random, runs);
        const id = recordId(writer, first);
        expect(before.has(id)).toBe(held.has(id));
        if (random() < 0.5) expect(before.delete(id)).toBe(held.delete(id));
      }
      expect([...before.keys()]).toEqual([...held]);
      expect(before.size).toBe(held.size);
    }
  });
});

describe('the elements of the rows of attaches made again', () => {
  it('take the writer of the attach made again, and those of no row stay', () => {
    const map = {
      records: new Map<string, string>(),
      batches: new Map(),
      rows: rowsOf(A, B, [
        { first: 30, count: 2 },
        { first: 10, count: 2 },
      ]),
    };
    const writerOf = (n: number): unknown => {
      const op = {
        type: 'vertexDelete',
        id: rid(A, n),
        field: 'geometry',
        element: elementId(A, 0, 0),
      };
      return (remapOperation(op as Operation, map) as { element?: unknown }).element;
    };
    for (const n of [10, 11, 30, 31]) expect(writerOf(n)).toBe(elementId(B, 0, 0));
    for (const n of [9, 12, 29, 32]) expect(writerOf(n)).toBe(elementId(A, 0, 0));
  });
});
