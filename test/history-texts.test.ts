// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The undo and the redo of the operations of texts (the protocol, section 10.2): an insert is put
 * back by a delete of the characters it made, a delete by a restore of the characters it made
 * tombstones, and a whole write of the field with the operations of its characters in the same
 * step by one set of the value before. What other writers did to the text stays
 */

import { describe, expect, it } from 'vitest';
import type { Operation } from '../src/batch.js';
import { elementId } from '../src/ids.js';
import { MemoryClient, MemorySequencer, syncClients } from '../src/testing.js';
import { A, B, DRAWING, L1, S, SETTINGS } from './scenarios/common.js';

function setup(...writers: string[]) {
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
  return { hub, clients: clients as [MemoryClient, MemoryClient] };
}

/** The characters of the name of the first layer, `Layer 1` */
const layer = (i: number) => elementId(S, 1, i);
const name = (c: MemoryClient) => c.getShownValue(L1, 'name');

const insert = (c: MemoryClient, at: { after?: string; before?: string }, text: string) => {
  const n = c.replica.nextBatchNumber;
  const op: Operation = {
    type: 'textInsert',
    id: L1,
    field: 'name',
    ...at,
    character: elementId(c.replica.writer, n, 0),
    text,
  };
  c.edit([op]);
  return n;
};

const del = (characters: string[]): Operation => ({
  type: 'textDelete',
  id: L1,
  field: 'name',
  characters,
});

describe('the undo of the operations of texts', () => {
  it('takes an insert back by a delete of its characters, and a redo brings them back', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients;
    const n = insert(a, { after: layer(6) }, ' abc');
    syncClients(a, b);
    // B adds among the characters of A
    insert(b, { after: elementId(A, n, 2) }, 'X');
    syncClients(a, b);
    expect(name(a)).toBe('Layer 1 abXc');
    expect(a.history.undo()).toBeTypeOf('number');
    const undo = a.replica.waiting.at(-1)?.operations;
    expect(undo?.length).toBe(1);
    expect(undo?.[0]?.type).toBe('textDelete');
    syncClients(a, b);
    expect(name(b)).toBe('Layer 1X');
    expect(a.history.redo()).toBeTypeOf('number');
    const redo = a.replica.waiting.at(-1)?.operations;
    expect(redo?.map((o) => o.type)).toEqual(['textRestore']);
    syncClients(a, b);
    expect([name(a), name(b)]).toEqual(['Layer 1 abXc', 'Layer 1 abXc']);
  });

  it('takes a delete back by a restore of the characters it made tombstones', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients;
    // B deletes one of them first: A's delete does not make it a tombstone
    b.edit([del([layer(2)])]);
    syncClients(a, b);
    a.edit([del([layer(1), layer(2), layer(3)])]);
    syncClients(a, b);
    expect(name(b)).toBe('Lr 1');
    expect(a.history.undo()).toBeTypeOf('number');
    const undo = a.replica.waiting.at(-1)?.operations[0] as Extract<
      Operation,
      { type: 'textRestore' }
    >;
    expect(undo.type).toBe('textRestore');
    expect([...undo.characters].sort()).toEqual([layer(1), layer(3)].sort());
    syncClients(a, b);
    expect(name(b)).toBe('Laer 1');
  });

  it('writes no character the field does not have, nor one taken back already', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients;
    const n = insert(a, { after: layer(6) }, 'ab');
    syncClients(a, b);
    // B deletes one of A's characters: A's undo deletes only the other
    b.edit([del([elementId(A, n, 0)])]);
    syncClients(a, b);
    expect(a.history.undo()).toBeTypeOf('number');
    const undo = a.replica.waiting.at(-1)?.operations[0] as Extract<
      Operation,
      { type: 'textDelete' }
    >;
    expect(undo.characters).toEqual([elementId(A, n, 1)]);
    syncClients(a, b);
    expect(name(b)).toBe('Layer 1');
    // B writes the name whole: a redo of A has no character of the field to bring back
    b.edit([{ type: 'set', id: L1, field: 'name', value: 'Roads' }]);
    syncClients(a, b);
    expect(a.history.redo()).toBe('unchanged');
    expect(name(a)).toBe('Roads');
  });

  it('puts back a whole write and the characters added in the same step by one set', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients;
    const n = a.replica.nextBatchNumber;
    a.edit([
      { type: 'set', id: L1, field: 'name', value: 'Roads' },
      {
        type: 'textInsert',
        id: L1,
        field: 'name',
        after: elementId(A, n, 4),
        character: elementId(A, n, 5),
        text: '!',
      },
    ]);
    syncClients(a, b);
    expect(name(b)).toBe('Roads!');
    expect(a.history.undo()).toBeTypeOf('number');
    expect(a.replica.waiting.at(-1)?.operations).toEqual([
      { type: 'set', id: L1, field: 'name', value: 'Layer 1' },
    ]);
    syncClients(a, b);
    expect(name(b)).toBe('Layer 1');
  });

  const waitingOps = (c: MemoryClient) => c.replica.waiting.at(-1)?.operations;

  for (const between of [true, false]) {
    it(`puts back a step that joins a whole write and a later insert by one set, synced between: ${between}`, () => {
      const { clients } = setup(A, B);
      const [a, b] = clients;
      const n = a.replica.nextBatchNumber;
      a.edit([{ type: 'set', id: L1, field: 'name', value: 'Lane' }]);
      if (between) syncClients(a, b);
      const m = a.replica.nextBatchNumber;
      a.history.edit(
        [
          {
            type: 'textInsert',
            id: L1,
            field: 'name',
            after: elementId(A, n, 3),
            character: elementId(A, m, 0),
            text: '!',
          },
        ],
        'edit',
        { join: true },
      );
      syncClients(a, b);
      expect(name(b)).toBe('Lane!');
      // The insert of the second batch goes with the whole write of the first: one set
      a.history.undo();
      expect(waitingOps(a)).toEqual([{ type: 'set', id: L1, field: 'name', value: 'Layer 1' }]);
      syncClients(a, b);
      expect(name(b)).toBe('Layer 1');
      a.history.redo();
      expect(waitingOps(a)).toEqual([{ type: 'set', id: L1, field: 'name', value: 'Lane!' }]);
      syncClients(a, b);
      expect([name(a), name(b)]).toEqual(['Lane!', 'Lane!']);
    });

    it(`puts back a step that joins an insert and a later whole write by one set of the value before the step, synced between: ${between}`, () => {
      const { clients } = setup(A, B);
      const [a, b] = clients;
      insert(a, { after: layer(6) }, '!');
      if (between) syncClients(a, b);
      a.history.edit([{ type: 'set', id: L1, field: 'name', value: 'Roads' }], 'edit', {
        join: true,
      });
      syncClients(a, b);
      expect(name(b)).toBe('Roads');
      a.history.undo();
      expect(waitingOps(a)).toEqual([{ type: 'set', id: L1, field: 'name', value: 'Layer 1' }]);
      syncClients(a, b);
      expect(name(b)).toBe('Layer 1');
      a.history.redo();
      expect(waitingOps(a)).toEqual([{ type: 'set', id: L1, field: 'name', value: 'Roads' }]);
      syncClients(a, b);
      expect([name(a), name(b)]).toEqual(['Roads', 'Roads']);
    });

    it(`puts back a step that joins a whole write of a shape and a later insert of a point by one set, synced between: ${between}`, () => {
      const { clients } = setup(A, B);
      const [a, b] = clients;
      const F = '1AAAAAAAAAAAA-1';
      const line = (...coordinates: number[][]) => ({ type: 'LineString', coordinates });
      a.history.write(
        [
          {
            type: 'create',
            id: F,
            kind: 'figure',
            place: { parent: L1, key: 'V' },
            fields: { geometry: line([0, 0], [1, 1]) },
          },
        ],
        'edit',
      );
      syncClients(a, b);
      const n = a.replica.nextBatchNumber;
      a.edit([{ type: 'set', id: F, field: 'geometry', value: line([5, 5], [6, 6]) }]);
      if (between) syncClients(a, b);
      const m = a.replica.nextBatchNumber;
      a.history.edit(
        [
          {
            type: 'vertexInsert',
            id: F,
            field: 'geometry',
            after: elementId(A, n, 1),
            element: elementId(A, m, 0),
            at: [7, 7],
          },
        ],
        'edit',
        { join: true },
      );
      syncClients(a, b);
      const geometry = (c: MemoryClient) => c.getShownValue(F, 'geometry');
      expect(geometry(b)).toEqual(line([5, 5], [6, 6], [7, 7]));
      a.history.undo();
      expect(waitingOps(a)).toEqual([
        { type: 'set', id: F, field: 'geometry', value: line([0, 0], [1, 1]) },
      ]);
      syncClients(a, b);
      expect(geometry(b)).toEqual(line([0, 0], [1, 1]));
      a.history.redo();
      expect(waitingOps(a)).toEqual([
        { type: 'set', id: F, field: 'geometry', value: line([5, 5], [6, 6], [7, 7]) },
      ]);
      syncClients(a, b);
      expect(geometry(b)).toEqual(line([5, 5], [6, 6], [7, 7]));
    });
  }
});
