// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Blocks whose rows many attaches and many parents share (the protocol, sections 7.2, 11.5, 13.1
 * and 18): the `row` of an attach through the rules, the sequencer, an undo and a new writer id,
 * what is read of a block for all its attaches once, the children of a parent read without the
 * rows of the others, and the pages of a snapshot of rows of many parents
 */

import {
  type ColumnType,
  type Page,
  type Row,
  readPage,
  type Value,
  writePage,
} from '@sakuzu/tabane';
import { describe, expect, it, vi } from 'vitest';
import { applyBatch, WAITING_SERIAL } from '../src/apply.js';
import type { AttachOperation, Batch, Condition, Operation, SequencedBatch } from '../src/batch.js';
import { BlockGate } from '../src/block-gate.js';
import { snapshotRow } from '../src/block-rows.js';
import { TsuzuriError } from '../src/errors.js';
import { recordId } from '../src/ids.js';
import { writeImportBlocks } from '../src/import-blocks.js';
import { putSnapshotBlock, type Snapshot, snapshotState } from '../src/snapshot.js';
import {
  AttachedRows,
  type BlockRows,
  type BlockState,
  type DocumentRecord,
  MemoryRulesState,
  OverlayRulesState,
  type RulesState,
} from '../src/store.js';
import { loadSummary, summarize } from '../src/summary.js';
import { MemoryClient, MemorySequencer, syncClients } from '../src/testing.js';
import { A, B, DRAWING, eid, figure, L1, rid, S, vectorSchema } from './scenarios/common.js';
import { blockRowsOf } from './support/block-rows.js';

const FEATURES = vectorSchema('features');
const D = '1DDDDDDDDDDDD';
const L2 = rid(S, 2);
const L3 = rid(S, 3);

const rowsOf = (count: number): Record<string, Value>[] =>
  Array.from({ length: count }, (_, i) => ({
    geometry: { type: 'Point', coordinates: [i, -i] },
    'p.n': i,
  }));

const attachOf = (
  first: number,
  count: number,
  row: number | undefined,
  parent: string,
  key = 'V',
  kind = 'figure',
): AttachOperation => ({
  type: 'attach',
  block: 'blk',
  kind,
  writer: A,
  first,
  count,
  ...(row !== undefined && { row }),
  parent,
  key,
});

const layers = (...ids: string[]): Operation[] =>
  ids.map((id, i) => ({
    type: 'create',
    id,
    kind: 'layer',
    place: { parent: null, key: `${'VWXYZ'[i]}` },
    fields: {},
  }));

const setup = (ids: string[]): Batch => ({
  writer: S,
  batchNumber: 1,
  seen: 0,
  purpose: 'setup',
  operations: layers(...ids),
});

/** Numbers from 0 to 1, the same for the same seed */
function randomOf(seed: number): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    return (s >>> 8) / 2 ** 24;
  };
}

describe('the sequencer, of an attach of rows of a block it holds', () => {
  it('takes the rows the block has, from the row of the attach, and no row after the last', () => {
    const [block] = writeImportBlocks(
      FEATURES,
      'feature',
      rowsOf(5).map((r) => ({ ...r, type: 'Point' })),
    );
    if (!block) throw new Error('no block');
    const hub = new MemorySequencer({ schema: FEATURES });
    hub.putBlock('blk', block.block.content);
    hub.submit(setup([L1]));
    let number = 0;
    const answer = (count: number, row: unknown) => {
      const operation = { ...attachOf(1, count, undefined, L1, 'V', 'feature') };
      if (row !== undefined) (operation as { row?: unknown }).row = row;
      const given = hub.submit({
        writer: A,
        batchNumber: ++number,
        seen: 1,
        purpose: 'import',
        operations: [operation],
      });
      return 'refused' in given ? [given.refused, given.retryable] : 'taken';
    };
    const invalid = ['invalid', false];
    expect(answer(5, undefined)).toBe('taken');
    expect(answer(6, undefined)).toEqual(invalid);
    expect(answer(5, 0)).toBe('taken');
    expect(answer(2, 3)).toBe('taken');
    expect(answer(3, 3)).toEqual(invalid);
    expect(answer(1, 5)).toEqual(invalid);
    expect(answer(1, '3')).toEqual(invalid);
    expect(answer(1, null)).toEqual(invalid);
  });
});

describe('the rows of an attach without a shape', () => {
  const fields = [0, 1, 2, 3, 4, 5].map(
    (i): Record<string, Value> =>
      i % 2 === 0 ? { 'p.n': i } : { geometry: { type: 'Point', coordinates: [i, i] } },
  );
  const stateOf = (row: number, count: number): BlockState => ({
    name: rid(A, 1),
    block: 'blk',
    kind: 'figure',
    writer: A,
    first: 1,
    count,
    row,
    parent: L1,
    key: 'V',
    attached: true,
    revision: { serial: 1, writer: A, batchNumber: 1 },
  });

  it('are asked of the source for the rows of the attach it has, and are those read one by one', () => {
    for (const [row, count] of [
      [0, 6],
      [0, 3],
      [1, 3],
      [4, 2],
      [3, 6],
      [0, 9],
      [6, 2],
      [8, 2],
    ] as const) {
      const asked: [number, number][] = [];
      const told: BlockRows = {
        count: fields.length,
        getRow: (i) => fields[i] as Record<string, Value>,
        listRowsWithoutShape: (field, first, n) => {
          expect(field).toBe('geometry');
          asked.push([first, n]);
          return Array.from({ length: n }, (_, i) => first + i).filter((i) => i % 2 === 0);
        },
      };
      const block = stateOf(row, count);
      const fast = new AttachedRows(DRAWING, block, told);
      const slow = new AttachedRows(DRAWING, block, blockRowsOf(fields) as BlockRows);
      const what = `${count} rows from ${row}`;
      expect(fast.listRowsWithoutShape('geometry'), what).toEqual(
        slow.listRowsWithoutShape('geometry'),
      );
      const has = Math.max(0, Math.min(count, fields.length - row));
      expect(asked, what).toEqual(has > 0 ? [[row, has]] : []);
    }
  });
});

describe('an import of many attaches of one block', () => {
  const COUNT = 1000;
  const importOf = (attaches: number): Batch => {
    const each = COUNT / attaches;
    return {
      writer: A,
      batchNumber: 1,
      seen: 1,
      purpose: 'import',
      operations: Array.from({ length: attaches }, (_, k) =>
        attachOf(1 + k * each, each, k === 0 ? undefined : k * each, k % 2 ? L1 : L2, `V${k + 1}V`),
      ),
    };
  };
  const fields = rowsOf(COUNT);

  it('asks for the rows of the block once, and reads each row once at most', () => {
    const read = (attaches: number) => {
      const state = new MemoryRulesState();
      const row = vi.fn((i: number) => fields[i] as Record<string, Value>);
      const rows = vi.fn((): BlockRows => ({ count: COUNT, getRow: row }));
      const context = { schema: DRAWING, blocks: { getRows: rows } };
      applyBatch(state, { ...setup([L1, L2]), serial: 1 }, context);
      const applied = applyBatch(state, { ...importOf(attaches), serial: 2 }, context);
      expect(applied.skipped).toBeUndefined();
      expect(row).not.toHaveBeenCalled();
      for (let i = 0; i < COUNT; i++) {
        expect(state.getRecord(rid(A, 1 + i))?.fields.get('p.n')).toBe(i);
      }
      return [rows.mock.calls.length, row.mock.calls.length];
    };
    const one = read(1);
    expect(one[0]).toBe(1);
    expect(read(500)).toEqual(one);
  });

  it('fetches the block once', () => {
    for (const attaches of [1, 500]) {
      const loads: string[][] = [];
      const gate = new BlockGate(
        {
          getRows: () => undefined,
          has: () => false,
          load: (names) => {
            loads.push([...names]);
            return new Promise(() => {});
          },
        },
        () => {},
        () => {},
      );
      const batch = importOf(attaches);
      gate.want([batch]);
      gate.want([batch]);
      expect(gate.ready(batch)).toBe(false);
      expect(loads).toEqual([['blk']]);
    }
  });

  it('gives the children of a parent without the rows of the others', () => {
    const state = new MemoryRulesState();
    const context = { schema: DRAWING, blocks: { getRows: () => blockRowsOf(fields) } };
    applyBatch(state, { ...setup([L1, L2, L3]), serial: 1 }, context);
    applyBatch(state, { ...importOf(500), serial: 2 }, context);
    const last = attachOf(COUNT + 1, 3, 7, L3);
    applyBatch(state, { ...importOf(1), batchNumber: 2, serial: 3, operations: [last] }, context);
    const id = vi.spyOn(AttachedRows.prototype, 'getId');
    try {
      expect([...state.listChildIds(L3)]).toEqual([1001, 1002, 1003].map((n) => rid(A, n)));
      expect(id).toHaveBeenCalledTimes(3);
    } finally {
      id.mockRestore();
    }
  });
});

/** The ids of the children of a parent, each record asked for */
function childrenOneByOne(state: RulesState, parent: string | null): string[] {
  return [...state.listRecordIds()]
    .filter((id) => state.getRecord(id)?.place?.parent === parent)
    .sort();
}

describe('the children of a parent of rows many attaches put', () => {
  it('are those the records say, after rows are moved, deleted and put again', () => {
    for (let seed = 1; seed <= 10; seed++) {
      const random = randomOf(seed);
      const pick = (n: number) => Math.floor(random() * n);
      const parents = [L1, L2, L3];
      const memory = new MemoryRulesState();
      const context = { schema: DRAWING, blocks: { getRows: () => blockRowsOf(rowsOf(40)) } };
      applyBatch(memory, { ...setup(parents), serial: 1 }, context);
      let next = 1;
      const attached: AttachOperation[] = [];
      for (let serial = 2; serial < 40; serial++) {
        const state = serial % 3 === 0 ? new OverlayRulesState(memory) : memory;
        const operation = ((): Operation => {
          const what = random();
          const some = attached[pick(attached.length)];
          if (what < 0.4 || !some) {
            const count = 1 + pick(6);
            const made = attachOf(next, count, pick(35), parents[pick(3)] as string, `V${serial}V`);
            next += count;
            if (state === memory) attached.push(made);
            return made;
          }
          const id = recordId(A, some.first + pick(some.count));
          if (what < 0.6)
            return { type: 'place', id, parent: parents[pick(3)] as string, key: 'K' };
          if (what < 0.7) return { type: 'delete', id };
          if (what < 0.85) return { type: 'detach', attach: recordId(A, some.first) };
          return some;
        })();
        const batch = { writer: A, batchNumber: serial, seen: 0, purpose: 'edit' };
        applyBatch(state, { ...batch, serial, operations: [operation] }, context);
        // A batch written to an overlay is dropped with it, and its numbers are not used again
        for (const parent of [null, ...parents]) {
          expect([...state.listChildIds(parent)].sort(), `seed ${seed}, serial ${serial}`).toEqual(
            childrenOneByOne(state, parent),
          );
        }
        if (state !== memory) memory.serial = serial;
      }
    }
  });
});

describe('the rows put whole under their parents', () => {
  const stateOf = (parent: string, row = 2): BlockState => ({
    name: rid(A, 1),
    block: 'blk',
    kind: 'figure',
    writer: A,
    first: 1,
    count: 3,
    row,
    parent,
    key: 'V',
    attached: true,
    revision: { serial: 1, writer: A, batchNumber: 1 },
  });
  const put = (state: MemoryRulesState, block: BlockState) => {
    const rows = new AttachedRows(DRAWING, block, blockRowsOf(rowsOf(9)) as BlockRows);
    state.putAttachedRows(rows, new Uint8Array([0b111]));
    state.putBlock(block.name, block);
  };
  const ids = [1, 2, 3].map((n) => rid(A, n));

  it('are under the last parent alone when an attach of the same name is put again', () => {
    const state = new MemoryRulesState();
    put(state, stateOf(L1));
    expect([...state.listChildIds(L1)]).toEqual(ids);
    put(state, stateOf(L2));
    expect([...state.listChildIds(L1)]).toEqual([]);
    expect([...state.listChildIds(L2)]).toEqual(ids);
    put(state, stateOf(L2));
    expect([...state.listChildIds(L2)]).toEqual(ids);
  });

  it('are let go of for an attach of the same name that takes other rows of the block', () => {
    const state = new MemoryRulesState();
    put(state, stateOf(L1));
    state.putBlock(rid(A, 1), { ...stateOf(L1), attached: false });
    expect(state.getAttachedRows(rid(A, 1))).toBeDefined();
    state.putBlock(rid(A, 1), stateOf(L1, 3));
    expect(state.getAttachedRows(rid(A, 1))).toBeUndefined();
  });

  it('of a snapshot are read without the runs of the ids of the others', () => {
    const PARENTS = 100;
    const EACH = 10;
    let read = 0;
    // A run of ids for each row, none following the one before
    const runs = new Proxy(
      Array.from({ length: PARENTS * EACH }, (_, i) => ({ writer: A, first: 1 + 2 * i, count: 1 })),
      {
        get(target, name, receiver) {
          if (typeof name === 'string' && /^\d+$/.test(name)) read++;
          return Reflect.get(target, name, receiver);
        },
      },
    );
    const none = () => {
      throw new Error('no record is read');
    };
    const state = new MemoryRulesState();
    state.putSnapshotRows({
      parents: Array.from({ length: PARENTS }, (_, i) => ({ parent: rid(S, 1 + i), count: EACH })),
      count: PARENTS * EACH,
      runs,
      getHead: none,
      getRecord: none,
    });
    for (const at of [0, 50, PARENTS - 1]) {
      read = 0;
      expect([...state.listChildIds(rid(S, 1 + at))]).toEqual(
        Array.from({ length: EACH }, (_, i) => rid(A, 1 + 2 * (at * EACH + i))),
      );
      expect(read).toBeLessThanOrEqual(EACH + 1);
    }
  });
});

describe('the row of an attach', () => {
  const FIELDS = rowsOf(10);
  const setUp = (...writers: string[]) => {
    const hub = new MemorySequencer();
    hub.submit(setup([L1, L2]));
    const blocks = { getRows: (name: string) => blockRowsOf(name === 'blk' ? FIELDS : undefined) };
    const clients = writers.map(
      (writer) => new MemoryClient(hub, { schema: DRAWING, writer, blocks }),
    );
    syncClients(...clients);
    return { hub, clients };
  };
  const shared = [attachOf(1, 4, undefined, L1), attachOf(5, 6, 4, L2)];
  const numbers = (c: MemoryClient, writer = A) =>
    Array.from({ length: 10 }, (_, i) => c.getShownValue(rid(writer, 1 + i), 'p.n'));
  const rowsIn = (batch: Batch | undefined) =>
    batch?.operations.map((op) => (op.type === 'attach' ? op.row : op.type));

  it('is kept by an undo and a redo, sent or not', () => {
    const { hub, clients } = setUp(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    a.edit(shared, 'import');
    syncClients(a, b);
    expect(numbers(b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    b.edit([{ type: 'set', id: rid(A, 6), field: 'p.n', value: 99 }]);
    syncClients(a, b);
    a.history.undo();
    syncClients(a, b);
    expect(rowsIn(hub.log.at(-1))).toEqual(['detach', 'detach']);
    a.history.redo();
    syncClients(a, b);
    const redo = hub.log.at(-1);
    expect(redo?.purpose).toBe('redo');
    expect(
      [...(redo?.operations ?? [])].sort(
        (x, y) => (x as AttachOperation).first - (y as AttachOperation).first,
      ),
    ).toEqual(shared);
    for (const c of [a, b]) {
      expect(c.received.at(-1)?.applied.skipped).toBeUndefined();
      expect(numbers(c)).toEqual([0, 1, 2, 3, 4, 99, 6, 7, 8, 9]);
    }
    expect(a.getConfirmedSummary()).toEqual(b.getConfirmedSummary());
  });

  it('is kept by the batches and the steps made again under another writer id', () => {
    for (const reason of ['writerInUse', 'collision'] as const) {
      const { hub, clients } = setUp(A, B);
      const [a, b] = clients as [MemoryClient, MemoryClient];
      a.goOffline();
      a.edit(shared, 'import');
      a.edit([
        { type: 'set', id: rid(A, 6), field: 'p.n', value: 99 },
        { type: 'vertexMove', id: rid(A, 7), field: 'geometry', element: eid(A, 0, 0), at: [1, 1] },
      ]);
      const change = a.replica.changeWriter(D, { reason });
      a.history.changeWriter(change);
      expect(rowsIn(change.batches[0])).toEqual([undefined, 4]);
      expect(change.batches[0]?.operations[0]).not.toHaveProperty('row');
      const again = change.batches[0]?.operations as AttachOperation[];
      a.goOnline();
      syncClients(a, b);
      expect(hub.log.at(-1)?.writer).toBe(D);
      for (const c of [a, b]) {
        const read = again.flatMap((op) =>
          Array.from({ length: op.count }, (_, i) =>
            c.getShownValue(recordId(D, op.first + i), 'p.n'),
          ),
        );
        expect(read, reason).toEqual([0, 1, 2, 3, 4, 99, 6, 7, 8, 9]);
      }
      a.history.undo();
      a.history.undo();
      syncClients(a, b);
      a.history.redo();
      syncClients(a, b);
      if (reason === 'writerInUse') {
        const redo = hub.log.at(-1);
        expect(rowsIn(redo)?.filter((r) => r !== undefined)).toEqual([4]);
        expect(b.received.at(-1)?.applied.skipped).toBeUndefined();
      }
      expect(a.getConfirmedSummary()).toEqual(b.getConfirmedSummary());
    }
  });
});

describe('what a replica shows over the batches of others, of attaches that share a block', () => {
  /**
   * The waiting batches of a client applied from nothing over what is confirmed
   */
  function shownAgain(c: MemoryClient, blocks: { getRows(name: string): BlockRows | undefined }) {
    const state = loadSummary(summarize(c.replica.confirmed), DRAWING);
    const serial = state.serial;
    for (const w of c.replica.waiting) {
      applyBatch(state, { ...w, serial: WAITING_SERIAL } as SequencedBatch, {
        schema: DRAWING,
        blocks,
        ahead: true,
      });
    }
    state.serial = serial;
    return summarize(state);
  }

  it('keeps a block as its first detach left it, of two that wait', () => {
    const blocks = { getRows: () => blockRowsOf(rowsOf(5)) };
    const hub = new MemorySequencer();
    hub.submit(setup([L1]));
    const a = new MemoryClient(hub, { schema: DRAWING, writer: A, blocks });
    a.receive();
    a.edit([attachOf(1, 2, 3, L1)], 'import');
    const detach: Operation = { type: 'detach', attach: recordId(A, 1) };
    a.edit([detach]);
    a.edit([detach]);
    const last = () => a.getShownSummary().blocks.map((b) => [b.attached, b.revision[2]]);
    expect(last()).toEqual([[false, 2]]);
    a.send();
    // The attach is confirmed, and the two that wait are applied again
    a.receive(2);
    expect(a.replica.waiting).toHaveLength(2);
    expect(last()).toEqual([[false, 2]]);
  });

  /** Two clients of a document of two attaches of one block */
  function two() {
    const blocks = { getRows: () => blockRowsOf(rowsOf(10)) };
    const hub = new MemorySequencer();
    hub.submit(setup([L1, L2]));
    const a = new MemoryClient(hub, { schema: DRAWING, writer: A, blocks });
    const b = new MemoryClient(hub, { schema: DRAWING, writer: B, blocks });
    syncClients(a, b);
    const attaches = [attachOf(1, 2, 3, L1), attachOf(3, 2, 6, L2)] as const;
    a.edit([...attaches], 'import');
    syncClients(a, b);
    return { a, b, attaches };
  }
  const attached = (c: MemoryClient) => c.getShownSummary().blocks.map((b) => b.attached);

  it('keeps an attach as its last waiting batch left it when another is made again', () => {
    const { a, b, attaches } = two();
    const set = (field: string): Operation => ({ type: 'set', id: rid(A, 3), field, value: 5 });
    a.edit([set('p.n'), { type: 'detach', attach: rid(A, 1) }]);
    a.edit([attaches[0]]);
    expect(attached(a)).toEqual([true, true]);
    // The first of the two is applied again for the row of the other attach
    b.edit([set('p.m')]);
    b.send();
    a.receive();
    expect(a.replica.waiting).toHaveLength(2);
    expect(a.getShownValue(rid(A, 3), 'p.m')).toBe(5);
    expect(attached(a)).toEqual([true, true]);
    syncClients(a, b);
    expect(attached(b)).toEqual([true, true]);
  });

  it('is what its waiting batches show applied again', () => {
    const fields = rowsOf(30);
    const blocks = { getRows: () => blockRowsOf(fields) };
    let compared = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const random = randomOf(seed * 7);
      const pick = (n: number) => Math.floor(random() * n);
      const hub = new MemorySequencer();
      hub.submit(setup([L1, L2]));
      const a = new MemoryClient(hub, { schema: DRAWING, writer: A, blocks });
      const b = new MemoryClient(hub, { schema: DRAWING, writer: B, blocks });
      syncClients(a, b);
      let next = 1;
      const imported: AttachOperation[] = [];
      const deletes: { id: string; condition: Condition }[] = [];
      const importSome = () => {
        const operations = Array.from({ length: 1 + pick(4) }, (_, k) => {
          const count = 1 + pick(5);
          const op = attachOf(next, count, pick(25), random() < 0.5 ? L1 : L2, `V${k + 1}V`);
          next += count;
          return op;
        });
        imported.push(...operations);
        a.edit(operations, 'import');
      };
      const editSome = (c: MemoryClient) => {
        if (imported.length === 0) return;
        const operations = Array.from({ length: 1 + pick(3) }, (): Operation => {
          const some = imported[pick(imported.length)] as AttachOperation;
          const id = recordId(A, some.first + pick(some.count));
          const what = random();
          if (what < 0.3) return { type: 'set', id, field: 'p.n', value: pick(1000) };
          if (what < 0.5) {
            return { type: 'place', id, parent: pick(2) ? L1 : L2, key: `k${pick(9) + 1}` };
          }
          if (what < 0.6) return { type: 'delete', id };
          const deleted = deletes[pick(deletes.length)];
          if (what < 0.7 && deleted) return { type: 'restore', ...deleted };
          return what < 0.87 ? { type: 'detach', attach: recordId(A, some.first) } : some;
        });
        try {
          const revision = { writer: c === a ? A : B, batchNumber: c.edit(operations) };
          for (const op of operations) {
            if (op.type === 'delete') deletes.push({ id: op.id, condition: { revision } });
          }
        } catch (e) {
          // What the writer sees skipped whole is not written
          if (!(e instanceof TsuzuriError) || e.code !== 'skipped') throw e;
        }
      };
      for (let k = 0; k < 60; k++) {
        const what = random();
        if (what < 0.2) importSome();
        else if (what < 0.45) editSome(a);
        else if (what < 0.6) editSome(b);
        else if (what < 0.65) b.edit([figure(rid(B, 1 + k), L1, `m${k + 1}V`)]);
        else if (what < 0.75) a.send();
        else if (what < 0.85) b.send();
        else if (what < 0.9) {
          // The sequencer refuses one it was not given yet
          const waiting = a.replica.waiting.filter((w) => a.replica.isUnsent(w.batchNumber));
          const some = waiting[pick(waiting.length)];
          if (some) a.replica.refuse(some.batchNumber, false, 'limit');
        } else {
          a.receive(a.replica.confirmed.serial + 1 + pick(3));
          b.receive();
        }
        const want = shownAgain(a, blocks);
        compared += a.replica.waiting.length > 0 ? 1 : 0;
        const shown = { ...a.getShownSummary(), serial: a.replica.confirmed.serial };
        expect(shown, `seed ${seed}, step ${k}`).toEqual(want);
      }
      syncClients(a, b);
      expect(a.getShownSummary()).toEqual(b.getShownSummary());
      expect(a.getShownSummary()).toEqual(a.getConfirmedSummary());
    }
    expect(compared).toBeGreaterThan(600);
  });
});

describe('the pages of a snapshot of rows of many parents', () => {
  const columns: Record<string, ColumnType> = {
    $elementDetails: 'value',
    $otherFields: 'value',
  };
  for (const [name, c] of Object.entries(FEATURES.kinds.feature?.columns ?? {})) {
    columns[name] = c.type;
    if (c.others !== undefined) columns[c.others] = 'value';
  }

  /** A document of rows of attaches and records of their own, under many layers, some written since */
  function documentOf(seed: number): MemoryRulesState {
    const random = randomOf(seed);
    const pick = (n: number) => Math.floor(random() * n);
    const state = new MemoryRulesState();
    const fields = rowsOf(50).map((r) => ({ ...r, type: 'Point' }));
    const context = { schema: FEATURES, blocks: { getRows: () => blockRowsOf(fields) } };
    const parents = Array.from({ length: 12 }, (_, i) => rid(S, 1 + i));
    let serial = 0;
    const write = (writer: string, operations: Operation[]) => {
      serial++;
      const batch = { serial, writer, batchNumber: serial, seen: serial - 1, purpose: 'edit' };
      return applyBatch(state, { ...batch, operations }, context);
    };
    write(
      S,
      parents.map((id, i) => ({
        type: 'create',
        id,
        kind: 'layer',
        place: { parent: null, key: `k${String(i + 10)}1` },
        fields: {},
      })),
    );
    let next = 1;
    const attaches = parents.map((parent, i) => {
      const count = 1 + pick(6);
      const op = attachOf(next, count, pick(44), parent, `V${i + 1}V`, 'feature');
      next += count;
      return op;
    });
    expect(write(A, attaches).skipped).toBeUndefined();
    // Only a writer of a server makes records of opaque ids
    const own = write(
      S,
      parents.map((parent, i) => ({
        type: 'create',
        id: i % 5 === 4 ? `opaque-${i}` : rid(B, 1 + i),
        kind: 'feature',
        place: { parent, key: `W${i + 1}V` },
        fields: { type: 'Point', 'p.n': -i },
      })),
    );
    expect(own.skipped).toBeUndefined();
    for (let k = 0; k < 40; k++) {
      const id = rid(A, 1 + pick(next - 1));
      const what = random();
      write(B, [
        what < 0.4
          ? { type: 'place', id, parent: parents[pick(12)] as string, key: `X${k + 1}V` }
          : what < 0.6
            ? { type: 'set', id, field: 'p.n', value: 100 + k }
            : what < 0.8
              ? { type: 'delete', id }
              : { type: 'detach', attach: rid(A, attaches[pick(12)]?.first as number) },
      ]);
    }
    return state;
  }

  /** The rows of a document in pages of `size`, in the order of the parents and of their keys */
  function pagesOf(state: RulesState, size: number): Page[] {
    const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const records = [...state.listRecordIds()]
      .map((id) => state.getRecord(id) as DocumentRecord)
      .filter((r) => r.kind === 'feature')
      .sort(
        (a, b) =>
          order(a.place?.parent ?? '', b.place?.parent ?? '') ||
          order(a.place?.key ?? '', b.place?.key ?? '') ||
          order(a.id, b.id),
      );
    const rows = records.map(
      (r): Row => ({ ...snapshotRow(FEATURES, r), parent: r.place?.parent ?? '' }) as Row,
    );
    const pages: Page[] = [];
    for (let at = 0; at < rows.length; at += size) {
      const bytes = writePage({
        place: { parent: '', stem: '', first: at },
        columns,
        rows: rows.slice(at, at + size),
      });
      pages.push(readPage(bytes));
    }
    return pages;
  }

  /** What the manifest of a snapshot of a document holds, its rows apart */
  function snapshotOf(state: RulesState): Snapshot {
    const summary = summarize(state);
    return {
      serial: summary.serial,
      inlineRecords: summary.records.filter((r) => r.kind !== 'feature'),
      inlineBulkRecords: [],
      blockStates: summary.blocks,
      blocks: [],
      sharedRows: [],
      summaryDigest: '',
      extra: {},
    };
  }

  it('read into the state of the document, held as pages or put one by one', () => {
    for (let seed = 1; seed <= 6; seed++) {
      const document = documentOf(seed);
      const want = summarize(document);
      for (const size of [1, 7, 1000]) {
        const pages = pagesOf(document, size);
        if (size > 1) expect(Math.max(...pages.map((p) => p.places.length))).toBeGreaterThan(2);
        const block = { entry: {}, kind: 'feature', summaryDigest: '' } as never;
        const held = snapshotState(snapshotOf(document), FEATURES);
        putSnapshotBlock(held, FEATURES, block, pages);
        // A state that does not hold the rows as pages takes each as a record
        const memory = snapshotState(snapshotOf(document), FEATURES);
        const oneByOne = new Proxy(memory, {
          get(target, name) {
            if (name === 'putSnapshotRows') return undefined;
            const value = Reflect.get(target, name, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        putSnapshotBlock(oneByOne, FEATURES, block, pages);
        const what = `seed ${seed}, pages of ${size}`;
        for (let i = 1; i <= 12; i++) {
          const parent = rid(S, i);
          const children = [...held.listChildIds(parent)].sort();
          expect(children, what).toEqual([...memory.listChildIds(parent)].sort());
          expect(children, what).toEqual(childrenOneByOne(document, parent));
        }
        for (const id of document.listRecordIds()) {
          expect(held.getRecordHead(id)?.parent, what).toBe(
            document.getRecord(id)?.place?.parent ?? null,
          );
        }
        expect(summarize(held), what).toEqual(want);
        expect(summarize(memory), what).toEqual(want);
        // A row written after is taken out of its page, and leaves the others of its parent
        const id = rid(A, 1);
        const moved = { ...held.getRecord(id), id } as DocumentRecord;
        const before = [...held.listChildIds(moved.place?.parent ?? null)];
        held.putRecord(id, { ...moved, place: { parent: L1, key: 'Z' } } as DocumentRecord);
        expect([...held.listChildIds(moved.place?.parent ?? null)].sort(), what).toEqual(
          before.filter((x) => x !== id).sort(),
        );
        expect([...held.listChildIds(L1)], what).toEqual([id]);
      }
    }
  });
});
