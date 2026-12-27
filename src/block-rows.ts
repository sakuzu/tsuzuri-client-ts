// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rows of blocks as records, and records as rows of blocks (the schema, section 1.5)
 *
 * A row of a block of the Tabane format holds an id and a place, and, in a block of a snapshot,
 * whether it is deleted, what made it and the revisions of its cells; every row holds values in
 * columns of a name and a kind (`shape`, `flag`, `value`, `struct`). The columns of a kind
 * (`KindSchema.columns`) say which fields of a record each holds; the place, what made a record and
 * its last writes are the same for every kind. The rows are taken as the reader of the format gives
 * them ({@link BlockRow}).
 *
 * - The points of a row are of the dimensions of its page ({@link BlockRow}). For a field of `axes`,
 *   a point of the record has x, y and the value of each axis its value names, at the place of that
 *   axis in the dimensions, a NaN there being null; a NaN at another place is left out
 * - For a field without `axes`, a point of a row may end with NaN (the values of dimensions the block
 *   has and the point does not): they are left out of the point
 * - A list the column says is closed (`closedDepth`, by the name of its shape and its depth) is
 *   open in a record and closed in a row: such a list of a row whose last point is its first loses it, and
 *   every such list written gets its first point again. Nothing else of a shape is opened or
 *   closed
 * - The elements of the shape of a row have the ids of the write that made the field whole: the
 *   cell `$elements` (written when the elements were made by another write than the row and the
 *   cell of the field, as the rows an attach made: the writer of the attach and the batch 0), else
 *   the revision of the cell of the field, else what made the row, else the writer of the attach
 *   and the batch 0 (the protocol, section 3.3)
 *
 * A row of a block of an import holds the values of its record only, with a neutral id and place
 * that no reader uses ({@link blockRowOfRecord}, `writeImportBlocks`): its attach gives its
 * record its id and place. A row of a snapshot holds a record whole (the protocol, section
 * 13.1). So its columns hold the values a reader sees, as those of any row, and
 * what they do not hold is in two columns and in cells only a row of a snapshot has:
 *
 * - The column `$elementDetails` holds, for a shape that is not as one whole write made it, the
 *   ids of its elements in the order of the walk, tombstones included, what made those added
 *   since, the elements a reader does not see and their last writes. The cells `$element.<k>` hold
 *   the last writes of the elements a reader sees: `k` is the place in the walk
 * - The column `$otherFields` holds what no column of the row holds of its record
 * - The cells an extension names hold the revisions by names it adds to the shape of the row
 *   (the protocol, section 22)
 *
 * A record of a kind with columns that is placed and has an id of a writer is a row:
 * {@link snapshotRow} refuses no such record, and {@link recordOfBlockRow} gives it back with the
 * same summary.
 */

import {
  type ColumnType,
  type CoordinateDimensions,
  isValue,
  type Page,
  type Row,
  type Revision as TabaneRevision,
  type Shape as TabaneShape,
  type Value,
  type ValueObject,
} from '@sakuzu/tabane';
import { axesCount, dimensionsOfAxes, pointsFit } from './axes.js';
import type { Place } from './batch.js';
import { TsuzuriError } from './errors.js';
import { elementId, parseElementId, recordId } from './ids.js';
import type { ColumnSelection } from './row-block-reader.js';
import {
  type BlockColumn,
  type BlockColumns,
  extensionsOf,
  type FieldSchema,
  fieldSchemaOf,
  type KindSchema,
  MAX_FIELD_DEPTH,
  nestsWithin,
  type Schema,
} from './schema.js';
import {
  deletedAncestor,
  isFinitePoint,
  isPoint,
  namedKey,
  namedOfKey,
  type Revision,
  type Shape,
  type ShapeElement,
  shapeFromValue,
  shapeValue,
  walk,
} from './shape.js';
import { loadShape, type RevisionTuple, type ShapeSummary, shapeSummary } from './shape-summary.js';
import type { DocumentRecord } from './store.js';
import { compareUtf8, getOwn, setOwn } from './util.js';

/**
 * A row of a block, as the reader of the Tabane format gives it: its id, whether it is deleted,
 * what made it, the revisions of its cells, and its values by the names of their columns (a
 * shape `{name, depth, points}`, `true` for a flag the row has, a value, an object)
 *
 * Its `dimensions` are those its points are given in: for a row read from a page, those of the page
 * ({@link dimensionsOfPage}), which the reader of the format does not put in its rows. A row of a
 * field of `axes` is read by them, and one without them is of `xy`; a field without `axes` does not
 * read them
 */
export type BlockRow = Row;

/** Where a row is, and what added it */
export interface BlockRowPlace {
  /**
   * The id its attach gives the record of a row of a block of an import (the writer of the attach,
   * numbered `first` plus the number of the row): such a row holds a neutral id no reader uses.
   * Null for a row of a snapshot, which holds the id of its record (a row that says what made it)
   */
  readonly id: string | null;
  /** The parent of the rows (null for the root) */
  readonly parent: string | null;
  /** The key of the row (the key of its attach and the suffix of its number) */
  readonly key: string;
  /** The writer of the attach of the row, of the ids of the elements of a row of an import */
  readonly writer: string;
  /** What added the row (its attach), what made a row that says nothing of it */
  readonly added: Revision;
  /** The name of the attach the record is a row of (null for none) */
  readonly block: string | null;
}

/** Why a record cannot be a row of a block, or a row a record */
export type BlockRowReason =
  /** The kind has no columns of a block */
  | 'columnsMissing'
  /** For a row of a snapshot: the record is not placed */
  | 'placeMissing'
  /** A field of the record is none of the columns */
  | 'fieldOutsideColumns'
  /** The row holds a value in a column the block does not name */
  | 'columnOutsideFields'
  /**
   * The shape field is null, or the record holds it and it is not points nested 0 to 3 deep of
   * one depth, its name is not a string, it has keys no column holds, or a shape of a row is not
   * one. A record without the field is a row of no value in the shape column, and back
   */
  | 'shapeUnsupported'
  /** A flag field is absent or not a boolean */
  | 'flagInvalid'
  /** A value of the row is not a value of the protocol, or not one of its column */
  | 'valueUnsupported'
  /**
   * For a row of a snapshot: a field merged as text was changed character by character since it
   * was written whole. It keeps the table of its characters, which no column holds, nor a row of a
   * snapshot (a snapshot holds such a record in `inlineBulkRecords`); a row of a block of an
   * import holds its string as a reader sees it
   */
  | 'textEdited'
  /** A revision of a cell of the row is not a write, or names no target */
  | 'revisionInvalid';

function cannot(reason: BlockRowReason, message: string): TsuzuriError {
  return new TsuzuriError('blockRow', message, { reason });
}

/** The reserved names of the cells of a row: a target of a record, or the replace since */
const PLACE = '$place';
const DELETED = '$deleted';
const BASE = '$base';
const ELEMENTS = '$elements';

/** The cells and the columns only a row of a snapshot holds */
const ELEMENT_PREFIX = '$element.';
const DETAILS = '$elementDetails';
const OTHER = '$otherFields';

/** Whether a cell is one only a row of a snapshot holds: of an element, or of an extension */
function isSnapshotCell(schema: Schema, name: string): boolean {
  if (name.startsWith(ELEMENT_PREFIX)) return true;
  if (!name.startsWith('$')) return false;
  return extensionsOf(schema).getCell(name) !== undefined;
}

/**
 * The dimensions the points of the rows of a page are given in (undefined for a page without a
 * shape column): what the rows read from it have as their `dimensions` ({@link BlockRow})
 */
export function dimensionsOfPage(page: Page): CoordinateDimensions | undefined {
  for (const c of page.columns) if (c.type === 'shape') return c.dimensions;
  return undefined;
}

function kindOf(schema: Schema, kind: string): { k: KindSchema; columns: BlockColumns } {
  const k: KindSchema | undefined = getOwn(schema.kinds, kind);
  if (!k?.columns) throw cannot('columnsMissing', `the kind ${kind} has no columns of a block`);
  return { k, columns: k.columns };
}

/**
 * Checks that a kind has the columns of a block
 *
 * @throws TsuzuriError (`blockRow`, `columnsMissing`) when the schema does not hold the kind, or
 *   holds it without columns
 */
export function checkColumns(schema: Schema, kind: string): void {
  kindOf(schema, kind);
}

/** The types of the columns of the rows of a kind: its columns, and the `others` column of its shape */
export function columnTypesOf(k: KindSchema): Record<string, ColumnType> {
  const out: Record<string, ColumnType> = {};
  for (const [name, c] of Object.entries(k.columns ?? {})) {
    setOwn(out, name, c.type);
    if (c.others !== undefined) setOwn(out, c.others, 'value');
  }
  return out;
}

/** The types of the columns of the rows of a kind in a snapshot: {@link columnTypesOf}, and the two of a snapshot */
export function snapshotColumnTypesOf(schema: Schema, kind: string): Record<string, ColumnType> {
  return { ...columnTypesOf(kindOf(schema, kind).k), [DETAILS]: 'value', [OTHER]: 'value' };
}

/** The columns of a row of a snapshot that tell what a field of its record holds */
export function columnsOfField(schema: Schema, kind: string, field: string): ColumnSelection {
  const out = new Map<string, string | null>([[OTHER, null]]);
  for (const [name, c] of Object.entries(kindOf(schema, kind).columns)) {
    if (c.field === field) {
      out.set(name, null);
      if (c.type !== 'shape') continue;
      out.set(DETAILS, null);
      if (c.others !== undefined) out.set(c.others, null);
    } else if (c.prefix !== undefined && field.startsWith(c.prefix)) {
      out.set(name, c.type === 'struct' ? field.slice(c.prefix.length) : null);
    }
  }
  return out;
}

/** The columns of a row of a snapshot but those of its shape */
export function columnsButShape(schema: Schema, kind: string): ColumnSelection {
  const out = new Map<string, string | null>([[OTHER, null]]);
  for (const [name, c] of Object.entries(kindOf(schema, kind).columns)) {
    if (c.type !== 'shape') out.set(name, null);
  }
  return out;
}

/** The field the shape column of a kind holds (undefined for a kind without one) */
export function shapeFieldOf(schema: Schema, kind: string): string | undefined {
  const { k, columns } = kindOf(schema, kind);
  return shapeColumn(k, columns)?.column.field;
}

/** The shape column of a kind and its field, if it has one */
function shapeColumn(
  k: KindSchema,
  columns: BlockColumns,
): { name: string; column: BlockColumn; field: FieldSchema } | null {
  for (const [name, column] of Object.entries(columns)) {
    if (column.type === 'shape') {
      return { name, column, field: getOwn(k.fields, column.field as string) ?? {} };
    }
  }
  return null;
}

function isObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Whether two points or lists are the same, every value bit for bit */
function sameBits(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return Object.is(a, b);
  return a.length === b.length && a.every((v, i) => sameBits(v, b[i]));
}

/** Reads a point of a row as a point of a record */
type PointReader = (v: unknown) => (number | null)[];

/** A point of a row of a field without `axes`: the NaN values at its end left out */
function pointOf(v: unknown): number[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'number')) {
    throw cannot('shapeUnsupported', 'a point that is not numbers');
  }
  let end = v.length;
  while (end > 0 && Number.isNaN(v[end - 1])) end--;
  const p = (v as number[]).slice(0, end);
  if (p.length === 0 || !p.every((x) => Number.isFinite(x))) {
    throw cannot('shapeUnsupported', 'a point of no value, or of NaN before a value');
  }
  return p;
}

/**
 * The reader of the points of a row of a field of `axes` (the schema, section 1.5)
 *
 * @param axes - The value of the key of the axes, which fits the schema (undefined for x and y only)
 * @param dimensions - The dimensions the points of the row are given in
 */
function pointOfAxes(axes: Value | undefined, dimensions: CoordinateDimensions): PointReader {
  const own = dimensionsOfAxes(axes);
  // Where the values of the point are in the row, and the places of the row that are not its axes
  const at = [...own].map((axis) => dimensions.indexOf(axis));
  if (at.includes(-1)) {
    throw cannot('shapeUnsupported', `points of ${own} in a page of ${dimensions}`);
  }
  const others = [...dimensions].flatMap((axis, i) => (own.includes(axis) ? [] : [i]));
  return (v) => {
    if (
      !Array.isArray(v) ||
      v.length !== dimensions.length ||
      v.some((x) => typeof x !== 'number')
    ) {
      throw cannot('shapeUnsupported', `a point that is not numbers of ${dimensions}`);
    }
    if (others.some((i) => !Number.isNaN(v[i]))) {
      throw cannot('shapeUnsupported', `a point of a value that is not one of ${own}`);
    }
    return at.map((i, k) => {
      const x = v[i] as number;
      if (k >= 2 && Number.isNaN(x)) return null;
      if (!Number.isFinite(x)) {
        throw cannot('shapeUnsupported', 'a point of NaN in x or y, or of an infinity');
      }
      return x;
    });
  };
}

/** The depth `closedDepth` gives for the shapes of a name (0 for none) */
function closedDepth(column: BlockColumn, name: string): number {
  return getOwn(column.closedDepth, name) ?? 0;
}

/** The points of a shape of a row as the points of a record: the closed lists open */
function pointsOfRow(shape: TabaneShape, closed: number, point: PointReader): Value {
  const depth = shape.depth;
  const walkList = (v: unknown, level: number): Value => {
    if (level === depth) return point(v);
    if (!Array.isArray(v)) throw cannot('shapeUnsupported', 'a list that is not an array');
    const items = v.map((x) => walkList(x, level + 1));
    if (depth - level === closed && items.length >= 2) {
      if (sameBits(items[0], items[items.length - 1])) items.pop();
    }
    return items;
  };
  return walkList(shape.points, 0);
}

/**
 * The depth of the points of a shape of a record: the number of lists from its root to its
 * points, the same for every point, or for a shape of no point that of its deepest list. Null
 * when it has none of 0 to 3
 *
 * @param isPointOf - Whether a value is a point of the field: of finite numbers, or for a field of
 *   `axes` of numbers and nulls
 */
function depthOfPoints(points: Value, isPointOf: (v: Value) => boolean): number | null {
  let pointLevel = -1;
  let listDepth = 0;
  let mixed = false;
  const visit = (v: Value, level: number) => {
    if (isPointOf(v)) {
      if (pointLevel !== -1 && pointLevel !== level) mixed = true;
      pointLevel = level;
      return;
    }
    if (!Array.isArray(v)) {
      mixed = true;
      return;
    }
    listDepth = Math.max(listDepth, level + 1);
    for (const x of v as readonly Value[]) visit(x, level + 1);
  };
  visit(points, 0);
  if (mixed) return null;
  const depth = pointLevel === -1 ? listDepth : pointLevel;
  if (listDepth > depth || depth > 3) return null;
  return depth;
}

/**
 * The points of a shape of a record as the points of a row: the closed lists closed, each null of a
 * point NaN
 */
function pointsOfRecord(points: Value, depth: number, closed: number): unknown {
  const walkList = (v: Value, level: number): unknown => {
    if (level === depth) return (v as (number | null)[]).map((x) => x ?? Number.NaN);
    const items = (v as readonly Value[]).map((x) => walkList(x, level + 1));
    if (depth - level === closed && items.length > 0) items.push(structuredClone(items[0]));
    return items;
  };
  return walkList(points, 0);
}

function revisionWrite(r: RevisionTuple): Revision {
  if (
    !Array.isArray(r) ||
    r.length !== 3 ||
    !Number.isSafeInteger(r[0]) ||
    typeof r[1] !== 'string' ||
    !Number.isSafeInteger(r[2])
  ) {
    throw cannot('revisionInvalid', `not a revision: ${JSON.stringify(r)}`);
  }
  return { serial: r[0], writer: r[1], batchNumber: r[2] };
}

/** A value of a row, in a field or `above` objects under it */
function plainValue(v: unknown, what: string, above = 0): Value {
  if (!isValue(v)) throw cannot('valueUnsupported', `${what} is not a value`);
  fitsDepth(v, what, above);
  return v;
}

/** Refuses a value, in a field or `above` objects under it, nested deeper than one of a field may */
function fitsDepth(v: Value, what: string, above = 0): void {
  if (!nestsWithin(v, MAX_FIELD_DEPTH - above)) {
    throw cannot('valueUnsupported', `${what} nests deeper than the value of a field may`);
  }
}

/** The object of a `struct` column or a `value` column of a prefix (null for no value) */
function objectOf(v: unknown, what: string): Record<string, unknown> | null {
  if (v === undefined) return null;
  if (!isObject(v)) throw cannot('valueUnsupported', `${what} is not an object`);
  return v;
}

/**
 * The field of the shape of a row
 *
 * @param dimensions - The dimensions the points of the row are given in
 */
function shapeField(
  name: string,
  column: BlockColumn,
  field: FieldSchema,
  v: unknown,
  others: unknown,
  dimensions: CoordinateDimensions,
): Value {
  const s = v as TabaneShape;
  if (
    !isObject(v) ||
    typeof s.name !== 'string' ||
    !Number.isInteger(s.depth) ||
    s.depth < 0 ||
    s.depth > 3
  ) {
    throw cannot('shapeUnsupported', `the value of ${name} is not a shape`);
  }
  if (s.name !== '' && column.name === undefined) {
    throw cannot('shapeUnsupported', `a shape of the name ${s.name} in ${name}, which has none`);
  }
  const closed = closedDepth(column, s.name);
  if (field.points === undefined) return pointsOfRow(s, closed, pointOf);
  const out: Record<string, Value> = {};
  const rest = column.others === undefined ? null : objectOf(others, column.others);
  for (const [k, x] of Object.entries(rest ?? {})) {
    if (k === field.points || k === column.name) {
      throw cannot('valueUnsupported', `the key ${k} of ${column.others} is not another key`);
    }
    setOwn(out, k, plainValue(x, `${column.others}.${k}`, 1));
  }
  if (column.name !== undefined) setOwn(out, column.name, s.name);
  let point: PointReader = pointOf;
  if (field.axes !== undefined) {
    if (axesCount(field, out) === -1) {
      throw cannot('shapeUnsupported', `the axes of ${column.others} are not ones of a shape`);
    }
    point = pointOfAxes(getOwn(out, field.axes), dimensions);
  }
  setOwn(out, field.points, pointsOfRow(s, closed, point));
  return out;
}

/**
 * The fields of a row as a record of `kind` holds them: what the rules take as the values of the
 * fields of a row of a block (`BlockSource`)
 *
 * @throws TsuzuriError (`blockRow`) when the kind has no columns of a block or a value does not
 *   fit
 */
export function blockRowFields(schema: Schema, kind: string, row: BlockRow): ValueObject {
  const { k, columns } = kindOf(schema, kind);
  const values = row.values ?? {};
  const shape = shapeColumn(k, columns);
  const othersName = shape?.column.others;
  for (const name of Object.keys(values)) {
    if (!getOwn(columns, name) && name !== othersName) {
      throw cannot('columnOutsideFields', `the kind ${kind} has no column ${name}`);
    }
  }
  const out: Record<string, Value> = {};
  for (const [name, c] of Object.entries(columns)) {
    const v = getOwn(values, name);
    switch (c.type) {
      case 'shape': {
        const others = othersName === undefined ? undefined : getOwn(values, othersName);
        if (v === undefined || v === null) {
          if (others !== undefined && others !== null) {
            throw cannot('valueUnsupported', `${othersName} of a row of no shape`);
          }
          break;
        }
        setOwn(
          out,
          c.field as string,
          shapeField(
            name,
            c,
            shape?.field ?? {},
            v,
            others === null ? undefined : others,
            row.dimensions ?? 'xy',
          ),
        );
        break;
      }
      case 'flag': {
        if (v !== undefined && v !== null && typeof v !== 'boolean') {
          throw cannot('valueUnsupported', `the flag ${name} is not true`);
        }
        const has = v === true;
        setOwn(out, c.field as string, c.inverted === true ? !has : has);
        break;
      }
      case 'value':
      case 'struct': {
        if (c.type === 'value' && c.field !== undefined) {
          if (v !== undefined) setOwn(out, c.field, plainValue(v, name));
          break;
        }
        const o = objectOf(c.type === 'struct' && v === null ? undefined : v, name);
        for (const [key, x] of Object.entries(o ?? {})) {
          setOwn(out, (c.prefix as string) + key, plainValue(x, `${name}.${key}`));
        }
        break;
      }
    }
  }
  return out;
}

/** The writer and batch of the ids of the elements of the shape of a row */
function elementsWrite(
  row: BlockRow,
  field: string | undefined,
  writer: string,
): { writer: string; batchNumber: number } {
  const cell =
    getOwn(row.revisions, ELEMENTS) ??
    (field !== undefined ? getOwn(row.revisions, field) : undefined);
  if (cell) return { writer: cell[1], batchNumber: cell[2] };
  if (row.created) return { writer: row.created[1], batchNumber: row.created[2] };
  return { writer, batchNumber: 0 };
}

/**
 * A row of a block as a record of `kind`
 *
 * @throws TsuzuriError (`blockRow`) when the kind has no columns of a block, or the row does not
 *   fit them
 */
export function recordOfBlockRow(
  schema: Schema,
  kind: string,
  row: BlockRow,
  at: BlockRowPlace,
): DocumentRecord {
  const { k, columns } = kindOf(schema, kind);
  const { plain, details, other } = splitRow(row);
  const fields = blockRowFields(schema, kind, plain);
  // A row of an import (which says nothing of what made it) has the id its attach gives it
  const id = row.created || at.id === null ? row.id : at.id;
  const r: DocumentRecord = {
    id,
    kind,
    fields: new Map(),
    shapes: new Map(),
    place: { parent: at.parent, key: at.key },
    deleted: row.deleted === true,
    created: row.created ? revisionWrite(row.created) : at.added,
    base: null,
    writes: new Map(),
    block: at.block,
  };
  for (const [name, rev] of Object.entries(row.revisions ?? {})) {
    const w = revisionWrite(rev);
    if (name === BASE) r.base = w;
    else if (name === ELEMENTS || isSnapshotCell(schema, name)) continue;
    else if (name === PLACE || name === DELETED || !name.startsWith('$')) r.writes.set(name, w);
    else throw cannot('revisionInvalid', `a cell of the name ${name}`);
  }
  const shapeName = shapeColumn(k, columns)?.column.field;
  const ids = elementsWrite(row, shapeName, at.writer);
  for (const [name, v] of Object.entries(fields)) {
    const f = fieldSchemaOf(schema, kind, name);
    if (f.merge === 'shape' && v !== null) {
      const shape = shapeFromValue(v, f.points ?? null, ids.writer, ids.batchNumber);
      if (shape) {
        r.shapes.set(name, shape);
        continue;
      }
    }
    r.fields.set(name, v);
  }
  applySnapshotRow(schema, r, shapeName, row, details, other);
  return r;
}

/**
 * The value a reader sees of a field of the record of a row of a snapshot, whether it is a shape or
 * not, without making the shape: the row holds the columns of the field ({@link columnsOfField})
 *
 * @throws TsuzuriError (`blockRow`) when a value does not fit its column
 */
export function fieldOfSnapshotRow(
  schema: Schema,
  kind: string,
  row: BlockRow,
  field: string,
): Value | undefined {
  const { plain, other } = splitRow(row);
  if (isObject(other)) {
    const v = isObject(other.fields) ? getOwn(other.fields as ValueObject, field) : undefined;
    if (v !== undefined) return v;
    if (Array.isArray(other.absent) && other.absent.includes(field)) return undefined;
  }
  return getOwn(blockRowFields(schema, kind, plain), field);
}

/** Whether a row of a snapshot holds what no column of its kind does */
export function hasOtherFields(values: Readonly<Record<string, unknown>>): boolean {
  return getOwn(values, OTHER) !== undefined;
}

/** The column of a row of a snapshot of what no column of its kind holds */
export const OTHER_FIELDS: ColumnSelection = new Map([[OTHER, null]]);

/** A row without its reserved columns, and their values (undefined for none) */
function splitRow(row: BlockRow): { plain: BlockRow; details: unknown; other: unknown } {
  const values = row.values ?? {};
  const details = getOwn(values, DETAILS);
  const other = getOwn(values, OTHER);
  if (details === undefined && other === undefined) return { plain: row, details, other };
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) if (k !== DETAILS && k !== OTHER) setOwn(rest, k, v);
  return { plain: { ...row, values: rest }, details, other };
}

/** Gives a record what its row holds besides the values of its columns */
function applySnapshotRow(
  schema: Schema,
  r: DocumentRecord,
  shapeName: string | undefined,
  row: BlockRow,
  details: unknown,
  other: unknown,
): void {
  if (isObject(other)) {
    if (Array.isArray(other.absent)) {
      for (const name of other.absent) r.fields.delete(name as string);
    }
    const fields = isObject(other.fields) ? (other.fields as ValueObject) : {};
    const shapes = isObject(other.shapes) ? (other.shapes as Record<string, ShapeSummary>) : {};
    for (const [name, v] of Object.entries(fields)) {
      r.fields.delete(name);
      r.shapes.delete(name);
      const summary = getOwn(shapes, name);
      if (summary === undefined) {
        r.fields.set(name, v);
        continue;
      }
      const key = fieldSchemaOf(schema, r.kind, name).points ?? null;
      let rest: ValueObject | null = null;
      if (key !== null) {
        if (!isObject(v)) {
          throw cannot('valueUnsupported', `the shape ${name} of ${r.id} is not an object`);
        }
        const others: Record<string, Value> = {};
        for (const [k, x] of Object.entries(v as ValueObject)) if (k !== key) setOwn(others, k, x);
        rest = others;
      }
      try {
        r.shapes.set(name, loadShape(summary, rest, key, extensionsOf(schema)));
      } catch {
        throw cannot('valueUnsupported', `the shape ${name} of ${r.id} cannot be read`);
      }
    }
  }
  const shape = shapeName === undefined ? undefined : r.shapes.get(shapeName);
  if (!shape) return;
  const extensions = extensionsOf(schema);
  const revisions = extensions.shapeRevisions.size > 0 ? (row.revisions ?? {}) : {};
  for (const [cell, rev] of Object.entries(revisions)) {
    const of = extensions.getCell(cell);
    if (!of) continue;
    shape.named ??= new Map();
    shape.named.set(namedKey(of.revisions.member, of.name), revisionWrite(rev));
  }
  if (details !== undefined && details !== null) applyElementDetails(shape, row, details);
}

/** A natural number of a value (-1 for none) */
function natOf(v: unknown): number {
  return Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : -1;
}

/** The ids of the runs of `$elementDetails`, in the order of the walk */
function detailIds(runs: unknown, bad: () => TsuzuriError): string[] {
  const ids: string[] = [];
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!Array.isArray(run) || run.length !== 4) throw bad();
    const [count, writer, batch, first] = [natOf(run[0]), run[1], natOf(run[2]), natOf(run[3])];
    if (count < 0 || typeof writer !== 'string' || batch < 0 || first < 0) throw bad();
    for (let i = 0; i < count; i++) ids.push(elementId(writer, batch, first + i));
  }
  return ids;
}

/** The elements a reader does not see of `$elementDetails`, by their place in the walk */
function hiddenElements(
  list: unknown,
  bad: () => TsuzuriError,
): Map<number, { in: number; point: (number | null)[] | null; deleted: boolean }> {
  const hidden = new Map<
    number,
    { in: number; point: (number | null)[] | null; deleted: boolean }
  >();
  for (const h of Array.isArray(list) ? list : []) {
    if (!Array.isArray(h) || h.length !== 4) throw bad();
    const k = natOf(h[0]);
    if (k < 0 || !Number.isSafeInteger(h[1]) || typeof h[3] !== 'boolean') throw bad();
    hidden.set(k, { in: h[1] as number, point: h[2] as (number | null)[] | null, deleted: h[3] });
  }
  return hidden;
}

/**
 * Makes the elements of a shape read from the values of a row those its `$elementDetails` says
 */
function applyElementDetails(shape: Shape, row: BlockRow, details: unknown): void {
  const bad = () => cannot('valueUnsupported', `the ${DETAILS} of ${row.id} is not one`);
  if (!isObject(details)) throw bad();
  const ids = detailIds(details.ids, bad);
  const hidden = hiddenElements(details.notLive, bad);
  const visible: ShapeElement[] = [];
  for (const n of walk(shape)) {
    if (n.id !== null) visible.push(n);
    if (n.children) n.children = [];
  }
  const nodes: ShapeElement[] = [];
  const index = new Map<string, ShapeElement>();
  let next = 0;
  ids.forEach((id, k) => {
    const h = hidden.get(k);
    let n: ShapeElement;
    if (h) {
      if (h.in >= k) throw bad();
      n = {
        id,
        point: h.point === null ? null : [...h.point],
        children: h.point === null ? [] : null,
        deleted: h.deleted,
        created: null,
        revision: null,
        parent: h.in >= 0 ? (nodes[h.in] as ShapeElement) : shape.root,
      };
    } else {
      n = visible[next++] as ShapeElement;
      if (!n) throw bad();
      n.id = id;
    }
    nodes.push(n);
    index.set(id, n);
    if (n.parent) {
      if (!n.parent.children) throw bad();
      n.parent.children.push(n);
    }
  });
  if (next !== visible.length) throw bad();
  shape.index = index;
  const pairs = (list: unknown): [ShapeElement, unknown][] =>
    (Array.isArray(list) ? list : []).map((m): [ShapeElement, unknown] => {
      if (!Array.isArray(m) || m.length !== 2) throw bad();
      const n = nodes[natOf(m[0])];
      if (!n) throw bad();
      return [n, m[1]];
    });
  for (const [n, serial] of pairs(details.created)) {
    const p = parseElementId(n.id as string);
    if (!p || natOf(serial) < 0) throw bad();
    n.created = { serial: serial as number, writer: p.writer, batchNumber: p.batchNumber };
  }
  for (const [n, r] of pairs(details.revisions)) n.revision = revisionWrite(r as RevisionTuple);
  for (const [name, rev] of Object.entries(row.revisions ?? {})) {
    if (!name.startsWith(ELEMENT_PREFIX)) continue;
    const place = name.slice(ELEMENT_PREFIX.length);
    const n = /^[0-9]+$/.test(place) ? nodes[Number(place)] : undefined;
    if (!n) throw bad();
    n.revision = revisionWrite(rev);
  }
}

/**
 * The writer and batch of the elements of a shape as one whole write made it (no element added,
 * moved or deleted since), or null when it is not; `{}` for a shape of no element
 */
function wholeWrite(
  shape: Shape,
): { writer: string; batchNumber: number } | Record<string, never> | null {
  let ids: { writer: string; batchNumber: number } | null = null;
  let n = 0;
  for (const node of walk(shape)) {
    if (node.id === null) continue;
    if (node.deleted || node.created !== null || node.revision !== null) return null;
    if (!ids) {
      const p = parseElementId(node.id);
      if (!p) return null;
      ids = { writer: p.writer, batchNumber: p.batchNumber };
    }
    if (node.id !== elementId(ids.writer, ids.batchNumber, n++)) return null;
  }
  return ids ?? {};
}

function revision(w: Revision): TabaneRevision {
  return [w.serial, w.writer, w.batchNumber];
}

/** What a row of a snapshot holds besides its columns */
class RowRest {
  #fields: Record<string, Value> | null = null;
  #shapes: Record<string, ShapeSummary> | null = null;
  readonly #absent: string[] = [];
  details: ValueObject | null = null;

  /** Keeps a field no column holds, with its shape (null when it holds none) */
  field(name: string, v: Value, shape: Shape | null): void {
    this.#fields ??= {};
    setOwn(this.#fields, name, v);
    if (shape) {
      this.#shapes ??= {};
      setOwn(this.#shapes, name, shapeSummary(shape));
    }
  }

  absent(name: string): void {
    this.#absent.push(name);
  }

  /** Puts the reserved columns in the values of a row */
  write(values: Record<string, unknown>): void {
    if (this.details) setOwn(values, DETAILS, this.details);
    if (!this.#fields && this.#absent.length === 0) return;
    const other: Record<string, unknown> = {};
    if (this.#fields) other.fields = this.#fields;
    if (this.#shapes) other.shapes = this.#shapes;
    if (this.#absent.length > 0) other.absent = [...this.#absent].sort(compareUtf8);
    setOwn(values, OTHER, other);
  }
}

/**
 * Whether the points of a shape have the values a row holds: 2 to 4. A row of a snapshot holds the
 * deleted points too, a row of an import only those a reader sees (`deleted` false)
 */
function fitsRow(shape: Shape, deleted: boolean): boolean {
  return walk(shape).every(
    (n) =>
      !n.point ||
      (n.point.length >= 2 && n.point.length <= 4) ||
      (!deleted && deletedAncestor(n) !== null),
  );
}

/**
 * Writes the cells of the revisions by names of a shape
 *
 * @throws TsuzuriError (`valueUnsupported`) for a revision of a member no extension of the schema
 *   adds
 */
function namedCells(schema: Schema, shape: Shape, revisions: Record<string, TabaneRevision>): void {
  if (!shape.named) return;
  const extensions = extensionsOf(schema);
  for (const [k, w] of shape.named) {
    const { member, name } = namedOfKey(k);
    const of = extensions.shapeRevisions.get(member);
    if (!of) throw cannot('valueUnsupported', `a revision of ${member}, which no extension adds`);
    setOwn(revisions, of.cellOf(name), revision(w));
  }
}

/**
 * The value of the column `$elementDetails` of a shape, and writes the cells of the last writes of
 * the elements a reader sees
 */
function elementDetails(shape: Shape, revisions: Record<string, TabaneRevision>): ValueObject {
  const nodes = walk(shape).filter((n) => n.id !== null);
  const places = new Map(nodes.map((n, k) => [n, k]));
  const ids: Value[] = [];
  const created: Value[] = [];
  const notLive: Value[] = [];
  const ownRevisions: Value[] = [];
  let writer = '';
  let batch = 0;
  let first = 0;
  let count = 0;
  const flush = () => {
    if (count > 0) ids.push([count, writer, batch, first]);
  };
  nodes.forEach((n, k) => {
    const p = parseElementId(n.id as string);
    if (!p) throw new TsuzuriError('environment', `not an element id: ${n.id}`);
    if (count > 0 && p.writer === writer && p.batchNumber === batch && p.index === first + count) {
      count++;
    } else {
      flush();
      ({ writer, batchNumber: batch } = p);
      first = p.index;
      count = 1;
    }
    if (n.created) created.push([k, n.created.serial]);
    if (deletedAncestor(n)) {
      const inList = n.parent?.id ? (places.get(n.parent) as number) : -1;
      notLive.push([k, inList, n.point ? [...n.point] : null, n.deleted]);
      if (n.revision)
        ownRevisions.push([k, [n.revision.serial, n.revision.writer, n.revision.batchNumber]]);
    } else if (n.revision) {
      setOwn(revisions, `${ELEMENT_PREFIX}${k}`, revision(n.revision));
    }
  });
  flush();
  return { ids, created, notLive, revisions: ownRevisions };
}

/** Each point of the points of a shape of `depth`, made by `f` */
function mapPoints(v: unknown, depth: number, f: (p: readonly number[]) => unknown): unknown {
  if (depth === 0) return f(v as readonly number[]);
  return (v as readonly unknown[]).map((x) => mapPoints(x, depth - 1, f));
}

/**
 * The points of a row of a field without `axes`, and their dimensions (the schema, section 1.5):
 * those of its longest point (`xy` for a shape of no point), a shorter point getting NaN at its end
 */
function padded(
  points: unknown,
  depth: number,
): { points: unknown; dimensions: CoordinateDimensions } {
  let longest = 2;
  let shortest = 4;
  mapPoints(points, depth, (p) => {
    longest = Math.max(longest, p.length);
    shortest = Math.min(shortest, p.length);
  });
  const dimensions = longest >= 4 ? 'xyzm' : longest === 3 ? 'xyz' : 'xy';
  if (shortest >= dimensions.length) return { points, dimensions };
  const pad = (p: readonly number[]) => [
    ...p,
    ...new Array<number>(Math.max(0, dimensions.length - p.length)).fill(Number.NaN),
  ];
  return { points: mapPoints(points, depth, pad), dimensions };
}

/**
 * The shape of a row of the value of a shape field, the object of its other keys, and the dimensions
 * of its points: for a field of `axes` those its axes give, for another those of its longest point
 */
function rowShape(
  id: string,
  column: BlockColumn,
  field: FieldSchema,
  v: Value,
): {
  shape: TabaneShape;
  others: Record<string, Value> | null;
  dimensions: CoordinateDimensions;
} {
  let points: Value = v;
  let name = '';
  let others: Record<string, Value> | null = null;
  if (field.points !== undefined) {
    if (!isObject(v) || !Object.hasOwn(v, field.points)) {
      throw cannot('shapeUnsupported', `the shape of ${id} is not an object of points`);
    }
    for (const [k, x] of Object.entries(v as ValueObject)) {
      if (k === field.points) points = x;
      else if (k === column.name) {
        if (typeof x !== 'string') {
          throw cannot('shapeUnsupported', `the name of the shape of ${id} is not a string`);
        }
        name = x;
      } else if (column.others !== undefined) {
        // The object of the shape is one of those that nest
        fitsDepth(x, `the key ${k} of the shape of ${id}`, 1);
        others ??= {};
        setOwn(others, k, x);
      } else {
        throw cannot('shapeUnsupported', `the key ${k} of the shape of ${id} is no column`);
      }
    }
    if (column.name !== undefined && !Object.hasOwn(v, column.name)) {
      throw cannot('shapeUnsupported', `the shape of ${id} has no name`);
    }
  }
  const depth = depthOfPoints(points, field.axes === undefined ? isFinitePoint : isPoint);
  if (depth === null) {
    throw cannot('shapeUnsupported', `the shape of ${id} is not points of one depth up to 3`);
  }
  const written = pointsOfRecord(points, depth, closedDepth(column, name));
  let row: { points: unknown; dimensions: CoordinateDimensions };
  if (field.axes === undefined) {
    row = padded(written, depth);
  } else {
    if (!pointsFit(points, axesCount(field, v))) {
      throw cannot('shapeUnsupported', `the points of the shape of ${id} do not fit its axes`);
    }
    row = { points: written, dimensions: dimensionsOfAxes(getOwn(v as ValueObject, field.axes)) };
  }
  return {
    shape: {
      name,
      depth: depth as TabaneShape['depth'],
      points: row.points as TabaneShape['points'],
    },
    others,
    dimensions: row.dimensions,
  };
}

/** The writer of the neutral ids of the rows of a block of an import (the protocol, section 3.1) */
export const NEUTRAL_WRITER = 'FZZZZZZZZZZZZ';

/** The stem every block of an import holds, which no reader uses (the protocol, Appendix A) */
export const NEUTRAL_STEM = 'V';

/**
 * A record as a row of a block of an import: the values of the record only (the schema, section
 * 1.5). The row holds the neutral id of the first place of a block (`FZZZZZZZZZZZZ-1`), and
 * nothing of what made the record, its tombstone or its revisions: the attach gives the records
 * their ids and their place. A shape changed point by point and a text changed character by
 * character are written as their values. A record without the shape field is a row of no value in
 * the shape column. A row of a shape has its `dimensions`, and every point the values of them: for a
 * field of `axes` those its axes give, for another those of its longest point, a shorter point
 * getting NaN at its end
 *
 * @throws TsuzuriError (`blockRow`) when the record cannot be a row: its kind has no columns of
 *   a block, a field is not one of them, a flag is absent, or the shape field is null or not a
 *   shape of the column. {@link snapshotRow} holds what a row of a block of an import does not
 */
export function blockRowOfRecord(schema: Schema, rec: DocumentRecord): BlockRow {
  return rowOf(schema, rec, null);
}

/**
 * A record as a row of a snapshot, whose key is the key of the record. A row of a shape has its
 * `dimensions`, as one of {@link blockRowOfRecord}
 *
 * @throws TsuzuriError (`blockRow`) only for a record that cannot be a row: of a kind without
 *   columns (`columnsMissing`) or not placed (`placeMissing`). A record of an opaque id is a row
 *   whose id is a text id of Tabane. A record whose text keeps the table of its characters
 *   (`textEdited`) is not a row either: a snapshot holds it outside its blocks
 */
export function snapshotRow(schema: Schema, rec: DocumentRecord): BlockRow {
  return rowOf(schema, rec, new RowRest());
}

/**
 * A record as a row: of a snapshot when `rest` takes what the columns do not hold, else of a
 * block of an import, its values only, refused when a column cannot hold them
 */
function rowOf(schema: Schema, rec: DocumentRecord, rest: RowRest | null): BlockRow {
  const { k, columns } = kindOf(schema, rec.kind);
  const revisions: Record<string, TabaneRevision> = {};
  let created: TabaneRevision | null = null;
  let place: Place | null = null;
  if (rest) {
    // A row of a snapshot holds an opaque id as a text id of Tabane, its key, what made it and
    // its revisions
    if (!rec.place) throw cannot('placeMissing', `the record ${rec.id} is not placed`);
    place = rec.place;
    // The columns do not hold the ids of the characters of a text that keeps their table
    if (rec.texts && rec.texts.size > 0) {
      throw cannot('textEdited', `a text of ${rec.id} was edited character by character`);
    }
    for (const name of [...rec.writes.keys()].sort()) {
      setOwn(revisions, name, revision(rec.writes.get(name) as Revision));
    }
    if (rec.base) setOwn(revisions, BASE, revision(rec.base));
    created = revision(rec.created);
  }

  const byField = new Map<string, [string, BlockColumn]>();
  const byPrefix: [string, string, BlockColumn][] = [];
  for (const [name, c] of Object.entries(columns)) {
    if (c.field !== undefined) byField.set(c.field, [name, c]);
    else byPrefix.push([c.prefix as string, name, c]);
  }
  const values: Record<string, unknown> = {};
  const objects = new Map<string, Record<string, Value>>();
  const flags = new Set<string>();
  let dimensions: CoordinateDimensions | undefined;
  const names = [...rec.fields.keys(), ...rec.shapes.keys()].sort();
  for (const name of names) {
    const shape = rec.shapes.get(name);
    const v = shape ? shapeValue(shape) : (rec.fields.get(name) as Value);
    const own = byField.get(name);
    // A row that holds a deeper value would not read back as a record. The points of a column of
    // shapes nest 5 deep at most, so of its shapes only the other keys count (rowShape)
    if (!rest && !(shape && own?.[1].type === 'shape')) {
      fitsDepth(v, `the field ${name} of ${rec.id}`);
    }
    if (own) {
      const [column, c] = own;
      switch (c.type) {
        case 'shape': {
          if (!shape) {
            if (!rest) throw cannot('shapeUnsupported', `the shape of ${rec.id} is not one`);
            rest.field(name, v, null);
            continue;
          }
          const field = getOwn(k.fields, name) ?? {};
          let made: ReturnType<typeof rowShape>;
          try {
            made = rowShape(rec.id, c, field, v);
            if (!fitsRow(shape, rest !== null)) {
              throw cannot('shapeUnsupported', `a point of the shape of ${rec.id} does not fit`);
            }
          } catch (err) {
            if (!rest || !(err instanceof TsuzuriError)) throw err;
            rest.field(name, v, shape);
            continue;
          }
          // A row of an import holds the points a reader sees only; a row of a snapshot holds
          // the ids of the elements too
          if (rest && created) {
            const whole = wholeWrite(shape);
            if (!whole) {
              rest.details = elementDetails(shape, revisions);
            } else if ('writer' in whole) {
              const cell = getOwn(revisions, name);
              if (cell) {
                if (cell[1] !== whole.writer || cell[2] !== whole.batchNumber) {
                  setOwn(revisions, ELEMENTS, [0, whole.writer, whole.batchNumber]);
                }
              } else if (whole.writer !== created[1] || whole.batchNumber !== created[2]) {
                setOwn(revisions, ELEMENTS, [0, whole.writer, whole.batchNumber]);
              }
            }
            namedCells(schema, shape, revisions);
          }
          setOwn(values, column, made.shape);
          dimensions = made.dimensions;
          if (made.others) setOwn(values, c.others as string, made.others);
          break;
        }
        case 'flag': {
          if (typeof v !== 'boolean') {
            if (!rest) {
              throw cannot('flagInvalid', `the flag ${name} of ${rec.id} is not a boolean`);
            }
            flags.add(column);
            rest.field(name, v, null);
            continue;
          }
          flags.add(column);
          if (v !== (c.inverted === true)) setOwn(values, column, true);
          break;
        }
        default:
          setOwn(values, column, v);
      }
      continue;
    }
    const prefixed = byPrefix.find(([prefix]) => name.startsWith(prefix));
    if (!prefixed) {
      if (rest) {
        rest.field(name, v, shape ?? null);
        continue;
      }
      throw cannot(
        'fieldOutsideColumns',
        `the field ${name} of ${rec.id} is not a column of a block`,
      );
    }
    const [prefix, column] = prefixed;
    let o = objects.get(column);
    if (!o) {
      o = {};
      objects.set(column, o);
    }
    setOwn(o, name.slice(prefix.length), v);
  }
  for (const [name, c] of Object.entries(columns)) {
    if (c.type === 'flag' && !flags.has(name)) {
      if (!rest) throw cannot('flagInvalid', `the record ${rec.id} has no ${c.field}`);
      rest.absent(c.field as string);
    }
    if (c.prefix === undefined) continue;
    const o = objects.get(name);
    if (o) setOwn(values, name, o);
    else if (c.type === 'value') setOwn(values, name, {});
  }
  rest?.write(values);
  const ordered: Record<string, unknown> = {};
  for (const name of Object.keys(values).sort()) setOwn(ordered, name, values[name]);
  if (!rest || !place || !created) {
    // A row of an import: the neutral id of its place in the block, and its values
    return {
      id: recordId(NEUTRAL_WRITER, 1),
      ...(dimensions !== undefined && { dimensions }),
      values: ordered,
    };
  }
  return {
    id: rec.id,
    key: place.key,
    ...(rec.deleted && { deleted: true }),
    ...(dimensions !== undefined && { dimensions }),
    created,
    ...(Object.keys(revisions).length > 0 && { revisions }),
    values: ordered,
  };
}
