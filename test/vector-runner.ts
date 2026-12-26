// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Runs a test vector: applies its batches from an empty state and gives the result of each
 * batch, the summary of the state and its digest, in the form of the files of `vectors/`
 */

import { type Value, valueToJSON } from '@sakuzu/tabane';
import { type Applied, applyBatch, type OperationResult } from '../src/apply.js';
import type { SequencedBatch } from '../src/batch.js';
import type { Schema } from '../src/schema.js';
import { MemoryRulesState, type RulesState } from '../src/store.js';
import { type Summary, summarize, summaryDigest } from '../src/summary.js';
import type { Expect, Scenario } from './scenarios/common.js';
import { blockRowsOf } from './support/block-rows.js';

/** The protocol the vectors are written for */
export const PROTOCOL = 'tsuzuri/1.0';

/** The result of an operation in a vector */
export interface OperationResultJson {
  status: string;
  lost?: string[];
}

/** The result of a batch in a vector */
export interface ResultJson {
  serial: number;
  skipped?: { reason: string; operation: number };
  operations: OperationResultJson[];
}

/** A test vector */
export interface Vector {
  protocol: string;
  name: string;
  description: string;
  schema: string;
  blocks?: Record<string, Record<string, Value>[]>;
  snapshots?: Record<string, Summary>;
  batches: SequencedBatch[];
  results: ResultJson[];
  state: Summary;
  digest: string;
}

function operationJson(r: OperationResult): OperationResultJson {
  return r.lost === undefined ? { status: r.status } : { status: r.status, lost: [...r.lost] };
}

/** The result of a batch as a vector writes it */
export function resultJson(a: Applied): ResultJson {
  const out: ResultJson = { serial: a.serial, operations: a.operations.map(operationJson) };
  if (a.skipped) out.skipped = { reason: a.skipped.reason, operation: a.skipped.operation };
  return out;
}

/** Applies batches from an empty state with the rules of the protocol */
export function runBatches(
  schema: Schema,
  batches: readonly SequencedBatch[],
  blocks: Readonly<Record<string, readonly Readonly<Record<string, Value>>[]>> = {},
  snapshots: Readonly<Record<string, Summary>> = {},
  store: RulesState = new MemoryRulesState(),
): { results: ResultJson[]; state: Summary; digest: string; store: RulesState } {
  const ctx = {
    schema,
    blocks: { getRows: (name: string) => blockRowsOf(blocks[name]) },
    snapshots: { getSnapshot: (name: string) => snapshots[name] },
  };
  const results = batches.map((b) => resultJson(applyBatch(store, b, ctx)));
  const state = summarize(store);
  return { results, state, digest: summaryDigest(state), store };
}

/** The JSON form of a structure holding values (the form the files hold) */
export function plain<T>(v: T): T {
  return JSON.parse(JSON.stringify(valueToJSON(v as unknown as Value))) as T;
}

/** The vector of a scenario */
export function toVector(s: Scenario, schema: Schema, schemaName: string): Vector {
  const run = runBatches(schema, s.batches, s.blocks, s.snapshots);
  checkExpect(s, run.results);
  s.check?.(run.state);
  s.checkResults?.(run.results);
  const v: Vector = {
    protocol: PROTOCOL,
    name: s.name,
    description: s.description,
    schema: schemaName,
    batches: [...s.batches],
    results: run.results,
    state: run.state,
    digest: run.digest,
  };
  if (s.blocks) v.blocks = s.blocks as Record<string, Record<string, Value>[]>;
  if (s.snapshots) v.snapshots = s.snapshots as Record<string, Summary>;
  return plain(v);
}

/** Checks the results against what the scenario expects, written by hand */
export function checkExpect(s: Scenario, results: readonly ResultJson[]): void {
  if (s.expect.length !== results.length) {
    throw new Error(`${s.name}: ${s.expect.length} expectations for ${results.length} batches`);
  }
  results.forEach((r, i) => {
    const e: Expect = s.expect[i];
    const where = `${s.name}, serial ${r.serial}`;
    if (e === 'ok') {
      if (r.skipped) throw new Error(`${where}: skipped (${r.skipped.reason}), expected ok`);
      r.operations.forEach((o, k) => {
        if (o.status !== 'applied')
          throw new Error(`${where}, op ${k}: ${o.status}, expected applied`);
      });
      return;
    }
    if (!Array.isArray(e)) {
      const skip = e as { skip: string; op: number };
      if (!r.skipped || r.skipped.reason !== skip.skip || r.skipped.operation !== skip.op) {
        throw new Error(
          `${where}: ${JSON.stringify(r.skipped ?? r.operations)}, expected skip ${skip.skip} at ${skip.op}`,
        );
      }
      return;
    }
    if (r.skipped)
      throw new Error(`${where}: skipped (${r.skipped.reason}), expected ${e.join(',')}`);
    if (e.length !== r.operations.length)
      throw new Error(`${where}: ${r.operations.length} results, expected ${e.length}`);
    e.forEach((want, k) => {
      const got = r.operations[k];
      if (got.status !== want)
        throw new Error(`${where}, op ${k}: ${got.status}, expected ${want}`);
    });
  });
}
