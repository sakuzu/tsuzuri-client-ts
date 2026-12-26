// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Measures of the rules of the protocol alone, run with MEASURE set: applying batches to a state
 * (creates, sets, one set of many records), a replica that receives the batches of another writer
 * and has its own accepted, opening a snapshot (its rows put in a state, then read), and the
 * compact form of the messages of batches, both ways. Every scene names only what the protocol
 * names, so the same file measures any implementation of it. MEASURE_RECORDS gives the number of
 * records (100 000 when omitted) and MEASURE_OUT a file each scene adds a line of JSON to
 */

import { appendFileSync, readFileSync } from 'node:fs';
import {
  decodeCanonicalValue,
  encodeCanonicalValue,
  type Page,
  readPage,
  type Value,
  type ValueObject,
  writePage,
} from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { applyBatch } from '../src/apply.js';
import type { Operation, SequencedBatch } from '../src/batch.js';
import { snapshotRow } from '../src/block-rows.js';
import { compactMessage, readableMessage, WriterTable } from '../src/compact.js';
import { recordId } from '../src/ids.js';
import { Replica } from '../src/replica.js';
import { checkSchema, type Schema } from '../src/schema.js';
import { putSnapshotBlock, type Snapshot, snapshotState } from '../src/snapshot.js';
import { type DocumentRecord, MemoryRulesState, type RulesState } from '../src/store.js';
import { summarize, summaryDigest } from '../src/summary.js';

const MEASURE = process.env.MEASURE;
const OUT = process.env.MEASURE_OUT;
const RECORDS = Number(process.env.MEASURE_RECORDS ?? 100_000);
const PER_BATCH = 1000;
/** Long enough for the scenes of many records */
const TIME = 120_000;
const ROWS_OF_PAGE = 10_000;

const A = '1AAAAAAAAAAAA';
const B = '1BBBBBBBBBBBB';
const LAYER = recordId(A, 1);

const SCHEMA: Schema = checkSchema(
  JSON.parse(
    readFileSync(new URL('../../tsuzuri/vectors/schemas/features.json', import.meta.url), 'utf8'),
  ) as Schema,
);

const gc = () => (globalThis as { gc?: () => void }).gc?.();

/** The heap in use after a collection, in MB */
function heapMB(): number {
  gc();
  gc();
  return process.memoryUsage().heapUsed / 2 ** 20;
}

function report(o: Record<string, unknown>): void {
  console.log(JSON.stringify(o));
  if (OUT) appendFileSync(OUT, `${JSON.stringify(o)}\n`);
}

/** How long a call takes, in ms */
function timed<T>(f: () => T): { ms: number; value: T } {
  const t0 = performance.now();
  const value = f();
  return { ms: performance.now() - t0, value };
}

/** The key of record `i` among the children of the layer */
function keyOf(i: number): string {
  return `V${i.toString(36).padStart(4, '0')}1`;
}

/** The record id of feature `i` (from 0) */
function featureId(i: number): string {
  return recordId(A, 2 + i);
}

function geometry(i: number): Value {
  return {
    type: 'Polygon',
    coordinates: [
      [
        [i, 0],
        [i + 0.5, 0],
        [i + 0.5, 0.5],
        [i, 0],
      ],
    ],
  };
}

/** The batches of writer A that make the layer and the features, from the serial 1 */
function createBatches(n: number): SequencedBatch[] {
  const out: SequencedBatch[] = [
    {
      serial: 1,
      writer: A,
      batchNumber: 1,
      seen: 0,
      purpose: 'edit',
      operations: [
        {
          type: 'create',
          id: LAYER,
          kind: 'layer',
          place: { parent: null, key: 'L' },
          fields: { name: 'one' },
        },
      ],
    },
  ];
  for (let at = 0; at < n; at += PER_BATCH) {
    const operations: Operation[] = [];
    for (let i = at; i < Math.min(n, at + PER_BATCH); i++) {
      operations.push({
        type: 'create',
        id: featureId(i),
        kind: 'feature',
        place: { parent: LAYER, key: keyOf(i) },
        fields: { geometry: geometry(i), type: 'Polygon', name: `f${i}` },
      });
    }
    const number = out.length + 1;
    out.push({
      serial: number,
      writer: A,
      batchNumber: number,
      seen: number - 1,
      purpose: 'edit',
      operations,
    });
  }
  return out;
}

/** The batches of a writer that set the name of every feature, from a serial and a batch number */
function setBatches(n: number, writer: string, serial: number, number: number): SequencedBatch[] {
  const out: SequencedBatch[] = [];
  for (let at = 0; at < n; at += PER_BATCH) {
    const operations: Operation[] = [];
    for (let i = at; i < Math.min(n, at + PER_BATCH); i++) {
      operations.push({ type: 'set', id: featureId(i), field: 'name', value: `g${i}` });
    }
    const k = out.length;
    out.push({
      serial: serial + k,
      writer,
      batchNumber: number + k,
      seen: serial + k - 1,
      purpose: 'edit',
      operations,
    });
  }
  return out;
}

/** The batch of writer A that sets one field of every feature by one operation */
function setManyBatch(n: number, serial: number, number: number): SequencedBatch {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(featureId(i));
  return {
    serial,
    writer: A,
    batchNumber: number,
    seen: serial - 1,
    purpose: 'edit',
    operations: [{ type: 'setMany', selection: { ids }, field: 'p.height', value: 3 }],
  };
}

const ctx = { schema: SCHEMA };

/** Applies batches to a state, and how long it took */
function applyAll(state: RulesState, batches: readonly SequencedBatch[]): number {
  return timed(() => {
    for (const b of batches) {
      const a = applyBatch(state, b, ctx);
      if (a.skipped) throw new Error(`skipped: ${a.skipped.reason}`);
    }
  }).ms;
}

/** The columns of rows of features: those of the kind, and those only a row of a snapshot has */
function columnsOf(rows: readonly { readonly values?: Readonly<Record<string, unknown>> }[]) {
  const out: Record<string, 'shape' | 'struct' | 'value'> = {};
  for (const r of rows) {
    for (const k of Object.keys(r.values ?? {})) {
      out[k] = k === 'geometry' ? 'shape' : k === 'properties' ? 'struct' : 'value';
    }
  }
  return out;
}

/** The rows of a snapshot of the features of a state, in pages */
function pagesOf(state: RulesState, n: number): Page[] {
  const pages: Page[] = [];
  for (let at = 0; at < n; at += ROWS_OF_PAGE) {
    const rows = [];
    for (let i = at; i < Math.min(n, at + ROWS_OF_PAGE); i++) {
      rows.push(snapshotRow(SCHEMA, state.getRecord(featureId(i)) as DocumentRecord));
    }
    pages.push(
      readPage(
        writePage({
          place: { parent: LAYER, stem: 'V', first: at },
          columns: columnsOf(rows),
          dimensions: 'xy',
          rows,
        }),
      ),
    );
  }
  return pages;
}

describe.skipIf(!MEASURE)('the rules of the protocol', () => {
  it(
    'apply batches to a state',
    () => {
      const heap0 = heapMB();
      const state = new MemoryRulesState();
      const creates = createBatches(RECORDS);
      const create = applyAll(state, creates);
      const sets = setBatches(RECORDS, A, creates.length + 1, creates.length + 1);
      const set = applyAll(state, sets);
      const serial = creates.length + sets.length + 1;
      const many = applyAll(state, [setManyBatch(RECORDS, serial, serial)]);
      const heap = heapMB() - heap0;
      const summary = timed(() => summaryDigest(summarize(state)));
      report({
        scene: 'apply',
        records: RECORDS,
        createMs: create,
        setMs: set,
        setManyMs: many,
        summaryMs: summary.ms,
        heapMB: heap,
      });
      expect(state.serial).toBe(serial);
    },
    TIME,
  );

  it(
    'a replica receives the batches of another writer and has its own accepted',
    () => {
      const heap0 = heapMB();
      const replica = new Replica({ schema: SCHEMA, writer: B });
      const creates = createBatches(RECORDS);
      // Batches of its own wait while those of another writer come
      const waiting = Math.min(10, Math.floor(RECORDS / PER_BATCH));
      const receive = timed(() => {
        replica.receive(creates[0] as SequencedBatch);
        for (let k = 0; k < waiting; k++) {
          replica.write([{ type: 'set', id: LAYER, field: 'name', value: `own ${k}` }]);
        }
        for (const b of creates.slice(1)) replica.receive(b);
      }).ms;
      let serial = creates.length;
      // Its own batches come back accepted one after another
      const own = timed(() => {
        for (const b of replica.takeOutgoing()) replica.accept(b.batchNumber, ++serial);
        for (let k = 0; k < RECORDS / 100; k++) {
          const b = replica.write([
            { type: 'set', id: featureId(k), field: 'name', value: `own ${k}` },
          ]);
          replica.takeOutgoing();
          replica.accept(b.batchNumber, ++serial);
        }
      }).ms;
      const heap = heapMB() - heap0;
      report({
        scene: 'replica',
        records: RECORDS,
        receiveMs: receive,
        ownMs: own,
        heapMB: heap,
      });
      expect(replica.waiting).toHaveLength(0);
      expect(replica.confirmed.serial).toBe(serial);
    },
    TIME,
  );

  it(
    'opens a snapshot and reads its records',
    () => {
      const heap0 = heapMB();
      const { pages, layer, serial, want } = (() => {
        const made = new MemoryRulesState();
        applyAll(made, createBatches(RECORDS));
        const all = summarize(made);
        return {
          pages: pagesOf(made, RECORDS),
          layer: all.records.find((r) => r.id === LAYER),
          serial: made.serial,
          want: summaryDigest(all),
        };
      })();
      const snapshot = {
        serial,
        inlineRecords: [layer],
        inlineBulkRecords: [],
        blockStates: [],
        blocks: [],
        summaryDigest: '',
      } as unknown as Snapshot;

      const open = timed(() => {
        const state = snapshotState(snapshot, SCHEMA);
        putSnapshotBlock(state, SCHEMA, { kind: 'feature' } as Snapshot['blocks'][number], pages);
        return state;
      });
      const heap = heapMB() - heap0;
      const read = timed(() => {
        let n = 0;
        for (let i = 0; i < RECORDS; i++) if (open.value.getRecord(featureId(i))) n++;
        return n;
      });
      const summary = timed(() => summaryDigest(summarize(open.value)));
      report({
        scene: 'open',
        records: RECORDS,
        openMs: open.ms,
        readMs: read.ms,
        summaryMs: summary.ms,
        heapMB: heap,
      });
      expect(read.value).toBe(RECORDS);
      expect(summary.value).toBe(want);
    },
    TIME,
  );

  it(
    'writes the messages of batches in the compact form and reads them back',
    () => {
      const batches = [
        ...createBatches(RECORDS),
        ...setBatches(RECORDS, B, Math.ceil(RECORDS / PER_BATCH) + 2, 1),
      ];
      const messages = batches.map(
        (b) => ({ type: 'batches', batches: [b as unknown as Value] }) as ValueObject,
      );
      const sender = new WriterTable();
      const write = timed(() =>
        messages.map((m) => encodeCanonicalValue(compactMessage(m, sender))),
      );
      const bytes = write.value.reduce((n, b) => n + b.length, 0);
      const reader = new WriterTable();
      const read = timed(() =>
        write.value.map((b) => readableMessage(decodeCanonicalValue(b) as ValueObject, reader)),
      );
      report({
        scene: 'compact',
        records: RECORDS,
        messages: messages.length,
        writeMs: write.ms,
        readMs: read.ms,
        bytes,
      });
      expect(read.value).toHaveLength(messages.length);
      const second = read.value[1]?.batches as unknown as SequencedBatch[];
      expect(second[0]?.operations).toEqual(batches[1]?.operations);
    },
    TIME,
  );
});
