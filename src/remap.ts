// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The ids of operations made again: when batches are made again under another number or another
 * writer, the ids that name what they make (records, elements), the conditions that name them and
 * the references to them in the values the operations write follow
 */

import { Reference, type Value, type ValueObject } from '@sakuzu/tabane';
import type { Condition, Operation } from './batch.js';
import { elementId, isWriterId, parseElementId, parseRecordId, recordId } from './ids.js';
import { RunTable } from './run-table.js';
import { setOwn } from './util.js';

/** How ids are made again */
export interface IdMap {
  /** The new id of a record, by its id before */
  readonly records: ReadonlyMap<string, string>;
  /** The new writer and number of a batch, by `writer/number` before */
  readonly batches: ReadonlyMap<
    string,
    {
      /** The new writer id */
      readonly writer: string;
      /** The new number */
      readonly batchNumber: number;
    }
  >;
  /**
   * The rows of the attaches made again, by the writer and the run of their ids before: the
   * elements of a row have the ids of the writer of its attach and the batch 0, so the ids of the
   * elements of the batch 0 of the writer before take the writer of the attach made again. The
   * ids of the rows themselves, and so the names of the attaches (the ids of their first rows),
   * are in {@link records}
   */
  readonly rows?: readonly {
    /** The writer before */
    readonly writer: string;
    /** The first number of the run */
    readonly first: number;
    /** How many numbers */
    readonly count: number;
    /** The writer of the attach made again */
    readonly to: string;
  }[];
}

/**
 * The rows of the attaches made again under a new writer id, as {@link IdMap.rows} names them: the
 * runs of their ids before, of the writer id before
 */
export function rowsOf(
  previous: string,
  writer: string,
  runs: readonly { readonly first: number; readonly count: number }[],
): IdMap['rows'] {
  return runs.map((r) => ({ writer: previous, first: r.first, count: r.count, to: writer }));
}

/** The key of a batch in {@link IdMap.batches} */
export function batchKey(writer: string, batch: number): string {
  return `${writer}/${batch}`;
}

function record(v: unknown, map: IdMap): unknown {
  return typeof v === 'string' ? (map.records.get(v) ?? v) : v;
}

type RowsMadeAgain = NonNullable<IdMap['rows']>;

/** The rows of {@link IdMap.rows} by the runs of their ids before, made once for each list of them */
const ROW_TABLES = new WeakMap<RowsMadeAgain, RunTable<RowsMadeAgain[number]>>();

function rowTableOf(rows: RowsMadeAgain): RunTable<RowsMadeAgain[number]> {
  let table = ROW_TABLES.get(rows);
  if (!table) {
    table = new RunTable();
    for (const run of rows) table.put(run, run);
    ROW_TABLES.set(rows, table);
  }
  return table;
}

/** The writer of the elements of a row of an attach made again (undefined for another record) */
function rowWriter(id: unknown, map: IdMap): { from: string; to: string } | undefined {
  if (!map.rows || typeof id !== 'string') return undefined;
  const run = rowTableOf(map.rows).of(id);
  return run && { from: run.writer, to: run.to };
}

function element(v: unknown, map: IdMap, row: { from: string; to: string } | undefined): unknown {
  if (typeof v !== 'string') return v;
  const p = parseElementId(v);
  if (!p) return v;
  if (row && p.writer === row.from && p.batchNumber === 0) return elementId(row.to, 0, p.index);
  const to = map.batches.get(batchKey(p.writer, p.batchNumber));
  return to ? elementId(to.writer, to.batchNumber, p.index) : v;
}

/** A condition with the batch it names made again */
export function remapCondition(c: Condition | undefined, map: IdMap): Condition | undefined {
  if (!c) return c;
  const to = map.batches.get(batchKey(c.revision.writer, c.revision.batchNumber));
  return to ? { revision: { writer: to.writer, batchNumber: to.batchNumber } } : c;
}

/**
 * A value with its references to the records a map makes again rewritten, at any depth; a
 * reference to any other record stays as it is. The value itself when it has none to rewrite
 */
export function remapReferences(v: Value, records: ReadonlyMap<string, string>): Value {
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Reference) {
    const to = records.get(v.id);
    return to === undefined ? v : new Reference(to);
  }
  if (Array.isArray(v)) {
    let out: Value[] | null = null;
    for (let i = 0; i < v.length; i++) {
      const x = remapReferences(v[i], records);
      if (x !== v[i]) {
        out ??= v.slice();
        out[i] = x;
      }
    }
    return out ?? v;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return v;
  const o = v as ValueObject;
  let out: Record<string, Value> | null = null;
  for (const k of Object.keys(o)) {
    const x = remapReferences(o[k], records);
    if (x !== o[k]) {
      if (out === null) {
        out = {};
        for (const j of Object.keys(o)) setOwn(out, j, o[j]);
      }
      setOwn(out, k, x);
    }
  }
  return out ?? v;
}

/**
 * An operation with the ids a map makes again: the ids it names (records, elements, characters),
 * the names of the attaches it names (the `writer` and `first` of an `attach` whose name the map
 * makes again, the `attach` of a `detach`), the records and the attaches the selection of a
 * `setMany`, a `deleteMany` and a `restoreMany` names, and the references in the values it writes
 * (the fields of `create`, the value of `set` and of `setMany`)
 */
export function remapOperation(op: Operation, map: IdMap): Operation {
  const out: Record<string, unknown> = { ...op };
  const o = op as unknown as Record<string, unknown>;
  const row = rowWriter(o.id, map);
  if (Object.hasOwn(o, 'id')) out.id = record(o.id, map);
  if (op.type === 'place' || op.type === 'attach') out.parent = record(op.parent, map);
  if (op.type === 'create' && op.place)
    out.place = { ...op.place, parent: record(op.place.parent, map) };
  for (const k of ['element', 'in', 'after', 'before', 'character']) {
    if (Object.hasOwn(o, k)) out[k] = element(o[k], map, row);
  }
  // The characters of a text have ids of the same form as the elements of a shape
  if ((op.type === 'textDelete' || op.type === 'textRestore') && Array.isArray(op.characters)) {
    out.characters = op.characters.map((c) => element(c, map, row));
  }
  if (op.type === 'attach' && isWriterId(op.writer) && Number.isSafeInteger(op.first)) {
    // An attach of a name made again takes the writer and the first number of the new name
    const to = parseRecordId(map.records.get(recordId(op.writer, op.first)) ?? '');
    if (to) {
      out.writer = to.writer;
      out.first = to.number;
    }
  }
  if (op.type === 'detach') out.attach = record(op.attach, map);
  if (Object.hasOwn(o, 'condition'))
    out.condition = remapCondition(o.condition as Condition | undefined, map);
  if (op.type === 'create' && op.fields) {
    out.fields = remapReferences(op.fields as ValueObject, map.records);
  }
  if (
    (op.type === 'set' || op.type === 'setMany') &&
    Object.hasOwn(o, 'value') &&
    op.value !== undefined
  ) {
    out.value = remapReferences(op.value, map.records);
  }
  if (
    (o.type === 'setMany' || o.type === 'deleteMany' || o.type === 'restoreMany') &&
    Object.hasOwn(o, 'selection')
  ) {
    out.selection = remapSelection(o.selection, map);
  }
  return out as unknown as Operation;
}

/**
 * A selection with the records and the attaches it names made again (the protocol, section 11.5):
 * the ids it names, and the names of the attaches of its rows, the ids of their first records,
 * by the same map (a row keeps its number in its attach). What is not a selection is given back as
 * it is. An extension makes the selections of its operations again with it
 */
export function remapSelection<T>(v: T, map: IdMap): T {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
  const sel = v as { rows?: unknown; ids?: unknown };
  const out: Record<string, unknown> = { ...sel };
  if (Array.isArray(sel.ids)) out.ids = sel.ids.map((id) => record(id, map));
  if (Array.isArray(sel.rows)) {
    out.rows = sel.rows.map((r) => {
      if (!Array.isArray(r) || typeof r[0] !== 'string') return r;
      const to = map.records.get(r[0]);
      return to === undefined ? r : [to, ...r.slice(1)];
    });
  }
  return out as T;
}
