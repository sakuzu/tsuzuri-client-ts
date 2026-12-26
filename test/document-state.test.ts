// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The confirmed state of a replica is a port: the rules and a replica work on any
 * implementation of DocumentState. The implementation here keeps every record as the summary of
 * it, and makes a new record each time one is read (as a product that keeps its document in
 * columns does), so a rule that changed a record it read without putting it, or kept an object
 * after putting it, would lose a write
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import {
  decodeCanonicalValue,
  encodeCanonicalValue,
  type Value,
  valueFromJSON,
  writeBlock,
} from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { Operation } from '../src/batch.js';
import { snapshotRow } from '../src/block-rows.js';
import { TsuzuriError } from '../src/errors.js';
import { writeImportBlocks } from '../src/import-blocks.js';
import { Replica } from '../src/replica.js';
import type { Schema } from '../src/schema.js';
import {
  type BlockRows,
  type BlockState,
  type DocumentRecord,
  isLive,
  LazyMap,
  MemoryRulesState,
  READ_ALL,
  type RulesState,
} from '../src/store.js';
import { loadSummary, type RecordSummary, summarize, summaryDigest } from '../src/summary.js';
import { MemoryClient, MemorySequencer, syncClients } from '../src/testing.js';
import { A, B, DRAWING, L1, rid, ruleVectorFiles, S, vectorSchema } from './scenarios/common.js';
import { blockRowsOf } from './support/block-rows.js';
import { runBatches, type Vector } from './vector-runner.js';

/** A state that keeps its records as bytes and makes a record again on every read */
class RebuiltDocumentState implements RulesState {
  serial = 0;
  readonly #schema: Schema;
  readonly #records = new Map<string, Uint8Array>();
  readonly #parents = new Map<string, string | null>();
  readonly #blocks = new Map<string, BlockState>();
  /** The number of records read */
  reads = 0;

  constructor(schema: Schema) {
    this.#schema = schema;
  }

  getRecord(id: string): DocumentRecord | undefined {
    const bytes = this.#records.get(id);
    if (!bytes) return undefined;
    this.reads++;
    // The record as a summary of a state of its own, made into a record again
    const summary = decodeCanonicalValue(bytes) as unknown as RecordSummary;
    const one = loadSummary({ serial: 0, records: [summary], blocks: [], order: {} }, this.#schema);
    return one.getRecord(id);
  }

  putRecord(id: string, record: DocumentRecord | undefined): void {
    if (!record) {
      this.#records.delete(id);
      this.#parents.delete(id);
      return;
    }
    const one = new MemoryRulesState();
    one.putRecord(id, record);
    this.#records.set(id, encodeCanonicalValue(summarize(one).records[0] as unknown as Value));
    if (record.place) this.#parents.set(id, record.place.parent);
    else this.#parents.delete(id);
  }

  *listChildIds(parent: string | null): Iterable<string> {
    for (const [id, p] of this.#parents) if (p === parent) yield id;
  }

  listRecordIds(): Iterable<string> {
    return [...this.#records.keys()];
  }

  getBlock(name: string): BlockState | undefined {
    const b = this.#blocks.get(name);
    return b && { ...b };
  }

  putBlock(name: string, block: BlockState | undefined): void {
    if (block) this.#blocks.set(name, { ...block });
    else this.#blocks.delete(name);
  }

  listBlockNames(): Iterable<string> {
    return [...this.#blocks.keys()];
  }
}

describe('a state the product keeps', () => {
  for (const f of ruleVectorFiles()) {
    it(`gives every vector of the rules: ${basename(f)}`, () => {
      const v = valueFromJSON(JSON.parse(readFileSync(f, 'utf8'))) as unknown as Vector;
      const s = vectorSchema(v.schema);
      const state = new RebuiltDocumentState(s);
      const run = runBatches(s, v.batches, v.blocks, v.snapshots, state);
      expect(run.results).toEqual(v.results);
      expect(run.digest).toBe(v.digest);
    });
  }

  it('is the confirmed state of a replica', () => {
    const hub = new MemorySequencer();
    const confirmed = new RebuiltDocumentState(DRAWING);
    const a = new MemoryClient(hub, { schema: DRAWING, writer: A, confirmed });
    const b = new MemoryClient(hub, { schema: DRAWING, writer: B });
    const layer: Operation = {
      type: 'create',
      id: L1,
      kind: 'layer',
      place: { parent: null, key: 'V' },
      fields: { name: 'Layer 1' },
    };
    hub.submit({ writer: S, batchNumber: 1, seen: 0, purpose: 'setup', operations: [layer] });
    syncClients(a, b);
    a.edit([
      {
        type: 'create',
        id: rid(A, 1),
        kind: 'figure',
        place: { parent: L1, key: 'V' },
        fields: { geometry: { type: 'Point', coordinates: [1, 2] } },
      },
    ]);
    b.edit([{ type: 'set', id: L1, field: 'name', value: 'B' }]);
    syncClients(a, b);
    a.edit([
      { type: 'vertexMove', id: rid(A, 1), field: 'geometry', element: `${A}-1-0`, at: [3, 4] },
    ]);
    syncClients(a, b);
    a.history.undo();
    syncClients(a, b);
    expect(summaryDigest(a.getConfirmedSummary())).toBe(summaryDigest(b.getConfirmedSummary()));
    expect(a.getShownValue(rid(A, 1), 'geometry')).toEqual({ type: 'Point', coordinates: [1, 2] });
    expect(a.getShownValue(L1, 'name')).toBe('B');
    expect(confirmed.reads).toBeGreaterThan(0);
    expect(a.replica.confirmed).toBe(confirmed);
    expect(new Replica({ schema: DRAWING, writer: A }).confirmed).toBeInstanceOf(MemoryRulesState);
  });
});

describe('the rows an attach puts', () => {
  const ROWS = Array.from({ length: 1000 }, (_, i) => ({
    geometry: { type: 'Point', coordinates: [i, i] } as Value,
    'p.n': i as Value,
  }));
  const blocks = { getRows: (name: string) => blockRowsOf(name === 'imp' ? ROWS : undefined) };

  /** A state in memory that counts the records put in it */
  class CountingState extends MemoryRulesState {
    puts = 0;
    override putRecord(id: string, record: DocumentRecord | undefined): void {
      this.puts++;
      super.putRecord(id, record);
    }
  }

  it('are kept whole, and a row becomes a record of its own once it is written', () => {
    const hub = new MemorySequencer();
    hub.submit({
      writer: S,
      batchNumber: 1,
      seen: 0,
      purpose: 'setup',
      operations: [
        {
          type: 'create',
          id: L1,
          kind: 'layer',
          place: { parent: null, key: 'V' },
          fields: { name: 'Layer 1' },
        },
      ],
    });
    const confirmed = new CountingState();
    const a = new MemoryClient(hub, { schema: DRAWING, writer: A, blocks, confirmed });
    const b = new MemoryClient(hub, {
      schema: DRAWING,
      writer: B,
      blocks,
      confirmed: new RebuiltDocumentState(DRAWING),
    });
    syncClients(a, b);
    const puts = confirmed.puts;
    a.edit(
      [
        {
          type: 'attach',
          block: 'imp',
          kind: 'figure',
          writer: A,
          first: 1,
          count: 1000,
          parent: L1,
          key: 'W',
        },
      ],
      'import',
    );
    // While it waits, what the replica shows holds the rows whole
    expect([...a.replica.shown.heldRecords()]).toEqual([]);
    expect(a.replica.shown.size).toBe(1000);
    expect(a.getShownValue(rid(A, 7), 'p.n')).toBe(6);
    syncClients(a, b);
    // Once confirmed, the confirmed state holds them whole too: no record was put for a row
    expect(confirmed.puts).toBe(puts);
    expect(a.replica.shown.size).toBe(0);
    expect([...confirmed.listChildIds(L1)].length).toBe(1000);
    expect(confirmed.getRecord(rid(A, 7))).not.toBe(confirmed.getRecord(rid(A, 7)));
    // A row written becomes a record of its own; the others stay whole
    b.edit([{ type: 'set', id: rid(A, 7), field: 'p.n', value: 'seven' }]);
    syncClients(a, b);
    expect(confirmed.puts).toBe(puts + 1);
    expect(confirmed.getRecord(rid(A, 7))).toBe(confirmed.getRecord(rid(A, 7)));
    expect(a.getShownValue(rid(A, 7), 'p.n')).toBe('seven');
    expect(summaryDigest(a.getConfirmedSummary())).toBe(summaryDigest(b.getConfirmedSummary()));
    // Taken back: every row goes with the block, the row B wrote too, and stays a record that is
    // not live; the detach puts no record
    a.history.undo();
    syncClients(a, b);
    expect(confirmed.puts).toBe(puts + 1);
    expect([...confirmed.listChildIds(L1)].length).toBe(1000);
    expect([rid(A, 1), rid(A, 7)].map((id) => isLive(confirmed, id))).toEqual([false, false]);
    expect(confirmed.getRecord(rid(A, 7))?.fields.get('p.n')).toBe('seven');
    expect(summaryDigest(a.getConfirmedSummary())).toBe(summaryDigest(b.getConfirmedSummary()));
  });

  it('are read from the source one at a time, only when a record of a row is read', () => {
    const hub = new MemorySequencer();
    hub.submit({
      writer: S,
      batchNumber: 1,
      seen: 0,
      purpose: 'setup',
      operations: [
        {
          type: 'create',
          id: L1,
          kind: 'layer',
          place: { parent: null, key: 'V' },
          fields: { name: 'Layer 1' },
        },
      ],
    });
    const read: number[] = [];
    const counted = {
      getRows: (name: string) =>
        name === 'imp'
          ? {
              count: ROWS.length,
              getRow: (index: number) => {
                read.push(index);
                return ROWS[index] as Readonly<Record<string, Value>>;
              },
            }
          : undefined,
    };
    const a = new MemoryClient(hub, { schema: DRAWING, writer: A, blocks: counted });
    const b = new MemoryClient(hub, { schema: DRAWING, writer: B, blocks: counted });
    syncClients(a, b);
    a.edit(
      [
        {
          type: 'attach',
          block: 'imp',
          kind: 'figure',
          writer: A,
          first: 1,
          count: 1000,
          parent: L1,
          key: 'W',
        },
      ],
      'import',
    );
    syncClients(a, b);
    // The attach applied ahead and with its serial, on both replicas: no row read
    expect(read).toEqual([]);
    expect(b.replica.confirmed.getRecord(rid(A, 7))?.fields.get('p.n')).toBe(6);
    expect(read).toEqual([6]);
  });

  it('of an import refused for good leave what the replica shows', () => {
    const hub = new MemorySequencer();
    hub.submit({
      writer: S,
      batchNumber: 1,
      seen: 0,
      purpose: 'setup',
      operations: [
        {
          type: 'create',
          id: L1,
          kind: 'layer',
          place: { parent: null, key: 'V' },
          fields: { name: 'Layer 1' },
        },
      ],
    });
    const a = new MemoryClient(hub, { schema: DRAWING, writer: A, blocks });
    syncClients(a);
    a.online = false;
    const batch = a.edit(
      [
        {
          type: 'attach',
          block: 'imp',
          kind: 'figure',
          writer: A,
          first: 1,
          count: 1000,
          parent: L1,
          key: 'W',
        },
      ],
      'import',
    );
    expect(a.replica.shown.getRecord(rid(A, 7))).toBeDefined();
    a.replica.refuse(batch, false, 'invalid');
    expect(a.replica.shown.getRecord(rid(A, 7))).toBeUndefined();
    expect(a.replica.shown.size).toBe(0);
    expect([...a.replica.shown.listChildIds(L1)]).toEqual([]);
  });

  /** A replica with a layer, over the rows of a block `imp` */
  function withRows(rows: BlockRows) {
    const replica = new Replica({
      schema: DRAWING,
      writer: B,
      blocks: { getRows: (name) => (name === 'imp' ? rows : undefined) },
    });
    replica.receive({
      serial: 1,
      writer: S,
      batchNumber: 1,
      seen: 0,
      purpose: 'setup',
      operations: [
        {
          type: 'create',
          id: L1,
          kind: 'layer',
          place: { parent: null, key: 'V' },
          fields: { name: 'Layer 1' },
        },
      ],
    });
    return replica;
  }

  const attach = (count: number, more: Partial<Record<string, Value>> = {}): Operation =>
    ({
      type: 'attach',
      block: 'imp',
      kind: 'figure',
      writer: A,
      first: 1,
      count,
      parent: L1,
      key: 'W',
      ...more,
    }) as Operation;

  it('of a block that has fewer rows than the attach says are records of no field', () => {
    const replica = withRows(blockRowsOf(ROWS.slice(1)) as BlockRows);
    const r = replica.receive({
      serial: 2,
      writer: A,
      batchNumber: 1,
      seen: 1,
      purpose: 'import',
      operations: [attach(1000)],
    });
    expect(r.applied.operations).toEqual([{ status: 'applied' }]);
    const shown = replica.confirmed;
    expect(shown.getRecord(rid(A, 1))?.fields.get('p.n')).toBe(1);
    // The attach decides the ids, the kind, the place and the number of the records
    const last = shown.getRecord(rid(A, 1000)) as DocumentRecord;
    expect(last.kind).toBe('figure');
    expect(last.place?.parent).toBe(L1);
    expect([...last.fields]).toEqual([]);
    expect([...last.shapes]).toEqual([]);
    expect(shown.getRecord(rid(A, 1001))).toBeUndefined();
    expect(shown.getBlock(rid(A, 1))?.count).toBe(1000);
    expect(shown.getBlock(rid(A, 1))?.block).toBe('imp');
  });

  it('of a block that has more rows than the attach says reads those it counts', () => {
    const replica = withRows(blockRowsOf(ROWS) as BlockRows);
    replica.receive({
      serial: 2,
      writer: A,
      batchNumber: 1,
      seen: 1,
      purpose: 'import',
      operations: [attach(10)],
    });
    expect(replica.confirmed.getRecord(rid(A, 10))?.fields.get('p.n')).toBe(9);
    expect(replica.confirmed.getRecord(rid(A, 11))).toBeUndefined();
  });

  it('of a block whose row does not read as a record of the kind are records of no field', () => {
    const rows = blockRowsOf(ROWS) as BlockRows;
    const replica = withRows({
      count: rows.count,
      getRow: (index) => {
        if (index === 3) throw new TsuzuriError('blockRow', 'not a row', { reason: 'flagInvalid' });
        return rows.getRow(index);
      },
    });
    replica.receive({
      serial: 2,
      writer: A,
      batchNumber: 1,
      seen: 1,
      purpose: 'import',
      operations: [attach(5)],
    });
    const bad = replica.confirmed.getRecord(rid(A, 4)) as DocumentRecord;
    expect([...bad.fields]).toEqual([]);
    expect([...bad.shapes]).toEqual([]);
    expect(replica.confirmed.getRecord(rid(A, 5))?.fields.get('p.n')).toBe(4);
  });

  it('again after a detach holds the block, the parent and the key of the attach before', () => {
    const replica = withRows(blockRowsOf(ROWS) as BlockRows);
    replica.receive({
      serial: 2,
      writer: S,
      batchNumber: 2,
      seen: 1,
      purpose: 'setup',
      operations: [
        { type: 'create', id: rid(S, 9), kind: 'layer', place: { parent: null, key: 'X' } },
      ],
    });
    replica.receive({
      serial: 3,
      writer: A,
      batchNumber: 1,
      seen: 2,
      purpose: 'import',
      operations: [attach(5), { type: 'detach', attach: rid(A, 1) }],
    });
    const again = (serial: number, op: Operation) =>
      replica.receive({
        serial,
        writer: A,
        batchNumber: serial - 2,
        seen: serial - 1,
        purpose: 'edit',
        operations: [op],
      }).applied;
    expect(again(4, attach(5, { parent: rid(S, 9) })).skipped?.reason).toBe('invalid');
    expect(again(5, attach(5, { key: 'Y' })).skipped?.reason).toBe('invalid');
    expect(again(6, attach(5, { block: 'other' })).skipped?.reason).toBe('invalid');
    expect(again(7, attach(5, { count: 4 })).skipped?.reason).toBe('invalid');
    expect(again(8, attach(5)).operations).toEqual([{ status: 'applied' }]);
  });
});

describe('a map read when it is asked for', () => {
  const base: [string, number][] = [
    ['a', 1],
    ['b', 2],
    ['c', 3],
  ];

  it('reads a key alone, and every entry only when they are listed', () => {
    const asked: string[] = [];
    let listed = 0;
    const map = new LazyMap<string, number>(
      (key) => {
        asked.push(key);
        return base.find(([k]) => k === key)?.[1];
      },
      () => {
        listed++;
        return base;
      },
    );
    expect(map.get('b')).toBe(2);
    expect(map.has('z')).toBe(false);
    expect(asked).toEqual(['b', 'z']);
    expect(listed).toBe(0);
    expect([...map]).toEqual(base);
    expect(listed).toBe(1);
    expect(map.size).toBe(3);
    expect(listed).toBe(1);
  });

  it('holds what was written over what it reads, in the order of the entries', () => {
    const read = (key: string) => base.find(([k]) => k === key)?.[1];
    const map = new LazyMap<string, number>(read, () => base);
    map.set('b', 20);
    map.set('d', 4);
    expect(map.delete('a')).toBe(true);
    expect(map.delete('z')).toBe(false);
    expect(map.get('b')).toBe(20);
    expect(map.get('a')).toBeUndefined();
    expect(map.has('a')).toBe(false);
    map.set('a', 10);
    expect(map.get('a')).toBe(10);
    expect([...map.entries()]).toEqual([
      ['a', 10],
      ['b', 20],
      ['c', 3],
      ['d', 4],
    ]);
  });

  it('reads every entry for a key that is not read alone', () => {
    const map = new LazyMap<string, number>(
      () => READ_ALL,
      () => base,
    );
    expect(map.get('c')).toBe(3);
    expect(map.size).toBe(3);
  });
});

describe('a sequencer in memory with a store of blocks', () => {
  const figures = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      geometry: { type: 'Point', coordinates: [i, i] } as Value,
      'p.n': i as Value,
    }));
  const attach = (block: string, writer: string, first: number, count: number) =>
    ({
      type: 'attach',
      block,
      kind: 'figure',
      writer,
      first,
      count,
      parent: L1,
      key: 'W',
    }) as Operation;
  const submit = (hub: MemorySequencer, writer: string, n: number, op: Operation) =>
    hub.submit({ writer, batchNumber: n, seen: 0, purpose: 'import', operations: [op] });
  const refused = { refused: 'invalid', retryable: false };

  it('refuses for good an attach of a block of fewer rows than its count', () => {
    const hub = new MemorySequencer({ schema: DRAWING });
    const [block] = writeImportBlocks(DRAWING, 'figure', figures(10));
    if (!block) throw new Error('no block');
    hub.putBlock(block.name, block.block.content);
    expect(submit(hub, A, 1, attach(block.name, A, 1, 11))).toEqual(refused);
    // Its ids, its parent and its key are those of the attach, whatever the block holds
    expect(submit(hub, A, 2, attach(block.name, A, 5, 10))).toEqual({ serial: 1 });
    // The same block again, under another name and by another writer
    expect(submit(hub, B, 1, attach(block.name, B, 1, 4))).toEqual({ serial: 2 });
  });

  it('refuses for good an attach of a block that is not of an import, or cannot be read', () => {
    const hub = new MemorySequencer({ schema: DRAWING });
    const rows = figures(2).map((fields, i) => {
      const r = recordOf(fields, i);
      return snapshotRow(DRAWING, r);
    });
    const snapshot = writeBlock({
      parent: L1,
      stem: '',
      columns: { geometry: 'shape', style: 'value', properties: 'struct' },
      rows,
    });
    hub.putBlock('snap', snapshot.content);
    expect(submit(hub, A, 1, attach('snap', A, 1, 2))).toEqual(refused);
    hub.putBlock('junk', Uint8Array.of(1, 2, 3, 4));
    expect(submit(hub, A, 2, attach('junk', A, 1, 1))).toEqual(refused);
  });

  it('refuses for good an attach of a block that holds a column its kind does not have', () => {
    const [block] = writeImportBlocks(vectorSchema('features'), 'feature', [
      { type: 'Point', geometry: { type: 'Point', coordinates: [1, 2] } },
    ]);
    if (!block) throw new Error('no block');
    // The column `type` of a feature is not a column of a figure of the drawing
    const hub = new MemorySequencer({ schema: DRAWING });
    hub.putBlock(block.name, block.block.content);
    expect(submit(hub, A, 1, attach(block.name, A, 1, 1))).toEqual(refused);
    // A kind the schema does not name, and a sequencer that holds no schema, skip the columns
    const other = { ...(attach(block.name, A, 1, 1) as object), kind: 'note' } as Operation;
    expect(submit(hub, A, 2, other)).toEqual({ serial: 1 });
    const bare = new MemorySequencer();
    bare.putBlock(block.name, block.block.content);
    expect(submit(bare, A, 1, attach(block.name, A, 1, 1))).toEqual({ serial: 1 });
  });

  it('refuses not for good an attach of a block it could not read, and reads it again', () => {
    const hub = new MemorySequencer({ schema: DRAWING });
    const [block] = writeImportBlocks(DRAWING, 'figure', figures(3));
    if (!block) throw new Error('no block');
    hub.putBlock(block.name, block.block.content);
    // The file of the block cannot be read for a while
    hub.failNextRead(block.name);
    expect(submit(hub, A, 1, attach(block.name, A, 1, 3))).toEqual({
      refused: 'busy',
      retryable: true,
    });
    // Nothing of it was kept: the batch sent again reads it
    expect(submit(hub, A, 1, attach(block.name, A, 1, 3))).toEqual({ serial: 1 });
  });

  it('keeps a content that begins as a block and cannot be read as a block of no row', () => {
    const hub = new MemorySequencer({ schema: DRAWING });
    const [block] = writeImportBlocks(DRAWING, 'figure', figures(3));
    if (!block) throw new Error('no block');
    hub.putBlock('cut', block.block.content.slice(0, 12));
    expect(submit(hub, A, 1, attach('cut', A, 1, 3))).toEqual(refused);
    expect(submit(hub, A, 2, attach('cut', A, 1, 3))).toEqual(refused);
  });

  it('checks no attach of a block it does not hold', () => {
    const hub = new MemorySequencer({ schema: DRAWING });
    expect(submit(hub, B, 1, attach('other', B, 1, 3))).toEqual({ serial: 1 });
  });
});

/** A record of a figure placed under the first layer, written by A */
function recordOf(fields: Record<string, Value>, i: number): DocumentRecord {
  return {
    id: rid(A, i + 1),
    kind: 'figure',
    fields: new Map([['p.n', fields['p.n'] as Value]]),
    shapes: new Map(),
    place: { parent: L1, key: `V${i}` },
    deleted: false,
    created: { serial: 1, writer: A, batchNumber: 1 },
    base: null,
    writes: new Map(),
    block: null,
  };
}
