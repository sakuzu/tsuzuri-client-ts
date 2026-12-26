// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The children with their keys and the place of a record, read without making the records
 * (`listChildKeys`, `getPlace`), give what the records read one by one give: through an overlay (its
 * own records, records it took away, rows of blocks it put whole, the records underneath) and
 * through a state that records what is put in it
 */

import type { Value } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { Operation } from '../src/batch.js';
import { keyBetween } from '../src/order-key.js';
import { Replica } from '../src/replica.js';
import {
  type ChildKeys,
  isLive,
  MemoryRulesState,
  OverlayRulesState,
  orderedChildKeys,
  orderedChildren,
  RecordingState,
  type RulesState,
} from '../src/store.js';
import { MemoryClient, MemorySequencer, syncClients } from '../src/testing.js';
import { A, B, DRAWING, figure, L1, rid, S, SETTINGS } from './scenarios/common.js';
import { blockRowsOf } from './support/block-rows.js';

const L2 = '0000000000000-2';
const G1 = rid(S, 10);

const ROWS = Array.from({ length: 6 }, (_, i) => ({
  geometry: { type: 'Point', coordinates: [i, i] } as Value,
  'p.n': i as Value,
}));
const blocks = {
  getRows: (name: string) => blockRowsOf(name === 'imp' || name === 'own' ? ROWS : undefined),
};

/** A state in memory that gives the children with their keys and the places, as a product does */
class KeyedState extends MemoryRulesState {
  listChildKeys(parent: string | null): ChildKeys {
    const ids: string[] = [];
    const keys: string[] = [];
    for (const id of this.listChildIds(parent)) {
      ids.push(id);
      keys.push(this.getRecord(id)?.place?.key ?? '');
    }
    return { ids, keys };
  }

  getPlace(id: string) {
    return this.getRecord(id)?.place;
  }
}

/** The children with their keys as the records give them, as pairs sorted by id */
function readOneByOne(state: RulesState, parent: string | null): [string, string][] {
  const ids = [...state.listChildIds(parent)];
  return ids.map((id): [string, string] => [id, state.getRecord(id)?.place?.key ?? '']).sort();
}

function readTogether(state: RulesState, parent: string | null): [string, string][] {
  if (!state.listChildKeys) throw new Error('the state does not give the children with their keys');
  const { ids, keys } = state.listChildKeys(parent);
  return ids.map((id, i): [string, string] => [id, keys[i] as string]).sort();
}

/** Compares the two reads of every parent and every id */
function expectSame(state: RulesState, ids: readonly string[], what: string): void {
  expect(state.listChildKeys, `${what}: listChildKeys`).toBeDefined();
  expect(state.getPlace, `${what}: getPlace`).toBeDefined();
  for (const parent of [null, L1, L2, G1, rid(A, 1)]) {
    const together = readTogether(state, parent);
    expect(together, `${what}: the children of ${parent}`).toEqual(readOneByOne(state, parent));
    expect(orderedChildKeys(state, parent).ids, `${what}: the order of ${parent}`).toEqual(
      orderedChildren(new RecordingState(withoutKeys(state)), parent),
    );
  }
  for (const id of ids) {
    const place = state.getPlace?.(id);
    expect(place, `${what}: the place of ${id}`).toEqual(state.getRecord(id)?.place);
  }
}

/** A state that reads through another without the reads of the keys and the places */
function withoutKeys(state: RulesState): RulesState {
  return new Proxy(state, {
    get(target, name) {
      if (name === 'listChildKeys' || name === 'getPlace') return undefined;
      const value = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** A replica over a state that reads the keys, with what a server sent, and its own batches */
function scene() {
  const confirmed = new KeyedState();
  const replica = new Replica({ schema: DRAWING, writer: A, confirmed, blocks });
  replica.receive({
    serial: 1,
    writer: S,
    batchNumber: 1,
    seen: 0,
    purpose: 'setup',
    operations: [
      { type: 'create', id: L1, kind: 'layer', place: { parent: null, key: 'V' }, fields: {} },
      { type: 'create', id: L2, kind: 'layer', place: { parent: null, key: 'W' }, fields: {} },
      { type: 'create', id: G1, kind: 'group', place: { parent: L1, key: 'X' }, fields: {} },
      figure(rid(S, 1), L1, 'a1'),
      figure(rid(S, 2), L1, 'b1'),
      figure(rid(S, 3), G1, 'a1'),
      figure(rid(S, 4), L2, 'a1'),
      figure(rid(S, 5), L1, 'c1'),
      {
        type: 'attach',
        block: 'imp',
        kind: 'figure',
        writer: B,
        first: 1,
        count: ROWS.length,
        parent: L2,
        key: 'Y',
      } as Operation,
    ],
  });
  // Batches of its own that wait: a record made, moved into a group and to another layer, taken
  // away, rows of a block attached, rows of a block moved and taken away
  replica.write([
    figure(rid(A, 1), L1, 'd1'),
    { type: 'place', id: rid(S, 1), parent: G1, key: 'b1' },
    { type: 'place', id: rid(S, 2), parent: L2, key: 'Z' },
    { type: 'delete', id: rid(S, 5) },
    { type: 'place', id: rid(B, 2), parent: L1, key: 'e1' },
    { type: 'delete', id: rid(B, 3) },
  ]);
  replica.write([
    {
      type: 'attach',
      block: 'own',
      kind: 'figure',
      writer: A,
      first: 10,
      count: 3,
      parent: G1,
      key: 'c1',
    } as Operation,
  ]);
  // The scene is what it says (a batch skipped would leave nothing to compare)
  expect(confirmed.getRecord(rid(B, 6))?.place?.parent).toBe(L2);
  expect(confirmed.getRecord(rid(S, 3))?.place?.parent).toBe(G1);
  expect(replica.shown.getRecord(rid(S, 1))?.place?.parent).toBe(G1);
  expect(replica.shown.getRecord(rid(S, 2))?.place?.parent).toBe(L2);
  expect(replica.shown.getRecord(rid(B, 2))?.place?.parent).toBe(L1);
  expect(replica.shown.getRecord(rid(S, 5))?.deleted).toBe(true);
  expect(replica.shown.getRecord(rid(A, 11))?.place?.parent).toBe(G1);
  const ids = [
    L1,
    L2,
    G1,
    rid(A, 1),
    ...[1, 2, 3, 4, 5, 6].map((n) => rid(S, n)),
    ...[1, 2, 3, 4, 5, 6, 7].map((n) => rid(B, n)),
    ...[10, 11, 12, 13].map((n) => rid(A, n)),
  ];
  return { replica, confirmed, ids };
}

describe('the children with their keys and the places read without the records', () => {
  it('of the state underneath, as it gives them', () => {
    const { confirmed, ids } = scene();
    expectSame(confirmed, ids, 'confirmed');
  });

  it('through the overlay of the batches that wait', () => {
    const { replica, ids } = scene();
    expectSame(replica.shown, ids, 'shown');
  });

  it('through an overlay of one batch with its own writes', () => {
    const { replica, ids } = scene();
    const batch = new OverlayRulesState(replica.shown);
    const moved = batch.writable(rid(S, 4));
    const from = moved.place;
    moved.place = { parent: G1, key: 'd1' };
    batch.moved(rid(S, 4), from);
    batch.putRecord(rid(S, 6), undefined);
    expectSame(batch, ids, 'batch');
  });

  it('through a state that records what is put in it', () => {
    const { replica, ids } = scene();
    expectSame(new RecordingState(replica.shown), ids, 'recording');
  });

  it('are not given by an overlay over a state that does not give them', () => {
    const overlay = new OverlayRulesState(new MemoryRulesState());
    expect(overlay.listChildKeys).toBeUndefined();
    expect(overlay.getPlace).toBeUndefined();
    expect(new RecordingState(overlay).listChildKeys).toBeUndefined();
  });
});

describe('the children of a parent many operations look up', () => {
  it('are put back in their order, past the lookups after which their indexes are read once', () => {
    const hub = new MemorySequencer();
    hub.submit({
      writer: S,
      batchNumber: 1,
      seen: 0,
      purpose: 'setup',
      operations: [
        { type: 'create', id: SETTINGS, kind: 'settings', fields: {} },
        { type: 'create', id: L1, kind: 'layer', place: { parent: null, key: 'V' }, fields: {} },
      ],
    });
    const a = new MemoryClient(hub, { schema: DRAWING, writer: A });
    const b = new MemoryClient(hub, { schema: DRAWING, writer: B });
    syncClients(a, b);
    const ids = Array.from({ length: 60 }, (_, i) => rid(A, i + 1));
    let key: string | null = null;
    const made = ids.map((id) => {
      key = keyBetween(key, null);
      return figure(id, L1, key);
    });
    a.history.write(made, 'edit');
    syncClients(a, b);
    const before = orderedChildren(b.replica.shown, L1);
    expect(before).toEqual(ids);
    // Every other one, and the last twenty, into a group: more lookups than INDEX_AFTER
    const group = rid(A, 100);
    const moved = ids.filter((_, i) => i % 2 === 1 || i >= 40);
    let at: string | null = null;
    a.edit(
      [
        { type: 'create', id: group, kind: 'group', place: { parent: L1, key: 'W' }, fields: {} },
        ...moved.map((id): Operation => {
          at = keyBetween(at, null);
          return { type: 'place', id, parent: group, key: at };
        }),
      ],
      'edit',
    );
    syncClients(a, b);
    expect(orderedChildren(b.replica.shown, group)).toEqual(moved);
    expect(a.history.undo()).not.toBeNull();
    syncClients(a, b);
    // The group taken back stays a tombstone among the children
    const live = orderedChildren(b.replica.shown, L1).filter((id) => isLive(b.replica.shown, id));
    expect(live).toEqual(before);
    a.history.redo();
    syncClients(a, b);
    expect(orderedChildren(b.replica.shown, group)).toEqual(moved);
  });
});
