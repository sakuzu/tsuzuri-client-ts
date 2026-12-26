// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Ids that collide: a record, the rows of an attach or an element made with an id that is taken
 * is never merged with what holds it, and the ids of the batches made again under a new writer id
 */

import type { Operation } from '../../src/batch.js';
import { base32 } from '../../src/ids.js';
import { Replica } from '../../src/replica.js';
import { blockRowsOf } from '../support/block-rows.js';
import { runBatches } from '../vector-runner.js';
import {
  A,
  DRAWING,
  eid,
  eq,
  figure,
  L1,
  rec,
  rid,
  S,
  type Scenario,
  Seq,
  square,
} from './common.js';

const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    geometry: { type: 'Point', coordinates: [i, i] },
    'p.n': i,
  }));

function createExists(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [figure(x, L1, 'V', { name: 'first' })]);
  q.add(A, 1, [figure(x, L1, 'k', { name: 'second' })]);
  return {
    name: 'ids-create-exists',
    description:
      'A create of an id that is taken (two instances that share a writer id, for example) is skipped with its batch; the record that holds the id is left as it was.',
    batches: q.batches,
    expect: ['ok', 'ok', { skip: 'exists', op: 0 }],
    check: (s) => eq(rec(s, x).fields.name, 'first', 'name'),
  };
}

function attachOverlap(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [figure(rid(A, 5), L1, 'V')]);
  q.add(
    A,
    2,
    [
      {
        type: 'attach',
        block: 'blk1',
        kind: 'figure',
        writer: A,
        first: 3,
        count: 4,
        parent: L1,
        key: 'k',
      },
    ],
    'import',
  );
  return {
    name: 'ids-attach-overlap',
    description: 'An attach whose rows would take an id a record holds is not attached.',
    blocks: { blk1: rows(4) },
    batches: q.batches,
    expect: ['ok', 'ok', { skip: 'exists', op: 0 }],
  };
}

function attachTwice(): Scenario {
  const q = new Seq().setup();
  const attach = (block: string, first: number) =>
    ({
      type: 'attach',
      block,
      kind: 'figure',
      writer: A,
      first,
      count: 2,
      parent: L1,
      key: 'k',
    }) as const;
  q.add(A, 1, [attach('blk1', 10)], 'import');
  q.add(A, 1, [attach('blk1', 10)], 'import');
  q.add(A, 1, [attach('blk2', 11)], 'import');
  q.add(A, 1, [attach('blk1', 20)], 'import');
  return {
    name: 'ids-attach-twice',
    description:
      'An attach of the name of an attach attached now (the id of its first record) is not attached again, and an attach whose rows overlap the range of another of the writer is not attached. The same block is attached again under another name, with ids of its own.',
    blocks: { blk1: rows(2), blk2: rows(2) },
    batches: q.batches,
    expect: ['ok', 'ok', { skip: 'exists', op: 0 }, { skip: 'exists', op: 0 }, 'ok'],
    check: (s) =>
      eq(
        s.blocks.map((b) => [b.name, b.block]),
        [
          [rid(A, 10), 'blk1'],
          [rid(A, 20), 'blk1'],
        ],
        'the attaches',
      ),
  };
}

function elementExists(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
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
  q.add(A, 2, [
    {
      type: 'vertexInsert',
      id: x,
      field: 'geometry',
      after: eid(A, 1, 0),
      element: eid(A, 2, 0),
      at: [5, 0],
    },
    {
      type: 'vertexInsert',
      id: x,
      field: 'geometry',
      after: eid(A, 1, 0),
      element: eid(A, 2, 0),
      at: [6, 0],
    },
  ]);
  q.add(A, 2, [
    {
      type: 'vertexInsert',
      id: x,
      field: 'geometry',
      after: eid(A, 1, 0),
      element: eid(A, 7, 0),
      at: [5, 0],
    },
  ]);
  q.add(A, 2, [
    {
      type: 'set',
      id: x,
      field: 'geometry',
      value: {
        type: 'LineString',
        coordinates: [
          [0, 0],
          [9, 0],
        ],
      },
    },
    {
      type: 'vertexInsert',
      id: x,
      field: 'geometry',
      after: eid(A, 4, 0),
      element: eid(A, 4, 1),
      at: [5, 0],
    },
  ]);
  return {
    name: 'ids-element-exists',
    description:
      'A point added with an id the shape holds is skipped with its batch. The id of a new element names the writer and the batch that add it, so an id of another batch is malformed; a whole write of the shape in the same batch takes the first numbers of the batch.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      { skip: 'exists', op: 1 },
      { skip: 'invalid', op: 0 },
      { skip: 'exists', op: 1 },
    ],
  };
}

/**
 * The protocol, section 11.5: the waiting batches of an instance made again under a new writer id
 * (after `writerInUse`), as its replica makes them: no block is written again
 */
function attachMadeAgain(): Scenario {
  const q = new Seq().setup();
  const D = '1DDDDDDDDDDDD';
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
  const blocks = { blk: [line(0), line(1), line(2)] };
  q.add(A, 1, [{ type: 'set', id: L1, field: 'name', value: 'a' }]);
  // The instance of A writes offline, then makes its waiting batches again as D
  const replica = new Replica({
    schema: DRAWING,
    writer: A,
    confirmed: runBatches(DRAWING, q.batches, blocks).store,
    lastBatchNumber: 1,
    hasAcceptedBatches: true,
    blocks: { getRows: (name) => blockRowsOf(blocks[name as 'blk']) },
  });
  const name = rid(A, 1);
  const attach: Operation = {
    type: 'attach',
    block: 'blk',
    kind: 'figure',
    writer: A,
    first: 1,
    count: 3,
    parent: L1,
    key: 'W',
  };
  replica.write([attach], 'import');
  replica.write([
    { type: 'vertexMove', id: rid(A, 2), field: 'geometry', element: eid(A, 0, 1), at: [10, 5] },
  ]);
  replica.write([
    { type: 'setMany', selection: { rows: [[name, [[0, 2]]]] }, field: 'p.n', value: 7 },
  ]);
  const deleted = replica.write([{ type: 'deleteMany', selection: { rows: [[name, [2]]] } }]);
  replica.write([
    {
      type: 'restoreMany',
      selection: { rows: [[name, [2]]] },
      condition: { revision: { writer: A, batchNumber: deleted.batchNumber } },
    },
  ]);
  replica.write([{ type: 'detach', attach: name }], 'undo');
  replica.write([attach], 'redo');
  for (const b of replica.changeWriter(D, { reason: 'writerInUse' }).batches) q.put(b);
  // The ids of the elements of the writer before name no point of the rows of the new attach
  q.add(
    D,
    2,
    [{ type: 'vertexMove', id: rid(D, 1), field: 'geometry', element: eid(A, 0, 1), at: [10, 9] }],
    'edit',
    [A],
  );
  return {
    name: 'ids-attach-made-again',
    description:
      'An instance wrote offline as A: an import, a move of a point of a row, a setMany, a deleteMany and a restoreMany of its rows, the undo of the import and its redo. Its replica makes them again as D after writerInUse: no block is written again, and the attach of the same block takes the name of the first id of D (D-1) with the writer and the first number of D; the redo, the detach and the rows of the selections name it, the move names the point by the writer D and the batch 0, and the condition names the batch made again. The ids of the elements of the writer before name no point of the rows, and a move that names one is skipped alone (missing).',
    blocks,
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', ['missing']],
    check: (s) => {
      eq(
        s.blocks.map((b) => [b.name, b.block, b.writer, b.first, b.attached]),
        [[rid(D, 1), 'blk', D, 1, true]],
        'the attach',
      );
      eq(
        rec(s, rid(D, 2)).fields.geometry,
        {
          coordinates: [
            [0, 1],
            [10, 5],
            [20, 1],
          ],
          type: 'LineString',
        },
        'geometry',
      );
      eq(
        [1, 2, 3].map((n) => [rec(s, rid(D, n)).fields['p.n'], rec(s, rid(D, n)).live]),
        [
          [7, true],
          [7, true],
          [undefined, true],
        ],
        'the rows',
      );
    },
  };
}

function numberLimit(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  const MAX = Number.MAX_SAFE_INTEGER;
  // The ring of the square is A-1-0 and its points A-1-1 to A-1-5; a hole is a part of 5
  // elements (the ring and its 4 points)
  const hole = (b: number, first: string): Operation => ({
    type: 'partInsert',
    id: x,
    field: 'geometry',
    after: eid(A, 1, 0),
    element: `${A}-${b}-${first}`,
    value: [
      [1, 1],
      [2, 1],
      [1, 2],
      [1, 1],
    ],
  });
  q.add(A, 1, [figure(x, L1, 'V', { geometry: square() })]);
  // The last new element takes 2^53 - 1, then 2^53
  q.add(A, 2, [hole(2, base32(MAX - 4))]);
  q.add(A, 2, [hole(3, base32(MAX - 3))]);
  // A number over 2^53 - 1 is not one of an id
  q.add(A, 2, [
    {
      type: 'vertexInsert',
      id: x,
      field: 'geometry',
      after: eid(A, 1, 1),
      element: `${A}-4-80000000000`,
      at: [5, 0],
    },
  ]);
  return {
    name: 'ids-number-limit',
    description:
      'The number of an element id is at most 2^53 - 1. An insert whose last new element takes 2^53 - 1 is applied; one whose new elements would take a number over it, and one that names an id with a number over it, are malformed and skip their batch whole.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', { skip: 'invalid', op: 0 }, { skip: 'invalid', op: 0 }],
    check: (s) =>
      eq((rec(s, x).fields.geometry as { coordinates: unknown[] }).coordinates.length, 2, 'rings'),
  };
}

function numberLimitOfCharacters(): Scenario {
  const q = new Seq().setup();
  const MAX = Number.MAX_SAFE_INTEGER;
  const chars = (b: number, first: string, text: string): Operation => ({
    type: 'textInsert',
    id: L1,
    field: 'name',
    after: eid(S, 1, 6),
    character: `${A}-${b}-${first}`,
    text,
  });
  // The last new character takes 2^53 - 1, then 2^53
  q.add(A, 1, [chars(1, base32(MAX - 1), 'ab')]);
  q.add(A, 1, [chars(2, base32(MAX), 'ab')]);
  // A number over 2^53 - 1 is not one of an id
  q.add(A, 1, [chars(3, '80000000000', 'c')]);
  return {
    name: 'ids-number-limit-of-characters',
    description:
      'The number of a character id is at most 2^53 - 1, as that of an element id: an insert whose last new character takes 2^53 - 1 is applied; one whose new characters would take a number over it, and one that names an id with a number over it, are malformed and skip their batch whole.',
    batches: q.batches,
    expect: ['ok', 'ok', { skip: 'invalid', op: 0 }, { skip: 'invalid', op: 0 }],
    check: (s) => eq(rec(s, L1).fields.name, 'Layer 1ab', 'name'),
  };
}

export const scenarios: Scenario[] = [
  createExists(),
  attachOverlap(),
  attachTwice(),
  elementExists(),
  attachMadeAgain(),
  numberLimit(),
  numberLimitOfCharacters(),
];
