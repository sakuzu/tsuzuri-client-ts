// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A row read alone from the columns of a row block is the row `readRows` gives, in every form
 * the format writes a column in
 */

import {
  type ColumnType,
  type Page,
  type Row,
  readPage,
  readRows,
  writePage,
} from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { recordId } from '../src/ids.js';
import { RowBlockReader } from '../src/row-block-reader.js';

const W = '1AAAAAAAAAAAA';
const V = '1BBBBBBBBBBBB';

const PLACE = { parent: `${W}-1`, stem: 'V', first: 0 };

const COLUMNS: Readonly<Record<string, ColumnType>> = {
  geometry: 'shape',
  hidden: 'flag',
  properties: 'struct',
  style: 'value',
};

function rowBlockOf(
  rows: readonly Row[],
  options: {
    place?: typeof PLACE;
    dimensions?: 'xy' | 'xyz' | 'xym' | 'xyzm';
    columns?: Readonly<Record<string, ColumnType>>;
  } = {},
): Page {
  return readPage(
    writePage({
      place: options.place ?? PLACE,
      columns: options.columns ?? COLUMNS,
      dimensions: options.dimensions ?? 'xy',
      rows,
    }),
  );
}

function expectRowsAlone(rowBlock: Page): void {
  const reader = new RowBlockReader(rowBlock);
  const rows = readRows(rowBlock);
  // From the last row to the first, as a reader that skips about reads them
  for (let i = rows.length - 1; i >= 0; i--) {
    expect(reader.row(i), `row ${i}`).toStrictEqual(rows[i]);
    expect(reader.id(i)).toBe(rows[i]?.id);
    expect(reader.parent(i)).toBe(rows[i]?.parent);
  }
}

const line = (x: number) => [
  [x, 0],
  [x + 1, 1],
];

describe('a row read alone', () => {
  it('has the revisions of its cells, whose rows overlap, end and are of one row', () => {
    const a = [1, W, 1] as const;
    const b = [2, V, 1] as const;
    const cells: Readonly<Record<string, typeof a | typeof b>>[] = [
      JSON.parse(`{"__proto__":[1,"${W}",1],"z":[1,"${W}",1]}`),
      { m: a, z: a },
      { m: a, n: b, z: a },
      {},
      { m: b, toString: b, z: b },
    ];
    expectRowsAlone(
      rowBlockOf(cells.map((revisions, i) => ({ id: `${W}-${i + 1}`, revisions, values: {} }))),
    );
  });

  it('has the revisions of its cells, taken at random', () => {
    let state = 5;
    const random = (n: number): number => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return Math.floor((state / 2147483648) * n);
    };
    for (let turn = 0; turn < 100; turn++) {
      const rows = Array.from({ length: 1 + random(30) }, (_, i): Row => {
        const revisions: Record<string, readonly [number, string, number]> = {};
        for (let k = 0; k < 8; k++) if (random(4) > 0) revisions[`c${k}`] = [random(5) >> 2, W, 1];
        return { id: recordId(W, i + 1), revisions, values: { style: 'same' } };
      });
      expectRowsAlone(rowBlockOf(rows));
    }
  });

  it('has the ids of the runs, of writers and numbers apart', () => {
    expectRowsAlone(
      rowBlockOf([
        { id: `${W}-1`, values: {} },
        { id: `${W}-2`, values: {} },
        { id: `${V}-A`, values: {} },
        { id: `${W}-Z`, values: {} },
        { id: `${W}-10`, values: {} },
      ]),
    );
  });

  it('has the key of its place, from the first number of the row block', () => {
    const rowBlock = rowBlockOf(
      [
        { id: `${W}-1`, values: {} },
        { id: `${W}-2`, values: {} },
      ],
      { place: { ...PLACE, first: 70 } },
    );
    expect(rowBlock.places.map((p) => p.keys)).toEqual([null]);
    expectRowsAlone(rowBlock);
  });

  it('has the key of its own', () => {
    const rowBlock = rowBlockOf([
      { id: `${W}-1`, key: 'A', values: {} },
      { id: `${W}-2`, key: 'V', values: {} },
      { id: `${W}-3`, key: 'Z', values: {} },
    ]);
    expect(rowBlock.places.map((p) => p.keys)).toEqual([['A', 'V', 'Z']]);
    expectRowsAlone(rowBlock);
  });

  it('has the parent and the key of its place, of many places of both forms of keys', () => {
    const rowBlock = rowBlockOf([
      { id: `${W}-1`, parent: 'a', key: 'V11', values: {} },
      { id: `${W}-2`, parent: 'a', key: 'V12', values: {} },
      { id: `${W}-3`, parent: 'b', key: 'A', values: {} },
      { id: `${W}-4`, parent: 'c', key: 'V14', values: {} },
      { id: `${W}-5`, parent: 'c', key: 'V15', values: {} },
      { id: `${W}-6`, parent: 'c', key: 'V16', values: {} },
    ]);
    expect(rowBlock.places.map((p) => [p.rows, p.keys])).toEqual([
      [2, null],
      [1, ['A']],
      [3, null],
    ]);
    expectRowsAlone(rowBlock);
  });

  it('says what created it, of runs of many rows and of one', () => {
    const rowBlock = rowBlockOf([
      { id: `${W}-1`, created: [1, W, 1], values: {} },
      { id: `${W}-2`, created: [1, W, 1], values: {} },
      { id: `${W}-3`, created: [1, W, 1], values: {} },
      { id: `${W}-4`, created: [2, V, 7], values: {} },
      { id: `${W}-5`, created: [3, W, 2], values: {} },
      { id: `${W}-6`, created: [3, W, 2], values: {} },
    ]);
    expect(rowBlock.created).toHaveLength(3);
    expectRowsAlone(rowBlock);
  });

  it('says whether it is deleted', () => {
    expectRowsAlone(
      rowBlockOf([
        { id: `${W}-1`, values: {} },
        { id: `${W}-2`, deleted: true, values: {} },
        { id: `${W}-3`, values: {} },
      ]),
    );
  });

  it('has the revisions of its cells, in the first, the last and rows of none', () => {
    expectRowsAlone(
      rowBlockOf([
        { id: `${W}-1`, revisions: { a: [4, W, 2], b: [5, V, 3], c: [6, W, 3] }, values: {} },
        { id: `${W}-2`, values: {} },
        { id: `${W}-3`, revisions: { b: [7, W, 4] }, values: {} },
        { id: `${W}-4`, values: {} },
        { id: `${W}-5`, values: {} },
        { id: `${W}-6`, revisions: { a: [8, V, 9], c: [9, V, 10] }, values: {} },
      ]),
    );
  });

  it('has the shape of each depth and name, and none', () => {
    const rowBlock = rowBlockOf([
      { id: `${W}-1`, values: { geometry: { name: 'Point', depth: 0, points: [1, 2] } } },
      { id: `${W}-2`, values: {} },
      { id: `${W}-3`, values: { geometry: { name: 'LineString', depth: 1, points: line(0) } } },
      { id: `${W}-4`, values: { geometry: { name: 'Polygon', depth: 2, points: [line(1)] } } },
      {
        id: `${W}-5`,
        values: { geometry: { name: 'Polygon', depth: 2, points: [line(2), line(3), line(4)] } },
      },
      {
        id: `${W}-6`,
        values: {
          geometry: { name: 'MultiPolygon', depth: 3, points: [[line(5)], [line(6), line(7)]] },
        },
      },
      { id: `${W}-7`, values: { geometry: { name: '', depth: 1, points: [] } } },
      { id: `${W}-8`, values: { geometry: { name: 'LineString', depth: 1, points: line(8) } } },
    ]);
    expectRowsAlone(rowBlock);
  });

  it('has points of more dimensions, those a point does not have included', () => {
    expectRowsAlone(
      rowBlockOf(
        [
          { id: `${W}-1`, values: { geometry: { name: 'P', depth: 0, points: [1, 2, 3, 4] } } },
          {
            id: `${W}-2`,
            values: {
              geometry: { name: 'P', depth: 0, points: [1.5, 2.5, Number.NaN, Number.NaN] },
            },
          },
        ],
        { dimensions: 'xyzm' },
      ),
    );
  });

  it('has a flag only when it has it', () => {
    expectRowsAlone(
      rowBlockOf([
        { id: `${W}-1`, values: { hidden: true } },
        { id: `${W}-2`, values: {} },
        { id: `${W}-3`, values: { hidden: true } },
      ]),
    );
  });

  it('has a value of its own of a whole column, the same value of many rows and null', () => {
    const rowBlock = rowBlockOf([
      { id: `${W}-1`, values: { style: { color: 'red', widths: [1, 2.5] } } },
      { id: `${W}-2`, values: { style: { color: 'red', widths: [1, 2.5] } } },
      { id: `${W}-3`, values: {} },
      { id: `${W}-4`, values: { style: null } },
      { id: `${W}-5`, values: { style: 'plain' } },
    ]);
    expectRowsAlone(rowBlock);
    const reader = new RowBlockReader(rowBlock);
    expect(reader.row(0).values?.style).not.toBe(reader.row(1).values?.style);
  });

  it('has the keys of a keyed column of every kind, dense and sparse', () => {
    const rows: Row[] = Array.from({ length: 40 }, (_, i) => ({
      id: recordId(W, i + 1),
      values: {
        properties: {
          // Every row holds it: a dense column
          n: i * 1.5,
          // Few rows hold them: sparse columns
          ...(i % 7 === 0 && { s: `the row ${i}` }),
          ...(i % 11 === 3 && { nested: { list: [i, null, 'x'] } }),
          ...(i === 39 && { b: true, f: false, none: null }),
        },
      },
    }));
    rows.push({ id: `${V}-1`, values: {} });
    const rowBlock = rowBlockOf(rows);
    const column = rowBlock.columns.find((c) => c.type === 'struct');
    const forms = column?.type === 'struct' ? column.columns.map((c) => c.form) : [];
    expect(new Set(forms)).toEqual(new Set(['dense', 'sparse']));
    expectRowsAlone(rowBlock);
  });

  it('gives a new object at each read', () => {
    const rowBlock = rowBlockOf([
      { id: `${W}-1`, values: { geometry: { name: 'L', depth: 1, points: line(0) } } },
    ]);
    const reader = new RowBlockReader(rowBlock);
    expect(reader.row(0).values).not.toBe(reader.row(0).values);
    expect(reader.row(0).values?.geometry).not.toBe(reader.row(0).values?.geometry);
  });
});
