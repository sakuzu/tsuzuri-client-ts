// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Undo and redo: a writer takes back a step of its own by writing back the values the step
 * changed, as any other write (the protocol, section 10). Only the restores carry a condition
 */

import { keyBetween } from '../../src/order-key.js';
import { A, B, eq, figure, L1, rec, rid, type Scenario, Seq } from './common.js';

const last = (writer: string, batch: number) => ({ revision: { writer, batchNumber: batch } });

function setAndRedo(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'set', id: L1, field: 'name', value: 'A' }]);
  q.add(A, 2, [{ type: 'set', id: L1, field: 'name', value: 'Layer 1' }], 'undo');
  q.add(A, 3, [{ type: 'set', id: L1, field: 'name', value: 'A' }], 'redo');
  return {
    name: 'undo-set-and-redo',
    description:
      'An undo writes the value the field had before the step, without a condition; a redo writes again the value the step wrote.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => eq(rec(s, L1).fields.name, 'A', 'name'),
  };
}

function setAfterOther(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'set', id: L1, field: 'name', value: 'A' }]);
  q.add(B, 2, [{ type: 'set', id: L1, field: 'name', value: 'B' }]);
  q.add(A, 3, [{ type: 'set', id: L1, field: 'name', value: 'Layer 1' }], 'undo');
  return {
    name: 'undo-set-after-other',
    description:
      'Another writer wrote the field after the write an undo takes back: the undo is a later write, and writes over it.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => eq(rec(s, L1).fields.name, 'Layer 1', 'name'),
  };
}

function create(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [figure(x, L1, 'V')]);
  q.add(A, 2, [{ type: 'delete', id: x }], 'undo');
  q.add(A, 3, [{ type: 'restore', id: x, condition: last(A, 2) }], 'redo');
  return {
    name: 'undo-create',
    description:
      'An undo of a create deletes the record; its redo restores it, on the condition that the delete of the undo is the revision of the tombstone.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => eq(rec(s, x).live, true, 'live'),
  };
}

function createTouched(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  const l2 = rid(A, 2);
  const y = rid(B, 1);
  q.add(A, 1, [
    figure(x, L1, 'V'),
    { type: 'create', id: l2, kind: 'layer', place: { parent: null, key: 'k' } },
  ]);
  q.add(B, 2, [{ type: 'set', id: x, field: 'p.n', value: 1 }, figure(y, l2, 'V')]);
  q.add(
    A,
    3,
    [
      { type: 'delete', id: l2 },
      { type: 'delete', id: x },
    ],
    'undo',
  );
  return {
    name: 'undo-create-touched',
    description:
      'An undo of a create deletes the record even when another writer wrote it, or made a record under it: the record goes with what the other writer wrote in it, kept in its tombstone, and a redo would bring it back with that.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq([rec(s, x).live, rec(s, l2).live, rec(s, y).live], [false, false, false], 'live');
      eq(rec(s, x).fields['p.n'], 1, 'the write of the other writer, in the tombstone');
    },
  };
}

function otherTargets(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [
    { type: 'set', id: L1, field: 'name', value: 'A' },
    { type: 'set', id: L1, field: 'opacity', value: 0.5 },
  ]);
  q.add(B, 2, [
    { type: 'set', id: L1, field: 'opacity', value: 1 },
    { type: 'set', id: L1, field: 'visible', value: false },
  ]);
  q.add(
    A,
    3,
    [
      { type: 'set', id: L1, field: 'opacity' },
      { type: 'set', id: L1, field: 'name', value: 'Layer 1' },
    ],
    'undo',
  );
  return {
    name: 'undo-other-targets',
    description:
      'An undo writes back every target its step wrote, over what another writer wrote since (the field is taken away again, as it had no value before the step); a target the step did not write keeps what the other writer did.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => eq(rec(s, L1).fields, { name: 'Layer 1', visible: false }, 'fields'),
  };
}

function lenient(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [figure(x, L1, 'V')]);
  q.add(A, 2, [
    { type: 'delete', id: x },
    { type: 'set', id: L1, field: 'name', value: 'n' },
  ]);
  q.add(B, 3, [{ type: 'restore', id: x, condition: last(A, 2) }]);
  q.add(B, 4, [{ type: 'delete', id: x }]);
  q.add(
    A,
    3,
    [
      { type: 'restore', id: x, condition: last(A, 2) },
      { type: 'set', id: L1, field: 'name', value: 'Layer 1' },
      { type: 'restore', id: rid(A, 9), condition: last(A, 2) },
    ],
    'undo',
  );
  return {
    name: 'undo-lenient',
    description:
      'An operation with a condition is skipped alone, not with its batch: a restore whose condition does not hold (another writer deleted the record again), and one of a record that is not there, are skipped with their reasons, and the rest of the undo is applied.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', ['conditionFailed', 'applied', 'missing']],
    check: (s) => {
      eq(rec(s, L1).fields.name, 'Layer 1', 'name');
      eq(rec(s, x).live, false, 'live');
    },
  };
}

function placeBetween(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  const y = rid(A, 2);
  const z = rid(A, 3);
  const w = rid(B, 1);
  q.add(A, 1, [figure(x, L1, 'a'), figure(y, L1, 'k'), figure(z, L1, 'u')]);
  q.add(A, 2, [{ type: 'place', id: x, parent: L1, key: 'x' }]);
  q.add(B, 3, [figure(w, L1, 'f')]);
  // The undo puts the shape back before the one that followed it, where that one is now
  q.add(A, 4, [{ type: 'place', id: x, parent: L1, key: keyBetween('f', 'k') }], 'undo');
  return {
    name: 'undo-place-between',
    description:
      'An undo of a move puts the record back between the records that were next to it, where they are now: a record another writer added there stays where it is.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => eq(s.order[L1], [w, x, y, z], 'order'),
  };
}

function joinedStep(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [{ type: 'set', id: L1, field: 'name', value: 'a' }]);
  q.add(A, 2, [figure(x, L1, 'V')]);
  q.add(A, 3, [
    { type: 'set', id: L1, field: 'name', value: 'ab' },
    { type: 'set', id: x, field: 'p.n', value: 1 },
  ]);
  q.add(
    A,
    4,
    [
      { type: 'delete', id: x },
      { type: 'set', id: L1, field: 'name', value: 'Layer 1' },
    ],
    'undo',
  );
  return {
    name: 'undo-joined-step',
    description:
      'An undo of a step of several batches of one edit puts each target back to the value before the first batch; a record the step made is deleted.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(rec(s, L1).fields.name, 'Layer 1', 'name');
      eq(rec(s, x).live, false, 'live');
    },
  };
}

function groupAndUngroup(): Scenario {
  const q = new Seq().setup();
  const f1 = rid(A, 1);
  const f2 = rid(A, 2);
  const g = rid(A, 3);
  const into = (id: string, parent: string, key: string) =>
    ({ type: 'place', id, parent, key }) as const;
  q.add(A, 1, [figure(f1, L1, 'V'), figure(f2, L1, 'W')]);
  // A groups the two figures, takes it back and does it again
  q.add(A, 2, [
    { type: 'create', id: g, kind: 'group', place: { parent: L1, key: 'U' } },
    into(f1, g, 'V'),
    into(f2, g, 'W'),
  ]);
  q.add(A, 3, [into(f2, L1, 'W'), into(f1, L1, 'V'), { type: 'delete', id: g }], 'undo');
  q.add(
    A,
    4,
    [{ type: 'restore', id: g, condition: last(A, 3) }, into(f1, g, 'V'), into(f2, g, 'W')],
    'redo',
  );
  // A takes the figures out of the group, and takes that back
  q.add(A, 5, [into(f1, L1, 'V'), into(f2, L1, 'W'), { type: 'delete', id: g }]);
  q.add(
    A,
    6,
    [{ type: 'restore', id: g, condition: last(A, 5) }, into(f2, g, 'W'), into(f1, g, 'V')],
    'undo',
  );
  return {
    name: 'undo-group-and-ungroup',
    description:
      'The operations of a batch are applied in their order, each on what the ones before it did. A group is made before the figures move into it, and deleted after they move out of it; so are the undo and the redo of a step that groups figures, and of one that takes them out of the group: a restore of the group comes before the moves into it, and the group comes back with its figures.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(rec(s, g).live, true, 'the group');
      eq(
        [rec(s, f1).place, rec(s, f2).place],
        [
          { parent: g, key: 'V' },
          { parent: g, key: 'W' },
        ],
        'f',
      );
    },
  };
}

export const scenarios: Scenario[] = [
  setAndRedo(),
  setAfterOther(),
  create(),
  createTouched(),
  otherTargets(),
  lenient(),
  placeBetween(),
  joinedStep(),
  groupAndUngroup(),
];
