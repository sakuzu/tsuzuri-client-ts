// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The history of a writer: a step holds, for each of its targets, whether it is in effect or
 * taken back; an undo and a redo write only what they can, read operation by operation over the
 * shown state, and an undo or a redo that can write nothing sends nothing and still moves the
 * step (the protocol, section 10)
 */

import type { Value } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { Batch, Operation } from '../src/batch.js';
import { elementId, recordId } from '../src/ids.js';
import { MemoryClient, MemorySequencer, syncClients } from '../src/testing.js';
import { A, AXES, B, C, DRAWING, figure, L1, S, SETTINGS } from './scenarios/common.js';
import { blockRowsOf } from './support/block-rows.js';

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
  return { hub, clients };
}

const X = recordId(A, 1);
const v = (i: number) => elementId(A, 1, i);
const line = (): Value => ({
  type: 'LineString',
  coordinates: [
    [0, 0],
    [10, 0],
    [20, 0],
  ],
});
const coords = (c: MemoryClient, id = X) =>
  (c.getShownValue(id, 'geometry') as { coordinates: Value[] } | undefined)?.coordinates;
const live = (c: MemoryClient, id: string) =>
  c.getShownSummary().records.find((r) => r.id === id)?.live === true;
const moveV = (i: number, at: number[]): Operation => ({
  type: 'vertexMove',
  id: X,
  field: 'geometry',
  element: v(i),
  at,
});
const deleteV = (i: number): Operation => ({
  type: 'vertexDelete',
  id: X,
  field: 'geometry',
  element: v(i),
});

/** A writes a line X, sets its color (s0), then moves its point 1 (s1); everyone sees it */
function withSteps(...writers: string[]) {
  const t = setup(A, ...writers);
  const [a, ...others] = t.clients as [MemoryClient, ...MemoryClient[]];
  a.history.write([figure(X, L1, 'V', { geometry: line() })], 'edit');
  a.edit([{ type: 'set', id: X, field: 's.color', value: 'red' }]);
  a.edit([moveV(1, [10, 5])]);
  syncClients(...t.clients);
  return { ...t, a, others };
}

describe('the history of a writer, target by target', () => {
  it('S1: an undo that can write nothing moves the step and sends nothing', () => {
    const { a, others } = withSteps(B);
    const b = others[0] as MemoryClient;
    b.edit([deleteV(1)]);
    syncClients(a, b);
    const sent = a.replica.nextBatchNumber;
    expect(a.history.undo()).toBe('unchanged');
    expect(a.replica.waiting).toEqual([]);
    expect(a.replica.nextBatchNumber).toBe(sent);
    expect([a.history.undoStepCount, a.history.redoStepCount]).toEqual([1, 1]);
    // B brings the point back: it is where A moved it
    b.history.undo();
    syncClients(a, b);
    expect(coords(a)).toEqual([
      [0, 0],
      [10, 5],
      [20, 0],
    ]);
    // The redo can write nothing either (the move is in effect): the step goes back
    expect(a.history.redo()).toBe('unchanged');
    expect([a.history.undoStepCount, a.history.redoStepCount]).toEqual([2, 0]);
    // and the next undo takes the move back
    expect(a.history.undo()).toBeTypeOf('number');
    syncClients(a, b);
    expect(coords(b)).toEqual([
      [0, 0],
      [10, 0],
      [20, 0],
    ]);
  });

  it('S2: undos and redos of a step that can write nothing go there and back', () => {
    const { a, others } = withSteps(B);
    const b = others[0] as MemoryClient;
    b.edit([deleteV(1)]);
    syncClients(a, b);
    const values = (c: MemoryClient) =>
      c.getShownSummary().records.map((r) => [r.id, r.live, r.fields]);
    const before = values(a);
    expect(a.history.undo()).toBe('unchanged');
    expect(a.history.undo()).toBeTypeOf('number');
    expect(a.getShownValue(X, 's.color')).toBeUndefined();
    syncClients(a, b);
    expect(a.history.redo()).toBeTypeOf('number');
    expect(a.history.redo()).toBe('unchanged');
    syncClients(a, b);
    // The same values (the redo is a later write of the color)
    expect(values(a)).toEqual(before);
    expect([a.history.undoStepCount, a.history.redoStepCount]).toEqual([2, 0]);
  });

  it('S3: a redo of a point deleted after the undo moves the step, and the point stays taken back', () => {
    const { a, others } = withSteps(B);
    const b = others[0] as MemoryClient;
    a.history.undo();
    syncClients(a, b);
    b.edit([deleteV(1)]);
    syncClients(a, b);
    expect(a.history.redo()).toBe('unchanged');
    b.history.undo();
    syncClients(a, b);
    // The point comes back where the undo of A put it
    expect(coords(a)).toEqual([
      [0, 0],
      [10, 0],
      [20, 0],
    ]);
    // It is taken back still: the undo writes nothing, the redo brings the move back
    expect(a.history.undo()).toBe('unchanged');
    expect(a.history.redo()).toBeTypeOf('number');
    syncClients(a, b);
    expect(coords(b)).toEqual([
      [0, 0],
      [10, 5],
      [20, 0],
    ]);
  });

  it('S5: a step an undo could not write leaves the history with a new edit', () => {
    const { a, others } = withSteps(B);
    const b = others[0] as MemoryClient;
    b.edit([deleteV(1)]);
    syncClients(a, b);
    expect(a.history.undo()).toBe('unchanged');
    a.edit([{ type: 'set', id: X, field: 's.width', value: 2 }]);
    expect(a.history.canRedo).toBe(false);
    b.history.undo();
    syncClients(a, b);
    // The point comes back where A moved it, and the undo of A now takes back its new edit
    expect(coords(a)).toEqual([
      [0, 0],
      [10, 5],
      [20, 0],
    ]);
    a.history.undo();
    syncClients(a, b);
    expect(coords(b)).toEqual([
      [0, 0],
      [10, 5],
      [20, 0],
    ]);
    expect(b.getShownValue(X, 's.width')).toBeUndefined();
  });

  it('S4: an undo takes back what it can; the rest goes with the step and is taken back later', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    const x1 = recordId(A, 1);
    const x2 = recordId(A, 2);
    a.history.write([figure(x1, L1, 'V'), figure(x2, L1, 'W')], 'edit');
    a.edit([
      { type: 'set', id: x1, field: 'p.n', value: 1 },
      { type: 'set', id: x2, field: 'p.n', value: 1 },
    ]);
    syncClients(a, b);
    b.edit([{ type: 'delete', id: x2 }]);
    syncClients(a, b);
    expect(a.history.undo()).toBeTypeOf('number');
    syncClients(a, b);
    expect(a.getShownValue(x1, 'p.n')).toBeUndefined();
    // B brings X2 back: it has the value of A
    b.history.undo();
    syncClients(a, b);
    expect(a.getShownValue(x2, 'p.n')).toBe(1);
    // The redo brings X1 back, and the next undo takes both back
    a.history.redo();
    syncClients(a, b);
    expect(a.getShownValue(x1, 'p.n')).toBe(1);
    a.history.undo();
    syncClients(a, b);
    expect([b.getShownValue(x1, 'p.n'), b.getShownValue(x2, 'p.n')]).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('S7: a step taken back in two parts is brought back whole', () => {
    const { clients } = setup(A, B, C);
    const [a, b, c] = clients as [MemoryClient, MemoryClient, MemoryClient];
    const x1 = recordId(A, 1);
    const x2 = recordId(A, 2);
    a.history.write([figure(x1, L1, 'V'), figure(x2, L1, 'W')], 'edit');
    a.edit([
      { type: 'set', id: x1, field: 'p.n', value: 1 },
      { type: 'set', id: x2, field: 'p.n', value: 1 },
    ]);
    syncClients(a, b, c);
    b.edit([{ type: 'delete', id: x2 }]);
    syncClients(a, b, c);
    a.history.undo(); // takes back X1
    syncClients(a, b, c);
    c.edit([{ type: 'delete', id: x1 }]);
    syncClients(a, b, c);
    expect(a.history.redo()).toBe('unchanged'); // X1 is a tombstone
    b.history.undo();
    c.history.undo();
    syncClients(a, b, c);
    a.history.undo(); // takes back X2, X1 being taken back already
    syncClients(a, b, c);
    expect([a.getShownValue(x1, 'p.n'), a.getShownValue(x2, 'p.n')]).toEqual([
      undefined,
      undefined,
    ]);
    a.history.redo();
    syncClients(a, b, c);
    expect([c.getShownValue(x1, 'p.n'), c.getShownValue(x2, 'p.n')]).toEqual([1, 1]);
  });
});

describe('the undo of a delete, two writers deleting one record', () => {
  it('D1: the undo of the delete that came later writes nothing; the earlier brings it back', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    const f = recordId(A, 1);
    a.history.write([figure(f, L1, 'V')], 'edit');
    syncClients(a, b);
    a.edit([{ type: 'delete', id: f }]);
    b.edit([{ type: 'delete', id: f }]);
    a.send();
    b.send();
    syncClients(a, b);
    // The restore of B names its delete, which is not the last write of the tombstone
    expect(b.history.undo()).toBe('unchanged');
    expect(b.history.redoStepCount).toBe(1);
    expect(a.history.undo()).toBeTypeOf('number');
    syncClients(a, b);
    expect(live(b, f)).toBe(true);
    // The redo of B: its delete is in effect still, so it writes nothing
    expect(b.history.redo()).toBe('unchanged');
  });

  it('D2: an undo written before the delete came back, skipped by the rules, leaves it in effect', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    const f = recordId(A, 1);
    a.history.write([figure(f, L1, 'V')], 'edit');
    syncClients(a, b);
    a.edit([{ type: 'delete', id: f }]);
    a.send();
    b.edit([{ type: 'delete', id: f }]);
    b.send();
    // B takes its delete back before it comes back: B shows the restore
    expect(b.history.undo()).toBeTypeOf('number');
    expect(live(b, f)).toBe(true);
    syncClients(a, b);
    // The delete of A came first: the restore of B did not hold, and F stays deleted
    expect(live(b, f)).toBe(false);
    expect(b.received.at(-1)?.applied.operations.map((o) => o.status)).toEqual(['conditionFailed']);
    // The delete of B is in effect again: the redo writes nothing, the undo writes nothing either
    expect(b.history.redo()).toBe('unchanged');
    expect(b.history.undo()).toBe('unchanged');
  });

  it('D5: the undo of a delete of a record under a container another writer deleted writes nothing', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    const l = recordId(A, 1);
    const f = recordId(A, 2);
    a.history.write(
      [
        { type: 'create', id: l, kind: 'layer', place: { parent: null, key: 'W' } },
        figure(f, l, 'V'),
      ],
      'edit',
    );
    syncClients(a, b);
    a.edit([{ type: 'delete', id: l }]);
    b.edit([{ type: 'delete', id: f }]);
    syncClients(a, b);
    // L is deleted as B sees it: the restore of F is not written
    expect(b.history.undo()).toBe('unchanged');
    // A brings L back: F stays deleted, and B can take its delete back now
    a.history.undo();
    syncClients(a, b);
    expect([live(b, l), live(b, f)]).toEqual([true, false]);
    expect(b.history.redo()).toBe('unchanged');
    expect(b.history.undo()).toBeTypeOf('number');
    syncClients(a, b);
    expect(live(a, f)).toBe(true);
  });
});

describe('a container and a record in it deleted by one batch', () => {
  it('D6: the undo brings the container back with the record', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    const l = recordId(A, 1);
    const f = recordId(A, 2);
    a.history.write(
      [
        { type: 'create', id: l, kind: 'layer', place: { parent: null, key: 'W' } },
        figure(f, l, 'V'),
      ],
      'edit',
    );
    syncClients(a, b);
    a.edit([
      { type: 'delete', id: l },
      { type: 'delete', id: f },
    ]);
    syncClients(a, b);
    expect(a.received.at(-1)?.applied.operations.map((o) => o.status)).toEqual([
      'applied',
      'unchanged',
    ]);
    expect(a.history.undo()).toBeTypeOf('number');
    syncClients(a, b);
    expect([live(b, l), live(b, f)]).toEqual([true, true]);
  });
});

describe('the operations of an undo, read one after another', () => {
  const ids = [1, 2, 3, 4].map((n) => recordId(A, n));
  const [p, f1, f2, q] = ids as [string, string, string, string];
  const g = recordId(A, 5);
  /** The live records under a parent, in their order */
  const order = (c: MemoryClient, parent = L1) =>
    c.getShownSummary().order[parent]?.filter((id) => live(c, id));

  function withFour() {
    const { clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    a.history.write(
      [figure(p, L1, 'a'), figure(f1, L1, 'b'), figure(f2, L1, 'c'), figure(q, L1, 'd')],
      'edit',
    );
    syncClients(a, b);
    return { a, b };
  }

  it('a group taken back puts its records back where they were, in their order', () => {
    const { a, b } = withFour();
    a.edit([
      { type: 'create', id: g, kind: 'group', place: { parent: L1, key: 'b' } },
      { type: 'place', id: f1, parent: g, key: 'V' },
      { type: 'place', id: f2, parent: g, key: 'W' },
    ]);
    syncClients(a, b);
    expect(order(a)).toEqual([p, g, q]);
    a.history.undo();
    syncClients(a, b);
    expect(order(b)).toEqual([p, f1, f2, q]);
    expect(live(b, g)).toBe(false);
    a.history.redo();
    syncClients(a, b);
    expect(order(b)).toEqual([p, g, q]);
    expect(order(b, g)).toEqual([f1, f2]);
  });

  it('a group taken apart and taken back: the group comes back first, with its records', () => {
    const { a, b } = withFour();
    a.edit([
      { type: 'create', id: g, kind: 'group', place: { parent: L1, key: 'b' } },
      { type: 'place', id: f1, parent: g, key: 'V' },
      { type: 'place', id: f2, parent: g, key: 'W' },
    ]);
    a.edit([
      { type: 'place', id: f1, parent: L1, key: 'b' },
      { type: 'place', id: f2, parent: L1, key: 'bV' },
      { type: 'delete', id: g },
    ]);
    syncClients(a, b);
    a.history.undo();
    syncClients(a, b);
    expect(live(b, g)).toBe(true);
    expect(order(b, g)).toEqual([f1, f2]);
  });

  it('an undo moves nothing into a container its writer sees deleted', () => {
    const { a, b } = withFour();
    const l2 = recordId(B, 1);
    b.edit([{ type: 'create', id: l2, kind: 'layer', place: { parent: null, key: 'W' } }]);
    syncClients(a, b);
    a.edit([{ type: 'place', id: f1, parent: l2, key: 'V' }]);
    syncClients(a, b);
    b.edit([{ type: 'delete', id: l1Of(b) }]);
    syncClients(a, b);
    // L1, where F1 was, is deleted as A sees it: the move back is not written
    expect(a.history.undo()).toBe('unchanged');
  });

  function l1Of(_c: MemoryClient): string {
    return L1;
  }
});

describe('the undo or the redo of a step not sent', () => {
  it('a redo after an undo not sent drops the undo', () => {
    const { clients } = setup(A);
    const a = clients[0] as MemoryClient;
    a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.3 }]);
    syncClients(a);
    expect(a.history.undo()).toBeTypeOf('number');
    expect(a.replica.waiting.length).toBe(1);
    expect(a.history.redo()).toBe('dropped');
    expect(a.replica.waiting).toEqual([]);
    expect(a.getShownValue(L1, 'opacity')).toBe(0.3);
    // The step is as it was: the next undo takes it back
    expect(a.history.undo()).toBeTypeOf('number');
    expect(a.getShownValue(L1, 'opacity')).toBeUndefined();
  });
});

describe('the redo of a step dropped before it was sent, of what it made itself', () => {
  const at = (b: MemoryClient) => b.replica.nextBatchNumber;
  const insert = (b: MemoryClient, x: number): string => {
    const element = elementId(B, at(b), 0);
    b.edit([{ type: 'vertexInsert', id: X, field: 'geometry', after: v(1), element, at: [x, 1] }]);
    return element;
  };

  it('puts back a point added, and the move of it, again and again', () => {
    const { a, others } = withSteps(B);
    const b = others[0] as MemoryClient;
    b.goOffline();
    const element = insert(b, 12);
    b.edit([{ type: 'vertexMove', id: X, field: 'geometry', element, at: [13, 3] }]);
    const before = coords(b);
    for (let i = 0; i < 3; i++) {
      expect([b.history.undo(), b.history.undo()]).toEqual(['dropped', 'dropped']);
      expect(coords(b)).toHaveLength(3);
      expect(b.history.redo()).toBeTypeOf('number');
      expect(coords(b)?.[2]).toEqual([12, 1]);
      expect(b.history.redo()).toBeTypeOf('number');
      expect(coords(b)).toEqual(before);
    }
    b.goOnline();
    syncClients(a, b);
    expect(coords(a)).toEqual(before);
    expect(b.replica.unapplied).toEqual([]);
    b.history.undo();
    b.history.undo();
    syncClients(a, b);
    expect(coords(a)).toHaveLength(3);
  });

  it('puts back the characters written', () => {
    const { clients } = setup(A);
    const a = clients[0] as MemoryClient;
    a.goOffline();
    const character = elementId(A, at(a), 0);
    a.edit([
      {
        type: 'textInsert',
        id: L1,
        field: 'name',
        after: elementId(S, 1, 6),
        character,
        text: ' ab',
      },
    ]);
    a.edit([
      { type: 'textDelete', id: L1, field: 'name', characters: [elementId(A, at(a) - 1, 1)] },
    ]);
    expect(a.getShownValue(L1, 'name')).toBe('Layer 1 b');
    expect([a.history.undo(), a.history.undo()]).toEqual(['dropped', 'dropped']);
    a.history.redo();
    expect(a.getShownValue(L1, 'name')).toBe('Layer 1 ab');
    a.history.redo();
    expect(a.getShownValue(L1, 'name')).toBe('Layer 1 b');
  });

  it('is let go of when what it wrote was refused since, and the step under it is redone', () => {
    const { clients } = setup(A);
    const a = clients[0] as MemoryClient;
    a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.3 }]);
    a.edit([figure(X, L1, 'V')]);
    a.replica.takeOutgoing();
    a.edit([{ type: 'set', id: X, field: 'p.n', value: 1 }]);
    a.edit([{ type: 'set', id: L1, field: 'visible', value: false }]);
    expect([a.history.undo(), a.history.undo()]).toEqual(['dropped', 'dropped']);
    a.replica.refuse(2, false, 'limit');
    a.history.forgetBatch(2);
    expect(a.history.redoStepCount).toBe(2);
    expect(a.history.redo()).toBe('unchanged');
    expect(a.history.redoStepCount).toBe(1);
    expect(a.history.redo()).toBeTypeOf('number');
    expect(a.getShownValue(L1, 'visible')).toBe(false);
  });

  it('is forgotten with the steps that name what it made, once the writer id changes', () => {
    const { others } = withSteps(B);
    const b = others[0] as MemoryClient;
    b.goOffline();
    const element = insert(b, 12);
    b.edit([{ type: 'vertexMove', id: X, field: 'geometry', element, at: [13, 3] }]);
    b.history.undo();
    b.history.undo();
    expect(b.history.redoStepCount).toBe(2);
    b.history.changeWriter(b.replica.changeWriter('1DDDDDDDDDDDD', { reason: 'writerInUse' }));
    expect(b.history.redoStepCount).toBe(0);
  });
});

describe('the value a step puts back, an earlier batch of its writer waiting still', () => {
  it('is the one of the document, not the one of the batch that waits', () => {
    const { hub, clients } = setup(A);
    const a = clients[0] as MemoryClient;
    const opacity = (value: number) => a.edit([{ type: 'set', id: L1, field: 'opacity', value }]);
    opacity(0.1);
    syncClients(a);
    const second = opacity(0.2);
    opacity(0.3);
    // The second is refused, which the client does not hear before the third comes
    const sent = a.replica.takeOutgoing();
    hub.submit(sent[1] as Batch);
    a.receive();
    expect(a.replica.waiting.map((b) => b.batchNumber)).toEqual([second]);
    a.replica.refuse(second, false, 'unverifiable');
    a.history.undo();
    expect(a.getShownValue(L1, 'opacity')).toBe(0.1);
  });
});

describe('a step one of whose batches is refused', () => {
  const D = '1DDDDDDDDDDDD';
  const Y = recordId(A, 2);
  const R = recordId(A, 3);
  /** Two figures of another step, then a step of two batches: one makes R, one deletes the two */
  const merged = () => {
    const { hub, clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    a.edit([figure(X, L1, 'V'), figure(Y, L1, 'W')]);
    syncClients(a, b);
    const make = a.history.edit([figure(R, L1, 'X')]);
    const drop = a.history.edit(
      [
        { type: 'delete', id: X },
        { type: 'delete', id: Y },
      ],
      'edit',
      { join: true },
    );
    return { hub, a, b, make, drop };
  };
  const refuse = (c: MemoryClient, n: number) => {
    c.replica.refuse(n, false, 'limit');
    c.history.forgetBatch(n);
  };
  const shown = (c: MemoryClient) => [X, Y, R].map((id) => live(c, id));
  const counts = (c: MemoryClient) => [c.history.undoStepCount, c.history.redoStepCount];

  it('takes back and makes again the batch left, the first one refused', () => {
    const { a, b, make } = merged();
    refuse(a, make);
    expect(shown(a)).toEqual([false, false, false]);
    expect(counts(a)).toEqual([2, 0]);
    syncClients(a, b);
    expect(counts(a)).toEqual([2, 0]);
    a.history.undo();
    syncClients(a, b);
    expect([shown(a), shown(b)]).toEqual([
      [true, true, false],
      [true, true, false],
    ]);
    a.history.redo();
    syncClients(a, b);
    expect([shown(a), shown(b)]).toEqual([
      [false, false, false],
      [false, false, false],
    ]);
    a.history.undo();
    syncClients(a, b);
    expect(shown(b)).toEqual([true, true, false]);
  });

  it('takes back the batch left while it waits, sent already', () => {
    const { hub, a, b, make } = merged();
    const sent = a.replica.takeOutgoing();
    refuse(a, make);
    a.history.undo();
    expect(shown(a)).toEqual([true, true, false]);
    hub.submit(sent[1] as Batch);
    syncClients(a, b);
    expect([shown(a), shown(b)]).toEqual([
      [true, true, false],
      [true, true, false],
    ]);
  });

  it('takes back the batch left, the last one refused', () => {
    const { a, b, drop } = merged();
    refuse(a, drop);
    expect(shown(a)).toEqual([true, true, true]);
    a.history.undo();
    syncClients(a, b);
    expect(shown(b)).toEqual([true, true, false]);
  });

  it('leaves the history once both are refused', () => {
    const { a, make, drop } = merged();
    refuse(a, make);
    refuse(a, drop);
    expect(counts(a)).toEqual([1, 0]);
    expect(shown(a)).toEqual([true, true, false]);
  });

  it('is taken back again when the undo written before the refusal was skipped whole', () => {
    const { hub, a, b, make } = merged();
    a.replica.takeOutgoing();
    a.history.undo();
    const sent = [...a.replica.waiting];
    a.replica.takeOutgoing();
    // The undo deletes what the batch refused made: it is skipped whole
    refuse(a, make);
    expect(counts(a)).toEqual([1, 1]);
    for (const batch of sent.slice(1)) hub.submit(batch);
    syncClients(a, b);
    expect([shown(a), shown(b)]).toEqual([
      [false, false, false],
      [false, false, false],
    ]);
    // Its marks are those of before the undo: nothing to make again, then the batch left to undo
    expect(a.history.redo()).toBe('unchanged');
    a.history.undo();
    syncClients(a, b);
    expect(shown(b)).toEqual([true, true, false]);
  });

  it('is in effect after an undo and a redo that were both skipped whole', () => {
    const { hub, a, b, make } = merged();
    a.replica.takeOutgoing();
    a.history.undo();
    a.replica.takeOutgoing();
    a.history.redo();
    const sent = [...a.replica.waiting];
    a.replica.takeOutgoing();
    expect(sent).toHaveLength(4);
    refuse(a, make);
    for (const batch of sent.slice(1)) hub.submit(batch);
    syncClients(a, b);
    expect(shown(b)).toEqual([false, false, false]);
    expect(counts(a)).toEqual([2, 0]);
    expect(a.history.undo()).toBeTypeOf('number');
    syncClients(a, b);
    expect([shown(a), shown(b)]).toEqual([
      [true, true, false],
      [true, true, false],
    ]);
  });

  for (const when of ['waiting', 'come back'] as const) {
    it(`puts a field both wrote back to the value before the step, the later one ${when}`, () => {
      const { hub, clients } = setup(A);
      const a = clients[0] as MemoryClient;
      const opacity = (value: number, join: boolean) =>
        a.history.edit([{ type: 'set', id: L1, field: 'opacity', value }], 'edit', { join });
      opacity(0.1, false);
      syncClients(a);
      const first = opacity(0.2, false);
      opacity(0.3, true);
      const sent = a.replica.takeOutgoing();
      refuse(a, first);
      if (when === 'come back') hub.submit(sent[1] as Batch);
      a.receive();
      a.history.undo();
      expect(a.getShownValue(L1, 'opacity')).toBe(0.1);
    });
  }

  it('leaves the history when what is left changed nothing, once it came back', () => {
    const { hub, clients } = setup(A);
    const a = clients[0] as MemoryClient;
    a.edit([figure(X, L1, 'V')]);
    syncClients(a);
    const first = a.history.edit([{ type: 'delete', id: X }]);
    // The delete of a tombstone changes nothing as it is made, and takes effect without the first
    a.history.edit([{ type: 'delete', id: X }], 'edit', { join: true });
    const sent = a.replica.takeOutgoing();
    refuse(a, first);
    expect(counts(a)).toEqual([2, 0]);
    hub.submit(sent[1] as Batch);
    a.receive();
    expect(counts(a)).toEqual([2, 0]);
    a.history.undo();
    syncClients(a);
    expect(live(a, X)).toBe(true);
  });

  it('leaves the history when what is left names what the batch refused made', () => {
    const { hub, clients } = setup(A);
    const a = clients[0] as MemoryClient;
    a.edit([figure(X, L1, 'V', { geometry: line() })]);
    syncClients(a);
    const insertAfter = (batch: number, after: string, x: number): Operation => ({
      type: 'vertexInsert',
      id: X,
      field: 'geometry',
      element: elementId(A, batch, 0),
      after,
      at: [x, 0],
    });
    const n = a.replica.nextBatchNumber;
    const first = a.history.edit([insertAfter(n, v(2), 30)]);
    a.history.edit(
      [{ type: 'vertexMove', id: X, field: 'geometry', element: elementId(A, n, 0), at: [31, 0] }],
      'edit',
      { join: true },
    );
    const sent = a.replica.takeOutgoing();
    refuse(a, first);
    hub.submit(sent[1] as Batch);
    a.receive();
    expect(counts(a)).toEqual([1, 0]);
  });

  describe('a redo written before the refusal, which writes the batch refused', () => {
    /** A step of two batches: one deletes X, the other Y */
    const twoDeletes = () => {
      const { hub, clients } = setup(A, B);
      const [a, b] = clients as [MemoryClient, MemoryClient];
      a.edit([figure(X, L1, 'V'), figure(Y, L1, 'W')]);
      syncClients(a, b);
      const first = a.history.edit([{ type: 'delete', id: X }]);
      const second = a.history.edit([{ type: 'delete', id: Y }], 'edit', { join: true });
      return { hub, a, b, first, second };
    };
    const both = (c: MemoryClient) => [live(c, X), live(c, Y)];
    /** Refuses a batch, and gives the others that wait to the sequencer */
    const deliver = (hub: MemorySequencer, a: MemoryClient, b: MemoryClient, refused: number[]) => {
      a.replica.takeOutgoing();
      const sent = a.replica.waiting.filter((w) => !refused.includes(w.batchNumber));
      for (const n of refused) refuse(a, n);
      for (const batch of sent) hub.submit(batch);
      syncClients(a, b);
    };

    for (const all of [false, true]) {
      it(`is taken back by the next undo, ${all ? 'both batches' : 'the first batch'} refused`, () => {
        const { hub, a, b, first, second } = twoDeletes();
        a.replica.takeOutgoing();
        a.history.undo();
        a.replica.takeOutgoing();
        a.history.redo();
        deliver(hub, a, b, all ? [first, second] : [first]);
        expect([both(a), both(b)]).toEqual([
          [false, false],
          [false, false],
        ]);
        a.history.undo();
        syncClients(a, b);
        expect([both(a), both(b)]).toEqual([
          [true, true],
          [true, true],
        ]);
        // Taken back, the batch refused is no longer of the step
        expect(counts(a)).toEqual(all ? [1, 0] : [1, 1]);
        if (all) return;
        a.history.redo();
        syncClients(a, b);
        expect([both(a), both(b)]).toEqual([
          [true, false],
          [true, false],
        ]);
      });
    }

    it('is taken back by an undo written before the refusal too', () => {
      const { hub, a, b, first } = twoDeletes();
      a.replica.takeOutgoing();
      for (const back of ['undo', 'redo', 'undo'] as const) {
        a.history[back]();
        a.replica.takeOutgoing();
      }
      deliver(hub, a, b, [first]);
      expect(both(b)).toEqual([true, true]);
      a.history.redo();
      syncClients(a, b);
      expect(both(b)).toEqual([true, false]);
    });

    it('is not made again by a redo written before the undo that takes it back is answered', () => {
      const { hub, a, b, first } = twoDeletes();
      a.replica.takeOutgoing();
      a.history.undo();
      a.replica.takeOutgoing();
      a.history.redo();
      deliver(hub, a, b, [first]);
      a.history.undo();
      a.replica.takeOutgoing();
      const back = a.replica.waiting.at(-1) as Batch;
      a.history.redo();
      hub.submit(back);
      syncClients(a, b);
      expect([both(a), both(b)]).toEqual([
        [true, false],
        [true, false],
      ]);
    });

    it('leaves the history with its step when the redo is dropped before it is sent', () => {
      const { hub, a, first, second } = twoDeletes();
      a.replica.takeOutgoing();
      a.history.undo();
      a.replica.takeOutgoing();
      const back = a.replica.waiting.at(-1) as Batch;
      a.history.redo();
      refuse(a, first);
      refuse(a, second);
      hub.submit(back);
      a.receive();
      expect(a.history.undo()).toBe('dropped');
      expect(both(a)).toEqual([true, true]);
      expect(counts(a)).toEqual([1, 0]);
    });

    it('puts a value back', () => {
      const { hub, clients } = setup(A, B);
      const [a, b] = clients as [MemoryClient, MemoryClient];
      a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.1 }]);
      syncClients(a, b);
      const first = a.history.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.2 }]);
      a.history.edit([{ type: 'set', id: L1, field: 'visible', value: false }], 'edit', {
        join: true,
      });
      a.replica.takeOutgoing();
      a.history.undo();
      a.replica.takeOutgoing();
      a.history.redo();
      deliver(hub, a, b, [first]);
      expect(b.getShownValue(L1, 'opacity')).toBe(0.2);
      a.history.undo();
      syncClients(a, b);
      expect(b.getShownValue(L1, 'opacity')).toBe(0.1);
      expect(b.getShownValue(L1, 'visible')).toBeUndefined();
    });

    it('is of the step no more once the redo is refused too', () => {
      const { hub, a, b, first } = twoDeletes();
      a.replica.takeOutgoing();
      a.history.undo();
      a.replica.takeOutgoing();
      const redo = a.history.redo() as number;
      deliver(hub, a, b, [first, redo]);
      expect(both(b)).toEqual([true, true]);
      // The step is on the side of the undo, taken back already
      expect(a.history.undo()).toBe('unchanged');
      a.history.redo();
      syncClients(a, b);
      expect(both(b)).toEqual([true, false]);
    });

    it('is taken back after the waiting batches were made again under a new writer id', () => {
      const { a, b, first } = twoDeletes();
      a.replica.takeOutgoing();
      a.history.undo();
      a.replica.takeOutgoing();
      a.history.redo();
      a.replica.takeOutgoing();
      refuse(a, first);
      a.history.changeWriter(a.replica.changeWriter(D, { reason: 'writerInUse' }));
      syncClients(a, b);
      expect(both(b)).toEqual([false, false]);
      a.history.undo();
      syncClients(a, b);
      expect([both(a), both(b)]).toEqual([
        [true, true],
        [true, true],
      ]);
    });
  });

  for (const undone of [false, true]) {
    it(`keeps the part a new writer id makes again${undone ? ', its undo not made again' : ''}`, () => {
      const { clients } = setup(A, B);
      const [a, b] = clients as [MemoryClient, MemoryClient];
      a.edit([figure(X, L1, 'V'), figure(Y, L1, 'W')]);
      syncClients(a, b);
      const L2 = recordId(A, 4);
      const layer = a.edit([
        { type: 'create', id: L2, kind: 'layer', place: { parent: null, key: 'W' } },
      ]);
      a.history.edit([figure(R, L2, 'V')]);
      const drops = [X, Y].map((id): Operation => ({ type: 'delete', id }));
      a.history.edit(drops, 'edit', { join: true });
      a.replica.takeOutgoing();
      if (undone) a.history.undo();
      a.replica.takeOutgoing();
      // Without the layer, the batch that makes R is not made again, nor an undo that deletes R
      refuse(a, layer);
      const change = a.replica.changeWriter(D, { reason: 'writerInUse' });
      expect(change.failed).toHaveLength(undone ? 2 : 1);
      a.history.changeWriter(change);
      syncClients(a, b);
      expect([shown(a), shown(b)]).toEqual([
        [false, false, false],
        [false, false, false],
      ]);
      expect(counts(a)).toEqual(undone ? [1, 1] : [2, 0]);
      if (undone) expect(a.history.redo()).toBe('unchanged');
      expect(a.history.undo()).toBeTypeOf('number');
      syncClients(a, b);
      expect([shown(a), shown(b)]).toEqual([
        [true, true, false],
        [true, true, false],
      ]);
    });
  }
});

describe('an undo that was applied in part, or refused', () => {
  it('leaves what it did not take back to the next undo, the redo after it refused', () => {
    const { hub, clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    a.edit([figure(X, L1, 'V')]);
    syncClients(a, b);
    a.edit([
      { type: 'delete', id: X },
      { type: 'set', id: L1, field: 'opacity', value: 0.5 },
    ]);
    for (const back of ['undo', 'redo', 'undo', 'redo'] as const) {
      a.replica.takeOutgoing();
      a.history[back]();
    }
    a.replica.takeOutgoing();
    const [edit, undo, redo, again, last] = [...a.replica.waiting] as Batch[];
    const refuse = (batch: Batch | undefined) => {
      a.replica.refuse((batch as Batch).batchNumber, false, 'limit');
      a.history.forgetBatch((batch as Batch).batchNumber);
    };
    hub.submit(edit as Batch);
    a.receive();
    refuse(undo);
    // The redo finds the figure deleted, and the undo after it names the redo: it does not bring it back
    hub.submit(redo as Batch);
    a.receive();
    hub.submit(again as Batch);
    a.receive();
    refuse(last);
    syncClients(a, b);
    expect([live(b, X), b.getShownValue(L1, 'opacity')]).toEqual([false, undefined]);
    expect(a.history.undo()).toBeTypeOf('number');
    syncClients(a, b);
    expect([live(a, X), live(b, X)]).toEqual([true, true]);
  });
});

describe('a new writer id', () => {
  it('makes again in their order the two steps of a step taken back, cut by the change', () => {
    const { hub, clients } = setup(A);
    const a = clients[0] as MemoryClient;
    a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.1 }]);
    syncClients(a);
    a.history.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.3 }]);
    a.history.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.6 }], 'edit', { join: true });
    const [first] = a.replica.takeOutgoing();
    a.history.undo();
    a.replica.takeOutgoing();
    // The first batch is accepted under the writer id before, the others are made again
    hub.submit(first as Batch);
    a.receive();
    a.history.changeWriter(a.replica.changeWriter('1DDDDDDDDDDDD', { reason: 'writerInUse' }));
    syncClients(a);
    const opacity = () => a.getShownValue(L1, 'opacity');
    expect([opacity(), a.history.redoStepCount]).toEqual([0.1, 2]);
    for (let i = 0; i < 2; i++) {
      a.history.redo();
      syncClients(a);
    }
    expect(opacity()).toBe(0.6);
    for (let i = 0; i < 2; i++) {
      a.history.undo();
      syncClients(a);
    }
    expect(opacity()).toBe(0.1);
  });

  it('does not take a mark set before it for one of a batch that took the same number', () => {
    const F = recordId(B, 1);
    /** What the undo and the redo do at the end, with the writer id changed on the way or not */
    const play = (change: boolean) => {
      const { hub, clients } = setup(A, B);
      const [a, b] = clients as [MemoryClient, MemoryClient];
      b.edit([figure(F, L1, 'V')]);
      syncClients(a, b);
      a.history.edit([
        { type: 'delete', id: F },
        { type: 'set', id: L1, field: 'opacity', value: 0.5 },
      ]);
      syncClients(a, b);
      const restore = (writer: string, batchNumber: number) =>
        b.edit([{ type: 'restore', id: F, condition: { revision: { writer, batchNumber } } }]);
      const send = () => {
        for (const batch of b.replica.takeOutgoing()) hub.submit(batch);
        b.receive();
      };
      restore(A, 1);
      send();
      const deleted = b.edit([{ type: 'delete', id: F }]);
      send();
      for (const back of ['undo', 'redo', 'undo', 'redo'] as const) {
        a.history[back]();
        a.replica.takeOutgoing();
      }
      // The undo is accepted, and the writer id changes before the undo comes back
      const undo = a.replica.waiting[0] as Batch;
      const answer = hub.submit(undo) as { serial: number };
      a.replica.accept(undo.batchNumber, answer.serial);
      if (change) {
        a.history.changeWriter(a.replica.changeWriter('1DDDDDDDDDDDD', { reason: 'writerInUse' }));
      }
      a.receive();
      restore(B, deleted);
      send();
      const waiting = [...a.replica.waiting] as Batch[];
      const last = waiting.pop() as Batch;
      for (const batch of waiting) {
        hub.submit(batch);
        a.receive();
      }
      a.replica.refuse(last.batchNumber, false, 'limit');
      a.history.forgetBatch(last.batchNumber);
      syncClients(a, b);
      return (['undo', 'redo'] as const).map((back) => {
        const made = a.history[back]() !== 'unchanged';
        syncClients(a, b);
        return [made, live(b, F), b.getShownValue(L1, 'opacity')];
      });
    };
    expect(play(true)).toEqual(play(false));
    expect(play(true).at(-1)).toEqual([true, false, 0.5]);
  });

  it('after writer-in-use, every later batch names the writer id before, and the steps follow', () => {
    const { clients } = setup(A);
    const a = clients[0] as MemoryClient;
    a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.3 }]);
    syncClients(a);
    const change = a.replica.changeWriter('1DDDDDDDDDDDD', { reason: 'writerInUse' });
    a.history.changeWriter(change);
    a.edit([{ type: 'set', id: L1, field: 'visible', value: false }]);
    expect(a.replica.waiting.map((w) => w.previousWriters)).toEqual([[A]]);
    syncClients(a);
    a.history.undo();
    a.history.undo();
    syncClients(a);
    expect([a.getShownValue(L1, 'opacity'), a.getShownValue(L1, 'visible')]).toEqual([
      undefined,
      undefined,
    ]);
  });

  describe('with batches the sequencer accepted before, not applied yet', () => {
    const D = '1DDDDDDDDDDDD';
    const f = recordId(A, 1);
    const g = recordId(A, 2);
    /** The client B under the writer id D, its batches of B kept with the serials given */
    const change = (b: MemoryClient, serials: readonly number[]) => {
      for (const [i, serial] of serials.entries()) b.replica.accept(i + 1, serial);
      const made = b.replica.changeWriter(D, { reason: 'writerInUse' });
      b.history.changeWriter(made);
      return made.batches.map((batch) => batch.batchNumber);
    };

    it('takes back the batch made again under the number of one of them, then that one', () => {
      const { clients } = setup(A, B);
      const [a, b] = clients as [MemoryClient, MemoryClient];
      a.edit([{ type: 'set', id: L1, field: 'name', value: 'n' }]);
      a.send();
      b.edit([figure(recordId(B, 1), L1, 'V')]);
      b.send();
      b.edit([figure(recordId(B, 2), L1, 'W')]);
      expect(change(b, [3])).toEqual([1]);
      syncClients(a, b);
      const shown = () => [live(b, recordId(B, 1)), live(b, recordId(D, 1))];
      expect(shown()).toEqual([true, true]);
      expect(b.history.undo()).toBeTypeOf('number');
      expect(shown()).toEqual([true, false]);
      expect(b.history.undo()).toBeTypeOf('number');
      expect(shown()).toEqual([false, false]);
      syncClients(a, b);
      expect(shown()).toEqual([false, false]);
    });

    it('keeps the step of the batch made again under the number of one skipped whole', () => {
      const { hub, clients } = setup(A, B);
      const [a, b] = clients as [MemoryClient, MemoryClient];
      const id = recordId(B, 1);
      a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.1 }]);
      a.send();
      b.edit([{ type: 'create', id, kind: 'layer', place: { parent: null, key: 'W' } }]);
      b.edit([figure(recordId(B, 4), id, 'V')]);
      // The first is refused, and the one that writes in the layer it made is taken
      b.replica.refuse(1, false, 'invalid');
      b.history.forgetBatch(1);
      const [second] = b.replica.takeOutgoing();
      hub.submit(second as Batch);
      b.edit([figure(recordId(B, 2), L1, 'W')]);
      b.edit([figure(recordId(B, 3), L1, 'X')]);
      b.replica.accept(2, 3);
      expect(change(b, [])).toEqual([1, 2]);
      syncClients(b);
      expect(b.received[2]?.applied.skipped?.reason).toBe('parentMissing');
      const shown = () => [live(b, recordId(D, 1)), live(b, recordId(D, 2))];
      expect(shown()).toEqual([true, true]);
      b.history.undo();
      expect(shown()).toEqual([true, false]);
      b.history.undo();
      expect(shown()).toEqual([false, false]);
    });

    it('puts back the value one of them wrote over, which another writer wrote meanwhile', () => {
      const { clients } = setup(A, B);
      const [a, b] = clients as [MemoryClient, MemoryClient];
      a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.1 }]);
      syncClients(a, b);
      a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.9 }]);
      a.send();
      b.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.5 }]);
      b.send();
      expect(change(b, [4])).toEqual([]);
      syncClients(a, b);
      expect(b.getShownValue(L1, 'opacity')).toBe(0.5);
      b.history.undo();
      expect(b.getShownValue(L1, 'opacity')).toBe(0.9);
    });

    it('takes back again a step whose undo, made again too, a redo dropped', () => {
      const { clients } = setup(B);
      const b = clients[0] as MemoryClient;
      b.edit([figure(recordId(B, 1), L1, 'V')]);
      // Sent, and not taken
      b.replica.takeOutgoing();
      expect(b.history.undo()).toBeTypeOf('number');
      change(b, []);
      const shown = () => live(b, recordId(D, 1));
      expect(shown()).toBe(false);
      expect(b.history.redo()).toBe('dropped');
      expect(shown()).toBe(true);
      expect(b.history.undo()).not.toBe('unchanged');
      expect(shown()).toBe(false);
    });

    it('redoes the steps dropped before they were sent, but those of what they made', () => {
      const { clients } = setup(B);
      const b = clients[0] as MemoryClient;
      b.goOffline();
      const [kept, made] = [recordId(B, 1), recordId(B, 2)];
      b.edit([figure(kept, L1, 'V')]);
      b.replica.takeOutgoing();
      // An edit of a figure made again, then a figure and an edit of it: all dropped
      b.edit([{ type: 'set', id: kept, field: 'p.n', value: 1 }]);
      b.edit([figure(made, L1, 'W')]);
      b.edit([{ type: 'set', id: made, field: 'p.n', value: 2 }]);
      expect([b.history.undo(), b.history.undo(), b.history.undo()]).toEqual([
        'dropped',
        'dropped',
        'dropped',
      ]);
      expect(change(b, [])).toEqual([1]);
      expect(b.history.redoStepCount).toBe(1);
      // The batch made again comes back: it is not taken for the step dropped
      b.goOnline();
      b.receive();
      expect(b.history.redo()).toBeTypeOf('number');
      expect(b.getShownValue(recordId(D, 1), 'p.n')).toBe(1);
      expect(b.history.redo()).toBeNull();
      b.history.undo();
      expect(b.getShownValue(recordId(D, 1), 'p.n')).toBeUndefined();
      b.history.undo();
      expect(live(b, recordId(D, 1))).toBe(false);
    });

    it('redoes a step dropped of a figure accepted before, whatever batch has its number since', () => {
      const { clients } = setup(B);
      const b = clients[0] as MemoryClient;
      const [accepted, again] = [recordId(B, 1), recordId(B, 2)];
      b.edit([figure(accepted, L1, 'V')]);
      syncClients(b);
      b.goOffline();
      b.edit([figure(again, L1, 'W')]);
      // Batch 3 of the writer id before, dropped
      b.edit([{ type: 'set', id: accepted, field: 'p.n', value: 1 }]);
      expect(b.history.undo()).toBe('dropped');
      expect(change(b, [])).toEqual([1]);
      expect(b.history.redoStepCount).toBe(1);
      // Batches 2 and 3 of the new one come back, off the history
      b.history.write([{ type: 'set', id: L1, field: 'opacity', value: 0.5 }], 'setup');
      const third = b.history.write(
        [{ type: 'set', id: L1, field: 'visible', value: false }],
        'setup',
      );
      expect(third).toBe(3);
      b.goOnline();
      syncClients(b);
      expect(b.history.redo()).toBeTypeOf('number');
      expect(b.getShownValue(accepted, 'p.n')).toBe(1);
    });

    it('forgets a step dropped of a figure that could not be made again', () => {
      const { clients } = setup(B);
      const b = clients[0] as MemoryClient;
      b.goOffline();
      const [layer, made] = [recordId(B, 1), recordId(B, 2)];
      b.edit([{ type: 'create', id: layer, kind: 'layer', place: { parent: null, key: 'W' } }]);
      b.edit([figure(made, layer, 'V')]);
      b.replica.takeOutgoing();
      b.edit([{ type: 'set', id: made, field: 'p.n', value: 1 }]);
      expect(b.history.undo()).toBe('dropped');
      b.replica.refuse(1, false, 'limit');
      b.history.forgetBatch(1);
      const made2 = b.replica.changeWriter(D, { reason: 'writerInUse' });
      expect(made2.failed).toHaveLength(1);
      expect(made2.recordIds.has(made)).toBe(true);
      b.history.changeWriter(made2);
      expect(b.history.redoStepCount).toBe(0);
    });

    it('forgets a step dropped of a point a batch that could not be made again added', () => {
      const { others } = withSteps(B);
      const b = others[0] as MemoryClient;
      b.goOffline();
      const layer = recordId(B, 1);
      b.edit([{ type: 'create', id: layer, kind: 'layer', place: { parent: null, key: 'W' } }]);
      const element = elementId(B, 2, 0);
      b.edit([
        { type: 'vertexInsert', id: X, field: 'geometry', after: v(1), element, at: [12, 1] },
        figure(recordId(B, 2), layer, 'V'),
      ]);
      b.replica.takeOutgoing();
      b.edit([{ type: 'vertexMove', id: X, field: 'geometry', element, at: [13, 3] }]);
      expect(b.history.undo()).toBe('dropped');
      b.replica.refuse(1, false, 'limit');
      b.history.forgetBatch(1);
      const next = b.replica.changeWriter(D, { reason: 'writerInUse' });
      expect(next.failed).toHaveLength(1);
      b.history.changeWriter(next);
      expect(b.history.redoStepCount).toBe(0);
    });

    it('redoes a step dropped of a point of a row attached, made again too', () => {
      const { hub } = setup();
      const rows = [{ geometry: line() }];
      const blocks = { getRows: (name: string) => blockRowsOf(name === 'blk' ? rows : undefined) };
      const b = new MemoryClient(hub, { schema: DRAWING, writer: B, blocks });
      syncClients(b);
      b.goOffline();
      b.edit([
        {
          type: 'attach',
          block: 'blk',
          kind: 'figure',
          writer: B,
          first: 1,
          count: 1,
          parent: L1,
          key: 'W',
        },
      ]);
      b.replica.takeOutgoing();
      const element = elementId(B, 0, 1);
      b.edit([{ type: 'vertexMove', id: recordId(B, 1), field: 'geometry', element, at: [13, 3] }]);
      expect(b.history.undo()).toBe('dropped');
      expect(change(b, [])).toEqual([1]);
      // Again, the attach accepted under the writer id before
      b.replica.accept(1, 2);
      b.history.changeWriter(b.replica.changeWriter('1EEEEEEEEEEEE', { reason: 'writerInUse' }));
      expect(b.history.redo()).toBeTypeOf('number');
      expect(coords(b, recordId(D, 1))?.[1]).toEqual([13, 3]);
    });

    it('takes back and brings back a step cut in three, its undo not sent', () => {
      const { clients } = setup(A, B);
      const b = clients[1] as MemoryClient;
      const E = '1EEEEEEEEEEEE';
      const ids = [1, 2, 3].map((n) => recordId(B, n));
      ids.forEach((id, i) => {
        b.history.edit([figure(id, L1, `V${i + 1}`)], 'edit', i > 0 ? { join: true } : {});
      });
      b.replica.takeOutgoing();
      expect(b.history.undoStepCount).toBe(1);
      expect(b.history.undo()).toBeTypeOf('number');
      // The first figure was accepted, then the second one under the next writer id
      expect(change(b, [3])).toEqual([1, 2, 3]);
      b.replica.accept(1, 4);
      const last = b.replica.changeWriter(E, { reason: 'writerInUse' });
      b.history.changeWriter(last);
      expect(last.batches).toHaveLength(2);
      const parts = [ids[0] as string, recordId(D, 1), recordId(E, 1)];
      const shown = () => parts.map((id) => live(b, id));
      expect(shown()).toEqual([false, false, false]);
      // One step at a time: the undo that took back all three is not dropped for one of them
      expect(b.history.redo()).toBeTypeOf('number');
      expect(shown().filter((x) => x)).toHaveLength(1);
      b.history.redo();
      b.history.redo();
      expect(shown()).toEqual([true, true, true]);
      for (let i = 0; i < 3; i++) b.history.undo();
      expect(shown()).toEqual([false, false, false]);
    });

    it('puts back the marks of the three parts of a step cut twice, its undo refused', () => {
      const { clients } = setup(A, B);
      const b = clients[1] as MemoryClient;
      const E = '1EEEEEEEEEEEE';
      const ids = [1, 2, 3].map((n) => recordId(B, n));
      ids.forEach((id, i) => {
        b.history.edit([figure(id, L1, `V${i + 1}`)], 'edit', i > 0 ? { join: true } : {});
      });
      b.replica.takeOutgoing();
      expect(b.history.undo()).toBeTypeOf('number');
      expect(change(b, [3])).toEqual([1, 2, 3]);
      b.replica.accept(1, 4);
      const last = b.replica.changeWriter(E, { reason: 'writerInUse' });
      b.history.changeWriter(last);
      b.replica.takeOutgoing();
      b.replica.refuse(2, false, 'invalid');
      b.history.forgetBatch(2);
      const parts = [ids[0] as string, recordId(D, 1), recordId(E, 1)];
      const shown = () => parts.map((id) => live(b, id));
      expect(shown()).toEqual([true, true, true]);
      // Each part is in effect: a redo writes nothing, and an undo takes back one
      for (let i = 0; i < 3; i++) expect(b.history.redo()).toBe('unchanged');
      for (let i = 1; i <= 3; i++) {
        expect(b.history.undo()).toBeTypeOf('number');
        expect(shown().filter((x) => !x)).toHaveLength(i);
      }
    });

    it('puts back the marks of both parts of a step cut in two, its undo refused', () => {
      const { clients } = setup(A, B);
      const [a, b] = clients as [MemoryClient, MemoryClient];
      a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.1 }]);
      a.send();
      const ids = [recordId(B, 1), recordId(B, 2)] as const;
      b.edit([figure(ids[0], L1, 'V')]);
      b.history.edit([figure(ids[1], L1, 'W')], 'edit', { join: true });
      b.replica.takeOutgoing();
      expect(b.history.undoStepCount).toBe(1);
      expect(b.history.undo()).toBeTypeOf('number');
      a.sequencer.submit(b.replica.waiting[0] as Batch);
      const made = change(b, [3]);
      expect(made).toEqual([1, 2]);
      const second = recordId(D, 1);
      // The undo is refused for good: both figures are shown again
      b.replica.takeOutgoing();
      b.replica.refuse(2, false, 'invalid');
      b.history.forgetBatch(2);
      expect([live(b, ids[0]), live(b, second)]).toEqual([true, true]);
      while (b.history.canRedo) b.history.redo();
      while (b.history.canUndo) b.history.undo();
      expect([live(b, ids[0]), live(b, second)]).toEqual([false, false]);
    });

    it('takes the marks of an undo from the batch of its writer id', () => {
      const { clients } = setup(A, B);
      const [a, b] = clients as [MemoryClient, MemoryClient];
      a.history.write([figure(f, L1, 'V'), figure(g, L1, 'W')], 'edit');
      syncClients(a, b);
      a.edit([{ type: 'delete', id: g }]);
      a.send();
      b.edit([{ type: 'delete', id: g }]);
      b.send();
      expect(b.history.undo()).toBeTypeOf('number');
      b.send();
      // These were sent, and did not come to the sequencer
      b.edit([{ type: 'set', id: f, field: 'p.n', value: 1 }]);
      b.replica.takeOutgoing();
      expect(b.history.undo()).toBeTypeOf('number');
      expect(change(b, [4, 5])).toEqual([1, 2]);
      syncClients(a, b);
      // The delete of A came first: the undo accepted before did not hold, and the other one did
      expect(live(b, g)).toBe(false);
      expect(b.getShownValue(f, 'p.n')).toBeUndefined();
      expect(b.history.redo()).toBeTypeOf('number');
      expect(b.getShownValue(f, 'p.n')).toBe(1);
    });
  });

  it('after collision, the batches name no writer before, and the history is empty', () => {
    const { clients } = setup(A);
    const a = clients[0] as MemoryClient;
    a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.3 }]);
    syncClients(a);
    a.goOffline();
    a.edit([{ type: 'set', id: L1, field: 'visible', value: false }]);
    const change = a.replica.changeWriter('1DDDDDDDDDDDD', { reason: 'collision' });
    a.history.changeWriter(change);
    expect(change.batches.map((m) => m.previousWriters)).toEqual([undefined]);
    expect([a.history.canUndo, a.history.canRedo]).toEqual([false, false]);
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'n' }]);
    expect(a.replica.waiting.map((w) => w.previousWriters)).toEqual([undefined, undefined]);
  });

  it('a batch of the writer id of this instance with another digest is the batch of another instance', () => {
    const { hub, clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.3 }]);
    // Another instance under the writer id of A sends another batch of the same number first
    hub.submit({
      writer: A,
      batchNumber: 1,
      seen: 1,
      purpose: 'edit',
      operations: [{ type: 'set', id: L1, field: 'visible', value: false }],
    });
    a.receive();
    expect(a.getShownValue(L1, 'visible')).toBe(false);
    expect(a.replica.waiting.length).toBe(1);
    syncClients(b);
    expect(b.getShownValue(L1, 'visible')).toBe(false);
  });
});

describe('what a step keeps of its batches', () => {
  it('puts back a point with a null among its numbers, after its batch came back', () => {
    const hub = new MemorySequencer();
    const a = new MemoryClient(hub, { schema: AXES, writer: A });
    const b = new MemoryClient(hub, { schema: AXES, writer: B });
    const shape = {
      coordinates: [
        [0, 0, 5, null],
        [1, 1, null, 7],
      ],
      axes: { z: 'height', m: 'time' },
    };
    a.history.write(
      [
        {
          type: 'create',
          id: X,
          kind: 'item',
          place: { parent: null, key: 'V' },
          fields: { shape },
        },
      ],
      'edit',
    );
    syncClients(a, b);
    const move = (i: number, at: (number | null)[]): Operation => ({
      type: 'vertexMove',
      id: X,
      field: 'shape',
      element: v(i),
      at,
    });
    a.edit([move(0, [9, 9, 1, 2]), move(1, [8, 8, 3, 4])]);
    syncClients(a, b);
    a.history.undo();
    syncClients(a, b);
    expect(b.getShownValue(X, 'shape')).toEqual(shape);
    a.history.redo();
    syncClients(a, b);
    expect((b.getShownValue(X, 'shape') as typeof shape).coordinates).toEqual([
      [9, 9, 1, 2],
      [8, 8, 3, 4],
    ]);
  });

  it('reads what puts back a batch again when a batch of another came before it', () => {
    const [a, b] = setup(A, B).clients as [MemoryClient, MemoryClient];
    a.history.write([figure(X, L1, 'V', { 's.color': 'blue' })], 'edit');
    syncClients(a, b);
    // A writes over what it shows; the batch of B comes first, and is what the undo puts back
    b.edit([{ type: 'set', id: X, field: 's.color', value: 'green' }]);
    b.send();
    a.edit([{ type: 'set', id: X, field: 's.color', value: 'red' }]);
    syncClients(a, b);
    expect(a.getShownValue(X, 's.color')).toBe('red');
    a.history.undo();
    syncClients(a, b);
    expect(b.getShownValue(X, 's.color')).toBe('green');
  });

  it('takes a batch back the same after its operations are let go of', () => {
    const [a, b] = setup(A, B).clients as [MemoryClient, MemoryClient];
    a.history.write([figure(X, L1, 'V', { 's.color': 'blue' })], 'edit');
    syncClients(a, b);
    const made = recordId(A, 2);
    a.edit([
      figure(made, L1, 'W', { 's.color': 'white' }),
      { type: 'set', id: X, field: 's.color', value: 'red' },
      { type: 'delete', id: X },
    ]);
    a.edit([{ type: 'set', id: made, field: 's.color', value: 'grey' }], 'edit');
    syncClients(a, b);
    a.history.undo();
    a.history.undo();
    syncClients(a, b);
    expect(live(b, made)).toBe(false);
    expect(live(b, X)).toBe(true);
    expect(b.getShownValue(X, 's.color')).toBe('blue');
  });
});

describe('an operation of many records in the history', () => {
  const Y = recordId(A, 2);
  const Z = recordId(A, 3);
  const lastBatch = (hub: MemorySequencer) => hub.log.at(-1)?.operations;

  it('takes a deleteMany back by one restoreMany of the records it deleted, and redoes it by one deleteMany', () => {
    const { hub, clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    a.history.write(
      [figure(X, L1, 'V', {}), figure(Y, L1, 'W', {}), figure(Z, L1, 'X', {})],
      'edit',
    );
    syncClients(a, b);
    // B deletes Z first: the deleteMany of A leaves it as it is, and its undo does not name it
    b.edit([{ type: 'delete', id: Z }]);
    syncClients(a, b);
    a.edit([{ type: 'deleteMany', selection: { ids: [X, Y, Z] } }]);
    syncClients(a, b);
    expect([live(b, X), live(b, Y), live(b, Z)]).toEqual([false, false, false]);
    expect(a.history.undo()).toBeTypeOf('number');
    syncClients(a, b);
    expect(lastBatch(hub)).toEqual([
      {
        type: 'restoreMany',
        selection: { ids: [Y, X] },
        condition: { revision: { writer: A, batchNumber: 2 } },
      },
    ]);
    expect([live(b, X), live(b, Y), live(b, Z)]).toEqual([true, true, false]);
    expect(a.history.redo()).toBeTypeOf('number');
    syncClients(a, b);
    expect(lastBatch(hub)).toEqual([{ type: 'deleteMany', selection: { ids: [X, Y] } }]);
    expect([live(b, X), live(b, Y)]).toEqual([false, false]);
    // The undo of the redo names the redo in its condition
    expect(a.history.undo()).toBeTypeOf('number');
    syncClients(a, b);
    expect(lastBatch(hub)).toEqual([
      {
        type: 'restoreMany',
        selection: { ids: [Y, X] },
        condition: { revision: { writer: A, batchNumber: 4 } },
      },
    ]);
    expect([live(b, X), live(b, Y)]).toEqual([true, true]);
  });

  it('takes back a deleteMany of more than 2,000 rows of a block and of ids by runs of the rows', () => {
    const count = 2500;
    const rows = Array.from({ length: count }, (_, i) => ({
      geometry: { type: 'Point', coordinates: [i, i] },
    }));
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
    const blocks = { getRows: (name: string) => blockRowsOf(name === 'blk' ? rows : undefined) };
    const a = new MemoryClient(hub, { schema: DRAWING, writer: A, blocks });
    const b = new MemoryClient(hub, { schema: DRAWING, writer: B, blocks });
    syncClients(a, b);
    const F = recordId(A, count + 1);
    a.history.write(
      [
        {
          type: 'attach',
          block: 'blk',
          kind: 'figure',
          writer: A,
          first: 1,
          count,
          parent: L1,
          key: 'V',
        },
        figure(F, L1, 'W', {}),
      ],
      'import',
    );
    syncClients(a, b);
    // B deletes row 5 first: the deleteMany leaves it as it is, and its undo does not name it
    b.edit([{ type: 'delete', id: recordId(A, 6) }]);
    syncClients(a, b);
    // The rows are named by the name of their attach, the id of its first record
    const imp = recordId(A, 1);
    a.edit([{ type: 'deleteMany', selection: { rows: [[imp, [[0, count]]]], ids: [F] } }]);
    syncClients(a, b);
    expect(b.getShownSummary().records.filter((r) => r.live && r.kind === 'figure')).toEqual([]);
    expect(a.history.undo()).toBeTypeOf('number');
    syncClients(a, b);
    expect(lastBatch(hub)).toEqual([
      {
        type: 'restoreMany',
        selection: {
          rows: [
            [
              imp,
              [
                [0, 5],
                [6, count - 6],
              ],
            ],
          ],
          ids: [F],
        },
        condition: { revision: { writer: A, batchNumber: 2 } },
      },
    ]);
    const liveRows = (c: MemoryClient) =>
      c.getShownSummary().records.filter((r) => r.live && r.kind === 'figure').length;
    expect([liveRows(a), liveRows(b), live(b, recordId(A, 6))]).toEqual([count, count, false]);
    expect(a.history.redo()).toBeTypeOf('number');
    syncClients(a, b);
    expect(lastBatch(hub)?.length).toBe(1);
    expect([liveRows(a), liveRows(b)]).toEqual([0, 0]);
  });

  it('names in lost a record another writer deleted again meanwhile, and keeps its marks', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    a.history.write([figure(X, L1, 'V', {}), figure(Y, L1, 'W', {})], 'edit');
    syncClients(a, b);
    a.edit([{ type: 'deleteMany', selection: { ids: [X, Y] } }]);
    syncClients(a, b);
    // B brings Y back and deletes it again before A sees it: the undo of A does not hold for it
    b.edit([{ type: 'restore', id: Y, condition: { revision: { writer: A, batchNumber: 2 } } }]);
    b.edit([{ type: 'delete', id: Y }]);
    b.send();
    expect(a.history.undo()).toBeTypeOf('number');
    syncClients(a, b);
    const undo = a.received.find((r) => r.batch.writer === A && r.batch.purpose === 'undo');
    expect(undo?.batch.operations).toEqual([
      {
        type: 'restoreMany',
        selection: { ids: [Y, X] },
        condition: { revision: { writer: A, batchNumber: 2 } },
      },
    ]);
    expect(undo?.applied.operations).toEqual([{ status: 'applied', lost: [Y] }]);
    expect([live(b, X), live(b, Y)]).toEqual([true, false]);
    // Y stays in effect for the step: the redo deletes X only
    expect(a.history.redo()).toBeTypeOf('number');
    syncClients(a, b);
    const redo = a.received.find((r) => r.batch.writer === A && r.batch.purpose === 'redo');
    expect(redo?.batch.operations).toEqual([{ type: 'deleteMany', selection: { ids: [X] } }]);
  });
});
