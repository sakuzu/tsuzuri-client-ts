// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Sets of records held as runs of the numbers of their writers, so that a selection of many rows
 * of a block is one run however many rows it names
 *
 * - A set holds runs of record ids of the current form (a writer and the numbers `first` to
 *   `first + count - 1`), sorted by writer then number, apart and not touching, and the ids of
 *   another form (opaque), sorted
 */

import { parseRecordId, recordId } from './ids.js';

/** A run of record ids: those of a writer with the numbers `first` to `first + count - 1` */
export interface RecordRun {
  /** The writer id */
  readonly writer: string;
  /** The first number */
  readonly first: number;
  /** How many numbers */
  readonly count: number;
}

/** Runs merged: sorted, and those that touch or overlap made one */
export function mergeRuns(runs: readonly RecordRun[]): RecordRun[] {
  const sorted = [...runs].sort((a, b) =>
    a.writer !== b.writer ? (a.writer < b.writer ? -1 : 1) : a.first - b.first,
  );
  const out: { writer: string; first: number; count: number }[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && last.writer === r.writer && r.first <= last.first + last.count) {
      last.count = Math.max(last.count, r.first + r.count - last.first);
    } else {
      out.push({ writer: r.writer, first: r.first, count: r.count });
    }
  }
  return out;
}

/** A set of records */
export interface RecordSet {
  /** Runs of record ids of the current form: sorted by writer then number, apart */
  readonly runs: readonly RecordRun[];
  /** Ids of another form, sorted, each once */
  readonly opaque: readonly string[];
}

/** The set of no record */
export const EMPTY_SET: RecordSet = { runs: [], opaque: [] };

function byWriter(a: RecordRun, b: RecordRun): number {
  if (a.writer !== b.writer) return a.writer < b.writer ? -1 : 1;
  return a.first - b.first;
}

/** Runs sorted and merged where they touch or overlap */
export function normalRuns(runs: readonly RecordRun[]): RecordRun[] {
  const sorted = [...runs].filter((r) => r.count > 0).sort(byWriter);
  const out: { writer: string; first: number; count: number }[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && last.writer === r.writer && r.first <= last.first + last.count) {
      last.count = Math.max(last.count, r.first + r.count - last.first);
    } else {
      out.push({ writer: r.writer, first: r.first, count: r.count });
    }
  }
  return out;
}

/** A set of runs and opaque ids */
export function setOf(runs: readonly RecordRun[], opaque: readonly string[] = []): RecordSet {
  return { runs: normalRuns(runs), opaque: [...new Set(opaque)].sort() };
}

/** The set of some record ids */
export function setOfIds(ids: Iterable<string>): RecordSet {
  const runs: RecordRun[] = [];
  const opaque: string[] = [];
  for (const id of ids) {
    const p = parseRecordId(id);
    if (p) runs.push({ writer: p.writer, first: p.number, count: 1 });
    else opaque.push(id);
  }
  return setOf(runs, opaque);
}

/** Whether a set holds no record */
export function isEmptySet(s: RecordSet): boolean {
  return s.runs.length === 0 && s.opaque.length === 0;
}

/** The number of records of a set */
export function sizeOf(s: RecordSet): number {
  let n = s.opaque.length;
  for (const r of s.runs) n += r.count;
  return n;
}

/** The records of either set */
export function union(a: RecordSet, b: RecordSet): RecordSet {
  if (isEmptySet(a)) return b;
  if (isEmptySet(b)) return a;
  return setOf([...a.runs, ...b.runs], [...a.opaque, ...b.opaque]);
}

/** The records in any of some sets, however many: each is read once */
export function unionOf(sets: readonly RecordSet[]): RecordSet {
  const some = sets.filter((s) => !isEmptySet(s));
  if (some.length < 2) return some[0] ?? EMPTY_SET;
  return setOf(
    some.flatMap((s) => s.runs),
    some.flatMap((s) => s.opaque),
  );
}

/** The records of `a` that are not in `b` */
export function subtract(a: RecordSet, b: RecordSet): RecordSet {
  if (isEmptySet(a) || isEmptySet(b)) return a;
  const out: RecordRun[] = [];
  let j = 0;
  for (const r of a.runs) {
    const end = r.first + r.count;
    // The runs of `b` before this one are before the next ones too
    while (j < b.runs.length) {
      const x = b.runs[j] as RecordRun;
      if (x.writer < r.writer || (x.writer === r.writer && x.first + x.count <= r.first)) j++;
      else break;
    }
    let start = r.first;
    for (let k = j; k < b.runs.length && start < end; k++) {
      const x = b.runs[k] as RecordRun;
      if (x.writer !== r.writer || x.first >= end) break;
      if (x.first > start) out.push({ writer: r.writer, first: start, count: x.first - start });
      start = Math.max(start, x.first + x.count);
    }
    if (start < end) out.push({ writer: r.writer, first: start, count: end - start });
  }
  const gone = new Set(b.opaque);
  return { runs: out, opaque: a.opaque.filter((id) => !gone.has(id)) };
}

/** The records in both */
export function intersect(a: RecordSet, b: RecordSet): RecordSet {
  if (isEmptySet(a) || isEmptySet(b)) return EMPTY_SET;
  return subtract(a, subtract(a, b));
}

/** Whether every record of `a` is in `b` */
export function isSubset(a: RecordSet, b: RecordSet): boolean {
  return isEmptySet(subtract(a, b));
}

/** The run of a set that holds a number of a writer (undefined when none) */
export function runAt(s: RecordSet, writer: string, number: number): RecordRun | undefined {
  let lo = 0;
  let hi = s.runs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = s.runs[mid] as RecordRun;
    if (r.writer < writer || (r.writer === writer && r.first + r.count <= number)) lo = mid + 1;
    else if (r.writer > writer || r.first > number) hi = mid - 1;
    else return r;
  }
  return undefined;
}

/** Whether a set holds a record */
export function hasId(s: RecordSet, id: string): boolean {
  const p = parseRecordId(id);
  if (!p) return s.opaque.includes(id);
  return runAt(s, p.writer, p.number) !== undefined;
}

/** Whether a set holds every record of a run */
export function holdsRun(s: RecordSet, run: RecordRun): boolean {
  const r = runAt(s, run.writer, run.first);
  return r !== undefined && r.first + r.count >= run.first + run.count;
}

/** Whether a set holds a record of a run */
export function overlapsRun(s: RecordSet, run: RecordRun): boolean {
  // The first run that ends after the start of this one
  let lo = 0;
  let hi = s.runs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const r = s.runs[mid] as RecordRun;
    const before = r.writer === run.writer ? r.first + r.count <= run.first : r.writer < run.writer;
    if (before) lo = mid + 1;
    else hi = mid;
  }
  const r = s.runs[lo];
  return (
    run.count > 0 && r !== undefined && r.writer === run.writer && r.first < run.first + run.count
  );
}

/** The record ids of a set: every record, one by one (for a few records, or none of the rows) */
export function idsOf(s: RecordSet): string[] {
  const out: string[] = [];
  for (const r of s.runs)
    for (let i = 0; i < r.count; i++) out.push(recordId(r.writer, r.first + i));
  out.push(...s.opaque);
  return out;
}
