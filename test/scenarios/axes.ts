// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The axes of the points of a shape (the schema, section 1.6): a value of a field of `axes` names
 * which of z and m its points have, and every operation that writes points is checked against
 * them, from the operation and its record alone, before whether the record is live (the
 * protocol, section 8.5). A field without `axes` takes points of finite numbers only
 */

import type { Value } from '@sakuzu/tabane';
import type { Operation } from '../../src/batch.js';
import type { Summary } from '../../src/summary.js';
import { A, B, eid, eq, rec, rid, type Scenario, Seq } from './common.js';

const F = 'shape';
const PLAIN = 'plain';
const Z = { z: 'EXAMPLE:height' };
const M = { m: 'EXAMPLE:time' };
const ZM = { z: 'EXAMPLE:height', m: 'EXAMPLE:time' };

const item = (id: string, fields: Record<string, Value>): Operation => ({
  type: 'create',
  id,
  kind: 'item',
  place: { parent: null, key: 'V' },
  fields,
});

const shape = (coordinates: Value, axes?: Value): Value =>
  axes === undefined ? { coordinates } : { coordinates, axes };

const shapeOf = (s: Summary, id: string) => rec(s, id).fields[F];

function create(): Scenario {
  const q = new Seq();
  q.add(A, 0, [
    item(rid(A, 1), {
      [F]: shape(
        [
          [0, 0, 12.5],
          [10, 0, null],
          [10, 5, 14],
        ],
        Z,
      ),
    }),
    item(rid(A, 2), {
      [F]: shape([
        [0, 0],
        [1, 1],
      ]),
    }),
    item(rid(A, 3), {
      [F]: shape(
        [
          [0, 0, 1, null],
          [1, 1, null, null],
        ],
        ZM,
      ),
    }),
    item(rid(A, 4), { [F]: shape([5, 6, null], M) }),
    item(rid(A, 5), { [PLAIN]: [[0, 1, 2, 3, 4]] }),
  ]);
  const refused: Value[] = [
    // A point of x and y alone in a shape of z
    shape(
      [
        [0, 0],
        [1, 1, 2],
      ],
      Z,
    ),
    // Null in x
    shape([[null, 0, 1]], Z),
    // Keys of the axes that are not an object of z and m with names
    shape([[0, 0]], {}),
    shape([[0, 0]], null),
    shape([[0, 0, 1]], { t: 'EXAMPLE:time' }),
    shape([[0, 0, 1]], { z: '' }),
    // Such keys of a shape of no point
    shape([], {}),
    shape([], null),
    // Three numbers in a value without the key
    shape([[0, 0, 1]]),
  ];
  for (const v of refused) q.add(A, 1, [item(rid(A, 6), { [F]: v })]);
  // Null in a point of a field without axes
  q.add(A, 1, [item(rid(A, 6), { [PLAIN]: [[0, null]] })]);
  return {
    name: 'axes-create',
    schema: 'axes',
    description:
      'Records made with shapes whose points fit their axes: z, m or both after x and y, a null where a point has no value of an axis (at the end too), a value without the key of x and y only, and a field without axes of points of any number of finite numbers. A create whose points do not fit is malformed and skips its batch: a point of x and y alone in a shape of z, null in x, a key of the axes that is empty, null, of another key or of an empty name, one that is empty or null in a shape of no point, three numbers in a value without the key, and null in a field without axes.',
    batches: q.batches,
    expect: ['ok', ...refused.map(() => ({ skip: 'invalid', op: 0 })), { skip: 'invalid', op: 0 }],
    check: (s) => {
      eq(
        shapeOf(s, rid(A, 1)),
        shape(
          [
            [0, 0, 12.5],
            [10, 0, null],
            [10, 5, 14],
          ],
          Z,
        ),
        'a shape of z',
      );
      eq(shapeOf(s, rid(A, 4)), shape([5, 6, null], M), 'a point of m');
      eq(s.records.length, 5, 'records');
    },
  };
}

function set(): Scenario {
  const q = new Seq();
  const x = rid(A, 1);
  q.add(A, 0, [item(x, { [F]: shape([[0, 0, 1]], Z) })]);
  q.add(A, 1, [{ type: 'set', id: x, field: F, value: shape([[0, 0]]) }]);
  q.add(A, 2, [{ type: 'set', id: x, field: F, value: shape([[0, 0, 7]], M) }]);
  q.add(A, 3, [{ type: 'set', id: x, field: F, value: shape([[0, 0]], M) }]);
  return {
    name: 'axes-set',
    schema: 'axes',
    description:
      'The axes of a shape change only with a whole write, together with its points: a set takes z away, another gives the shape m. A set whose points do not fit the axes of the value it writes is malformed.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', { skip: 'invalid', op: 0 }],
    check: (s) => eq(shapeOf(s, x), shape([[0, 0, 7]], M), 'shape'),
  };
}

function vertexMove(): Scenario {
  const q = new Seq();
  const x = rid(A, 1);
  const y = rid(A, 2);
  const move = (id: string, element: string, at: (number | null)[]): Operation => ({
    type: 'vertexMove',
    id,
    field: F,
    element,
    at,
  });
  q.add(A, 0, [
    item(x, {
      [F]: shape(
        [
          [0, 0, 1],
          [10, 0, 2],
        ],
        Z,
      ),
    }),
    item(y, {
      [F]: shape([
        [0, 0],
        [1, 1],
      ]),
    }),
  ]);
  q.add(A, 1, [move(x, eid(A, 1, 1), [10, 0, null])]);
  q.add(A, 2, [move(x, eid(A, 1, 1), [10, 0])]);
  q.add(A, 2, [move(x, eid(A, 1, 1), [10, null, 3])]);
  q.add(A, 2, [move(y, eid(A, 1, 1), [1, 1, 1])]);
  return {
    name: 'axes-vertex-move',
    schema: 'axes',
    description:
      'A move of a vertex is checked against the axes of the value its record holds: a point that has no value of z holds null there. A point of x and y alone in a shape of z, null in y, and a third number in a shape of x and y only are malformed.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
    ],
    check: (s) =>
      eq(
        shapeOf(s, x),
        shape(
          [
            [0, 0, 1],
            [10, 0, null],
          ],
          Z,
        ),
        'shape',
      ),
  };
}

function insert(): Scenario {
  const q = new Seq();
  const x = rid(A, 1);
  const y = rid(A, 2);
  const ring = (z: number | null) => [
    [0, 0, z],
    [1, 0, z],
    [0, 1, z],
  ];
  q.add(A, 0, [
    item(x, {
      [F]: shape(
        [
          [0, 0, 1],
          [10, 0, 2],
        ],
        Z,
      ),
    }),
    item(y, { [F]: shape([ring(1)], Z) }),
  ]);
  q.add(A, 1, [
    {
      type: 'vertexInsert',
      id: x,
      field: F,
      after: eid(A, 1, 0),
      element: eid(A, 2, 0),
      at: [5, 0, null],
    },
    {
      type: 'partInsert',
      id: y,
      field: F,
      before: eid(A, 1, 0),
      element: eid(A, 2, 1),
      value: ring(null),
    },
  ]);
  q.add(A, 2, [
    {
      type: 'vertexInsert',
      id: x,
      field: F,
      after: eid(A, 1, 0),
      element: eid(A, 3, 0),
      at: [5, 0],
    },
  ]);
  q.add(A, 2, [
    {
      type: 'partInsert',
      id: y,
      field: F,
      before: eid(A, 1, 0),
      element: eid(A, 4, 0),
      value: [
        [2, 2],
        [3, 2],
        [2, 3],
      ],
    },
  ]);
  return {
    name: 'axes-insert',
    schema: 'axes',
    description:
      'A vertex and a part added to a shape are checked against the axes of the value the record holds: points of z, null where they have none, are added. A vertex or a part of points of x and y alone in a shape of z is malformed.',
    batches: q.batches,
    expect: ['ok', 'ok', { skip: 'invalid', op: 0 }, { skip: 'invalid', op: 0 }],
    check: (s) => {
      eq(
        shapeOf(s, x),
        shape(
          [
            [0, 0, 1],
            [5, 0, null],
            [10, 0, 2],
          ],
          Z,
        ),
        'line',
      );
      eq(shapeOf(s, y), shape([ring(null), ring(1)], Z), 'rings');
    },
  };
}

function wholeWriteChangesAxes(): Scenario {
  const q = new Seq();
  const x = rid(A, 1);
  q.add(A, 0, [
    item(x, {
      [F]: shape(
        [
          [0, 0, 1],
          [10, 0, 2],
        ],
        Z,
      ),
    }),
  ]);
  q.add(A, 1, [
    {
      type: 'set',
      id: x,
      field: F,
      value: shape(
        [
          [0, 0, 5],
          [10, 0, 6],
        ],
        M,
      ),
    },
  ]);
  // B had not seen the whole write: it adds a vertex of z before the first vertex it saw
  q.add(B, 1, [
    { type: 'set', id: x, field: 'name', value: 'b' },
    {
      type: 'vertexInsert',
      id: x,
      field: F,
      before: eid(A, 1, 0),
      element: eid(B, 1, 0),
      at: [5, 0, 1.5],
    },
  ]);
  return {
    name: 'axes-whole-write-changes-axes',
    schema: 'axes',
    description:
      'A whole write gives a shape of z the axis m in its place, with new elements. A vertex of z added before the first vertex by a writer who had not seen it names an element the whole write took away: it is skipped alone (missing), so its z never goes into the shape as a value of m, and the rest of its batch is applied.',
    batches: q.batches,
    expect: ['ok', 'ok', ['applied', 'missing']],
    check: (s) => {
      eq(
        shapeOf(s, x),
        shape(
          [
            [0, 0, 5],
            [10, 0, 6],
          ],
          M,
        ),
        'shape',
      );
      eq(rec(s, x).fields.name, 'b', 'name');
    },
  };
}

function wholeWriteTakesAxisAway(): Scenario {
  const q = new Seq();
  const x = rid(A, 1);
  q.add(A, 0, [
    item(x, {
      [F]: shape(
        [
          [0, 0, 1],
          [10, 0, 2],
        ],
        Z,
      ),
    }),
  ]);
  q.add(A, 1, [
    {
      type: 'set',
      id: x,
      field: F,
      value: shape([
        [0, 0],
        [10, 0],
      ]),
    },
  ]);
  // B had not seen the whole write: it adds a vertex of z before the first vertex it saw, and
  // names the item
  q.add(B, 1, [
    { type: 'set', id: x, field: 'name', value: 'b' },
    {
      type: 'vertexInsert',
      id: x,
      field: F,
      before: eid(A, 1, 0),
      element: eid(B, 1, 0),
      at: [5, 0, 1.5],
    },
  ]);
  return {
    name: 'axes-whole-write-takes-axis-away',
    schema: 'axes',
    description:
      'A whole write takes z away from a shape, with new elements. A vertex of z added before the first vertex by a writer who had not seen it names an element the whole write took away: it is skipped alone (missing) before its point is checked against the axes, and the rest of its batch is applied.',
    batches: q.batches,
    expect: ['ok', 'ok', ['applied', 'missing']],
    check: (s) => {
      eq(
        shapeOf(s, x),
        shape([
          [0, 0],
          [10, 0],
        ]),
        'shape',
      );
      eq(rec(s, x).fields.name, 'b', 'name');
    },
  };
}

function wholeWriteRenamesAxis(): Scenario {
  const q = new Seq();
  const x = rid(A, 1);
  const before = { z: 'EXAMPLE:height' };
  const after = { z: 'EXAMPLE:depth' };
  q.add(A, 0, [
    item(x, {
      [F]: shape(
        [
          [0, 0, 1],
          [10, 0, 2],
        ],
        before,
      ),
    }),
  ]);
  // A names z again: the same axes, measured from something else, with the points of the new name
  q.add(A, 1, [
    {
      type: 'set',
      id: x,
      field: F,
      value: shape(
        [
          [0, 0, -1],
          [10, 0, -2],
        ],
        after,
      ),
    },
  ]);
  // B had not seen it: it adds a vertex with a z of the name before, after the first vertex
  q.add(B, 1, [
    {
      type: 'vertexInsert',
      id: x,
      field: F,
      after: eid(A, 1, 0),
      element: eid(B, 1, 0),
      at: [5, 0, 1.5],
    },
  ]);
  return {
    name: 'axes-whole-write-renames-axis',
    schema: 'axes',
    description:
      'A whole write gives z another name, with the points measured from it and new elements; the shape has the same axes. A vertex added by a writer who had not seen it, with a z measured from the name before, names an element the whole write took away: it is skipped alone (missing), so a value of one name never goes into a shape of the other.',
    batches: q.batches,
    expect: ['ok', 'ok', ['missing']],
    check: (s) =>
      eq(
        shapeOf(s, x),
        shape(
          [
            [0, 0, -1],
            [10, 0, -2],
          ],
          after,
        ),
        'shape',
      ),
  };
}

function checkedBeforeHidden(): Scenario {
  const q = new Seq();
  const x = rid(A, 1);
  q.add(A, 0, [
    item(x, {
      [F]: shape(
        [
          [0, 0, 1],
          [10, 0, 2],
        ],
        Z,
      ),
    }),
  ]);
  q.add(A, 1, [{ type: 'delete', id: x }]);
  q.add(B, 1, [{ type: 'vertexMove', id: x, field: F, element: eid(A, 1, 1), at: [10, 0] }]);
  q.add(B, 1, [{ type: 'set', id: x, field: F, value: shape([[0, 0]], Z) }]);
  q.add(B, 1, [{ type: 'vertexMove', id: x, field: F, element: eid(A, 1, 1), at: [10, 0, 3] }]);
  return {
    name: 'axes-checked-before-not-live',
    schema: 'axes',
    description:
      'The points written to a record that is not live are checked as any other, before the write is kept in the tombstone: a move or a set whose points do not fit is malformed and skips its batch; a move that fits is kept in the tombstone (tombstoned).',
    batches: q.batches,
    expect: ['ok', 'ok', { skip: 'invalid', op: 0 }, { skip: 'invalid', op: 0 }, ['tombstoned']],
    check: (s) =>
      eq(
        shapeOf(s, x),
        shape(
          [
            [0, 0, 1],
            [10, 0, 3],
          ],
          Z,
        ),
        'shape kept in the tombstone',
      ),
  };
}

export const scenarios: Scenario[] = [
  create(),
  set(),
  vertexMove(),
  insert(),
  wholeWriteChangesAxes(),
  wholeWriteTakesAxisAway(),
  wholeWriteRenamesAxis(),
  checkedBeforeHidden(),
];
