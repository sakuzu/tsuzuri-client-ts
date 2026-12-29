// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The state of a document: its records and its blocks, which the rules read and write
 *
 * The rules (`apply.ts`) work on a {@link RulesState}, so the same rules apply a batch to the
 * state of the serials applied ({@link MemoryRulesState}) and to what a client shows over it
 * (`replica.ts`).
 */

import { isSameValue, type Value } from '@sakuzu/tabane';
import type { Place } from './batch.js';
import { bitOf, clearBit, copyBits } from './bits.js';
import { TsuzuriError } from './errors.js';
import { type FoldState, RecordFolder } from './fold.js';
import type { GivenUp } from './given-up.js';
import { base32, parseRecordId, recordId } from './ids.js';
import { dropKey, entriesBut, isKeyRead, LazyMap } from './lazy-map.js';
import { compareKeys, rowKey } from './order-key.js';
import { PreviousRecords } from './previous-records.js';
import { hasId, idsOf, type RecordRun, type RecordSet, setOfIds } from './record-sets.js';
import { RecordMap, RunTable } from './run-table.js';
import { extensionsOf, fieldSchemaOf, type Schema } from './schema.js';
import {
  cloneShape,
  pointsOf,
  type Revision,
  type Shape,
  shapeFromValue,
  shapeValue,
  walk,
} from './shape.js';
import { SnapshotRowsIndex } from './snapshot-rows-index.js';
import { cloneText, cloneTexts, type TextTable, tableOfWhole } from './text.js';
import { compareUtf8 } from './util.js';

export { LazyMap, READ_ALL } from './lazy-map.js';
export type { Revision } from './shape.js';

/** A record */
export interface DocumentRecord {
  /** The id of the record */
  readonly id: string;
  /** Its kind */
  readonly kind: string;
  /** The fields that are not shapes */
  fields: Map<string, Value>;
  /** The fields that are shapes */
  shapes: Map<string, Shape>;
  /**
   * The tables of the characters of its text fields written character by character (the protocol,
   * section 5.6), by field; the string readers see is in {@link fields}. A text written whole has
   * none: the ids of its characters are those of the write that made it whole. Absent or null when
   * no text of it has one
   */
  texts?: Map<string, TextTable> | null;
  /** Where it is (null for a kind that is not placed) */
  place: Place | null;
  /** Whether it was deleted (a tombstone) */
  deleted: boolean;
  /** The write that made it (or the attach it is a row of) */
  created: Revision;
  /** The write that replaced the document since (the default last write from then on) */
  base: Revision | null;
  /**
   * The last write of what was written after the record was made: field names, `$place` and
   * `$deleted`. The others were last written by {@link base}, or else {@link created}
   */
  writes: Map<string, Revision>;
  /**
   * The name of the attach it is a row of (null when it is not one). A row stays a row of its
   * attach when the attach is detached, and is not live while it is
   */
  block: string | null;
  /**
   * Gives up the shapes of the record to who copies it to write it, when no one else holds them: a
   * record made anew at each read, read from a row. It makes them again when it is read after
   * (optional; undefined when the shapes are shared)
   *
   * @param except - Fields whose shapes are not needed: they may be left out
   */
  takeShapes?(except?: ReadonlySet<string>): Map<string, Shape> | undefined;
  /** Gives up the shape of one field as {@link takeShapes} does, the others not read (optional) */
  takeShape?(field: string): Shape | undefined;
  /**
   * The value a reader sees of a field, that of its shape for one that holds a shape, read without
   * making the shape (optional: {@link valueOfField})
   */
  getValue?(field: string): Value | undefined;
}

/** The value a reader sees of a field of a record (undefined for none), whether it is a shape or not */
export function valueOfField(r: DocumentRecord, field: string): Value | undefined {
  if (r.getValue) return r.getValue(field);
  const shape = r.shapes.get(field);
  return shape ? shapeValue(shape) : r.fields.get(field);
}

/**
 * What a record is apart from the values of its fields, read without making the record (a row of
 * a block is not made into a record to read it)
 */
export interface RecordHead {
  /** Its kind */
  readonly kind: string;
  /** The record it is placed under (null at the root, or for a kind that is not placed) */
  readonly parent: string | null;
  /** Whether it was deleted (a tombstone) */
  readonly deleted: boolean;
  /** The name of the attach it is a row of (null when it is not one) */
  readonly block: string | null;
  /** Whether a field of it holds a shape */
  hasShape(field: string): boolean;
}

/** The head of a record (undefined for none) */
export function headOf(r: DocumentRecord | undefined): RecordHead | undefined {
  return r && new HeadOfRecord(r);
}

/** The head of a record: where it is is read when it is asked for */
class HeadOfRecord implements RecordHead {
  readonly #record: DocumentRecord;

  constructor(r: DocumentRecord) {
    this.#record = r;
  }

  get kind(): string {
    return this.#record.kind;
  }

  get parent(): string | null {
    return this.#record.place?.parent ?? null;
  }

  get deleted(): boolean {
    return this.#record.deleted;
  }

  get block(): string | null {
    return this.#record.block;
  }

  hasShape(field: string): boolean {
    return this.#record.shapes.has(field);
  }
}

/**
 * An attach made once: the rows of a block added as records under a name, the id of its first
 * record (the protocol, section 7.2). One block may be attached under many names
 */
export interface BlockState {
  /** The name of the attach (the id of its first record), by which operations name it */
  readonly name: string;
  /** The name of the block whose rows give the values of its records */
  readonly block: string;
  /** The kind of its records */
  readonly kind: string;
  /** The writer of the ids of its records */
  readonly writer: string;
  /** The number of its first record */
  readonly first: number;
  /** The number of its records */
  readonly count: number;
  /** The row of the block the first of its rows is: row `i` holds the values of row `row + i` */
  readonly row: number;
  /** The parent of its records (null for the root) */
  parent: string | null;
  /** The key its records follow */
  key: string;
  /** Whether it is attached (false once detached) */
  attached: boolean;
  /** The last attach or detach */
  revision: Revision;
}

/**
 * The state of a document the rules read and write: its records, its blocks and the serial of
 * the last batch applied
 *
 * {@link MemoryRulesState} keeps it in memory. A product may keep it as it keeps its document
 * (in columns, for instance): a record is the values of its fields, the last write of each target
 * written after it was made ({@link DocumentRecord.writes}), the elements of its shapes with their
 * ids and tombstones, and its own tombstone. The rows of a block are records like any other once
 * the block is attached; `recordOfBlockRow` and `blockRowOfRecord` read a row of a block as a
 * record and write a record as a row. A state may take the rows an attach puts whole
 * ({@link putAttachedRows}) and make the record of a row only when it is read, so that an import
 * of many rows is not made into as many records.
 *
 * The rules never change an object they read from the state: they make their own copy of a
 * record or a block they change, and put it once the batch is applied (a batch skipped whole
 * puts nothing). An object the rules put is not changed after it
 */
export interface RulesState {
  /** The serial of the last batch applied (0 for none) */
  serial: number;
  /** A record (undefined when there is none, a tombstone being one) */
  getRecord(id: string): DocumentRecord | undefined;
  /** Puts a record, or takes it away (undefined) */
  putRecord(id: string, record: DocumentRecord | undefined): void;
  /**
   * What an extension keeps of the records whose values it gave up (the protocol, section 22):
   * undefined for none, and in a state that never held any. An object put is not changed after it
   */
  givenUp?: GivenUp | undefined;
  /**
   * Takes away many records at once: {@link getRecord} gives none of them from then on (optional;
   * each is taken away with {@link putRecord} without it). A state may let go of the memory of their
   * values later. The records are among those the state holds
   */
  takeRecords?(records: RecordSet): void;
  /**
   * The records that are not live, tombstones and those under one or of a detached attach among them
   * (optional; every record is looked at without it, {@link hiddenRecords})
   */
  listHiddenRecords?(): RecordSet;
  /** The ids of the records placed under `parent` (null for the root), in any order */
  listChildIds(parent: string | null): Iterable<string>;
  /**
   * The ids of the records placed under `parent` with their keys, as columns: the ids
   * {@link listChildIds} gives, and the key of the place of the record of each (optional; the records
   * are read without it). It makes no record: a state that keeps its records as rows reads the
   * keys of many of them at once
   */
  listChildKeys?(parent: string | null): ChildKeys;
  /**
   * The place of a record, as the record gives it, without making the record (optional; the record
   * is read without it): undefined when there is no record
   */
  getPlace?(id: string): Place | null | undefined;
  /** The ids of every record, in any order */
  listRecordIds(): Iterable<string>;
  /** An attach made once, by its name (undefined when none was) */
  getBlock(name: string): BlockState | undefined;
  /** Puts the state of an attach by its name, or takes it away (undefined) */
  putBlock(name: string, block: BlockState | undefined): void;
  /** The names of the attaches, in any order */
  listBlockNames(): Iterable<string>;
  /**
   * The attach made once, attached or detached, whose ids of rows overlap a run of numbers of a
   * writer: the one of the lowest numbers when several do, undefined when none does (optional;
   * every attach is looked at without it)
   */
  getOverlappingAttach?(writer: string, first: number, count: number): BlockState | undefined;
  /**
   * Whether there may be a record of an id of a run of numbers of a writer, a tombstone and a row
   * of an attach being ones: false tells there is none, and true that the records are to be asked
   * for one by one (optional; they are without it)
   */
  canHoldRecords?(writer: string, first: number, count: number): boolean;
  /**
   * Puts the rows an attach put as records whole, without making a record per row (optional).
   * Row `i` of `rows`, for each bit `i` set in `which` (bit `i % 8` of byte `i >> 3`), is from then
   * on the record {@link AttachedRows.getRecord}, in place of a record of its id, until a record of
   * its id is put ({@link putRecord}); the rows put again under the name of their attach replace
   * the ones put before. The state keeps its own copy of `which`. The rules put each row as a
   * record in a state without it
   */
  putAttachedRows?(rows: AttachedRows, which: Uint8Array): void;
  /**
   * Puts rows of a snapshot as records whole, without making a record per row (optional): each row
   * is from then on the record {@link SnapshotRows.getRecord}, until a record of its id is put
   * ({@link putRecord}). The state holds no record of their ids. A state without it takes each row as a record
   */
  putSnapshotRows?(rows: SnapshotRows): void;
  /**
   * An estimate of the bytes of the revisions the state keeps (the protocol, section 5.5), for
   * the memory a product counts (optional)
   */
  estimateRevisionBytes?(): number;
  /**
   * What a record is apart from the values of its fields, without making a row of a block into a
   * record (optional; the rules read the record without it)
   */
  getRecordHead?(id: string): RecordHead | undefined;
  /**
   * The rows an attach put whole ({@link putAttachedRows}), by the name of the attach: what its
   * block makes of each row, which a record of a row is read against (undefined when the state
   * does not keep them)
   */
  getAttachedRows?(block: string): AttachedRows | undefined;
  /**
   * The rows of an attach (by its name), of the indexes from `first` to `first + count - 1`, whose
   * record is not what the block makes of the row in what it is (a tombstone, under another
   * parent, without a shape field the row has or with one it has not, or taken away), sorted: the
   * others are as their block made them, so the rules decide alike of them. Undefined when the
   * state does not know (optional; the rules read the rows one by one without it)
   */
  listChangedRows?(block: string, first: number, count: number): readonly number[] | undefined;
  /**
   * The row of an attach a record read of the state is (`block` is the name of the attach), when
   * it is what the block made of the row (nothing written of it since the attach): a previous
   * value of it is then kept as a reference to the row, and read again with {@link getOriginalRows}.
   * Undefined for any other record, and for a record the state did not give as it is (optional;
   * previous values are kept whole without it)
   */
  getBlockRow?(
    id: string,
    record: DocumentRecord,
  ):
    | {
        /** The name of the attach */
        readonly block: string;
        /** The number of the row in the attach */
        readonly row: number;
      }
    | undefined;
  /**
   * The rows of an attach (by its name) as its first attach made them, read again from the source
   * of the blocks by the name of its block (undefined when they cannot be). Given with
   * {@link getBlockRow}
   */
  getOriginalRows?(block: string): AttachedRows | undefined;
  /**
   * Folds records the state was given one by one into columns, one page of them at most: whether
   * more are to be folded (optional). Nothing of the document changes. A state holds no clock: who
   * applies the batches tells it when to fold (`Connection` does)
   */
  foldRecords?(schema: Schema): boolean;
  /**
   * The number of the records {@link foldRecords} is to fold (optional). A record that cannot be
   * folded may be counted until the state tried to
   */
  readonly unfoldedCount?: number;
}

/**
 * The rows of a block, read one at a time: a source of the blocks need not make every row of a
 * block at once, and an attach reads a row only when its record is read
 */
export interface BlockRows {
  /** The number of rows of the block */
  readonly count: number;
  /**
   * The values of the fields of the row at `index` (0 to `count - 1`)
   *
   * @throws TsuzuriError (`blockRow`) when the row does not read as a record of the kind of the
   *   block: the record of an attach of it holds no field (the protocol, section 7.2)
   */
  getRow(index: number): Readonly<Record<string, Value>>;
  /**
   * The indexes of the rows from `first` to `first + count - 1` (rows the block has) whose value of
   * a field is not a shape of it (none, null, or not the points of a shape), sorted (optional). A
   * source that holds the field as a column knows them without making the rows; without it, every
   * row of an attach is read once, the first time they are asked for
   * ({@link AttachedRows.listRowsWithoutShape}). Many attaches may take the rows of one block, each asking
   * for its own
   */
  listRowsWithoutShape?(field: string, first: number, count: number): readonly number[];
}

/** Rows of {@link SnapshotRows} that follow each other, under one parent */
export interface ParentRun {
  /** The parent of the rows (null for the root) */
  readonly parent: string | null;
  /** The number of the rows */
  readonly count: number;
}

/**
 * Rows read from a block of a snapshot, as records made only when they are read
 * ({@link RulesState.putSnapshotRows}). A record of a row may be anything a record is: its ids
 * are in runs, in the order of the rows, that tell nothing of the number of a row in its attach
 */
export interface SnapshotRows {
  /** The parents of the rows, as runs in the order of the rows that cover every row */
  readonly parents: readonly ParentRun[];
  /** The number of the rows */
  readonly count: number;
  /**
   * The ids of the rows, as runs in the order of the rows; a run of the number 0 is the opaque id
   * of one row, in place of its writer
   */
  readonly runs: readonly RecordRun[];
  /** The head of row `i`, read without making its record */
  getHead(i: number): RecordHead;
  /** The record of row `i`: a new object at each call */
  getRecord(i: number): DocumentRecord;
}

/**
 * The rows an attach put, as records made only when they are read
 * ({@link RulesState.putAttachedRows}): row `i` is the record of the id of the writer of the
 * attach and the number `first + i`, of the kind of the attach, under its parent with the key of
 * the attach followed by the suffix of `i`, made by the attach (its `revision` as attached), its
 * fields those of row `row + i` of the block, and its shapes with the element ids of the writer of the
 * attach and the batch 0 (the protocol, section 3.3)
 */
export class AttachedRows {
  /** The attach as it was made (its `revision` is the attach, which made the rows) */
  readonly block: Readonly<BlockState>;
  /**
   * The fields of each row, by its number in the attach, as the source of the blocks gives them (a
   * row read when asked for)
   */
  readonly rows: BlockRows;
  readonly #schema: Schema;
  /** The start of the ids of the rows (the writer of the attach, checked once) */
  readonly #prefix: string;

  /**
   * The rows are those the attach decides (the protocol, section 7.2): `count` of the block from
   * its row `row`, row `i` with the fields of row `row + i` of `rows` when it has that row and the
   * row reads as a record of the kind, and no field otherwise. The other rows of `rows` are not read
   *
   * @param schema - The schema the fields of the rows are read by
   * @param block - The attach as it was made
   * @param rows - The fields of each row of its block, as the source of the blocks gives them
   */
  constructor(schema: Schema, block: Readonly<BlockState>, rows: BlockRows) {
    this.#schema = schema;
    this.#prefix = `${recordId(block.writer, 0).slice(0, -1)}`;
    this.block = Object.freeze({ ...block });
    this.rows = rowsOfAttach(rows, block.row, block.count);
  }

  /** The id of row `i` */
  getId(i: number): string {
    return this.#prefix + base32(this.block.first + i);
  }

  /** The row of a record id (-1 when the id is not one of a row of the attach) */
  indexOf(id: string): number {
    const p = parseRecordId(id);
    const b = this.block;
    if (!p || p.writer !== b.writer || p.number < b.first || p.number >= b.first + b.count) {
      return -1;
    }
    return p.number - b.first;
  }

  /** The head of row `i`, read without making its record */
  getHead(i: number): RecordHead {
    const b = this.block;
    return {
      kind: b.kind,
      parent: b.parent,
      deleted: false,
      block: b.name,
      hasShape: (field) => this.hasShape(i, field),
    };
  }

  /** Whether the record of row `i` has a shape field (as the row gives it) */
  hasShape(i: number, field: string): boolean {
    const v = this.rows.getRow(i)[field];
    if (v === undefined || v === null) return false;
    const f = fieldSchemaOf(this.#schema, this.block.kind, field);
    return f.merge === 'shape' && pointsOf(v, f.points ?? null) !== undefined;
  }

  /** The rows without each shape field, read once */
  readonly #without = new Map<string, readonly number[]>();

  /**
   * The rows whose record has not a shape field, sorted: as the source tells them, or read once for
   * each field
   */
  listRowsWithoutShape(field: string): readonly number[] {
    let out = this.#without.get(field);
    if (!out && this.rows.listRowsWithoutShape) {
      out = this.rows.listRowsWithoutShape(field, 0, this.block.count);
      this.#without.set(field, out);
    }
    if (!out) {
      const list: number[] = [];
      for (let i = 0; i < this.block.count; i++) if (!this.hasShape(i, field)) list.push(i);
      out = list;
      this.#without.set(field, out);
    }
    return out;
  }

  /**
   * Whether a record of row `i` is what the block makes of the row in what it is: neither a
   * tombstone nor under another parent, of the kind of the block, with the shape fields the row
   * gives and no other
   */
  hasSameHead(i: number, r: DocumentRecord): boolean {
    const b = this.block;
    if (r.deleted || r.kind !== b.kind || r.block !== b.name) return false;
    if ((r.place?.parent ?? null) !== b.parent) return false;
    const row = this.rows.getRow(i);
    let shapes = 0;
    for (const k in row) {
      if (!Object.hasOwn(row, k)) continue;
      const v = row[k];
      if (v === undefined || v === null) continue;
      const f = fieldSchemaOf(this.#schema, b.kind, k);
      if (f.merge !== 'shape' || pointsOf(v, f.points ?? null) === undefined) continue;
      if (!r.shapes.has(k)) return false;
      shapes++;
    }
    return shapes === r.shapes.size;
  }

  /** The record of row `i`: a new object at each call, its values read when they are asked for */
  getRecord(i: number): DocumentRecord {
    return new BlockRowRecord(this.#schema, this.block, this.getId(i), i, this.rows);
  }
}

/** A row that does not read as a record of the kind of its block: its record holds no field */
const NO_FIELDS: Readonly<Record<string, Value>> = Object.freeze({});

/**
 * The rows of a block as an attach of `count` rows from row `row` decides them (the protocol,
 * section 7.2), by their numbers in the attach: a row the block does not have, or that does not
 * read as a record of the kind of the block, holds no field, and the rows the attach does not count
 * are not read
 */
function rowsOfAttach(rows: BlockRows, row: number, count: number): BlockRows {
  const read = (index: number): Readonly<Record<string, Value>> => {
    if (row + index >= rows.count) return NO_FIELDS;
    try {
      return rows.getRow(row + index);
    } catch (err) {
      if (err instanceof TsuzuriError && err.code === 'blockRow') return NO_FIELDS;
      throw err;
    }
  };
  const without = rows.listRowsWithoutShape;
  if (!without) return { count, getRow: read };
  const rowsWithoutShape = (field: string, first: number, n: number): readonly number[] => {
    // The source is asked of the rows it has only: those it does not have hold no shape
    const has = Math.max(0, Math.min(n, rows.count - row - first));
    const told = has > 0 ? without.call(rows, field, row + first, has) : [];
    if (row === 0 && has === n) return told;
    const out = told.map((i) => i - row);
    for (let i = has; i < n; i++) out.push(first + i);
    return out;
  };
  return { count, getRow: read, listRowsWithoutShape: rowsWithoutShape };
}

/**
 * The record of a row of a block: its fields and its shapes are read of the row each when it is
 * first asked for, so a delete of the row or a write of a field reads no shape
 */
class BlockRowRecord implements DocumentRecord {
  readonly kind: string;
  place: Place | null;
  deleted = false;
  created: Revision;
  base: Revision | null = null;
  writes = new Map<string, Revision>();
  block: string | null;
  #fields: Map<string, Value> | null = null;
  #shapes: Map<string, Shape> | null = null;

  constructor(
    readonly schema: Schema,
    readonly rowBlock: Readonly<BlockState>,
    readonly id: string,
    readonly row: number,
    readonly rows: BlockRows,
  ) {
    this.kind = rowBlock.kind;
    this.place = { parent: rowBlock.parent, key: rowKey(rowBlock.key, row) };
    this.created = rowBlock.revision;
    this.block = rowBlock.name;
  }

  /** The fields of the row that are not shapes, or the shapes of those that are */
  #read(shapes: boolean): void {
    const b = this.rowBlock;
    const fields = new Map<string, Value>();
    const made = new Map<string, Shape>();
    for (const [k, v] of Object.entries(this.rows.getRow(this.row))) {
      const f = fieldSchemaOf(this.schema, b.kind, k);
      const merged = f.merge === 'shape' && v !== null;
      if (merged && pointsOf(v, f.points ?? null) !== undefined) {
        if (!shapes) continue;
        const shape = shapeFromValue(v, f.points ?? null, b.writer, 0);
        if (shape) made.set(k, shape);
      } else if (!shapes) {
        fields.set(k, v);
      }
    }
    if (shapes) this.#shapes = made;
    else this.#fields = fields;
  }

  get fields(): Map<string, Value> {
    if (!this.#fields) this.#read(false);
    return this.#fields as Map<string, Value>;
  }

  set fields(fields: Map<string, Value>) {
    this.#fields = fields;
  }

  get shapes(): Map<string, Shape> {
    if (!this.#shapes) this.#read(true);
    return this.#shapes as Map<string, Shape>;
  }

  set shapes(shapes: Map<string, Shape>) {
    this.#shapes = shapes;
  }

  /** Gives up its shapes to who copies it: it is made anew at each read, and reads them again */
  takeShapes(): Map<string, Shape> | undefined {
    const shapes = this.shapes;
    this.#shapes = null;
    return shapes;
  }
}

/**
 * Writes the value of a field of a record (a shape field as its shape, with the element ids of a
 * write), or takes it away (undefined)
 */
export function putFieldValue(
  schema: Schema,
  r: DocumentRecord,
  field: string,
  v: Value | undefined,
  ids: { readonly writer: string; readonly batchNumber: number },
): void {
  // Only a field that merges as a shape holds one: the shapes of the others are not read
  const f = fieldSchemaOf(schema, r.kind, field);
  const merged = f.merge === 'shape';
  // What the field held is read only for the revisions by names, which an extension adds
  const keepsNamed = merged && extensionsOf(schema).shapeRevisions.size > 0;
  const named = keepsNamed ? (r.shapes.get(field)?.named ?? null) : null;
  dropKey(r.fields, field);
  if (merged) dropKey(r.shapes, field);
  // A whole write of a text makes new characters and keeps no table of those before it
  if (r.texts?.has(field)) {
    const texts = new Map(r.texts);
    texts.delete(field);
    r.texts = texts.size > 0 ? texts : null;
  }
  if (v === undefined) return;
  if (merged && v !== null) {
    const shape = shapeFromValue(v, f.points ?? null, ids.writer, ids.batchNumber);
    if (shape) {
      shape.named = named;
      r.shapes.set(field, shape);
      return;
    }
  }
  r.fields.set(field, v);
}

/** The rows an attach put whole, with a bit set for each that is a record still */
interface AttachedRowsEntry {
  readonly rows: AttachedRows;
  readonly bits: Uint8Array;
  set: number;
}

/** The rows put whole that are records still, by the name of their attach */
class AttachedRowsIndex {
  readonly #entries = new Map<string, AttachedRowsEntry>();
  /** The entries by the runs of the ids of their rows */
  readonly #runs = new RunTable<AttachedRowsEntry>();
  /** The entries by the parent of their rows */
  readonly #parents = new Map<string | null, Set<AttachedRowsEntry>>();

  put(rows: AttachedRows, which: Uint8Array): void {
    const { bits, set } = copyBits(which, rows.block.count);
    this.#delete(rows.block.name);
    if (set === 0) return;
    const entry = { rows, bits, set };
    this.#entries.set(rows.block.name, entry);
    this.#runs.put(rows.block, entry);
    const { parent } = rows.block;
    const siblings = this.#parents.get(parent);
    if (siblings) siblings.add(entry);
    else this.#parents.set(parent, new Set([entry]));
  }

  #delete(name: string): void {
    const entry = this.#entries.get(name);
    if (!entry) return;
    const { writer, first, parent } = entry.rows.block;
    this.#entries.delete(name);
    this.#runs.delete(writer, first);
    const siblings = this.#parents.get(parent);
    siblings?.delete(entry);
    if (siblings?.size === 0) this.#parents.delete(parent);
  }

  /** The entry and the row of an id that is a record still */
  #find(id: string): { rows: AttachedRows; i: number; entry: AttachedRowsEntry } | undefined {
    const entry = this.#runs.of(id);
    if (!entry) return undefined;
    const i = entry.rows.indexOf(id);
    return bitOf(entry.bits, i) ? { rows: entry.rows, i, entry } : undefined;
  }

  has(id: string): boolean {
    return this.#entries.size > 0 && this.#find(id) !== undefined;
  }

  /** Whether a row of the ids of a run of numbers of a writer is put whole */
  overlaps(writer: string, first: number, count: number): boolean {
    return this.#runs.over(writer, first, count) !== undefined;
  }

  /** The rows put whole an id is one of, with a copy of the bits of those that are records still */
  entryOf(id: string): [AttachedRows, Uint8Array] | undefined {
    const e = this.#runs.of(id);
    return e && [e.rows, e.bits.slice()];
  }

  record(id: string): DocumentRecord | undefined {
    if (this.#entries.size === 0) return undefined;
    const at = this.#find(id);
    return at?.rows.getRecord(at.i);
  }

  head(id: string): RecordHead | undefined {
    if (this.#entries.size === 0) return undefined;
    const at = this.#find(id);
    return at?.rows.getHead(at.i);
  }

  /** Takes a row out (a record of its id is put, or it is taken away); whether it was in */
  take(id: string): boolean {
    if (this.#entries.size === 0) return false;
    const at = this.#find(id);
    if (!at) return false;
    const { rows, i, entry } = at;
    clearBit(entry.bits, i);
    if (--entry.set === 0) this.#delete(rows.block.name);
    return true;
  }

  /** The ids of the rows that are records still, those under a parent when it is given */
  *ids(parent?: string | null): Iterable<string> {
    const entries = parent === undefined ? this.#entries.values() : this.#parents.get(parent);
    for (const e of entries ?? []) {
      for (let i = 0; i < e.rows.block.count; i++) if (bitOf(e.bits, i)) yield e.rows.getId(i);
    }
  }

  /** The rows put whole, with a copy of the bits of those that are records still */
  *entries(): Iterable<[AttachedRows, Uint8Array]> {
    for (const e of this.#entries.values()) yield [e.rows, e.bits.slice()];
  }

  /** The number of rows that are records still */
  get size(): number {
    let n = 0;
    for (const e of this.#entries.values()) n += e.set;
    return n;
  }

  clear(): void {
    this.#entries.clear();
    this.#runs.clear();
    this.#parents.clear();
  }
}

/**
 * Makes a replace the last write of every target of a record (the protocol, section 8.9). The
 * characters of a text written whole have the ids of its last write, which the replace takes
 * away: such a text keeps the table of its characters, so that their ids stay. Its shapes and its
 * tables are changed in place: they are to be the record's own
 */
export function lastWrittenByReplace(schema: Schema, r: DocumentRecord, me: Revision): void {
  let texts: Map<string, TextTable> | null = null;
  for (const [field, t] of r.texts ?? []) {
    const own = cloneText(t);
    for (const c of own.characters) {
      c.created = null;
      c.revision = null;
    }
    if (!texts) texts = new Map();
    texts.set(field, own);
  }
  for (const [field, w] of r.writes) {
    if (texts?.has(field) || fieldSchemaOf(schema, r.kind, field).merge !== 'text') continue;
    const v = r.fields.get(field);
    if (typeof v !== 'string' || v.length === 0) continue;
    if (!texts) texts = new Map();
    texts.set(field, tableOfWhole(v, w));
  }
  if (texts || r.texts) r.texts = texts;
  r.base = me;
  r.writes.clear();
  for (const s of r.shapes.values()) {
    s.named = null;
    for (const n of walk(s)) {
      n.created = null;
      n.revision = null;
    }
  }
}

/** A deep copy of a record */
export function cloneRecord(r: DocumentRecord): DocumentRecord {
  const shapes = new Map<string, Shape>();
  for (const [k, s] of r.shapes) shapes.set(k, cloneShape(s));
  return {
    id: r.id,
    kind: r.kind,
    fields: new Map(r.fields),
    shapes,
    place: r.place,
    deleted: r.deleted,
    created: r.created,
    base: r.base,
    writes: new Map(r.writes),
    block: r.block,
    texts: cloneTexts(r.texts),
  };
}

/** The records a record written over holds under it before it reads them whole */
const RECORDS_UNDER = 3;

/** What a record that read the records under it holds under it: nothing is read from it */
const NO_RECORD = Object.freeze({}) as DocumentRecord;

/**
 * A record to write over another: it holds what was written of it, and reads the rest of the record
 * underneath when it is asked for, so that a write of one field reads no other field and no shape.
 * Its shapes are the objects of the record underneath, unless it gave them up: who changes a shape
 * another record holds takes a copy of it first ({@link cloneShape}). The record underneath is read
 * later than this copy is made, so it stays what it is meanwhile. A record written over many times
 * before anything reads it would hold every record under it: the one written over
 * {@link RECORDS_UNDER} records reads them whole, but for shapes no one read, and lets them go
 */
class RecordOver implements DocumentRecord {
  readonly id: string;
  readonly kind: string;
  deleted: boolean;
  created: Revision;
  base: Revision | null;
  block: string | null;
  #under: DocumentRecord;
  /** The records under this one that it holds */
  readonly #depth: number;
  #place: Place | null | undefined = undefined;
  #fields: Map<string, Value> | null = null;
  #shapes: Map<string, Shape> | null = null;
  #writes: Map<string, Revision> | null = null;
  /** The tables of its texts, when read or written (undefined until then) */
  #texts: Map<string, TextTable> | null | undefined = undefined;
  /** The shapes the record underneath gave up */
  #own: ReadonlySet<Shape> | null = null;

  constructor(r: DocumentRecord) {
    this.id = r.id;
    this.kind = r.kind;
    this.deleted = r.deleted;
    this.created = r.created;
    this.base = r.base;
    this.block = r.block;
    this.#under = r;
    this.#depth = r instanceof RecordOver ? r.#depth + 1 : 1;
    if (this.#depth <= RECORDS_UNDER) return;
    this.#place = r.place;
    this.#fields = new Map(r.fields);
    this.#writes = new Map(r.writes);
    this.#texts = r.texts ? new Map(r.texts) : null;
    this.#depth = 0;
    // The shapes no record read stay unread, under the record that makes them when they are asked
    // for: a shape takes many times what its row takes
    let holder = r;
    while (holder instanceof RecordOver && !holder.#shapes) holder = holder.#under;
    this.#under = holder;
    if (holder instanceof RecordOver) {
      this.#shapes = new Map(holder.#shapes);
      this.#under = NO_RECORD;
    }
  }

  get place(): Place | null {
    if (this.#place === undefined) this.#place = this.#under.place;
    return this.#place;
  }

  set place(place: Place | null) {
    this.#place = place;
  }

  get fields(): Map<string, Value> {
    if (!this.#fields) {
      const under = this.#under;
      this.#fields = new LazyMap<string, Value>(
        (field) => under.fields.get(field),
        (known) => entriesBut(under.fields, known),
      );
    }
    return this.#fields;
  }

  set fields(fields: Map<string, Value>) {
    this.#fields = fields;
  }

  get shapes(): Map<string, Shape> {
    this.#shapes ??= this.#shapesOver(this.#under);
    return this.#shapes;
  }

  /** The shapes of the record underneath: each is read when it is asked for, if that record can */
  #shapesOver(under: DocumentRecord): Map<string, Shape> {
    const own = new Set<Shape>();
    if (under.takeShape) {
      this.#own = own;
      return new LazyMap<string, Shape>(
        (field) => {
          const shape = under.takeShape?.(field);
          if (shape) own.add(shape);
          return shape;
        },
        (known) => {
          const shapes = under.takeShapes?.(known) ?? new Map<string, Shape>();
          for (const shape of shapes.values()) own.add(shape);
          return shapes;
        },
      );
    }
    if (under instanceof RecordOver) {
      return new LazyMap<string, Shape>(
        (field) => under.shapes.get(field),
        (known) => entriesBut(under.shapes, known),
      );
    }
    const given = under.takeShapes?.();
    for (const shape of given?.values() ?? []) own.add(shape);
    if (given) this.#own = own;
    return given ?? new Map(under.shapes);
  }

  set shapes(shapes: Map<string, Shape>) {
    this.#shapes = shapes;
  }

  get writes(): Map<string, Revision> {
    this.#writes ??= new Map(this.#under.writes);
    return this.#writes;
  }

  set writes(writes: Map<string, Revision>) {
    this.#writes = writes;
  }

  /**
   * The tables of its texts: the map is its own, the tables those of the record underneath until
   * who changes one takes a copy of it ({@link cloneText})
   */
  get texts(): Map<string, TextTable> | null {
    if (this.#texts === undefined) {
      const under = this.#under.texts;
      this.#texts = under && under.size > 0 ? new Map(under) : null;
    }
    return this.#texts;
  }

  set texts(texts: Map<string, TextTable> | null | undefined) {
    this.#texts = texts ?? null;
  }

  getValue(field: string): Value | undefined {
    const [shapes, fields] = [this.#shapes, this.#fields];
    // What was read or written of the field is what this record holds of it: else it is underneath
    const known = (shapes && isKeyRead(shapes, field)) || (fields && isKeyRead(fields, field));
    if (!known) return valueOfField(this.#under, field);
    const shape = this.shapes.get(field);
    return shape ? shapeValue(shape) : this.fields.get(field);
  }

  /** Whether no other record holds a shape of this one */
  owns(shape: Shape): boolean {
    return this.#own?.has(shape) === true;
  }
}

/** Whether a record is the only one that holds a shape it holds: it needs no copy to change it */
export function ownsShape(r: DocumentRecord, shape: Shape): boolean {
  return r instanceof RecordOver && r.owns(shape);
}

/** A write of one value to a field of many records, applied to each record when it is read */
export interface ManyWrite {
  /** The records it writes */
  readonly set: RecordSet;
  /** The field it writes */
  readonly field: string;
  /** Whether it writes a value (a field taken away when it does not) */
  readonly has: boolean;
  /** The value it writes */
  readonly value: Value | undefined;
  /** The write, as the last write of the field of each record */
  readonly write: Revision;
  /** The schema of the document */
  readonly schema: Schema;
}

/** A {@link ManyWrite} an overlay keeps, and the records it no longer reads it for */
interface HeldManyWrite {
  readonly many: ManyWrite;
  /** The number of the records of its set */
  readonly count: number;
  readonly left: Set<string>;
}

/** A record with a write of many records applied: the record itself when it changes nothing */
function withManyWrite(r: DocumentRecord, m: ManyWrite): DocumentRecord {
  const current = r.fields.get(m.field);
  const same = m.has
    ? current !== undefined && isSameValue(current, m.value as Value)
    : current === undefined;
  if (same) return r;
  const out = new RecordOver(r);
  writeMany(out, m);
  return out;
}

/** Writes a write of many records to a record of the writer's own */
function writeMany(r: DocumentRecord, m: ManyWrite): void {
  putFieldValue(m.schema, r, m.field, m.has ? m.value : undefined, m.write);
  r.writes.set(m.field, m.write);
}

/** A copy of the state of an attach */
export function cloneBlock(b: BlockState): BlockState {
  return { ...b };
}

/** The key of the root in the indexes */
const ROOT_KEY = '\u0000root';

function parentKey(parent: string | null): string {
  return parent ?? ROOT_KEY;
}

/** The children of each parent, kept as records are put */
class ChildIndex {
  readonly #children = new Map<string, Set<string>>();

  add(id: string, place: Place | null): void {
    if (!place) return;
    const k = parentKey(place.parent);
    let set = this.#children.get(k);
    if (!set) {
      set = new Set();
      this.#children.set(k, set);
    }
    set.add(id);
  }

  remove(id: string, place: Place | null): void {
    if (!place) return;
    this.#children.get(parentKey(place.parent))?.delete(id);
  }

  of(parent: string | null): Iterable<string> {
    return this.#children.get(parentKey(parent)) ?? [];
  }

  clear(): void {
    this.#children.clear();
  }
}

/**
 * The ids of the children of a parent and the keys of their places, as columns: `keys[i]` is the
 * key of the place of `ids[i]` (`''` for a record without a place)
 */
export interface ChildKeys {
  /** The ids of the children */
  readonly ids: readonly string[];
  /** The key of the child at the same index */
  readonly keys: readonly string[];
}

/**
 * The state of a document in memory. The rows an attach put are kept whole (the fields the source
 * of the blocks gave), and made into records when they are read
 */
export class MemoryRulesState implements RulesState {
  serial = 0;
  givenUp: GivenUp | undefined = undefined;
  readonly #records = new RecordMap<DocumentRecord>();
  readonly #children = new ChildIndex();
  readonly #blocks = new Map<string, BlockState>();
  /** The attaches by the runs of the ids of their rows */
  readonly #blockRuns = new RunTable<BlockState>();
  readonly #rows = new AttachedRowsIndex();
  /** The rows of a snapshot put whole, and those of the records folded */
  readonly #snapshotRows = new SnapshotRowsIndex();
  /** The records to be folded */
  readonly #folder: RecordFolder;
  /** The rows each attach it holds was put with, when it was put with them */
  readonly #sources = new SourceRows();
  /** The rows of each block that are not as the block made them ({@link listChangedRows}) */
  readonly #apart = new Map<string, Set<number>>();

  /**
   * @param schema - The schema of the document, which tells the records that can be folded
   *   ({@link unfoldedCount}): it is read of {@link foldRecords} when omitted
   */
  constructor(schema?: Schema) {
    this.#folder = new RecordFolder(schema ?? null);
  }

  getRecord(id: string): DocumentRecord | undefined {
    return this.#records.get(id) ?? this.#rows.record(id) ?? this.#snapshotRows.record(id);
  }

  getRecordHead(id: string): RecordHead | undefined {
    const r = this.#records.get(id);
    return r ? headOf(r) : (this.#rows.head(id) ?? this.#snapshotRows.head(id));
  }

  getAttachedRows(block: string): AttachedRows | undefined {
    return this.#sources.get(block);
  }

  listChangedRows(block: string, first: number, count: number): readonly number[] | undefined {
    if (!this.#sources.has(block)) return undefined;
    const set = this.#apart.get(block);
    if (!set || set.size === 0) return [];
    const out: number[] = [];
    for (const i of set) if (i >= first && i < first + count) out.push(i);
    return out.sort((a, b) => a - b);
  }

  /** Notes whether a record put of a row is as its block made it */
  #noteApart(id: string, record: DocumentRecord | undefined): void {
    const at = this.#sources.rowOf(id);
    if (!at) return;
    let set = this.#apart.get(at.rows.block.name);
    if (record && at.rows.hasSameHead(at.i, record)) {
      set?.delete(at.i);
      return;
    }
    if (!set) {
      set = new Set();
      this.#apart.set(at.rows.block.name, set);
    }
    set.add(at.i);
  }

  putRecord(id: string, record: DocumentRecord | undefined): void {
    this.#noteApart(id, record);
    this.#rows.take(id);
    this.#snapshotRows.take(id);
    const old = this.#records.get(id);
    if (old) this.#children.remove(id, old.place);
    if (record) {
      this.#records.set(id, record);
      this.#children.add(id, record.place);
    } else {
      this.#records.delete(id);
    }
    this.#folder.note(id, record);
  }

  putAttachedRows(rows: AttachedRows, which: Uint8Array): void {
    for (const old of this.#sources.put(rows)) this.#apart.delete(old.block.name);
    const apart = this.#apart.get(rows.block.name);
    for (let i = 0; i < rows.block.count; i++) {
      if (!bitOf(which, i)) continue;
      apart?.delete(i);
      const id = rows.getId(i);
      this.#snapshotRows.take(id);
      const old = this.#records.get(id);
      if (!old) continue;
      this.#children.remove(id, old.place);
      this.#records.delete(id);
      this.#folder.note(id, undefined);
    }
    this.#rows.put(rows, which);
  }

  putSnapshotRows(rows: SnapshotRows): void {
    this.#snapshotRows.put(rows);
  }

  foldRecords(schema: Schema): boolean {
    const state = this.#foldState;
    for (const page of this.#folder.fold(schema, state)) {
      for (const id of page.ids) {
        const old = this.#records.get(id);
        if (old) {
          this.#children.remove(id, old.place);
          this.#records.delete(id);
        } else {
          this.#snapshotRows.take(id);
        }
      }
      this.#snapshotRows.putFolded(page.rows, page.small);
    }
    this.#snapshotRows.sweep();
    return this.#folder.hasMore(state);
  }

  /** What the folding reads of the state */
  get #foldState(): FoldState {
    const rows = this.#snapshotRows;
    return {
      getRecord: (id) => this.#records.get(id) ?? rows.record(id),
      attachOf: (id) => this.#blockRuns.of(id),
      isRow: (id) => rows.has(id),
      get hasSparse() {
        return rows.hasSparse;
      },
      leaveSparse: (count) => rows.leaveSparse(count),
      leaveSmall: (kind) => rows.leaveSmall(kind),
      cutLoose: (id) => this.#cutLoose(id),
    };
  }

  /**
   * Makes a record that cannot be a row an object that holds all it has. It may be written over a row
   * it reads the rest from, or be a row that is to leave its page: it would keep the page. Returns
   * the number of the elements of its shapes and of the characters of its texts copied
   */
  #cutLoose(id: string): number {
    const old = this.#records.get(id);
    if (old && !(old instanceof RecordOver)) return 0;
    const record = old ?? this.#snapshotRows.record(id);
    if (!record) return 0;
    let own: DocumentRecord;
    try {
      own = cloneRecord(record);
    } catch (error) {
      // A row that cannot be read stays where it is: who reads it is told
      if (error instanceof TsuzuriError) return 0;
      throw error;
    }
    if (!old) {
      this.#snapshotRows.take(id);
      this.#children.add(id, own.place);
    }
    this.#records.set(id, own);
    let copied = 0;
    for (const shape of own.shapes.values()) copied += shape.index.size;
    for (const text of own.texts?.values() ?? []) copied += text.characters.length;
    return copied;
  }

  get unfoldedCount(): number {
    return this.#folder.size;
  }

  /**
   * The number of the rows the state holds in columns, of a snapshot and of the records folded,
   * those a record took the place of included until their page is let go
   */
  get columnRowCount(): number {
    return this.#snapshotRows.rowCount;
  }

  *listChildIds(parent: string | null): Iterable<string> {
    yield* this.#children.of(parent);
    yield* this.#rows.ids(parent);
    yield* this.#snapshotRows.ids(parent);
  }

  *listRecordIds(): Iterable<string> {
    yield* this.#records.keys();
    yield* this.#rows.ids();
    yield* this.#snapshotRows.ids();
  }

  getBlock(name: string): BlockState | undefined {
    return this.#blocks.get(name);
  }

  putBlock(name: string, block: BlockState | undefined): void {
    const before = this.#blocks.get(name);
    if (before) this.#blockRuns.delete(before.writer, before.first);
    if (block) {
      this.#blocks.set(name, block);
      this.#blockRuns.put(block, block);
    } else this.#blocks.delete(name);
    if (this.#sources.keepFor(name, block)) this.#apart.delete(name);
  }

  listBlockNames(): Iterable<string> {
    return this.#blocks.keys();
  }

  getOverlappingAttach(writer: string, first: number, count: number): BlockState | undefined {
    return this.#blockRuns.over(writer, first, count);
  }

  canHoldRecords(writer: string, first: number, count: number): boolean {
    return (
      this.#rows.overlaps(writer, first, count) ||
      this.#snapshotRows.overlaps(writer, first, count) ||
      this.#records.overlaps(writer, first, count)
    );
  }

  /**
   * An estimate of the bytes of the last writes: an entry for each target of a record written
   * after it was made, and each write once, however many records and elements it last wrote (one
   * batch that writes many records, or the attach of a block, is one write). The
   * rows an attach or a snapshot put whole are not counted until they are written
   */
  estimateRevisionBytes(): number {
    const writes = new Set<Revision>();
    let n = 0;
    for (const r of this.#records.values()) {
      n += 16 + r.writes.size * 48;
      writes.add(r.created);
      if (r.base) writes.add(r.base);
      for (const w of r.writes.values()) writes.add(w);
    }
    return n + writes.size * 64;
  }
}

/**
 * Records and blocks written over a state, which the other records and blocks are read through
 * to. The rules write a batch to one, and put what it holds in the state underneath once the
 * batch is applied; a replica shows its waiting batches in one
 */
export class OverlayRulesState implements RulesState {
  readonly #records = new RecordMap<DocumentRecord | null>();
  /** The records it holds under their parents, made when the children are first read */
  #index: ChildIndex | null = null;
  readonly #blocks = new Map<string, BlockState | null>();
  /** The attaches it holds by the runs of the ids of their rows (none for one it took away) */
  readonly #blockRuns = new RunTable<BlockState>();
  /** The rows an attach put whole over the state underneath */
  readonly #rows = new AttachedRowsIndex();
  /** Whether {@link listChangedRows} is read of it: what it holds of the rows of blocks is noted */
  readonly #tellsRows: boolean;
  /** The serial of its own, of a state made over the state underneath (undefined for none) */
  #serial: number | undefined;
  /** What it holds of its own of {@link RulesState.givenUp} (null: it reads that underneath) */
  #givenUp: { readonly value: GivenUp | undefined } | null = null;
  /** The writes of many records kept to apply to each record when it is read */
  #many: HeldManyWrite[] = [];
  /** The rows of the attaches it holds of its own, of those put with them */
  readonly #sources = new SourceRows();
  /**
   * The rows of blocks it holds a record of, each with the record (null for none any more): a row
   * whose record is as the block made it hides what the state underneath holds of it, and one
   * that is not is apart. Which of the two is read when it is asked for ({@link listChangedRows}): an
   * undo of many rows would read every row otherwise
   */
  readonly #heldRows = new Map<
    string,
    Map<number, { readonly rows: AttachedRows; readonly record: DocumentRecord } | null>
  >();
  /**
   * Of a state of its own ({@link constructor}), the rows of blocks it holds a record of that are
   * apart, read when the record is put, as a state does: the rules ask for them at every batch.
   * The other rows it holds a record of are as their block made them
   */
  readonly #apartRows = new Map<string, Set<number>>();

  /**
   * The children of a parent with their keys, and the place of a record, read without making the
   * records: given when the state underneath gives them (the records are read through the overlay
   * otherwise)
   */
  readonly listChildKeys?: (parent: string | null) => ChildKeys;
  readonly getPlace?: (id: string) => Place | null | undefined;

  /**
   * @param options.rowsApart - False when nothing reads {@link listChangedRows} of it: it then reads no
   *   shape of what it holds
   * @param options.serial - The overlay is a state of its own made over the state underneath, of
   *   this serial at first: it keeps its serial. Without it, the serial is the one of the state
   *   underneath
   */
  constructor(
    /** The state it is over */
    readonly under: RulesState,
    options: {
      readonly rowsApart?: boolean;
      readonly serial?: number;
    } = {},
  ) {
    if (under.listChildKeys) this.listChildKeys = (parent) => this.#childKeys(parent);
    if (under.getPlace) this.getPlace = (id) => this.#placeOf(id);
    this.#tellsRows = options.rowsApart !== false;
    this.#serial = options.serial;
  }

  /** The serial of the state underneath, or its own ({@link constructor}) */
  get serial(): number {
    return this.#serial ?? this.under.serial;
  }

  set serial(s: number) {
    // Without a serial of its own, the serial is the one of the state underneath
    if (this.#serial !== undefined) this.#serial = s;
  }

  get givenUp(): GivenUp | undefined {
    return this.#givenUp ? this.#givenUp.value : this.under.givenUp;
  }

  set givenUp(value: GivenUp | undefined) {
    this.#givenUp = { value };
  }

  /** Whether it holds what an extension gave up of its own, which it does not read through */
  get holdsGivenUp(): boolean {
    return this.#givenUp !== null;
  }

  getAttachedRows(block: string): AttachedRows | undefined {
    const own = this.#sources.get(block);
    if (own || !this.#readsUnder(block)) return own;
    return this.under.getAttachedRows?.(block);
  }

  /** Whether the attach it has under a name is that of the state underneath */
  #readsUnder(name: string): boolean {
    const own = this.#blocks.get(name);
    if (!own) return own === undefined;
    const under = this.under.getBlock(name);
    return under !== undefined && sameAttach(own, under);
  }

  getBlockRow(
    id: string,
    record: DocumentRecord,
  ):
    | {
        /** The name of the attach */
        readonly block: string;
        /** The number of the row in the attach */
        readonly row: number;
      }
    | undefined {
    // A record of its own is not one of the state underneath
    if (this.#records.has(id)) return undefined;
    return this.under.getBlockRow?.(id, record);
  }

  getOriginalRows(block: string): AttachedRows | undefined {
    return this.under.getOriginalRows?.(block);
  }

  listChangedRows(block: string, first: number, count: number): readonly number[] | undefined {
    const own = this.#sources.has(block);
    if (!own && !this.#readsUnder(block)) return undefined;
    const under = own ? [] : this.under.listChangedRows?.(block, first, count);
    if (under === undefined) return undefined;
    if (this.#serial !== undefined) {
      const apart = this.#apartRows.get(block);
      if ((!apart || apart.size === 0) && under.length === 0) return under;
      const rows = this.getAttachedRows(block);
      const out = new Set<number>();
      for (const i of under) if (!rows || !this.#records.has(rows.getId(i))) out.add(i);
      for (const i of apart ?? []) if (i >= first && i < first + count) out.add(i);
      return [...out].sort((a, b) => a - b);
    }
    const held = this.#heldRows.get(block);
    if (!held || held.size === 0) return under;
    const out = new Set<number>();
    for (const i of under) if (!held.has(i)) out.add(i);
    for (const [i, kept] of held) {
      if (i < first || i >= first + count) continue;
      if (kept === null || !kept.rows.hasSameHead(i, kept.record)) out.add(i);
    }
    return [...out].sort((a, b) => a - b);
  }

  /** Notes whether a record it holds of a row is as its block made it (undefined: not held) */
  #noteHeld(id: string, record: DocumentRecord | null | undefined): void {
    if (!this.#tellsRows) return;
    const at = this.#sources.rowOf(id) ?? this.#underRow(id);
    if (!at) return;
    const name = at.rows.block.name;
    if (this.#serial !== undefined) {
      let apart = this.#apartRows.get(name);
      if (record === null || (record !== undefined && !at.rows.hasSameHead(at.i, record))) {
        if (!apart) {
          apart = new Set();
          this.#apartRows.set(name, apart);
        }
        apart.add(at.i);
      } else {
        apart?.delete(at.i);
      }
      return;
    }
    let held = this.#heldRows.get(name);
    if (record === undefined) {
      held?.delete(at.i);
      return;
    }
    if (!held) {
      held = new Map();
      this.#heldRows.set(name, held);
    }
    held.set(at.i, record === null ? null : { rows: at.rows, record });
  }

  /**
   * Notes the records it holds of the rows of an attach it forgot as rows of what it has now. Those
   * after its rows noted under its name are of a longer attach underneath: they stay noted
   */
  #noteAgain(rows: AttachedRows): void {
    const { name, writer, first, count } = rows.block;
    const held = this.#heldRows.get(name);
    for (const i of held?.keys() ?? []) if (i < count) held?.delete(i);
    const apart = this.#apartRows.get(name);
    for (const i of apart ?? []) if (i < count) apart?.delete(i);
    for (const id of this.#records.idsIn(writer, first, count)) {
      this.#noteHeld(id, this.#records.get(id));
    }
  }

  /** The rows of the state underneath a record id is of */
  #underRow(id: string): { rows: AttachedRows; i: number } | undefined {
    if (!this.under.getAttachedRows) return undefined;
    const p = parseRecordId(id);
    if (!p) return undefined;
    const b = attachOver(this.under, p.writer, p.number, 1);
    const rows = b && this.under.getAttachedRows(b.name);
    return rows ? { rows, i: p.number - b.first } : undefined;
  }

  getRecord(id: string): DocumentRecord | undefined {
    if (this.#records.has(id)) return this.#records.get(id) ?? undefined;
    const r = this.#rows.record(id) ?? this.under.getRecord(id);
    if (r && this.#many.length > 0) return this.#manyOver(id, r);
    return r;
  }

  /** A record read through, with the writes of many records kept for it applied */
  #manyOver(id: string, r: DocumentRecord): DocumentRecord {
    let out = r;
    for (const { many, left } of this.#many) {
      if (hasId(many.set, id) && !left.has(id)) out = withManyWrite(out, many);
    }
    return out;
  }

  /** Whether a write of many records is kept for a record */
  #holdsMany(id: string): boolean {
    return this.#many.some(({ many, left }) => hasId(many.set, id) && !left.has(id));
  }

  /** A record that is no longer read through the writes of many records */
  #leaveMany(id: string): void {
    if (this.#many.length === 0) return;
    let done = false;
    for (const held of this.#many) {
      if (!hasId(held.many.set, id)) continue;
      held.left.add(id);
      if (held.left.size >= held.count) done = true;
    }
    if (done) this.#many = this.#many.filter((held) => held.left.size < held.count);
  }

  /**
   * Keeps a write of many records, to apply to each record when it is read: the records the overlay
   * holds of its own get it now, after what they hold
   */
  putMany(many: ManyWrite): void {
    for (const [id, r] of this.#records) {
      if (!r || !hasId(many.set, id)) continue;
      const out = withManyWrite(r, many);
      if (out !== r) this.#records.set(id, out);
    }
    const count = many.set.opaque.length + many.set.runs.reduce((n, run) => n + run.count, 0);
    const left = new Set<string>();
    for (const id of this.#records.keys()) if (hasId(many.set, id)) left.add(id);
    if (left.size < count) this.#many.push({ many, count, left });
  }

  /** The writes of many records it keeps, in their order */
  heldMany(): ManyWrite[] {
    return this.#many.map((held) => held.many);
  }

  getRecordHead(id: string): RecordHead | undefined {
    if (this.#records.has(id)) return headOf(this.#records.get(id) ?? undefined);
    const h = this.#rows.head(id);
    if (h) return h;
    return this.under.getRecordHead
      ? this.under.getRecordHead(id)
      : headOf(this.under.getRecord(id));
  }

  /** A record of the overlay's own, to change: a copy of the record underneath at first */
  writable(id: string): DocumentRecord {
    const r = this.getRecord(id);
    if (!r) throw new TsuzuriError('invalidInput', `no record ${id}`);
    if (this.#records.get(id) === r) return r;
    const copy = new RecordOver(r);
    this.putRecord(id, copy);
    return copy;
  }

  putRecord(id: string, record: DocumentRecord | undefined): void {
    this.#rows.take(id);
    this.#leaveMany(id);
    const old = this.#records.get(id);
    if (old) this.#index?.remove(id, old.place);
    this.#records.set(id, record ?? null);
    if (record) this.#index?.add(id, record.place);
    this.#noteHeld(id, record ?? null);
  }

  putAttachedRows(rows: AttachedRows, which: Uint8Array): void {
    // The copies of the records of the rows are dropped (none for the rows of a new block)
    const b = rows.block;
    for (const old of this.#sources.put(rows)) this.#noteAgain(old);
    if (this.#rows.overlaps(b.writer, b.first, b.count) || this.#many.length > 0) {
      for (let i = 0; i < b.count; i++) {
        if (bitOf(which, i)) this.drop(rows.getId(i));
      }
    } else {
      // Only the ids it holds a record of are dropped, as the drop of every row would (the rest
      // of a drop is nothing for an id of a row no block holds): the ids of the rows are not made
      // one by one (a batch that creates a record and attaches a block of many rows)
      for (const id of this.#records.idsIn(b.writer, b.first, b.count)) {
        if (bitOf(which, rows.indexOf(id))) this.drop(id);
      }
    }
    this.#rows.put(rows, which);
  }

  /** Tells the overlay a record of its own moved (its place changed) */
  moved(id: string, from: Place | null): void {
    this.#index?.remove(id, from);
    this.#index?.add(id, this.#records.get(id)?.place ?? null);
  }

  /** The records it holds under their parents */
  #childIndex(): ChildIndex {
    if (!this.#index) {
      this.#index = new ChildIndex();
      for (const [id, r] of this.#records) if (r) this.#index.add(id, r.place);
    }
    return this.#index;
  }

  // The ids are read whole before they are given

  listChildIds(parent: string | null): Iterable<string> {
    const out: string[] = [];
    for (const id of this.under.listChildIds(parent)) if (!this.#heldOwn(id)) out.push(id);
    for (const id of this.#childIndex().of(parent)) out.push(id);
    for (const id of this.#rows.ids(parent)) out.push(id);
    return out;
  }

  #childKeys(parent: string | null): ChildKeys {
    const ids: string[] = [];
    const keys: string[] = [];
    const under = childKeysOf(this.under, parent);
    under.ids.forEach((id, i) => {
      if (this.#heldOwn(id)) return;
      ids.push(id);
      keys.push(under.keys[i] as string);
    });
    for (const id of this.#childIndex().of(parent)) {
      ids.push(id);
      keys.push(this.#records.get(id)?.place?.key ?? '');
    }
    for (const id of this.#rows.ids(parent)) {
      ids.push(id);
      keys.push(this.#rows.record(id)?.place?.key ?? '');
    }
    return { ids, keys };
  }

  #placeOf(id: string): Place | null | undefined {
    if (this.#records.has(id)) return this.#records.get(id)?.place;
    const row = this.#rows.record(id);
    return row ? row.place : placeOf(this.under, id);
  }

  listRecordIds(): Iterable<string> {
    const out: string[] = [];
    for (const id of this.under.listRecordIds()) if (!this.#heldOwn(id)) out.push(id);
    for (const [id, r] of this.#records) if (r) out.push(id);
    for (const id of this.#rows.ids()) out.push(id);
    return out;
  }

  getBlock(name: string): BlockState | undefined {
    if (this.#blocks.has(name)) return this.#blocks.get(name) ?? undefined;
    return this.under.getBlock(name);
  }

  putBlock(name: string, block: BlockState | undefined): void {
    this.#takeBlock(name);
    const own = block ? cloneBlock(block) : null;
    this.#blocks.set(name, own);
    if (own) this.#blockRuns.put(own, own);
    const forgotten = this.#sources.keepFor(name, block);
    if (forgotten) this.#noteAgain(forgotten);
  }

  /** Takes its own copy of a block out of its tables */
  #takeBlock(name: string): void {
    const block = this.#blocks.get(name);
    if (block) this.#blockRuns.delete(block.writer, block.first);
    this.#blocks.delete(name);
  }

  *listBlockNames(): Iterable<string> {
    for (const n of this.under.listBlockNames()) if (!this.#blocks.has(n)) yield n;
    for (const [n, b] of this.#blocks) if (b) yield n;
  }

  getOverlappingAttach(writer: string, first: number, count: number): BlockState | undefined {
    const own = this.#blockRuns.over(writer, first, count);
    // One of the state underneath, but for those the overlay holds of its own or took away
    const end = first + count;
    let from = first;
    for (;;) {
      const under = attachOver(this.under, writer, from, end - from);
      if (!under) return own;
      if (!this.#blocks.has(under.name)) return own && own.first < under.first ? own : under;
      from = under.first + under.count;
      if (from >= end) return own;
    }
  }

  canHoldRecords(writer: string, first: number, count: number): boolean {
    return this.holdsRun(writer, first, count) || mayHoldRecords(this.under, writer, first, count);
  }

  /**
   * Whether the overlay holds a record of its own, or a row put whole, of an id of a run of numbers
   * of a writer (a record taken away included)
   */
  holdsRun(writer: string, first: number, count: number): boolean {
    return (
      this.holdsAttachedRun(writer, first, count) || this.#records.overlaps(writer, first, count)
    );
  }

  /** Whether the overlay holds a row an attach put whole of an id of a run of numbers of a writer */
  holdsAttachedRun(writer: string, first: number, count: number): boolean {
    return this.#rows.overlaps(writer, first, count);
  }

  /**
   * Whether the overlay holds a record of its own (a row an attach put whole included), or a write
   * of many records for a record it reads through
   */
  holds(id: string): boolean {
    return this.#heldOwn(id) || this.#holdsMany(id);
  }

  /** Whether the overlay holds a record of its own, which it does not read through */
  #heldOwn(id: string): boolean {
    return this.#records.has(id) || this.#rows.has(id);
  }

  /** Whether the overlay holds a block of its own */
  holdsBlock(name: string): boolean {
    return this.#blocks.has(name);
  }

  /** Drops the copy of a record: it reads through again */
  drop(id: string): void {
    this.#noteHeld(id, undefined);
    this.#rows.take(id);
    this.#leaveMany(id);
    const old = this.#records.get(id);
    if (old) this.#index?.remove(id, old.place);
    this.#records.delete(id);
  }

  /** Drops the copy of a block: it reads through again */
  dropBlock(name: string): void {
    this.#takeBlock(name);
    const forgotten = this.#sources.forget(name);
    if (forgotten) this.#noteAgain(forgotten);
  }

  /** Drops every copy */
  clear(): void {
    this.#records.clear();
    this.#index = null;
    this.#blocks.clear();
    this.#blockRuns.clear();
    this.#rows.clear();
    this.#sources.clear();
    this.#heldRows.clear();
    this.#apartRows.clear();
    this.#many = [];
    this.#givenUp = null;
  }

  /** The number of records the overlay holds (the rows an attach put whole included) */
  get size(): number {
    return this.#records.size + this.#rows.size;
  }

  /** The ids of the records the overlay holds, taken away ones and rows put whole included */
  *heldIds(): Iterable<string> {
    yield* this.#records.keys();
    yield* this.#rows.ids();
  }

  /** The records the overlay holds as records, null for a record it took away */
  heldRecords(): Iterable<[string, DocumentRecord | null]> {
    return this.#records.entries();
  }

  /**
   * The rows an attach put whole that the overlay holds, each with the bits of the rows that are
   * records still
   */
  heldAttachedRows(): Iterable<[AttachedRows, Uint8Array]> {
    return this.#rows.entries();
  }

  /** Those of {@link heldAttachedRows} a record id is one of the rows of (undefined for none) */
  heldAttachedRowsOf(id: string): [AttachedRows, Uint8Array] | undefined {
    return this.#rows.entryOf(id);
  }

  /** The blocks the overlay holds, null for a block it took away */
  heldBlocks(): Iterable<[string, BlockState | null]> {
    return this.#blocks.entries();
  }
}

/** A state that keeps the previous value of each record and block written through it */
export class RecordingState implements RulesState {
  /** The records as they were before the first write of each */
  readonly before: PreviousRecords;
  /** The attaches as they were before the first write of each */
  readonly blocksBefore = new Map<string, BlockState | undefined>();
  /** What an extension gave up as it was before the first change of it (undefined: not changed) */
  givenUpBefore: { readonly value: GivenUp | undefined } | undefined = undefined;
  // What the target reads, when it does
  readonly getRecordHead?: (id: string) => RecordHead | undefined;
  readonly getAttachedRows?: (block: string) => AttachedRows | undefined;
  readonly listChangedRows?: (
    block: string,
    first: number,
    count: number,
  ) => readonly number[] | undefined;
  readonly getBlockRow?: (
    id: string,
    record: DocumentRecord,
  ) =>
    | {
        /** The name of the attach */
        readonly block: string;
        /** The number of the row in the attach */
        readonly row: number;
      }
    | undefined;
  readonly getOriginalRows?: (block: string) => AttachedRows | undefined;
  readonly listChildKeys?: (parent: string | null) => ChildKeys;
  readonly getPlace?: (id: string) => Place | null | undefined;
  readonly getOverlappingAttach?: (
    writer: string,
    first: number,
    count: number,
  ) => BlockState | undefined;
  readonly canHoldRecords?: (writer: string, first: number, count: number) => boolean;
  readonly listHiddenRecords?: () => RecordSet;

  constructor(
    /** The state it writes to */
    readonly target: RulesState,
  ) {
    const t = target;
    const childKeys = t.listChildKeys?.bind(t);
    if (childKeys) this.listChildKeys = childKeys;
    const place = t.getPlace?.bind(t);
    if (place) this.getPlace = place;
    if (t.getRecordHead) this.getRecordHead = (id) => t.getRecordHead?.(id);
    const rows = t.getAttachedRows?.bind(t);
    if (rows) this.getAttachedRows = rows;
    const apart = t.listChangedRows?.bind(t);
    if (apart) this.listChangedRows = apart;
    const blockRow = t.getBlockRow?.bind(t);
    if (blockRow) this.getBlockRow = blockRow;
    const blockRows = t.getOriginalRows?.bind(t);
    if (blockRows) this.getOriginalRows = blockRows;
    const over = t.getOverlappingAttach?.bind(t);
    if (over) this.getOverlappingAttach = over;
    const may = t.canHoldRecords?.bind(t);
    if (may) this.canHoldRecords = may;
    const hidden = t.listHiddenRecords?.bind(t);
    if (hidden) this.listHiddenRecords = hidden;
    this.before = new PreviousRecords(this);
  }

  get serial(): number {
    return this.target.serial;
  }

  set serial(s: number) {
    this.target.serial = s;
  }

  get givenUp(): GivenUp | undefined {
    return this.target.givenUp;
  }

  set givenUp(value: GivenUp | undefined) {
    this.givenUpBefore ??= { value: this.target.givenUp };
    this.target.givenUp = value;
  }

  /**
   * The records taken away because an extension gave up their values are not kept as they were: no
   * batch is taken back over it
   */
  takeRecords(records: RecordSet): void {
    takeRecordsOf(this.target, records);
  }

  getRecord(id: string): DocumentRecord | undefined {
    return this.target.getRecord(id);
  }

  putRecord(id: string, record: DocumentRecord | undefined): void {
    if (!this.before.has(id)) this.before.set(id, this.target.getRecord(id));
    this.target.putRecord(id, record);
  }

  listChildIds(parent: string | null): Iterable<string> {
    return this.target.listChildIds(parent);
  }

  listRecordIds(): Iterable<string> {
    return this.target.listRecordIds();
  }

  getBlock(name: string): BlockState | undefined {
    return this.target.getBlock(name);
  }

  putBlock(name: string, block: BlockState | undefined): void {
    if (!this.blocksBefore.has(name)) this.blocksBefore.set(name, this.target.getBlock(name));
    this.target.putBlock(name, block);
  }

  listBlockNames(): Iterable<string> {
    return this.target.listBlockNames();
  }

  putAttachedRows(rows: AttachedRows, which: Uint8Array): void {
    const b = rows.block;
    if (this.target.getBlock(b.name) === undefined && allSet(which, b.count)) {
      // The rows of a block attached for the first time: its ids held no record (the attach checks
      // it), kept by their run
      this.before.setNone(b.writer, b.first, b.count);
    } else {
      for (let i = 0; i < b.count; i++) {
        if (((which[i >> 3] as number) & (1 << (i & 7))) === 0) continue;
        const id = rows.getId(i);
        if (!this.before.has(id)) this.before.set(id, this.target.getRecord(id));
      }
    }
    if (this.target.putAttachedRows) {
      this.target.putAttachedRows(rows, which);
      return;
    }
    for (let i = 0; i < rows.block.count; i++) {
      if (((which[i >> 3] as number) & (1 << (i & 7))) !== 0) {
        this.target.putRecord(rows.getId(i), rows.getRecord(i));
      }
    }
  }
}

/** Whether the bits of the first `count` of a bit set are all set */
function allSet(bits: Uint8Array, count: number): boolean {
  for (let i = 0; i < count; i++)
    if (((bits[i >> 3] as number) & (1 << (i & 7))) === 0) return false;
  return true;
}

/**
 * Whether a record is live: neither it nor a record it is under is a tombstone or a row of a
 * detached block (the protocol, section 5.3)
 */
export function isLive(state: RulesState, id: string): boolean {
  let guard = 0;
  for (let cur: string | null = id; cur !== null; ) {
    const r: RecordHead | undefined = state.getRecordHead
      ? state.getRecordHead(cur)
      : headOf(state.getRecord(cur));
    if (!r || r.deleted) return false;
    if (r.block !== null && state.getBlock(r.block)?.attached === false) return false;
    cur = r.parent;
    if (++guard > 1_000_000) throw new TsuzuriError('invalidState', 'a cycle of places');
  }
  return true;
}

/**
 * The records of a state that are not live ({@link isLive}), read as the state tells them, or
 * looked at one by one
 */
export function hiddenRecords(state: RulesState): RecordSet {
  if (state.listHiddenRecords) return state.listHiddenRecords();
  // Whether what is under a record is live, for the records something is under
  const live = new Map<string, boolean>();
  const hidden: string[] = [];
  for (const id of state.listRecordIds()) {
    const h = state.getRecordHead ? state.getRecordHead(id) : headOf(state.getRecord(id));
    if (!h) continue;
    let shows = !h.deleted && (h.block === null || state.getBlock(h.block)?.attached !== false);
    if (shows && h.parent !== null) {
      let under = live.get(h.parent);
      if (under === undefined) {
        under = isLive(state, h.parent);
        live.set(h.parent, under);
      }
      shows = under;
    }
    if (!shows) hidden.push(id);
  }
  return setOfIds(hidden);
}

/** Takes away many records of a state at once ({@link RulesState.takeRecords}), or one by one */
export function takeRecordsOf(state: RulesState, records: RecordSet): void {
  if (state.takeRecords) state.takeRecords(records);
  else for (const id of idsOf(records)) state.putRecord(id, undefined);
}

/**
 * The children of a parent in their order (by key, then by id), those deleted too: {@link isLive}
 * tells whether one shows
 */
export function orderedChildren(state: RulesState, parent: string | null): string[] {
  return orderedChildKeys(state, parent).ids as string[];
}

/** The children of a parent in their order (by key, then by id), with their keys */
export function orderedChildKeys(state: RulesState, parent: string | null): ChildKeys {
  const { ids, keys } = childKeysOf(state, parent);
  // An id given twice is one child, with the key given last
  const last = new Map<string, number>();
  ids.forEach((id, i) => {
    last.set(id, i);
  });
  const order = [...last.values()];
  order.sort(
    (a, b) =>
      compareKeys(keys[a] as string, keys[b] as string) ||
      compareUtf8(ids[a] as string, ids[b] as string),
  );
  return { ids: order.map((i) => ids[i] as string), keys: order.map((i) => keys[i] as string) };
}

/** The ids of the children of a parent with their keys ({@link RulesState.listChildKeys}) */
export function childKeysOf(state: RulesState, parent: string | null): ChildKeys {
  if (state.listChildKeys) return state.listChildKeys(parent);
  const ids: string[] = [];
  const keys: string[] = [];
  for (const id of state.listChildIds(parent)) {
    ids.push(id);
    keys.push(state.getRecord(id)?.place?.key ?? '');
  }
  return { ids, keys };
}

/** The place of a record, read without making it when the state can ({@link RulesState.getPlace}) */
export function placeOf(state: RulesState, id: string): Place | null | undefined {
  return state.getPlace ? state.getPlace(id) : state.getRecord(id)?.place;
}

/** The default last write of a record (what made it, or what replaced the document since) */
export function baseWrite(r: DocumentRecord): Revision {
  return r.base ?? r.created;
}

/** The revision of a target of a record: a field name, `$place` or `$deleted` */
export function revisionOf(r: DocumentRecord, target: string): Revision {
  return r.writes.get(target) ?? baseWrite(r);
}

/**
 * The attach of a state whose ids of rows overlap a run of numbers of a writer
 * ({@link RulesState.getOverlappingAttach}): every attach is looked at in a state that does not tell it
 */
export function attachOver(
  state: RulesState,
  writer: string,
  first: number,
  count: number,
): BlockState | undefined {
  if (state.getOverlappingAttach) return state.getOverlappingAttach(writer, first, count);
  let found: BlockState | undefined;
  for (const name of state.listBlockNames()) {
    const b = state.getBlock(name);
    if (!b || b.writer !== writer || b.first >= first + count || first >= b.first + b.count) {
      continue;
    }
    if (!found || b.first < found.first) found = b;
  }
  return found;
}

/**
 * Whether a state may hold a record of an id of a run ({@link RulesState.canHoldRecords}): it may
 * when it does not tell
 */
export function mayHoldRecords(
  state: RulesState,
  writer: string,
  first: number,
  count: number,
): boolean {
  return state.canHoldRecords?.(writer, first, count) ?? true;
}

/**
 * The rows the attaches a state holds were put with, by the names of the attaches and by the ids of
 * the rows. No two of them overlap: those of an attach taken away, and those of one whose ids
 * another attach has now, are forgotten. A state that has none for an attach reads its records one
 * by one, so one forgotten is never a wrong answer
 */
class SourceRows {
  readonly #rows = new Map<string, AttachedRows>();
  readonly #runs = new RunTable<AttachedRows>();

  /** Puts the rows of an attach, and gives those of other attaches it forgot for them */
  put(rows: AttachedRows): AttachedRows[] {
    const b = rows.block;
    const forgotten: AttachedRows[] = [];
    const before = this.forget(b.name);
    if (before && !sameAttach(before.block, b)) forgotten.push(before);
    for (;;) {
      const old = this.#runs.over(b.writer, b.first, b.count);
      if (!old) break;
      this.forget(old.block.name);
      forgotten.push(old);
    }
    this.#rows.set(b.name, rows);
    this.#runs.put(b, rows);
    return forgotten;
  }

  /** Forgets the rows of an attach, and gives them (undefined for none) */
  forget(name: string): AttachedRows | undefined {
    const rows = this.#rows.get(name);
    if (!rows) return undefined;
    this.#rows.delete(name);
    this.#runs.delete(rows.block.writer, rows.block.first);
    return rows;
  }

  /**
   * Keeps the rows of a name for the attach the state holds under it now (undefined for none), or
   * forgets them, and gives them when it did
   */
  keepFor(name: string, block: BlockState | undefined): AttachedRows | undefined {
    const rows = this.#rows.get(name);
    if (!rows || (block && sameAttach(rows.block, block))) return undefined;
    return this.forget(name);
  }

  has(name: string): boolean {
    return this.#rows.has(name);
  }

  get(name: string): AttachedRows | undefined {
    return this.#rows.get(name);
  }

  /** The rows a record id is one of, and the row it is */
  rowOf(id: string): { rows: AttachedRows; i: number } | undefined {
    const rows = this.#runs.of(id);
    return rows && { rows, i: rows.indexOf(id) };
  }

  clear(): void {
    this.#rows.clear();
    this.#runs.clear();
  }
}

/** Whether two states of attaches are of the same rows: of one attach, whether detached or not */
function sameAttach(a: BlockState, b: BlockState): boolean {
  return (
    a.name === b.name &&
    a.count === b.count &&
    a.row === b.row &&
    a.block === b.block &&
    a.kind === b.kind &&
    a.parent === b.parent
  );
}

/**
 * The records of a run that are live, by runs (the protocol, section 5.3): read for the rows of a
 * block as the block holds them, and one by one only for the rows apart from what their block made
 * of them ({@link RulesState.listChangedRows}) and for a state that does not tell them
 */
export function liveRunsOf(state: RulesState, run: RecordRun): RecordRun[] {
  const one = (i: number) => isLive(state, recordId(run.writer, run.first + i));
  const out: { writer: string; first: number; count: number }[] = [];
  const add = (i: number) => {
    const last = out[out.length - 1];
    if (last && last.first + last.count === run.first + i) last.count++;
    else out.push({ writer: run.writer, first: run.first + i, count: 1 });
  };
  const addRange = (from: number, to: number) => {
    if (to <= from) return;
    const last = out[out.length - 1];
    if (last && last.first + last.count === run.first + from) last.count += to - from;
    else out.push({ writer: run.writer, first: run.first + from, count: to - from });
  };
  // The attach that holds every record of the run
  let block: BlockState | undefined;
  if (run.count > 1 && state.listChangedRows) {
    const b = attachOver(state, run.writer, run.first, run.count);
    if (b && b.first <= run.first && run.first + run.count <= b.first + b.count) block = b;
  }
  const apart = block
    ? state.listChangedRows?.(block.name, run.first - block.first, run.count)
    : undefined;
  if (!block || apart === undefined) {
    for (let i = 0; i < run.count; i++) if (one(i)) add(i);
    return out;
  }
  // A row as its block made it is live when its block is attached and its parent is live
  const plain = block.attached && (block.parent === null || isLive(state, block.parent));
  const offset = run.first - block.first;
  let from = 0;
  for (const a of apart) {
    const i = a - offset;
    if (plain) addRange(from, i);
    if (one(i)) add(i);
    from = i + 1;
  }
  if (plain) addRange(from, run.count);
  return out;
}
