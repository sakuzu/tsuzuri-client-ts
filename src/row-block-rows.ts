// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rows of a page of a snapshot, or of a page a state folded its records into (`fold.ts`), as
 * the records a state reads: the columns stay as they are, and the record of a row is made when it
 * is read, each of its fields when it is asked for
 */

import { type CoordinateDimensions, type Page, readFlag, type Value } from '@sakuzu/tabane';
import { type AttachRuns, blockOfRow } from './attach-runs.js';
import {
  type BlockRow,
  type BlockRowPlace,
  columnsButShape,
  columnsOfField,
  dimensionsOfPage,
  fieldOfSnapshotRow,
  hasOtherFields,
  OTHER_FIELDS,
  recordOfBlockRow,
  shapeFieldOf,
  snapshotColumnTypesOf,
} from './block-rows.js';
import { entriesBut, isKeyRead, LazyMap } from './lazy-map.js';
import type { RecordRun } from './record-sets.js';
import { type ColumnSelection, RowBlockReader } from './row-block-reader.js';
import { mergeOf, type Schema } from './schema.js';
import { cloneShape, type Revision, type Shape, shapeValue } from './shape.js';
import type { DocumentRecord, ParentRun, RecordHead, SnapshotRows } from './store.js';
import { getOwn } from './util.js';

/** No column: what a row is apart from its values */
const NO_COLUMNS: ColumnSelection = new Map();

/** The parent a row block writes (the empty string for none), as a record has it */
function parentOf(parent: string): string | null {
  return parent === '' ? null : parent;
}

/** The rows of a row block of a snapshot, in the columns of the row block */
export class RowBlockRows implements SnapshotRows {
  readonly parents: readonly ParentRun[];
  readonly count: number;
  readonly runs: readonly RecordRun[];
  readonly #rowBlock: Page;
  readonly #reader: RowBlockReader;
  readonly #schema: Schema;
  readonly #kind: string;
  readonly #dimensions: CoordinateDimensions | undefined;
  readonly #attaches: AttachRuns;
  /** The columns of the page the kind does not have (null until a record is read) */
  #strange: ColumnSelection | null = null;

  constructor(rowBlock: Page, schema: Schema, kind: string, attaches: AttachRuns) {
    this.#rowBlock = rowBlock;
    this.#reader = new RowBlockReader(rowBlock);
    this.#schema = schema;
    this.#kind = kind;
    this.#dimensions = dimensionsOfPage(rowBlock);
    this.#attaches = attaches;
    this.parents = rowBlock.places.map((p) => ({ parent: parentOf(p.parent), count: p.rows }));
    this.count = rowBlock.length;
    this.runs = rowBlock.ids.map(([writer, first, count]) => ({ writer, first, count }));
  }

  getHead(i: number): RecordHead {
    return {
      kind: this.#kind,
      parent: parentOf(this.#reader.parent(i)),
      deleted: readFlag(this.#rowBlock.deleted, i),
      block: blockOfRow(this.#attaches, this.#reader.id(i)),
      hasShape: (field) => this.#hasShape(i, field),
    };
  }

  /** Whether a field of a row holds a shape: its points are not read */
  #hasShape(i: number, field: string): boolean {
    const [schema, kind] = [this.#schema, this.#kind];
    if (mergeOf(schema, kind, field) !== 'shape') return false;
    if (
      hasOtherFields(this.#reader.values(i, OTHER_FIELDS)) ||
      field !== shapeFieldOf(schema, kind)
    )
      return this.getRecord(i).shapes.has(field);
    const column = this.#rowBlock.columns.find((c) => c.type === 'shape');
    return column?.type === 'shape' && (column.formIndex[i] as number) >= 0;
  }

  #strangeColumns(): ColumnSelection {
    const known = snapshotColumnTypesOf(this.#schema, this.#kind);
    const names = this.#rowBlock.columns.map((c) => c.name);
    return new Map(names.filter((n) => getOwn(known, n) === undefined).map((n) => [n, null]));
  }

  getRecord(i: number): DocumentRecord {
    const row = { ...this.#reader.row(i, NO_COLUMNS), dimensions: this.#dimensions };
    const at: BlockRowPlace = {
      id: null,
      parent: parentOf(row.parent as string),
      key: row.key as string,
      writer: '',
      added: { serial: 0, writer: '', batchNumber: 0 },
      block: blockOfRow(this.#attaches, row.id),
    };
    this.#strange ??= this.#strangeColumns();
    if (this.#strange.size > 0) {
      // A row of a value in one is refused, though no field asks for the column
      const values = this.#reader.values(i, this.#strange) as BlockRow['values'];
      recordOfBlockRow(this.#schema, this.#kind, { ...row, values }, at);
    }
    return new SnapshotRowRecord(this.#schema, this.#kind, row, at, (selection) =>
      this.#reader.values(i, selection),
    );
  }
}

/**
 * The record of a row of a snapshot: what it is apart from its values is read at once, and each of
 * its fields and its shapes from the columns of that field alone, when it is first asked for
 */
class SnapshotRowRecord implements DocumentRecord {
  readonly id: string;
  readonly kind: string;
  place: DocumentRecord['place'];
  deleted: boolean;
  created: Revision;
  base: Revision | null;
  writes: Map<string, Revision>;
  block: string | null;
  readonly #schema: Schema;
  /** The row without its values, and where it is */
  readonly #row: BlockRow;
  readonly #at: BlockRowPlace;
  /** The values of the row, of some of its columns */
  readonly #values: (selection: ColumnSelection) => Record<string, unknown>;
  #fields: Map<string, Value> | null = null;
  #shapes: Map<string, Shape> | null = null;

  constructor(
    schema: Schema,
    kind: string,
    row: BlockRow,
    at: BlockRowPlace,
    values: (selection: ColumnSelection) => Record<string, unknown>,
  ) {
    const head = recordOfBlockRow(schema, kind, row, at);
    this.id = head.id;
    this.kind = kind;
    this.place = head.place;
    this.deleted = head.deleted;
    this.created = head.created;
    this.base = head.base;
    this.writes = head.writes;
    this.block = head.block;
    this.#schema = schema;
    this.#row = row;
    this.#at = at;
    this.#values = values;
  }

  /** The record of the values of some columns of the row */
  #read(selection: ColumnSelection): DocumentRecord {
    const row = { ...this.#row, values: this.#values(selection) as BlockRow['values'] };
    return recordOfBlockRow(this.#schema, this.kind, row, this.#at);
  }

  getValue(field: string): Value | undefined {
    const [shapes, fields] = [this.#shapes, this.#fields];
    if ((shapes && isKeyRead(shapes, field)) || (fields && isKeyRead(fields, field))) {
      const shape = this.shapes.get(field);
      return shape ? shapeValue(shape) : this.fields.get(field);
    }
    return this.#stored(field);
  }

  /** The value of a field as the columns hold it */
  #stored(field: string): Value | undefined {
    const values = this.#values(columnsOfField(this.#schema, this.kind, field));
    const row = { ...this.#row, values: values as BlockRow['values'] };
    return fieldOfSnapshotRow(this.#schema, this.kind, row, field);
  }

  /** The value of a field that holds no shape (undefined for one that does) */
  #plain(field: string): Value | undefined {
    if (mergeOf(this.#schema, this.kind, field) !== 'shape') return this.#stored(field);
    return this.#read(columnsOfField(this.#schema, this.kind, field)).fields.get(field);
  }

  get fields(): Map<string, Value> {
    this.#fields ??= new LazyMap<string, Value>(
      (field) => this.#plain(field),
      () => this.#read(columnsButShape(this.#schema, this.kind)).fields,
    );
    return this.#fields;
  }

  set fields(fields: Map<string, Value>) {
    this.#fields = fields;
  }

  /** Reads the shape of a field */
  #shape(field: string): Shape | undefined {
    if (mergeOf(this.#schema, this.kind, field) !== 'shape') return undefined;
    return this.#read(columnsOfField(this.#schema, this.kind, field)).shapes.get(field);
  }

  /** The shapes, but those of the fields named, which are not read */
  #others(known: ReadonlySet<string>): Iterable<[string, Shape]> {
    const own = shapeFieldOf(this.#schema, this.kind);
    const selection =
      own === undefined || known.has(own)
        ? OTHER_FIELDS
        : columnsOfField(this.#schema, this.kind, own);
    return this.#read(selection).shapes;
  }

  get shapes(): Map<string, Shape> {
    this.#shapes ??= new LazyMap<string, Shape>(
      (field) => this.#shape(field),
      (known) => this.#others(known),
    );
    return this.#shapes;
  }

  set shapes(shapes: Map<string, Shape>) {
    this.#shapes = shapes;
  }

  takeShape(field: string): Shape | undefined {
    // A shape read of it before may be held by who read it
    const read = this.#shapes;
    if (!read || !isKeyRead(read, field)) return this.#shape(field);
    const shape = read.get(field);
    return shape && cloneShape(shape);
  }

  takeShapes(except: ReadonlySet<string> = new Set()): Map<string, Shape> {
    if (!this.#shapes) return new Map(this.#others(except));
    const shapes = new Map<string, Shape>();
    for (const [field, shape] of entriesBut(this.#shapes, except)) {
      shapes.set(field, cloneShape(shape));
    }
    return shapes;
  }
}
