// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rows of blocks as records and records as rows (the schema, section 1.5), and the vectors of
 * them (`../tsuzuri/vectors/block-rows.json`, changed by hand to the JSON the failing test shows)
 *
 * - A row reads as the record the rules make when they attach its block: the same fields, ids of
 *   elements, place and writes
 * - The lists a block declares closed are open in a record and closed in a row; the NaN that end
 *   a point are left out
 * - A record written as a row reads back as the same record: what made it, its last writes, the
 *   replace since, and the ids of its elements
 * - A record a row cannot hold is refused, with the reason
 */

import { readFileSync } from 'node:fs';
import {
  BigInteger,
  CalendarDate,
  type ColumnType,
  DateTime,
  Decimal,
  type Page,
  Reference,
  readBlock,
  readRows,
  type Value,
  valueFromJSON,
  valueToJSON,
  writeBlock,
} from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { applyBatch } from '../src/apply.js';
import type { Operation } from '../src/batch.js';
import {
  type BlockRow,
  type BlockRowPlace,
  blockRowFields,
  blockRowOfRecord,
  dimensionsOfPage,
  recordOfBlockRow,
  snapshotRow,
} from '../src/block-rows.js';
import { TsuzuriError } from '../src/errors.js';
import { elementId, parseRecordId } from '../src/ids.js';
import { type ImportBlockOptions, writeImportBlocks } from '../src/import-blocks.js';
import { rowKey } from '../src/order-key.js';
import { checkSchema, type Schema } from '../src/schema.js';
import { namedKey, type Shape, type ShapeElement, shapeFromValue } from '../src/shape.js';
import { cloneRecord, type DocumentRecord, MemoryRulesState } from '../src/store.js';
import { loadSummary, type RecordSummary, summarize } from '../src/summary.js';
import { prettyJson } from './pretty-json.js';
import { A, B, BASE_VECTORS, DRAWING, L1, PLANE, rid, SPACE_TIME } from './scenarios/common.js';
import { blockRowsOf } from './support/block-rows.js';
import { EXAMPLE_EXTENSION } from './support/example-extension.js';
import { PROTOCOL } from './vector-runner.js';

const FILE = `${BASE_VECTORS}block-rows.json`;

const FEATURES: Schema = checkSchema(
  JSON.parse(readFileSync(`${BASE_VECTORS}schemas/features.json`, 'utf8')) as Schema,
  { extensions: [EXAMPLE_EXTENSION] },
);
const AXES: Schema = checkSchema(
  JSON.parse(readFileSync(`${BASE_VECTORS}schemas/axes.json`, 'utf8')) as Schema,
);
const SCHEMAS: Record<string, Schema> = {
  axes: AXES,
  drawing: DRAWING,
  features: FEATURES,
  plane: PLANE,
  'space-time': SPACE_TIME,
};

const NAN = Number.NaN;
const BLOCK = 'ab'.repeat(32);
/** The name of the attach of the rows of the cases: that of its first row, `A-1` */
const ATTACH = rid(A, 1);

// === The JSON of the rows: a number that is not finite is {"$f64": its bits} ===

function rowJson(v: unknown): unknown {
  if (typeof v === 'number' && !Number.isFinite(v)) {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, v, false);
    // The one NaN, whatever bits the platform gives it
    if (Number.isNaN(v)) return { $f64: '7ff8000000000000' };
    let hex = '';
    for (let k = 0; k < 8; k++) hex += view.getUint8(k).toString(16).padStart(2, '0');
    return { $f64: hex };
  }
  if (Array.isArray(v)) return v.map(rowJson);
  // A value of a kind of its own (a date, a reference, ...) is its JSON form
  if (v !== null && typeof v === 'object' && Object.getPrototypeOf(v) !== Object.prototype) {
    return valueToJSON(v as Value);
  }
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v)
        .filter(([, x]) => x !== undefined)
        .map(([k, x]) => [k, rowJson(x)]),
    );
  }
  return v;
}

const CELLS = new Set(['$place', '$deleted', '$base', '$elements']);

function rowFromJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(rowFromJson);
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (Object.keys(o).length === 1 && typeof o.$f64 === 'string') {
      const view = new DataView(new ArrayBuffer(8));
      for (let k = 0; k < 8; k++)
        view.setUint8(k, Number.parseInt(o.$f64.slice(k * 2, k * 2 + 2), 16));
      return view.getFloat64(0, false);
    }
    const keys = Object.keys(o);
    // The name of a cell or a reserved column is no kind of value
    if (keys.length === 1 && /^\$[a-z]+$/.test(keys[0]) && !CELLS.has(keys[0])) {
      return valueFromJSON(o);
    }
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, rowFromJson(x)]));
  }
  return v;
}

/** A record as a summary (without `live`, which the record alone does not say) */
function recordSummary(r: DocumentRecord): RecordSummary {
  const store = new MemoryRulesState();
  store.putRecord(r.id, r);
  const { live: _, ...rest } = summarize(store).records[0];
  return rest as RecordSummary;
}

function recordOf(s: RecordSummary, schema: Schema): DocumentRecord {
  const store = loadSummary(
    { serial: 0, records: [{ ...s, live: false }], blocks: [], order: {} },
    schema,
  );
  return store.getRecord(s.id) as DocumentRecord;
}

// === The scenarios ===

interface ReadCase {
  readonly name: string;
  readonly schema: string;
  readonly kind: string;
  readonly rowPlace: BlockRowPlace;
  readonly row: BlockRow;
}

const added = { serial: 7, writer: A, batchNumber: 3 };
/** The writer of the neutral ids of the rows of a block of an import */
const NEUTRAL = 'FZZZZZZZZZZZZ';
/**
 * Row `i` of the attach `A-1`: the record id its attach gives it, null for a row of a snapshot
 * (which holds the id of its record)
 */
const at = (
  i: number,
  block: string | null = ATTACH,
  parent: string | null = L1,
  id: string | null = rid(A, i + 1),
): BlockRowPlace => ({
  id,
  parent,
  key: rowKey('V', i),
  writer: A,
  added,
  block,
});

const ring = (x: number, y: number, d: number) => [
  [x, y],
  [x + d, y],
  [x + d, y + d],
  [x, y + d],
  [x, y],
];

/** A shape of a row */
const shape = (name: string, depth: 0 | 1 | 2 | 3, points: unknown) => ({ name, depth, points });

/** A value of `depth` arrays, one in the other */
function nested(depth: number): Value {
  let v: Value = 1;
  for (let i = 0; i < depth; i++) v = [v];
  return v;
}

const READS: ReadCase[] = [
  {
    name: 'import-polygon',
    schema: 'features',
    kind: 'feature',
    rowPlace: at(0),
    row: {
      id: rid(NEUTRAL, 1),
      dimensions: 'xy',
      values: {
        type: 'Polygon',
        geometry: shape('Polygon', 2, [
          ring(0, 0, 10),
          [
            [2, 2],
            [4, 2],
            [4, 4],
            [2, 2],
          ],
        ]),
        style: { color: '#ff0000' },
        properties: { name: '面', count: 3, none: null, nested: { a: [1, 2] } },
      },
    },
  },
  {
    name: 'import-dimensions',
    schema: 'features',
    kind: 'feature',
    rowPlace: at(1),
    row: {
      id: rid(NEUTRAL, 2),
      dimensions: 'xyz',
      values: {
        type: 'Mark',
        geometry: shape('Point', 0, [5.25, -3.5, NAN]),
        style: {},
        properties: { radius: 100 },
      },
    },
  },
  {
    name: 'import-not-finite',
    schema: 'features',
    kind: 'feature',
    rowPlace: at(5),
    row: {
      id: rid(NEUTRAL, 6),
      dimensions: 'xy',
      values: {
        type: 'Point',
        geometry: shape('Point', 0, [1, 2]),
        style: {},
        properties: {
          ratio: NAN,
          upper: Number.POSITIVE_INFINITY,
          lower: Number.NEGATIVE_INFINITY,
        },
      },
    },
  },
  {
    name: 'import-open-ring',
    schema: 'features',
    kind: 'feature',
    rowPlace: at(2),
    row: {
      id: rid(NEUTRAL, 3),
      dimensions: 'xyz',
      values: {
        type: 'MultiPolygon',
        geometry: shape('MultiPolygon', 3, [
          [
            [
              [0, 0, 1],
              [1, 0, 1],
              [1, 1, NAN],
              [0, 1, 1],
            ],
          ],
          [ring(5, 5, 1).map((p) => [...p, 2])],
        ]),
        style: {},
      },
    },
  },
  {
    name: 'import-no-type-field',
    schema: 'drawing',
    kind: 'figure',
    rowPlace: at(3),
    row: {
      id: rid(NEUTRAL, 4),
      dimensions: 'xy',
      values: {
        geometry: shape('LineString', 1, [
          [0, 0],
          [1, 1],
        ]),
        style: { width: 2 },
      },
    },
  },
  {
    name: 'import-shape-keys',
    schema: 'features',
    kind: 'feature',
    rowPlace: at(9),
    row: {
      id: rid(NEUTRAL, 10),
      dimensions: 'xy',
      values: {
        type: 'LineString',
        geometry: shape('LineString', 1, [
          [0, 0],
          [2, 1],
        ]),
        geometryKeys: { note: 'kept', size: 2 },
        style: {},
      },
    },
  },
  {
    name: 'snapshot-row',
    schema: 'features',
    kind: 'feature',
    rowPlace: at(4, null, L1, null),
    row: {
      id: rid(B, 9),
      dimensions: 'xy',
      values: {
        type: 'Polygon',
        geometry: shape('Polygon', 2, [ring(0, 0, 1)]),
        style: {},
        properties: { name: 'b' },
      },
      deleted: true,
      created: [12, B, 4],
      revisions: {
        'p.name': [15, A, 8],
        $place: [16, A, 9],
        $deleted: [17, B, 5],
        $base: [14, '8SSSSSSSSSSSS', 1],
      },
    },
  },
  {
    name: 'snapshot-geometry-written',
    schema: 'features',
    kind: 'feature',
    rowPlace: at(5, null, L1, null),
    row: {
      id: rid(B, 10),
      dimensions: 'xy',
      values: {
        type: 'LineString',
        geometry: shape('LineString', 1, [
          [0, 0],
          [2, 2],
          [3, 1],
        ]),
        style: {},
      },
      created: [12, B, 4],
      revisions: { geometry: [20, A, 11] },
    },
  },
  {
    name: 'snapshot-attached-row',
    schema: 'features',
    kind: 'feature',
    rowPlace: at(6, ATTACH, L1, null),
    row: {
      id: rid(A, 7),
      dimensions: 'xy',
      values: {
        type: 'Point',
        geometry: shape('Point', 0, [1, 2]),
        style: {},
        properties: { n: 1 },
      },
      created: [7, A, 3],
      revisions: { $elements: [0, A, 0], 'p.n': [9, B, 2] },
    },
  },
  {
    name: 'import-flags',
    schema: 'features',
    kind: 'flagged',
    rowPlace: at(7),
    row: {
      id: rid(NEUTRAL, 8),
      dimensions: 'xy',
      values: {
        type: 'Point',
        geometry: shape('Point', 0, [3, 4]),
        hidden: true,
        locked: true,
      },
    },
  },
  {
    name: 'import-flags-default',
    schema: 'features',
    kind: 'flagged',
    rowPlace: at(8),
    row: {
      id: rid(NEUTRAL, 9),
      dimensions: 'xy',
      values: { type: 'Point', geometry: shape('Point', 0, [5, 6]), properties: { n: 9 } },
    },
  },
  {
    name: 'import-no-shape',
    schema: 'features',
    kind: 'feature',
    rowPlace: at(10),
    row: {
      id: rid(NEUTRAL, 11),
      values: { type: 'Marker', sourceKey: 'shop-0042', style: {}, properties: { n: 11 } },
    },
  },
  {
    name: 'import-depth',
    schema: 'features',
    kind: 'feature',
    rowPlace: at(11),
    row: {
      id: rid(NEUTRAL, 12),
      dimensions: 'xy',
      values: {
        type: 'Point',
        geometry: shape('Point', 0, [1, 2]),
        geometryKeys: { more: nested(23) },
        style: { dash: nested(24) },
        properties: { more: nested(24) },
      },
    },
  },
  {
    name: 'plane-list',
    schema: 'plane',
    kind: 'item',
    rowPlace: at(0, ATTACH, null),
    row: {
      id: rid(NEUTRAL, 1),
      dimensions: 'xy',
      values: {
        shape: shape('', 1, [
          [0, 0],
          [3, 0],
          [3, 2],
          [0, 0],
        ]),
      },
    },
  },
  {
    name: 'plane-point',
    schema: 'plane',
    kind: 'item',
    rowPlace: at(1, ATTACH, null),
    row: { id: rid(NEUTRAL, 2), dimensions: 'xy', values: { shape: shape('', 0, [1.5, 2.5]) } },
  },
  {
    name: 'plane-nested',
    schema: 'plane',
    kind: 'item',
    rowPlace: at(2, ATTACH, null),
    row: {
      id: rid(NEUTRAL, 3),
      dimensions: 'xy',
      values: {
        shape: shape('', 3, [
          [
            [
              [0, 0],
              [1, 0],
              [1, 1],
            ],
          ],
          [],
        ]),
      },
    },
  },
  {
    name: 'space-time-path',
    schema: 'space-time',
    kind: 'item',
    rowPlace: at(0, ATTACH, null),
    row: {
      id: rid(NEUTRAL, 1),
      dimensions: 'xyzm',
      values: {
        shape: shape('', 1, [
          [0, 0, 0, 0],
          [1, 2, 3, 4.5],
          [2, 2, 1, 9],
        ]),
      },
    },
  },
  // The rows of a page of `xyzm`: of z, of m, of neither and of both, each without a value of z or m
  {
    name: 'axes-z-in-xyzm',
    schema: 'axes',
    kind: 'row',
    rowPlace: at(0, ATTACH, null),
    row: {
      id: rid(NEUTRAL, 1),
      dimensions: 'xyzm',
      values: {
        shape: shape('', 1, [
          [1, 2, 3, NAN],
          [4, 5, NAN, NAN],
          [6, 7, 8, NAN],
        ]),
        shapeKeys: { axes: { z: 'height' } },
      },
    },
  },
  {
    name: 'axes-m-in-xyzm',
    schema: 'axes',
    kind: 'row',
    rowPlace: at(1, ATTACH, null),
    row: {
      id: rid(NEUTRAL, 2),
      dimensions: 'xyzm',
      values: {
        shape: shape('', 1, [
          [1, 2, NAN, 10],
          [4, 5, NAN, NAN],
          [6, 7, NAN, 30],
        ]),
        shapeKeys: { axes: { m: 'time' } },
      },
    },
  },
  {
    name: 'axes-none-in-xyzm',
    schema: 'axes',
    kind: 'row',
    rowPlace: at(2, ATTACH, null),
    row: {
      id: rid(NEUTRAL, 3),
      dimensions: 'xyzm',
      values: {
        shape: shape('', 1, [
          [1, 2, NAN, NAN],
          [4, 5, NAN, NAN],
        ]),
      },
    },
  },
  {
    name: 'axes-both-in-xyzm',
    schema: 'axes',
    kind: 'row',
    rowPlace: at(3, ATTACH, null),
    row: {
      id: rid(NEUTRAL, 4),
      dimensions: 'xyzm',
      values: {
        shape: shape('', 1, [
          [1, 2, NAN, 10],
          [4, 5, 6, NAN],
          [7, 8, NAN, NAN],
        ]),
        shapeKeys: { axes: { z: 'height', m: 'time' } },
      },
    },
  },
  {
    name: 'axes-m-in-xym',
    schema: 'axes',
    kind: 'row',
    rowPlace: at(4, ATTACH, null),
    row: {
      id: rid(NEUTRAL, 5),
      dimensions: 'xym',
      values: {
        shape: shape('', 1, [
          [1, 2, 10],
          [4, 5, NAN],
        ]),
        shapeKeys: { axes: { m: 'time' } },
      },
    },
  },
  {
    name: 'axes-point-without-a-value',
    schema: 'axes',
    kind: 'row',
    rowPlace: at(5, ATTACH, null),
    row: {
      id: rid(NEUTRAL, 6),
      dimensions: 'xyz',
      values: { shape: shape('', 0, [1, 2, NAN]), shapeKeys: { axes: { z: 'height' } } },
    },
  },
  {
    name: 'axes-ring',
    schema: 'axes',
    kind: 'area',
    rowPlace: at(6, ATTACH, null),
    row: {
      id: rid(NEUTRAL, 7),
      dimensions: 'xyzm',
      values: {
        shape: shape('Polygon', 2, [
          [
            [0, 0, NAN, 1],
            [4, 0, NAN, 2],
            [4, 4, NAN, NAN],
            [0, 0, NAN, 1],
          ],
          [
            [1, 1, NAN, NAN],
            [2, 1, NAN, 5],
            [2, 2, NAN, 6],
            [1, 1, NAN, NAN],
          ],
        ]),
        shapeKeys: { axes: { m: 'time' } },
      },
    },
  },
];

interface RefusedRead {
  readonly name: string;
  readonly schema: string;
  readonly kind: string;
  readonly row: BlockRow;
  readonly reason: string;
}

const REFUSED_READS: RefusedRead[] = [
  {
    name: 'kind-without-columns',
    schema: 'features',
    kind: 'layer',
    row: { id: rid(A, 1), values: { type: 'Point' } },
    reason: 'columnsMissing',
  },
  {
    name: 'nan-before-a-value',
    schema: 'features',
    kind: 'feature',
    row: { id: rid(A, 1), dimensions: 'xyz', values: { geometry: shape('Point', 0, [1, NAN, 2]) } },
    reason: 'shapeUnsupported',
  },
  {
    name: 'unknown-cell',
    schema: 'features',
    kind: 'feature',
    row: {
      id: rid(A, 1),
      values: { type: 'Point' },
      created: [1, A, 1],
      revisions: { $other: [2, A, 2] },
    },
    reason: 'revisionInvalid',
  },
  {
    name: 'flag-without-column',
    schema: 'features',
    kind: 'feature',
    row: { id: rid(A, 1), values: { type: 'Point', hidden: true } },
    reason: 'columnOutsideFields',
  },
  {
    name: 'name-without-key',
    schema: 'plane',
    kind: 'item',
    row: {
      id: rid(A, 1),
      dimensions: 'xy',
      values: {
        shape: shape('Polygon', 1, [
          [0, 0],
          [1, 1],
        ]),
      },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'points-not-of-the-depth',
    schema: 'plane',
    kind: 'item',
    row: { id: rid(A, 1), dimensions: 'xy', values: { shape: shape('', 1, [[[0, 0]]]) } },
    reason: 'shapeUnsupported',
  },
  {
    name: 'keyed-not-an-object',
    schema: 'features',
    kind: 'feature',
    row: { id: rid(A, 1), values: { type: 'Point', properties: 'a' } },
    reason: 'valueUnsupported',
  },
  {
    name: 'value-too-deep',
    schema: 'features',
    kind: 'feature',
    row: { id: rid(A, 1), values: { type: 'Point', style: { dash: nested(25) } } },
    reason: 'valueUnsupported',
  },
  {
    name: 'struct-value-too-deep',
    schema: 'features',
    kind: 'feature',
    row: { id: rid(A, 1), values: { type: 'Point', properties: { more: nested(25) } } },
    reason: 'valueUnsupported',
  },
  {
    name: 'other-key-too-deep',
    schema: 'features',
    kind: 'feature',
    row: {
      id: rid(A, 1),
      dimensions: 'xy',
      values: {
        type: 'Point',
        geometry: shape('Point', 0, [1, 2]),
        geometryKeys: { more: nested(24) },
      },
    },
    reason: 'valueUnsupported',
  },
  {
    name: 'axes-x-nan',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xyz',
      values: { shape: shape('', 1, [[NAN, 2, 3]]), shapeKeys: { axes: { z: 'height' } } },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'axes-y-nan',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xyz',
      values: { shape: shape('', 1, [[1, NAN, 3]]), shapeKeys: { axes: { z: 'height' } } },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'axes-x-infinity',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xy',
      values: { shape: shape('', 1, [[Number.POSITIVE_INFINITY, 2]]) },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'axes-z-infinity',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xyz',
      values: {
        shape: shape('', 1, [[1, 2, Number.POSITIVE_INFINITY]]),
        shapeKeys: { axes: { z: 'height' } },
      },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'axes-value-of-no-axis',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xyzm',
      values: {
        shape: shape('', 1, [
          [1, 2, 3, NAN],
          [4, 5, 6, 7],
        ]),
        shapeKeys: { axes: { z: 'height' } },
      },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'axes-value-without-the-key',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xyz',
      values: { shape: shape('', 1, [[1, 2, 3]]) },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'axes-axis-without-a-place',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xyz',
      values: { shape: shape('', 1, [[1, 2, 3]]), shapeKeys: { axes: { m: 'time' } } },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'axes-not-an-object',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xyz',
      values: { shape: shape('', 1, [[1, 2, 3]]), shapeKeys: { axes: 'xyz' } },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'axes-of-no-axis',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xy',
      values: { shape: shape('', 1, [[1, 2]]), shapeKeys: { axes: {} } },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'axes-m-infinity',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xym',
      values: {
        shape: shape('', 1, [[1, 2, Number.NEGATIVE_INFINITY]]),
        shapeKeys: { axes: { m: 'time' } },
      },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'axes-point-of-another-length',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xyz',
      values: { shape: shape('', 1, [[1, 2, 3, 4]]), shapeKeys: { axes: { z: 'height' } } },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'axes-null',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xy',
      values: { shape: shape('', 1, [[1, 2]]), shapeKeys: { axes: null } },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'axes-of-another-key',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xyz',
      values: { shape: shape('', 1, [[1, 2, 3]]), shapeKeys: { axes: { t: 'time' } } },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'axes-of-an-empty-name',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xyz',
      values: { shape: shape('', 1, [[1, 2, 3]]), shapeKeys: { axes: { z: '' } } },
    },
    reason: 'shapeUnsupported',
  },
  {
    name: 'axes-of-no-axis-and-no-point',
    schema: 'axes',
    kind: 'row',
    row: {
      id: rid(A, 1),
      dimensions: 'xy',
      values: { shape: shape('', 1, []), shapeKeys: { axes: {} } },
    },
    reason: 'shapeUnsupported',
  },
];

/** Records whose points do not fit their axes or a row, which are no row of a block of an import */
function unfitRecords(): { name: string; schema: string; record: DocumentRecord }[] {
  const of = (kind: string, n: number, shape: Value): DocumentRecord => ({
    id: rid(A, n),
    kind,
    fields: new Map(),
    shapes: new Map([
      ['shape', shapeFromValue(shape, kind === 'row' ? 'coordinates' : null, A, 1) as Shape],
    ]),
    place: { parent: null, key: 'a' },
    deleted: false,
    created: { serial: 2, writer: A, batchNumber: 1 },
    base: null,
    writes: new Map(),
    block: null,
  });
  const values: [string, Value][] = [
    [
      'axes-shorter-point',
      {
        axes: { z: 'height' },
        coordinates: [
          [1, 2, 3],
          [4, 5],
        ],
      },
    ],
    ['axes-missing-value', { axes: { z: 'height', m: 'time' }, coordinates: [[1, 2, 3]] }],
    ['axes-more-values', { coordinates: [[1, 2, 3]] }],
    ['axes-y-null', { coordinates: [[1, null]] }],
    ['axes-of-a-string', { axes: 'xyz', coordinates: [[1, 2, 3]] }],
    ['axes-of-no-axis-and-no-point', { axes: {}, coordinates: [] }],
    ['axes-null-and-no-point', { axes: null, coordinates: [[], []] }],
  ];
  const plane: [string, Value][] = [
    ['one-value', [1]],
    ['one-value-among-points', [[1, 2], [3]]],
    ['more-than-four-values', [1, 2, 3, 4, 5]],
  ];
  return [
    ...values.map(([name, value], i) => ({
      name,
      schema: 'axes',
      record: of('row', 20 + i, value),
    })),
    ...plane.map(([name, value], i) => ({
      name,
      schema: 'plane',
      record: of('item', 20 + values.length + i, value),
    })),
  ];
}

/** Records of a value nested as deep as a row of a block of an import holds, or one deeper */
function deepRecords(): { name: string; schema: string; record: DocumentRecord }[] {
  const of = (n: number, fields: [string, Value][], keys?: Value): DocumentRecord => ({
    id: rid(A, n),
    kind: 'feature',
    fields: new Map([['type', 'Point'], ...fields]),
    shapes: new Map(
      keys === undefined
        ? []
        : [
            [
              'geometry',
              shapeFromValue(
                { type: 'Point', coordinates: [1, 2], more: keys },
                'coordinates',
                A,
                1,
              ) as Shape,
            ],
          ],
    ),
    place: { parent: L1, key: 'a' },
    deleted: false,
    created: { serial: 2, writer: A, batchNumber: 1 },
    base: null,
    writes: new Map(),
    block: null,
  });
  const cases: [string, DocumentRecord][] = [
    [
      'depth',
      of(
        40,
        [
          ['p.x', nested(24)],
          ['s.x', nested(24)],
        ],
        nested(23),
      ),
    ],
    ['value-too-deep', of(41, [['s.x', nested(25)]])],
    ['struct-value-too-deep', of(42, [['p.x', nested(25)]])],
    ['other-key-too-deep', of(43, [], nested(24))],
  ];
  // A shape whose column is not one of shapes is written whole, as any value
  const outlined = (n: number, field: string, more: number): DocumentRecord => ({
    ...of(n, []),
    kind: 'outlined',
    fields: new Map(),
    shapes: new Map([
      [
        field,
        shapeFromValue({ coordinates: [1, 2], more: nested(more) }, 'coordinates', A, 1) as Shape,
      ],
    ]),
  });
  cases.push(
    ['depth-of-a-shape-as-a-value', outlined(44, 'outline', 23)],
    ['shape-as-a-value-too-deep', outlined(45, 'outline', 24)],
    ['depth-of-a-shape-in-a-struct', outlined(46, 'o.x', 23)],
    ['shape-in-a-struct-too-deep', outlined(47, 'o.x', 24)],
  );
  return cases.map(([name, record]) => ({ name, schema: 'features', record }));
}

/** A record whose only point that does not fit a row was deleted: a row of a block of an import */
function deletedUnfitRecord(): { name: string; schema: string; record: DocumentRecord } {
  const shape = shapeFromValue([[1, 2], [3], [4, 5]], null, A, 1) as Shape;
  const point = shape.root.children?.[1] as ShapeElement;
  point.deleted = true;
  point.revision = { serial: 3, writer: A, batchNumber: 2 };
  return {
    name: 'one-value-deleted',
    schema: 'plane',
    record: {
      id: rid(A, 30),
      kind: 'item',
      fields: new Map(),
      shapes: new Map([['shape', shape]]),
      place: { parent: null, key: 'a' },
      deleted: false,
      created: { serial: 2, writer: A, batchNumber: 1 },
      base: null,
      writes: new Map(),
      block: null,
    },
  };
}

/** Records made by the rules, written as rows */
function ruleRecords(): { name: string; schema: string; record: DocumentRecord }[] {
  const store = new MemoryRulesState();
  const ctx = { schema: FEATURES };
  let serial = 0;
  const apply = (writer: string, batch: number, ops: Operation[]) => {
    const r = applyBatch(
      store,
      {
        serial: ++serial,
        writer,
        batchNumber: batch,
        seen: serial - 1,
        purpose: 'edit',
        operations: ops,
      },
      ctx,
    );
    if (r.skipped) throw new Error(`skipped: ${JSON.stringify(r.skipped)}`);
  };
  apply('8SSSSSSSSSSSS', 1, [
    { type: 'create', id: L1, kind: 'layer', place: { parent: null, key: 'V' } },
  ]);
  const geometry = {
    type: 'Polygon',
    coordinates: [
      [
        [0, 0],
        [4, 0],
        [4, 3],
      ],
    ],
  };
  apply(A, 1, [
    {
      type: 'create',
      id: rid(A, 1),
      kind: 'feature',
      place: { parent: L1, key: 'a' },
      fields: { geometry, type: 'Polygon', 'p.name': 'made', 's.color': '#00f' },
    },
    {
      type: 'create',
      id: rid(A, 2),
      kind: 'feature',
      place: { parent: L1, key: 'b' },
      fields: { geometry, type: 'Polygon' },
    },
    {
      type: 'create',
      id: rid(A, 3),
      kind: 'feature',
      place: { parent: L1, key: 'c' },
      fields: { type: 'Marker', name: 'not a column' },
    },
    {
      type: 'create',
      id: rid(A, 4),
      kind: 'feature',
      place: { parent: L1, key: 'd' },
      fields: {
        type: 'Marker',
        'p.day': new CalendarDate(20000),
        'p.at': DateTime.parse('2026-10-16T09:30:00'),
        'p.osm': new BigInteger(2n ** 60n),
        'p.area': Decimal.parse('1.10'),
        'p.target': { featureId: new Reference(rid(A, 1)) },
        'p.depth': Number.NaN,
      },
    },
  ]);
  apply(B, 1, [
    { type: 'set', id: rid(A, 1), field: 'p.name', value: 'written' },
    { type: 'place', id: rid(A, 1), parent: L1, key: 'e' },
    {
      type: 'vertexMove',
      id: rid(A, 2),
      field: 'geometry',
      element: `${A}-1-2`,
      at: [5, 0],
    },
  ]);
  apply(A, 2, [
    {
      type: 'create',
      id: rid(A, 5),
      kind: 'flagged',
      place: { parent: L1, key: 'f' },
      fields: { type: 'Marker', visible: false, locked: false, 'p.n': 5 },
    },
    {
      type: 'create',
      id: rid(A, 6),
      kind: 'flagged',
      place: { parent: L1, key: 'g' },
      fields: { type: 'Marker', locked: true },
    },
    {
      type: 'create',
      id: rid(A, 7),
      kind: 'feature',
      place: { parent: L1, key: 'h' },
      fields: { geometry: { type: 'Point', coordinates: [1, 2], note: 'kept' }, type: 'Point' },
    },
    {
      type: 'create',
      id: rid(A, 8),
      kind: 'feature',
      place: { parent: L1, key: 'i' },
      fields: { geometry: { type: 7, coordinates: [1, 2] } },
    },
    {
      type: 'create',
      id: rid(A, 9),
      kind: 'flagged',
      place: { parent: L1, key: 'j' },
      fields: {
        geometry: { type: 'Point', coordinates: [1, 2], note: 'no column' },
        locked: false,
        visible: true,
      },
    },
  ]);
  apply(A, 3, [
    {
      type: 'create',
      id: rid(A, 10),
      kind: 'feature',
      place: { parent: L1, key: 'k' },
      fields: { geometry: null, type: 'Marker' },
    },
    {
      type: 'create',
      id: rid(A, 11),
      kind: 'feature',
      place: { parent: L1, key: 'l' },
      fields: { type: 'Marker', sourceKey: 'shop-0042', 'p.n': 11 },
    },
  ]);
  const of = (n: number) => store.getRecord(rid(A, n)) as DocumentRecord;
  return [
    { name: 'created-and-written', schema: 'features', record: of(1) },
    { name: 'edited-point-by-point', schema: 'features', record: of(2) },
    { name: 'field-not-a-column', schema: 'features', record: of(3) },
    { name: 'kinds-of-values', schema: 'features', record: of(4) },
    { name: 'flags', schema: 'features', record: of(5) },
    { name: 'a-flag-absent', schema: 'features', record: of(6) },
    { name: 'shape-keys', schema: 'features', record: of(7) },
    { name: 'shape-name-not-a-string', schema: 'features', record: of(8) },
    { name: 'shape-keys-without-column', schema: 'features', record: of(9) },
    { name: 'shape-null', schema: 'features', record: of(10) },
    { name: 'without-a-shape', schema: 'features', record: of(11) },
  ];
}

/** The columns of the rows of a kind in a snapshot */
function snapshotColumns(schema: Schema, kind: string): Record<string, ColumnType> {
  const out: Record<string, ColumnType> = {
    $elementDetails: 'value',
    $otherFields: 'value',
  };
  for (const [name, c] of Object.entries(schema.kinds[kind]?.columns ?? {})) {
    out[name] = c.type;
    if (c.others !== undefined) out[c.others] = 'value';
  }
  return out;
}

/** A row of a snapshot as a block writes it and reads it back */
function throughBlock(schema: Schema, rec: DocumentRecord, row: BlockRow): BlockRow {
  const block = writeBlock({
    parent: rec.place?.parent ?? '',
    stem: '',
    columns: snapshotColumns(schema, rec.kind),
    rows: [row],
  });
  return rowsOf(readBlock(block.content)[0] as Page)[0] as BlockRow;
}

/** The rows of a page, each with the dimensions of the page */
function rowsOf(page: Page): BlockRow[] {
  return readRows(page).map((row) => ({ ...row, dimensions: dimensionsOfPage(page) }));
}

/** A row of a snapshot read as the record it was written from */
function snapshotRead(schema: Schema, rec: DocumentRecord, row: BlockRow): DocumentRecord {
  return recordOfBlockRow(schema, rec.kind, row, {
    id: null,
    parent: rec.place?.parent ?? null,
    key: row.key as string,
    writer: '',
    added: { serial: 0, writer: '', batchNumber: 0 },
    block: rec.block,
  });
}

/** Records that only a row of a snapshot holds whole, as the rules made them */
function snapshotRecords(): { name: string; schema: string; record: DocumentRecord }[] {
  const store = new MemoryRulesState();
  const ctx = { schema: FEATURES };
  const axes = new MemoryRulesState();
  let serial = 0;
  const apply = (writer: string, batch: number, ops: Operation[]) => {
    const r = applyBatch(
      store,
      {
        serial: ++serial,
        writer,
        batchNumber: batch,
        seen: serial - 1,
        purpose: 'edit',
        operations: ops,
      },
      ctx,
    );
    if (r.skipped || r.operations.some((o) => o.status !== 'applied')) {
      throw new Error(`not applied: ${JSON.stringify(r)}`);
    }
  };
  apply('8SSSSSSSSSSSS', 1, [
    { type: 'create', id: L1, kind: 'layer', place: { parent: null, key: 'V' } },
  ]);
  const open = (x: number, y: number, d: number, ...more: number[]) => [
    [x, y, ...more],
    [x + d, y, ...more],
    [x + d, y + d, ...more],
  ];
  const feature = (n: number, type: string, coordinates: Value): Operation => ({
    type: 'create',
    id: rid(A, n),
    kind: 'feature',
    place: { parent: L1, key: `k${n}` },
    fields: { type, geometry: { type, coordinates } },
  });
  apply(A, 1, [
    feature(1, 'Polygon', [open(0, 0, 4)]),
    feature(2, 'Polygon', [open(0, 0, 4)]),
    feature(3, 'MultiPolygon', [[open(0, 0, 9), open(1, 1, 2)], [open(20, 0, 5)]]),
    feature(4, 'MultiPolygon', [[open(0, 0, 9)], [open(20, 0, 5)]]),
    feature(5, 'Point', [1, 2]),
    feature(6, 'Point', [3, 4]),
    feature(7, 'LineString', [
      [0, 0, 10],
      [1, 1, 11, 100],
      [2, 2],
    ]),
    feature(8, 'LineString', [
      [0, 0, 1, 2, 3],
      [1, 1, 1, 2, 3],
    ]),
    feature(9, 'MultiPolygon', [[open(0, 0, 3, 7), open(1, 1, 1, 8)]]),
  ]);
  const el = (n: number) => elementId(A, 1, n);
  const geometry = 'geometry';
  // The elements of the batch of the records: each record takes the ids from 0
  apply(B, 1, [
    { type: 'vertexDelete', id: rid(A, 1), field: geometry, element: el(2) },
    {
      type: 'vertexInsert',
      id: rid(A, 1),
      field: geometry,
      in: el(0),
      after: el(1),
      element: elementId(B, 1, 0),
      at: [2, 0],
    },
    { type: 'vertexMove', id: rid(A, 1), field: geometry, element: el(3), at: [4, 5] },
    { type: 'vertexMove', id: rid(A, 2), field: geometry, element: el(2), at: [5, 0] },
    { type: 'vertexDelete', id: rid(A, 2), field: geometry, element: el(2) },
    { type: 'vertexMove', id: rid(A, 3), field: geometry, element: el(3), at: [0.5, 0] },
    { type: 'vertexDelete', id: rid(A, 3), field: geometry, element: el(8) },
    { type: 'partDelete', id: rid(A, 3), field: geometry, element: el(5) },
    {
      type: 'partInsert',
      id: rid(A, 3),
      field: geometry,
      in: el(9),
      after: el(10),
      element: elementId(B, 1, 1),
      value: open(30, 30, 1),
    },
    { type: 'vertexMove', id: rid(A, 5), field: geometry, element: el(0), at: [1, 3] },
    { type: 'vertexMove', id: rid(A, 9), field: geometry, element: el(3), at: [0, 0.5, 7] },
    { type: 'delete', id: rid(A, 6) },
  ]);
  const of = (n: number) => cloneRecord(store.getRecord(rid(A, n)) as DocumentRecord);
  // A record whose ring a writer wrote closed: its row has the first point twice at the end
  const closedStore = new MemoryRulesState();
  applyBatch(
    closedStore,
    {
      serial: 1,
      writer: '8SSSSSSSSSSSS',
      batchNumber: 1,
      seen: 0,
      purpose: 'edit',
      operations: [{ type: 'create', id: L1, kind: 'layer', place: { parent: null, key: 'V' } }],
    },
    ctx,
  );
  applyBatch(
    closedStore,
    {
      serial: 2,
      writer: A,
      batchNumber: 1,
      seen: 1,
      purpose: 'edit',
      operations: [
        feature(9, 'Polygon', [
          [
            [0, 0],
            [6, 0],
            [6, 6],
            [0, 0],
          ],
        ]),
      ],
    },
    ctx,
  );
  const closedRing = cloneRecord(closedStore.getRecord(rid(A, 9)) as DocumentRecord);
  const targets = (r: DocumentRecord) => {
    (r.shapes.get(geometry) as Shape).named = new Map([
      [namedKey('example', 'a'), { serial: 40, writer: B, batchNumber: 8 }],
      [namedKey('example', 'b'), { serial: 41, writer: A, batchNumber: 9 }],
      [namedKey('example', 'c'), { serial: 42, writer: B, batchNumber: 10 }],
    ]);
    return r;
  };
  // The elements of another write than the cell of the field and what made the row
  const otherCell = of(4);
  otherCell.writes.set(geometry, { serial: 30, writer: B, batchNumber: 7 });
  const notBoolean = cloneRecord(ruleRecordOf('flags'));
  notBoolean.fields.set('visible', 'yes');
  notBoolean.fields.delete('locked');
  const notPlaced = of(4);
  notPlaced.place = null;
  axes.putRecord(rid(A, 10), {
    ...of(5),
    id: rid(A, 10),
    kind: 'row',
    place: { parent: null, key: 'a' },
    fields: new Map(),
    shapes: new Map([
      [
        'shape',
        shapeFromValue(
          {
            axes: { z: 'height', m: 'time' },
            coordinates: [
              [1, 2, null, 4],
              [3, 4, 5, null],
            ],
          },
          'coordinates',
          A,
          1,
        ) as Shape,
      ],
    ]),
    writes: new Map(),
  });
  axes.putRecord(rid(A, 11), {
    ...(axes.getRecord(rid(A, 10)) as DocumentRecord),
    id: rid(A, 11),
    shapes: new Map([
      [
        'shape',
        shapeFromValue(
          { axes: { z: 'height' }, coordinates: [1, 2, 3] },
          'coordinates',
          A,
          1,
        ) as Shape,
      ],
    ]),
  });
  return [
    { name: 'tombstone-and-added', schema: 'features', record: of(1) },
    { name: 'tombstone-with-revisions', schema: 'features', record: of(2) },
    { name: 'multi-polygon-edited', schema: 'features', record: targets(of(3)) },
    { name: 'multi-polygon-whole', schema: 'features', record: of(4) },
    { name: 'closed-ring', schema: 'features', record: closedRing },
    { name: 'point-root', schema: 'features', record: targets(of(5)) },
    { name: 'point-root-deleted-record', schema: 'features', record: of(6) },
    { name: 'z-and-m', schema: 'features', record: of(7) },
    { name: 'five-values', schema: 'features', record: of(8) },
    { name: 'z-and-m-of-parts', schema: 'features', record: of(9) },
    { name: 'elements-of-another-write', schema: 'features', record: otherCell },
    { name: 'flag-not-a-boolean', schema: 'features', record: notBoolean },
    { name: 'not-placed', schema: 'features', record: notPlaced },
    {
      name: 'axes-without-a-value',
      schema: 'axes',
      record: axes.getRecord(rid(A, 10)) as DocumentRecord,
    },
    {
      name: 'axes-of-a-point',
      schema: 'axes',
      record: axes.getRecord(rid(A, 11)) as DocumentRecord,
    },
    {
      name: 'opaque-id',
      schema: 'features',
      record: { ...of(4), id: 'an-opaque-id' },
    },
    {
      name: 'kind-without-columns',
      schema: 'features',
      record: store.getRecord(L1) as DocumentRecord,
    },
  ];
}

function ruleRecordOf(name: string): DocumentRecord {
  return (ruleRecords().find((r) => r.name === name) as { record: DocumentRecord }).record;
}

/** A record of a shape of a field of axes with a deleted point that has no value of an axis */
function editedAxesRecord(): { name: string; schema: string; record: DocumentRecord } {
  const store = new MemoryRulesState();
  const id = rid(A, 1);
  const element = elementId(A, 1, 1);
  const operations: Operation[][] = [
    [
      {
        type: 'create',
        id,
        kind: 'row',
        place: { parent: null, key: 'a' },
        fields: {
          shape: {
            axes: { m: 'time' },
            coordinates: [
              [1, 2, 10],
              [4, 5, null],
              [6, 7, null],
            ],
          },
        },
      },
    ],
    [{ type: 'vertexDelete', id, field: 'shape', element }],
  ];
  operations.forEach((ops, i) => {
    const r = applyBatch(
      store,
      { serial: i + 1, writer: A, batchNumber: i + 1, seen: i, purpose: 'edit', operations: ops },
      { schema: AXES },
    );
    if (r.skipped) throw new Error(`skipped: ${JSON.stringify(r.skipped)}`);
  });
  return { name: 'axes-edited', schema: 'axes', record: store.getRecord(id) as DocumentRecord };
}

/** Every record the vectors give a row of a snapshot of */
function snapshotCases(): { name: string; schema: string; record: DocumentRecord }[] {
  return [...ruleRecords(), ...snapshotRecords(), ...unfitRecords(), editedAxesRecord()];
}

function reasonOf(f: () => unknown): string | null {
  try {
    f();
    return null;
  } catch (e) {
    if (e instanceof TsuzuriError && e.code === 'blockRow') return e.details?.reason ?? null;
    throw e;
  }
}

// === The blocks of an import ===

interface ImportCase {
  readonly name: string;
  readonly schema: string;
  readonly kind: string;
  readonly records: Record<string, Value>[];
  readonly sizes: Required<ImportBlockOptions>;
}

/** An open ring of a polygon of a record (a row closes it) */
const openRing = (x: number, y: number, d: number) => ring(x, y, d).slice(0, -1);

const FEATURE_RECORDS = [
  {
    type: 'Polygon',
    geometry: { type: 'Polygon', coordinates: [openRing(0, 0, 10)] },
    's.color': '#ff0000',
    'p.name': 'a',
    sourceKey: 'k-0',
  },
  { type: 'Point', geometry: { type: 'Point', coordinates: [1, 2] }, sourceKey: 'k-1' },
  {
    type: 'LineString',
    geometry: {
      type: 'LineString',
      coordinates: [
        [0, 0, 1],
        [1, 1],
      ],
    },
    sourceKey: 'k-2',
  },
  { type: 'Marker', sourceKey: 'k-3', 'p.n': 3 },
  {
    type: 'MultiPolygon',
    geometry: { type: 'MultiPolygon', coordinates: [[openRing(5, 5, 1)], [openRing(8, 8, 1)]] },
    sourceKey: 'k-4',
  },
  { type: 'Point', geometry: { type: 'Point', coordinates: [3, 4, 5, 6] }, sourceKey: 'k-5' },
  {
    type: 'Point',
    geometry: { type: 'Point', coordinates: [7, 8] },
    'p.label': '終わり',
    sourceKey: 'k-6',
  },
] as Record<string, Value>[];

const AXES_RECORDS: Record<string, Value>[] = [
  {
    shape: {
      axes: { z: 'height' },
      coordinates: [
        [1, 2, 3],
        [4, 5, null],
      ],
    },
  },
  {
    shape: {
      axes: { m: 'time' },
      coordinates: [
        [1, 2, 10],
        [4, 5, null],
      ],
    },
  },
  {
    shape: {
      coordinates: [
        [1, 2],
        [4, 5],
      ],
    },
  },
  {
    shape: {
      axes: { z: 'height', m: 'time' },
      coordinates: [
        [1, 2, null, 10],
        [4, 5, 6, null],
      ],
    },
  },
];

const TABANE_SIZES = { targetRows: 1000, targetVertices: 40000, targetBytes: 4194304 };

const IMPORTS: ImportCase[] = [
  {
    // Pages of 2 rows; the third page does not fit after the second, and the fourth fits after
    // the third, written there as the second page of its block
    name: 'pages-into-blocks',
    schema: 'features',
    kind: 'feature',
    records: FEATURE_RECORDS,
    sizes: { targetRows: 2, targetVertices: 40000, targetBytes: 350 },
  },
  {
    name: 'a-page-larger-than-a-block',
    schema: 'features',
    kind: 'feature',
    records: FEATURE_RECORDS,
    sizes: { targetRows: 2, targetVertices: 40000, targetBytes: 1 },
  },
  {
    name: 'one-block',
    schema: 'features',
    kind: 'feature',
    records: FEATURE_RECORDS,
    sizes: TABANE_SIZES,
  },
  {
    // The points of a page are its most: a page closes before the row that would pass them, and
    // a row of more is a page of its own
    name: 'points-of-a-page',
    schema: 'features',
    kind: 'feature',
    records: FEATURE_RECORDS,
    sizes: { targetRows: 1000, targetVertices: 6, targetBytes: 4194304 },
  },
  {
    // The rows of z, of m, of neither and of both are in one page of `xyzm`
    name: 'axes-of-a-page',
    schema: 'axes',
    kind: 'row',
    records: AXES_RECORDS,
    sizes: TABANE_SIZES,
  },
  {
    // A page of each row is of the axes of the row alone
    name: 'axes-of-a-row',
    schema: 'axes',
    kind: 'row',
    records: AXES_RECORDS,
    sizes: { ...TABANE_SIZES, targetRows: 1 },
  },
];

/** The blocks of a case of an import: the number of the rows of each and its name */
function importBlocksOf(c: {
  schema: string;
  kind: string;
  records: Record<string, Value>[];
  sizes: ImportBlockOptions;
}): { rows: number; name: string }[] {
  return writeImportBlocks(SCHEMAS[c.schema] as Schema, c.kind, c.records, c.sizes).map((b) => ({
    rows: b.count,
    name: b.name,
  }));
}

function vector(): Record<string, unknown> {
  const reads = READS.map((c) => {
    const schema = SCHEMAS[c.schema];
    const rec = recordOfBlockRow(schema, c.kind, c.row, c.rowPlace);
    return {
      name: c.name,
      schema: c.schema,
      kind: c.kind,
      rowPlace: {
        ...c.rowPlace,
        added: [c.rowPlace.added.serial, c.rowPlace.added.writer, c.rowPlace.added.batchNumber],
      },
      row: rowJson(c.row),
      fields: valueToJSON(blockRowFields(schema, c.kind, c.row)),
      record: valueToJSON(recordSummary(rec) as unknown as Value),
    };
  });
  const records = [
    ...READS.map((c) => ({
      name: c.name,
      schema: c.schema,
      record: recordOfBlockRow(SCHEMAS[c.schema], c.kind, c.row, c.rowPlace),
    })),
    ...ruleRecords(),
    ...unfitRecords(),
    ...deepRecords(),
    deletedUnfitRecord(),
  ];
  const writes = records.map(({ name, schema, record }) => {
    const reason = reasonOf(() => blockRowOfRecord(SCHEMAS[schema], record));
    return {
      name,
      schema,
      record: valueToJSON(recordSummary(record) as unknown as Value),
      ...(reason === null
        ? { row: rowJson(blockRowOfRecord(SCHEMAS[schema], record)) }
        : { error: reason }),
    };
  });
  return {
    protocol: PROTOCOL,
    description:
      'Rows of blocks read as records of a kind, records written as rows, and what each refuses (schema.md, "Blocks")',
    read: reads,
    refused: REFUSED_READS.map((c) => ({ ...c, row: rowJson(c.row) })),
    write: writes,
    snapshot: snapshotCases().map(({ name, schema, record }) => {
      const reason = reasonOf(() => snapshotRow(SCHEMAS[schema], record));
      return {
        name,
        schema,
        record: valueToJSON(recordSummary(record) as unknown as Value),
        ...(reason === null
          ? { row: rowJson(snapshotRow(SCHEMAS[schema], record)) }
          : { error: reason }),
      };
    }),
    importBlocks: IMPORTS.map((c) => ({
      name: c.name,
      schema: c.schema,
      kind: c.kind,
      records: c.records.map((r) => valueToJSON(r)),
      sizes: c.sizes,
      blocks: importBlocksOf(c),
    })),
  };
}

describe('the rows of blocks', () => {
  it('read as the records the rules make when they attach the block', () => {
    for (const c of READS.filter((x) => x.rowPlace.block !== null && !x.row.created)) {
      const schema = SCHEMAS[c.schema];
      const store = new MemoryRulesState();
      const ctx = {
        schema,
        blocks: { getRows: () => blockRowsOf([blockRowFields(schema, c.kind, c.row)]) },
      };
      applyBatch(
        store,
        {
          serial: 1,
          writer: '8SSSSSSSSSSSS',
          batchNumber: 1,
          seen: 0,
          purpose: 'setup',
          operations:
            c.rowPlace.parent === null
              ? []
              : [{ type: 'create', id: L1, kind: 'layer', place: { parent: null, key: 'V' } }],
        },
        ctx,
      );
      const r = applyBatch(
        store,
        {
          serial: 2,
          writer: A,
          batchNumber: 3,
          seen: 1,
          purpose: 'import',
          operations: [
            {
              type: 'attach',
              block: BLOCK,
              kind: c.kind,
              writer: A,
              first: (parseRecordId(c.rowPlace.id as string) as { number: number }).number,
              count: 1,
              parent: c.rowPlace.parent,
              key: c.rowPlace.key.slice(0, -2),
            },
          ],
        },
        ctx,
      );
      expect(r.skipped).toBeUndefined();
      const id = c.rowPlace.id as string;
      const made = store.getRecord(id) as DocumentRecord;
      const read = recordOfBlockRow(schema, c.kind, c.row, {
        ...c.rowPlace,
        key: rowKey(c.rowPlace.key.slice(0, -2), 0),
        block: id,
        added: { serial: 2, writer: A, batchNumber: 3 },
      });
      expect(recordSummary(read)).toEqual(recordSummary(made));
    }
  });

  it('put by a batch that creates their layer read as when the layer came before', () => {
    // The batch holds a record before the attach (its layer): the rows read the same as when it
    // holds none, with the writes of the same batch to two of them (a row edited, a row deleted)
    const template = (READS[0] as ReadCase).row.values;
    const ids = [rid(A, 11), rid(A, 12), rid(A, 13)];
    const rows = blockRowsOf(
      ids.map((id) => blockRowFields(FEATURES, 'feature', { id, values: template })),
    );
    const ctx = { schema: FEATURES, blocks: { getRows: () => rows } };
    // A record is created under an id of the writer of its batch
    const parent = rid(A, 1);
    const layer = (id: string, key: string): Operation => ({
      type: 'create',
      id,
      kind: 'layer',
      place: { parent: null, key },
    });
    const writes: Operation[] = [
      {
        type: 'attach',
        block: BLOCK,
        kind: 'feature',
        writer: A,
        first: 11,
        count: 3,
        parent,
        key: 'V',
      },
      { type: 'set', id: ids[1] as string, field: 'style', value: { color: '#00ff00' } },
      { type: 'delete', id: ids[2] as string },
    ];
    const batch = (serial: number, operations: Operation[]) => ({
      serial,
      writer: A,
      batchNumber: serial + 2,
      seen: serial - 1,
      purpose: 'import',
      operations,
    });
    const rowsOfState = (store: MemoryRulesState) =>
      summarize(store).records.filter((r) => ids.includes(r.id));
    // The layer by a batch of its own, then the rows
    const apart = new MemoryRulesState();
    expect(applyBatch(apart, batch(1, [layer(parent, 'V')]), ctx).skipped).toBeUndefined();
    expect(applyBatch(apart, batch(2, writes), ctx).skipped).toBeUndefined();
    // Another layer first, then the layer and the rows by one batch
    const together = new MemoryRulesState();
    expect(applyBatch(together, batch(1, [layer(rid(A, 2), 'U')]), ctx).skipped).toBeUndefined();
    const r = applyBatch(together, batch(2, [layer(parent, 'V'), ...writes]), ctx);
    expect(r.skipped).toBeUndefined();
    expect(rowsOfState(together)).toEqual(rowsOfState(apart));
    expect(rowsOfState(together)).toHaveLength(3);
    expect(together.getRecord(ids[1] as string)?.fields.get('style')).toEqual({ color: '#00ff00' });
    expect(together.getRecord(ids[2] as string)?.deleted).toBe(true);
  });

  it('keep the lists the block closes open in a record and closed in a row, and no other', () => {
    const c = READS[0];
    const rec = recordOfBlockRow(FEATURES, c.kind, c.row, c.rowPlace);
    const g = recordSummary(rec).fields.geometry as { coordinates: number[][][] };
    expect(g.coordinates[0]).toEqual([
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ]);
    expect(blockRowOfRecord(FEATURES, rec).values?.geometry).toEqual(c.row.values?.geometry);
    const plane = READS.find((x) => x.name === 'plane-list') as ReadCase;
    const kept = recordSummary(recordOfBlockRow(PLANE, plane.kind, plane.row, plane.rowPlace));
    const given = plane.row.values?.shape as { points: unknown } | undefined;
    expect(kept.fields.shape).toEqual(given?.points);
  });

  it('write the values of records only, which read back as the same values', () => {
    for (const { schema, record } of [
      ...READS.map((c) => ({
        schema: c.schema,
        record: recordOfBlockRow(SCHEMAS[c.schema], c.kind, c.row, c.rowPlace),
      })),
      ...ruleRecords(),
    ]) {
      const s = SCHEMAS[schema];
      if (reasonOf(() => blockRowOfRecord(s, record)) !== null) continue;
      // A row of an import holds the neutral id of its place in the block and the values only:
      // not what made the record, its tombstone or its revisions
      const row = blockRowOfRecord(s, record);
      // A row of a shape has its dimensions too
      const shaped = record.shapes.size > 0 ? ['dimensions'] : [];
      expect(Object.keys(row).sort()).toEqual([...shaped, 'id', 'values']);
      expect(row.id).toBe(rid(NEUTRAL, 1));
      // Read back as a row of an attach, the record has the id the attach gives it
      const back = recordOfBlockRow(s, record.kind, row, {
        id: record.id,
        parent: record.place?.parent ?? null,
        key: record.place?.key ?? '',
        writer: A,
        added: { serial: 999, writer: A, batchNumber: 999 },
        block: record.block,
      });
      const { fields, kind } = recordSummary(back);
      expect({ fields, kind }).toEqual({ fields: recordSummary(record).fields, kind: record.kind });
      expect(back.id).toBe(record.id);
      expect(back.created).toEqual({ serial: 999, writer: A, batchNumber: 999 });
      expect(back.deleted).toBe(false);
      expect(back.writes.size).toBe(0);
    }
  });

  it('of a field of axes read back from one page as they were written, each of its own axes', () => {
    for (const sizes of [TABANE_SIZES, { ...TABANE_SIZES, targetRows: 1 }]) {
      const pages = writeImportBlocks(AXES, 'row', AXES_RECORDS, sizes).flatMap((b) =>
        readBlock(b.block.content),
      );
      expect(pages.map(dimensionsOfPage)).toEqual(
        sizes.targetRows === 1 ? ['xyz', 'xym', 'xy', 'xyzm'] : ['xyzm'],
      );
      const rows = pages.flatMap(rowsOf);
      expect(rows.map((row) => blockRowFields(AXES, 'row', row))).toEqual(AXES_RECORDS);
    }
  });

  it('of a field of axes without dimensions are of x and y', () => {
    const row = (points: unknown): BlockRow => ({
      id: rid(A, 1),
      values: { shape: shape('', 1, points) },
    });
    expect(blockRowFields(AXES, 'row', row([[1, 2]]))).toEqual({
      shape: { coordinates: [[1, 2]] },
    });
    expect(reasonOf(() => blockRowFields(AXES, 'row', row([[1, 2, NAN]])))).toBe(
      'shapeUnsupported',
    );
  });

  it('write a record without the shape field as a row of no shape, and read it back so', () => {
    const rec = ruleRecordOf('without-a-shape');
    const row = blockRowOfRecord(FEATURES, rec);
    expect(row.values).toEqual({
      properties: { n: 11 },
      sourceKey: 'shop-0042',
      style: {},
      type: 'Marker',
    });
    const back = recordOfBlockRow(FEATURES, 'feature', row, at(0));
    expect(back.shapes.size).toBe(0);
    expect(back.fields.has('geometry')).toBe(false);
    expect(back.fields.get('sourceKey')).toBe('shop-0042');
  });

  it('refuse what a row cannot hold', () => {
    const reasons = Object.fromEntries(
      ruleRecords().map((r) => [
        r.name,
        reasonOf(() => blockRowOfRecord(SCHEMAS[r.schema], r.record)),
      ]),
    );
    expect(reasons).toEqual({
      'created-and-written': null,
      'edited-point-by-point': null,
      'field-not-a-column': 'fieldOutsideColumns',
      'kinds-of-values': null,
      flags: null,
      'a-flag-absent': 'flagInvalid',
      'shape-keys': null,
      'shape-name-not-a-string': 'shapeUnsupported',
      'shape-keys-without-column': 'shapeUnsupported',
      'shape-null': 'shapeUnsupported',
      'without-a-shape': null,
    });
    for (const c of unfitRecords()) {
      expect(
        reasonOf(() => blockRowOfRecord(SCHEMAS[c.schema], c.record)),
        c.name,
      ).toBe('shapeUnsupported');
    }
    for (const c of deepRecords()) {
      expect(
        reasonOf(() => blockRowOfRecord(SCHEMAS[c.schema], c.record)),
        c.name,
      ).toBe(c.name.startsWith('depth') ? null : 'valueUnsupported');
    }
    for (const c of REFUSED_READS) {
      expect(reasonOf(() => recordOfBlockRow(SCHEMAS[c.schema], c.kind, c.row, at(0)))).toBe(
        c.reason,
      );
    }
  });

  it('of a snapshot read back as the same records, through a block', () => {
    let details = 0;
    let others = 0;
    for (const { name, schema, record } of snapshotCases()) {
      const s = SCHEMAS[schema];
      if (reasonOf(() => snapshotRow(s, record)) !== null) continue;
      const row = snapshotRow(s, record);
      if (row.values?.$elementDetails !== undefined) details++;
      if (row.values?.$otherFields !== undefined) others++;
      expect(recordSummary(snapshotRead(s, record, row)), name).toEqual(recordSummary(record));
      const read = throughBlock(s, record, row);
      expect(recordSummary(snapshotRead(s, record, read)), name).toEqual(recordSummary(record));
    }
    expect(details).toBeGreaterThan(4);
    expect(others).toBeGreaterThan(4);
  });

  it('of a snapshot are refused only for a record that cannot be a row', () => {
    const reasons = Object.fromEntries(
      snapshotCases()
        .map((r) => [r.name, reasonOf(() => snapshotRow(SCHEMAS[r.schema], r.record))])
        .filter(([, reason]) => reason !== null),
    );
    expect(reasons).toEqual({
      'not-placed': 'placeMissing',
      'kind-without-columns': 'columnsMissing',
    });
  });

  it('refuse a declaration of columns that is not one', () => {
    const kind = (fields: Record<string, unknown>, columns: unknown) =>
      ({
        name: 'example.bad',
        version: '1.0',
        kinds: { item: { parents: ['$root'], fields, columns } },
      }) as unknown as Schema;
    const shapeField = { type: 'object', merge: 'shape', points: 'at' };
    const bad = [
      kind({ s: shapeField }, { s: { type: 'shape', field: 's', prefix: 'x.' } }),
      kind({ s: shapeField }, { s: { type: 'shape', field: 's', closedDepth: { L: 4 } } }),
      kind(
        { s: { type: 'array', merge: 'shape' } },
        { s: { type: 'shape', field: 's', name: 'n' } },
      ),
      kind({ s: shapeField }, { s: { type: 'shape', field: 's', name: 'at' } }),
      kind(
        { s: shapeField },
        { s: { type: 'shape', field: 's', others: 'f' }, f: { type: 'struct', prefix: 'p.' } },
      ),
      kind(
        { s: shapeField, t: shapeField },
        { s: { type: 'shape', field: 's' }, t: { type: 'shape', field: 't' } },
      ),
      kind({ v: { type: 'string' } }, { v: { type: 'flag', field: 'v' } }),
      kind({ n: { type: 'boolean', merge: 'text' } }, { n: { type: 'flag', field: 'n' } }),
      kind({ n: {} }, { a: { type: 'value', field: 'n' }, b: { type: 'value', field: 'n' } }),
      kind({}, { a: { type: 'struct', prefix: 'p.' }, b: { type: 'value', prefix: 'p.x' } }),
      kind(
        { 'p.n': {} },
        { a: { type: 'struct', prefix: 'p.' }, b: { type: 'value', field: 'p.n' } },
      ),
      kind({}, { a: { type: 'table', prefix: 'p.' } }),
    ];
    for (const b of bad) expect(() => checkSchema(b)).toThrow(TsuzuriError);
    expect(() =>
      checkSchema({ ...kind({}, { a: { type: 'struct', prefix: 'p.' } }), coordinateSystem: '' }),
    ).toThrow(TsuzuriError);
    expect(checkSchema(kind({}, { a: { type: 'struct', prefix: 'p.' } }))).toBeTruthy();
    // A field merged as text is in a value or a struct column, as its string written whole
    const text = { type: 'string', merge: 'text' };
    expect(checkSchema(kind({ n: text }, { n: { type: 'value', field: 'n' } }))).toBeTruthy();
    expect(
      checkSchema({
        ...kind({}, { p: { type: 'struct', prefix: 'p.' } }),
        kinds: {
          item: {
            parents: ['$root'],
            prefixes: { 'p.': text },
            columns: { p: { type: 'struct', prefix: 'p.' } },
          },
        },
      } as unknown as Schema),
    ).toBeTruthy();
  });

  it('hold a text written whole in a value or a struct column, and read it back', () => {
    const schema = checkSchema({
      name: 'example.texts',
      version: '1.0',
      kinds: {
        note: {
          parents: ['$root'],
          bulk: true,
          fields: { title: { type: 'string', merge: 'text' } },
          prefixes: { 'p.': { merge: 'text' } },
          columns: {
            title: { type: 'value', field: 'title' },
            p: { type: 'struct', prefix: 'p.' },
          },
        },
      },
    } as Schema);
    const store = new MemoryRulesState();
    const r = applyBatch(
      store,
      {
        serial: 1,
        writer: A,
        batchNumber: 1,
        seen: 0,
        purpose: 'edit',
        operations: [
          {
            type: 'create',
            id: rid(A, 1),
            kind: 'note',
            place: { parent: null, key: 'V' },
            fields: { title: '文字', 'p.memo': 'two' },
          },
        ],
      },
      { schema },
    );
    expect(r.operations).toEqual([{ status: 'applied' }]);
    const rec = store.getRecord(rid(A, 1)) as DocumentRecord;
    const row = blockRowOfRecord(schema, rec);
    expect(row.values).toEqual({ p: { memo: 'two' }, title: '文字' });
    const snapshot = snapshotRow(schema, rec);
    expect(recordSummary(snapshotRead(schema, rec, snapshot))).toEqual(recordSummary(rec));
  });

  it('of a shape have their dimensions in every vector, and points of that many values', () => {
    const rowsIn = (v: unknown): BlockRow[] => {
      if (v === null || typeof v !== 'object') return [];
      if (!Array.isArray(v) && 'values' in v) return [v as BlockRow];
      return Object.values(v).flatMap(rowsIn);
    };
    const pointsOf = (v: unknown, depth: number): unknown[] =>
      depth === 0 ? [v] : Array.isArray(v) ? v.flatMap((x) => pointsOf(x, depth - 1)) : [v];
    // Cases of rows refused for what their points are
    const wrong = new Set(['points-not-of-the-depth', 'axes-point-of-another-length']);
    let count = 0;
    for (const file of ['block-rows.json', 'shared-rows.json']) {
      const v = JSON.parse(readFileSync(`${BASE_VECTORS}${file}`, 'utf8'));
      const cases = [v.read, v.refused, v.write, v.snapshot, v.open].flatMap((x) => x ?? []);
      for (const c of cases) {
        for (const row of rowsIn([c.row, c.importBlocks, c.snapshotBlocks])) {
          for (const x of Object.values(row.values ?? {})) {
            if (x === null || typeof x !== 'object' || !('points' in x) || !('depth' in x))
              continue;
            count++;
            expect(row.dimensions, c.name).toBeDefined();
            if (wrong.has(c.name)) continue;
            for (const p of pointsOf(x.points, x.depth as number)) {
              expect(p, c.name).toHaveLength((row.dimensions as string).length);
            }
          }
        }
      }
    }
    expect(count).toBeGreaterThan(100);
  });

  it('are the vectors', () => {
    const text = `${prettyJson(vector())}\n`;
    expect(JSON.parse(readFileSync(FILE, 'utf8'))).toEqual(JSON.parse(text));
  });

  it('read back from the vectors', () => {
    // The cases as JSON reads them
    const v: ReturnType<typeof JSON.parse> = JSON.parse(readFileSync(FILE, 'utf8'));
    for (const c of v.read) {
      const schema = SCHEMAS[c.schema];
      const row = rowFromJson(valueFromJSON(c.row)) as BlockRow;
      const place = {
        ...c.rowPlace,
        added: {
          serial: c.rowPlace.added[0],
          writer: c.rowPlace.added[1],
          batchNumber: c.rowPlace.added[2],
        },
      };
      expect(
        valueToJSON(
          recordSummary(recordOfBlockRow(schema, c.kind, row, place)) as unknown as Value,
        ),
      ).toEqual(c.record);
    }
    for (const c of v.write) {
      const schema = SCHEMAS[c.schema];
      const rec = recordOf(valueFromJSON(c.record) as unknown as RecordSummary, schema);
      if (c.error) expect(reasonOf(() => blockRowOfRecord(schema, rec))).toBe(c.error);
      else expect(rowJson(blockRowOfRecord(schema, rec))).toEqual(c.row);
    }
    for (const c of v.snapshot) {
      const schema = SCHEMAS[c.schema];
      const rec = recordOf(valueFromJSON(c.record) as unknown as RecordSummary, schema);
      if (c.error) {
        expect(reasonOf(() => snapshotRow(schema, rec))).toBe(c.error);
        continue;
      }
      const row = rowFromJson(c.row) as BlockRow;
      expect(rowJson(snapshotRow(schema, rec)), c.name).toEqual(c.row);
      expect(recordSummary(snapshotRead(schema, rec, row)), c.name).toEqual(recordSummary(rec));
    }
    for (const c of v.importBlocks) {
      const records = c.records.map((r: unknown) => valueFromJSON(r as never));
      expect(importBlocksOf({ ...c, records }), c.name).toEqual(c.blocks);
    }
  });
});
