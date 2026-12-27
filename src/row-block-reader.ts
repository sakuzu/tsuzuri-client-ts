// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * One row of a row block, read from its columns
 *
 * `readRows` gives the rows of a row block all at once. A row read here is the row it gives,
 * and what reading it takes depends on that row, not on the rows beside it, so rows far apart take
 * no more than rows side by side, and nothing is kept of a row read.
 */

import {
  decodeCanonicalValue,
  type Page,
  type Place,
  type Revision,
  type Row,
  readFlag,
  rowSuffixOf,
  type Shape,
  type ShapeColumn,
  type ShapeForm,
  type ShapePoints,
} from '@sakuzu/tabane';
import { readValue, strideOf } from '@sakuzu/tabane/columns';
import { recordId } from './ids.js';
import { setOwn } from './util.js';

/** The row each of the runs of `counts` starts at */
function startsOf(counts: Iterable<number>): number[] {
  const starts: number[] = [];
  let at = 0;
  for (const count of counts) {
    starts.push(at);
    at += count;
  }
  return starts;
}

/** The run of a row, by the row each run starts at */
function runOf(starts: readonly number[], row: number): number {
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((starts[mid] as number) <= row) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** The shape of a row of a `shape` column (undefined for a row without one), its points copied */
function shapeOfRow(column: ShapeColumn, row: number): Shape | undefined {
  const f = column.formIndex[row] as number;
  if (f < 0) return undefined;
  const form = column.forms[f] as ShapeForm;
  const stride = strideOf(column.dimensions);
  const levels = form.offsets;
  const walk = (level: number, at: number): unknown => {
    if (level === levels.length) {
      return Array.from(form.points.subarray(at * stride, at * stride + stride));
    }
    const offsets = levels[level] as Int32Array;
    const items: unknown[] = [];
    const end = offsets[at + 1] as number;
    for (let k = offsets[at] as number; k < end; k++) items.push(walk(level + 1, k));
    return items;
  };
  return {
    name: form.name,
    depth: form.depth,
    points: walk(0, column.formRow[row] as number) as ShapePoints,
  };
}

/**
 * The columns to read of a row by their names, each whole (null) or, for a `struct` column, the one
 * key named: the others are not read
 */
export type ColumnSelection = ReadonlyMap<string, string | null>;

/** The values of a row by the names of their columns, of the columns selected (every one if none is) */
function valuesOfRow(
  rowBlock: Page,
  row: number,
  selection?: ColumnSelection,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const column of rowBlock.columns) {
    const only = selection ? selection.get(column.name) : null;
    if (only === undefined) continue;
    switch (column.type) {
      case 'shape': {
        const shape = shapeOfRow(column, row);
        if (shape) setOwn(values, column.name, shape);
        break;
      }
      case 'flag':
        if (readFlag(column.bits, row)) setOwn(values, column.name, true);
        break;
      case 'value': {
        // Without an index, every row holds the first value
        const v = column.valueIndex ? (column.valueIndex[row] as number) : 0;
        if (v < 0) break;
        const { offsets, bytes } = column.values;
        setOwn(
          values,
          column.name,
          decodeCanonicalValue(bytes, offsets[v] as number, offsets[v + 1] as number),
        );
        break;
      }
      case 'struct': {
        let object: Record<string, unknown> | null = null;
        for (let k = 0; k < column.keys.length; k++) {
          if (only !== null && column.keys[k] !== only) continue;
          const v = readValue(column.columns[k] as (typeof column.columns)[number], row);
          if (v === undefined) continue;
          object ??= {};
          setOwn(object, column.keys[k] as string, v);
        }
        if (object) setOwn(values, column.name, object);
        break;
      }
    }
  }
  return values;
}

/**
 * Finds the entries of the revisions of the cells that cover a row
 *
 * An entry gives one revision to rows that follow each other, and the entries are in the order of
 * their first rows. They are kept as a tree over that order (the middle entry of a part is its
 * root), with the last end of the rows of each part, so a part that ends before the row is passed
 * whole.
 */
class RevisionsOfRows {
  readonly #revisions: Page['revisions'];
  /** By the place of the root of each part, the row after the last its entries cover */
  readonly #ends: Int32Array;

  constructor(revisions: Page['revisions']) {
    this.#revisions = revisions;
    this.#ends = new Int32Array(revisions.firstRows.length);
    this.#build(0, revisions.firstRows.length);
  }

  /** The row after the last an entry covers */
  #endOf(k: number): number {
    const { firstRows, rowCounts } = this.#revisions;
    return (firstRows[k] as number) + (rowCounts[k] as number);
  }

  #build(lo: number, hi: number): number {
    if (lo >= hi) return 0;
    const mid = (lo + hi) >> 1;
    const end = Math.max(this.#endOf(mid), this.#build(lo, mid), this.#build(mid + 1, hi));
    this.#ends[mid] = end;
    return end;
  }

  #find(row: number, lo: number, hi: number, found: number[]): void {
    if (lo >= hi) return;
    const mid = (lo + hi) >> 1;
    if ((this.#ends[mid] as number) <= row) return;
    this.#find(row, lo, mid, found);
    if ((this.#revisions.firstRows[mid] as number) > row) return;
    if (this.#endOf(mid) > row) found.push(mid);
    this.#find(row, mid + 1, hi, found);
  }

  /** The revisions of the cells of a row, in the order of their names (null for none) */
  of(row: number): Record<string, Revision> | null {
    const { names, firstRows, cells, serials, origins, originIndex, numbers } = this.#revisions;
    const found: number[] = [];
    this.#find(row, 0, firstRows.length, found);
    if (found.length === 0) return null;
    found.sort((a, b) => (cells[a] as number) - (cells[b] as number));
    const out: Record<string, Revision> = {};
    for (const k of found) {
      setOwn(out, names[cells[k] as number] as string, [
        serials[k] as number,
        origins[originIndex[k] as number] as string,
        numbers[k] as number,
      ]);
    }
    return out;
  }
}

/** Reads the rows of a row block one at a time */
export class RowBlockReader {
  readonly #rowBlock: Page;
  /** The row each run of the ids starts at */
  readonly #ids: readonly number[];
  /** The row each place starts at */
  readonly #places: readonly number[];
  /** The row each run of what created the rows starts at, once a row was read */
  #created: readonly number[] | null = null;
  /** The revisions of the cells by row, once a row was read */
  #revisions: RevisionsOfRows | null = null;

  constructor(rowBlock: Page) {
    this.#rowBlock = rowBlock;
    this.#ids = startsOf(rowBlock.ids.map((run) => run[2]));
    this.#places = startsOf(rowBlock.places.map((place) => place.rows));
  }

  /**
   * The id of row `i`: a run of numbered ids gives the record id of its writer and number, and a
   * run of the number 0 is the text id of one row, an opaque id (the protocol, Appendix A)
   */
  id(i: number): string {
    const at = runOf(this.#ids, i);
    const [writer, first] = this.#rowBlock.ids[at] as Page['ids'][number];
    if (first === 0) return writer;
    return recordId(writer, first + i - (this.#ids[at] as number));
  }

  /** The id of the parent of row `i` (the empty string for none) */
  parent(i: number): string {
    return (this.#rowBlock.places[runOf(this.#places, i)] as Place).parent;
  }

  /** What created row `i` (undefined when what added the row block did) */
  #createdOf(i: number): Revision | undefined {
    const created = this.#rowBlock.created;
    if (!created) return undefined;
    this.#created ??= startsOf(created.map((run) => run[1]));
    return (created[runOf(this.#created, i)] as (typeof created)[number])[0];
  }

  /** The values of row `i`, of the columns selected only */
  values(i: number, selection: ColumnSelection): Record<string, unknown> {
    return valuesOfRow(this.#rowBlock, i, selection);
  }

  /**
   * Row `i`, as `readRows` gives it: a new object at each call
   *
   * @param selection - The columns to read (every one when omitted)
   */
  row(i: number, selection?: ColumnSelection): Row {
    const rowBlock = this.#rowBlock;
    const at = runOf(this.#places, i);
    const place = rowBlock.places[at] as Place;
    const k = i - (this.#places[at] as number);
    const created = this.#createdOf(i);
    this.#revisions ??= new RevisionsOfRows(rowBlock.revisions);
    const revisions = this.#revisions.of(i);
    return {
      id: this.id(i),
      parent: place.parent,
      key: place.keys ? (place.keys[k] as string) : place.stem + rowSuffixOf(place.first + k),
      ...(readFlag(rowBlock.deleted, i) && { deleted: true }),
      ...(created && { created }),
      ...(revisions && { revisions }),
      values: valuesOfRow(rowBlock, i, selection),
    };
  }
}
