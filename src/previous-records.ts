// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The previous values of the records a batch changed, which a replay and an undo read: kept as
 * columns of bytes ({@link RecordColumns}), not as the records themselves
 *
 * - A record that is what its block made of its row (nothing written of it since the attach) is
 *   kept as a reference to that row, when the state it was read of tells so
 *   ({@link RulesState.getBlockRow}): the move of every row of an import keeps no value per row
 * - Any other record is kept whole, its points among it, and made anew when it is read
 *
 * It reads as a map of the ids to the records (undefined for a record there was not), in the order
 * the ids were first put.
 *
 * @internal
 */

import type { Value } from '@sakuzu/tabane';
import { parseRecordId, rowIdsOf } from './ids.js';
import { RecordColumns } from './record-columns.js';
import { RunTable } from './run-table.js';
import { walk } from './shape.js';
import type { DocumentRecord, RulesState } from './store.js';

/**
 * What a previous value takes in its columns ({@link RecordColumns}), measured on the records of
 * buildings and points: its id (its slot, its place in the order and its string), a record kept
 * whole besides its last writes, fields and shapes, a last write, an element of a shape besides the
 * numbers of its point, and a reference to the row of a block. A record there was not is counted as
 * its id, kept in a run of ids or not
 */
const ID_BYTES = 64;
const RECORD_BYTES = 24;
const WRITE_BYTES = 8;
const ELEMENT_BYTES = 4;
const BLOCK_ROW_BYTES = 8;

/**
 * An estimate of the bytes a previous value takes as the columns keep it: its id, and the record
 * with its place, its last writes, its fields, the elements of its shapes with the numbers of
 * their points and the characters of its texts. The budget of the previous values counts these
 */
export function previousRecordBytes(_id: string, r: DocumentRecord | undefined): number {
  let n = ID_BYTES;
  if (!r) return n;
  n += RECORD_BYTES + (r.place?.key.length ?? 0) + r.writes.size * WRITE_BYTES;
  for (const [k, v] of r.fields) n += 2 + k.length + valueBytes(v);
  for (const shape of r.shapes.values()) {
    for (const e of walk(shape)) n += ELEMENT_BYTES + (e.point ? e.point.length * 8 : 0);
  }
  // A character: its id, its code point and its writes
  for (const t of r.texts?.values() ?? []) n += t.characters.length * (ID_BYTES / 2 + WRITE_BYTES);
  return n;
}

/** The bytes of a value as the columns keep it (its canonical form, about) */
function valueBytes(v: Value): number {
  if (v === null || typeof v === 'boolean') return 1;
  if (typeof v === 'number') return 9;
  if (typeof v === 'string') return 2 + v.length;
  if (Array.isArray(v)) return 2 + v.reduce((t: number, x) => t + valueBytes(x as Value), 0);
  let n = 2;
  for (const [k, x] of Object.entries(v)) n += 2 + k.length + valueBytes(x as Value);
  return n;
}

/** The records read of a row of a block, by the row they are */
const FROM_BLOCKS = new WeakMap<DocumentRecord, { readonly block: string; readonly row: number }>();

/**
 * The records of a run of ids of a writer there were not: what is left of the run, in the order of
 * the numbers, since some of its ids were taken out
 */
interface NoneRun {
  readonly writer: string;
  readonly left: { first: number; count: number }[];
}

/** The place of the part of a run of {@link NoneRun} a number is in (-1 for none) */
function partOf(run: NoneRun, number: number): number {
  let lo = 0;
  let hi = run.left.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((run.left[mid] as { first: number }).first <= number) lo = mid + 1;
    else hi = mid;
  }
  const part = run.left[lo - 1];
  return part && number < part.first + part.count ? lo - 1 : -1;
}

/** The previous values of records, by id */
export class PreviousRecords implements ReadonlyMap<string, DocumentRecord | undefined> {
  /** The state the records were read of, which reads the rows of blocks again */
  readonly #state: RulesState | null;
  #columns: RecordColumns | null = null;
  /** The ids in the order they were first put */
  #order: string[] = [];
  /** The ids taken away since the order was made */
  #gone = 0;
  #estimate = 0;
  /**
   * The records there were not, by runs of ids of the current form (the rows of a block attached
   * for the first time), in the order they were kept: no id is made of them until they are read one
   * by one
   */
  readonly #none: NoneRun[] = [];
  /** {@link #none} by the runs as they were kept */
  readonly #noneRuns = new RunTable<NoneRun>();
  #noneCount = 0;

  constructor(state: RulesState | null = null) {
    this.#state = state;
  }

  /** The number of ids it keeps */
  get size(): number {
    return (this.#columns?.size ?? 0) + this.#noneCount;
  }

  /**
   * Keeps that the records of a run of ids of a writer were not there (none of them is kept yet):
   * the rows of a block its first attach puts
   */
  setNone(writer: string, first: number, count: number): void {
    if (count <= 0) return;
    const run = { writer, left: [{ first, count }] };
    this.#none.push(run);
    this.#noneRuns.put({ writer, first, count }, run);
    this.#noneCount += count;
    this.#estimate += count * ID_BYTES;
  }

  /** The run of the records there were not an id is in, with its part and its number */
  #noneOf(id: string): { run: NoneRun; part: number; number: number } | undefined {
    if (this.#noneCount === 0) return undefined;
    const run = this.#noneRuns.of(id);
    if (!run) return undefined;
    const { number } = parseRecordId(id) as { number: number };
    const part = partOf(run, number);
    return part < 0 ? undefined : { run, part, number };
  }

  /** Takes an id out of the runs of the records there were not; whether it was in one */
  #takeNone(id: string): boolean {
    const at = this.#noneOf(id);
    if (!at) return false;
    const { run, part, number } = at;
    const { first, count } = run.left[part] as { first: number; count: number };
    const before = { first, count: number - first };
    const after = { first: number + 1, count: first + count - number - 1 };
    run.left.splice(part, 1, ...[before, after].filter((r) => r.count > 0));
    this.#noneCount--;
    this.#estimate -= ID_BYTES;
    return true;
  }

  /**
   * The bytes the values take, estimated as the columns keep them ({@link previousRecordBytes}):
   * what the budget of the previous values counts
   */
  get estimate(): number {
    return this.#estimate;
  }

  /** The bytes the values take */
  bytes(): number {
    const runs = this.#none.reduce((n, run) => n + run.left.length * 32, 0);
    return this.#columns ? this.#columns.bytes() + this.#order.length * 8 + runs : runs;
  }

  /** Whether it keeps an id */
  has(id: string): boolean {
    return (this.#columns?.has(id) ?? false) || this.#noneOf(id) !== undefined;
  }

  /** The record of an id (undefined when there was none) */
  get(id: string): DocumentRecord | undefined {
    const columns = this.#columns;
    if (!columns) return undefined;
    const form = columns.formOf(id);
    if (form === 'record') return columns.record(id);
    if (form !== 'blockRow') return undefined;
    const at = columns.blockRow(id) as { block: string; row: number };
    const rows = this.#state?.getOriginalRows?.(at.block);
    if (!rows) throw new Error(`the rows of the block ${at.block} cannot be read again`);
    const record = rows.getRecord(at.row);
    FROM_BLOCKS.set(record, at);
    return record;
  }

  /** Keeps the record of an id (undefined: there was none) */
  set(id: string, record: DocumentRecord | undefined): this {
    this.#takeNone(id);
    this.#columns ??= new RecordColumns();
    const columns = this.#columns;
    if (!columns.has(id)) this.#order.push(id);
    else this.#estimate -= columns.tagOf(id);
    if (record === undefined) {
      const estimate = previousRecordBytes(id, undefined);
      this.#estimate += estimate;
      columns.putRecord(id, undefined);
      columns.setTag(id, estimate);
      return this;
    }
    // A row of a block is kept so only when it can be read again
    const at = this.#state?.getOriginalRows
      ? (FROM_BLOCKS.get(record) ?? this.#blockRowOf(id, record))
      : undefined;
    // A reference to a row is counted as its id and the reference: nothing is read of the row
    const estimate = at
      ? previousRecordBytes(id, undefined) + BLOCK_ROW_BYTES
      : previousRecordBytes(id, record);
    this.#estimate += estimate;
    if (at) columns.putBlockRow(id, at.block, at.row);
    else columns.putRecord(id, record);
    columns.setTag(id, estimate);
    return this;
  }

  #blockRowOf(
    id: string,
    record: DocumentRecord,
  ): { readonly block: string; readonly row: number } | undefined {
    const state = this.#state;
    if (!state?.getBlockRow || !state.getOriginalRows) return undefined;
    return state.getBlockRow(id, record);
  }

  /** Lets go of an id; whether it kept it */
  delete(id: string): boolean {
    if (this.#takeNone(id)) return true;
    const columns = this.#columns;
    if (!columns?.has(id)) return false;
    this.#estimate -= columns.tagOf(id);
    const gone = columns.delete(id);
    if (gone && ++this.#gone * 2 > this.#order.length) this.#tidy();
    return gone;
  }

  /** Makes the order again without the ids taken away */
  #tidy(): void {
    const columns = this.#columns;
    this.#order = columns ? this.#order.filter((id) => columns.has(id)) : [];
    this.#gone = 0;
  }

  *keys(): MapIterator<string> {
    for (const { writer, left } of this.#none) {
      for (const { first, count } of left) yield* rowIdsOf(writer, first, count);
    }
    const columns = this.#columns;
    if (!columns) return;
    const seen = this.#order.length !== columns.size ? new Set<string>() : null;
    for (const id of this.#order) {
      if (!columns.has(id) || seen?.has(id)) continue;
      seen?.add(id);
      yield id;
    }
  }

  *values(): MapIterator<DocumentRecord | undefined> {
    for (const id of this.keys()) yield this.get(id);
  }

  *entries(): MapIterator<[string, DocumentRecord | undefined]> {
    for (const id of this.keys()) yield [id, this.get(id)];
  }

  /** The ids with their records */
  [Symbol.iterator](): MapIterator<[string, DocumentRecord | undefined]> {
    return this.entries();
  }

  /** Calls a function with each record and its id */
  forEach(
    run: (
      value: DocumentRecord | undefined,
      key: string,
      map: ReadonlyMap<string, DocumentRecord | undefined>,
    ) => void,
  ): void {
    for (const [id, record] of this.entries()) run(record, id, this);
  }
}
