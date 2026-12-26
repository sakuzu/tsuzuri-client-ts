// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Batches written offline: they have their serials when they arrive, after what others wrote
 * meanwhile, so their writes stay (the protocol, section 17). No clock is read
 */

import { runBatches } from '../vector-runner.js';
import {
  A,
  B,
  C,
  DRAWING,
  eid,
  eq,
  figure,
  L1,
  rec,
  rid,
  S,
  type Scenario,
  SETTINGS,
  Seq,
} from './common.js';

function laterStays(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [figure(x, L1, 'V')]);
  q.add(B, 2, [{ type: 'set', id: x, field: 'name', value: 'online' }]);
  q.add(B, 3, [{ type: 'set', id: L1, field: 'opacity', value: 0.5 }]);
  // A went offline after serial 2 and comes back now
  q.add(A, 2, [
    { type: 'set', id: x, field: 'name', value: 'offline' },
    { type: 'set', id: x, field: 'p.note', value: 'offline' },
  ]);
  return {
    name: 'offline-later-stays',
    description:
      'A writer comes back after writing offline: its batch has its serial when it arrives, so a field another writer wrote while it was away takes the offline value; a field nobody wrote takes it too, and what the other writer wrote to other targets stays.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq([rec(s, x).fields.name, rec(s, x).fields['p.note']], ['offline', 'offline'], 'fields');
      eq(rec(s, L1).fields.opacity, 0.5, 'opacity');
    },
  };
}

function deletedLayer(): Scenario {
  const q = new Seq().setup();
  const l2 = rid(A, 1);
  q.add(A, 1, [{ type: 'create', id: l2, kind: 'layer', place: { parent: null, key: 'k' } }]);
  q.add(B, 2, [{ type: 'delete', id: l2 }]);
  q.add(A, 2, [figure(rid(A, 2), l2, 'V'), figure(rid(A, 3), l2, 'k')]);
  q.add(
    B,
    4,
    [{ type: 'restore', id: l2, condition: { revision: { writer: B, batchNumber: 1 } } }],
    'undo',
  );
  return {
    name: 'offline-deleted-layer',
    description:
      'Figures drawn offline in a layer another writer deleted meanwhile are made there, and are not live (tombstoned). When the layer is restored, they come back with it.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['tombstoned', 'tombstoned'], 'ok'],
    check: (s) =>
      eq([rec(s, rid(A, 2)).live, rec(s, rid(A, 3)).live], [true, true], 'live after the restore'),
  };
}

function afterReplace(): Scenario {
  const q = new Seq().setup();
  const y = rid(B, 1);
  q.add(A, 1, [{ type: 'max', id: SETTINGS, field: 'counter.figure', value: 3 }]);
  const snapshot = runBatches(DRAWING, q.batches).state;
  q.add(A, 2, [{ type: 'max', id: SETTINGS, field: 'counter.figure', value: 8 }]);
  q.add(B, 3, [
    { type: 'set', id: L1, field: 'name', value: 'B' },
    figure(y, L1, 'k', { name: 'y' }),
  ]);
  q.add(S, 4, [{ type: 'replace', snapshot: 'v2' }], 'job');
  // A wrote offline before the replace, and its batch comes back after it
  q.add(A, 3, [
    { type: 'set', id: L1, field: 'name', value: 'A' },
    { type: 'set', id: L1, field: 'opacity', value: 0.2 },
    { type: 'set', id: y, field: 'name', value: 'z' },
  ]);
  return {
    name: 'offline-after-replace',
    description:
      'The document is replaced by a version: every target is last written by the replace, and a record the version does not hold (made after it) becomes a tombstone with its fields. A batch written before the replace and applied after it is applied as any other: its writes stay, and its write of the record made after the version is kept in the tombstone (tombstoned). A field merged by max keeps the larger of the value before and the value of the version.',
    snapshots: { v2: snapshot },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', ['applied', 'applied', 'tombstoned']],
    check: (s) => {
      eq(rec(s, L1).fields, { name: 'A', opacity: 0.2 }, 'fields');
      eq(rec(s, SETTINGS).fields['counter.figure'], 8, 'counter');
      eq(rec(s, L1).base, [5, S, 2], 'base');
      eq(
        [rec(s, y).deleted, rec(s, y).base, rec(s, y).fields.name],
        [true, [5, S, 2], 'z'],
        'the record made after the version',
      );
    },
  };
}

function elementAfterReplace(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  const G = 'geometry';
  q.add(A, 1, [
    figure(x, L1, 'V', {
      [G]: {
        type: 'LineString',
        coordinates: [
          [0, 0],
          [10, 0],
        ],
      },
    }),
  ]);
  const snapshot = runBatches(DRAWING, q.batches).state;
  q.add(A, 2, [
    {
      type: 'vertexInsert',
      id: x,
      field: G,
      after: eid(A, 1, 0),
      element: eid(A, 2, 0),
      at: [5, 0],
    },
  ]);
  q.add(S, 3, [{ type: 'replace', snapshot: 'v2' }], 'job');
  // C wrote before the replace, having seen the point A added, and its batch comes after it
  q.add(C, 3, [
    { type: 'vertexMove', id: x, field: G, element: eid(A, 2, 0), at: [5, 5] },
    { type: 'vertexMove', id: x, field: G, element: eid(A, 1, 1), at: [10, 5] },
  ]);
  return {
    name: 'offline-element-after-replace',
    description:
      'The document is replaced by a version that does not hold a point added after it. A batch written before the replace and applied after it that moves that point names an element the field does not have: the move is skipped alone (missing), and is not kept in a tombstone. Its move of a point the version holds is applied.',
    snapshots: { v2: snapshot },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', ['missing', 'applied']],
    check: (s) =>
      eq(
        (rec(s, x).fields[G] as { coordinates: unknown }).coordinates,
        [
          [0, 0],
          [10, 5],
        ],
        'coordinates',
      ),
  };
}

function undoLater(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [{ type: 'set', id: L1, field: 'name', value: 'A' }, figure(x, L1, 'V')]);
  q.add(B, 2, [{ type: 'set', id: L1, field: 'name', value: 'B' }]);
  // A deleted a figure and undid both of its steps offline, before it had seen the write of B
  q.add(A, 2, [{ type: 'delete', id: x }]);
  q.add(
    A,
    2,
    [{ type: 'restore', id: x, condition: { revision: { writer: A, batchNumber: 2 } } }],
    'undo',
  );
  q.add(A, 2, [{ type: 'set', id: L1, field: 'name', value: 'Layer 1' }], 'undo');
  return {
    name: 'offline-undo-later',
    description:
      'An undo written offline is a later write when it comes back: it writes over what another writer wrote meanwhile. A restore names the batch of the delete it takes back, not a serial, so it is written before that batch has its serial.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(rec(s, L1).fields.name, 'Layer 1', 'name');
      eq(rec(s, x).live, true, 'live');
    },
  };
}

export const scenarios: Scenario[] = [
  laterStays(),
  deletedLayer(),
  afterReplace(),
  elementAfterReplace(),
  undoLater(),
];
