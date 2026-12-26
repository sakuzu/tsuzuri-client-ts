// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Delete and restore: a deleted record is a tombstone that keeps its fields; what is under it is
 * deleted with it; only a restore with its condition brings it back
 */

import { A, B, eq, figure, L1, rec, rid, type Scenario, Seq } from './common.js';

function layerAndBack(): Scenario {
  const q = new Seq().setup();
  const g = rid(A, 1);
  const x = rid(A, 2);
  const y = rid(A, 3);
  q.add(A, 1, [
    { type: 'create', id: g, kind: 'group', place: { parent: L1, key: 'V' } },
    figure(x, g, 'V', { name: 'x' }),
    figure(y, L1, 'k'),
  ]);
  q.add(A, 2, [{ type: 'delete', id: L1 }]);
  q.add(B, 3, [{ type: 'set', id: x, field: 'name', value: 'b' }]);
  q.add(
    A,
    3,
    [{ type: 'restore', id: L1, condition: { revision: { writer: A, batchNumber: 2 } } }],
    'undo',
  );
  return {
    name: 'delete-layer-and-back',
    description:
      'Deleting a layer is one write: everything under it is deleted with it. A write under it is kept in the tombstone (tombstoned). Restoring the layer, on the condition that its delete was the revision of it, brings back everything under it, with what was written in it meanwhile.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['tombstoned'], 'ok'],
    check: (s) => {
      eq([rec(s, g).live, rec(s, x).live, rec(s, y).live], [true, true, true], 'live');
      eq(rec(s, x).fields.name, 'b', 'name');
    },
  };
}

/** A layer, and a figure in the first layer, made by A */
function twoLayers(): { q: Seq; l2: string; f: string } {
  const q = new Seq().setup();
  const l2 = rid(A, 1);
  const f = rid(A, 2);
  q.add(A, 1, [
    { type: 'create', id: l2, kind: 'layer', place: { parent: null, key: 'k' } },
    figure(f, L1, 'V'),
  ]);
  return { q, l2, f };
}

function deleteThenMoveIn(): Scenario {
  const { q, l2, f } = twoLayers();
  q.add(B, 2, [{ type: 'delete', id: l2 }]);
  // A had not seen the delete
  q.add(A, 2, [{ type: 'place', id: f, parent: l2, key: 'V' }]);
  q.add(
    B,
    4,
    [{ type: 'restore', id: l2, condition: { revision: { writer: B, batchNumber: 1 } } }],
    'undo',
  );
  return {
    name: 'delete-then-move-in',
    description:
      'A writer moves a figure into a layer another writer deleted first, without having seen it: the move is skipped alone (notLive), and the figure stays where it was. When the layer comes back, the figure is still where it was.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['notLive'], 'ok'],
    check: (s) => eq([rec(s, f).place, rec(s, f).live], [{ parent: L1, key: 'V' }, true], 'f'),
  };
}

function moveInThenDelete(): Scenario {
  const { q, l2, f } = twoLayers();
  q.add(A, 2, [{ type: 'place', id: f, parent: l2, key: 'V' }]);
  // B had not seen the move
  q.add(B, 2, [{ type: 'delete', id: l2 }]);
  q.add(
    B,
    4,
    [{ type: 'restore', id: l2, condition: { revision: { writer: B, batchNumber: 1 } } }],
    'undo',
  );
  return {
    name: 'delete-after-move-in',
    description:
      'A writer moves a figure into a layer, and another, who had not seen it, deletes the layer: the figure goes with the layer, and comes back with it.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => eq([rec(s, f).place, rec(s, f).live], [{ parent: l2, key: 'V' }, true], 'f'),
  };
}

function deleteThenMoveOut(): Scenario {
  const { q, l2, f } = twoLayers();
  q.add(B, 2, [{ type: 'delete', id: L1 }]);
  // A had not seen the delete
  q.add(A, 2, [{ type: 'place', id: f, parent: l2, key: 'V' }]);
  q.add(
    B,
    4,
    [{ type: 'restore', id: L1, condition: { revision: { writer: B, batchNumber: 1 } } }],
    'undo',
  );
  return {
    name: 'delete-then-move-out',
    description:
      'A writer moves a figure out of a layer another writer deleted first, without having seen it: the figure is not live, so the move is skipped alone (notLive) and does not bring the figure back. When the layer comes back, the figure comes back with it, where it was.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['notLive'], 'ok'],
    check: (s) => eq([rec(s, f).place, rec(s, f).live], [{ parent: L1, key: 'V' }, true], 'f'),
  };
}

function restoreCondition(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'delete', id: L1 }]);
  q.add(
    B,
    2,
    [{ type: 'restore', id: L1, condition: { revision: { writer: B, batchNumber: 1 } } }],
    'undo',
  );
  q.add(
    A,
    2,
    [{ type: 'restore', id: L1, condition: { revision: { writer: A, batchNumber: 1 } } }],
    'undo',
  );
  return {
    name: 'delete-restore-condition',
    description:
      'A restore holds only when the revision of the tombstone is the delete it names: the restore of another writer does not hold.',
    batches: q.batches,
    expect: ['ok', 'ok', ['conditionFailed'], 'ok'],
    check: (s) => eq(rec(s, L1).live, true, 'live'),
  };
}

function overNewerEdit(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [figure(x, L1, 'V')]);
  q.add(B, 2, [{ type: 'set', id: x, field: 'name', value: 'b' }]);
  q.add(A, 2, [{ type: 'delete', id: x }]);
  return {
    name: 'delete-over-newer-edit',
    description:
      'A delete does not meet the writes of the fields: it is applied even when another writer wrote the record after the serial the batch had seen, and the record keeps that write in its tombstone.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['applied']],
    check: (s) => eq([rec(s, x).deleted, rec(s, x).fields.name], [true, 'b'], 'tombstone'),
  };
}

function twice(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [figure(x, L1, 'V')]);
  // A and B delete x without having seen each other; the delete of A comes first
  q.add(A, 2, [{ type: 'delete', id: x }]);
  q.add(B, 2, [{ type: 'delete', id: x }]);
  q.add(
    B,
    2,
    [{ type: 'restore', id: x, condition: { revision: { writer: B, batchNumber: 1 } } }],
    'undo',
  );
  q.add(
    A,
    4,
    [{ type: 'restore', id: x, condition: { revision: { writer: A, batchNumber: 2 } } }],
    'undo',
  );
  return {
    name: 'delete-twice',
    description:
      'Two writers delete one record without having seen each other: the delete that comes first is applied, and the second changes nothing, so the revision of the tombstone stays the first. The undo of the second does not hold; the undo of the first brings the record back.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['unchanged'], ['conditionFailed'], 'ok'],
    check: (s) => {
      eq(rec(s, x).live, true, 'live');
      eq(rec(s, x).writes?.$deleted, [6, A, 3], 'last write of the tombstone');
    },
  };
}

function twiceOtherFirst(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [figure(x, L1, 'V')]);
  // The same, the delete of B first
  q.add(B, 2, [{ type: 'delete', id: x }]);
  q.add(A, 2, [{ type: 'delete', id: x }]);
  q.add(
    A,
    4,
    [{ type: 'restore', id: x, condition: { revision: { writer: A, batchNumber: 2 } } }],
    'undo',
  );
  q.add(
    B,
    4,
    [{ type: 'restore', id: x, condition: { revision: { writer: B, batchNumber: 1 } } }],
    'undo',
  );
  return {
    name: 'delete-twice-other-first',
    description:
      'As delete-twice, with the delete of the other writer first: the undo of the writer whose delete came second does not hold, and the undo of the other brings the record back.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['unchanged'], ['conditionFailed'], 'ok'],
    check: (s) => eq(rec(s, x).live, true, 'live'),
  };
}

function underDeleted(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [figure(x, L1, 'V')]);
  q.add(A, 2, [{ type: 'delete', id: L1 }]);
  // B had not seen the delete of the layer
  q.add(B, 2, [{ type: 'delete', id: x }]);
  q.add(
    A,
    3,
    [{ type: 'restore', id: L1, condition: { revision: { writer: A, batchNumber: 2 } } }],
    'undo',
  );
  q.add(
    B,
    5,
    [{ type: 'restore', id: x, condition: { revision: { writer: B, batchNumber: 1 } } }],
    'undo',
  );
  return {
    name: 'delete-under-deleted',
    description:
      'A writer deletes a record that is not live only because another writer deleted its layer: the record becomes a tombstone of its own (tombstoned). When the layer comes back, the record stays deleted; the undo of its writer brings it back.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['tombstoned'], 'ok', 'ok'],
    check: (s) => {
      eq([rec(s, L1).live, rec(s, x).live], [true, true], 'live');
      eq(rec(s, x).writes?.$deleted, [6, B, 2], 'last write of the tombstone');
    },
  };
}

function underDeletedOtherFirst(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [figure(x, L1, 'V')]);
  // B deletes the record first; A, who had not seen it, deletes the layer
  q.add(B, 2, [{ type: 'delete', id: x }]);
  q.add(A, 2, [{ type: 'delete', id: L1 }]);
  q.add(
    A,
    4,
    [{ type: 'restore', id: L1, condition: { revision: { writer: A, batchNumber: 2 } } }],
    'undo',
  );
  return {
    name: 'delete-under-deleted-other-first',
    description:
      'As delete-under-deleted, with the delete of the record first: when the layer comes back, the record stays deleted, whichever delete came first.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => eq([rec(s, L1).live, rec(s, x).live], [true, false], 'live'),
  };
}

function containerAndContentInOneBatch(): Scenario {
  const q = new Seq().setup();
  const g = rid(A, 1);
  const x = rid(A, 2);
  const h = rid(A, 3);
  const y = rid(A, 4);
  q.add(A, 1, [
    { type: 'create', id: g, kind: 'group', place: { parent: L1, key: 'V' } },
    figure(x, g, 'V'),
    { type: 'create', id: h, kind: 'group', place: { parent: L1, key: 'W' } },
    figure(y, h, 'V'),
  ]);
  // A deletes a group and a figure in it together
  q.add(A, 2, [
    { type: 'delete', id: g },
    { type: 'delete', id: x },
  ]);
  q.add(
    A,
    3,
    [{ type: 'restore', id: g, condition: { revision: { writer: A, batchNumber: 2 } } }],
    'undo',
  );
  // B deletes the layer; A, who had not seen it, deletes a group and a figure in it together
  q.add(B, 4, [{ type: 'delete', id: L1 }]);
  q.add(A, 4, [
    { type: 'delete', id: h },
    { type: 'delete', id: y },
  ]);
  q.add(
    B,
    6,
    [{ type: 'restore', id: L1, condition: { revision: { writer: B, batchNumber: 1 } } }],
    'undo',
  );
  q.add(
    A,
    7,
    [{ type: 'restore', id: h, condition: { revision: { writer: A, batchNumber: 4 } } }],
    'undo',
  );
  return {
    name: 'delete-container-and-content',
    description:
      'A delete of a record that is not live because an operation before in the same batch deleted its container changes nothing (unchanged), so the record comes back with the container. So it does when another writer had deleted a container above both: the group becomes a tombstone of its own (tombstoned) and stays deleted when the layer comes back, and the undo of the group brings the figure back with it.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      ['applied', 'unchanged'],
      'ok',
      'ok',
      ['tombstoned', 'unchanged'],
      'ok',
      'ok',
    ],
    check: (s) => {
      eq([rec(s, g).live, rec(s, x).live], [true, true], 'the first group');
      eq([rec(s, h).live, rec(s, y).live], [true, true], 'the second group');
    },
  };
}

function restoreLive(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [
    { type: 'restore', id: L1, condition: { revision: { writer: A, batchNumber: 1 } } },
  ]);
  return {
    name: 'delete-restore-live',
    description: 'Restoring a record that is not deleted changes nothing.',
    batches: q.batches,
    expect: ['ok', ['unchanged']],
  };
}

export const scenarios: Scenario[] = [
  layerAndBack(),
  deleteThenMoveIn(),
  moveInThenDelete(),
  deleteThenMoveOut(),
  restoreCondition(),
  overNewerEdit(),
  twice(),
  twiceOtherFirst(),
  underDeleted(),
  underDeletedOtherFirst(),
  containerAndContentInOneBatch(),
  restoreLive(),
];
