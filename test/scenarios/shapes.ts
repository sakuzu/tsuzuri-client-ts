// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Shapes merged point by point: writers who move, add and delete different points of one shape
 * all keep what they did; of two writes of the same point, the later serial stays (the protocol,
 * section 8.8)
 */

import type { Value } from '@sakuzu/tabane';
import { A, B, C, eid, eq, figure, L1, rec, rid, type Scenario, Seq } from './common.js';

const G = 'geometry';
const X = rid(A, 1);

/** A line of four points along y = 0 (ids A-1-0 to A-1-3) */
function withLine(): Seq {
  const q = new Seq().setup();
  q.add(A, 1, [
    figure(X, L1, 'V', {
      [G]: {
        type: 'LineString',
        coordinates: [
          [0, 0],
          [10, 0],
          [20, 0],
          [30, 0],
        ],
      },
    }),
  ]);
  return q;
}

const coords = (s: Parameters<NonNullable<Scenario['check']>>[0]) =>
  (rec(s, X).fields[G] as { coordinates: Value }).coordinates;

const move = (element: string, at: number[]) =>
  ({ type: 'vertexMove', id: X, field: G, element, at }) as const;

function differentPoints(): Scenario {
  const q = withLine();
  q.add(A, 2, [move(eid(A, 1, 1), [10, 5])]);
  q.add(B, 2, [move(eid(A, 1, 2), [20, 5])]);
  q.add(C, 2, [{ type: 'vertexDelete', id: X, field: G, element: eid(A, 1, 3) }]);
  return {
    name: 'shape-different-points',
    description:
      'Three writers change different points of one line at once (two moves and a delete): all three stay.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) =>
      eq(
        coords(s),
        [
          [0, 0],
          [10, 5],
          [20, 5],
        ],
        'coordinates',
      ),
  };
}

function samePoint(): Scenario {
  const q = withLine();
  q.add(A, 2, [move(eid(A, 1, 1), [10, 5])]);
  q.add(B, 2, [move(eid(A, 1, 1), [10, -5]), move(eid(A, 1, 2), [20, -5])]);
  return {
    name: 'shape-same-point',
    description:
      'Two writers move the same point at once: the move the sequencer took later stays; the move of another point stays too.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) =>
      eq(
        coords(s),
        [
          [0, 0],
          [10, -5],
          [20, -5],
          [30, 0],
        ],
        'coordinates',
      ),
  };
}

function insertBothAfterOne(): Scenario {
  const q = withLine();
  q.add(A, 2, [
    {
      type: 'vertexInsert',
      id: X,
      field: G,
      after: eid(A, 1, 0),
      element: eid(A, 2, 0),
      at: [5, 1],
    },
  ]);
  q.add(B, 2, [
    {
      type: 'vertexInsert',
      id: X,
      field: G,
      after: eid(A, 1, 0),
      element: eid(B, 1, 0),
      at: [5, -1],
    },
  ]);
  q.add(C, 2, [
    {
      type: 'vertexInsert',
      id: X,
      field: G,
      before: eid(A, 1, 0),
      element: eid(C, 1, 0),
      at: [-5, 0],
    },
  ]);
  return {
    name: 'shape-insert-both-after-one',
    description:
      'Two writers add a point after the same point at once: both stay, the later one right after the point it names. A point added before the first point goes first.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) =>
      eq(
        coords(s),
        [
          [-5, 0],
          [0, 0],
          [5, -1],
          [5, 1],
          [10, 0],
          [20, 0],
          [30, 0],
        ],
        'coordinates',
      ),
  };
}

const insert = (
  element: string,
  at: number[],
  names: { in?: string; after?: string; before?: string } = {},
) => ({ type: 'vertexInsert', id: X, field: G, ...names, element, at }) as const;

function insertBefore(): Scenario {
  const q = withLine();
  q.add(A, 2, [insert(eid(A, 2, 0), [5, 1], { before: eid(A, 1, 1) })]);
  q.add(B, 2, [insert(eid(B, 1, 0), [5, -1], { before: eid(A, 1, 1) })]);
  q.add(C, 2, [insert(eid(C, 1, 0), [2, 0], { after: eid(A, 1, 0) })]);
  q.add(A, 5, [insert(eid(A, 3, 0), [1, 0], { after: eid(A, 1, 0), before: eid(A, 1, 1) })]);
  return {
    name: 'shape-insert-before',
    description:
      'Two writers add a point right before the same point at once: both stay, the later one right before the point it names. A point added after the point before them goes right after that point, so it is first in the gap. An insert that names both a point it follows and a point it precedes is malformed.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', { skip: 'invalid', op: 0 }],
    check: (s) =>
      eq(
        coords(s),
        [
          [0, 0],
          [2, 0],
          [5, 1],
          [5, -1],
          [10, 0],
          [20, 0],
          [30, 0],
        ],
        'coordinates',
      ),
  };
}

function insertAtEmptyRoot(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [figure(X, L1, 'V', { [G]: { type: 'LineString', coordinates: [] } })]);
  // B and C both saw the shape without points, and add a point naming none
  q.add(B, 2, [insert(eid(B, 1, 0), [0, 0])]);
  q.add(C, 2, [{ type: 'set', id: X, field: 'name', value: 'c' }, insert(eid(C, 1, 0), [9, 9])]);
  q.add(B, 4, [{ type: 'vertexDelete', id: X, field: G, element: eid(B, 1, 0) }]);
  q.add(A, 2, [insert(eid(A, 2, 0), [8, 8])]);
  q.add(A, 6, [insert(eid(A, 3, 0), [1, 1], { before: eid(B, 1, 0) })]);
  return {
    name: 'shape-insert-empty-root',
    description:
      'An insert at the root that names no element is applied only when the root holds none. Two writers who saw a shape without points add a point to it at once: the first is applied, and the second, which names nothing while the root holds a point, is skipped alone (missing); the rest of its batch is applied. A tombstone counts: once the point is deleted, an insert that names nothing is still missing, and an insert names the tombstone as the first element.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['applied', 'missing'], 'ok', ['missing'], 'ok'],
    check: (s) => {
      eq(coords(s), [[1, 1]], 'coordinates');
      eq(rec(s, X).fields.name, 'c', 'name');
    },
  };
}

function insertAfterWholeWrite(): Scenario {
  const q = withLine();
  q.add(A, 2, [{ type: 'set', id: X, field: G, value: { type: 'Point', coordinates: [5, 5] } }]);
  // B had not seen the whole write: it adds a point before the first point it saw, and one that
  // names none
  q.add(B, 2, [
    insert(eid(B, 1, 0), [-5, 0], { before: eid(A, 1, 0) }),
    insert(eid(B, 1, 1), [-6, 0]),
  ]);
  return {
    name: 'shape-insert-after-whole-write',
    description:
      'A whole write turns a line into a point, with new elements. A point added before the first point of the line by a writer who had not seen it names an element the whole write took away, and one that names no element meets a root that holds one: each is skipped alone (missing), and the shape is the point.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['missing', 'missing']],
    check: (s) => eq(coords(s), [5, 5], 'coordinates'),
  };
}

function wholeWriteOfTheSameValue(): Scenario {
  const q = withLine();
  const value = {
    type: 'LineString',
    coordinates: [
      [0, 0],
      [5, 5],
    ],
  };
  q.add(C, 2, [{ type: 'set', id: X, field: G, value }]);
  // B writes the same value whole and adds a point after the first point of its own write, in
  // one batch, without having seen the write of C; then it moves that first point
  q.add(B, 2, [
    { type: 'set', id: X, field: G, value },
    insert(eid(B, 1, 2), [3, 3], { after: eid(B, 1, 0) }),
  ]);
  q.add(B, 4, [move(eid(B, 1, 0), [1, 1])]);
  return {
    name: 'shape-whole-write-of-the-same-value',
    description:
      'A writer writes a shape whole and adds a point to its own write in one batch, while another writer wrote the same value whole first. The whole write changes nothing (unchanged) and its elements are not made: the shape keeps the elements of the first write, so the point added after an element of the second write, and a later move of that element, are each skipped alone (missing).',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['unchanged', 'missing'], ['missing']],
    check: (s) => {
      eq(coords(s), value.coordinates, 'coordinates');
      eq(
        rec(s, X).shapes?.[G].elements.map((n) => n.id),
        [eid(C, 1, 0), eid(C, 1, 1)],
        'ids of the first whole write',
      );
    },
  };
}

function deleteAndMove(): Scenario {
  const q = withLine();
  q.add(A, 2, [move(eid(A, 1, 2), [20, 5])]);
  q.add(B, 2, [{ type: 'vertexDelete', id: X, field: G, element: eid(A, 1, 2) }]);
  q.add(C, 2, [{ type: 'vertexDelete', id: X, field: G, element: eid(A, 1, 1) }]);
  q.add(B, 2, [move(eid(A, 1, 1), [10, 5])]);
  q.add(B, 5, [move(eid(A, 1, 1), [10, 6])]);
  return {
    name: 'shape-delete-and-move',
    description:
      'A delete that comes after a move of the same point deletes the point where it was moved. A move of a point that comes after its delete is kept in the tombstone (tombstoned), whether its writer had seen the delete or not, and the point stays deleted.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', ['tombstoned'], ['tombstoned']],
    check: (s) => {
      eq(
        coords(s),
        [
          [0, 0],
          [30, 0],
        ],
        'coordinates',
      );
      eq(
        rec(s, X)
          .shapes?.[G].elements.filter((n) => n.deleted)
          .map((n) => [n.id, n.point]),
        [
          [eid(A, 1, 1), [10, 6]],
          [eid(A, 1, 2), [20, 5]],
        ],
        'the tombstones',
      );
    },
  };
}

function insertAfterDeleted(): Scenario {
  const q = withLine();
  q.add(A, 2, [{ type: 'vertexDelete', id: X, field: G, element: eid(A, 1, 1) }]);
  q.add(B, 2, [
    {
      type: 'vertexInsert',
      id: X,
      field: G,
      after: eid(A, 1, 1),
      element: eid(B, 1, 0),
      at: [15, 0],
    },
  ]);
  return {
    name: 'shape-insert-after-deleted',
    description:
      'A deleted point stays as a tombstone, so a point added after it by a writer who had not seen the delete keeps its place.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) =>
      eq(
        coords(s),
        [
          [0, 0],
          [15, 0],
          [20, 0],
          [30, 0],
        ],
        'coordinates',
      ),
  };
}

function parts(): Scenario {
  const q = new Seq().setup();
  const tri = (x: number) => [
    [
      [x, 0],
      [x + 10, 0],
      [x, 10],
      [x, 0],
    ],
  ];
  // Polygon 0 is A-1-0, its ring A-1-1, its points A-1-2 to A-1-5; polygon 1 is A-1-6, its ring
  // A-1-7, its points A-1-8 to A-1-11
  q.add(A, 1, [
    figure(X, L1, 'V', { [G]: { type: 'MultiPolygon', coordinates: [tri(0), tri(100)] } }),
  ]);
  q.add(A, 2, [
    {
      type: 'partInsert',
      id: X,
      field: G,
      in: eid(A, 1, 0),
      after: eid(A, 1, 1),
      element: eid(A, 2, 0),
      value: [
        [1, 1],
        [2, 1],
        [1, 2],
        [1, 1],
      ],
    },
  ]);
  q.add(B, 2, [{ type: 'partDelete', id: X, field: G, element: eid(A, 1, 6) }]);
  q.add(C, 2, [move(eid(A, 1, 8), [101, 1])]);
  q.add(C, 2, [
    {
      type: 'partInsert',
      id: X,
      field: G,
      in: eid(A, 1, 6),
      after: eid(A, 1, 7),
      element: eid(C, 2, 0),
      value: [
        [0, 0],
        [1, 0],
        [0, 1],
        [0, 0],
      ],
    },
  ]);
  return {
    name: 'shape-parts',
    description:
      'The rings and parts of a shape are elements too: a writer adds a hole to one polygon while another deletes the other polygon. A move of a point of the deleted polygon, and a hole added to it, that come after the delete are kept in its tombstone (tombstoned).',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', ['tombstoned'], ['tombstoned']],
    check: (s) =>
      eq(
        coords(s),
        [
          [
            tri(0)[0],
            [
              [1, 1],
              [2, 1],
              [1, 2],
              [1, 1],
            ],
          ],
        ],
        'coordinates',
      ),
  };
}

function partDeleteOverMove(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [
    figure(X, L1, 'V', {
      [G]: {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [10, 0],
            [0, 10],
            [0, 0],
          ],
          [
            [1, 1],
            [2, 1],
            [1, 2],
            [1, 1],
          ],
        ],
      },
    }),
  ]);
  q.add(B, 2, [move(eid(A, 1, 6), [3, 1])]);
  q.add(A, 2, [{ type: 'partDelete', id: X, field: G, element: eid(A, 1, 5) }]);
  return {
    name: 'shape-part-delete-over-move',
    description:
      'A delete of a ring does not contend with a move of a point in it, as a delete of a record does not contend with the writes of its fields: the ring is deleted.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) =>
      eq(
        coords(s),
        [
          [
            [0, 0],
            [10, 0],
            [0, 10],
            [0, 0],
          ],
        ],
        'coordinates',
      ),
  };
}

function deleteUnderDeletedPart(): Scenario {
  const q = new Seq().setup();
  const outer = [
    [0, 0],
    [10, 0],
    [0, 10],
    [0, 0],
  ];
  const hole1 = [
    [1, 1],
    [2, 1],
    [1, 2],
    [1, 1],
  ];
  const hole2 = [
    [3, 3],
    [4, 3],
    [3, 4],
    [3, 3],
  ];
  // The outer ring is A-1-0 (its points A-1-1 to A-1-4), the holes A-1-5 and A-1-10
  q.add(A, 1, [
    figure(X, L1, 'V', { [G]: { type: 'Polygon', coordinates: [outer, hole1, hole2] } }),
  ]);
  q.add(A, 2, [{ type: 'partDelete', id: X, field: G, element: eid(A, 1, 5) }]);
  // B had not seen the delete of the hole: it deletes a point of it
  q.add(B, 2, [{ type: 'vertexDelete', id: X, field: G, element: eid(A, 1, 6) }]);
  q.add(
    A,
    4,
    [
      {
        type: 'partRestore',
        id: X,
        field: G,
        element: eid(A, 1, 5),
        condition: { revision: { writer: A, batchNumber: 2 } },
      },
    ],
    'undo',
  );
  // A deletes the other hole and a point of it together, and takes it back
  q.add(A, 5, [
    { type: 'partDelete', id: X, field: G, element: eid(A, 1, 10) },
    { type: 'vertexDelete', id: X, field: G, element: eid(A, 1, 11) },
  ]);
  q.add(
    A,
    6,
    [
      {
        type: 'partRestore',
        id: X,
        field: G,
        element: eid(A, 1, 10),
        condition: { revision: { writer: A, batchNumber: 4 } },
      },
    ],
    'undo',
  );
  return {
    name: 'shape-delete-under-deleted-part',
    description:
      'A writer deletes a point of a hole another writer deleted first, without having seen it: the point becomes a tombstone of its own (tombstoned), and stays deleted when the hole comes back. A delete of a point whose hole an operation before in the same batch deleted changes nothing (unchanged), so the point comes back with the hole.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['tombstoned'], 'ok', ['applied', 'unchanged'], 'ok'],
    check: (s) => eq(coords(s), [outer, hole1.slice(1), hole2], 'coordinates'),
  };
}

function wholeAndPoint(): Scenario {
  const q = withLine();
  q.add(A, 2, [
    {
      type: 'set',
      id: X,
      field: G,
      value: {
        type: 'LineString',
        coordinates: [
          [0, 0],
          [5, 5],
        ],
      },
    },
  ]);
  // A whole write keeps none of the elements before it as tombstones: a move of a point it took
  // away is missing
  q.add(B, 2, [move(eid(A, 1, 1), [10, 5])]);
  q.add(C, 3, [move(eid(A, 2, 1), [6, 6])]);
  q.add(A, 3, [
    {
      type: 'set',
      id: X,
      field: G,
      value: {
        type: 'LineString',
        coordinates: [
          [0, 0],
          [9, 9],
        ],
      },
    },
  ]);
  return {
    name: 'shape-whole-and-point',
    description:
      'A write of the whole shape makes new elements: a move of a point it took away that comes after it is skipped alone (missing). A whole write that comes after a move of one of its points stays, with new elements again.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', ['missing'], 'ok', 'ok'],
    check: (s) => {
      eq(
        coords(s),
        [
          [0, 0],
          [9, 9],
        ],
        'coordinates',
      );
      eq(
        rec(s, X).shapes?.[G].elements.map((n) => n.id),
        [eid(A, 3, 0), eid(A, 3, 1)],
        'ids of the whole write',
      );
    },
  };
}

function wrongKind(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [
    figure(X, L1, 'V', {
      [G]: {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [0, 1],
            [0, 0],
          ],
        ],
      },
    }),
  ]);
  q.add(A, 2, [
    {
      type: 'vertexInsert',
      id: X,
      field: G,
      before: eid(A, 1, 0),
      element: eid(A, 2, 0),
      at: [5, 5],
    },
  ]);
  q.add(A, 2, [
    {
      type: 'partInsert',
      id: X,
      field: G,
      in: eid(A, 1, 0),
      element: eid(A, 3, 0),
      value: [[0, 0]],
    },
  ]);
  q.add(A, 2, [{ type: 'vertexMove', id: X, field: 'name', element: eid(A, 1, 1), at: [5, 5] }]);
  return {
    name: 'shape-wrong-kind',
    description:
      'The elements of a list are all points or all lists: a point added to the list of rings, or a list added to a ring, is malformed; so is an operation of points on a field that is not a shape.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
    ],
  };
}

function undoPoint(): Scenario {
  const q = withLine();
  q.add(A, 2, [move(eid(A, 1, 1), [10, 5])]);
  q.add(A, 3, [move(eid(A, 1, 1), [10, 0])], 'undo');
  q.add(A, 4, [move(eid(A, 1, 1), [10, 5])], 'redo');
  q.add(B, 5, [move(eid(A, 1, 1), [10, 9])]);
  q.add(A, 5, [move(eid(A, 1, 1), [10, 0])], 'undo');
  return {
    name: 'shape-undo-point',
    description:
      'The undo of a move of a point is a move of the point back to the position it had before, without a condition, and its redo a move to where the step put it; an undo after another writer moved the point writes over that move.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) =>
      eq(
        coords(s),
        [
          [0, 0],
          [10, 0],
          [20, 0],
          [30, 0],
        ],
        'coordinates',
      ),
  };
}

function restorePoint(): Scenario {
  const q = withLine();
  const last = (w: string, batch: number) => ({ revision: { writer: w, batchNumber: batch } });
  q.add(A, 2, [{ type: 'vertexDelete', id: X, field: G, element: eid(A, 1, 1) }]);
  q.add(B, 3, [
    {
      type: 'vertexInsert',
      id: X,
      field: G,
      after: eid(A, 1, 1),
      element: eid(B, 1, 0),
      at: [15, 0],
    },
  ]);
  q.add(
    B,
    4,
    [{ type: 'vertexRestore', id: X, field: G, element: eid(A, 1, 1), condition: last(B, 1) }],
    'undo',
  );
  q.add(
    A,
    4,
    [{ type: 'vertexRestore', id: X, field: G, element: eid(A, 1, 1), condition: last(A, 2) }],
    'undo',
  );
  q.add(A, 6, [{ type: 'vertexRestore', id: X, field: G, element: eid(A, 1, 2) } as never]);
  q.add(A, 6, [
    { type: 'partRestore', id: X, field: G, element: eid(A, 1, 2), condition: last(A, 2) },
  ]);
  return {
    name: 'shape-restore-point',
    description:
      'The undo of a delete of a point brings the point back from its tombstone, on the condition that the delete is its revision: it keeps its id and its place, before a point another writer added after it meanwhile. A restore without a condition, or of a point as a list, is malformed.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      'ok',
      'ok',
      ['conditionFailed'],
      'ok',
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
    ],
    check: (s) =>
      eq(
        coords(s),
        [
          [0, 0],
          [10, 0],
          [15, 0],
          [20, 0],
          [30, 0],
        ],
        'coordinates',
      ),
  };
}

function pointNotFinite(): Scenario {
  const q = withLine();
  const gone = eid(A, 1, 1);
  const note = (value: string) => ({ type: 'set', id: X, field: 'p.note', value }) as const;
  // A whole write takes away every element B names after
  q.add(A, 2, [
    {
      type: 'set',
      id: X,
      field: G,
      value: {
        type: 'LineString',
        coordinates: [
          [1, 1],
          [2, 2],
        ],
      },
    },
  ]);
  q.add(B, 2, [note('a'), move(gone, [Number.POSITIVE_INFINITY, 0])]);
  q.add(B, 2, [
    note('b'),
    {
      type: 'vertexInsert',
      id: X,
      field: G,
      after: gone,
      element: eid(B, 2, 0),
      at: [0, Number.NaN],
    },
  ]);
  q.add(B, 2, [
    note('c'),
    {
      type: 'partInsert',
      id: X,
      field: G,
      after: gone,
      element: eid(B, 3, 0),
      value: [
        [0, 0],
        [Number.NEGATIVE_INFINITY, 0],
      ],
    },
  ]);
  // The same move to a finite point, and one that does not fit the axes of the shape
  q.add(B, 2, [note('d'), move(gone, [5, 5])]);
  q.add(B, 2, [note('e'), { ...move(gone, []), at: [5, null] }]);
  return {
    name: 'shape-point-not-finite',
    description:
      'NaN and the infinities are not numbers of a point: a move or an insert that holds one is malformed, and skips its batch whole before the element it names is looked up. An element that is not there skips its operation alone (missing), before the point is checked against the axes of the shape: a null in a point of a field without axes is found after it.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      'ok',
      { skip: 'invalid', op: 1 },
      { skip: 'invalid', op: 1 },
      { skip: 'invalid', op: 1 },
      ['applied', 'missing'],
      ['applied', 'missing'],
    ],
    check: (s) => {
      eq(rec(s, X).fields['p.note'], 'e', 'p.note');
      eq(
        coords(s),
        [
          [1, 1],
          [2, 2],
        ],
        'coordinates',
      );
    },
  };
}

export const scenarios: Scenario[] = [
  pointNotFinite(),
  restorePoint(),
  undoPoint(),
  differentPoints(),
  samePoint(),
  insertBothAfterOne(),
  insertBefore(),
  insertAtEmptyRoot(),
  insertAfterWholeWrite(),
  wholeWriteOfTheSameValue(),
  deleteAndMove(),
  insertAfterDeleted(),
  parts(),
  partDeleteOverMove(),
  deleteUnderDeletedPart(),
  wholeAndPoint(),
  wrongKind(),
];
