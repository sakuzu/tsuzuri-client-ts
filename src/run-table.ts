// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Tables looked up by a record id, or by a run of the numbers of a writer, without looking at every
 * entry: a document may hold thousands of attaches, and an import puts as many at once
 *
 * - {@link RunTable} holds a value for each run of numbers (the rows of an attach), sorted by their
 *   first numbers and looked up by halves
 * - {@link RunCover} counts how many of some runs, which may overlap, a number is in
 * - {@link RecordNumbers} holds a set of record ids, as bits by their numbers, and tells whether one
 *   is in a run
 * - {@link RecordMap} is a map by record ids that tells the same of its keys
 */

import { parseRecordId, recordId } from './ids.js';
import type { RecordRun } from './record-sets.js';

interface RunEntry<T> {
  readonly first: number;
  readonly count: number;
  readonly value: T;
}

/** The runs of a writer, in the order of their first numbers when `sorted` */
interface RunList<T> {
  entries: RunEntry<T>[];
  sorted: boolean;
}

/** The place of the last run of a sorted list that starts at a number or before it (-1 for none) */
function lastAt<T>(list: readonly RunEntry<T>[], number: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((list[mid] as RunEntry<T>).first <= number) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** What is left of some runs without the numbers of others, both in their order */
function restOf<T>(runs: readonly RunEntry<T>[], without: readonly RunEntry<T>[]): RunEntry<T>[] {
  const out: RunEntry<T>[] = [];
  let j = 0;
  for (const run of runs) {
    const end = run.first + run.count;
    let start = run.first;
    for (let x = without[j]; x && x.first + x.count <= start; x = without[j]) j++;
    for (let k = j; start < end; k++) {
      const x = without[k];
      if (!x || x.first >= end) break;
      if (x.first > start) out.push({ first: start, count: x.first - start, value: run.value });
      start = x.first + x.count;
    }
    if (start < end) out.push({ first: start, count: end - start, value: run.value });
  }
  return out;
}

/** Two lists of runs in their order as one */
function merged<T>(a: readonly RunEntry<T>[], b: readonly RunEntry<T>[]): RunEntry<T>[] {
  const out: RunEntry<T>[] = [];
  let i = 0;
  for (const run of b) {
    for (let x = a[i]; x && x.first < run.first; x = a[i]) {
      out.push(x);
      i++;
    }
    out.push(run);
  }
  while (i < a.length) out.push(a[i++] as RunEntry<T>);
  return out;
}

/**
 * A value for each of some runs of numbers of writers. The runs of one writer do not overlap: the
 * attaches of a document never do (the protocol, section 8.5, `exists`)
 */
export class RunTable<T> {
  readonly #runs = new Map<string, RunList<T>>();

  /** The runs of a writer in their order (of those put with one first number, the last) */
  #of(writer: string): RunEntry<T>[] | undefined {
    const list = this.#runs.get(writer);
    if (!list) return undefined;
    if (!list.sorted) {
      const sorted = list.entries.sort((a, b) => a.first - b.first);
      list.entries = sorted.filter((run, i) => run.first !== sorted[i + 1]?.first);
      list.sorted = true;
    }
    return list.entries;
  }

  /**
   * Puts the value of a run, in place of those of the runs it overlaps: the ids of an attach taken
   * away (by a `migrate` to a snapshot before it, say) may be attached again by other runs
   */
  put(run: RecordRun, value: T): void {
    const entry = { first: run.first, count: run.count, value };
    const list = this.#of(run.writer);
    if (!list) {
      this.#runs.set(run.writer, { entries: [entry], sorted: true });
      return;
    }
    let from = lastAt(list, run.first);
    const before = list[from];
    const over = before && Math.max(before.first + 1, before.first + before.count) > run.first;
    if (!over) from++;
    let to = over ? from + 1 : from;
    while (to < list.length && (list[to] as RunEntry<T>).first < run.first + run.count) to++;
    if (from === list.length) list.push(entry);
    else list.splice(from, to - from, entry);
  }

  /**
   * Puts the value of a run of many put one after another, none overlapping another: those put out
   * of their order are sorted together when the table is next read (a snapshot may put one for each
   * of its rows)
   */
  putLater(run: RecordRun, value: T): void {
    const entry = { first: run.first, count: run.count, value };
    const list = this.#runs.get(run.writer);
    if (!list) {
      this.#runs.set(run.writer, { entries: [entry], sorted: true });
      return;
    }
    const last = list.entries[list.entries.length - 1];
    if (last && last.first >= run.first) list.sorted = false;
    list.entries.push(entry);
  }

  /**
   * Puts the values of many runs, none overlapping another, in place of what the table holds of
   * their numbers: of a run they overlap in part, the rest keeps its value. The runs of each writer
   * are put at once, however many there are
   */
  putAll(runs: Iterable<readonly [RecordRun, T]>): void {
    const byWriter = new Map<string, RunEntry<T>[]>();
    for (const [{ writer, first, count }, value] of runs) {
      const entry = { first, count, value };
      const of = byWriter.get(writer);
      if (of) of.push(entry);
      else byWriter.set(writer, [entry]);
    }
    for (const [writer, added] of byWriter) {
      added.sort((a, b) => a.first - b.first);
      const list = this.#of(writer);
      if (!list) {
        this.#runs.set(writer, { entries: added, sorted: true });
        continue;
      }
      // Only the runs between the first and the last of those added are written again
      const lowest = (added[0] as RunEntry<T>).first;
      const highest = added[added.length - 1] as RunEntry<T>;
      const from = Math.max(0, lastAt(list, lowest));
      const to = lastAt(list, highest.first + highest.count - 1) + 1;
      const between = merged(restOf(list.slice(from, to), added), added);
      const entries = [...list.slice(0, from), ...between, ...list.slice(to)];
      this.#runs.set(writer, { entries, sorted: true });
    }
  }

  /** Takes away the runs of a writer whose values are among some */
  deleteWhere(writer: string, isGone: (value: T) => boolean): void {
    const list = this.#of(writer);
    if (!list) return;
    const entries = list.filter((run) => !isGone(run.value));
    if (entries.length === 0) this.#runs.delete(writer);
    else this.#runs.set(writer, { entries, sorted: true });
  }

  /** Takes away the run of a writer that starts at a number */
  delete(writer: string, first: number): void {
    const list = this.#of(writer);
    if (!list) return;
    const i = lastAt(list, first);
    if (i < 0 || (list[i] as RunEntry<T>).first !== first) return;
    if (list.length === 1) this.#runs.delete(writer);
    else list.splice(i, 1);
  }

  /** The value of the run that holds a number of a writer (undefined for none) */
  at(writer: string, number: number): T | undefined {
    const list = this.#of(writer);
    if (!list) return undefined;
    const run = list[lastAt(list, number)];
    return run && number < run.first + run.count ? run.value : undefined;
  }

  /** The value of the run that holds the number of a record id (undefined for none) */
  of(id: string): T | undefined {
    if (this.#runs.size === 0) return undefined;
    const p = parseRecordId(id);
    return p ? this.at(p.writer, p.number) : undefined;
  }

  /**
   * The value of the run of the lowest numbers among those that overlap a run (undefined for none)
   */
  over(writer: string, first: number, count: number): T | undefined {
    const list = this.#of(writer);
    if (!list || count <= 0) return undefined;
    const i = lastAt(list, first);
    const before = list[i];
    if (before && first < before.first + before.count) return before.value;
    const next = list[i + 1];
    return next && next.first < first + count ? next.value : undefined;
  }

  /** Takes every run away */
  clear(): void {
    this.#runs.clear();
  }
}

/** The numbers of a page of {@link RecordNumbers} */
const PAGE = 256;
const WORDS = PAGE / 32;

interface NumberPage {
  readonly bits: Uint32Array;
  /** The number of the bits set */
  size: number;
}

/** The numbers of a writer cut where a run starts or ends, with how many runs hold each part */
interface Parts {
  /** The first number of each part, in order: a part ends where the next one starts */
  readonly starts: readonly number[];
  readonly counts: Int32Array;
}

/** The place of the last start at a number or before it (-1 for none) */
function partAt(starts: readonly number[], number: number): number {
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((starts[mid] as number) <= number) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/**
 * The numbers some runs hold, which may overlap: whether one of the runs holds a record, or shares
 * one with a run, is looked up by halves. A run can be taken out, and none put in later
 */
export class RunCover {
  readonly #parts = new Map<string, Parts>();

  constructor(runs: Iterable<RecordRun>) {
    const byWriter = new Map<string, RecordRun[]>();
    for (const run of runs) {
      const of = byWriter.get(run.writer);
      if (of) of.push(run);
      else byWriter.set(run.writer, [run]);
    }
    for (const [writer, of] of byWriter) {
      const cuts = new Set<number>();
      for (const { first, count } of of) cuts.add(first).add(first + count);
      const starts = [...cuts].sort((a, b) => a - b);
      // One more from where a run starts, one less from where it ends, then summed up
      const placeOf = new Map(starts.map((n, i) => [n, i]));
      const counts = new Int32Array(starts.length);
      for (const { first, count } of of) {
        (counts[placeOf.get(first) as number] as number)++;
        (counts[placeOf.get(first + count) as number] as number)--;
      }
      for (let i = 1; i < counts.length; i++) {
        counts[i] = (counts[i] as number) + (counts[i - 1] as number);
      }
      this.#parts.set(writer, { starts, counts });
    }
  }

  /** Takes out a run it was made with */
  delete({ writer, first, count }: RecordRun): void {
    const parts = this.#parts.get(writer);
    if (!parts) return;
    const { starts, counts } = parts;
    for (let i = partAt(starts, first); (starts[i] as number) < first + count; i++) {
      counts[i] = (counts[i] as number) - 1;
    }
  }

  /** Whether a run holds a record */
  has(id: string): boolean {
    if (this.#parts.size === 0) return false;
    const at = parseRecordId(id);
    const parts = at && this.#parts.get(at.writer);
    if (!at || !parts) return false;
    const i = partAt(parts.starts, at.number);
    return i >= 0 && (parts.counts[i] as number) > 0;
  }

  /** Whether a run shares a record with a run */
  overlaps({ writer, first, count }: RecordRun): boolean {
    const parts = this.#parts.get(writer);
    if (!parts) return false;
    const { starts, counts } = parts;
    for (let i = Math.max(0, partAt(starts, first)); i < starts.length; i++) {
      if ((starts[i] as number) >= first + count) return false;
      if ((counts[i] as number) > 0) return true;
    }
    return false;
  }
}

/**
 * A set of record ids of the current form, as a bit for the number of each in pages of numbers (an
 * id of another form is in no run, and is not kept)
 */
export class RecordNumbers {
  /** The pages of each writer that hold a number, by the number of the page */
  readonly #pages = new Map<string, Map<number, NumberPage>>();

  constructor(ids: Iterable<string> = []) {
    for (const id of ids) this.add(id);
  }

  /** Adds an id (an opaque id is left out) */
  add(id: string): void {
    const p = parseRecordId(id);
    if (!p) return;
    let pages = this.#pages.get(p.writer);
    if (!pages) {
      pages = new Map();
      this.#pages.set(p.writer, pages);
    }
    const k = Math.floor(p.number / PAGE);
    let page = pages.get(k);
    if (!page) {
      page = { bits: new Uint32Array(WORDS), size: 0 };
      pages.set(k, page);
    }
    const i = p.number - k * PAGE;
    const word = page.bits[i >> 5] as number;
    const bit = 1 << (i & 31);
    if ((word & bit) !== 0) return;
    page.bits[i >> 5] = word | bit;
    page.size++;
  }

  /** Takes an id away */
  delete(id: string): void {
    const p = parseRecordId(id);
    const pages = p && this.#pages.get(p.writer);
    if (!pages) return;
    const k = Math.floor(p.number / PAGE);
    const page = pages.get(k);
    if (!page) return;
    const i = p.number - k * PAGE;
    const word = page.bits[i >> 5] as number;
    const bit = 1 << (i & 31);
    if ((word & bit) === 0) return;
    page.bits[i >> 5] = word & ~bit;
    if (--page.size > 0) return;
    pages.delete(k);
    if (pages.size === 0) this.#pages.delete(p.writer);
  }

  /** Whether the set holds an id of a run of numbers of a writer */
  overlaps(writer: string, first: number, count: number): boolean {
    for (const _ of this.#in(writer, first, count)) return true;
    return false;
  }

  /** The ids of the set in a run of numbers of a writer */
  idsIn(writer: string, first: number, count: number): string[] {
    const out: string[] = [];
    for (const n of this.#in(writer, first, count)) out.push(recordId(writer, n));
    return out;
  }

  /** The numbers of the set in a run of numbers of a writer */
  *#in(writer: string, first: number, count: number): Iterable<number> {
    const pages = this.#pages.get(writer);
    if (!pages || count <= 0) return;
    const end = first + count;
    const from = Math.floor(first / PAGE);
    const to = Math.floor((end - 1) / PAGE);
    // The pages of the run, or those the writer has: the fewer
    if (to - from < pages.size) {
      for (let k = from; k <= to; k++) {
        const page = pages.get(k);
        if (page) yield* numbersOf(page, k, first, end);
      }
      return;
    }
    for (const [k, page] of pages) {
      if (k >= from && k <= to) yield* numbersOf(page, k, first, end);
    }
  }
}

/** The numbers of a page from `first` up to `end` */
function* numbersOf(page: NumberPage, k: number, first: number, end: number): Iterable<number> {
  const start = k * PAGE;
  for (let w = 0; w < WORDS; w++) {
    let word = page.bits[w] as number;
    while (word !== 0) {
      const low = 31 - Math.clz32(word & -word);
      word &= word - 1;
      const n = start + w * 32 + low;
      if (n >= end) return;
      if (n >= first) yield n;
    }
  }
}

/**
 * A map by record ids that tells whether a key of it is in a run of numbers of a writer. The numbers
 * are kept from the first time it is asked: a map never asked costs what a map does. It is made empty
 */
export class RecordMap<V> extends Map<string, V> {
  #numbers: RecordNumbers | null = null;

  override set(id: string, value: V): this {
    this.#numbers?.add(id);
    return super.set(id, value);
  }

  override delete(id: string): boolean {
    this.#numbers?.delete(id);
    return super.delete(id);
  }

  override clear(): void {
    this.#numbers = null;
    super.clear();
  }

  #read(): RecordNumbers {
    this.#numbers ??= new RecordNumbers(this.keys());
    return this.#numbers;
  }

  /** Whether a key is in a run of numbers of a writer */
  overlaps(writer: string, first: number, count: number): boolean {
    return this.size > 0 && this.#read().overlaps(writer, first, count);
  }

  /** The keys in a run of numbers of a writer, in no order */
  idsIn(writer: string, first: number, count: number): string[] {
    return this.size > 0 ? this.#read().idsIn(writer, first, count) : [];
  }
}
