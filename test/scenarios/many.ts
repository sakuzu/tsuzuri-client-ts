// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Operations of many records (the protocol, sections 7.6 and 8.13): a `setMany` writes one value
 * to the field of every record of its selection, rows of blocks and other records, as a `set` of
 * each, checked record by record in the order of the selection (Appendix B). A `deleteMany`
 * deletes them as a `delete` of each, and a `restoreMany` brings them back as a `restore` of each
 */

import type { Value } from '@sakuzu/tabane';
import type { Operation, Selection } from '../../src/batch.js';
import { A, B, eid, eq, figure, L1, rec, rid, S, type Scenario, Seq } from './common.js';

const many = (selection: unknown, field: string, ...value: Value[]): Operation =>
  ({
    type: 'setMany',
    selection: selection as Selection,
    field,
    ...(value.length > 0 ? { value: value[0] } : {}),
  }) as Operation;

const set = (id: string, field: string, ...value: Value[]): Operation =>
  ({ type: 'set', id, field, ...(value.length > 0 ? { value: value[0] } : {}) }) as Operation;

const pointRows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    geometry: { type: 'Point', coordinates: [i, i] },
    'p.n': i,
  }));

const attach = (first: number, count: number): Operation => ({
  type: 'attach',
  block: 'blk',
  kind: 'figure',
  writer: A,
  first,
  count,
  parent: L1,
  key: 'V',
});

const F1 = rid(A, 1);
const F2 = rid(A, 2);
const F3 = rid(A, 3);

function ids(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [
    figure(F1, L1, 'V', { 's.color': 'blue' }),
    figure(F2, L1, 'W', { 's.color': 'red' }),
  ]);
  q.add(B, 2, [many({ ids: [F1, F2] }, 's.color', 'red')]);
  q.add(A, 2, [figure(F3, L1, 'X', {})]);
  q.add(B, 3, [many({ ids: [F1, F2] }, 's.color', 'red')]);
  return {
    name: 'set-many-ids',
    description:
      'A setMany writes one value to the field of every record its ids name, as a set of each: a record that holds the value already is unchanged and keeps its revision, and the operation is applied when it changed a record. A record made after the selection is not in it. A setMany that changes no record is unchanged.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', ['unchanged']],
    check: (s) => {
      eq(rec(s, F1).writes, { 's.color': [3, B, 1] }, 'the record changed');
      eq(rec(s, F2).writes, undefined, 'the record that held the value');
      eq(rec(s, F3).fields, {}, 'the record made after');
    },
  };
}

function rows(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [attach(1, 4)], 'import');
  q.add(B, 2, [many({ rows: [[F1, [0, [2, 2]]]] }, 'p.n', 7)]);
  q.add(A, 3, [{ type: 'detach', attach: F1 }], 'undo');
  q.add(B, 3, [many({ rows: [[F1, [[0, 4]]]] }, 's.color', 'red')]);
  q.add(A, 5, [attach(1, 4)], 'redo');
  return {
    name: 'set-many-rows',
    description:
      'A setMany names rows of an attach, by the name of the attach (the id of its first record), by their numbers and runs of numbers, and writes each row it names. Once the attach is detached, what it writes to its rows is kept in them (tombstoned), and shows when it is attached again.',
    blocks: { blk: pointRows(4) },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', ['tombstoned'], 'ok'],
    check: (s) => {
      eq(
        [1, 2, 3, 4].map((n) => rec(s, rid(A, n)).fields['p.n']),
        [7, 1, 7, 7],
        'the rows named',
      );
      eq(
        [1, 2, 3, 4].map((n) => rec(s, rid(A, n)).fields['s.color']),
        ['red', 'red', 'red', 'red'],
        'kept in the rows of the detached block',
      );
    },
  };
}

function rowsAndIds(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [figure(F1, L1, 'W', {})]);
  q.add(A, 2, [attach(2, 3)], 'import');
  q.add(B, 3, [many({ rows: [[rid(A, 2), [[1, 2]]]], ids: [F1, rid(A, 3)] }, 's.color', 'green')]);
  return {
    name: 'set-many-rows-and-ids',
    description:
      'A selection names rows of attaches and other records by their ids. A record it names twice, as a row and by its id, is written once.',
    blocks: { blk: pointRows(3) },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(
        [1, 2, 3, 4].map((n) => rec(s, rid(A, n)).fields['s.color']),
        ['green', undefined, 'green', 'green'],
        'the records named',
      );
    },
  };
}

function takeAway(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [
    figure(F1, L1, 'V', { 's.color': 'blue', 's.width': 2 }),
    figure(F2, L1, 'W', { 's.width': 2 }),
  ]);
  q.add(B, 2, [many({ ids: [F1, F2] }, 's.color')]);
  q.add(B, 3, [many({ ids: [F2] }, 's.color')]);
  return {
    name: 'set-many-take-away',
    description:
      'A setMany without a value takes the field away from every record of its selection: a record without the field is unchanged.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['unchanged']],
    check: (s) => eq(rec(s, F1).fields, { 's.width': 2 }, 'the field taken away'),
  };
}

function deleted(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [
    figure(F1, L1, 'V', { 's.color': 'blue' }),
    figure(F2, L1, 'W', { 's.color': 'blue' }),
  ]);
  q.add(A, 2, [{ type: 'delete', id: F2 }]);
  q.add(B, 2, [many({ ids: [F1, F2] }, 's.color', 'red')]);
  q.add(B, 2, [many({ ids: [F2] }, 's.color', 'green')]);
  q.add(
    A,
    5,
    [{ type: 'restore', id: F2, condition: { revision: { writer: A, batchNumber: 2 } } }],
    'undo',
  );
  return {
    name: 'set-many-deleted',
    description:
      'A record of the selection that is no longer live gets what the setMany gives in its tombstone, and the batch is applied: the operation is applied when it changed a record that is live, else tombstoned. The record shows the value when it comes back.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', ['tombstoned'], 'ok'],
    check: (s) => {
      eq(rec(s, F2).live, true, 'brought back');
      eq(rec(s, F2).fields['s.color'], 'green', 'with the value kept in its tombstone');
    },
  };
}

function beforeSet(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [
    figure(F1, L1, 'V', { 's.color': 'blue' }),
    figure(F2, L1, 'W', { 's.color': 'blue' }),
  ]);
  q.add(B, 2, [many({ ids: [F1, F2] }, 's.color', 'red')]);
  q.add(A, 2, [set(F1, 's.color', 'yellow')]);
  return {
    name: 'set-many-before-set',
    description:
      'A setMany meets the other writes of the field of each record as any write does: a set of one record that the sequencer took later stays on that record, whether its writer had seen the setMany or not, and the setMany stays on the others.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(rec(s, F1).fields['s.color'], 'yellow', 'the later set');
      eq(rec(s, F2).fields['s.color'], 'red', 'the set-many');
    },
  };
}

function afterSet(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [
    figure(F1, L1, 'V', { 's.color': 'blue' }),
    figure(F2, L1, 'W', { 's.color': 'blue' }),
  ]);
  q.add(A, 2, [set(F1, 's.color', 'yellow')]);
  q.add(B, 2, [many({ ids: [F1, F2] }, 's.color', 'red')]);
  return {
    name: 'set-many-after-set',
    description:
      'A setMany the sequencer took after a set of one of its records stays on that record, whether its writer had seen the set or not: the later serial stays.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => eq(rec(s, F1).fields['s.color'], 'red', 'the later set-many'),
  };
}

function undo(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [figure(F1, L1, 'V', { 's.color': 'blue' }), figure(F2, L1, 'W', {})]);
  q.add(A, 2, [many({ ids: [F1, F2] }, 's.color', 'red')]);
  q.add(B, 3, [set(F2, 's.color', 'green')]);
  q.add(A, 4, [set(F2, 's.color'), set(F1, 's.color', 'blue')], 'undo');
  q.add(A, 5, [set(F1, 's.color', 'red'), set(F2, 's.color', 'green')], 'redo');
  return {
    name: 'set-many-undo',
    description:
      'A setMany is put back by a set of the previous value of the field of each record of its selection, without a condition, in the reverse order: the field another writer set since is written over, and a field the step gave a record that had none is taken away. A redo writes each record with the value it had just before the undo.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(rec(s, F1).fields['s.color'], 'red', 'redone');
      eq(rec(s, F2).fields['s.color'], 'green', 'redone with the value before the undo');
    },
  };
}

function undoUnchanged(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [
    figure(F1, L1, 'V', { 's.color': 'red' }),
    figure(F2, L1, 'W', { 's.color': 'blue' }),
  ]);
  q.add(A, 2, [many({ ids: [F1, F2] }, 's.color', 'red')]);
  q.add(B, 3, [set(F1, 's.color', 'green')]);
  q.add(A, 4, [set(F2, 's.color', 'blue')], 'undo');
  return {
    name: 'set-many-undo-unchanged',
    description:
      'A setMany of which one record held the value already changed the other only. Its undo puts back by a set the field of the record it changed, and writes nothing of the record it did not change, as the undo of a set that changed nothing: the value another writer set since in that record stays.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(rec(s, F1).fields['s.color'], 'green', 'the record the set-many did not change');
      eq(rec(s, F1).writes, { 's.color': [4, B, 1] }, 'last written by the other writer');
      eq(rec(s, F2).fields['s.color'], 'blue', 'the record the set-many changed, put back');
    },
  };
}

function invalid(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [attach(1, 2)], 'import');
  q.add(B, 2, [figure(rid(B, 1), L1, 'W', {}), many('x', 's.color', 'red')]);
  q.add(B, 2, [many({ rows: [[F1, [0]]], other: 1 }, 's.color', 'red')]);
  q.add(B, 2, [many({ rows: [[F1, [[0, 0]]]] }, 's.color', 'red')]);
  q.add(B, 2, [many({ rows: [[F1, [-1]]] }, 's.color', 'red')]);
  q.add(B, 2, [many({ ids: [5] }, 's.color', 'red')]);
  q.add(B, 2, [
    { type: 'setMany', selection: { ids: [rid(A, 1)] }, value: 'red' } as unknown as Operation,
  ]);
  q.add(B, 2, [many({ rows: [[F1, [[1, 2]]]] }, 's.color', 'red')]);
  q.add(B, 2, [many({ rows: [[rid(A, 9), [0]]] }, 's.color', 'red')]);
  q.add(B, 2, [
    {
      type: 'setMany',
      selection: { rows: [[F1, [0]]] },
      field: 's.color',
      value: 'red',
      condition: { revision: { writer: A, batchNumber: 1 } },
    } as unknown as Operation,
  ]);
  q.add(B, 2, [many({}, 's.color', 'red')]);
  q.add(B, 2, [many({ rows: [[F1, []]], ids: [] }, 's.color', 'red')]);
  return {
    name: 'set-many-invalid',
    description:
      'A selection that is not an object of rows and ids, a member of another name, a run of no rows, a row number that is not a natural number, an id that is not a string, a setMany without a field, and a condition are malformed, and skip the batch whole. A row its attach does not count, and an attach that is not there, are missing. A selection that names no record changes nothing.',
    blocks: { blk: pointRows(2) },
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      { skip: 'invalid', op: 1 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'missing', op: 0 },
      { skip: 'missing', op: 0 },
      { skip: 'invalid', op: 0 },
      ['unchanged'],
      ['unchanged'],
    ],
    check: (s) => eq(s.records.length, 4, 'nothing of the batches skipped'),
  };
}

function unknownField(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [figure(F1, L1, 'V', {})]);
  q.add(B, 2, [many({ ids: [L1, F1] }, 'x.note', 'n')]);
  q.add(B, 3, [many({ ids: [F1, L1] }, 'opacity', 'half')]);
  q.add(B, 3, [many({ ids: [F1, L1] }, 'opacity', 0.5)]);
  return {
    name: 'set-many-unknown-field',
    description:
      'A field the schema does not name for the kind of a record takes any value, as for a set. A value one record of the selection does not take skips the batch whole, whatever the others take.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', { skip: 'invalid', op: 0 }, 'ok'],
    check: (s) => eq(rec(s, L1).fields['x.note'], 'n', 'a field the schema does not name'),
  };
}

function checkOrder(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [figure(F1, L1, 'V', {})]);
  q.add(B, 2, [many({ ids: [rid(A, 9), L1] }, 'lockedBy', 'B')]);
  q.add(B, 2, [many({ ids: [L1, rid(A, 9)] }, 'lockedBy', 'B')]);
  q.add(B, 2, [many({ ids: [L1] }, 'lockedBy', 5)]);
  q.add(B, 2, [many({ rows: [['nope', [0]]] }, '$x', 1)]);
  q.add(B, 2, [many({ rows: [['nope', [0]]], ids: [L1] }, 'lockedBy', 'B')]);
  q.add(S, 7, [many({ ids: [L1, F1] }, 'lockedBy', 'S')]);
  return {
    name: 'set-many-check-order',
    description:
      'The checks of a setMany, in the order of the protocol, Appendix B: the form of the selection and the field name first; then the checks of a set for each record in the order of the selection, the rows before the ids, so the first record that fails gives the reason: a record that is not there (missing), a value its field does not take (invalid) before a field given to servers (serverOnly). A writer of a server writes the field.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      { skip: 'missing', op: 0 },
      { skip: 'serverOnly', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'missing', op: 0 },
      'ok',
    ],
    check: (s) => eq(rec(s, L1).fields.lockedBy, 'S', 'written by a writer of a server'),
  };
}

function whole(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [
    figure(F1, L1, 'V', {
      geometry: {
        type: 'LineString',
        coordinates: [
          [0, 0],
          [1, 1],
        ],
      },
      name: 'a',
    }),
    figure(F2, L1, 'W', { geometry: { type: 'Point', coordinates: [5, 5] }, name: 'b' }),
  ]);
  q.add(B, 2, [
    many({ ids: [F1, F2] }, 'geometry', {
      type: 'LineString',
      coordinates: [
        [0, 0],
        [2, 2],
      ],
    }),
    { type: 'vertexMove', id: F1, field: 'geometry', element: eid(B, 1, 1), at: [3, 3] },
  ]);
  q.add(A, 2, [
    { type: 'vertexMove', id: F1, field: 'geometry', element: eid(A, 1, 1), at: [9, 9] },
  ]);
  q.add(B, 4, [many({ ids: [F1, F2] }, 'name', 'c')]);
  return {
    name: 'set-many-whole',
    description:
      'A setMany of a shape field writes the field of each record whole: each gets new elements, and keeps none of those before it, so a later write of an element before it is missing; the same batch writes an element of the whole write of one record. A setMany of a text field writes the text of each record whole.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['missing'], 'ok'],
    check: (s) => {
      eq(
        rec(s, F2).fields.geometry,
        {
          type: 'LineString',
          coordinates: [
            [0, 0],
            [2, 2],
          ],
        },
        'written whole',
      );
      eq(rec(s, F2).fields.name, 'c', 'the text written whole');
    },
  };
}

function axes(): Scenario {
  const q = new Seq();
  const Z = { z: 'EXAMPLE:height' };
  const I1 = rid(A, 1);
  const I2 = rid(A, 2);
  const I3 = rid(A, 3);
  const item = (id: string, key: string, fields: Record<string, Value>): Operation => ({
    type: 'create',
    id,
    kind: 'item',
    place: { parent: null, key },
    fields,
  });
  q.add(A, 0, [
    item(I1, 'V', { shape: { coordinates: [[0, 0, 1]], axes: Z } }),
    item(I2, 'W', { shape: { coordinates: [[5, 5]] } }),
    item(I3, 'X', { plain: [[0, 0]] }),
  ]);
  q.add(B, 1, [
    many({ ids: [I1, I2] }, 'shape', {
      coordinates: [
        [1, 1, 2],
        [2, 2, null],
      ],
      axes: Z,
    }),
  ]);
  q.add(B, 1, [many({ ids: [I1, I2] }, 'shape', { coordinates: [[1, 1]], axes: Z })]);
  q.add(B, 1, [many({ ids: [I1, I2] }, 'shape', { coordinates: [[1, 1, 3]] })]);
  q.add(A, 1, [{ type: 'delete', id: I3 }]);
  q.add(B, 1, [many({ ids: [I3] }, 'plain', [[0, null]])]);
  q.add(B, 1, [many({ ids: [I3] }, 'plain', [[1, 2, 3]])]);
  return {
    name: 'axes-set-many',
    schema: 'axes',
    description:
      'A setMany is checked against the key of the axes of the value it writes, as a set of each record: a point of x and y alone in a value that names z, and a point of z in a value that names no axis, are malformed, whatever the records held. A point of a field without axes holds no null. The check comes before whether a record is live.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      'ok',
      { skip: 'invalid', op: 0 },
      ['tombstoned'],
    ],
    check: (s) => eq(rec(s, I3).fields.plain, [[1, 2, 3]], 'kept in the tombstone'),
  };
}

const deleteMany = (selection: Selection): Operation => ({ type: 'deleteMany', selection });

const restoreMany = (selection: Selection, writer: string, batchNumber: number): Operation => ({
  type: 'restoreMany',
  selection,
  condition: { revision: { writer, batchNumber } },
});

function deleteManyRowsAndIds(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [attach(1, 3)], 'import');
  q.add(A, 2, [figure(rid(A, 4), L1, 'W', {})]);
  q.add(B, 3, [{ type: 'delete', id: F3 }]);
  q.add(A, 4, [deleteMany({ rows: [[F1, [[0, 3]]]], ids: [rid(A, 4), F1] })]);
  q.add(B, 5, [
    { type: 'restore', id: F2, condition: { revision: { writer: A, batchNumber: 3 } } },
  ]);
  q.add(B, 6, [{ type: 'delete', id: F2 }]);
  q.add(A, 5, [restoreMany({ rows: [[F1, [[0, 2]]]], ids: [rid(A, 4)] }, A, 3)], 'undo');
  return {
    name: 'delete-many-rows-and-ids',
    description:
      'A deleteMany deletes every record its selection names, rows of an attach and other records by their ids, as a delete of each: a record named twice is deleted once, and one that is a tombstone already is unchanged for it. Its undo is a restoreMany of the records it made tombstones, on the condition that their revision is its batch: a record whose tombstone another writer wrote since is lost, and stays deleted.',
    blocks: { blk: pointRows(3) },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', ['applied']],
    checkResults: (r) => eq(r[7]?.operations[0], { status: 'applied', lost: [F2] }, 'the lost'),
    check: (s) => {
      eq(
        [1, 2, 3, 4].map((n) => rec(s, rid(A, n)).deleted),
        [undefined, true, true, undefined],
        'the records brought back',
      );
    },
  };
}

function deleteManyContainerAndContent(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [
    { type: 'create', id: F1, kind: 'group', place: { parent: L1, key: 'V' } },
    figure(F2, F1, 'V', {}),
    figure(F3, L1, 'W', {}),
  ]);
  q.add(A, 2, [deleteMany({ ids: [F1, F2, F3] })]);
  q.add(A, 3, [restoreMany({ ids: [F1, F3] }, A, 2)], 'undo');
  q.add(B, 4, [{ type: 'delete', id: L1 }]);
  q.add(A, 4, [deleteMany({ ids: [F2] })]);
  q.add(
    B,
    6,
    [{ type: 'restore', id: L1, condition: { revision: { writer: B, batchNumber: 1 } } }],
    'undo',
  );
  q.add(A, 7, [restoreMany({ ids: [F2, F3] }, A, 4)], 'undo');
  return {
    name: 'delete-many-container-and-content',
    description:
      'The records of the selection of a deleteMany are deleted one after another in its order, those before a record being for it as operations before it in the batch: a figure whose group the same deleteMany deleted before it is unchanged, and comes back with the group, which the restoreMany of the undo brings back. A deleteMany of a writer who had not seen another delete the layer makes the figure a tombstone of its own (tombstoned), which stays deleted when the layer comes back, until the undo of its writer brings it back; a record a restoreMany names that is not a tombstone is unchanged for it.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', ['tombstoned'], 'ok', 'ok'],
    check: (s) => {
      eq(
        [F1, F2, F3].map((id) => rec(s, id).live),
        [true, true, true],
        'every record back',
      );
    },
  };
}

function deleteManyChecks(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [attach(1, 2)], 'import');
  q.add(B, 2, [{ type: 'delete', id: F1 }, deleteMany({ rows: [[F1, [1, 5]]] })]);
  q.add(B, 3, [deleteMany({ rows: [[F1, [[0, 2]]]] })]);
  q.add(
    B,
    4,
    [restoreMany({ rows: [[F1, [0, 7]]] }, B, 2), restoreMany({ rows: [[F1, [1]]] }, B, 2)],
    'undo',
  );
  q.add(A, 5, [restoreMany({ ids: [F1] }, A, 1)]);
  q.add(B, 6, [restoreMany({ rows: [[F1, [[0, 2]]]] }, B, 2)], 'undo');
  q.add(B, 7, [restoreMany({ ids: [F1] }, B, 2)]);
  return {
    name: 'delete-many-checks',
    description:
      'A deleteMany that names a row its attach does not count skips its batch whole (missing), as a delete of a record that is not there does. A restoreMany that names one is skipped alone (missing), as any operation with a condition, and brings back none of its records; the rest of its batch is applied. A restoreMany whose condition holds for no record that is a tombstone is conditionFailed and names them in lost, and one whose records are all live is unchanged.',
    blocks: { blk: pointRows(2) },
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      { skip: 'missing', op: 1 },
      'ok',
      ['missing', 'applied'],
      ['conditionFailed'],
      ['applied'],
      ['unchanged'],
    ],
    checkResults: (r) =>
      eq(r[5]?.operations[0], { status: 'conditionFailed', lost: [F1] }, 'the lost'),
  };
}

function emptyRows(): Scenario {
  const q = new Seq().setup();
  const none = { rows: [[rid(B, 9), []]] } as unknown as Selection;
  q.add(A, 1, [figure(F1, L1, 'V', {})]);
  q.add(A, 2, [many(none, 's.color', 'red'), set(F1, 's.color', 'blue')]);
  q.add(A, 3, [deleteMany(none), set(F1, 's.width', 2)]);
  q.add(A, 4, [restoreMany(none, A, 1), set(F1, 's.dash', 3)]);
  // The rest of the selection is read as any
  q.add(A, 5, [many({ ...none, ids: [F1] }, 's.color', 'green')]);
  return {
    name: 'many-empty-rows',
    description:
      'An entry of the rows of a selection whose list is empty names no record, whatever its attach: a setMany, a deleteMany and a restoreMany of nothing but one, of an attach that is not there, are unchanged, and the other records of a selection that holds one are written.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      ['unchanged', 'applied'],
      ['unchanged', 'applied'],
      ['unchanged', 'applied'],
      'ok',
    ],
    check: (s) => eq(rec(s, F1).fields['s.color'], 'green', 's.color'),
  };
}

export const scenarios: Scenario[] = [
  emptyRows(),
  ids(),
  rows(),
  rowsAndIds(),
  takeAway(),
  deleted(),
  beforeSet(),
  afterSet(),
  undo(),
  undoUnchanged(),
  invalid(),
  unknownField(),
  checkOrder(),
  whole(),
  axes(),
  deleteManyRowsAndIds(),
  deleteManyContainerAndContent(),
  deleteManyChecks(),
];
