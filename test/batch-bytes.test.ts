// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A write over the limit of the sequencer (`batchBytes` of its welcome, the protocol, section
 * 11.7) is made as batches within it, joined into one step (section 10.1): an edit, a write off
 * the history, and an undo and a redo of a step made so. The bytes are counted as a bound of the
 * message of each batch on any connection (`batch-bytes.ts`)
 */

import { encodeCanonicalValue, type Value, type ValueObject } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { Batch, Operation } from '../src/batch.js';
import { splitByBytes } from '../src/batch-bytes.js';
import { compactMessage, WriterTable } from '../src/compact.js';
import { type Extension, Extensions } from '../src/extension.js';
import { base32, elementId, parseElementId, recordId } from '../src/ids.js';
import { keyBetween } from '../src/order-key.js';
import { Replica, type ReplicaOptions } from '../src/replica.js';
import { useReplicaRules } from '../src/rules.js';
import { checkSchema, type Schema } from '../src/schema.js';
import { walk } from '../src/shape.js';
import { MemoryClient, MemorySequencer, syncClients } from '../src/testing.js';
import { A, B, DRAWING, figure, L1, S, SETTINGS } from './scenarios/common.js';
import { protocolRules } from './support/replica-rules.js';

const LIMIT = 4096;

function setup(...writers: string[]) {
  const hub = new MemorySequencer();
  hub.submit({
    writer: S,
    batchNumber: 1,
    seen: 0,
    purpose: 'setup',
    operations: [
      { type: 'create', id: SETTINGS, kind: 'settings', fields: { background: 'white' } },
      {
        type: 'create',
        id: L1,
        kind: 'layer',
        place: { parent: null, key: 'V' },
        fields: { name: 'Layer 1' },
      },
    ],
  });
  const clients = writers.map((w) => new MemoryClient(hub, { schema: DRAWING, writer: w }));
  syncClients(...clients);
  return { hub, clients: clients as [MemoryClient, ...MemoryClient[]] };
}

/** The bytes of the message of a batch on a connection whose table of writers is `table` */
function messageBytes(b: Batch, table = new WriterTable()): number {
  const message: Record<string, Value> = {
    type: 'batch',
    writer: b.writer,
    batchNumber: b.batchNumber,
    seen: b.seen,
    purpose: b.purpose,
    operations: b.operations as unknown as Value,
    time: Date.now(),
  };
  if (b.previousWriters) message.previousWriters = [...b.previousWriters];
  return encodeCanonicalValue(compactMessage(message, table)).length;
}

/** A table of writers that named `n` writers before */
function namedBefore(n: number): WriterTable {
  const t = new WriterTable();
  for (let i = 0; i < n; i++) t.assignNumber(`writer ${i}`);
  return t;
}

/** Every waiting batch within the limit, on a new connection and on one that named many writers */
function expectWithin(c: MemoryClient, limit = LIMIT): void {
  for (const b of c.replica.waiting) {
    expect(messageBytes(b)).toBeLessThanOrEqual(limit);
    expect(messageBytes(b, namedBefore(7000))).toBeLessThanOrEqual(limit);
  }
}

const ids = (n: number, writer = A) => Array.from({ length: n }, (_, i) => recordId(writer, i + 1));

function line(i: number, points = 5): Value {
  return {
    type: 'LineString',
    coordinates: Array.from({ length: points }, (_, k) => [i, k]),
  };
}

function creates(records: readonly string[]): Operation[] {
  let key: string | null = null;
  return records.map((id, i) => {
    key = keyBetween(key, null);
    return figure(id, L1, key, { geometry: line(i) });
  });
}

/** The points of a record as a replica shows it, by their element ids */
function points(c: MemoryClient, id: string): Map<string, readonly (number | null)[]> {
  const shape = c.replica.shown.getRecord(id)?.shapes.get('geometry');
  const out = new Map<string, readonly (number | null)[]>();
  if (!shape) return out;
  for (const n of walk(shape)) {
    if (n.point && n.id !== null && !n.deleted) out.set(n.id, n.point);
  }
  return out;
}

/** Moves every point of the records by (dx, dy), element by element */
function moves(c: MemoryClient, records: readonly string[], dx: number, dy: number): Operation[] {
  const ops: Operation[] = [];
  for (const id of records) {
    for (const [element, p] of points(c, id)) {
      ops.push({
        type: 'vertexMove',
        id,
        field: 'geometry',
        element,
        at: [(p[0] as number) + dx, (p[1] as number) + dy],
      });
    }
  }
  return ops;
}

const coordinates = (c: MemoryClient, id: string) =>
  (c.getShownValue(id, 'geometry') as { coordinates: Value[] } | undefined)?.coordinates;
const live = (c: MemoryClient, id: string) =>
  c.getShownSummary().records.find((r) => r.id === id)?.live === true;

describe('a write over the limit of the sequencer', () => {
  it('names the characters of a text by the batch they go in', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    const made = ids(120);
    let key: string | null = null;
    a.replica.write(
      made.map((id) => {
        key = keyBetween(key, null);
        return figure(id, L1, key, { name: 'ab' });
      }),
    );
    syncClients(a, b);
    a.replica.batchBytes = LIMIT;
    // Each text gets two runs of characters, the second after the first
    const named = (n: number) => elementId(A, a.replica.nextBatchNumber, n);
    const parts = a.replica.split(
      made.flatMap((id, i): Operation[] => [
        { type: 'textInsert', id, field: 'name', character: named(3 * i), text: 'xy' },
        {
          type: 'textInsert',
          id,
          field: 'name',
          after: named(3 * i + 1),
          character: named(3 * i + 2),
          text: 'z',
        },
      ]),
    );
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts) a.replica.write(part);
    syncClients(a, b);
    expect(a.replica.failed).toEqual([]);
    for (const id of made) expect(b.getShownValue(id, 'name')).toBe('xyzab');
  });

  it('splits the operations into batches within the limit, in order', () => {
    const records = ids(300);
    const ops = creates(records);
    const parts = splitByBytes({ writer: A, purpose: 'edit' }, ops, LIMIT);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.flat()).toEqual(ops);
    parts.forEach((part, k) => {
      const b: Batch = {
        writer: A,
        batchNumber: 1_000_000 + k,
        seen: 1_000_000,
        purpose: 'edit',
        operations: part,
      };
      expect(messageBytes(b)).toBeLessThanOrEqual(LIMIT);
      expect(messageBytes(b, namedBefore(7000))).toBeLessThanOrEqual(LIMIT);
    });
    // No limit, or within it: one batch, the operations as they are
    expect(splitByBytes({ writer: A, purpose: 'edit' }, ops, 0)).toEqual([ops]);
    const few = ops.slice(0, 3);
    expect(splitByBytes({ writer: A, purpose: 'edit' }, few, LIMIT)[0]).toBe(few);
  });

  it('keeps the operations of one record together, and one over the limit alone', () => {
    const [x, y, z] = ids(3);
    const big: Value = 'a'.repeat(LIMIT * 2);
    const set = (id: string, field: string, value: Value): Operation => ({
      type: 'set',
      id,
      field,
      value,
    });
    const ops: Operation[] = [
      set(x as string, 'p.a', 'small'),
      set(y as string, 'p.a', 'b'.repeat(LIMIT / 2)),
      set(y as string, 'p.b', 'c'.repeat(LIMIT / 2)),
      set(z as string, 'p.a', big),
      set(x as string, 'p.b', 'small'),
    ];
    const parts = splitByBytes({ writer: A, purpose: 'edit' }, ops, LIMIT);
    // y's two sets stay in one batch, over the limit; z's set is alone
    expect(parts).toEqual([[ops[0]], [ops[1], ops[2]], [ops[3]], [ops[4]]]);
  });

  it('makes an edit as batches within the limit, one step that one undo takes back', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    a.replica.batchBytes = LIMIT;
    const records = ids(200);
    a.edit(creates(records));
    expect(a.replica.waiting.length).toBeGreaterThan(1);
    expectWithin(a);
    expect(a.history.undoStepCount).toBe(1);
    syncClients(a, b);
    expect(records.every((id) => live(b, id))).toBe(true);

    const before = records.map((id) => coordinates(b, id));
    a.edit(moves(a, records, 100, 50));
    const made = a.replica.waiting.length;
    expect(made).toBeGreaterThan(1);
    expectWithin(a);
    expect(a.history.undoStepCount).toBe(2);
    syncClients(a, b);
    const moved = records.map((id) => coordinates(b, id));
    expect(moved[7]).toEqual((before[7] as number[][]).map(([x, y]) => [x + 100, y + 50]));

    // One undo puts back every point, in batches within the limit
    expect(a.history.undo()).toBeTypeOf('number');
    expect(a.replica.waiting.length).toBeGreaterThan(1);
    expectWithin(a);
    syncClients(a, b);
    expect(records.map((id) => coordinates(b, id))).toEqual(before);
    expect(a.history.undoStepCount).toBe(1);

    // and one more takes back the creation
    a.history.undo();
    expectWithin(a);
    syncClients(a, b);
    expect(records.some((id) => live(b, id))).toBe(false);

    // The redos bring both back
    a.history.redo();
    expectWithin(a);
    a.history.redo();
    expectWithin(a);
    syncClients(a, b);
    expect(records.map((id) => coordinates(b, id))).toEqual(moved);
    expect([a.history.undoStepCount, a.history.redoStepCount]).toEqual([2, 0]);
  });

  it('makes the elements an edit adds with the number of the batch they go in', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    const records = ids(100);
    a.edit(creates(records));
    syncClients(a, b);
    a.replica.batchBytes = LIMIT;
    const first = a.replica.nextBatchNumber;
    // A point after the first of each line, and moved at once, with ids of the first batch
    const ops: Operation[] = records.flatMap((id, i) => {
      const [start] = points(a, id).keys();
      const element = elementId(A, first, i);
      return [
        {
          type: 'vertexInsert',
          id,
          field: 'geometry',
          after: start as string,
          element,
          at: [i, 0.5],
        },
        { type: 'vertexMove', id, field: 'geometry', element, at: [i, 0.25] },
      ] satisfies Operation[];
    });
    a.edit(ops);
    expect(a.replica.waiting.length).toBeGreaterThan(1);
    expectWithin(a);
    syncClients(a, b);
    records.forEach((id, i) => {
      expect(coordinates(b, id)?.slice(0, 3)).toEqual([
        [i, 0],
        [i, 0.25],
        [i, 1],
      ]);
    });
    // The last line's point has an id of the last batch
    const last = [...points(b, records.at(-1) as string).keys()][1] as string;
    expect(parseElementId(last)?.batchNumber).toBe(a.replica.nextBatchNumber - 1);
    expect(parseElementId(last)?.batchNumber).toBeGreaterThan(first);
    // One undo takes every point away
    a.history.undo();
    syncClients(a, b);
    records.forEach((id, i) => {
      expect(coordinates(b, id)).toEqual((line(i) as { coordinates: Value }).coordinates);
    });
  });

  it('takes a write off the history made as batches into one step whole', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients as [MemoryClient, MemoryClient];
    a.replica.batchBytes = LIMIT;
    const records = ids(200);
    const n = a.history.write(creates(records), 'edit');
    expect(a.replica.waiting.length).toBeGreaterThan(1);
    expectWithin(a);
    expect(a.history.take(n)).toBe(true);
    expect(a.history.undoStepCount).toBe(1);
    // Taken back before it was sent: every record goes
    a.history.undo();
    syncClients(a, b);
    expect(records.some((id) => live(b, id))).toBe(false);
  });

  it('takes the operations as one batch only when its message is within the limit', () => {
    // Many writers named once each (the most the compact form adds over the readable form), and
    // many ids of one writer
    const writer = (i: number) => `1${base32(i).padStart(12, '0')}`;
    const lists: Operation[][] = [
      Array.from(
        { length: 300 },
        (_, i): Operation => ({
          type: 'vertexMove',
          id: recordId(writer(i + 10), 1),
          field: 'geometry',
          element: elementId(writer(i + 1000), 0, 0),
          at: [i, i],
        }),
      ),
      creates(ids(300)),
    ];
    for (const ops of lists) {
      // The least limit that takes them as one batch
      let low = 1;
      let high = 1 << 24;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (splitByBytes({ writer: A, purpose: 'edit' }, ops, mid).length === 1) high = mid;
        else low = mid + 1;
      }
      const b: Batch = { writer: A, batchNumber: 9, seen: 9, purpose: 'edit', operations: ops };
      expect(messageBytes(b)).toBeLessThanOrEqual(low);
      expect(messageBytes(b, namedBefore(7000))).toBeLessThanOrEqual(low);
    }
  });

  it('counts the writers a batch names in the bytes of its message', () => {
    const records = ids(50, B);
    const ops = records.map(
      (id): Operation => ({ type: 'set', id, field: 'p.x', value: 1 }),
    ) as unknown as ValueObject[];
    for (const limit of [300, 1000, 3000]) {
      const parts = splitByBytes(
        { writer: A, purpose: 'edit', previousWriters: [B] },
        ops as unknown as Operation[],
        limit,
      );
      for (const part of parts) {
        const batch: Batch = {
          writer: A,
          batchNumber: 3,
          seen: 9,
          purpose: 'edit',
          previousWriters: [B],
          operations: part,
        };
        expect(messageBytes(batch)).toBeLessThanOrEqual(limit);
      }
    }
  });
});

describe('a write over the limit with an extension', () => {
  /** An extension of the tests: a member of a batch and an operation whose ids take numbers */
  const MARKS: Extension = {
    name: 'marks',
    major: 1,
    batchMembers: ['mark'],
    memberNumbers: { mark: 62, note: 69 },
    operations: { tag: { ids: [['id', 'record']] } },
  };
  const extensions = new Extensions([MARKS]);
  const mark = 'm'.repeat(1500);
  /** The bytes of the message of a batch with its members, in the compact form of the extension */
  const bytesOf = (b: Batch): number =>
    encodeCanonicalValue(
      compactMessage(
        { ...(b as unknown as ValueObject), type: 'batch', time: Date.now() },
        new WriterTable(),
        extensions,
      ),
    ).length;
  const tags = (n: number) =>
    ids(n, B).map((id, i) => ({ type: 'tag', id, note: `n${i}` }) as unknown as Operation);
  const batchOf = (part: readonly Operation[], members: Record<string, Value> = {}): Batch =>
    ({
      ...members,
      writer: A,
      batchNumber: 3,
      seen: 9,
      purpose: 'edit',
      operations: part,
    }) as Batch;

  it('counts the members it adds to a batch', () => {
    const ops = tags(200);
    const header = { writer: A, purpose: 'edit', members: { mark } };
    const parts = splitByBytes(header, ops, LIMIT, extensions);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.flat()).toEqual(ops);
    for (const part of parts) {
      expect(bytesOf(batchOf(part, { mark }))).toBeLessThanOrEqual(LIMIT);
    }
    // Counted without them, a batch holds more than its message takes within the limit
    const without = splitByBytes({ writer: A, purpose: 'edit' }, ops, LIMIT, extensions);
    expect(without.some((part) => bytesOf(batchOf(part, { mark })) > LIMIT)).toBe(true);
  });

  it('counts its operations in its compact form', () => {
    const ops = tags(400);
    const header = { writer: A, purpose: 'edit' };
    const parts = splitByBytes(header, ops, LIMIT, extensions);
    for (const part of parts) {
      expect(bytesOf(batchOf(part))).toBeLessThanOrEqual(LIMIT);
    }
    // Its ids are numbers in its compact form: a batch takes more of them than counted without it
    const plain = splitByBytes(header, ops, LIMIT);
    expect(parts.length).toBeLessThan(plain.length);
  });

  it('counts as without one when no extension is given, and with no member', () => {
    const ops = creates(ids(300));
    const header = { writer: A, purpose: 'edit' };
    const plain = splitByBytes(header, ops, LIMIT);
    expect(splitByBytes({ ...header, members: {} }, ops, LIMIT)).toEqual(plain);
    expect(splitByBytes(header, ops, LIMIT, new Extensions([]))).toEqual(plain);
  });

  it('makes the batches of a replica within the limit with the members its rules add', () => {
    const schema = checkSchema({ ...DRAWING, extensions: { marks: 1 } } as unknown as Schema, {
      extensions: [MARKS],
    });
    const o: ReplicaOptions = { schema, writer: A, batchBytes: LIMIT };
    const replica = new Replica(o);
    useReplicaRules(replica, protocolRules(o, { follows: false, members: { mark } }));
    const layer = recordId(A, 999);
    replica.write([
      { type: 'create', id: layer, kind: 'layer', place: { parent: null, key: 'V' }, fields: {} },
    ]);
    let key: string | null = null;
    const ops = ids(120).map((id, i) => {
      key = keyBetween(key, null);
      return figure(id, layer, key, { geometry: line(i) });
    });
    const parts = replica.split(ops);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      const b = replica.write(part);
      expect((b as unknown as Record<string, Value>).mark).toBe(mark);
      expect(bytesOf(b)).toBeLessThanOrEqual(LIMIT);
    }
  });
});
