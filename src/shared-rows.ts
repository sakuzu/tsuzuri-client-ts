// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The shared rows of a snapshot (the protocol, section 13.1, "Shared rows"): the rows of attaches
 * its manifest names in `sharedRows` in place of holding them in its blocks, read from the blocks
 * of the imports
 *
 * - {@link sharedRowsOf} reads the member of the manifest and refuses one that is not of the form
 * - {@link SharedAttachRows} is the shared rows of an attach in the columns of its block, as a state
 *   takes the rows of a block of a snapshot ({@link SnapshotRows})
 * - {@link checkEachRowOnce} sees that every row of the attaches is there once
 */

import type { CoordinateDimensions, Page, Value } from '@sakuzu/tabane';
import { type BlockRow, blockRowFields, checkColumns, dimensionsOfPage } from './block-rows.js';
import { TsuzuriError } from './errors.js';
import { isWriterId, recordId } from './ids.js';
import type { RecordRun } from './record-sets.js';
import { RowBlockReader } from './row-block-reader.js';
import { isBulkKind, type Schema } from './schema.js';
import type { Revision } from './shape.js';
import {
  AttachedRows,
  type BlockRows,
  type DocumentRecord,
  type ParentRun,
  type RecordHead,
  type SnapshotRows,
} from './store.js';
import type { BlockSummary, RevisionTuple } from './summary.js';
import { compareUtf8 } from './util.js';

/**
 * A group of the shared rows of a snapshot: rows of one attach whose last writes are the same (the
 * protocol, section 13.1)
 */
export interface SharedRows {
  /** The name of the attach, one of the `blockStates` of the snapshot */
  readonly attach: string;
  /**
   * The numbers of the rows in the attach, from 0, as runs in growing order that neither overlap
   * nor touch
   */
  readonly rows: readonly (readonly [first: number, count: number])[];
  /** What made the rows */
  readonly created: RevisionTuple;
  /** The last `replace` since (absent for none) */
  readonly replaced?: RevisionTuple;
  /** For rows that are tombstones: the revision of the tombstone */
  readonly deleted?: RevisionTuple;
  /** For rows deleted and brought back: the restore. Never beside `deleted` */
  readonly restored?: RevisionTuple;
}

const REVISIONS = ['created', 'replaced', 'deleted', 'restored'] as const;

/** The members of a group: it has no other */
const MEMBERS: ReadonlySet<string> = new Set(['attach', 'rows', ...REVISIONS]);

function refused(what: string): TsuzuriError {
  return new TsuzuriError('invalidSummary', `the shared rows of a snapshot: ${what}`);
}

function isFrom(v: unknown, least: number): v is number {
  return Number.isSafeInteger(v) && (v as number) >= least;
}

function isRevision(v: unknown): v is RevisionTuple {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    isFrom(v[0], 1) &&
    typeof v[1] === 'string' &&
    isWriterId(v[1]) &&
    isFrom(v[2], 1)
  );
}

/** Whether a revision is one that may come after another: of a later serial, or the same one */
function follows(next: RevisionTuple, last: RevisionTuple): boolean {
  if (next[0] !== last[0]) return next[0] > last[0];
  return next[1] === last[1] && next[2] === last[2];
}

function checkRevisions(g: SharedRows): void {
  if (g.created === undefined) throw refused(`a group of ${g.attach} without created`);
  for (const name of REVISIONS) {
    if (g[name] !== undefined && !isRevision(g[name])) {
      throw refused(`${name} of a group of ${g.attach} is not a revision`);
    }
  }
  if (g.deleted && g.restored) throw refused(`a group of ${g.attach} both deleted and restored`);
  const { created, replaced } = g;
  if (replaced && !follows(replaced, created)) {
    throw refused(`replaced of a group of ${g.attach} does not follow created`);
  }
  const last = g.deleted ?? g.restored;
  if (last && !(follows(last, created) && follows(last, replaced ?? created))) {
    throw refused(`the tombstone of a group of ${g.attach} does not follow what is before it`);
  }
}

/** The most rows of an attach: a state holds a bit for each, in an array of 32-bit indices */
const MOST_ROWS = 2 ** 31 - 8;

/** Refuses an attach whose rows could not be told by their numbers */
function checkAttach(b: BlockSummary): void {
  if (
    typeof b.name !== 'string' ||
    typeof b.block !== 'string' ||
    typeof b.kind !== 'string' ||
    typeof b.key !== 'string' ||
    typeof b.writer !== 'string' ||
    !isWriterId(b.writer) ||
    !isFrom(b.first, 1) ||
    !isFrom(b.count, 1) ||
    b.count > MOST_ROWS ||
    !isFrom(b.row ?? 0, 0) ||
    b.name !== recordId(b.writer, b.first) ||
    !(b.parent === null || typeof b.parent === 'string') ||
    !isRevision(b.revision)
  ) {
    throw refused(`the attach ${String(b.name)} is not one`);
  }
}

function checkRuns(g: SharedRows, count: number): void {
  if (!Array.isArray(g.rows) || g.rows.length === 0) throw refused(`no rows of ${g.attach}`);
  let next = 0;
  for (const run of g.rows as readonly unknown[]) {
    if (!Array.isArray(run) || run.length !== 2 || !isFrom(run[0], next) || !isFrom(run[1], 1)) {
      throw refused(`the runs of a group of ${g.attach} are not runs in growing order`);
    }
    if (run[1] > count - run[0]) throw refused(`a row ${g.attach} does not count`);
    // The next run starts after a row that is not of the group: they do not touch
    next = run[0] + run[1] + 1;
  }
}

/** Refuses a row in two groups of an attach */
function checkApart(attach: string, groups: readonly SharedRows[]): void {
  if (groups.length < 2) return;
  const runs = groups.flatMap((g) => g.rows).sort((a, b) => a[0] - b[0]);
  let end = 0;
  for (const [first, count] of runs) {
    if (first < end) throw refused(`a row of ${attach} is in two groups`);
    end = first + count;
  }
}

/**
 * The shared rows of the `extra` of a manifest (none when it has no `sharedRows`)
 *
 * @param extra - The `extra` of the manifest
 * @param blockStates - Its `blockStates`
 * @throws TsuzuriError (`invalidSummary`) when they are not of the form of the protocol. The kinds
 *   of the attaches are checked with a schema ({@link checkSharedKinds}), and that no row is
 *   missing once the rows are put ({@link checkEachRowOnce})
 */
export function sharedRowsOf(
  extra: Readonly<Record<string, unknown>>,
  blockStates: readonly BlockSummary[],
): readonly SharedRows[] {
  const list = extra.sharedRows;
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length === 0) throw refused('not a list of groups');
  const attaches = new Map(blockStates.map((b) => [b?.name, b]));
  if (attaches.size < blockStates.length) throw refused('two attaches of one name');
  const revisions = new Set<string>();
  let same: SharedRows[] = [];
  let before: SharedRows | undefined;
  for (const g of list as SharedRows[]) {
    if (g === null || typeof g !== 'object' || !Object.keys(g).every((k) => MEMBERS.has(k))) {
      throw refused('a group that is not one');
    }
    const attach = attaches.get(g.attach);
    if (!attach) throw refused('a group of no attach');
    checkAttach(attach);
    checkRuns(g, attach.count);
    checkRevisions(g);
    const order = before ? compareUtf8(before.attach, g.attach) : -1;
    if (order > 0) throw refused('the groups are not in the order of their attaches');
    if (order < 0) {
      if (before) checkApart(before.attach, same);
      same = [];
      revisions.clear();
    } else if (firstOf(same.at(-1) as SharedRows) >= firstOf(g)) {
      throw refused(`the groups of ${g.attach} are not in the order of their rows`);
    }
    const key = JSON.stringify(REVISIONS.map((name) => g[name] ?? null));
    if (revisions.has(key)) throw refused(`two groups of ${g.attach} of the same revisions`);
    revisions.add(key);
    same.push(g);
    before = g;
  }
  if (before) checkApart(before.attach, same);
  return list as SharedRows[];
}

function firstOf(g: SharedRows): number {
  return (g.rows[0] as SharedRows['rows'][number])[0];
}

/** An attach whose rows a snapshot shares, with the groups of them */
export interface SharedAttach {
  readonly attach: BlockSummary;
  readonly groups: readonly SharedRows[];
}

/** The attaches a list of shared rows names, in its order, each with its groups */
export function sharedAttachesOf(snapshot: {
  readonly sharedRows: readonly SharedRows[];
  readonly blockStates: readonly BlockSummary[];
}): SharedAttach[] {
  const groups = new Map<string, SharedRows[]>();
  for (const g of snapshot.sharedRows) {
    const list = groups.get(g.attach);
    if (list) list.push(g);
    else groups.set(g.attach, [g]);
  }
  const attaches = new Map<string, BlockSummary>();
  for (const b of snapshot.blockStates) if (groups.has(b.name)) attaches.set(b.name, b);
  return [...groups].map(([name, list]) => ({
    attach: attaches.get(name) as BlockSummary,
    groups: list,
  }));
}

/**
 * Checks the kinds of the attaches whose rows a snapshot shares: rows of a bulk kind with columns
 *
 * @throws TsuzuriError (`invalidSummary`) for a kind that is not bulk, and (`blockRow`,
 *   `columnsMissing`) for one the schema does not hold or holds without columns, as for a row of a
 *   block of a snapshot
 */
export function checkSharedKinds(schema: Schema, attaches: readonly SharedAttach[]): void {
  for (const { attach: b } of attaches) {
    if (!isBulkKind(schema, b.kind)) {
      throw refused(`rows of ${b.name}, of the kind ${b.kind} that is not bulk`);
    }
    checkColumns(schema, b.kind);
  }
}

/** The place of the last of `count` items that starts at a number or before it (-1 for none) */
function lastAt(count: number, startOf: (k: number) => number, number: number): number {
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (startOf(mid) <= number) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** A page of a block of an import */
interface ImportPage {
  /** The number in the block of its first row */
  readonly first: number;
  readonly reader: RowBlockReader;
  readonly dimensions: CoordinateDimensions | undefined;
}

/** The pages of a block of an import, their rows read by their numbers in the block */
export class ImportPages {
  /** The number of the rows of the block */
  readonly count: number;
  readonly #pages: readonly ImportPage[];

  constructor(pages: readonly Page[]) {
    let first = 0;
    this.#pages = pages.map((page) => {
      const at = { first, reader: new RowBlockReader(page), dimensions: dimensionsOfPage(page) };
      first += page.length;
      return at;
    });
    this.count = first;
  }

  #row(i: number): BlockRow {
    const at = lastAt(this.#pages.length, (k) => (this.#pages[k] as ImportPage).first, i);
    const page = this.#pages[at] as ImportPage;
    return { ...page.reader.row(i - page.first), dimensions: page.dimensions };
  }

  /** The rows as those of a block an attach of a kind names */
  rowsOf(schema: Schema, kind: string): BlockRows {
    return {
      count: this.count,
      getRow: (i): Readonly<Record<string, Value>> => blockRowFields(schema, kind, this.#row(i)),
    };
  }
}

function revisionOfTuple(t: RevisionTuple): Revision {
  return { serial: t[0], writer: t[1], batchNumber: t[2] };
}

/** A run of the shared rows of an attach: `count` rows from the number `first`, all of `group` */
interface SharedRun {
  readonly first: number;
  readonly count: number;
  readonly group: SharedRows;
}

/**
 * The shared rows of an attach, of every group of it, in the columns of its block: one for each
 * attach, however many groups it has, for rows deleted one by one are each a group
 */
export class SharedAttachRows implements SnapshotRows {
  readonly parents: readonly ParentRun[];
  readonly count: number;
  readonly runs: readonly RecordRun[];
  readonly #attached: AttachedRows;
  /** The runs of every group, in the order of the numbers of their rows */
  readonly #shared: readonly SharedRun[];
  /** The place among the rows of the first row of each run */
  readonly #starts: readonly number[];

  constructor(schema: Schema, { attach, groups }: SharedAttach, rows: BlockRows) {
    this.#attached = new AttachedRows(
      schema,
      { ...attach, row: attach.row ?? 0, revision: revisionOfTuple(attach.revision) },
      rows,
    );
    this.#shared = groups
      .flatMap((group) => group.rows.map(([first, count]) => ({ first, count, group })))
      .sort((a, b) => a.first - b.first);
    const starts: number[] = [];
    // Rows of two groups next to each other are one run of ids
    const runs: { writer: string; first: number; count: number }[] = [];
    let count = 0;
    for (const run of this.#shared) {
      starts.push(count);
      count += run.count;
      const first = attach.first + run.first;
      const last = runs.at(-1);
      if (last && last.first + last.count === first) last.count += run.count;
      else runs.push({ writer: attach.writer, first, count: run.count });
    }
    this.#starts = starts;
    this.count = count;
    this.runs = runs;
    this.parents = [{ parent: attach.parent, count }];
  }

  /** The number in the attach of row `i` of these, and its group */
  #at(i: number): { readonly number: number; readonly group: SharedRows } {
    const at = lastAt(this.#starts.length, (k) => this.#starts[k] as number, i);
    const { first, group } = this.#shared[at] as SharedRun;
    return { number: first + i - (this.#starts[at] as number), group };
  }

  getHead(i: number): RecordHead {
    const { number, group } = this.#at(i);
    const head = this.#attached.getHead(number);
    return group.deleted ? { ...head, deleted: true } : head;
  }

  getRecord(i: number): DocumentRecord {
    const { number, group } = this.#at(i);
    const { created, replaced, deleted, restored } = group;
    const r = this.#attached.getRecord(number);
    r.created = revisionOfTuple(created);
    r.deleted = deleted !== undefined;
    if (replaced) r.base = revisionOfTuple(replaced);
    // A tombstone of the replace has no revision of its own: that of the replace is its default
    const tombstone = deleted && deleted[0] === replaced?.[0] ? undefined : (deleted ?? restored);
    if (tombstone) r.writes.set('$deleted', revisionOfTuple(tombstone));
    return r;
  }
}

/** What an attach is of the ids of its rows */
export interface AttachRun {
  readonly name: string;
  readonly writer: string;
  readonly first: number;
  readonly count: number;
}

/** The attaches of each writer, by their first numbers */
export type AttachRuns = ReadonlyMap<string, readonly AttachRun[]>;

export function attachRunsOf(attaches: Iterable<AttachRun>): AttachRuns {
  const out = new Map<string, AttachRun[]>();
  for (const b of attaches) {
    const list = out.get(b.writer);
    if (list) list.push(b);
    else out.set(b.writer, [b]);
  }
  for (const list of out.values()) list.sort((a, b) => a.first - b.first);
  return out;
}

/** The place of the last attach of a list that starts at a number or before it (-1 for none) */
export function lastAttachAt(list: readonly AttachRun[], number: number): number {
  return lastAt(list.length, (k) => (list[k] as AttachRun).first, number);
}

/**
 * Checks that every row of attaches is once among runs of ids, in any order
 *
 * @throws TsuzuriError (`invalidSummary`) when one is missing or there twice
 */
export function checkEachRowOnce(attaches: readonly AttachRun[], runs: Iterable<RecordRun>): void {
  const byWriter = attachRunsOf(attaches);
  /** The rows of each attach, by their numbers, as runs from the first to before the second */
  const rows = new Map<string, [number, number][]>(attaches.map((a) => [a.name, []]));
  for (const run of runs) {
    const list = byWriter.get(run.writer);
    if (!list) continue;
    const end = run.first + run.count;
    for (let k = Math.max(lastAttachAt(list, run.first), 0); k < list.length; k++) {
      const { name, first, count } = list[k] as AttachRun;
      if (first >= end) break;
      const from = Math.max(run.first - first, 0);
      const to = Math.min(end - first, count);
      if (from < to) rows.get(name)?.push([from, to]);
    }
  }
  for (const { name, count } of attaches) {
    let next = 0;
    for (const [from, to] of (rows.get(name) ?? []).sort((a, b) => a[0] - b[0])) {
      if (from < next) throw refused(`the row ${from} of ${name} is there twice`);
      if (from > next) throw refused(`the row ${next} of ${name} is missing`);
      next = to;
    }
    if (next < count) throw refused(`the row ${next} of ${name} is missing`);
  }
}
