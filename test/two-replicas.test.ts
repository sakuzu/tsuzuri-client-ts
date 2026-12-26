// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Two replicas and a sequencer in memory, in the example product (an app that draws shapes in
 * layers and groups): whatever order their batches meet in, both end with the same state, and
 * what each shows while its batches wait is what the rules will decide
 */

import type { Value } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { Batch, Operation } from '../src/batch.js';
import { elementId, recordId } from '../src/ids.js';
import type { Summary } from '../src/summary.js';
import { loadSummary } from '../src/summary.js';
import { MemoryClient, MemorySequencer, syncClients } from '../src/testing.js';
import { A, B, DRAWING, figure, L1, S, SETTINGS } from './scenarios/common.js';
import { blockRowsOf } from './support/block-rows.js';

const ROWS: Record<string, Record<string, Value>[]> = {
  imp: Array.from({ length: 6 }, (_, i) => ({
    geometry: { type: 'Point', coordinates: [i, i] },
    'p.n': i,
  })),
};

/** The snapshots every client can read (a store of blocks, in a product) */
const SNAPSHOTS: Record<string, Summary> = {};

function setup() {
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
  const blocks = { getRows: (name: string) => blockRowsOf(ROWS[name]) };
  const snapshots = { getSnapshot: (name: string) => SNAPSHOTS[name] };
  const a = new MemoryClient(hub, { schema: DRAWING, writer: A, blocks, snapshots });
  const b = new MemoryClient(hub, { schema: DRAWING, writer: B, blocks, snapshots });
  syncClients(a, b);
  return { hub, a, b };
}

/** Both replicas hold the same state, and show it, with nothing waiting */
function converged(a: MemoryClient, b: MemoryClient): void {
  syncClients(a, b);
  expect(a.replica.waiting).toEqual([]);
  expect(b.replica.waiting).toEqual([]);
  expect(a.getConfirmedSummary()).toEqual(b.getConfirmedSummary());
  expect(a.getShownSummary()).toEqual(a.getConfirmedSummary());
  expect(b.getShownSummary()).toEqual(b.getConfirmedSummary());
}

const rid = recordId;
const shapeOp = (
  id: string,
  parent: string,
  key: string,
  fields: Record<string, Value> = {},
): Operation => ({
  type: 'create',
  id,
  kind: 'figure',
  place: { parent, key },
  fields,
});

describe('two replicas', () => {
  it('delete a layer and take the delete back, with the work of the other kept', () => {
    const { a, b } = setup();
    const l2 = rid(A, 1);
    const s = [rid(A, 2), rid(A, 3), rid(A, 4)];
    a.edit([
      {
        type: 'create',
        id: l2,
        kind: 'layer',
        place: { parent: null, key: 'k' },
        fields: { name: 'L2' },
      },
      ...s.map((id, i) => shapeOp(id, l2, `V${i + 1}`)),
    ]);
    syncClients(a, b);
    b.edit([{ type: 'set', id: s[0], field: 'name', value: 'by b' }]);
    syncClients(a, b);
    // A deletes the layer while B, who has not seen it yet, writes a shape in it
    a.edit([{ type: 'delete', id: l2 }]);
    b.edit([{ type: 'set', id: s[1], field: 'name', value: 'too late' }]);
    a.send();
    b.send();
    a.receive();
    b.receive();
    // The write of B is kept in the tombstone of the shape: nothing of B is set aside
    expect(b.replica.failed).toEqual([]);
    expect(b.received.at(-1)?.applied.operations.map((o) => o.status)).toEqual(['tombstoned']);
    expect(b.getShownSummary().records.find((r) => r.id === s[1])?.live).toBe(false);
    // A takes the delete back: one restore brings the layer back with everything in it
    expect(a.history.undo()).toBeTypeOf('number');
    converged(a, b);
    const state = a.getConfirmedSummary();
    expect(
      state.records.filter((r) => s.includes(r.id)).map((r) => [r.live, r.fields.name ?? null]),
    ).toEqual([
      [true, 'by b'],
      [true, 'too late'],
      [true, null],
    ]);
  });

  it('take an import back with every row, the rows the other wrote included, and make it again', () => {
    const { a, b } = setup();
    const row = (i: number) => rid(A, 1 + i);
    a.edit(
      [
        {
          type: 'attach',
          block: 'imp',
          kind: 'figure',
          writer: A,
          first: 1,
          count: 6,
          parent: L1,
          key: 'V',
        },
      ],
      'import',
    );
    syncClients(a, b);
    b.edit([{ type: 'set', id: row(1), field: 'p.n', value: 99 }]);
    b.edit([{ type: 'delete', id: row(4) }]);
    syncClients(a, b);
    a.history.undo();
    // A shows at once what the detach will do: every row goes, and stays a record that is not live
    expect(
      a
        .getShownSummary()
        .records.filter((r) => r.kind === 'figure')
        .map((r) => [r.id, r.live]),
    ).toEqual([0, 1, 2, 3, 4, 5].map((i) => [row(i), false]));
    converged(a, b);
    a.history.redo();
    converged(a, b);
    const shapes = a.getConfirmedSummary().records.filter((r) => r.kind === 'figure');
    expect(shapes.map((r) => [r.id, r.live, r.fields['p.n']])).toEqual([
      [row(0), true, 0],
      [row(1), true, 99],
      [row(2), true, 2],
      [row(3), true, 3],
      [row(4), false, 4],
      [row(5), true, 5],
    ]);
  });

  it('order a group at once: one place per record, and an undo between the neighbours of now', () => {
    const { a, b } = setup();
    const g = rid(A, 1);
    const [x, y, z] = [rid(A, 2), rid(A, 3), rid(A, 4)];
    a.edit([
      { type: 'create', id: g, kind: 'group', place: { parent: L1, key: 'V' } },
      shapeOp(x, g, 'a'),
      shapeOp(y, g, 'k'),
      shapeOp(z, g, 'u'),
    ]);
    syncClients(a, b);
    const order = (c: MemoryClient) => c.getShownSummary().order[g];
    // Both move X at once: A to the end, B to the middle; B also adds W at the start
    a.edit([{ type: 'place', id: x, parent: g, key: 'x' }]);
    b.edit([{ type: 'place', id: x, parent: g, key: 'p' }]);
    const w = rid(B, 1);
    b.edit([shapeOp(w, g, '5')]);
    expect(order(b)).toEqual([w, y, x, z]);
    a.send();
    b.send();
    b.receive(); // B meets the move of A before its own come back: X shows where B put it
    expect(order(b)).toEqual([w, y, x, z]);
    a.receive();
    converged(a, b);
    // The move of B came later, and stays
    expect(order(a)).toEqual([w, y, x, z]);
    // A takes its move back, over the move of B: X goes back before Y, after W that B added
    a.history.undo();
    converged(a, b);
    expect(order(a)).toEqual([w, x, y, z]);
  });

  it('edit one record at once: different fields both stay, the same field keeps the later write', () => {
    const { a, b } = setup();
    a.edit([
      { type: 'set', id: L1, field: 'name', value: 'A' },
      { type: 'set', id: L1, field: 'visible', value: false },
    ]);
    b.edit([
      { type: 'set', id: L1, field: 'name', value: 'B' },
      { type: 'set', id: L1, field: 'opacity', value: 0.5 },
    ]);
    expect(b.getShownValue(L1, 'name')).toBe('B');
    a.send();
    b.send();
    b.receive(1 + 1); // only the batch of A
    // B's own write will come later and stay: B still shows it before its batch comes back
    expect(b.getShownValue(L1, 'name')).toBe('B');
    expect(b.getShownValue(L1, 'opacity')).toBe(0.5);
    b.receive();
    expect(b.received.at(-1)?.applied.operations.map((o) => o.status)).toEqual([
      'applied',
      'applied',
    ]);
    converged(a, b);
    const l1 = a.getConfirmedSummary().records.find((r) => r.id === L1);
    expect(l1?.fields).toEqual({ name: 'B', opacity: 0.5, visible: false });
  });

  it('undo offline: a batch not sent is dropped, a sent one is taken back by a later write', () => {
    const { a, b } = setup();
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'A' }]);
    syncClients(a, b);
    a.goOffline();
    a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.3 }]);
    expect(a.history.undo()).toBe('dropped');
    expect(a.getShownValue(L1, 'opacity')).toBeUndefined();
    a.history.undo(); // takes back the name, which was sent: a write that waits
    a.edit([{ type: 'set', id: SETTINGS, field: 'background', value: 'black' }]);
    expect(a.getShownValue(L1, 'name')).toBe('Layer 1');
    b.edit([{ type: 'set', id: L1, field: 'name', value: 'B' }]);
    syncClients(b);
    a.goOnline();
    a.receive();
    // The undo comes later than the write of B, and writes over it
    const undo = a.received.find((r) => r.own && r.batch.purpose === 'undo');
    expect(undo?.applied.operations.map((o) => o.status)).toEqual(['applied']);
    converged(a, b);
    expect(a.getShownValue(L1, 'name')).toBe('Layer 1');
    expect(a.getShownValue(SETTINGS, 'background')).toBe('black');
  });
});

describe('two replicas and a step of several batches', () => {
  it('take back the batches of one edit joined into a step, to the value before its first', () => {
    const { a, b } = setup();
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'a' }]);
    syncClients(a, b);
    a.history.edit([{ type: 'set', id: L1, field: 'name', value: 'ab' }], 'edit', { join: true });
    a.history.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.5 }], 'edit', {
      join: true,
    });
    expect(a.history.undoStepCount).toBe(1);
    // The batches of the step are sent: it is taken back by one batch
    syncClients(a, b);
    a.history.undo();
    converged(a, b);
    expect(a.getShownValue(L1, 'name')).toBe('Layer 1');
    expect(a.getShownValue(L1, 'opacity')).toBeUndefined();
    a.history.redo();
    converged(a, b);
    expect(a.getShownValue(L1, 'name')).toBe('ab');
    expect(a.getShownValue(L1, 'opacity')).toBe(0.5);
  });

  it('take back a step of many batches joined while the earlier come back with their serials', () => {
    const { a, b } = setup();
    a.history.edit([{ type: 'set', id: L1, field: 'name', value: 'n0' }]);
    for (let i = 1; i < 40; i++) {
      const value = i % 2 === 0 ? `n${i}` : i / 100;
      const field = i % 2 === 0 ? 'name' : 'opacity';
      a.history.edit([{ type: 'set', id: L1, field, value }], 'edit', { join: true });
      // The earlier batches of the step come back with their serials as it grows, and another
      // writer writes meanwhile
      if (i % 5 === 0) {
        b.edit([{ type: 'set', id: SETTINGS, field: 'background', value: `c${i}` }]);
        syncClients(a, b);
      }
    }
    expect(a.history.undoStepCount).toBe(1);
    syncClients(a, b);
    a.history.undo();
    converged(a, b);
    expect(a.getShownValue(L1, 'name')).toBe('Layer 1');
    expect(a.getShownValue(L1, 'opacity')).toBeUndefined();
    expect(a.getShownValue(SETTINGS, 'background')).toBe('c35');
    a.history.redo();
    converged(a, b);
    expect(a.getShownValue(L1, 'name')).toBe('n38');
    expect(a.getShownValue(L1, 'opacity')).toBe(0.39);
  });

  it('write over what another writer wrote after the last batch of a joined step', () => {
    const { a, b } = setup();
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'a' }]);
    a.history.edit([{ type: 'set', id: L1, field: 'name', value: 'ab' }], 'edit', { join: true });
    syncClients(a, b);
    b.edit([{ type: 'set', id: L1, field: 'name', value: 'B' }]);
    syncClients(a, b);
    a.history.undo();
    converged(a, b);
    expect(a.getShownValue(L1, 'name')).toBe('Layer 1');
  });

  it('take a creation made off the history onto it, joined by the edit that follows', () => {
    const { a, b } = setup();
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'renamed' }]);
    const x = rid(A, 1);
    const made = a.history.write([figure(x, L1, 'V')], 'edit');
    expect(a.history.take(made)).toBe(true);
    a.history.edit([{ type: 'set', id: x, field: 'name', value: 'x' }], 'edit', { join: true });
    syncClients(a, b);
    a.history.undo();
    converged(a, b);
    // The record goes, the edit before it stays
    expect(a.getConfirmedSummary().records.find((r) => r.id === x)?.live).toBe(false);
    expect(a.getShownValue(L1, 'name')).toBe('renamed');
  });

  it('take only a batch of this writer that waits and makes records', () => {
    const { a } = setup();
    const set = a.history.write([{ type: 'set', id: L1, field: 'name', value: 'n' }], 'edit');
    expect(a.history.take(set)).toBe(false);
    expect(a.history.take(999)).toBe(false);
  });
});

describe('two replicas on one shape', () => {
  const X = rid(A, 1);
  const G = 'geometry';
  const v = (i: number) => elementId(A, 1, i);
  const ring = () => ({
    type: 'Polygon',
    coordinates: [
      [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
        [0, 0],
      ],
    ],
  });
  const coords = (c: MemoryClient) =>
    (c.getShownValue(X, G) as { coordinates: unknown }).coordinates;

  function withPolygon() {
    const t = setup();
    t.a.edit([shapeOp(X, L1, 'V', { [G]: ring() })]);
    syncClients(t.a, t.b);
    return t;
  }

  it('move different points and add points at once: everything stays', () => {
    const { a, b } = withPolygon();
    // The ring is A-1-0; its points A-1-1 to A-1-5
    a.edit([{ type: 'vertexMove', id: X, field: G, element: v(2), at: [12, 0] }]);
    a.edit([
      {
        type: 'vertexInsert',
        id: X,
        field: G,
        in: v(0),
        after: v(2),
        element: elementId(A, 3, 0),
        at: [12, 5],
      },
    ]);
    b.edit([{ type: 'vertexMove', id: X, field: G, element: v(4), at: [0, 12] }]);
    b.edit([
      {
        type: 'vertexInsert',
        id: X,
        field: G,
        in: v(0),
        after: v(3),
        element: elementId(B, 2, 0),
        at: [5, 12],
      },
    ]);
    converged(a, b);
    expect(coords(a)).toEqual([
      [
        [0, 0],
        [12, 0],
        [12, 5],
        [10, 10],
        [5, 12],
        [0, 12],
        [0, 0],
      ],
    ]);
  });

  it('move the same point at once: the later stays, and its writer shows it before its batch comes back', () => {
    const { a, b } = withPolygon();
    a.edit([{ type: 'vertexMove', id: X, field: G, element: v(3), at: [11, 11] }]);
    b.edit([{ type: 'vertexMove', id: X, field: G, element: v(3), at: [9, 9] }]);
    a.send();
    b.send();
    b.receive(a.replica.confirmed.serial + 1);
    expect(coords(b)).toEqual([
      [
        [0, 0],
        [10, 0],
        [9, 9],
        [0, 10],
        [0, 0],
      ],
    ]);
    b.receive();
    expect(b.received.at(-1)?.applied.operations[0].status).toBe('applied');
    converged(a, b);
    expect(coords(a)).toEqual([
      [
        [0, 0],
        [10, 0],
        [9, 9],
        [0, 10],
        [0, 0],
      ],
    ]);
  });

  it('delete a point and take it back: it comes back where it was', () => {
    const { a, b } = withPolygon();
    a.edit([{ type: 'vertexDelete', id: X, field: G, element: v(2) }]);
    syncClients(a, b);
    expect(coords(b)).toEqual([
      [
        [0, 0],
        [10, 10],
        [0, 10],
        [0, 0],
      ],
    ]);
    b.edit([{ type: 'vertexMove', id: X, field: G, element: v(3), at: [11, 11] }]);
    b.edit([
      {
        type: 'vertexInsert',
        id: X,
        field: G,
        in: v(0),
        after: v(2),
        element: elementId(B, 2, 0),
        at: [11, 5],
      },
    ]);
    a.history.undo();
    converged(a, b);
    // The point comes back from its tombstone, before the point B added after it
    expect(coords(a)).toEqual([
      [
        [0, 0],
        [10, 0],
        [11, 5],
        [11, 11],
        [0, 10],
        [0, 0],
      ],
    ]);
    const ring = a.getConfirmedSummary().records.find((r) => r.id === X)?.shapes?.[G].elements;
    expect(ring?.find((n) => n.id === v(2))?.deleted).toBeUndefined();
    a.history.redo();
    converged(a, b);
    expect(coords(b)).toEqual([
      [
        [0, 0],
        [11, 5],
        [11, 11],
        [0, 10],
        [0, 0],
      ],
    ]);
  });
});

/** Replaces the document with a snapshot, as a server restoring a version; returns its serial */
function restore(hub: MemorySequencer, snapshot: string): number {
  const job = new MemoryClient(hub, {
    schema: DRAWING,
    writer: '9JJJJJJJJJJJJ',
    snapshots: { getSnapshot: (name: string) => SNAPSHOTS[name] },
  });
  job.receive();
  job.replica.write([{ type: 'replace', snapshot }], 'job');
  job.send();
  return hub.log.length;
}

describe('a replica and a replace', () => {
  it('sends the batches that waited when the document was replaced as they are, over the restored document', () => {
    const { hub, a, b } = setup();
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'before' }]);
    syncClients(a, b);
    SNAPSHOTS.v = b.getConfirmedSummary();
    b.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.5 }]);
    syncClients(a, b);
    a.goOffline();
    const n = a.edit([{ type: 'set', id: L1, field: 'visible', value: false }]);
    const written = a.replica.waiting[0];
    const replaced = restore(hub, 'v');
    b.receive();
    expect(b.getShownValue(L1, 'opacity')).toBeUndefined();
    // A comes back: its offline batch still waits as it was written, marked, and shows over the
    // restored document
    a.online = true;
    a.receive();
    expect(a.replica.confirmed.serial).toBe(replaced);
    expect(a.replica.waiting).toEqual([written]);
    expect(a.replica.listMarks(n)).toEqual(['offline', 'replace']);
    expect(a.getShownValue(L1, 'visible')).toBe(false);
    expect(a.getShownValue(L1, 'opacity')).toBeUndefined();
    expect(a.history.canUndo).toBe(false);
    a.goOnline();
    converged(a, b);
    // Sent with its number and its seen serial, and applied after the replace as any batch
    expect(hub.log.at(-1)).toMatchObject({ writer: A, batchNumber: n, seen: written?.seen });
    expect(hub.log.at(-1)?.serial).toBeGreaterThan(replaced);
    expect(a.replica.failed).toEqual([]);
    expect(b.getShownValue(L1, 'visible')).toBe(false);
    expect(b.getShownValue(L1, 'name')).toBe('before');
    expect(b.getShownValue(L1, 'opacity')).toBeUndefined();
  });

  it('applies an own batch the sequencer took after the replace as the first waiting one', () => {
    const { hub, a, b } = setup();
    SNAPSHOTS.u = b.getConfirmedSummary();
    const n = a.edit([{ type: 'set', id: L1, field: 'name', value: 'sent' }]);
    // Sent before the replace, taken after it
    const [sent] = a.replica.takeOutgoing();
    const replaced = restore(hub, 'u');
    hub.submit(sent as Batch, a.user);
    a.receive();
    expect(a.replica.waiting).toEqual([]);
    expect(a.received.at(-1)).toMatchObject({ own: true, batch: { batchNumber: n } });
    expect(a.received.at(-1)?.applied.serial).toBe(replaced + 1);
    converged(a, b);
    expect(b.getShownValue(L1, 'name')).toBe('sent');
  });
});

describe('a replica alone', () => {
  it('does not send a batch that would be skipped whole', () => {
    const { a } = setup();
    expect(() => a.edit([shapeOp(rid(A, 1), rid(A, 99), 'V')])).toThrow(/parentMissing/);
    expect(a.replica.waiting).toEqual([]);
  });

  it('refuses for good a batch whose writer and number another instance used', () => {
    const { hub, a } = setup();
    const twin = new MemoryClient(hub, { schema: DRAWING, writer: A });
    twin.receive();
    twin.edit([{ type: 'set', id: L1, field: 'name', value: 'twin' }]);
    twin.send();
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'a' }]);
    a.send();
    expect(a.replica.failed.map((f) => f.reason)).toEqual(['collision']);
    expect(a.getShownValue(L1, 'name')).toBe('Layer 1');
  });
});

describe('a replica made again', () => {
  const line = (id: string): Operation => ({
    type: 'create',
    id,
    kind: 'figure',
    place: { parent: L1, key: 'V' },
    fields: {
      geometry: {
        type: 'LineString',
        coordinates: [
          [0, 0],
          [10, 0],
        ],
      },
    },
  });

  it('opens again from a snapshot and applies its waiting batches over it', () => {
    const { hub, a, b } = setup();
    a.goOffline();
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'a' }]);
    b.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.5 }]);
    b.edit([{ type: 'set', id: SETTINGS, field: 'background', value: 'black' }]);
    syncClients(b);
    // The sequencer no longer keeps the batches after the serial of A: A opens from a snapshot
    a.replica.reset(loadSummary(b.getConfirmedSummary(), DRAWING));
    expect(a.replica.confirmed.serial).toBe(hub.log.length);
    expect(a.getShownValue(L1, 'name')).toBe('a');
    expect(a.getShownValue(L1, 'opacity')).toBe(0.5);
    a.goOnline();
    converged(a, b);
    expect(b.getShownValue(L1, 'name')).toBe('a');
  });

  it('takes out a waiting batch the snapshot it opened from holds', () => {
    const { a, b } = setup();
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'a' }]);
    a.send();
    // Its batch has a serial, but A opens from a snapshot that holds it before it is told
    b.receive();
    a.replica.reset(loadSummary(b.getConfirmedSummary(), DRAWING));
    expect(a.replica.waiting.length).toBe(1);
    expect(a.replica.dropConfirmed(a.replica.waiting[0].batchNumber)).not.toBeNull();
    expect(a.replica.waiting).toEqual([]);
    expect(a.getShownSummary()).toEqual(a.getConfirmedSummary());
    converged(a, b);
  });

  it('makes its waiting batches again under a new writer id, with the ids of what they make', () => {
    const { hub, a, b } = setup();
    a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.3 }]);
    a.send();
    b.edit([{ type: 'set', id: L1, field: 'name', value: 'B' }]);
    b.send();
    // A draws a line, adds a point to it and moves it, then writes the name B wrote meanwhile
    // (A had not seen it) and the opacity it wrote itself (before that write had its serial)
    const x = rid(A, 1);
    const first = a.edit([line(x)]);
    a.edit([
      {
        type: 'vertexInsert',
        id: x,
        field: 'geometry',
        after: elementId(A, first, 0),
        element: elementId(A, first + 1, 0),
        at: [5, 5],
      },
    ]);
    a.edit([
      {
        type: 'vertexMove',
        id: x,
        field: 'geometry',
        element: elementId(A, first + 1, 0),
        at: [5, 6],
      },
    ]);
    a.edit([
      { type: 'set', id: L1, field: 'name', value: 'A' },
      { type: 'set', id: L1, field: 'opacity', value: 0.4 },
    ]);
    a.receive();
    // The own writes of A wait and will come later: they show over the name B wrote
    expect(a.getShownValue(L1, 'name')).toBe('A');
    expect(a.getShownValue(L1, 'opacity')).toBe(0.4);
    // A second instance with the writer id of A sends a batch under the number of the line first
    hub.submit({
      writer: A,
      batchNumber: first,
      seen: hub.log.length,
      purpose: 'edit',
      operations: [{ type: 'set', id: SETTINGS, field: 'background', value: 'twin' }],
    });
    expect(hub.submit(a.replica.takeOutgoing()[0])).toEqual({
      refused: 'collision',
      retryable: false,
    });
    const writer = '1DDDDDDDDDDDD';
    const seen = a.replica.waiting.map((w) => w.seen);
    const change = a.replica.changeWriter(writer);
    a.history.changeWriter(change);
    const y = rid(writer, 1);
    expect(change.previous).toBe(A);
    expect(change.recordIds).toEqual(new Map([[x, y]]));
    expect(change.lastRecordNumber).toBe(1);
    expect([...change.renumbered]).toEqual([
      [first, 1],
      [first + 1, 2],
      [first + 2, 3],
      [first + 3, 4],
    ]);
    // The batches keep the serial they had seen, and name the writer id the instance had
    expect(change.batches.map((m) => m.seen)).toEqual(seen);
    expect(change.batches.map((m) => m.previousWriters)).toEqual([[A], [A], [A], [A]]);
    expect(change.batches[2].operations).toEqual([
      {
        type: 'vertexMove',
        id: y,
        field: 'geometry',
        element: elementId(writer, 2, 0),
        at: [5, 6],
      },
    ]);
    expect(a.replica.writer).toBe(writer);
    expect(a.getShownValue(x, 'geometry')).toBeUndefined();
    converged(a, b);
    expect(b.getShownValue(y, 'geometry')).toEqual({
      type: 'LineString',
      coordinates: [
        [0, 0],
        [5, 6],
        [10, 0],
      ],
    });
    // The batches made again come later: the name of A stays over the name of B, and the opacity
    // over its own write under its id before
    expect(b.getShownValue(L1, 'name')).toBe('A');
    expect(b.getShownValue(L1, 'opacity')).toBe(0.4);
    expect(b.getShownValue(SETTINGS, 'background')).toBe('twin');
    // The history follows: the undo takes back the move of the batch made again
    a.history.undo();
    a.history.undo();
    converged(a, b);
    expect(b.getShownValue(y, 'geometry')).toEqual({
      type: 'LineString',
      coordinates: [
        [0, 0],
        [5, 5],
        [10, 0],
      ],
    });
  });

  it('makes an attach again with the ids of the new writer id, the block as it is', () => {
    const { a, b } = setup();
    // The writer id of A has written a batch: the sequencer ties it to the user of A
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'a' }]);
    syncClients(a, b);
    a.goOffline();
    a.edit(
      [
        {
          type: 'attach',
          block: 'imp',
          kind: 'figure',
          writer: A,
          first: 100,
          count: 6,
          parent: L1,
          key: 'W',
        },
      ],
      'import',
    );
    a.edit([{ type: 'set', id: rid(A, 102), field: 'p.n', value: 'two' }]);
    const writer = '1DDDDDDDDDDDD';
    const change = a.replica.changeWriter(writer);
    a.history.changeWriter(change);
    expect(change.failed).toEqual([]);
    expect(change.lastRecordNumber).toBe(6);
    expect(change.recordIds.get(rid(A, 100))).toBe(rid(writer, 1));
    expect(change.recordIds.get(rid(A, 102))).toBe(rid(writer, 3));
    // No block is written again: the attach of the same block takes a new name
    expect(change.batches[0].operations[0]).toMatchObject({ block: 'imp', writer, first: 1 });
    expect(change.batches[1].operations[0]).toMatchObject({ id: rid(writer, 3) });
    a.goOnline();
    converged(a, b);
    expect(b.getShownValue(rid(writer, 3), 'p.n')).toBe('two');
    expect(b.getShownValue(rid(writer, 6), 'p.n')).toBe(5);
    // The import is taken back as one step, the attach made again included
    a.history.undo();
    a.history.undo();
    converged(a, b);
    expect(b.getShownSummary().records.find((r) => r.id === rid(writer, 6))?.live).toBe(false);
  });

  it('moves the vertices of the rows of an attach it makes again under the new writer id', () => {
    const { a, b } = setup();
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'a' }]);
    syncClients(a, b);
    a.goOffline();
    a.edit(
      [
        {
          type: 'attach',
          block: 'imp',
          kind: 'figure',
          writer: A,
          first: 100,
          count: 6,
          parent: L1,
          key: 'W',
        },
      ],
      'import',
    );
    // The point of a row has the element id of the writer of the attach and the batch 0
    a.edit([
      {
        type: 'vertexMove',
        id: rid(A, 102),
        field: 'geometry',
        element: elementId(A, 0, 0),
        at: [20, 20],
      },
    ]);
    const writer = '1DDDDDDDDDDDD';
    const change = a.replica.changeWriter(writer);
    a.history.changeWriter(change);
    expect(change.failed).toEqual([]);
    expect(change.batches[1].operations[0]).toEqual({
      type: 'vertexMove',
      id: rid(writer, 3),
      field: 'geometry',
      element: elementId(writer, 0, 0),
      at: [20, 20],
    });
    expect(a.getShownValue(rid(writer, 3), 'geometry')).toEqual({
      type: 'Point',
      coordinates: [20, 20],
    });
    a.goOnline();
    converged(a, b);
    expect(b.getShownValue(rid(writer, 3), 'geometry')).toEqual({
      type: 'Point',
      coordinates: [20, 20],
    });
    expect(b.getShownValue(rid(writer, 4), 'geometry')).toEqual({
      type: 'Point',
      coordinates: [3, 3],
    });
    // The history follows: the undo moves the point back under its id now
    a.history.undo();
    converged(a, b);
    expect(b.getShownValue(rid(writer, 3), 'geometry')).toEqual({
      type: 'Point',
      coordinates: [2, 2],
    });
  });

  it('makes again a waiting batch that attaches a block, with no block written again', () => {
    const { a } = setup();
    a.goOffline();
    a.edit(
      [
        {
          type: 'attach',
          block: 'imp',
          kind: 'figure',
          writer: A,
          first: 100,
          count: 6,
          parent: L1,
          key: 'W',
        },
      ],
      'import',
    );
    const change = a.replica.changeWriter('1DDDDDDDDDDDD');
    expect(change.failed).toEqual([]);
    expect(a.replica.failed).toEqual([]);
    expect(a.replica.waiting.map((b) => b.operations[0])).toEqual([
      {
        type: 'attach',
        block: 'imp',
        kind: 'figure',
        writer: '1DDDDDDDDDDDD',
        first: 1,
        count: 6,
        parent: L1,
        key: 'W',
      },
    ]);
  });

  it('makes again under a new writer id the batches that waited when the document was replaced', () => {
    const { hub, a, b } = setup();
    const x = rid(A, 1);
    const first = a.edit([line(x)]);
    syncClients(a, b);
    SNAPSHOTS.w = b.getConfirmedSummary();
    a.goOffline();
    const n = a.replica.nextBatchNumber;
    a.edit([
      {
        type: 'vertexInsert',
        id: x,
        field: 'geometry',
        before: elementId(A, first, 0),
        element: elementId(A, n, 0),
        at: [-5, 0],
      },
    ]);
    a.edit([
      { type: 'vertexMove', id: x, field: 'geometry', element: elementId(A, n, 0), at: [-6, 0] },
    ]);
    restore(hub, 'w');
    a.online = true;
    a.receive();
    expect(a.replica.waiting.map((m) => m.batchNumber)).toEqual([n, n + 1]);
    // The elements they make and the operations that name them follow the new writer id
    const writer = '1DDDDDDDDDDDD';
    const change = a.replica.changeWriter(writer);
    expect(change.batches.map((m) => m.batchNumber)).toEqual([1, 2]);
    expect(change.batches[0]?.operations[0]).toMatchObject({ element: elementId(writer, 1, 0) });
    expect(change.batches[1]?.operations[0]).toMatchObject({ element: elementId(writer, 1, 0) });
    expect(a.replica.listMarks(2)).toEqual(['offline', 'replace']);
    a.goOnline();
    converged(a, b);
    expect(b.getShownValue(x, 'geometry')).toEqual({
      type: 'LineString',
      coordinates: [
        [-6, 0],
        [0, 0],
        [10, 0],
      ],
    });
  });

  it('names no previous writer when no batch of the writer id before was accepted', () => {
    const { hub, a, b } = setup();
    a.goOffline();
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'a' }]);
    const change = a.replica.changeWriter('1DDDDDDDDDDDD');
    expect(change.batches.map((m) => 'previousWriters' in m)).toEqual([false]);
    a.goOnline();
    expect(hub.log.at(-1)?.writer).toBe('1DDDDDDDDDDDD');
    converged(a, b);
    expect(b.getShownValue(L1, 'name')).toBe('a');
    // Once a batch of the new one is accepted, the next change names it
    a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.3 }]);
    syncClients(a, b);
    a.goOffline();
    a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.4 }]);
    const again = a.replica.changeWriter('1EEEEEEEEEEEE');
    expect(again.batches.map((m) => m.previousWriters)).toEqual([['1DDDDDDDDDDDD']]);
    a.goOnline();
    converged(a, b);
    expect(b.getShownValue(L1, 'opacity')).toBe(0.4);
  });

  it('names as previous writers only the writers of its user', () => {
    const { hub, a } = setup();
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'a' }]);
    a.send();
    const batch = (writer: string, previousWriters: string[]) => ({
      writer,
      batchNumber: 1,
      seen: 1,
      purpose: 'edit',
      operations: [{ type: 'set', id: L1, field: 'opacity', value: 0.5 } as Operation],
      previousWriters,
    });
    // Another user names the writer of A, or a writer that never wrote
    expect(hub.submit(batch('1CCCCCCCCCCCC', [A]), 'mallory')).toEqual({
      refused: 'invalid',
      retryable: false,
    });
    expect(hub.submit(batch('1CCCCCCCCCCCC', ['1EEEEEEEEEEEE']))).toEqual({
      refused: 'invalid',
      retryable: false,
    });
    // The user of A names it
    expect(hub.submit(batch('1DDDDDDDDDDDD', [A]))).toHaveProperty('serial');
  });

  it('counts its steps, and forgets the steps of a batch refused for good', () => {
    const { a } = setup();
    a.goOffline();
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'a' }]);
    a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.3 }]);
    expect(a.history.undoStepCount).toBe(2);
    a.history.undo();
    expect([a.history.undoStepCount, a.history.redoStepCount]).toEqual([1, 1]);
    a.history.redo();
    const last = a.replica.waiting.at(-1)?.batchNumber as number;
    a.replica.refuse(last, false, 'readOnly');
    a.history.forgetBatch(last);
    expect([a.history.undoStepCount, a.history.redoStepCount]).toEqual([1, 0]);
  });

  it('sends a batch refused as retryable again, and keeps one refused not retryable as failed', () => {
    const { a } = setup();
    a.goOffline();
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'a' }]);
    a.edit([{ type: 'set', id: L1, field: 'opacity', value: 0.3 }]);
    const [first, second] = a.replica.waiting.map((b) => b.batchNumber);
    expect(a.replica.takeOutgoing().map((b) => b.batchNumber)).toEqual([first, second]);
    a.replica.refuse(first, true, 'busy');
    expect(a.replica.isUnsent(first)).toBe(true);
    expect(a.replica.failed).toEqual([]);
    expect(a.replica.waiting.map((b) => b.batchNumber)).toEqual([first, second]);
    a.replica.refuse(second, false, 'readOnly');
    expect(a.replica.waiting.map((b) => b.batchNumber)).toEqual([first]);
    expect(a.replica.failed.map((f) => [f.batch.batchNumber, f.reason])).toEqual([
      [second, 'readOnly'],
    ]);
  });
});

describe('a replica whose writer id another instance wrote under', () => {
  const D = '1DDDDDDDDDDDD';
  /**
   * A batch another instance sends under the writer id of A (the same user), of the number of a
   * batch of A that waits: A takes it as a batch of another writer
   */
  const twin = (hub: MemorySequencer, batchNumber: number, operations: Operation[]) => {
    const serial = hub.log.length + 1;
    const batch = { writer: A, batchNumber, seen: hub.log.length, purpose: 'edit', operations };
    expect(hub.submit(batch)).toEqual({ serial });
  };
  const imp: Operation = {
    type: 'attach',
    block: 'imp',
    kind: 'figure',
    writer: A,
    first: 1,
    count: 6,
    parent: L1,
    key: 'W',
  };
  /** A replica whose writer id the sequencer accepted a batch of */
  const started = () => {
    const s = setup();
    s.a.edit([{ type: 'set', id: L1, field: 'name', value: 'a' }]);
    syncClients(s.a, s.b);
    return s;
  };

  it('makes again a batch that creates an id the other instance created first', () => {
    const { hub, a, b } = started();
    const x = rid(A, 1);
    const n = a.edit([shapeOp(x, L1, 'W', { 'p.n': 'mine' })]);
    // The other instance creates the same id first
    twin(hub, n, [shapeOp(x, L1, 'X', { 'p.n': 'twin' })]);
    a.receive();
    const change = a.replica.changeWriter(D, { reason: 'writerInUse' });
    a.history.changeWriter(change);
    // Checked as it is made again, the batch creates an id of the new writer: it is not kept
    expect(change.failed).toEqual([]);
    expect(change.recordIds).toEqual(new Map([[x, rid(D, 1)]]));
    expect(change.batches.map((m) => m.operations)).toEqual([
      [shapeOp(rid(D, 1), L1, 'W', { 'p.n': 'mine' })],
    ]);
    converged(a, b);
    expect(b.getShownValue(x, 'p.n')).toBe('twin');
    expect(b.getShownValue(rid(D, 1), 'p.n')).toBe('mine');
  });

  it('keeps a batch skipped whole, with what it would take taken, and names that after it', () => {
    const { hub, a, b } = started();
    const [g1, g2] = [rid(B, 1), rid(B, 2)];
    const group = (id: string, key: string): Operation => ({
      type: 'create',
      id,
      kind: 'group',
      place: { parent: L1, key },
    });
    b.edit([group(g1, 'G'), group(g2, 'H')]);
    syncClients(a, b);
    const x = rid(A, 1);
    const n = a.replica.nextBatchNumber;
    a.edit([
      shapeOp(x, L1, 'W'),
      { ...imp, first: 2 } as Operation,
      { type: 'place', id: g1, parent: g2, key: 'V' },
    ]);
    a.edit([{ type: 'set', id: x, field: 'p.n', value: 'mine' }]);
    a.edit([
      { type: 'set', id: L1, field: 'opacity', value: 0.5 },
      { ...imp, first: 100, key: 'Z' } as Operation,
    ]);
    // B puts the second group in the first, so the first in the second is a cycle; the other
    // instance creates the id the first batch of A creates
    b.edit([{ type: 'place', id: g2, parent: g1, key: 'V' }]);
    b.send();
    twin(hub, n, [shapeOp(x, L1, 'X', { 'p.n': 'twin' })]);
    a.receive();
    const change = a.replica.changeWriter(D, { reason: 'writerInUse' });
    a.history.changeWriter(change);
    // The first is skipped whole as it is made again, and kept as the writer wrote it. Its id and
    // its number stay taken: the second names the new id, which no record holds, and is kept too,
    // without a write to the record of the other instance
    expect(change.failed.map((f) => [f.batch.batchNumber, f.reason])).toEqual([
      [n, 'cycle'],
      [n + 1, 'missing'],
    ]);
    expect(change.failed[1]?.batch.operations).toEqual([
      { type: 'set', id: x, field: 'p.n', value: 'mine' },
    ]);
    expect(change.recordIds.get(x)).toBe(rid(D, 1));
    // The new attaches are counted in the order of the waiting batches, the skipped one included:
    // the attach of the first takes D-2 to D-7, and that of the third the numbers after them
    expect(change.recordIds.get(rid(A, 2))).toBe(rid(D, 2));
    expect(change.recordIds.get(rid(A, 100))).toBe(rid(D, 8));
    expect(change.recordIds.size).toBe(1 + 6 + 6);
    expect(change.batches[0]?.operations[1]).toEqual({ ...imp, writer: D, first: 8, key: 'Z' });
    expect([...change.renumbered]).toEqual([[n + 2, 3]]);
    expect(change.batches.map((m) => m.batchNumber)).toEqual([3]);
    expect(a.replica.nextBatchNumber).toBe(4);
    expect(a.replica.failed.map((f) => f.batch.batchNumber)).toEqual([n, n + 1]);
    converged(a, b);
    expect(b.getShownValue(x, 'p.n')).toBe('twin');
    expect(b.getConfirmedSummary().records.some((r) => r.id === rid(D, 1))).toBe(false);
    expect(b.getShownValue(L1, 'opacity')).toBe(0.5);
    expect(b.getShownValue(g2, 'name')).toBeUndefined();
  });

  it('makes again as a new attach an attach of a name the other instance attached', () => {
    const { hub, a, b } = started();
    const n = a.edit([imp], 'import');
    // The other instance attaches the same block under the same name, accepted first
    twin(hub, n, [{ ...imp, key: 'T' } as Operation]);
    a.receive();
    const change = a.replica.changeWriter(D, { reason: 'writerInUse' });
    a.history.changeWriter(change);
    // No batch of this instance whose acceptance came holds the name: the confirmed state does
    // not count, and the attach takes the writer and the first number of the new writer
    expect(change.failed).toEqual([]);
    expect(change.batches.map((m) => m.operations)).toEqual([[{ ...imp, writer: D, first: 1 }]]);
    expect(change.recordIds.get(rid(A, 1))).toBe(rid(D, 1));
    expect(change.lastRecordNumber).toBe(6);
    converged(a, b);
    expect(b.getConfirmedSummary().blocks.map((s) => [s.name, s.block, s.key, s.attached])).toEqual(
      [
        [rid(A, 1), 'imp', 'T', true],
        [rid(D, 1), 'imp', 'W', true],
      ],
    );
  });

  it('names the new attach in the undo, the redo and a write of a row made offline', () => {
    const { a, b } = started();
    a.goOffline();
    a.edit([imp], 'import');
    a.edit([{ type: 'set', id: rid(A, 3), field: 'p.n', value: 'three' }]);
    // Taken back and done again offline: the batches not sent are dropped and made again
    a.history.undo();
    a.history.undo();
    a.history.redo();
    a.history.redo();
    // Then a detach and a redo of the attach, which wait
    a.edit([{ type: 'detach', attach: rid(A, 1) }], 'undo');
    a.edit([imp], 'redo');
    const before = a.replica.waiting.map((w) => w.operations);
    expect(before.map((ops) => ops[0]?.type)).toEqual(['attach', 'set', 'detach', 'attach']);
    const change = a.replica.changeWriter(D, { reason: 'writerInUse' });
    a.history.changeWriter(change);
    expect(change.failed).toEqual([]);
    // No block is written again: every operation names the attach of the new writer, its rows by
    // their new ids
    const name = rid(D, 1);
    const swap = (v: unknown): unknown =>
      JSON.parse(
        JSON.stringify(v)
          .replaceAll(`"${A}"`, `"${D}"`)
          .replaceAll(`"${rid(A, 1)}"`, `"${name}"`)
          .replaceAll(`"${rid(A, 3)}"`, `"${rid(D, 3)}"`),
      );
    expect(change.batches.map((m) => m.operations)).toEqual(swap(before));
    expect(
      change.batches.flatMap((m) => m.operations).some((op) => JSON.stringify(op).includes(A)),
    ).toBe(false);
    a.goOnline();
    converged(a, b);
    expect(b.getShownValue(rid(D, 3), 'p.n')).toBe('three');
    expect(b.getShownValue(rid(D, 6), 'p.n')).toBe(5);
    expect(b.getConfirmedSummary().blocks.map((s) => [s.name, s.attached])).toEqual([[name, true]]);
    // The history follows the new names: the undo of the redo detaches the new attach
    a.history.undo();
    converged(a, b);
    expect(b.getConfirmedSummary().blocks.map((s) => [s.name, s.attached])).toEqual([
      [name, false],
    ]);
    expect(b.getShownSummary().records.find((r) => r.id === rid(D, 3))?.live).toBe(false);
  });

  it('keeps the name of an attach accepted before in a redo that waits, with the writes since', () => {
    const { a, b } = started();
    a.edit([imp], 'import');
    syncClients(a, b);
    a.history.undo();
    syncClients(a, b);
    // B writes a row of the attach detached: the write is kept in it
    b.edit([{ type: 'set', id: rid(A, 2), field: 'p.n', value: 'by b' }]);
    syncClients(a, b);
    a.goOffline();
    a.history.redo();
    const change = a.replica.changeWriter(D, { reason: 'writerInUse' });
    a.history.changeWriter(change);
    // The redo of an attach a batch of this instance whose acceptance came holds is not written
    // again, and passes
    expect(change.failed).toEqual([]);
    expect(change.recordIds.size).toBe(0);
    expect(change.batches.map((m) => m.operations)).toEqual([[imp]]);
    a.goOnline();
    converged(a, b);
    expect(b.getShownValue(rid(A, 2), 'p.n')).toBe('by b');
    expect(b.getConfirmedSummary().blocks.map((s) => [s.name, s.attached])).toEqual([
      [rid(A, 1), true],
    ]);
  });

  it('keeps the name of a redo of an attach of another writer', () => {
    const { a, b } = started();
    a.edit([imp], 'import');
    syncClients(a, b);
    a.history.undo();
    syncClients(a, b);
    b.goOffline();
    b.edit([imp], 'redo');
    const change = b.replica.changeWriter(D, { reason: 'writerInUse' });
    b.history.changeWriter(change);
    // The attach is of the writer A, not of the writer id before: it is a redo, not a new attach
    expect(change.failed).toEqual([]);
    expect(change.recordIds.size).toBe(0);
    expect(change.batches.map((m) => m.operations)).toEqual([[imp]]);
    b.goOnline();
    converged(a, b);
    expect(a.getConfirmedSummary().blocks.map((s) => [s.name, s.attached])).toEqual([
      [rid(A, 1), true],
    ]);
  });

  it('keeps the name of a redo of an attach accepted before its batch came back', () => {
    const { hub, a, b } = started();
    // A batch of B is before the import in the log: the import is accepted ahead of the
    // confirmed state of A, and waits accepted
    b.edit([{ type: 'set', id: L1, field: 'name', value: 'b' }]);
    b.send();
    const n = a.edit([imp], 'import');
    a.send();
    expect(a.replica.accept(n, hub.getSerial(A, n) as number)).toEqual({});
    expect(a.replica.waiting.map((w) => w.batchNumber)).toEqual([n]);
    a.goOffline();
    // A detach and a redo of the attach, written while it waits accepted
    a.edit([{ type: 'detach', attach: rid(A, 1) }], 'undo');
    a.edit([imp], 'redo');
    const change = a.replica.changeWriter(D, { reason: 'writerInUse' });
    a.history.changeWriter(change);
    // The detach and the redo of the attach the accepted import holds keep its name
    expect(change.failed).toEqual([]);
    expect(change.recordIds.size).toBe(0);
    expect(change.batches.map((m) => m.operations)).toEqual([
      [{ type: 'detach', attach: rid(A, 1) }],
      [imp],
    ]);
    a.goOnline();
    converged(a, b);
    expect(b.getConfirmedSummary().blocks.map((s) => [s.name, s.attached])).toEqual([
      [rid(A, 1), true],
    ]);
  });
});
