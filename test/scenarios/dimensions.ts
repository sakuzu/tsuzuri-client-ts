// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Shapes of documents whose points are not those of the drawing: points of two numbers on a
 * plane, far out of any range of angles, and points of four numbers in space and time
 * (x, y, z, t), z below 0 too and t a time in seconds. The rules do not read what the numbers of
 * a point mean: each scenario is one of the drawing, with the same outcomes, and every point
 * stays as it was written, bit for bit.
 */

import type { Value } from '@sakuzu/tabane';
import type { Operation } from '../../src/batch.js';
import type { Summary } from '../../src/summary.js';
import { A, B, C, eid, eq, rec, rid, type Scenario, Seq } from './common.js';

const F = 'shape';
const X = rid(A, 1);

type Point = readonly number[];

/** The points of a plane: two numbers, written as they are, each point other than the rest */
const PLANE_POINTS: readonly Point[] = [
  [5400.25, -3200.5],
  [1000000, -2000000.75],
  [-73519.1, 88211.3],
  [123456.789, -0.001],
  [5400.75, -3199.125],
  [999999.5, -2000001.25],
  [-4500000.5, 7200000.25],
  [-4500000.25, 7200000.5],
  [3000000, -3000000],
  [65536.5, -65536.5],
  [-10000000, 10000000],
  [0.5, -0.5],
  [2500000.125, -1250000.0625],
  [-999.999, 999.999],
  [7777777.7, -7777777.7],
  [42.42, -42.42],
];

/** The points of space and time: x, y, z (below 0 too) and t (seconds) */
const SPACE_TIME_POINTS: readonly Point[] = [
  [5400.25, -3200.5, -12.5, 1700000000],
  [1000000, -2000000.75, 0, 1700000000.125],
  [-73519.1, 88211.3, -0.3, 1700000060.5],
  [123456.789, -0.001, 4807.81, 1700003600.001],
  [5400.75, -3199.125, -12.25, 1700000001],
  [999999.5, -2000001.25, -10994, 1700000002.25],
  [-4500000.5, 7200000.25, 8848.86, 1700086400],
  [-4500000.25, 7200000.5, -415, 1700086400.5],
  [3000000, -3000000, 1e-9, 1699999999.999],
  [65536.5, -65536.5, -65536.5, 1700000000.0001],
  [-10000000, 10000000, -10000, 1800000000],
  [0.5, -0.5, -0.5, 1600000000],
  [2500000.125, -1250000.0625, 3.0517, 1700000123.456],
  [-999.999, 999.999, -999.999, 1700000999.999],
  [7777777.7, -7777777.7, -7.7, 1777777777.7],
  [42.42, -42.42, -4.242, 1742424242.42],
];

/** Throws unless two nested lists of numbers are the same, bit for bit */
function sameBits(actual: unknown, expected: unknown, what: string): void {
  const same = (a: unknown, e: unknown): boolean => {
    if (typeof e === 'number') return typeof a === 'number' && Object.is(a, e);
    if (!Array.isArray(e) || !Array.isArray(a) || a.length !== e.length) return false;
    return e.every((x, i) => same(a[i], x));
  };
  if (!same(actual, expected)) {
    throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
  eq(actual, expected, what);
}

const shapeOf = (s: Summary) => rec(s, X).fields[F];

const item = (id: string, value: Value): Operation => ({
  type: 'create',
  id,
  kind: 'item',
  place: { parent: null, key: 'V' },
  fields: { [F]: value },
});

const move = (element: string, at: Point): Operation => ({
  type: 'vertexMove',
  id: X,
  field: F,
  element,
  at: [...at],
});

/** The scenarios of one kind of document */
function scenariosOf(schema: 'plane' | 'space-time', p: readonly Point[]): Scenario[] {
  const line = [p[0], p[1], p[2], p[3]];
  /** A line of four points (ids A-1-0 to A-1-3) */
  const withLine = (): Seq => {
    const q = new Seq();
    q.add(A, 0, [item(X, line as Value)]);
    return q;
  };

  const create = (): Scenario => {
    const q = withLine();
    return {
      name: `${schema}-create`,
      schema,
      description: 'A record is made with a shape: its points stay as they were written.',
      batches: q.batches,
      expect: ['ok'],
      check: (s) => sameBits(shapeOf(s), line, 'shape'),
    };
  };

  const vertexMove = (): Scenario => {
    const q = withLine();
    q.add(A, 1, [move(eid(A, 1, 1), p[4])]);
    return {
      name: `${schema}-vertex-move`,
      schema,
      description: 'A point is moved: it is where the move puts it, and the others stay.',
      batches: q.batches,
      expect: ['ok', 'ok'],
      check: (s) => sameBits(shapeOf(s), [p[0], p[4], p[2], p[3]], 'shape'),
    };
  };

  const vertexInsert = (): Scenario => {
    const q = withLine();
    q.add(A, 1, [
      {
        type: 'vertexInsert',
        id: X,
        field: F,
        after: eid(A, 1, 0),
        element: eid(A, 2, 0),
        at: [...p[6]],
      },
    ]);
    q.add(B, 1, [
      {
        type: 'vertexInsert',
        id: X,
        field: F,
        after: eid(A, 1, 0),
        element: eid(B, 1, 0),
        at: [...p[7]],
      },
    ]);
    q.add(C, 1, [
      {
        type: 'vertexInsert',
        id: X,
        field: F,
        before: eid(A, 1, 0),
        element: eid(C, 1, 0),
        at: [...p[8]],
      },
    ]);
    return {
      name: `${schema}-vertex-insert`,
      schema,
      description:
        'Two writers add a point after the same point at once: both stay, the later one right after the point it names. A point added before the first point goes first (as shape-insert-both-after-one).',
      batches: q.batches,
      expect: ['ok', 'ok', 'ok', 'ok'],
      check: (s) => sameBits(shapeOf(s), [p[8], p[0], p[7], p[6], p[1], p[2], p[3]], 'shape'),
    };
  };

  const vertexDelete = (): Scenario => {
    const q = withLine();
    q.add(A, 1, [move(eid(A, 1, 1), p[4])]);
    q.add(B, 1, [move(eid(A, 1, 2), p[5])]);
    q.add(C, 1, [{ type: 'vertexDelete', id: X, field: F, element: eid(A, 1, 3) }]);
    return {
      name: `${schema}-vertex-delete`,
      schema,
      description:
        'Three writers change different points of one shape at once (two moves and a delete): all three stay (as shape-different-points).',
      batches: q.batches,
      expect: ['ok', 'ok', 'ok', 'ok'],
      check: (s) => sameBits(shapeOf(s), [p[0], p[4], p[5]], 'shape'),
    };
  };

  const partInsert = (): Scenario => {
    const q = new Seq();
    const ring0 = [p[0], p[1], p[2], p[0]];
    const ring1 = [p[9], p[10], p[11], p[9]];
    const hole = [p[12], p[13], p[14], p[12]];
    const other = [p[3], p[4], p[5], p[3]];
    // Part 0 is A-1-0, its ring A-1-1, its points A-1-2 to A-1-5; part 1 is A-1-6, its ring
    // A-1-7, its points A-1-8 to A-1-11
    q.add(A, 0, [item(X, [[ring0], [ring1]] as Value)]);
    q.add(A, 1, [
      {
        type: 'partInsert',
        id: X,
        field: F,
        in: eid(A, 1, 0),
        after: eid(A, 1, 1),
        element: eid(A, 2, 0),
        value: hole as Value,
      },
    ]);
    q.add(B, 1, [{ type: 'partDelete', id: X, field: F, element: eid(A, 1, 6) }]);
    q.add(C, 1, [move(eid(A, 1, 8), p[15])]);
    q.add(C, 1, [
      {
        type: 'partInsert',
        id: X,
        field: F,
        in: eid(A, 1, 6),
        after: eid(A, 1, 7),
        element: eid(C, 2, 0),
        value: other as Value,
      },
    ]);
    return {
      name: `${schema}-part-insert`,
      schema,
      description:
        'A writer adds a list to one part while another deletes the other part. A move of a point of the deleted part, and a list added to it, that come after the delete are kept in its tombstone (as shape-parts).',
      batches: q.batches,
      expect: ['ok', 'ok', 'ok', ['tombstoned'], ['tombstoned']],
      check: (s) => sameBits(shapeOf(s), [[ring0, hole]], 'shape'),
    };
  };

  const whole = (): Scenario => {
    const q = withLine();
    q.add(A, 1, [{ type: 'set', id: X, field: F, value: [p[8], p[9]] as Value }]);
    // A whole write keeps none of the elements before it as tombstones: a move of a point it took
    // away is missing
    q.add(B, 1, [move(eid(A, 1, 1), p[4])]);
    q.add(C, 2, [move(eid(A, 2, 1), p[10])]);
    q.add(A, 2, [{ type: 'set', id: X, field: F, value: [p[11], p[12]] as Value }]);
    return {
      name: `${schema}-set`,
      schema,
      description:
        'A write of the whole shape makes new elements: a move of a point it took away that comes after it is skipped alone (missing). A whole write that comes after a move of one of its points stays, with new elements again (as shape-whole-and-point).',
      batches: q.batches,
      expect: ['ok', 'ok', ['missing'], 'ok', 'ok'],
      check: (s) => {
        sameBits(shapeOf(s), [p[11], p[12]], 'shape');
        eq(
          rec(s, X).shapes?.[F].elements.map((n) => n.id),
          [eid(A, 3, 0), eid(A, 3, 1)],
          'ids of the whole write',
        );
      },
    };
  };

  const samePoint = (): Scenario => {
    const q = withLine();
    q.add(A, 1, [move(eid(A, 1, 1), p[4])]);
    q.add(B, 1, [move(eid(A, 1, 1), p[5]), move(eid(A, 1, 2), p[6])]);
    return {
      name: `${schema}-same-point`,
      schema,
      description:
        'Two writers move the same point at once: the move the sequencer took later stays; the move of another point stays too (as shape-same-point).',
      batches: q.batches,
      expect: ['ok', 'ok', 'ok'],
      check: (s) => sameBits(shapeOf(s), [p[0], p[5], p[6], p[3]], 'shape'),
    };
  };

  const undoMove = (): Scenario => {
    const q = withLine();
    q.add(A, 1, [move(eid(A, 1, 1), p[4])]);
    q.add(A, 2, [move(eid(A, 1, 1), p[1])], 'undo');
    return {
      name: `${schema}-undo-move`,
      schema,
      description:
        'The undo of a move of a point is a move of the point to the position it had before, without a condition: the point is back where it was, bit for bit.',
      batches: q.batches,
      expect: ['ok', 'ok', 'ok'],
      check: (s) => sameBits(shapeOf(s), line, 'shape'),
    };
  };

  const undoMoveOverOther = (): Scenario => {
    const q = withLine();
    q.add(A, 1, [move(eid(A, 1, 1), p[4])]);
    q.add(B, 2, [move(eid(A, 1, 1), p[5]), move(eid(A, 1, 2), p[6])]);
    q.add(A, 3, [move(eid(A, 1, 1), p[1])], 'undo');
    return {
      name: `${schema}-undo-move-over-other`,
      schema,
      description:
        'Another writer moves a point after a step moved it, and another point too; then the step is undone. The undo writes over the later move of the point, as any later write does, and the point is back where it was before the step, bit for bit; the move of the other point stays.',
      batches: q.batches,
      expect: ['ok', 'ok', 'ok', 'ok'],
      check: (s) => sameBits(shapeOf(s), [p[0], p[1], p[6], p[3]], 'shape'),
    };
  };

  const undoMoveUnseen = (): Scenario => {
    const q = withLine();
    q.add(A, 1, [move(eid(A, 1, 1), p[4])]);
    q.add(B, 2, [move(eid(A, 1, 1), p[5]), move(eid(A, 1, 2), p[6])]);
    q.add(A, 2, [move(eid(A, 1, 1), p[1])], 'undo');
    return {
      name: `${schema}-undo-move-unseen`,
      schema,
      description:
        'Another writer moves a point after a step moved it, and another point too; then the step is undone by a writer who had not seen that move. The undo comes later and writes over the move of the point, whatever its writer saw, and the point is back where it was before the step, bit for bit; the move of the other point stays.',
      batches: q.batches,
      expect: ['ok', 'ok', 'ok', 'ok'],
      check: (s) => sameBits(shapeOf(s), [p[0], p[1], p[6], p[3]], 'shape'),
    };
  };

  const restorePoint = (): Scenario => {
    const q = withLine();
    q.add(A, 1, [{ type: 'vertexDelete', id: X, field: F, element: eid(A, 1, 1) }]);
    q.add(B, 2, [
      {
        type: 'vertexInsert',
        id: X,
        field: F,
        after: eid(A, 1, 1),
        element: eid(B, 1, 0),
        at: [...p[7]],
      },
    ]);
    q.add(
      A,
      3,
      [
        {
          type: 'vertexRestore',
          id: X,
          field: F,
          element: eid(A, 1, 1),
          condition: { revision: { writer: A, batchNumber: 2 } },
        },
      ],
      'undo',
    );
    return {
      name: `${schema}-restore-point`,
      schema,
      description:
        'The undo of a delete of a point brings the point back from its tombstone, on the condition that the delete is its revision: it keeps its id and its place, before a point another writer added after it meanwhile, and its position, bit for bit.',
      batches: q.batches,
      expect: ['ok', 'ok', 'ok', 'ok'],
      check: (s) => {
        sameBits(shapeOf(s), [p[0], p[1], p[7], p[2], p[3]], 'shape');
        eq(
          rec(s, X).shapes?.[F].elements.map((n) => n.id),
          [eid(A, 1, 0), eid(A, 1, 1), eid(B, 1, 0), eid(A, 1, 2), eid(A, 1, 3)],
          'ids of the points',
        );
      },
    };
  };

  return [
    create(),
    vertexMove(),
    vertexInsert(),
    vertexDelete(),
    partInsert(),
    whole(),
    samePoint(),
    undoMove(),
    undoMoveOverOther(),
    undoMoveUnseen(),
    restorePoint(),
  ];
}

export const scenarios: Scenario[] = [
  ...scenariosOf('plane', PLANE_POINTS),
  ...scenariosOf('space-time', SPACE_TIME_POINTS),
];
