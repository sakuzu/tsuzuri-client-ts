// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Blocks: an import is one write that attaches the rows of a block, an attach named by the id of
 * its first record; its undo detaches the attach, and every row goes with what any writer wrote in
 * it, to come back with it when an attach of the same name attaches it again (the protocol,
 * section 8.7). One block may be attached under the names of many attaches, and many attaches may
 * share its rows, each a run of them from its `row`
 */

import { keyBetween, rowKey } from '../../src/order-key.js';
import { runBatches } from '../vector-runner.js';
import { A, B, DRAWING, eid, eq, figure, L1, rec, rid, S, type Scenario, Seq } from './common.js';

const points = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    geometry: { type: 'Point', coordinates: [i, i] },
    'p.n': i,
  }));

const attach = (block: string, first: number, count: number, parent: string, key = 'V') =>
  ({ type: 'attach', block, kind: 'figure', writer: A, first, count, parent, key }) as const;

/** An attach of the rows of a block from its row `row` */
const attachFrom = (row: number, ...rest: Parameters<typeof attach>) =>
  ({ ...attach(...rest), row }) as const;

function attachOrder(): Scenario {
  const q = new Seq().setup();
  const y = rid(A, 1);
  q.add(A, 1, [figure(y, L1, 'W')]);
  q.add(A, 2, [attach('blk', 2, 3, L1)], 'import');
  q.add(B, 3, [
    { type: 'place', id: y, parent: L1, key: keyBetween(rowKey('V', 0), rowKey('V', 1)) },
  ]);
  return {
    name: 'block-attach-order',
    description:
      'The rows of a block are records with the ids of a range of their writer, in the order of the block: row i has the key of the block followed by the number of the row. A record can be put between two rows.',
    blocks: { blk: points(3) },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(s.order[L1], [rid(A, 2), y, rid(A, 3), rid(A, 4)], 'order');
      eq(rec(s, rid(A, 3)).place, { parent: L1, key: rowKey('V', 1) }, 'place of row 1');
      eq(rec(s, rid(A, 3)).fields['p.n'], 1, 'field of row 1');
    },
  };
}

function detachAndAttachAgain(): Scenario {
  const q = new Seq().setup();
  const r = (i: number) => rid(A, 1 + i);
  q.add(A, 1, [attach('blk', 1, 4, L1)], 'import');
  q.add(B, 2, [{ type: 'set', id: r(1), field: 'p.n', value: 99 }]);
  q.add(B, 2, [{ type: 'delete', id: r(2) }]);
  q.add(A, 2, [{ type: 'set', id: r(3), field: 'p.n', value: 7 }]);
  q.add(A, 5, [{ type: 'detach', attach: r(0) }], 'undo');
  q.add(B, 6, [{ type: 'set', id: r(1), field: 'p.n', value: 100 }]);
  q.add(A, 7, [attach('blk', 1, 4, L1)], 'redo');
  return {
    name: 'block-detach-and-attach-again',
    description:
      'The undo of an import detaches its attach, named by the id of its first record: every row goes, with what any writer wrote in it, and a later write of a row is kept in it (tombstoned). The redo attaches the same name again: the rows are live again with their values as they are now, the writes of other writers included; a row a writer deleted stays deleted.',
    blocks: { blk: points(4) },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', ['tombstoned'], 'ok'],
    check: (s) => {
      eq(s.order[L1], [r(0), r(1), r(2), r(3)], 'order');
      eq(rec(s, r(1)).fields['p.n'], 100, 'row written by another');
      eq(rec(s, r(1)).block, r(0), 'a row stays a row of its attach');
      eq([rec(s, r(2)).deleted, rec(s, r(2)).live], [true, false], 'row deleted by another');
      eq(rec(s, r(3)).fields['p.n'], 7, 'row written by the importer');
      eq(
        [r(0), r(1), r(3)].map((id) => rec(s, id).live),
        [true, true, true],
        'live',
      );
    },
  };
}

function inDeletedLayer(): Scenario {
  const q = new Seq().setup();
  const l2 = rid(A, 1);
  q.add(A, 1, [{ type: 'create', id: l2, kind: 'layer', place: { parent: null, key: 'k' } }]);
  q.add(A, 2, [attach('blk', 2, 2, l2)], 'import');
  q.add(B, 3, [{ type: 'delete', id: l2 }]);
  q.add(B, 3, [{ type: 'set', id: rid(A, 2), field: 'p.n', value: 5 }]);
  return {
    name: 'block-in-deleted-layer',
    description:
      'The rows of a block are under its parent: deleting the parent deletes them with it, and a write of a row is kept in it (tombstoned).',
    blocks: { blk: points(2) },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', ['tombstoned']],
    check: (s) => {
      eq([rec(s, rid(A, 2)).live, rec(s, rid(A, 3)).live], [false, false], 'live');
      eq(rec(s, rid(A, 2)).fields['p.n'], 5, 'the write kept in the row');
    },
  };
}

function attachNotLive(): Scenario {
  const q = new Seq().setup();
  const l2 = rid(A, 1);
  q.add(A, 1, [{ type: 'create', id: l2, kind: 'layer', place: { parent: null, key: 'k' } }]);
  q.add(B, 2, [{ type: 'delete', id: l2 }]);
  // A had not seen the delete
  q.add(A, 2, [attach('blk', 2, 2, l2), { type: 'set', id: L1, field: 'opacity', value: 0.5 }]);
  q.add(
    B,
    4,
    [{ type: 'restore', id: l2, condition: { revision: { writer: B, batchNumber: 1 } } }],
    'undo',
  );
  q.add(A, 5, [attach('blk', 2, 2, l2)], 'import');
  return {
    name: 'block-attach-not-live',
    description:
      'An attach puts the rows of its block under a parent that is live: under a deleted parent it is skipped alone (notLive), its rows are not made, and the rest of its batch is applied. Once the parent is back, the block is attached as one never attached.',
    blocks: { blk: points(2) },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['notLive', 'applied'], 'ok', 'ok'],
    check: (s) => {
      eq([rec(s, rid(A, 2)).live, rec(s, rid(A, 3)).live], [true, true], 'live');
      eq(rec(s, L1).fields.opacity, 0.5, 'the rest of the batch');
    },
  };
}

function deleteRowOfDetached(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [attach('blk', 1, 2, L1)], 'import');
  q.add(A, 2, [{ type: 'detach', attach: rid(A, 1) }], 'undo');
  // B had not seen the detach: it deletes a row
  q.add(B, 2, [{ type: 'delete', id: rid(A, 1) }]);
  q.add(A, 4, [attach('blk', 1, 2, L1)], 'redo');
  return {
    name: 'block-delete-row-of-detached',
    description:
      'A writer deletes a row of an attach another writer detached first, without having seen it: the row becomes a tombstone of its own (tombstoned), and stays deleted when the attach is attached again.',
    blocks: { blk: points(2) },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['tombstoned'], 'ok'],
    check: (s) => eq([rec(s, rid(A, 1)).live, rec(s, rid(A, 2)).live], [false, true], 'live'),
  };
}

function shapeRows(): Scenario {
  const q = new Seq().setup();
  const r0 = rid(A, 1);
  const line = (y: number) => ({
    geometry: {
      type: 'LineString',
      coordinates: [
        [0, y],
        [10, y],
        [20, y],
      ],
    },
  });
  q.add(A, 1, [attach('blk', 1, 2, L1)], 'import');
  q.add(B, 2, [
    { type: 'vertexMove', id: r0, field: 'geometry', element: eid(A, 0, 1), at: [10, 5] },
  ]);
  q.add(A, 2, [{ type: 'detach', attach: r0 }], 'undo');
  return {
    name: 'block-shape-rows',
    description:
      'The points of a shape of a row have ids no block stores: the writer of the attach, the batch number 0 and their number in the shape. When the attach is detached, a row whose point another writer moved goes with it, and keeps the move.',
    blocks: { blk: [line(0), line(1)] },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(rec(s, r0).live, false, 'live');
      eq(
        rec(s, r0).fields.geometry,
        {
          coordinates: [
            [0, 0],
            [10, 5],
            [20, 0],
          ],
          type: 'LineString',
        },
        'geometry',
      );
      eq(s.records.length, 4, 'records');
    },
  };
}

/** The protocol, section 8.9: an attach the version does not hold becomes detached by the replace */
function blockAfterVersion(): Scenario {
  const q = new Seq().setup();
  const v1 = runBatches(DRAWING, q.batches).state;
  q.add(A, 1, [attach('blk', 1, 3, L1)], 'import');
  q.add(B, 2, [{ type: 'set', id: rid(A, 2), field: 'p.n', value: 9 }]);
  q.add(S, 3, [{ type: 'replace', snapshot: 'v1' }], 'job');
  q.add(B, 3, [
    { type: 'setMany', selection: { rows: [[rid(A, 1), [[0, 2]]]] }, field: 'p.n', value: 5 },
  ]);
  q.add(A, 3, [{ type: 'detach', attach: rid(A, 1) }], 'undo');
  q.add(A, 3, [attach('blk', 1, 3, L1)], 'redo');
  return {
    name: 'replace-block-after-version',
    description:
      'A attaches a block of three rows after the version v1, and B writes a field of its second row. A server restores v1, which does not hold the attach: the attach becomes detached, its revision the replace, and its rows tombstones with their fields. B, who had not seen the replace, writes a field of the first two rows as rows of the attach: the write is kept in them (tombstoned). A, who had not seen it either, detaches the attach, which is detached already (unchanged), then attaches its name again with the same members: the attach is attached, and its rows stay tombstones.',
    blocks: { blk: points(3) },
    snapshots: { v1 },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', ['tombstoned'], ['unchanged'], 'ok'],
    check: (s) => {
      const rows = s.records.filter((x) => x.kind === 'figure');
      eq(
        rows.map((x) => x.live),
        [false, false, false],
        'live',
      );
      eq(
        rows.map((x) => x.fields['p.n']),
        [5, 5, 2],
        'values',
      );
    },
  };
}

/** The protocol, sections 7.2 and 8.7: one block attached under the names of two attaches */
function twoAttaches(): Scenario {
  const q = new Seq().setup();
  const l2 = rid(A, 10);
  q.add(A, 1, [{ type: 'create', id: l2, kind: 'layer', place: { parent: null, key: 'k' } }]);
  q.add(A, 2, [attach('blk', 1, 3, L1), attach('blk', 4, 3, l2, 'W')], 'import');
  q.add(B, 3, [{ type: 'set', id: rid(A, 2), field: 'p.n', value: 99 }]);
  q.add(B, 4, [{ type: 'detach', attach: rid(A, 4) }]);
  return {
    name: 'block-two-attaches',
    description:
      'One block attached twice in one document, under two names (the ids of their first records), each attach with its own ids and place: the rows of each are records of their own. A write of a row of one leaves the other as it is, and a detach of one leaves the rows of the other live.',
    blocks: { blk: points(3) },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(
        [1, 2, 3, 4, 5, 6].map((n) => rec(s, rid(A, n)).fields['p.n']),
        [0, 99, 2, 0, 1, 2],
        'the values of the rows',
      );
      eq(
        [1, 2, 3, 4, 5, 6].map((n) => rec(s, rid(A, n)).live),
        [true, true, true, false, false, false],
        'live',
      );
      eq(
        s.blocks.map((b) => [b.name, b.block, b.attached]),
        [
          [rid(A, 1), 'blk', true],
          [rid(A, 4), 'blk', false],
        ],
        'the attaches',
      );
      eq(rec(s, rid(A, 5)).place, { parent: l2, key: rowKey('W', 1) }, 'the place of a row');
    },
  };
}

/** The protocol, section 8.7 and Appendix B: the checks of an attach by its name */
function attachChecks(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [attach('blk', 1, 2, L1)], 'import');
  q.add(A, 2, [attach('blk', 1, 2, L1)], 'import');
  q.add(A, 2, [{ type: 'detach', attach: rid(A, 1) }], 'undo');
  q.add(A, 4, [attach('other', 1, 2, L1)], 'redo');
  q.add(A, 4, [attach('blk', 1, 3, L1)], 'redo');
  q.add(A, 4, [attachFrom(1, 'blk', 1, 2, L1)], 'redo');
  q.add(A, 4, [attach('blk', 0, 2, L1)], 'import');
  q.add(B, 4, [attach('blk', 5, 2, L1)], 'import');
  q.add(A, 4, [{ type: 'detach', attach: rid(A, 9) }]);
  q.add(A, 4, [{ type: 'detach', attach: 'b1' }]);
  q.add(A, 4, [attach('blk', 1, 2, L1)], 'redo');
  return {
    name: 'block-attach-checks',
    description:
      'An attach of the name of an attach attached now is exists. An attach of the name of a detached attach is a redo, and holds the same block, kind, writer, first, count, row, parent and key (else invalid). An attach of a new name has the ids of the writer of its batch, and a first of 1 or more (else invalid). A detach of a name of no attach is missing, and one of a name that is not a record id of a writer (an opaque id, or the name of a block) is invalid.',
    blocks: { blk: points(3), other: points(2) },
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      { skip: 'exists', op: 0 },
      'ok',
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'missing', op: 0 },
      { skip: 'invalid', op: 0 },
      'ok',
    ],
    check: (s) => {
      eq(
        s.blocks.map((b) => [b.name, b.block, b.attached]),
        [[rid(A, 1), 'blk', true]],
        'the attaches',
      );
    },
  };
}

/** The protocol, section 8.7: a redo makes no id, so any writer may write it */
function redoByAnother(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [attach('blk', 1, 2, L1)], 'import');
  q.add(B, 2, [{ type: 'set', id: rid(A, 2), field: 'p.n', value: 7 }]);
  q.add(A, 3, [{ type: 'detach', attach: rid(A, 1) }], 'undo');
  q.add(B, 4, [attach('blk', 1, 2, L1)], 'redo');
  return {
    name: 'block-redo-by-another',
    description:
      'A writer attaches again the attach another writer made and detached, by its name and with the same members: a redo makes no id, so it needs not be of the writer of the ids. The rows are live again with what was written in them.',
    blocks: { blk: points(2) },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq([rec(s, rid(A, 1)).live, rec(s, rid(A, 2)).live], [true, true], 'live');
      eq(rec(s, rid(A, 2)).fields['p.n'], 7, 'the write kept');
      eq(s.blocks[0]?.revision, [5, B, 2], 'the revision of the attach');
    },
  };
}

/** The protocol, sections 7.2 and 18: the rows of one block shared by attaches of two parents */
function rowsOfTwoParents(): Scenario {
  const q = new Seq().setup();
  const l2 = rid(A, 20);
  q.add(A, 1, [{ type: 'create', id: l2, kind: 'layer', place: { parent: null, key: 'k' } }]);
  q.add(
    A,
    2,
    [
      attach('blk', 1, 2, L1),
      attachFrom(2, 'blk', 3, 3, l2, 'W'),
      attachFrom(1, 'blk', 6, 2, l2, 'X'),
    ],
    'import',
  );
  q.add(B, 3, [
    { type: 'setMany', selection: { rows: [[rid(A, 3), [0]]] }, field: 'p.n', value: 99 },
    { type: 'vertexMove', id: rid(A, 4), field: 'geometry', element: eid(A, 0, 0), at: [7, 8] },
  ]);
  q.add(B, 4, [{ type: 'detach', attach: rid(A, 1) }]);
  return {
    name: 'block-rows-of-two-parents',
    description:
      'Attaches of two parents share the rows of one block of five rows: the first takes rows 0 and 1 (no row member), the second rows 2 to 4 (row 2), the third rows 1 and 2 again (row 1). The ids, the keys and the numbers of the rows of each attach are those of its own rows, from 0: row 0 of the second attach is row 2 of the block. A write of a row of one leaves the rows of the others as they are, and a detach of one leaves the others live. The state of an attach holds row when it is not 0.',
    blocks: { blk: points(5) },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(
        [1, 2, 3, 4, 5, 6, 7].map((n) => rec(s, rid(A, n)).fields['p.n']),
        [0, 1, 99, 3, 4, 1, 2],
        'the values of the rows',
      );
      eq(
        rec(s, rid(A, 4)).fields.geometry,
        { type: 'Point', coordinates: [7, 8] },
        'a point moved',
      );
      eq(
        [1, 2, 3, 4, 5, 6, 7].map((n) => rec(s, rid(A, n)).live),
        [false, false, true, true, true, true, true],
        'live',
      );
      eq(
        [3, 5, 6].map((n) => rec(s, rid(A, n)).place),
        [
          { parent: l2, key: rowKey('W', 0) },
          { parent: l2, key: rowKey('W', 2) },
          { parent: l2, key: rowKey('X', 0) },
        ],
        'the places of the rows',
      );
      eq(
        s.order[l2],
        [3, 4, 5, 6, 7].map((n) => rid(A, n)),
        'order',
      );
      eq(
        s.blocks.map((b) => [b.name, b.block, b.count, b.row, b.attached]),
        [
          [rid(A, 1), 'blk', 2, undefined, false],
          [rid(A, 3), 'blk', 3, 2, true],
          [rid(A, 6), 'blk', 2, 1, true],
        ],
        'the attaches',
      );
    },
  };
}

/** The protocol, sections 7.2 and 8.7: a redo has the row of the attach before it */
function rowsAttachAgain(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [attachFrom(0, 'blk', 1, 2, L1), attachFrom(2, 'blk', 3, 2, L1, 'W')], 'import');
  q.add(B, 2, [{ type: 'set', id: rid(A, 4), field: 'p.n', value: 99 }]);
  q.add(
    A,
    3,
    [
      { type: 'detach', attach: rid(A, 1) },
      { type: 'detach', attach: rid(A, 3) },
    ],
    'undo',
  );
  q.add(A, 4, [attachFrom(1, 'blk', 3, 2, L1, 'W')], 'redo');
  q.add(A, 4, [attach('blk', 3, 2, L1, 'W')], 'redo');
  q.add(A, 4, [attach('blk', 1, 2, L1), attachFrom(2, 'blk', 3, 2, L1, 'W')], 'redo');
  return {
    name: 'block-rows-attach-again',
    description:
      'A redo of an attach has the row of the attach before it: with another row, or without it, it is invalid. A row of 0 is the same as no row: an attach made with a row of 0 is attached again without it, and the state holds none. The rows are live again with what was written in them.',
    blocks: { blk: points(4) },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', { skip: 'invalid', op: 0 }, { skip: 'invalid', op: 0 }, 'ok'],
    check: (s) => {
      eq(
        [1, 2, 3, 4].map((n) => [rec(s, rid(A, n)).live, rec(s, rid(A, n)).fields['p.n']]),
        [
          [true, 0],
          [true, 1],
          [true, 2],
          [true, 99],
        ],
        'the rows',
      );
      eq(
        s.blocks.map((b) => [b.name, 'row' in b, b.row]),
        [
          [rid(A, 1), false, undefined],
          [rid(A, 3), true, 2],
        ],
        'the attaches',
      );
    },
  };
}

/** The protocol, section 7.2: a record of a row the block does not have holds no field */
function rowsPastTheBlock(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [attachFrom(2, 'blk', 1, 3, L1), attachFrom(9, 'blk', 4, 1, L1, 'W')], 'import');
  return {
    name: 'block-rows-past-the-block',
    description:
      'Attaches that count rows a block of three rows does not have: rows 2 to 4, and row 9. Every record an attach counts is made, and one of a row the block does not have holds no field, so every replica makes the same records. A sequencer with a store of blocks refuses such an attach (section 11.5).',
    blocks: { blk: points(3) },
    batches: q.batches,
    expect: ['ok', 'ok'],
    check: (s) => {
      eq(
        [1, 2, 3, 4].map((n) => [rec(s, rid(A, n)).live, rec(s, rid(A, n)).fields]),
        [
          [true, points(3)[2]],
          [true, {}],
          [true, {}],
          [true, {}],
        ],
        'the records',
      );
    },
  };
}

/** The protocol, section 7.2 and Appendix B: the form of `row` */
function rowsChecks(): Scenario {
  const q = new Seq().setup();
  const rows: unknown[] = [-1, 1.5, '1', null, Number.MAX_SAFE_INTEGER];
  for (const row of rows) q.add(A, 1, [attachFrom(row as number, 'blk', 1, 1, L1)], 'import');
  q.add(A, 1, [attachFrom(Number.MAX_SAFE_INTEGER - 1, 'blk', 1, 1, L1)], 'import');
  return {
    name: 'block-rows-checks',
    description:
      'The row of an attach is an integer of 0 or more, and row + count is at most 2^53 - 1: a negative number, a fraction, a text, null and a number too large are invalid. The last attach has the largest row an attach of one row may have.',
    blocks: { blk: points(2) },
    batches: q.batches,
    expect: ['ok', ...rows.map(() => ({ skip: 'invalid', op: 0 })), 'ok'],
    check: (s) => {
      eq(
        s.blocks.map((b) => [b.name, b.row]),
        [[rid(A, 1), Number.MAX_SAFE_INTEGER - 1]],
        'the attaches',
      );
      eq(rec(s, rid(A, 1)).fields, {}, 'the record of a row the block does not have');
    },
  };
}

export const scenarios: Scenario[] = [
  attachOrder(),
  detachAndAttachAgain(),
  inDeletedLayer(),
  attachNotLive(),
  deleteRowOfDetached(),
  shapeRows(),
  blockAfterVersion(),
  twoAttaches(),
  attachChecks(),
  redoByAnother(),
  rowsOfTwoParents(),
  rowsAttachAgain(),
  rowsPastTheBlock(),
  rowsChecks(),
];
