// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** The attaches by the ids of their rows, looked up by halves: which attach a record is a row of */

import { parseRecordId } from './ids.js';

/** The place of the last of `count` items that starts at a number or before it (-1 for none) */
export function lastAt(count: number, startOf: (k: number) => number, number: number): number {
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (startOf(mid) <= number) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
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

/** The name of the attach a row is a row of (null for none): attaches never share an id */
export function blockOfRow(attaches: AttachRuns, id: string): string | null {
  const p = parseRecordId(id);
  const list = p && attaches.get(p.writer);
  if (!p || !list) return null;
  const b = list[lastAttachAt(list, p.number)];
  return b && p.number < b.first + b.count ? b.name : null;
}
