// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Folding records into columns: the records a state in memory was given one by one, written as the
 * rows of pages of the Tabane format and read back as the rows of a snapshot are, which takes a
 * small part of the memory of as many objects. Nothing of a record changes when it is folded
 *
 * A record is folded when it can be a row of a snapshot (`snapshotRow`): of a bulk kind with
 * columns, placed, of an id of the current form, no text of it holding the table of its characters.
 * The others are objects, cut loose from the page of the row they were. A state folds one page at a
 * time, when it is told to: who tells it keeps the time between the pages.
 */

import { type Page, type Row, readPage, writePage } from '@sakuzu/tabane';
import { attachRunsOf } from './attach-runs.js';
import { NEUTRAL_STEM, snapshotColumnTypesOf, snapshotRow } from './block-rows.js';
import { TsuzuriError } from './errors.js';
import { parseRecordId } from './ids.js';
import { RowBlockRows } from './row-block-rows.js';
import type { Schema } from './schema.js';
import type { BlockState, DocumentRecord, SnapshotRows } from './store.js';
import { getOwn } from './util.js';

/** The most rows of a page: one of 1,000 took up to 24 ms to write and read back */
const PAGE_ROWS = 512;

/** The most points of a page, that Tabane takes too: a row of more is a page of its own */
const PAGE_POINTS = 40_000;

/** The most records sorted at once, and the most rows moved from other pages with them */
const SORTED = 8192;

/** What the folding reads of the state */
export interface FoldState {
  /** A record of the state (undefined for none) */
  getRecord(id: string): DocumentRecord | undefined;
  /** The attach a row of which has an id (undefined for none) */
  attachOf(id: string): BlockState | undefined;
  /** Whether an id is that of a row in the pages of the state */
  isRow(id: string): boolean;
  /** Whether rows are to be moved from their pages */
  readonly hasSparse: boolean;
  /** The ids of the rows to be moved, about `count` of them, each given once */
  leaveSparse(count: number): string[];
  /** The ids of the rows of the small pages of a kind, each given once */
  leaveSmall(kind: string): string[];
  /**
   * Makes a record that cannot be folded an object that holds no page: the number of the elements
   * of its shapes and of the characters of its texts that were copied
   */
  cutLoose(id: string): number;
}

/** Records folded into a page */
export interface FoldedPage {
  /** The rows of the page */
  readonly rows: SnapshotRows;
  /** The ids of its records */
  readonly ids: readonly string[];
  /** The kind of its records, when the page has room for more points (null when it has not) */
  readonly small: string | null;
}

/** A record as a row to be written */
interface FoldedRow {
  readonly id: string;
  readonly row: Row;
  readonly points: number;
  readonly attach: BlockState | undefined;
}

/** The records of a state that are to be folded, and the next of them in the order of their places */
export class RecordFolder {
  /**
   * The ids of the records put since they were last folded whose kind has rows: one that cannot be a
   * row is found as it is folded
   */
  readonly #waiting = new Set<string>();
  /** The schema of the document, when it is known: it tells the kinds whose records are never rows */
  #schema: Schema | null;
  /** The ids sorted by kind, parent and key, and the next of them */
  #sorted: string[] = [];
  #next = 0;

  constructor(schema: Schema | null) {
    this.#schema = schema;
  }

  /** Notes a record that was put (undefined for one taken away) */
  note(id: string, record: DocumentRecord | undefined): void {
    if (record && (!this.#schema || hasRows(this.#schema, record.kind))) this.#waiting.add(id);
    else this.#waiting.delete(id);
  }

  /** The number of the records that wait */
  get size(): number {
    return this.#waiting.size;
  }

  /** Whether records wait, or rows are to be moved */
  hasMore(state: FoldState): boolean {
    return this.#waiting.size > 0 || this.#next < this.#sorted.length || state.hasSparse;
  }

  /**
   * Folds the next records: the pages made of them (more than one only when one cannot be made). It
   * looks at no more records than a page has rows, those that cannot be folded included
   */
  fold(schema: Schema, state: FoldState): FoldedPage[] {
    this.#schema = schema;
    if (this.#next >= this.#sorted.length) this.#sort(schema, state);
    const rows: FoldedRow[] = [];
    let kind: string | null = null;
    let points = 0;
    /** What was copied of the records that cannot be folded */
    let copied = 0;
    const end = Math.min(this.#sorted.length, this.#next + PAGE_ROWS);
    for (; this.#next < end && copied < PAGE_POINTS; this.#next++) {
      const id = this.#sorted[this.#next] as string;
      // One written since it was sorted waits still, and one taken away is nowhere
      if (!this.#waiting.has(id) && !state.isRow(id)) continue;
      const record = state.getRecord(id) as DocumentRecord;
      kind ??= record.kind;
      if (record.kind !== kind) break;
      const row = rowOf(schema, state, record);
      if (!row) {
        copied += this.#leaveOut(id, state);
        continue;
      }
      if (rows.length > 0 && points + row.points > PAGE_POINTS) break;
      points += row.points;
      rows.push(row);
    }
    if (kind === null) return [];
    const pages: FoldedPage[] = [];
    this.#write(schema, state, kind, rows, pages);
    for (const page of pages) for (const id of page.ids) this.#waiting.delete(id);
    return pages;
  }

  /**
   * Writes rows as a page. Rows that cannot be one are written as two, down to the row that cannot
   * be written: it stays what it is
   */
  #write(
    schema: Schema,
    state: FoldState,
    kind: string,
    rows: readonly FoldedRow[],
    out: FoldedPage[],
  ): void {
    if (rows.length === 0) return;
    let page: Page;
    try {
      page = pageOf(schema, kind, rows);
    } catch {
      if (rows.length === 1) {
        this.#leaveOut((rows[0] as FoldedRow).id, state);
        return;
      }
      const half = rows.length >> 1;
      this.#write(schema, state, kind, rows.slice(0, half), out);
      this.#write(schema, state, kind, rows.slice(half), out);
      return;
    }
    const attaches = new Set<BlockState>();
    let points = 0;
    for (const r of rows) {
      if (r.attach) attaches.add(r.attach);
      points += r.points;
    }
    out.push({
      rows: new RowBlockRows(page, schema, kind, attachRunsOf(attaches)),
      ids: rows.map((r) => r.id),
      small: points * 2 < PAGE_POINTS ? kind : null,
    });
  }

  /** A record that cannot be a row waits no more, until it is written again */
  #leaveOut(id: string, state: FoldState): number {
    this.#waiting.delete(id);
    return state.cutLoose(id);
  }

  /** Sorts the next of the records that wait, with the rows to be moved */
  #sort(schema: Schema, state: FoldState): void {
    const list: { id: string; kind: string; parent: string; key: string }[] = [];
    const kinds = new Set<string>();
    const add = (id: string) => {
      const record = state.getRecord(id);
      // One of a kind with no rows was never a row: it holds no page
      if (!record || !hasRows(schema, record.kind)) {
        this.#waiting.delete(id);
        return;
      }
      kinds.add(record.kind);
      const { place } = record;
      list.push({ id, kind: record.kind, parent: place?.parent ?? '', key: place?.key ?? '' });
    };
    for (const id of this.#waiting) {
      if (list.length >= SORTED) break;
      add(id);
    }
    for (const id of state.leaveSparse(SORTED)) add(id);
    for (const kind of [...kinds]) for (const id of state.leaveSmall(kind)) add(id);
    list.sort(
      (a, b) =>
        compare(a.kind, b.kind) ||
        compare(a.parent, b.parent) ||
        compare(a.key, b.key) ||
        compare(a.id, b.id),
    );
    this.#sorted = list.map((x) => x.id);
    this.#next = 0;
  }
}

/** Whether the records of a kind may be rows of a snapshot */
function hasRows(schema: Schema, kind: string): boolean {
  const k = getOwn(schema.kinds, kind);
  return k?.bulk === true && k.columns !== undefined;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A record as a row to be folded (null for one that cannot be one) */
function rowOf(schema: Schema, state: FoldState, record: DocumentRecord): FoldedRow | null {
  if (!record.place || !parseRecordId(record.id)) return null;
  // Its row says nothing of its attach, which is told of its id
  const attach = state.attachOf(record.id);
  if ((attach?.name ?? null) !== record.block) return null;
  try {
    const row = { ...snapshotRow(schema, record), parent: record.place.parent ?? '' };
    return {
      id: record.id,
      row,
      points: pointsIn(row.values),
      attach,
    };
  } catch (err) {
    if (err instanceof TsuzuriError) return null;
    throw err;
  }
}

/** The number of the points of the shape of a row */
function pointsIn(values: Row['values']): number {
  let n = 0;
  for (const v of Object.values(values ?? {})) {
    const shape = v as { depth?: unknown; points?: unknown } | null;
    if (typeof shape !== 'object' || shape === null) continue;
    if (typeof shape.depth !== 'number' || !Array.isArray(shape.points)) continue;
    n += countPoints(shape.points, shape.depth);
  }
  return n;
}

function countPoints(points: readonly unknown[], depth: number): number {
  if (depth === 0) return 1;
  if (depth === 1) return points.length;
  let n = 0;
  for (const p of points) n += Array.isArray(p) ? countPoints(p, depth - 1) : 0;
  return n;
}

/** The page of some rows, read back */
function pageOf(schema: Schema, kind: string, rows: readonly FoldedRow[]): Page {
  const all = snapshotColumnTypesOf(schema, kind);
  const columns: typeof all = {};
  for (const [name, type] of Object.entries(all)) {
    // The two columns of a snapshot are written only where a row holds one
    if (name.startsWith('$') && !rows.some((r) => getOwn(r.row.values ?? {}, name) !== undefined))
      continue;
    columns[name] = type;
  }
  // The keys of the rows of an attach follow each other from its key: they are then not written
  const stem = rows[0]?.attach?.key ?? NEUTRAL_STEM;
  return readPage(
    writePage({ place: { parent: '', stem, first: 0 }, columns, rows: rows.map((r) => r.row) }),
  );
}
