// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * What the scenarios of the test vectors share: the writers, the ids, the schema of the example
 * product (an app that draws shapes in layers and groups) and a builder of batches
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Value } from '@sakuzu/tabane';
import type { Batch, Operation, SequencedBatch } from '../../src/batch.js';
import { elementId, recordId } from '../../src/ids.js';
import { checkSchema, type Schema } from '../../src/schema.js';
import type { Summary } from '../../src/summary.js';

/** The root of the repository */
export const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** The vectors of the protocol, in the clone of its repository next to this one */
export const BASE_VECTORS = `${ROOT}../tsuzuri/vectors/`;

/** Every file of the vectors of the rules, by its path */
export function ruleVectorFiles(): string[] {
  return readdirSync(`${BASE_VECTORS}rules`)
    .filter((f) => f.endsWith('.json'))
    .map((f) => `${BASE_VECTORS}rules/${f}`);
}

/** The directory of the vectors of the rules */
export const RULE_VECTORS = `${BASE_VECTORS}rules/`;

const vectorSchemas = new Map<string, Schema>();

/** A schema the vectors name: one of the protocol, or one of the extension */
export function vectorSchema(name: string): Schema {
  let s = vectorSchemas.get(name);
  if (!s) {
    const file = [BASE_VECTORS]
      .map((dir) => `${dir}schemas/${name}.json`)
      .find((f) => existsSync(f));
    if (!file) throw new Error(`no schema ${name}`);
    s = checkSchema(JSON.parse(readFileSync(file, 'utf8')) as Schema);
    vectorSchemas.set(name, s);
  }
  return s;
}

/** The schema of the example product */
export const DRAWING: Schema = checkSchema(
  JSON.parse(readFileSync(`${BASE_VECTORS}schemas/drawing.json`, 'utf8')) as Schema,
);

/** The example product one minor version later: it adds a kind and a field */
export const DRAWING_11: Schema = checkSchema(
  JSON.parse(readFileSync(`${BASE_VECTORS}schemas/drawing-1.1.json`, 'utf8')) as Schema,
);

/** A document of shapes on a plane: points of two numbers, of any size */
export const PLANE: Schema = checkSchema(
  JSON.parse(readFileSync(`${BASE_VECTORS}schemas/plane.json`, 'utf8')) as Schema,
);

/** A document of shapes in space and time: points of four numbers (x, y, z, t) */
export const SPACE_TIME: Schema = checkSchema(
  JSON.parse(readFileSync(`${BASE_VECTORS}schemas/space-time.json`, 'utf8')) as Schema,
);

/**
 * A document of shapes whose values name their axes (the schema, section 1.6), with a field
 * without axes beside them
 */
export const AXES: Schema = checkSchema(
  JSON.parse(readFileSync(`${BASE_VECTORS}schemas/axes.json`, 'utf8')) as Schema,
);

/** Writers of clients */
export const A = '1AAAAAAAAAAAA';
export const B = '1BBBBBBBBBBBB';
export const C = '1CCCCCCCCCCCC';
/** A writer of a server */
export const S = '8SSSSSSSSSSSS';

/** The fixed records the server makes in the first batch */
export const SETTINGS = '0000000000000-0';
export const L1 = '0000000000000-1';

/** A record id of a writer */
export const rid = (w: string, n: number) => recordId(w, n);
/** An element id */
export const eid = (w: string, batch: number, i: number) => elementId(w, batch, i);

/** What a scenario expects of one batch, written by hand */
export type Expect =
  /** Every operation applied */
  | 'ok'
  /** Skipped whole */
  | { readonly skip: string; readonly op: number }
  /** The status of each operation */
  | readonly string[];

/** A scenario of the test vectors */
export interface Scenario {
  readonly name: string;
  /** The schema (`drawing` when omitted) */
  readonly schema?: 'drawing' | 'drawing-1.1' | 'plane' | 'space-time' | 'axes';
  readonly description: string;
  readonly blocks?: Readonly<Record<string, readonly Readonly<Record<string, Value>>[]>>;
  readonly snapshots?: Readonly<Record<string, Summary>>;
  readonly batches: readonly SequencedBatch[];
  readonly expect: readonly Expect[];
  /** Checks of the state after the last batch, written by hand */
  readonly check?: (s: Summary) => void;
  /** Checks of the results, written by hand */
  readonly checkResults?: (r: readonly ResultLike[]) => void;
}

/** The result of a batch as the vectors write it */
export interface ResultLike {
  readonly serial: number;
  readonly skipped?: { readonly reason: string; readonly operation: number };
  readonly operations: readonly { readonly status: string }[];
}

/** Throws when two values differ (compared as JSON) */
export function eq(actual: unknown, expected: unknown, what: string): void {
  const a = stable(actual);
  const e = stable(expected);
  if (a !== e) throw new Error(`${what}: ${a}, expected ${e}`);
}

/** JSON with the keys of objects in order */
function stable(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );
}

/** Builds batches in the order of their serials, numbering the batches of each writer */
export class Seq {
  readonly batches: SequencedBatch[] = [];
  readonly #numbers = new Map<string, number>();

  /** The serial the next batch gets */
  get next(): number {
    return this.batches.length + 1;
  }

  /** The number the next batch of a writer gets */
  nextBatch(writer: string): number {
    return (this.#numbers.get(writer) ?? 0) + 1;
  }

  add(
    writer: string,
    seen: number,
    operations: readonly Operation[],
    purpose = 'edit',
    previousWriters?: readonly unknown[],
  ): SequencedBatch {
    const batch = this.nextBatch(writer);
    this.#numbers.set(writer, batch);
    const b: SequencedBatch = {
      serial: this.next,
      writer,
      batchNumber: batch,
      seen,
      purpose,
      operations,
    };
    const out = previousWriters ? ({ ...b, previousWriters } as SequencedBatch) : b;
    this.batches.push(out);
    return out;
  }

  /** Puts a batch made elsewhere (by a replica) with the next serial, as it is */
  put(b: Batch): SequencedBatch {
    this.#numbers.set(b.writer, b.batchNumber);
    const out: SequencedBatch = { ...b, serial: this.next };
    this.batches.push(out);
    return out;
  }

  /** The first batch: the server makes the settings and the first layer */
  setup(): this {
    this.add(
      S,
      0,
      [
        { type: 'create', id: SETTINGS, kind: 'settings', fields: { background: 'white' } },
        {
          type: 'create',
          id: L1,
          kind: 'layer',
          place: { parent: null, key: 'V' },
          fields: { name: 'Layer 1' },
        },
      ],
      'setup',
    );
    return this;
  }
}

/** A shape of a polygon of one ring */
export function square(x = 0, y = 0): Value {
  return {
    type: 'Polygon',
    coordinates: [
      [
        [x, y],
        [x + 10, y],
        [x + 10, y + 10],
        [x, y + 10],
        [x, y],
      ],
    ],
  };
}

/** An operation that makes a figure under a parent */
export function figure(
  id: string,
  parent: string,
  key: string,
  fields: Record<string, Value> = {},
): Operation {
  return { type: 'create', id, kind: 'figure', place: { parent, key }, fields };
}

/** Finds a record in a summary */
export function rec(s: Summary, id: string) {
  const r = s.records.find((x) => x.id === id);
  if (!r) throw new Error(`no record ${id} in the summary`);
  return r;
}
