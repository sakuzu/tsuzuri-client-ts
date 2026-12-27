// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rows a state in memory keeps in their columns: those of the blocks of a snapshot, and those
 * of the pages it folded its records into (`fold.ts`)
 *
 * The rows put together are a page here. A row is used until a record of its id is put or taken
 * away. A page none of whose rows is used is let go, and one with fewer than half of them used is
 * to be left: its rows are moved to other pages when the records are next folded.
 */

import { allBits, bitOf, clearBit } from './bits.js';
import { parseRecordId, recordId } from './ids.js';
import type { RecordRun } from './record-sets.js';
import { RunTable } from './run-table.js';
import type { DocumentRecord, RecordHead, SnapshotRows } from './store.js';

/** A page with fewer rows is put together with others when the records of its kind are folded */
const SMALL_ROWS = 256;

/** The rows put together, and those a record of the id of took the place of */
interface RowPage {
  readonly rows: SnapshotRows;
  /** A bit set for each row that is used */
  readonly bits: Uint8Array;
  /** The number of the rows used */
  used: number;
  /** The runs of its rows under their parents */
  readonly parents: (readonly [string | null, ParentRows])[];
  /** The kind of the records folded into it, for a page that is small (null for any other) */
  readonly small: string | null;
  /** Whether its rows were given out to be moved: they are once only, moved or not */
  leaving: boolean;
}

/** A run of the ids of rows: the rows from `at` of `page` */
interface IdRun {
  readonly first: number;
  readonly page: RowPage;
  readonly at: number;
}

/** Rows that follow each other under one parent: the rows from `at` of `page` */
interface ParentRows {
  readonly page: RowPage;
  readonly at: number;
  readonly count: number;
  /** The run of the ids of the page the first of the rows is in, and the first row of that run */
  readonly run: number;
  readonly runAt: number;
}

/** The rows kept in their columns that are records still */
export class SnapshotRowsIndex {
  readonly #pages = new Set<RowPage>();
  /** The runs of the rows under each parent, so that its children are read without the others */
  readonly #parents = new Map<string | null, Set<ParentRows>>();
  /** The runs of the ids of the rows */
  readonly #runs = new RunTable<IdRun>();
  /** The rows of opaque ids, a run of the number 0 each (the protocol, Appendix A) */
  readonly #texts = new Map<string, { readonly page: RowPage; readonly at: number }>();
  /** The pages with fewer than half of their rows used, whose rows are to be moved */
  readonly #sparse = new Set<RowPage>();
  /** The small pages by the kind of their records */
  readonly #small = new Map<string, Set<RowPage>>();
  /** The pages let go whose ids are in the runs still */
  readonly #gone = new Set<RowPage>();
  #size = 0;
  #rowCount = 0;
  /** The record last read: who writes a record reads it more than once */
  #last: { readonly id: string; readonly record: DocumentRecord } | null = null;

  /** The number of the rows used */
  get size(): number {
    return this.#size;
  }

  /** The number of the rows its pages hold, used or not */
  get rowCount(): number {
    return this.#rowCount;
  }

  /** Puts rows of ids it holds no row of */
  put(rows: SnapshotRows): void {
    const page = this.#add(rows, null);
    for (const [run, value] of this.#idRunsOf(page)) this.#runs.putLater(run, value);
  }

  /**
   * Puts the rows of records folded into a page, in place of the rows of their ids it held, which
   * were taken out
   *
   * @param small - The kind of the records, for a page that has room for more
   */
  putFolded(rows: SnapshotRows, small: string | null): void {
    const page = this.#add(rows, rows.count < SMALL_ROWS ? small : null);
    this.#runs.putAll(this.#idRunsOf(page));
    if (page.small === null) return;
    const pages = this.#small.get(page.small);
    if (pages) pages.add(page);
    else this.#small.set(page.small, new Set([page]));
  }

  #add(rows: SnapshotRows, small: string | null): RowPage {
    const { count } = rows;
    const page: RowPage = {
      rows,
      bits: allBits(count),
      used: count,
      parents: [],
      small,
      leaving: false,
    };
    this.#last = null;
    if (count === 0) return page;
    this.#pages.add(page);
    this.#size += count;
    this.#rowCount += count;
    this.#putParents(page);
    return page;
  }

  /** The runs of the ids of a page, those of opaque ids put apart */
  #idRunsOf(page: RowPage): [RecordRun, IdRun][] {
    const out: [RecordRun, IdRun][] = [];
    let at = 0;
    for (const r of page.rows.runs) {
      if (r.first === 0) this.#texts.set(r.writer, { page, at });
      else out.push([r, { first: r.first, page, at }]);
      at += r.count;
    }
    return out;
  }

  #putParents(page: RowPage): void {
    const { runs, parents } = page.rows;
    let at = 0;
    let run = 0;
    let runAt = 0;
    for (const { parent, count } of parents) {
      for (let r = runs[run]; r && runAt + r.count <= at; r = runs[run]) {
        runAt += r.count;
        run++;
      }
      const entry = { page, at, count, run, runAt };
      page.parents.push([parent, entry]);
      const list = this.#parents.get(parent);
      if (list) list.add(entry);
      else this.#parents.set(parent, new Set([entry]));
      at += count;
    }
  }

  /** Whether a row of the ids of a run of numbers of a writer was put (it may be taken out since) */
  overlaps(writer: string, first: number, count: number): boolean {
    return this.#size > 0 && this.#runs.over(writer, first, count) !== undefined;
  }

  /** The page and the row of an id that is a record still */
  #find(id: string): { page: RowPage; i: number } | undefined {
    if (this.#size === 0) return undefined;
    const p = parseRecordId(id);
    if (!p) {
      const text = this.#texts.get(id);
      return text && bitOf(text.page.bits, text.at) ? { page: text.page, i: text.at } : undefined;
    }
    const run = this.#runs.at(p.writer, p.number);
    if (!run) return undefined;
    const i = run.at + p.number - run.first;
    return bitOf(run.page.bits, i) ? { page: run.page, i } : undefined;
  }

  has(id: string): boolean {
    return this.#find(id) !== undefined;
  }

  record(id: string): DocumentRecord | undefined {
    if (this.#last?.id === id) return this.#last.record;
    const at = this.#find(id);
    if (!at) return undefined;
    const record = at.page.rows.getRecord(at.i);
    this.#last = { id, record };
    return record;
  }

  head(id: string): RecordHead | undefined {
    const at = this.#find(id);
    return at?.page.rows.getHead(at.i);
  }

  /** Takes a row out (a record of its id is put, or it is taken away) */
  take(id: string): void {
    const at = this.#find(id);
    if (!at) return;
    const { page, i } = at;
    if (this.#last?.id === id) this.#last = null;
    clearBit(page.bits, i);
    page.used--;
    this.#size--;
    if (page.used === 0) this.#letGo(page);
    else if (page.used * 2 < page.rows.count && !page.leaving) this.#sparse.add(page);
  }

  /** Lets go of a page none of whose rows is used: its ids are left in the runs until {@link sweep} */
  #letGo(page: RowPage): void {
    this.#pages.delete(page);
    this.#sparse.delete(page);
    this.#forgetSmall(page);
    this.#rowCount -= page.rows.count;
    for (const [parent, entry] of page.parents) {
      const list = this.#parents.get(parent);
      list?.delete(entry);
      if (list?.size === 0) this.#parents.delete(parent);
    }
    this.#gone.add(page);
  }

  #forgetSmall(page: RowPage): void {
    if (page.small === null) return;
    const pages = this.#small.get(page.small);
    pages?.delete(page);
    if (pages?.size === 0) this.#small.delete(page.small);
  }

  /** Takes the ids of the pages let go out of the runs, all at once */
  sweep(): void {
    if (this.#gone.size === 0) return;
    const writers = new Set<string>();
    for (const page of this.#gone) {
      for (const { writer, first } of page.rows.runs) {
        if (first !== 0) writers.add(writer);
        else if (this.#texts.get(writer)?.page === page) this.#texts.delete(writer);
      }
    }
    for (const writer of writers)
      this.#runs.deleteWhere(writer, ({ page }) => this.#gone.has(page));
    this.#gone.clear();
  }

  /** Whether a page has rows to be moved */
  get hasSparse(): boolean {
    return this.#sparse.size > 0;
  }

  /**
   * The ids of rows to be moved, those of whole pages up to about `count` rows. The rows of a page
   * are given once: one that cannot be moved stays where it is
   */
  leaveSparse(count: number): string[] {
    const out: string[] = [];
    for (const page of this.#sparse) {
      if (out.length >= count) break;
      this.#leave(page, out);
    }
    return out;
  }

  /** The ids of the rows of the small pages of a kind, to be put together with others */
  leaveSmall(kind: string): string[] {
    const out: string[] = [];
    for (const page of this.#small.get(kind) ?? []) this.#leave(page, out);
    return out;
  }

  #leave(page: RowPage, out: string[]): void {
    page.leaving = true;
    this.#sparse.delete(page);
    this.#forgetSmall(page);
    for (const id of this.#idsOf(wholeOf(page))) out.push(id);
  }

  /** The ids of the rows that are records still, those under a parent when it is given */
  *ids(parent?: string | null): Iterable<string> {
    if (parent !== undefined) {
      for (const p of this.#parents.get(parent) ?? []) yield* this.#idsOf(p);
      return;
    }
    for (const page of this.#pages) yield* this.#idsOf(wholeOf(page));
  }

  /** The ids of the rows of a run that are records still, read from the runs of their ids */
  *#idsOf({ page, at, count, run, runAt }: ParentRows): Iterable<string> {
    if (page.used === 0) return;
    const end = at + count;
    let from = runAt;
    for (let j = run; from < end; j++) {
      const r = page.rows.runs[j] as RecordRun;
      for (let i = Math.max(at, from); i < Math.min(end, from + r.count); i++) {
        if (!bitOf(page.bits, i)) continue;
        yield r.first === 0 ? r.writer : recordId(r.writer, r.first + i - from);
      }
      from += r.count;
    }
  }
}

/** Every row of a page */
function wholeOf(page: RowPage): ParentRows {
  return { page, at: 0, count: page.rows.count, run: 0, runAt: 0 };
}
