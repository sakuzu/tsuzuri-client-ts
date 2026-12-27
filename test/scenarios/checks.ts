// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The checks: a batch with an operation that cannot be applied is skipped whole, so a batch
 * that makes one record out of others never loses them without making it. A write of something
 * that is not live is not a failed check: it is kept in the tombstone (`tombstoned`)
 */

import type { Value } from '@sakuzu/tabane';
import type { Operation } from '../../src/batch.js';
import { A, B, eid, eq, figure, L1, rec, rid, S, type Scenario, Seq } from './common.js';

function moveNotLive(): Scenario {
  const q = new Seq().setup();
  const l2 = rid(A, 1);
  const f = rid(A, 2);
  const g1 = rid(A, 3);
  const g2 = rid(A, 4);
  const h = rid(A, 5);
  const made = rid(B, 1);
  q.add(A, 1, [
    { type: 'create', id: l2, kind: 'layer', place: { parent: null, key: 'k' } },
    figure(f, L1, 'V'),
    { type: 'create', id: g1, kind: 'group', place: { parent: L1, key: 'W' } },
    { type: 'create', id: g2, kind: 'group', place: { parent: g1, key: 'V' } },
    figure(h, g1, 'k'),
  ]);
  q.add(A, 2, [
    { type: 'delete', id: l2 },
    { type: 'delete', id: g2 },
  ]);
  // B had not seen the deletes
  q.add(B, 2, [figure(made, l2, 'V')]);
  q.add(B, 2, [
    { type: 'place', id: f, parent: l2, key: 'k' },
    { type: 'set', id: f, field: 'name', value: 'b' },
  ]);
  q.add(B, 2, [{ type: 'place', id: made, parent: L1, key: 'X' }]);
  q.add(B, 2, [{ type: 'place', id: g1, parent: g2, key: 'k' }]);
  // A deletes a group and then moves a figure out of it, in one batch
  q.add(A, 7, [
    { type: 'delete', id: g1 },
    { type: 'place', id: h, parent: L1, key: 'X' },
  ]);
  return {
    name: 'check-move-not-live',
    description:
      'A record made under a deleted parent is made there, and is not live (tombstoned). A move is applied only when the record it moves and the parent it moves it to are both live: a record moved under a deleted parent, a record under a deleted parent moved out of it, and a group moved under a deleted group under it (which would be a cycle) are each skipped alone (notLive), the rest of their batches applied. The operations of a batch are applied in their order, so a record moved out of a group the same batch deleted before is not live and stays.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      'ok',
      ['tombstoned'],
      ['notLive', 'applied'],
      ['notLive'],
      ['notLive'],
      ['applied', 'notLive'],
    ],
    check: (s) => {
      eq(rec(s, made).place, { parent: l2, key: 'V' }, 'place of the record made');
      eq(rec(s, made).live, false, 'live');
      eq(rec(s, f).place, { parent: L1, key: 'V' }, 'place of the record moved');
      eq(rec(s, f).fields.name, 'b', 'the rest of the batch');
      eq(rec(s, g1).place, { parent: L1, key: 'W' }, 'place of the group');
      eq([rec(s, h).place, rec(s, h).live], [{ parent: g1, key: 'k' }, false], 'the figure');
    },
  };
}

function parentKind(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 2);
  q.add(A, 1, [
    { type: 'create', id: rid(A, 1), kind: 'group', place: { parent: null, key: 'k' } },
  ]);
  q.add(A, 1, [figure(x, L1, 'V'), figure(rid(A, 3), x, 'V')]);
  return {
    name: 'check-parent-kind',
    description:
      'The schema does not let a group be placed at the root, nor a figure under a figure: the batch is skipped whole, and the figure the same batch made first is not made either.',
    batches: q.batches,
    expect: ['ok', { skip: 'parentKind', op: 0 }, { skip: 'parentKind', op: 1 }],
    check: (s) => eq(s.records.length, 2, 'records'),
  };
}

function cycle(): Scenario {
  const q = new Seq().setup();
  const g1 = rid(A, 1);
  const g2 = rid(A, 2);
  q.add(A, 1, [
    { type: 'create', id: g1, kind: 'group', place: { parent: L1, key: 'V' } },
    { type: 'create', id: g2, kind: 'group', place: { parent: g1, key: 'V' } },
  ]);
  q.add(A, 2, [{ type: 'place', id: g1, parent: g2, key: 'V' }]);
  q.add(B, 2, [{ type: 'place', id: g1, parent: g1, key: 'V' }]);
  return {
    name: 'check-cycle',
    description: 'A group placed under itself, or under a group in it, is a cycle.',
    batches: q.batches,
    expect: ['ok', 'ok', { skip: 'cycle', op: 0 }, { skip: 'cycle', op: 0 }],
  };
}

function writeDeleted(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [figure(x, L1, 'V')]);
  q.add(B, 2, [{ type: 'delete', id: L1 }]);
  q.add(A, 2, [{ type: 'set', id: x, field: 'name', value: 'n' }, figure(rid(A, 2), L1, 'k')]);
  q.add(A, 3, [{ type: 'set', id: x, field: 'name', value: 'm' }]);
  return {
    name: 'check-write-deleted',
    description:
      'A write of a record under a deleted layer is kept in its tombstone (tombstoned), whether the writer had seen the delete or not, and does not skip its batch: a record made under the layer is made there. The records do not come back.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['tombstoned', 'tombstoned'], ['tombstoned']],
    check: (s) => {
      eq([rec(s, x).live, rec(s, rid(A, 2)).live], [false, false], 'live');
      eq(rec(s, x).fields.name, 'm', 'name kept in the tombstone');
      eq(rec(s, x).writes?.name, [5, A, 3], 'last write of name');
    },
  };
}

function composeAtomic(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  const y = rid(A, 2);
  q.add(A, 1, [figure(x, L1, 'V'), figure(y, L1, 'k')]);
  q.add(A, 2, [
    { type: 'delete', id: x },
    { type: 'delete', id: y },
    { type: 'create', id: rid(A, 3), kind: 'figure', place: { parent: null, key: 'V' } },
  ]);
  return {
    name: 'check-compose-atomic',
    description:
      'A batch deletes two figures and makes one out of them where the schema does not let a figure be (at the root): it is skipped whole, so the two figures stay.',
    batches: q.batches,
    expect: ['ok', 'ok', { skip: 'parentKind', op: 2 }],
    check: (s) => eq([rec(s, x).live, rec(s, y).live], [true, true], 'live'),
  };
}

function missing(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'set', id: rid(A, 9), field: 'name', value: 'n' }]);
  q.add(A, 1, [{ type: 'delete', id: rid(A, 9) }]);
  // The record is looked up before the value is checked against its field
  q.add(A, 1, [{ type: 'set', id: rid(A, 9), field: 'name', value: 1 }]);
  return {
    name: 'check-missing',
    description:
      'A write or a delete of a record that was never made. It is missing even when the value does not fit the field.',
    batches: q.batches,
    expect: [
      'ok',
      { skip: 'missing', op: 0 },
      { skip: 'missing', op: 0 },
      { skip: 'missing', op: 0 },
    ],
  };
}

/** The form of a place is checked after its record is looked up, unlike that of the operation */
function missingPlace(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [figure(rid(A, 1), L1, 'V')]);
  q.add(A, 1, [{ type: 'place', id: rid(A, 9), parent: L1, key: '!' }]);
  q.add(A, 1, [{ type: 'place', id: rid(A, 1), parent: L1, key: '!' }]);
  return {
    name: 'check-missing-place',
    description:
      'A move to a place whose key is malformed. Of a record that was never made it is missing, whatever the key is: the form of a place is checked after the record. Of a record that is there it is invalid.',
    batches: q.batches,
    expect: ['ok', 'ok', { skip: 'missing', op: 0 }, { skip: 'invalid', op: 0 }],
  };
}

function notPlaceable(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [
    { type: 'create', id: rid(A, 1), kind: 'settings', place: { parent: null, key: 'k' } },
  ]);
  q.add(A, 1, [{ type: 'create', id: rid(A, 2), kind: 'layer' }]);
  q.add(A, 1, [{ type: 'place', id: '0000000000000-0', parent: null, key: 'k' }]);
  // A place that is null is one that is there
  q.add(A, 1, [
    { type: 'create', id: rid(A, 3), kind: 'settings', place: null } as unknown as Operation,
  ]);
  return {
    name: 'check-not-placeable',
    description:
      'A kind that is not placed is made without a place, a null one included, and never moved; a kind that is placed is made with one.',
    batches: q.batches,
    expect: [
      'ok',
      { skip: 'notPlaceable', op: 0 },
      { skip: 'notPlaceable', op: 0 },
      { skip: 'notPlaceable', op: 0 },
      { skip: 'notPlaceable', op: 0 },
    ],
  };
}

function serverOnly(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'set', id: L1, field: 'lockedBy', value: 'user-a' }]);
  q.add(S, 1, [{ type: 'set', id: L1, field: 'lockedBy', value: 'user-a' }], 'job');
  return {
    name: 'check-server-only',
    description:
      'A field the schema gives to servers is written by the writers of servers only (writer ids with the top bit set).',
    batches: q.batches,
    expect: ['ok', { skip: 'serverOnly', op: 0 }, 'ok'],
    check: (s) => eq(rec(s, L1).fields.lockedBy, 'user-a', 'lockedBy'),
  };
}

function invalid(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'set', id: L1, field: 'name', value: 5 }]);
  q.add(A, 1, [{ type: 'textReplace', id: L1, field: 'name' } as unknown as Operation]);
  q.add(A, 1, [{ type: 'restore', id: L1 } as unknown as Operation]);
  q.add(A, 1, [{ type: 'set', id: L1, field: '$place', value: 1 }]);
  q.add(A, 1, [{ type: 'create', id: rid(A, 1), kind: '$k', place: { parent: null, key: 'k' } }]);
  q.add(A, 1, [{ type: 'place', id: L1, parent: null, key: 'k0' }]);
  q.add(A, 1, [
    {
      type: 'max',
      id: L1,
      field: 'opacity',
      value: 1,
      condition: { revision: { writer: A, batchNumber: 1 } },
    } as unknown as Operation,
  ]);
  q.add(A, 1, [
    {
      type: 'set',
      id: L1,
      field: 'opacity',
      value: 1,
      condition: { revision: { writer: A, batchNumber: 1 } },
    } as unknown as Operation,
  ]);
  return {
    name: 'check-invalid',
    description:
      'Malformed operations: a value of the wrong type, an operation of a type the protocol does not define, a restore without its condition, a field name of the protocol, a kind name of the protocol, a key ending with 0, and a condition on an operation that takes none (a max, a set).',
    batches: q.batches,
    expect: [
      'ok',
      { skip: 'invalid', op: 0 },
      { skip: 'unsupported', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
    ],
  };
}

function ownRange(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [figure(rid(B, 1), L1, 'V')]);
  q.add(S, 1, [
    { type: 'create', id: 'legacy-0001', kind: 'layer', place: { parent: null, key: 'k' } },
  ]);
  q.add(A, 1, [
    { type: 'create', id: 'legacy-0002', kind: 'layer', place: { parent: null, key: 'k' } },
  ]);
  return {
    name: 'check-own-range',
    description:
      'A client makes records with ids of its own writer only. A server may make any id, an opaque id of a record moved in from another system included.',
    batches: q.batches,
    expect: ['ok', { skip: 'invalid', op: 0 }, 'ok', { skip: 'invalid', op: 0 }],
  };
}

function unknownKind(): Scenario {
  const q = new Seq().setup();
  const st = rid(A, 1);
  q.add(A, 1, [
    {
      type: 'create',
      id: st,
      kind: 'sticker',
      place: { parent: L1, key: 'V' },
      fields: { text: 'hi', anything: [1, 2] },
    },
  ]);
  q.add(A, 2, [figure(rid(A, 2), st, 'V')]);
  q.add(B, 3, [{ type: 'set', id: st, field: 'text', value: 'yo' }]);
  return {
    name: 'check-unknown-kind',
    description:
      'A kind the schema does not name is kept and synced: it may be placed under any parent, hold any field, and be a parent of any kind.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => eq(rec(s, st).fields, { anything: [1, 2], text: 'yo' }, 'fields'),
  };
}

/** A value of `depth` arrays, one in the other, around `inner` */
function nested(depth: number, inner: Value): Value {
  let v = inner;
  for (let i = 0; i < depth; i++) v = [v];
  return v;
}

/** A value of `depth` objects, one in the other */
function nestedObjects(depth: number): Value {
  let v: Value = 1;
  for (let i = 0; i < depth; i++) v = { a: v };
  return v;
}

function depth(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  const y = rid(A, 2);
  const w = rid(A, 3);
  const set = (value: Value): Operation => ({ type: 'set', id: x, field: 'p.note', value });
  const lists = (n: number): Value => ({ type: 'Lists', coordinates: nested(n, []) });
  q.add(A, 1, [figure(x, L1, 'V', { 'p.note': nested(24, 1) })]);
  q.add(A, 2, [figure(y, L1, 'k', { 'p.note': nested(25, 1) })]);
  q.add(A, 2, [set(nestedObjects(24))]);
  q.add(A, 3, [set(nestedObjects(25))]);
  // An empty array counts as one of a value in it, and a field the schema does not name as any
  q.add(A, 3, [set(nested(24, []))]);
  q.add(A, 3, [{ type: 'set', id: L1, field: 'unnamed', value: nested(25, 1) }]);
  // The object that holds the points of a shape is one, the lists of its points the others
  q.add(A, 3, [figure(y, L1, 'k', { geometry: lists(23) })]);
  q.add(A, 3, [figure(w, L1, 'q', { geometry: lists(22) })]);
  return {
    name: 'check-depth',
    description:
      'The value of a field nests at most 24 arrays and objects: one of 25 is malformed, whichever operation writes it, in a field the schema does not name too, and in the object of a shape, which is one of them.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      { skip: 'invalid', op: 0 },
      'ok',
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      'ok',
    ],
    check: (s) => {
      eq(rec(s, x).fields['p.note'], nestedObjects(24), 'p.note');
      eq(rec(s, w).fields.geometry, lists(22), 'geometry');
    },
  };
}

function depthOfSetMany(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  const setMany = (value: Value): Operation => ({
    type: 'setMany',
    selection: { rows: [], ids: [x] },
    field: 'p.note',
    value,
  });
  q.add(A, 1, [figure(x, L1, 'V')]);
  q.add(A, 2, [setMany(nested(24, 1))]);
  q.add(A, 3, [setMany(nested(25, 1))]);
  return {
    name: 'check-depth-set-many',
    description:
      'The value of a write of many records nests at most 24 arrays and objects, as that of a write of one: one of 25 is malformed.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', { skip: 'invalid', op: 0 }],
    check: (s) => eq(rec(s, x).fields['p.note'], nested(24, 1), 'p.note'),
  };
}

function restoreInvalid(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  const condition = { revision: { writer: A, batchNumber: 2 } };
  const note = (value: string): Operation => ({ type: 'set', id: x, field: 'p.note', value });
  q.add(A, 1, [
    figure(x, L1, 'V', {
      geometry: {
        type: 'LineString',
        coordinates: [
          [0, 0],
          [10, 0],
        ],
      },
    }),
  ]);
  q.add(A, 2, [{ type: 'vertexDelete', id: x, field: 'geometry', element: eid(A, 1, 1) }]);
  // Invalid, though the form of the operation is right: the batch is skipped whole
  q.add(A, 3, [
    note('of a field that is no shape'),
    { type: 'vertexRestore', id: x, field: 'p.note', element: eid(A, 1, 1), condition },
  ]);
  q.add(A, 3, [
    note('of a point as a list'),
    { type: 'partRestore', id: x, field: 'geometry', element: eid(A, 1, 1), condition },
  ]);
  // No batch has the number 0, so no condition names one
  q.add(A, 3, [
    note('of a batch of number 0'),
    { type: 'restore', id: x, condition: { revision: { writer: A, batchNumber: 0 } } },
  ]);
  // Any other reason skips the operation alone
  q.add(A, 3, [
    note('kept'),
    { type: 'vertexRestore', id: rid(A, 9), field: 'geometry', element: eid(A, 1, 1), condition },
    { type: 'vertexRestore', id: x, field: 'geometry', element: eid(A, 9, 1), condition },
  ]);
  return {
    name: 'check-restore-invalid',
    description:
      'An operation with a condition is skipped alone when a check fails, but for one that is invalid: a restore of a point in a field that is no shape, and of a point as a list, skip their batches whole though they are well formed, and so does one whose condition names a batch of the number 0. A restore in a record that is not there, or of an element the shape does not have, is skipped alone (missing), and the rest of its batch is applied.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      'ok',
      { skip: 'invalid', op: 1 },
      { skip: 'invalid', op: 1 },
      { skip: 'invalid', op: 1 },
      ['applied', 'missing', 'missing'],
    ],
    check: (s) => eq(rec(s, x).fields['p.note'], 'kept', 'p.note'),
  };
}

function nullMembers(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  const place = { parent: L1, key: 'V' };
  const create = (members: object) =>
    ({ type: 'create', id: x, kind: 'figure', place, ...members }) as unknown as Operation;
  const line: Value = { type: 'LineString', coordinates: [[0, 0]] };
  q.add(A, 1, [create({ fields: null })]);
  q.add(A, 1, [create({ fields: { geometry: line }, condition: null })]);
  q.add(A, 1, [create({ fields: { geometry: line } })]);
  const insert = (members: object) =>
    ({
      type: 'vertexInsert',
      id: x,
      field: 'geometry',
      element: eid(A, q.nextBatch(A), 0),
      at: [1, 1],
      ...members,
    }) as unknown as Operation;
  q.add(A, 4, [insert({ after: null })]);
  q.add(A, 4, [insert({ after: eid(A, 3, 0), before: null })]);
  q.add(A, 4, [insert({ after: eid(A, 3, 0), in: null })]);
  q.add(A, 4, [
    { type: 'deleteMany', selection: { rows: null, ids: [x] } } as unknown as Operation,
  ]);
  return {
    name: 'check-null-members',
    description:
      'A member that is null is there: an optional member that takes no null (the fields of a create, a condition, the places of an insert, the rows of a selection) is malformed when it is null, and is left out when it is not used.',
    batches: q.batches,
    expect: [
      'ok',
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      'ok',
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
    ],
    check: (s) => eq(rec(s, x).fields.geometry, line, 'geometry'),
  };
}

function nameLength(): Scenario {
  const q = new Seq().setup();
  // A code point beyond the basic plane is one character, though two units of UTF-16
  const long = (n: number) => '\u{1F600}'.repeat(n);
  const set = (field: string): Operation => ({ type: 'set', id: L1, field, value: 1 });
  const make = (id: string): Operation => ({
    type: 'create',
    id,
    kind: 'layer',
    place: { parent: null, key: 'k' },
  });
  q.add(A, 1, [set(long(256))]);
  q.add(A, 2, [set(long(257))]);
  q.add(S, 2, [make(long(256))]);
  q.add(S, 2, [make(long(257))]);
  q.add(S, 2, [make('$root')]);
  return {
    name: 'check-name-length',
    description:
      'The name of a field and an opaque id are of 1 to 256 characters, counted as Unicode code points: 256 of two units of UTF-16 are taken, and 257 are malformed. An opaque id does not start with $.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      { skip: 'invalid', op: 0 },
      'ok',
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
    ],
    check: (s) => eq(rec(s, L1).fields[long(256)], 1, 'the field'),
  };
}

function batchHead(): Scenario {
  const q = new Seq().setup();
  const set = (value: string): Operation => ({ type: 'set', id: L1, field: 'name', value });
  const put = (writer: string, batchNumber: number, value: string, previousWriters?: string[]) =>
    q.put({
      writer,
      batchNumber,
      seen: 1,
      purpose: 'edit',
      operations: [set(value)],
      ...(previousWriters && { previousWriters }),
    });
  put(A, 0, 'of the number 0');
  put('0000000000000', 1, 'of writer 0');
  put(A, 1, 'after writer 0', ['0000000000000']);
  put(A, 2, 'taken');
  return {
    name: 'check-batch-head',
    description:
      'The batches of a writer are numbered from 1, and writer 0 writes none: a batch of the number 0, one of writer 0, and one that names writer 0 among the previous writers are malformed and skipped whole, their operations not read (operation -1).',
    batches: q.batches,
    expect: [
      'ok',
      { skip: 'invalid', op: -1 },
      { skip: 'invalid', op: -1 },
      { skip: 'invalid', op: -1 },
      'ok',
    ],
    check: (s) => eq(rec(s, L1).fields.name, 'taken', 'name'),
  };
}

function depthOfElements(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  const y = rid(A, 2);
  // The lists of a shape: the root, and 21 parts one in the other, the innermost of no element
  const lists = (n: number, innermost: Value = []): Value => ({
    type: 'Lists',
    coordinates: nested(n, innermost),
  });
  q.add(A, 1, [figure(x, L1, 'V', { geometry: lists(21) }), figure(y, L1, 'k')]);
  const add = (within: string, element: string, value: Value): Operation => ({
    type: 'partInsert',
    id: x,
    field: 'geometry',
    in: within,
    element,
    value,
  });
  const innermost = eid(A, 1, 20);
  // 25 with the object and the 22 lists above it, then 24
  q.add(A, 2, [add(innermost, eid(A, 2, 0), nested(1, []))]);
  q.add(A, 2, [add(innermost, eid(A, 3, 0), [])]);
  // A list in one that is deleted is as deep as in one that is not
  q.add(B, 4, [{ type: 'partDelete', id: x, field: 'geometry', element: eid(A, 3, 0) }]);
  q.add(A, 4, [add(eid(A, 3, 0), eid(A, 4, 0), [])]);
  // A point is an array too: one in the innermost list, 24 deep, would be the 25th
  q.add(A, 4, [
    {
      type: 'vertexInsert',
      id: x,
      field: 'geometry',
      in: eid(A, 3, 0),
      element: eid(A, 5, 0),
      at: [1, 2],
    },
  ]);
  // A point 24 deep is not, in a list that holds no part
  const z = rid(A, 3);
  const made = q.nextBatch(A);
  q.add(A, 4, [figure(z, L1, 'q', { geometry: lists(21) })]);
  q.add(A, 4, [
    {
      type: 'vertexInsert',
      id: z,
      field: 'geometry',
      in: eid(A, made, 20),
      element: eid(A, made + 1, 0),
      at: [1, 2],
    },
  ]);
  // The depth is checked before the ids
  q.add(A, 4, [add(innermost, eid(A, 3, 0), nested(1, []))]);
  return {
    name: 'check-depth-of-elements',
    description:
      'A part or a vertex is not added where the value of the field would nest more than 24 arrays and objects: the object of the shape, the lists above the element, the lists of a part and the point itself count, a deleted list as any other. The depth is checked before the ids are.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      { skip: 'invalid', op: 0 },
      'ok',
      'ok',
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      'ok',
      'ok',
      { skip: 'invalid', op: 0 },
    ],
    check: (s) => {
      eq(rec(s, x).fields.geometry, lists(21), 'geometry');
      eq(rec(s, z).fields.geometry, lists(21, [[1, 2]]), 'geometry');
    },
  };
}

function depthWithoutKey(): Scenario {
  const q = new Seq();
  const x = rid(A, 1);
  // The value of the field is the lists: no object holds them
  q.add(A, 0, [
    {
      type: 'create',
      id: x,
      kind: 'item',
      place: { parent: null, key: 'V' },
      fields: { shape: nested(22, []) },
    },
  ]);
  const add = (batch: number, value: Value): Operation => ({
    type: 'partInsert',
    id: x,
    field: 'shape',
    in: eid(A, 1, 21),
    element: eid(A, batch, 0),
    value,
  });
  q.add(A, 1, [add(2, nested(1, []))]);
  q.add(A, 1, [add(3, [])]);
  return {
    name: 'check-depth-without-key',
    schema: 'plane',
    description:
      'A shape whose value is the lists of its points has no object around them, so its lists nest one deeper than those of a shape with a key of its points: a part is added 24 deep, and not 25.',
    batches: q.batches,
    expect: ['ok', { skip: 'invalid', op: 0 }, 'ok'],
    check: (s) => eq(rec(s, x).fields.shape, nested(23, []), 'shape'),
  };
}

function nullShape(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  const line = (points: Value): Value => ({ type: 'LineString', coordinates: points });
  const points: Value = [
    [0, 0],
    [1, 1],
  ];
  q.add(A, 1, [figure(x, L1, 'V', { geometry: line(points) })]);
  q.add(A, 2, [{ type: 'set', id: x, field: 'geometry', value: null }]);
  q.add(B, 2, [
    { type: 'vertexMove', id: x, field: 'geometry', element: eid(A, 1, 0), at: [5, 5] },
    { type: 'set', id: x, field: 'p.note', value: 'kept' },
  ]);
  q.add(B, 2, [
    { type: 'vertexInsert', id: x, field: 'geometry', element: eid(B, 2, 0), at: [5, 5] },
    { type: 'partInsert', id: x, field: 'geometry', element: eid(B, 2, 1), value: points },
  ]);
  return {
    name: 'shape-null',
    description:
      'A null written to a shape field is its value, and no shape: a move of a vertex that was there, and an insert at the root that names no element, are each skipped alone (missing).',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['missing', 'applied'], ['missing', 'missing']],
    check: (s) => {
      eq(rec(s, x).fields, { geometry: null, 'p.note': 'kept' }, 'fields');
      eq(rec(s, x).shapes, undefined, 'shapes');
    },
  };
}

export const scenarios: Scenario[] = [
  moveNotLive(),
  parentKind(),
  cycle(),
  writeDeleted(),
  composeAtomic(),
  missing(),
  missingPlace(),
  notPlaceable(),
  serverOnly(),
  invalid(),
  ownRange(),
  unknownKind(),
  depth(),
  depthOfSetMany(),
  restoreInvalid(),
  nullMembers(),
  nameLength(),
  batchHead(),
  depthOfElements(),
  depthWithoutKey(),
  nullShape(),
];
