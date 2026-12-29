// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Selections: the records an operation of many records names (the protocol, section 7.6), rows of
 * attaches by their numbers and other records by their ids
 */

import type { Selection } from './batch.js';
import { parseRecordId, recordId } from './ids.js';
import type { RecordRun } from './record-sets.js';
import { isSubset, type RecordSet, setOf, setOfIds } from './record-sets.js';
import type { RulesState } from './store.js';

function isNat(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Whether a selection is well formed: `{rows, ids}`, each optional */
export function isSelection(v: unknown): v is Selection {
  if (!isPlainObject(v)) return false;
  for (const k of Object.keys(v)) if (k !== 'rows' && k !== 'ids') return false;
  const { rows, ids } = v as { rows?: unknown; ids?: unknown };
  if (ids !== undefined && !(Array.isArray(ids) && ids.every((x) => typeof x === 'string'))) {
    return false;
  }
  if (rows === undefined) return true;
  if (!Array.isArray(rows)) return false;
  return rows.every(
    (r) =>
      Array.isArray(r) &&
      r.length === 2 &&
      typeof r[0] === 'string' &&
      Array.isArray(r[1]) &&
      (r[1] as unknown[]).every(
        (x) =>
          isNat(x) ||
          (Array.isArray(x) &&
            x.length === 2 &&
            isNat(x[0]) &&
            isNat(x[1]) &&
            x[1] >= 1 &&
            Number.isSafeInteger(x[0] + x[1])),
      ),
  );
}

/**
 * The run of the ids of rows of an attach a selection names: undefined when the state does not have
 * the attach, or the attach does not count one of them. When the state does not have it, the rows are
 * the ids its name and their numbers make, there when an extension keeps every one of them as given
 * up (the protocol, section 22)
 */
export function rowRunOf(
  state: RulesState,
  name: string,
  first: number,
  count: number,
): RecordRun | undefined {
  const b = state.getBlock(name);
  if (b) {
    if (first + count > b.count) return undefined;
    return { writer: b.writer, first: b.first + first, count };
  }
  const ids = state.givenUp?.ids;
  const p = ids && ids.groups.length > 0 ? parseRecordId(name) : null;
  if (!ids || !p || !Number.isSafeInteger(p.number + first + count)) return undefined;
  const run = { writer: p.writer, first: p.number + first, count };
  return isSubset({ runs: [run], opaque: [] }, ids.all) ? run : undefined;
}

/**
 * The ids of the records of a well-formed selection, each once, in the order the selection names
 * them: `missing` when it names an attach the state does not have, or a row an attach does not count
 * (a record that is not there, the protocol, section 7.6)
 */
export function selectionIds(state: RulesState, selection: Selection): string[] | 'missing' {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  for (const [name, list] of selection.rows ?? []) {
    for (const x of list) {
      const [first, count] = typeof x === 'number' ? [x, 1] : x;
      const run = rowRunOf(state, name, first, count);
      if (!run) return 'missing';
      for (let i = 0; i < count; i++) add(recordId(run.writer, run.first + i));
    }
  }
  for (const id of selection.ids ?? []) add(id);
  return out;
}

/**
 * The records of a well-formed selection as a set, its rows by runs (the rows a selection names
 * are never one by one): `missing` when it names an attach the state does not have, or a row an
 * attach does not count, as `selectionIds` says
 */
export function selectionSet(state: RulesState, selection: Selection): RecordSet | 'missing' {
  const runs: RecordRun[] = [];
  for (const [name, list] of selection.rows ?? []) {
    for (const x of list) {
      const [first, count] = typeof x === 'number' ? [x, 1] : x;
      const run = rowRunOf(state, name, first, count);
      if (!run) return 'missing';
      runs.push(run);
    }
  }
  const ids = setOfIds(selection.ids ?? []);
  return setOf([...runs, ...ids.runs], ids.opaque);
}
