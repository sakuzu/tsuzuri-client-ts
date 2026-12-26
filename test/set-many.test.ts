// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The operation of many records (`setMany`) beyond what the vectors of the protocol give: its
 * undo and redo by the history of a writer (the protocol, section 10.2), for every record of its
 * selection, rows of a block included
 */

import type { Value } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { applyBatch } from '../src/apply.js';
import type { Operation } from '../src/batch.js';
import { recordId } from '../src/ids.js';
import { MemoryRulesState } from '../src/store.js';
import { MemoryClient, MemorySequencer, syncClients } from '../src/testing.js';
import { A, B, DRAWING, figure, L1, S, SETTINGS } from './scenarios/common.js';
import { blockRowsOf } from './support/block-rows.js';

const F1 = recordId(A, 1);
const F2 = recordId(A, 2);
const F3 = recordId(A, 3);

const many = (ids: string[], field: string, value: Value): Operation => ({
  type: 'setMany',
  selection: { ids },
  field,
  value,
});

function drawing(...writers: string[]) {
  const hub = new MemorySequencer();
  hub.submit({
    writer: S,
    batchNumber: 1,
    seen: 0,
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
  });
  const clients = writers.map((w) => new MemoryClient(hub, { schema: DRAWING, writer: w }));
  syncClients(...clients);
  return clients;
}

const color = (c: MemoryClient, id: string) => c.getShownValue(id, 's.color');

describe('the history of a set-many', () => {
  it('puts back the field of each record by a set of its value before, and brings it back', () => {
    const [a, b] = drawing(A, B) as [MemoryClient, MemoryClient];
    a.history.write([figure(F1, L1, 'V', { 's.color': 'blue' }), figure(F2, L1, 'W', {})], 'edit');
    syncClients(a, b);
    a.edit([many([F1, F2], 's.color', 'red')]);
    syncClients(a, b);
    b.edit([{ type: 'set', id: F2, field: 's.color', value: 'green' }]);
    syncClients(a, b);
    a.history.undo();
    expect(a.replica.waiting.at(-1)?.operations).toEqual([
      { type: 'set', id: F2, field: 's.color' },
      { type: 'set', id: F1, field: 's.color', value: 'blue' },
    ]);
    syncClients(a, b);
    expect([color(b, F1), color(b, F2)]).toEqual(['blue', undefined]);
    a.history.redo();
    expect(a.replica.waiting.at(-1)?.operations).toEqual([
      { type: 'set', id: F1, field: 's.color', value: 'red' },
      { type: 'set', id: F2, field: 's.color', value: 'green' },
    ]);
    syncClients(a, b);
    expect([color(b, F1), color(b, F2)]).toEqual(['red', 'green']);
  });

  it('puts back only the records it changed, as the undo of a set that changed nothing', () => {
    const [a, b] = drawing(A, B) as [MemoryClient, MemoryClient];
    a.history.write(
      [figure(F1, L1, 'V', { 's.color': 'red' }), figure(F2, L1, 'W', { 's.color': 'blue' })],
      'edit',
    );
    syncClients(a, b);
    a.edit([many([F1, F2], 's.color', 'red')]);
    syncClients(a, b);
    b.edit([{ type: 'set', id: F1, field: 's.color', value: 'green' }]);
    syncClients(a, b);
    a.history.undo();
    expect(a.replica.waiting.at(-1)?.operations).toEqual([
      { type: 'set', id: F2, field: 's.color', value: 'blue' },
    ]);
    syncClients(a, b);
    expect([color(b, F1), color(b, F2)]).toEqual(['green', 'blue']);
    a.history.redo();
    expect(a.replica.waiting.at(-1)?.operations).toEqual([
      { type: 'set', id: F2, field: 's.color', value: 'red' },
    ]);
    syncClients(a, b);
    expect([color(b, F1), color(b, F2)]).toEqual(['green', 'red']);
  });

  it('treats a record that is not live it changed as a set kept in a tombstone', () => {
    const [a, b] = drawing(A, B) as [MemoryClient, MemoryClient];
    a.history.write(
      [figure(F1, L1, 'V', { 's.color': 'red' }), figure(F2, L1, 'W', { 's.color': 'blue' })],
      'edit',
    );
    a.history.write([{ type: 'delete', id: F2 }], 'edit');
    syncClients(a, b);
    a.edit([many([F1, F2], 's.color', 'red')]);
    syncClients(a, b);
    expect(a.received.at(-1)?.applied.operations.map((o) => o.status)).toEqual(['tombstoned']);
    // As the undo of a set of the record alone: nothing to write while the record is not live
    const waiting = a.replica.waiting.length;
    expect(a.history.undo()).toBe('unchanged');
    expect(a.replica.waiting.length).toBe(waiting);
    a.edit([{ type: 'set', id: F2, field: 's.color', value: 'green' }]);
    syncClients(a, b);
    expect(a.history.undo()).toBe('unchanged');
    expect(a.replica.waiting.length).toBe(waiting);
  });
});

describe('a set-many that waits', () => {
  /** Three records two clients hold */
  function written(): [MemoryClient, MemoryClient] {
    const [a, b] = drawing(A, B) as [MemoryClient, MemoryClient];
    const ops = [F1, F2, F3].map((id, i) =>
      figure(id, L1, 'VWX'.charAt(i), { 's.color': `c${i}` }),
    );
    a.history.write(ops, 'edit');
    syncClients(a, b);
    return [a, b];
  }

  const colors = (c: MemoryClient) => [F1, F2, F3].map((id) => color(c, id));

  it('holds no copy of the records of its selection, and shows them written', () => {
    const [a] = written();
    a.edit([many([F1, F2, F3], 's.color', 'red')]);
    expect(a.replica.shown.size).toBe(0);
    expect(a.replica.shown.holds(F1)).toBe(true);
    expect(colors(a)).toEqual(['red', 'red', 'red']);
    expect(a.replica.shown.getRecord(F1)?.writes.get('s.color')?.writer).toBe(A);
  });

  it('shows a record that held the value as it was, with no write of it', () => {
    const [a] = written();
    a.edit([many([F1, F2], 's.color', 'c1')]);
    expect(a.replica.shown.getRecord(F2)?.writes.has('s.color')).toBe(false);
    expect(a.replica.shown.getRecord(F1)?.writes.has('s.color')).toBe(true);
  });

  it('is under a later write of one of its records, and over an earlier one', () => {
    const [a, b] = written();
    a.edit([{ type: 'set', id: F1, field: 's.color', value: 'one' }]);
    a.edit([many([F1, F2], 's.color', 'red')]);
    a.edit([{ type: 'set', id: F2, field: 's.color', value: 'two' }]);
    a.edit([
      many([F2, F3], 's.color', 'green'),
      { type: 'set', id: F3, field: 's.color', value: 'three' },
    ]);
    expect(colors(a)).toEqual(['red', 'green', 'three']);
    syncClients(a, b);
    expect(colors(a)).toEqual(['red', 'green', 'three']);
    expect(colors(b)).toEqual(['red', 'green', 'three']);
  });

  it('stays over a batch of another writer, and ends with its own', () => {
    const [a, b] = written();
    b.edit([{ type: 'set', id: F2, field: 's.color', value: 'theirs' }]);
    b.send();
    a.edit([many([F1, F2, F3], 's.color', 'red')]);
    a.receive();
    expect(colors(a)).toEqual(['red', 'red', 'red']);
    syncClients(a, b);
    expect(colors(a)).toEqual(['red', 'red', 'red']);
    expect(colors(b)).toEqual(['red', 'red', 'red']);
    expect(a.replica.shown.size).toBe(0);
    expect(a.replica.shown.holds(F1)).toBe(false);
  });

  it('leaves the children and the ids of the records as they are', () => {
    const [a] = written();
    const children = [...a.replica.shown.listChildIds(L1)].sort();
    const ids = [...a.replica.shown.listRecordIds()].sort();
    a.edit([many([F1, F2], 's.color', 'red')]);
    expect([...a.replica.shown.listChildIds(L1)].sort()).toEqual(children);
    expect([...a.replica.shown.listRecordIds()].sort()).toEqual(ids);
  });

  it('is taken back with a batch dropped before it was sent', () => {
    const [a] = written();
    const { batchNumber: batch } = a.replica.write([many([F1, F2], 's.color', 'red')]);
    expect(a.replica.dropUnsent(batch)).toBe(true);
    expect(colors(a)).toEqual(['c0', 'c1', 'c2']);
    expect(a.replica.shown.holds(F1)).toBe(false);
  });
});

/**
 * A `deleteMany` or a `restoreMany` that waits is applied again to the records of its selection
 * when a batch before or after it that wrote them leaves the batches that wait (accepted, or
 * dropped), or a batch of another writer writes them: the records it names are among those it
 * writes
 */
describe('a delete-many or a restore-many that waits', () => {
  const live = (c: MemoryClient, id: string) =>
    c.getShownSummary().records.find((r) => r.id === id)?.live === true;
  const lives = (c: MemoryClient) => [F1, F2, F3].map((id) => live(c, id));
  const deleteMany = (ids: string[]): Operation => ({ type: 'deleteMany', selection: { ids } });
  const created = () => [F1, F2, F3].map((id, i) => figure(id, L1, 'VWX'.charAt(i), {}));

  it('stays applied over the records a batch before it created when that one is accepted', () => {
    const [a, b] = drawing(A, B) as [MemoryClient, MemoryClient];
    a.history.write(created(), 'edit');
    a.send();
    a.edit([deleteMany([F1, F2, F3])]);
    a.receive();
    expect(a.replica.waiting.length).toBe(1);
    expect(lives(a)).toEqual([false, false, false]);
    syncClients(a, b);
    expect(lives(a)).toEqual([false, false, false]);
    expect(lives(b)).toEqual([false, false, false]);
  });

  it('stays applied over the rows of an attach before it when that one is accepted', () => {
    const hub = new MemorySequencer();
    hub.submit({
      writer: S,
      batchNumber: 1,
      seen: 0,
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
    });
    const rows = [0, 1, 2].map((i) => ({ geometry: { type: 'Point', coordinates: [i, i] } }));
    const blocks = { getRows: (name: string) => blockRowsOf(name === 'blk' ? rows : undefined) };
    const a = new MemoryClient(hub, { schema: DRAWING, writer: A, blocks });
    syncClients(a);
    a.history.write(
      [
        {
          type: 'attach',
          block: 'blk',
          kind: 'figure',
          writer: A,
          first: 1,
          count: 3,
          parent: L1,
          key: 'V',
        },
      ],
      'import',
    );
    a.send();
    // The rows are named by the name of their attach, the id of its first record
    a.edit([{ type: 'deleteMany', selection: { rows: [[F1, [[0, 3]]]] } }]);
    a.receive();
    expect(a.replica.waiting.length).toBe(1);
    expect(lives(a)).toEqual([false, false, false]);
    syncClients(a);
    expect(lives(a)).toEqual([false, false, false]);
  });

  it('stays applied over the records a delete-many before it deleted when that one is accepted', () => {
    const [a, b] = drawing(A, B) as [MemoryClient, MemoryClient];
    a.history.write(created(), 'edit');
    syncClients(a, b);
    const n = a.edit([deleteMany([F1, F2, F3])]);
    a.send();
    a.edit([
      {
        type: 'restoreMany',
        selection: { ids: [F1, F2, F3] },
        condition: { revision: { writer: A, batchNumber: n } },
      },
    ]);
    a.receive();
    expect(a.replica.waiting.length).toBe(1);
    expect(lives(a)).toEqual([true, true, true]);
    syncClients(a, b);
    expect(lives(a)).toEqual([true, true, true]);
    expect(lives(b)).toEqual([true, true, true]);
  });

  it('stays applied over a record a batch of another writer wrote', () => {
    const [a, b] = drawing(A, B) as [MemoryClient, MemoryClient];
    a.history.write(created(), 'edit');
    syncClients(a, b);
    a.edit([deleteMany([F1, F2, F3])]);
    b.edit([{ type: 'set', id: F1, field: 's.color', value: 'theirs' }]);
    b.send();
    a.receive();
    expect(a.replica.waiting.length).toBe(1);
    expect(lives(a)).toEqual([false, false, false]);
    syncClients(a, b);
    expect(lives(a)).toEqual([false, false, false]);
    expect(lives(b)).toEqual([false, false, false]);
  });

  it('stays applied over a record a batch after it wrote when that one is dropped', () => {
    const [a] = drawing(A) as [MemoryClient];
    a.history.write(created(), 'edit');
    syncClients(a);
    a.edit([deleteMany([F1, F2, F3])]);
    const { batchNumber } = a.replica.write([
      { type: 'set', id: F1, field: 's.color', value: 'red' },
    ]);
    expect(a.replica.dropUnsent(batchNumber)).toBe(true);
    expect(lives(a)).toEqual([false, false, false]);
  });
});

describe('what a batch tells it wrote of each record', () => {
  it('names the targets of the records it wrote one by one, and leaves out those put whole', () => {
    const state = new MemoryRulesState();
    let serial = 0;
    const apply = (writer: string, operations: Operation[]) => {
      serial++;
      const b = { writer, batchNumber: serial, seen: 0, purpose: 'edit', operations, serial };
      return applyBatch(state, b, { schema: DRAWING });
    };
    apply(S, [
      { type: 'create', id: SETTINGS, kind: 'settings', fields: {} },
      { type: 'create', id: L1, kind: 'layer', place: { parent: null, key: 'V' }, fields: {} },
    ]);
    const made = apply(A, [figure(F1, L1, 'V', {}), figure(F2, L1, 'W', {})]);
    expect(made.written?.size).toBe(0);
    const written = apply(A, [
      many([F1, F2], 's.color', 'red'),
      { type: 'set', id: F2, field: 's.width', value: 2 },
      { type: 'place', id: F1, parent: L1, key: 'X' },
    ]);
    expect(written.written?.get(F1)).toEqual(new Set(['s.color', '$place']));
    expect(written.written?.get(F2)).toEqual(new Set(['s.color', 's.width']));
    const deleted = apply(A, [{ type: 'delete', id: F1 }]);
    expect(deleted.written?.get(F1)).toEqual(new Set(['$deleted']));
  });
});
