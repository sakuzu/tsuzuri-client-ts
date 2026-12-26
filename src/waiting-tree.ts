// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * What the waiting batches of a replica read of the tree of the records (the protocol, section 9)
 *
 * A move is applied only when the record and its new parent are live, and not under the record
 * itself, and a delete, of a record or of a part of one, does nothing to what its batch deleted
 * with a container (section 8.5): what becomes of them follows the containers of the records, which
 * their batch does not write. This index names those containers, so that a replica applies its
 * waiting batches again when one of them changes, and only then
 */

import type { Applied } from './apply.js';
import { type AttachOperation, attachName, type Batch } from './batch.js';
import { isWriterId, parseRecordId, recordId } from './ids.js';
import type { RecordRun } from './record-sets.js';
import { RecordMap, RunCover } from './run-table.js';
import { isSelection } from './selection.js';
import { attachOver, headOf, type RecordHead, type RulesState } from './store.js';

/** The head of a record of a state (undefined for none) */
export function headIn(state: RulesState, id: string): RecordHead | undefined {
  return state.getRecordHead ? state.getRecordHead(id) : headOf(state.getRecord(id));
}

/** A batch that waits, with what it writes */
export interface WaitingTargets {
  /** The batch */
  readonly batch: Batch;
  /** The records it writes */
  readonly records: ReadonlySet<string>;
  /** The attaches it attaches or detaches, by their names */
  readonly blocks: ReadonlySet<string>;
}

/** The name of the attach an `attach` makes or makes again (null for one of no name) */
export function attachNameOf(op: AttachOperation): string | null {
  return isWriterId(op.writer) && Number.isSafeInteger(op.first) && op.first >= 0
    ? attachName(op)
    : null;
}

/** Some records: by their ids, and by runs of them */
interface Named {
  readonly ids: readonly string[];
  readonly runs: readonly RecordRun[];
}

/** The operations judged by the containers of the records they name, and that change them */
const CHANGING: ReadonlySet<string> = new Set([
  'place',
  'delete',
  'restore',
  'deleteMany',
  'restoreMany',
]);
/** Those judged by the containers that change no container */
const PARTS: ReadonlySet<string> = new Set(['vertexDelete', 'partDelete', 'textDelete']);

/** The records the operations of a batch name, of those of some types only when given */
function namedOf(b: Batch, isOf?: (type: string) => boolean): Named {
  const ids: string[] = [];
  const runs: RecordRun[] = [];
  for (const op of b.operations) {
    if (isOf && !isOf(op.type)) continue;
    if ('id' in op) ids.push(op.id);
    else if ('selection' in op && isSelection(op.selection)) {
      for (const id of op.selection.ids ?? []) ids.push(id);
      for (const [name, list] of op.selection.rows ?? []) {
        // An attach is named by the id of its first row
        const at = parseRecordId(name);
        if (!at) continue;
        for (const x of list) {
          const [first, count] = typeof x === 'number' ? [x, 1] : x;
          runs.push({ writer: at.writer, first: at.number + first, count });
        }
      }
    }
  }
  return { ids, runs };
}

const isChanging = (type: string) => CHANGING.has(type);
const isJudged = (type: string) => CHANGING.has(type) || PARTS.has(type);

/**
 * The records and the containers of the waiting batches. It is made of the batches that wait at a
 * time, and stays right (it may name too much) when some of them leave
 */
export class WaitingTree {
  /** The records the batches write */
  readonly records = new Set<string>();
  /** The attaches they attach or detach, by their names */
  readonly blocks = new Set<string>();
  /**
   * The records whose place or life decides what an operation of the batches does: the new parents
   * and what they are under, and what the records they move, delete or restore are under
   */
  readonly containers = new Set<string>();
  /** The records whose operations are judged by containers, with how many name each */
  readonly #judged = new RecordMap<number>();
  /** Those named by the rows of a selection */
  readonly #judgedRuns: RunCover;
  /** The attaches the batches attach and detach, with how many do each */
  readonly #attaching = new Map<string, number>();
  /** The rows of those attaches */
  readonly #attachingRows: RunCover;
  /** The runs of the rows of those attaches, by their names */
  readonly #rowsOf = new Map<string, RecordRun>();
  /** The records their selections name by id: one that is not there skips the operation */
  readonly #selected = new Set<string>();
  /** The attaches whose rows are containers or are named by a selection, by their names */
  readonly #readBlocks = new Set<string>();
  /**
   * Whether the batches change the containers themselves: an operation applied again alone would
   * then be judged by containers that later batches changed
   */
  readonly isOrdered: boolean;
  readonly #confirmed: RulesState;

  constructor(waiting: readonly WaitingTargets[], confirmed: RulesState) {
    this.#confirmed = confirmed;
    const changedIds: string[] = [];
    const changedRuns: RecordRun[] = [];
    const judgedRuns: RecordRun[] = [];
    const attachingRows: RecordRun[] = [];
    for (const w of waiting) {
      for (const id of w.records) this.records.add(id);
      for (const n of w.blocks) this.blocks.add(n);
      const { ids, runs } = namedOf(w.batch, isJudged);
      for (const id of ids) {
        this.#judged.set(id, (this.#judged.get(id) ?? 0) + 1);
        this.#hold(headIn(confirmed, id)?.parent);
      }
      for (const run of runs) this.#holdRun(run);
      for (const run of runs) judgedRuns.push(run);
      const changed = namedOf(w.batch, isChanging);
      for (const id of changed.ids) changedIds.push(id);
      for (const run of changed.runs) changedRuns.push(run);
      for (const op of w.batch.operations) {
        if (op.type === 'place') this.#hold(op.parent);
        else if (op.type === 'create') this.#hold(op.place?.parent);
        else if (op.type === 'attach') {
          this.#hold(op.parent);
          const name = attachNameOf(op);
          if (name !== null) {
            this.#rowsOf.set(name, { writer: op.writer, first: op.first, count: op.count });
          }
        } else if (op.type === 'detach' && !this.#rowsOf.has(op.attach)) {
          const run = confirmed.getBlock(op.attach);
          if (run) {
            const { writer, first, count } = run;
            this.#rowsOf.set(op.attach, { writer, first, count });
          }
        }
        if ('selection' in op && isSelection(op.selection)) {
          for (const id of op.selection.ids ?? []) this.#selected.add(id);
          for (const [name] of op.selection.rows ?? []) this.#readBlocks.add(name);
        }
      }
      for (const name of attachNamesOf(w.batch)) {
        this.#attaching.set(name, (this.#attaching.get(name) ?? 0) + 1);
      }
    }
    // Once the rows of every attach are known: a detach may come before the attach of its name
    for (const w of waiting) {
      for (const name of attachNamesOf(w.batch)) {
        const run = this.#rowsOf.get(name);
        if (run) attachingRows.push(run);
      }
    }
    this.#judgedRuns = new RunCover(judgedRuns);
    this.#attachingRows = new RunCover(attachingRows);
    const changed = new RunCover(changedRuns);
    this.isOrdered =
      changedIds.some((id) => this.containers.has(id)) ||
      [...this.containers].some((id) => changed.has(id) || this.#attachingRows.has(id));
  }

  /** Takes a record and what it is under as containers */
  #hold(id: string | null | undefined): void {
    for (let cur = id; typeof cur === 'string' && !this.containers.has(cur); ) {
      this.containers.add(cur);
      const head = headIn(this.#confirmed, cur);
      if (head && head.block !== null) this.#readBlocks.add(head.block);
      cur = head?.parent;
    }
  }

  /** Takes what the rows of a run are under as containers: those of it that are there */
  #holdRun(run: RecordRun): void {
    const end = run.first + run.count;
    for (let from = run.first; from < end; ) {
      const b = attachOver(this.#confirmed, run.writer, from, end - from);
      if (!b) return;
      const last = Math.min(end, b.first + b.count);
      for (let i = Math.max(from, b.first); i < last; i++) {
        this.#hold(headIn(this.#confirmed, recordId(run.writer, i))?.parent);
      }
      from = last;
    }
  }

  /** Follows a batch that waits no longer: what it named needs no other batch for it */
  leave(b: Batch): void {
    const { ids, runs } = namedOf(b, isJudged);
    for (const id of ids) takeOne(this.#judged, id);
    for (const run of runs) this.#judgedRuns.delete(run);
    for (const name of attachNamesOf(b)) {
      takeOne(this.#attaching, name);
      const run = this.#rowsOf.get(name);
      if (run) this.#attachingRows.delete(run);
    }
  }

  /** Whether the batches read any record they need not write */
  get readsRecords(): boolean {
    return this.containers.size > 0 || this.#selected.size > 0;
  }

  /** Whether what a record is decides more than what is done to it: a container, or one selected */
  reads(id: string): boolean {
    return this.containers.has(id) || this.#selected.has(id);
  }

  /** The same of an attach: containers are its rows, or a selection names them */
  readsBlock(name: string): boolean {
    return this.#readBlocks.has(name);
  }

  /** Whether a batch applied to the confirmed state changed a container, or what a selection finds */
  isReachedBy(applied: Applied): boolean {
    for (const n of applied.blocks) if (this.#readBlocks.has(n)) return true;
    if (standsOtherwise(applied, this.#selected)) return true;
    if (standsOtherwise(applied, this.containers)) return true;
    return this.#readsRowOf(applied.rows ?? []);
  }

  /**
   * Whether a batch applied to the confirmed state moved a record the operations of the waiting
   * batches name: it is under other containers now, which the index does not name
   */
  isOutdatedBy(applied: Applied): boolean {
    if (standsOtherwise(applied, this.#judged)) return true;
    for (const id of applied.touched) {
      if (isMoved(applied, id) && this.#judgedRuns.has(id)) return true;
    }
    return (applied.rows ?? []).some((run) => this.#judgedRuns.overlaps(run));
  }

  /**
   * Whether some records and attaches cannot be made again apart from the others: rows a waiting
   * batch attaches or detaches (that is judged by the attach whole), and records judged by
   * containers the waiting batches change
   */
  needsAll(
    ids: ReadonlySet<string> | readonly string[],
    runs: readonly RecordRun[] = [],
    names: Iterable<string> = [],
  ): boolean {
    if (this.#attaching.size > 0) {
      for (const n of names) if (this.#attaching.has(n)) return true;
      if (runs.some((run) => this.#attachingRows.overlaps(run))) return true;
      for (const id of ids) if (this.#attachingRows.has(id)) return true;
    }
    if (!this.isOrdered) return false;
    for (const run of runs) {
      if (this.#judgedRuns.overlaps(run)) return true;
      if (this.#judged.overlaps(run.writer, run.first, run.count)) return true;
    }
    for (const id of ids) if (this.#judged.has(id) || this.#judgedRuns.has(id)) return true;
    return false;
  }

  /** Whether what a batch that left ({@link leave}) wrote cannot be made again apart */
  needsAllOf(b: Batch): boolean {
    const { ids, runs } = namedOf(b);
    return this.needsAll(ids, runs, attachNamesOf(b));
  }

  /** Whether a batch writes what the others read: a container, or a record a selection names */
  isReachedByBatch(b: Batch): boolean {
    const { ids, runs } = namedOf(b);
    if (ids.some((id) => this.reads(id))) return true;
    return this.#readsRowOf(runs);
  }

  /** Whether what the batches read is a row of some runs */
  #readsRowOf(runs: readonly RecordRun[]): boolean {
    if (runs.length === 0) return false;
    const rows = new RunCover(runs);
    for (const id of this.containers) if (rows.has(id)) return true;
    for (const id of this.#selected) if (rows.has(id)) return true;
    return false;
  }
}

/** Takes one off a count, which leaves the map at none */
function takeOne(counts: Map<string, number>, key: string): void {
  const n = counts.get(key) ?? 0;
  if (n > 1) counts.set(key, n - 1);
  else counts.delete(key);
}

/** The names of the attaches a batch attaches or detaches */
function attachNamesOf(b: Batch): string[] {
  const out: string[] = [];
  for (const op of b.operations) {
    if (op.type !== 'attach' && op.type !== 'detach') continue;
    const name = op.type === 'attach' ? attachNameOf(op) : op.attach;
    if (name !== null) out.push(name);
  }
  return out;
}

/** Whether a batch changed more than the fields of a record it touched */
function isMoved({ written }: Applied, id: string): boolean {
  const fields = written?.get(id);
  return !fields || fields.has('$place') || fields.has('$deleted');
}

/** Whether a batch changed where one of some records is, or whether it is there */
function standsOtherwise(
  applied: Applied,
  ids: ReadonlySet<string> | ReadonlyMap<string, unknown>,
): boolean {
  const { touched } = applied;
  const [few, many] = touched.size <= ids.size ? [touched, ids] : [ids, touched];
  for (const id of few.keys()) {
    if (many.has(id) && isMoved(applied, id)) return true;
  }
  return false;
}
