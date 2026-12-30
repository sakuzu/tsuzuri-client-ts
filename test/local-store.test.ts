// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The local store of the batches as a connection keeps it (the protocol, section 17), and the
 * batches adopted from the instances that closed, settled once each: a batch that has its serial
 * leaves the store however its acceptance came, one skipped whole or refused for good is put as
 * failed in place of its row, one an undo dropped leaves it, and a replica closed with `schema`
 * keeps as failed every waiting batch that has no serial yet. An acceptance due outlives a reset,
 * and applies its batch once the blocks the batch attaches are held. The refusals of an adopted
 * writer in use connect again, and keep its batches for the next instance after three in a row
 */

import {
  encodeCanonicalValue,
  packFile,
  type Value,
  type ValueObject,
  writeManifest,
} from '@sakuzu/tabane';
import { describe, expect, it, vi } from 'vitest';
import type { Applied } from '../src/apply.js';
import type { Batch, Operation, SequencedBatch } from '../src/batch.js';
import type { BlockStore } from '../src/block-gate.js';
import { compactMessage, WriterTable } from '../src/compact.js';
import {
  type AdoptedSettlement,
  Connection,
  type ConnectionOptions,
  type Refusal,
  type SnapshotReference,
} from '../src/connection.js';
import { TsuzuriError } from '../src/errors.js';
import { UndoHistory } from '../src/history.js';
import { openIndexedDBLocalBatchStore } from '../src/indexeddb-local-batch-store.js';
import { type LocalBatchKey, MemoryLocalBatchStore } from '../src/local-batch-store.js';
import { type FailedBatch, Replica, type ReplicaOptions } from '../src/replica.js';
import { useReplicaRules } from '../src/rules.js';
import type { RulesState } from '../src/store.js';
import { recordSummary, summarize } from '../src/summary.js';
import type { MessageSequencer } from '../src/testing.js';
import type { Transport, TransportListener } from '../src/transport.js';
import type { Message } from '../src/wire.js';
import { A, B, C, DRAWING, figure, L1, rid, S, SETTINGS } from './scenarios/common.js';
import { blockRowsOf } from './support/block-rows.js';
import { connected, DOCUMENT, sequencer, settle, until } from './support/connected.js';
import { FakeIndexedDB } from './support/fake-indexeddb.js';
import { protocolRules } from './support/replica-rules.js';

const key = (b: LocalBatchKey) => `${b.writer}/${b.batchNumber}`;

/** A store in memory that writes down the calls it is given, in order */
class RecordingStore extends MemoryLocalBatchStore {
  readonly calls: string[] = [];

  override put(batch: Batch): Promise<void> {
    this.calls.push(`put ${key(batch)}`);
    return super.put(batch);
  }

  override delete(writer: string, batchNumber: number): Promise<void> {
    this.calls.push(`delete ${writer}/${batchNumber}`);
    return super.delete(writer, batchNumber);
  }

  override putFailed(failed: FailedBatch): Promise<void> {
    this.calls.push(`putFailed ${key(failed.batch)} ${failed.reason}`);
    return super.putFailed(failed);
  }

  /** The calls that named a batch */
  of(b: LocalBatchKey): string[] {
    return this.calls.filter((c) => c.split(' ')[1] === key(b));
  }
}

/** A store that takes a writer change in one call, and the batches adopted a product gave up */
class ChangingStore extends RecordingStore {
  readonly changes: {
    writer: string;
    deleted: string[];
    put: string[];
    remadeFrom: (string | null)[];
    failed: string[];
    recordIds: ReadonlyMap<string, string>;
  }[] = [];

  async changeWriter(
    writer: string,
    deleted: readonly LocalBatchKey[],
    put: readonly Batch[],
    remadeFrom: readonly (LocalBatchKey | null)[],
    failed: readonly FailedBatch[],
    recordIds: ReadonlyMap<string, string>,
  ): Promise<void> {
    this.calls.push(`changeWriter ${writer}`);
    this.changes.push({
      writer,
      deleted: deleted.map(key),
      put: put.map(key),
      remadeFrom: remadeFrom.map((k) => (k ? key(k) : null)),
      failed: failed.map((f) => key(f.batch)),
      recordIds,
    });
    // At once, as one transaction
    const memory = MemoryLocalBatchStore.prototype;
    for (const k of deleted) void memory.delete.call(this, k.writer, k.batchNumber);
    for (const b of put) void memory.put.call(this, b);
    for (const f of failed) void memory.putFailed.call(this, f);
  }

  async putDropped(batch: Batch): Promise<void> {
    this.calls.push(`putDropped ${key(batch)}`);
  }
}

/** A store that takes a batch that has its serial in a call of its own */
class AcceptingStore extends RecordingStore {
  /** The batches accepted, with their serials and the statuses of their operations */
  readonly accepted: [string, number, string[] | null][] = [];
  /** The serial of the confirmed state at each call */
  readonly serials: number[] = [];
  confirmed: (() => number) | undefined;

  async accept(batch: Batch, serial: number, applied: Applied | undefined): Promise<void> {
    this.calls.push(`accept ${key(batch)}`);
    this.accepted.push([key(batch), serial, applied?.operations.map((o) => o.status) ?? null]);
    this.serials.push(this.confirmed?.() ?? -1);
    await MemoryLocalBatchStore.prototype.delete.call(this, batch.writer, batch.batchNumber);
  }
}

/** A transport driven by hand: what the connection sends is kept, and the test tells it messages */
class HandTransport implements Transport {
  readonly sent: Message[] = [];
  listener: TransportListener | null = null;
  opened = 0;

  open(listener: TransportListener): void {
    this.listener = listener;
    this.opened++;
  }

  send(message: Message): void {
    this.sent.push(message);
  }

  close(): void {
    this.listener = null;
  }

  tell(message: Record<string, unknown>): void {
    this.listener?.onMessage(message as Message, 0, []);
  }

  hellos(): Message[] {
    return this.sent.filter((m) => m.type === 'hello');
  }

  batches(): string[] {
    return this.sent.filter((m) => m.type === 'batch').map((m) => `${m.writer}/${m.batchNumber}`);
  }
}

/** The setup of the document, at serial 1: the settings and the first layer */
const SETUP: SequencedBatch = {
  writer: S,
  batchNumber: 1,
  seen: 0,
  purpose: 'setup',
  serial: 1,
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
};

/** A batch of another writer at a serial */
function sequenced(
  writer: string,
  batchNumber: number,
  serial: number,
  operations: readonly Operation[],
): SequencedBatch {
  return { writer, batchNumber, seen: serial - 1, purpose: 'edit', serial, operations };
}

/** A waiting batch of an instance that closed */
function waiting(writer: string, batchNumber: number, operations: readonly Operation[]): Batch {
  return { writer, batchNumber, seen: 1, purpose: 'edit', operations };
}

/** A layer made by a writer */
const layer = (writer: string, n: number, key: string): Operation => ({
  type: 'create',
  id: rid(writer, n),
  kind: 'layer',
  place: { parent: null, key },
});

/**
 * A replica that keeps as accepted, while it holds, an own batch accepted at the next serial (as
 * the rules of an extension that wait for something)
 */
class HoldingReplica extends Replica {
  holding = false;

  constructor(options: ReplicaOptions) {
    super(options);
    const make = protocolRules(options, { follows: true });
    useReplicaRules(this, (confirmed) => ({
      ...make(confirmed),
      heldBack: () =>
        this.holding ? new TsuzuriError('environment', 'the replica waits') : undefined,
    }));
  }
}

/**
 * A snapshot of a state that holds no record of a bulk kind (its manifest alone), and a store of
 * blocks that holds its file
 */
function snapshotOf(
  state: RulesState,
  name: string,
): {
  reference: SnapshotReference;
  blocks: BlockStore;
} {
  const summaryDigest = `${name}-digest`;
  const inline = summarize(state).records.map((r) => recordSummary(state, r.id));
  const file = packFile(
    writeManifest({
      coordinateSystem: { system: 'plane' },
      partition: { type: 'order' },
      blocks: [],
      extra: {
        serial: state.serial,
        inlineRecords: inline as unknown as Value,
        inlineBulkRecords: [],
        blockStates: [],
        blockKinds: [],
        summaryDigests: [],
        summaryDigest,
      },
    }),
  );
  return {
    reference: { name, serial: state.serial, summaryDigest },
    blocks: {
      getRows: () => undefined,
      readFiles: async (names, take) => {
        for (const n of names) if (n === name) await take(n, file, []);
      },
    },
  };
}

/** The state of the document after the setup and the batches given */
function stateOf(batches: readonly SequencedBatch[]): RulesState {
  // A writer of none of the batches
  const r = new Replica({ schema: DRAWING, writer: '1DDDDDDDDDDDD' });
  for (const b of [SETUP, ...batches]) r.receive(b);
  return r.confirmed;
}

/** A client of writer A over a transport driven by hand, its replica holding the batches given */
function handClient(
  options: {
    readonly before?: readonly SequencedBatch[];
    readonly localBatches?: RecordingStore;
    /** The replica of writer A (a `Replica` when omitted) */
    readonly replica?: Replica;
  } & Partial<Pick<ConnectionOptions, 'adopted' | 'blocks'>> = {},
) {
  const replica = options.replica ?? new Replica({ schema: DRAWING, writer: A });
  for (const b of [SETUP, ...(options.before ?? [])]) replica.receive(b);
  const history = new UndoHistory(replica);
  const transport = new HandTransport();
  const timers: { task: () => void; ms: number }[] = [];
  const store = options.localBatches ?? new RecordingStore();
  const connection = new Connection({
    replica,
    transport,
    document: DOCUMENT,
    getCredential: () => 'token',
    localBatches: store,
    setTimer: (task, ms) => timers.push({ task, ms }),
    ...(options.adopted && { adopted: options.adopted }),
    ...(options.blocks && { blocks: options.blocks }),
  });
  connection.onReceived((r) => history.receive(r));
  connection.onWriterChange((change) => history.changeWriter(change));
  const settled: AdoptedSettlement[] = [];
  connection.onAdoptedSettled((s) => settled.push(s));
  const counts: number[] = [];
  connection.subscribeAdoptedWaitingCount((count) => counts.push(count));
  const refusals: Refusal[] = [];
  connection.onRefusal((r) => refusals.push(r));
  /** Runs the timers set so far */
  const runTimers = () => {
    for (const { task } of timers.splice(0)) task();
  };
  /** Opens a connection (connect it first, or let a timer connect it) and says welcome */
  const welcome = async (opened: number) => {
    await until(() => transport.opened >= opened);
    transport.listener?.onOpen();
    transport.tell({
      type: 'welcome',
      protocol: 'tsuzuri/1.0',
      serial: replica.confirmed.serial,
      snapshot: null,
      capabilities: [],
      limits: {},
      durable: true,
      readOnly: false,
    });
  };
  /**
   * Refuses a batch of the writer as of a writer in use, on the connection of now, then on the one
   * the client opens at once under the same writer id: the one it opens then names a new one, which
   * the replica takes once it caught up
   */
  const refuseWriterTwice = async (batchNumber: number) => {
    const refused = {
      type: 'refused',
      writer: A,
      batchNumber,
      retryable: false,
      reason: 'writerInUse',
    };
    const { opened } = transport;
    transport.tell(refused);
    expect(replica.writer).toBe(A);
    runTimers();
    await welcome(opened + 1);
    transport.tell(refused);
    expect(replica.writer).toBe(A);
    runTimers();
    await welcome(opened + 2);
  };
  return {
    refuseWriterTwice,
    replica,
    history,
    transport,
    timers,
    store,
    connection,
    settled,
    counts,
    refusals,
    runTimers,
    welcome,
  };
}

/** What a settlement says, in short */
const told = (s: AdoptedSettlement) =>
  [key(s), s.outcome, s.reason ?? null, s.skipReason ?? null].filter((x) => x !== null);

describe('the local store of a connection', () => {
  it('deletes the batches accepted at a serial the confirmed state passed, own and adopted', async () => {
    const adopted = waiting(C, 1, [figure(rid(C, 1), L1, 'W')]);
    const c = handClient({ adopted: [adopted] });
    await c.store.put(adopted);
    c.connection.connect();
    await c.welcome(1);
    expect(c.transport.hellos()[0]?.adopt).toEqual([C]);
    c.history.edit([figure(rid(A, 1), L1, 'V')]);
    c.connection.sendWaiting();
    expect(c.transport.batches()).toEqual([`${C}/1`, `${A}/1`]);
    await until(async () => (await c.store.list()).waiting.length === 2);
    // The confirmed state passes serial 3 (a snapshot it opened from holds the batches, as an
    // acceptance of an old serial tells): the acceptances are of serials it holds already
    c.transport.tell({
      type: 'batches',
      batches: [
        sequenced(B, 1, 2, [figure(rid(B, 1), L1, 'X')]),
        sequenced(B, 2, 3, [figure(rid(B, 2), L1, 'Y')]),
      ] as unknown as Value,
    });
    c.transport.tell({ type: 'accepted', writer: A, batchNumber: 1, serial: 2 });
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 3 });
    expect(c.replica.waiting).toEqual([]);
    expect(c.store.of({ writer: A, batchNumber: 1 })).toEqual([`put ${A}/1`, `delete ${A}/1`]);
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'accepted']]);
    // Nothing was applied here: the confirmed state held it
    expect(c.settled[0]?.applied).toBeUndefined();
    expect(c.connection.adoptedWaitingCount).toBe(0);
    expect(c.counts).toEqual([0]);
    await until(async () => (await c.store.list()).waiting.length === 0);
  });

  it('keeps the acceptances due across a reset, and settles their batches once the snapshot opened, own and adopted', async () => {
    const adopted = waiting(C, 1, [layer(C, 1, 'X')]);
    const { reference, blocks } = snapshotOf(
      stateOf([
        sequenced(B, 1, 2, [layer(B, 1, 'Y')]),
        sequenced(A, 1, 3, [layer(A, 1, 'W')]),
        { ...adopted, serial: 4 },
      ]),
      'snap',
    );
    const c = handClient({ adopted: [adopted], blocks });
    await c.store.put(adopted);
    c.connection.connect();
    await c.welcome(1);
    c.history.edit([layer(A, 1, 'W')]);
    c.connection.sendWaiting();
    expect(c.transport.batches()).toEqual([`${C}/1`, `${A}/1`]);
    // Accepted after a batch of another writer that has not come: they wait for their turn
    c.transport.tell({ type: 'accepted', writer: A, batchNumber: 1, serial: 3 });
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 4 });
    expect(c.connection.adoptedWaitingCount).toBe(1);
    // The sequencer no longer keeps that batch: it resets to a snapshot that holds all three
    c.transport.tell({ type: 'reset', snapshot: reference as unknown as Value });
    await until(() => c.connection.status === 'online');
    expect(c.replica.confirmed.serial).toBe(4);
    expect(c.replica.waiting).toEqual([]);
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'accepted']]);
    expect(c.settled[0]?.applied).toBeUndefined();
    expect(c.connection.adoptedWaitingCount).toBe(0);
    expect(c.counts).toEqual([0]);
    // Settled by the acceptances it had: nothing is sent again
    expect(c.transport.batches()).toEqual([`${C}/1`, `${A}/1`]);
    expect(c.store.of({ writer: A, batchNumber: 1 })).toEqual([`put ${A}/1`, `delete ${A}/1`]);
    expect(c.store.of(adopted)).toEqual([`put ${C}/1`, `delete ${C}/1`]);
  });

  it('deletes an own batch kept as accepted once a snapshot that holds it opened', async () => {
    const replica = new HoldingReplica({ schema: DRAWING, writer: A });
    const own = [layer(A, 1, 'W')];
    const { reference, blocks } = snapshotOf(stateOf([sequenced(A, 1, 2, own)]), 'snap');
    const c = handClient({ replica, blocks });
    c.connection.connect();
    await c.welcome(1);
    c.history.edit(own);
    c.connection.sendWaiting();
    // The replica holds: it keeps the batch as accepted, and the connection stops there
    replica.holding = true;
    c.transport.tell({ type: 'accepted', writer: A, batchNumber: 1, serial: 2 });
    expect(c.connection.stall).toEqual({ serial: 2, error: undefined });
    expect(replica.waiting).toHaveLength(1);
    replica.holding = false;
    // The snapshot takes the batch out of the waiting batches as the replica opens from it
    c.transport.tell({ type: 'reset', snapshot: reference as unknown as Value });
    await until(() => c.connection.status === 'online');
    expect(replica.confirmed.serial).toBe(2);
    expect(replica.waiting).toEqual([]);
    expect(c.connection.stall).toBeNull();
    expect(c.store.of({ writer: A, batchNumber: 1 })).toEqual([`put ${A}/1`, `delete ${A}/1`]);
    expect((await c.store.list()).waiting).toEqual([]);
  });

  it('settles a batch adopted that comes with the batches of the catch-up, and sends it not', async () => {
    const adopted = waiting(C, 1, [figure(rid(C, 1), L1, 'W')]);
    const c = handClient({ adopted: [adopted] });
    await c.store.put(adopted);
    c.connection.connect();
    await until(() => c.transport.opened === 1);
    c.transport.listener?.onOpen();
    // The instance before sent it, and closed before its acceptance came
    c.transport.tell({
      type: 'welcome',
      protocol: 'tsuzuri/1.0',
      serial: 2,
      snapshot: null,
      capabilities: [],
      limits: {},
      durable: true,
      readOnly: false,
    });
    c.transport.tell({
      type: 'batches',
      batches: [{ ...adopted, serial: 2 }] as unknown as Value,
    });
    expect(c.connection.status).toBe('online');
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'accepted']]);
    expect(c.settled[0]?.applied?.operations.map((o) => o.status)).toEqual(['applied']);
    expect(c.transport.batches()).toEqual([]);
    expect(c.connection.adoptedWaitingCount).toBe(0);
    expect(c.counts).toEqual([0]);
    expect(c.store.of(adopted)).toEqual([`put ${C}/1`, `delete ${C}/1`]);
    expect(c.replica.confirmed.getRecord(rid(C, 1))).toBeDefined();
  });

  it('keeps a batch adopted that a batch of the catch-up of another digest names', async () => {
    const adopted = waiting(C, 1, [figure(rid(C, 1), L1, 'W')]);
    const c = handClient({ adopted: [adopted] });
    c.connection.connect();
    await until(() => c.transport.opened === 1);
    c.transport.listener?.onOpen();
    c.transport.tell({
      type: 'welcome',
      protocol: 'tsuzuri/1.0',
      serial: 2,
      snapshot: null,
      capabilities: [],
      limits: {},
      durable: true,
      readOnly: false,
    });
    c.transport.tell({
      type: 'batches',
      batches: [sequenced(C, 1, 2, [figure(rid(C, 1), L1, 'Z')])] as unknown as Value,
    });
    expect(c.settled).toEqual([]);
    expect(c.connection.adoptedWaitingCount).toBe(1);
    expect(c.transport.batches()).toEqual([`${C}/1`]);
  });

  it('puts a batch accepted and skipped whole as failed, never deleted first, own and adopted', async () => {
    // The adopted batch writes a record no one made: it is skipped whole once accepted
    const adopted = waiting(C, 1, [{ type: 'set', id: rid(C, 9), field: 'p.n', value: 1 }]);
    const c = handClient({ adopted: [adopted] });
    c.connection.connect();
    await c.welcome(1);
    const id = rid(A, 1);
    c.history.edit([figure(id, L1, 'V')]);
    c.history.edit([{ type: 'set', id, field: 'p.n', value: 2 }]);
    c.connection.sendWaiting();
    // The first is refused for good: the second, sent already, writes a record not made
    c.transport.tell({
      type: 'refused',
      writer: A,
      batchNumber: 1,
      retryable: false,
      reason: 'invalid',
    });
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 2 });
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'failed', 'missing']]);
    expect(c.store.of(adopted)).toEqual([`putFailed ${C}/1 missing`]);
    expect(c.connection.adoptedWaitingCount).toBe(0);
    // The replica throws at the batch due after the acceptance: the connection stops there, before
    // the end of the batches due
    const receive = c.replica.receive.bind(c.replica);
    c.replica.receive = (b) => {
      if (b.serial === 4) throw new TsuzuriError('invalidInput', 'not taken');
      return receive(b);
    };
    c.transport.tell({
      type: 'batches',
      batches: [sequenced(B, 5, 4, [figure(rid(B, 5), L1, 'X')])] as unknown as Value,
    });
    expect(() =>
      c.transport.tell({ type: 'accepted', writer: A, batchNumber: 2, serial: 3 }),
    ).toThrow(TsuzuriError);
    expect(c.connection.stall?.serial).toBe(4);
    expect(c.replica.failed.map((f) => [f.batch.batchNumber, f.reason])).toEqual([
      [1, 'invalid'],
      [2, 'missing'],
    ]);
    // Put as failed in place of its row as soon as it was skipped, never deleted
    expect(c.store.of({ writer: A, batchNumber: 2 })).toEqual([
      `put ${A}/2`,
      `putFailed ${A}/2 missing`,
    ]);
    const contents = await c.store.list();
    expect(contents.waiting).toEqual([]);
    expect(contents.failed.map((f) => [key(f.batch), f.reason])).toEqual([
      [`${A}/1`, 'invalid'],
      [`${A}/2`, 'missing'],
      [`${C}/1`, 'missing'],
    ]);
  });

  it('keeps with a batch the rules of the sequencer refused the reason they would skip it for', async () => {
    const idb = new FakeIndexedDB();
    const indexed = await openIndexedDBLocalBatchStore({ name: 'doc', indexedDB: idb.factory });
    for (const store of [new RecordingStore(), indexed]) {
      const c = handClient({ localBatches: store as RecordingStore });
      c.connection.connect();
      await c.welcome(1);
      const id = rid(A, 1);
      c.history.edit([figure(id, L1, 'V')]);
      c.history.edit([{ type: 'set', id, field: 'p.n', value: 2 }]);
      c.connection.sendWaiting();
      // The creation is refused for good; the write of the record it made is skipped by the rules
      c.transport.tell({
        type: 'refused',
        writer: A,
        batchNumber: 1,
        retryable: false,
        reason: 'limit',
      });
      c.transport.tell({
        type: 'refused',
        writer: A,
        batchNumber: 2,
        retryable: false,
        reason: 'rules',
        skipped: { reason: 'missing', operation: 0 },
      });
      expect(c.refusals.map((r) => [r.reason, r.skipReason])).toEqual([
        ['limit', undefined],
        ['rules', 'missing'],
      ]);
      expect(c.replica.failed.map((f) => [f.reason, f.skipReason])).toEqual([
        ['limit', undefined],
        ['rules', 'missing'],
      ]);
      await until(async () => (await store.list()).failed.length === 2);
      const failed = (await store.list()).failed;
      expect(failed.map((f) => [key(f.batch), f.reason, f.skipReason])).toEqual([
        [`${A}/1`, 'limit', undefined],
        [`${A}/2`, 'rules', 'missing'],
      ]);
      expect(failed[0] && 'skipReason' in failed[0]).toBe(false);
    }
  });

  it('deletes a batch an undo dropped before it was sent, before it puts the failed ones', async () => {
    const c = handClient();
    c.history.edit([figure(rid(A, 1), L1, 'V')]);
    c.history.edit([figure(rid(A, 2), L1, 'W')]);
    c.connection.sendWaiting();
    // Not connected: the second is not sent, and the undo drops it
    c.replica.refuse(1, false, 'invalid');
    expect(c.history.undo()).toBeTruthy();
    expect(c.replica.waiting).toEqual([]);
    c.connection.sendWaiting();
    expect(c.store.calls).toEqual([
      `put ${A}/1`,
      `put ${A}/2`,
      `delete ${A}/2`,
      `putFailed ${A}/1 invalid`,
    ]);
    const contents = await c.store.list();
    expect(contents.waiting).toEqual([]);
    expect(contents.failed.map((f) => key(f.batch))).toEqual([`${A}/1`]);
  });

  it('keeps the batches of an undo and a redo, and the batch an undo dropped is never sent', async () => {
    const server = sequencer();
    const store = new RecordingStore();
    const a = connected(server, A, { localBatches: store });
    await settle(server, a);
    const id = rid(A, 1);
    a.history.edit([figure(id, L1, 'V', { 'p.name': 'first' })]);
    await settle(server, a);
    server.dropAll();
    a.connection.close();
    // Offline, the product sends after each write: a write the undo drops, then the undo of the
    // figure, which its redo drops, and the undo again
    const write = (f: () => unknown) => {
      f();
      a.connection.sendWaiting();
    };
    write(() => a.history.edit([{ type: 'set', id, field: 'p.name', value: 'dropped' }]));
    write(() => a.history.undo());
    write(() => a.history.undo());
    write(() => a.history.redo());
    write(() => a.history.undo());
    const left = (await store.list()).waiting;
    expect(left.map((b) => b.batchNumber)).toEqual([4]);
    expect(left[0]?.operations.map((op) => op.type)).toEqual(['delete']);
    expect(store.calls.slice(-5)).toEqual([
      `put ${A}/2`,
      `delete ${A}/2`,
      `put ${A}/3`,
      `delete ${A}/3`,
      `put ${A}/4`,
    ]);
    // The next instance adopts what the store holds: the figure is undone, the write never sent
    const b = connected(server, B, { localBatches: store, adopted: left });
    await settle(server, b);
    await until(() => b.connection.adoptedWaitingCount === 0);
    expect(server.hub.log.filter((x) => x.writer === A).map((x) => x.batchNumber)).toEqual([1, 4]);
    expect(b.replica.confirmed.getRecord(id)?.fields.get('p.name')).toBe('first');
    expect(b.replica.confirmed.getRecord(id)?.deleted).toBe(true);
    await until(async () => (await store.list()).waiting.length === 0);
  });
});

describe('a local store that takes a batch that has its serial', () => {
  const accepting = (replica: Replica) => {
    const store = new AcceptingStore();
    store.confirmed = () => replica.confirmed.serial;
    return store;
  };

  it('is given what applying it did, own and adopted, once the confirmed state reached its serial', async () => {
    const adopted = waiting(C, 1, [
      { type: 'set', id: L1, field: 'name', value: 'C' },
      { type: 'set', id: L1, field: 'name', value: 'C' },
    ]);
    const replica = new Replica({ schema: DRAWING, writer: A });
    const store = accepting(replica);
    const c = handClient({ replica, localBatches: store, adopted: [adopted] });
    c.connection.connect();
    await c.welcome(1);
    c.history.edit([layer(A, 1, 'W')]);
    c.connection.sendWaiting();
    c.transport.tell({ type: 'accepted', writer: A, batchNumber: 1, serial: 2 });
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 3 });
    expect(store.accepted).toEqual([
      [`${A}/1`, 2, ['applied']],
      [`${C}/1`, 3, ['applied', 'unchanged']],
    ]);
    expect(store.serials).toEqual([2, 3]);
    expect(store.calls.filter((x) => x.startsWith('delete'))).toEqual([]);
  });

  it('is given no result of one a snapshot holds, own and adopted, with its serial', async () => {
    const adopted = waiting(C, 1, [layer(C, 1, 'X')]);
    const { reference, blocks } = snapshotOf(
      stateOf([
        sequenced(B, 1, 2, [layer(B, 1, 'Y')]),
        sequenced(A, 1, 3, [layer(A, 1, 'W')]),
        { ...adopted, serial: 4 },
        sequenced(B, 2, 5, [layer(B, 2, 'Z')]),
      ]),
      'snap',
    );
    const replica = new Replica({ schema: DRAWING, writer: A });
    const store = accepting(replica);
    const c = handClient({ replica, localBatches: store, adopted: [adopted], blocks });
    c.connection.connect();
    await c.welcome(1);
    c.history.edit([layer(A, 1, 'W')]);
    c.connection.sendWaiting();
    c.transport.tell({ type: 'accepted', writer: A, batchNumber: 1, serial: 3 });
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 4 });
    expect(store.accepted).toEqual([]);
    c.transport.tell({ type: 'reset', snapshot: reference as unknown as Value });
    await until(() => c.connection.status === 'online');
    expect(store.accepted).toEqual([
      [`${A}/1`, 3, null],
      [`${C}/1`, 4, null],
    ]);
    expect(store.serials).toEqual([5, 5]);
  });

  it('is given the serial of an own batch the replica kept as accepted, which a snapshot holds', async () => {
    const replica = new HoldingReplica({ schema: DRAWING, writer: A });
    const own = [layer(A, 1, 'W')];
    const { reference, blocks } = snapshotOf(
      stateOf([sequenced(A, 1, 2, own), sequenced(B, 1, 3, [layer(B, 1, 'X')])]),
      'snap',
    );
    const store = accepting(replica);
    const c = handClient({ replica, localBatches: store, blocks });
    c.connection.connect();
    await c.welcome(1);
    c.history.edit(own);
    c.connection.sendWaiting();
    replica.holding = true;
    c.transport.tell({ type: 'accepted', writer: A, batchNumber: 1, serial: 2 });
    expect(replica.acceptedSerialOf(A, 1)).toBe(2);
    replica.holding = false;
    c.transport.tell({ type: 'reset', snapshot: reference as unknown as Value });
    await until(() => c.connection.status === 'online');
    expect(store.accepted).toEqual([[`${A}/1`, 2, null]]);
    expect(store.of({ writer: A, batchNumber: 1 })).toEqual([`put ${A}/1`, `accept ${A}/1`]);
  });

  it('is told to delete one never sent, and one the sequencer took as it closes with schema', async () => {
    const replica = new HoldingReplica({ schema: DRAWING, writer: A });
    const store = accepting(replica);
    const adopted = waiting(C, 1, [layer(C, 1, 'X')]);
    const c = handClient({ replica, localBatches: store, adopted: [adopted] });
    c.connection.connect();
    await c.welcome(1);
    c.history.edit([layer(A, 1, 'W')]);
    c.connection.sendWaiting();
    replica.holding = true;
    c.transport.tell({ type: 'accepted', writer: A, batchNumber: 1, serial: 2 });
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 3 });
    c.transport.tell({ type: 'closing', reason: 'schema', retryable: false });
    expect(store.accepted).toEqual([]);
    expect(store.of({ writer: A, batchNumber: 1 })).toEqual([`put ${A}/1`, `delete ${A}/1`]);
    expect(store.of(adopted)).toEqual([`delete ${C}/1`]);
    // An undo that drops the batch before it is sent
    const other = new Replica({ schema: DRAWING, writer: A });
    const kept = accepting(other);
    const d = handClient({ replica: other, localBatches: kept });
    d.history.edit([layer(A, 1, 'W')]);
    d.connection.sendWaiting();
    d.history.undo();
    d.connection.sendWaiting();
    expect(kept.of({ writer: A, batchNumber: 1 })).toEqual([`put ${A}/1`, `delete ${A}/1`]);
  });
});

describe('a writer change of a connection with a local store', () => {
  it('gives a store that takes it the change in one call, the batches kept as failed before put first', async () => {
    const store = new ChangingStore();
    const c = handClient({ localBatches: store });
    c.connection.connect();
    await c.welcome(1);
    const id = rid(A, 1);
    c.history.edit([figure(rid(A, 9), L1, 'Z')]);
    c.history.edit([figure(id, L1, 'V')]);
    c.history.edit([{ type: 'set', id, field: 'p.n', value: 2 }]);
    c.connection.sendWaiting();
    // Kept for the writer, not put in the store yet
    c.replica.refuse(1, false, 'invalid');
    await c.refuseWriterTwice(2);
    const writer = c.replica.writer;
    expect(writer).not.toBe(A);
    expect(store.calls).toEqual([
      `put ${A}/1`,
      `put ${A}/2`,
      `put ${A}/3`,
      `putFailed ${A}/1 invalid`,
      `changeWriter ${writer}`,
    ]);
    expect(store.changes).toEqual([
      {
        writer,
        deleted: [`${A}/2`, `${A}/3`],
        put: [`${writer}/1`, `${writer}/2`],
        remadeFrom: [`${A}/2`, `${A}/3`],
        failed: [],
        recordIds: new Map([[id, rid(writer, 1)]]),
      },
    ]);
    const contents = await store.list();
    expect(contents.waiting.map(key)).toEqual([`${writer}/1`, `${writer}/2`]);
    expect(contents.failed.map((f) => key(f.batch))).toEqual([`${A}/1`]);
    // Nothing is put again
    c.connection.sendWaiting();
    expect(store.calls).toHaveLength(5);
  });

  it('keeps as failed a batch accepted and skipped whole when the writer changes next (both stores)', async () => {
    for (const store of [new RecordingStore(), new ChangingStore()]) {
      const c = handClient({ localBatches: store });
      c.connection.connect();
      await c.welcome(1);
      const id = rid(A, 1);
      c.history.edit([figure(id, L1, 'V')]);
      c.history.edit([{ type: 'set', id, field: 'p.n', value: 2 }]);
      c.history.edit([figure(rid(A, 2), L1, 'W')]);
      c.connection.sendWaiting();
      c.transport.tell({
        type: 'refused',
        writer: A,
        batchNumber: 1,
        retryable: false,
        reason: 'invalid',
      });
      c.transport.tell({ type: 'accepted', writer: A, batchNumber: 2, serial: 2 });
      await c.refuseWriterTwice(3);
      const writer = c.replica.writer;
      expect(writer).not.toBe(A);
      expect(store.of({ writer: A, batchNumber: 2 })).toEqual([
        `put ${A}/2`,
        `putFailed ${A}/2 missing`,
      ]);
      const contents = await store.list();
      expect(contents.waiting.map(key)).toEqual([`${writer}/1`]);
      expect(contents.failed.map((f) => [key(f.batch), f.reason])).toEqual([
        [`${A}/1`, 'invalid'],
        [`${A}/2`, 'missing'],
      ]);
    }
  });

  it('neither deletes nor puts again a batch of the writer before accepted that waits for its serial (both stores)', async () => {
    for (const store of [new RecordingStore(), new ChangingStore()]) {
      const replica = new HoldingReplica({ schema: DRAWING, writer: A });
      const c = handClient({ replica, localBatches: store });
      c.connection.connect();
      await c.welcome(1);
      c.history.edit([layer(A, 1, 'W')]);
      c.history.edit([layer(A, 2, 'X')]);
      c.connection.sendWaiting();
      // Kept as accepted: it waits for its serial, under the writer before
      replica.holding = true;
      c.transport.tell({ type: 'accepted', writer: A, batchNumber: 1, serial: 2 });
      await c.refuseWriterTwice(2);
      const writer = replica.writer;
      expect(writer).not.toBe(A);
      expect(replica.waiting.map(key)).toEqual([`${A}/1`, `${writer}/1`]);
      expect(store.of({ writer: A, batchNumber: 1 })).toEqual([`put ${A}/1`]);
      if (store instanceof ChangingStore) {
        expect(store.changes.map((x) => [x.deleted, x.put])).toEqual([
          [[`${A}/2`], [`${writer}/1`]],
        ]);
      }
      const contents = await store.list();
      expect(contents.waiting.map(key).sort()).toEqual([`${A}/1`, `${writer}/1`].sort());
      expect(contents.failed).toEqual([]);
    }
  });

  it('is written in one transaction by the store in IndexedDB', async () => {
    const idb = new FakeIndexedDB();
    const store = await openIndexedDBLocalBatchStore({ name: 'doc', indexedDB: idb.factory });
    const old = (n: number) => waiting(A, n, [figure(rid(A, n), L1, 'V')]);
    const after = waiting(B, 1, [figure(rid(B, 1), L1, 'V')]);
    await store.put(old(1));
    await store.put(old(2));
    await store.put(old(3));
    await store.changeWriter?.(
      B,
      [{ writer: A, batchNumber: 2 }],
      [after],
      [{ writer: A, batchNumber: 2 }],
      [{ batch: old(3), reason: 'parentMissing' }],
      new Map([[rid(A, 2), rid(B, 1)]]),
    );
    const contents = await store.list();
    expect(contents.waiting.map(key)).toEqual([`${A}/1`, `${B}/1`]);
    expect(contents.failed).toEqual([{ batch: old(3), reason: 'parentMissing' }]);
  });
});

describe('a replica closed with schema', () => {
  /** A client with two waiting batches, and one adopted, connected */
  async function withWaiting() {
    const adopted = waiting(C, 1, [figure(rid(C, 1), L1, 'W')]);
    const c = handClient({ adopted: [adopted] });
    c.connection.connect();
    await c.welcome(1);
    c.history.edit([figure(rid(A, 1), L1, 'V')]);
    c.history.edit([figure(rid(A, 2), L1, 'W')]);
    c.connection.sendWaiting();
    return c;
  }

  async function expectClosed(c: Awaited<ReturnType<typeof withWaiting>>) {
    expect(c.replica.waiting).toEqual([]);
    expect(c.replica.failed.map((f) => [f.batch.batchNumber, f.reason])).toEqual([
      [1, 'schema'],
      [2, 'schema'],
    ]);
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'failed', 'schema']]);
    expect(c.connection.adoptedWaitingCount).toBe(0);
    expect(c.counts).toEqual([0]);
    const contents = await c.store.list();
    expect(contents.waiting).toEqual([]);
    expect(contents.failed.map((f) => [key(f.batch), f.reason])).toEqual([
      [`${A}/1`, 'schema'],
      [`${A}/2`, 'schema'],
      [`${C}/1`, 'schema'],
    ]);
    // It writes no more batches
    let thrown: unknown;
    try {
      c.history.edit([figure(rid(A, 3), L1, 'X')]);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(TsuzuriError);
    expect((thrown as TsuzuriError).code).toBe('schema');
  }

  it('by the sequencer keeps every waiting batch as failed, those adopted too', async () => {
    const c = await withWaiting();
    c.transport.tell({ type: 'closing', reason: 'schema', retryable: false });
    expect(c.connection.status).toBe('closed');
    await expectClosed(c);
  });

  it('leaves out the batches that have their serial: they leave the store, and one adopted settles as accepted', async () => {
    const adopted = [1, 2, 3].map((n) => waiting(C, n, [figure(rid(C, n), L1, `X${n}`)]));
    const c = handClient({ adopted });
    c.connection.connect();
    await c.welcome(1);
    for (const n of [1, 2, 3]) c.history.edit([figure(rid(A, n), L1, `V${n}`)]);
    c.connection.sendWaiting();
    const own = c.replica.waiting;
    // Serial 2 has not come: what has a serial after it, acceptances and batches, waits for it
    c.transport.tell({ type: 'accepted', writer: A, batchNumber: 1, serial: 3 });
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 4 });
    c.transport.tell({
      type: 'batches',
      batches: [
        { ...adopted[1], serial: 5 },
        { ...own[1], serial: 6 },
      ] as unknown as Value,
    });
    c.transport.tell({ type: 'closing', reason: 'schema', retryable: false });
    expect(c.connection.status).toBe('closed');
    expect(c.replica.waiting).toEqual([]);
    expect(c.replica.failed.map((f) => [key(f.batch), f.reason])).toEqual([[`${A}/3`, 'schema']]);
    expect(c.settled.map(told)).toEqual([
      [`${C}/1`, 'accepted'],
      [`${C}/2`, 'accepted'],
      [`${C}/3`, 'failed', 'schema'],
    ]);
    expect(c.settled[0]?.applied).toBeUndefined();
    expect(c.connection.adoptedWaitingCount).toBe(0);
    expect(c.store.of({ writer: A, batchNumber: 1 })).toEqual([`put ${A}/1`, `delete ${A}/1`]);
    expect(c.store.of({ writer: A, batchNumber: 2 })).toEqual([`put ${A}/2`, `delete ${A}/2`]);
    expect(c.store.of({ writer: C, batchNumber: 2 })).toEqual([`delete ${C}/2`]);
    const contents = await c.store.list();
    expect(contents.waiting).toEqual([]);
    expect(contents.failed.map((f) => [key(f.batch), f.reason])).toEqual([
      [`${A}/3`, 'schema'],
      [`${C}/3`, 'schema'],
    ]);
  });

  it('leaves out an own batch the replica kept as accepted: it leaves the store', async () => {
    const replica = new HoldingReplica({ schema: DRAWING, writer: A });
    const c = handClient({ replica });
    c.connection.connect();
    await c.welcome(1);
    c.history.edit([figure(rid(A, 1), L1, 'V')]);
    c.history.edit([figure(rid(A, 2), L1, 'W')]);
    c.connection.sendWaiting();
    replica.holding = true;
    c.transport.tell({ type: 'accepted', writer: A, batchNumber: 1, serial: 2 });
    expect(c.connection.stall?.serial).toBe(2);
    // Closed by the replica alone, with no acceptance due the connection would read
    const kept = replica.close('schema');
    expect(kept.map((f) => key(f.batch))).toEqual([`${A}/2`]);
    expect(replica.waiting).toEqual([]);
    expect(replica.failed.map((f) => [key(f.batch), f.reason])).toEqual([[`${A}/2`, 'schema']]);
    c.connection.sendWaiting();
    expect(c.store.calls).toEqual([
      `put ${A}/1`,
      `put ${A}/2`,
      `delete ${A}/1`,
      `putFailed ${A}/2 schema`,
    ]);
  });

  it('by a batch that moves the document to another major version does so too', async () => {
    const c = await withWaiting();
    const migrate = sequenced(S, 2, 2, [
      { type: 'migrate', snapshot: 'v2', schema: { name: DRAWING.name, version: '2.0' } },
    ]);
    expect(() =>
      c.transport.tell({ type: 'batches', batches: [migrate] as unknown as Value }),
    ).toThrow(TsuzuriError);
    expect(c.connection.stall?.serial).toBe(2);
    await expectClosed(c);
  });
});

describe('a batch adopted from an instance that closed', () => {
  /** A layer B made and deleted, and a figure of B in the first layer */
  const L2 = rid(B, 1);
  const F = rid(B, 2);
  const BEFORE = [
    sequenced(B, 1, 2, [
      { type: 'create', id: L2, kind: 'layer', place: { parent: null, key: 'W' } },
      figure(F, L1, 'V'),
    ]),
    sequenced(B, 2, 3, [{ type: 'delete', id: L2 }]),
  ];

  it('settles as accepted when every operation applied, was unchanged or tombstoned, and as partial otherwise', async () => {
    const tombstoned = waiting(C, 1, [figure(rid(C, 1), L2, 'V')]);
    const partial = waiting(C, 2, [
      { type: 'set', id: F, field: 'p.n', value: 1 },
      { type: 'place', id: F, parent: L2, key: 'V' },
    ]);
    const c = handClient({ before: BEFORE, adopted: [tombstoned, partial] });
    c.connection.connect();
    await c.welcome(1);
    expect(c.connection.adoptedWaitingCount).toBe(2);
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 4 });
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 2, serial: 5 });
    expect(c.settled.map(told)).toEqual([
      [`${C}/1`, 'accepted'],
      [`${C}/2`, 'partial'],
    ]);
    expect(c.settled[0]?.applied?.operations.map((o) => o.status)).toEqual(['tombstoned']);
    expect(c.settled[1]?.applied?.operations.map((o) => o.status)).toEqual(['applied', 'notLive']);
    expect(c.counts).toEqual([1, 0]);
    expect(c.connection.adoptedWaitingCount).toBe(0);
    expect(c.store.calls).toEqual([`delete ${C}/1`, `delete ${C}/2`]);
  });

  it('refused for good is put as failed, with the reason of the rules it would be skipped for', async () => {
    const one = waiting(C, 1, [figure(rid(C, 1), L1, 'V')]);
    const two = waiting(C, 2, [{ type: 'set', id: rid(C, 1), field: 'p.n', value: 1 }]);
    const c = handClient({ adopted: [one, two] });
    c.connection.connect();
    await c.welcome(1);
    c.transport.tell({
      type: 'refused',
      writer: C,
      batchNumber: 1,
      retryable: false,
      reason: 'readOnly',
    });
    c.transport.tell({
      type: 'refused',
      writer: C,
      batchNumber: 2,
      retryable: false,
      reason: 'rules',
      skipped: { reason: 'missing', operation: 0 },
    });
    expect(c.refusals.map((r) => r.skipReason)).toEqual([undefined, 'missing']);
    expect(c.settled.map(told)).toEqual([
      [`${C}/1`, 'failed', 'readOnly'],
      [`${C}/2`, 'failed', 'rules', 'missing'],
    ]);
    expect(c.counts).toEqual([1, 0]);
    const contents = await c.store.list();
    expect(contents.failed).toEqual([
      { batch: one, reason: 'readOnly' },
      { batch: two, reason: 'rules', skipReason: 'missing' },
    ]);
  });

  it('refused to send again is sent again after a while, its blocks put again when missing', async () => {
    const attach = waiting(C, 1, [
      { type: 'attach', block: 'blk', kind: 'figure', writer: C, first: 1, count: 1 } as Operation,
    ]);
    const added: string[] = [];
    const content = new Uint8Array([1]);
    const c = handClient({
      adopted: [attach],
      blocks: {
        getRows: () => undefined,
        has: () => true,
        load: async () => {},
        getContent: (name) => (name === 'blk' ? content : undefined),
        add: (name) => {
          added.push(name);
        },
      },
    });
    c.connection.connect();
    await c.welcome(1);
    expect(c.transport.batches()).toEqual([`${C}/1`]);
    c.transport.tell({
      type: 'refused',
      writer: C,
      batchNumber: 1,
      retryable: true,
      reason: 'blockMissing',
    });
    expect(added).toEqual(['blk']);
    expect(c.transport.batches()).toEqual([`${C}/1`]);
    expect(c.timers.map((t) => t.ms)).toEqual([1000]);
    c.runTimers();
    expect(c.transport.batches()).toEqual([`${C}/1`, `${C}/1`]);
    expect(c.settled).toEqual([]);
    expect(c.connection.adoptedWaitingCount).toBe(1);
  });

  it('dropped by the product is not sent, the store is told, and it settles as dropped', async () => {
    const store = new ChangingStore();
    const one = waiting(C, 1, [figure(rid(C, 1), L1, 'V')]);
    const two = waiting(C, 2, [figure(rid(C, 2), L1, 'W')]);
    const c = handClient({ localBatches: store, adopted: [one, two] });
    expect(c.connection.dropAdopted(C, 1)).toBe(true);
    expect(c.connection.dropAdopted(C, 1)).toBe(false);
    expect(store.calls).toEqual([`putDropped ${C}/1`]);
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'dropped']]);
    expect(c.counts).toEqual([1]);
    c.connection.connect();
    await c.welcome(1);
    expect(c.transport.batches()).toEqual([`${C}/2`]);
    // Sent, its answer not come: the sequencer may take it
    expect(c.connection.dropAdopted(C, 2)).toBe(false);
    c.transport.tell({
      type: 'refused',
      writer: C,
      batchNumber: 2,
      retryable: true,
      reason: 'busy',
    });
    expect(c.connection.dropAdopted(C, 2)).toBe(true);
    expect(c.connection.adoptedWaitingCount).toBe(0);
    expect(c.counts).toEqual([1, 0]);
    // A store without it keeps the batch waiting
    const plain = new RecordingStore();
    await plain.put(one);
    const d = handClient({ localBatches: plain, adopted: [one] });
    expect(d.connection.dropAdopted(C, 1)).toBe(true);
    expect((await plain.list()).waiting).toEqual([one]);
  });

  it('sent on a connection that ended before its answer came may be dropped, and is not sent again', async () => {
    const store = new ChangingStore();
    const one = waiting(C, 1, [figure(rid(C, 1), L1, 'V')]);
    const two = waiting(C, 2, [figure(rid(C, 2), L1, 'W')]);
    const c = handClient({ localBatches: store, adopted: [one, two] });
    c.connection.connect();
    await c.welcome(1);
    expect(c.transport.batches()).toEqual([`${C}/1`, `${C}/2`]);
    expect(c.connection.dropAdopted(C, 1)).toBe(false);
    c.connection.close();
    expect(c.connection.dropAdopted(C, 1)).toBe(true);
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'dropped']]);
    c.connection.connect();
    await c.welcome(2);
    // The one not dropped is sent again
    expect(c.transport.batches()).toEqual([`${C}/1`, `${C}/2`, `${C}/2`]);
  });

  it('sent on a connection another was opened over is sent again on that one', async () => {
    const one = waiting(C, 1, [figure(rid(C, 1), L1, 'V')]);
    const c = handClient({ localBatches: new ChangingStore(), adopted: [one] });
    c.connection.connect();
    await c.welcome(1);
    expect(c.transport.batches()).toEqual([`${C}/1`]);
    c.connection.connect();
    await c.welcome(2);
    expect(c.transport.batches()).toEqual([`${C}/1`, `${C}/1`]);
  });

  it('dropped before connecting stays dropped though the sequencer took it: the connection knows only what it sent', async () => {
    const store = new ChangingStore();
    const one = waiting(C, 1, [figure(rid(C, 1), L1, 'V')]);
    const c = handClient({ localBatches: store, adopted: [one] });
    expect(c.connection.dropAdopted(C, 1)).toBe(true);
    c.connection.connect();
    await until(() => c.transport.opened === 1);
    c.transport.listener?.onOpen();
    // The instance before sent it, and closed before its acceptance came
    c.transport.tell({
      type: 'welcome',
      protocol: 'tsuzuri/1.0',
      serial: 2,
      snapshot: null,
      capabilities: [],
      limits: {},
      durable: true,
      readOnly: false,
    });
    c.transport.tell({ type: 'batches', batches: [{ ...one, serial: 2 }] as unknown as Value });
    expect(c.connection.status).toBe('online');
    // Applied as a batch of another writer, settled once, and the store not mended
    expect(c.replica.confirmed.getRecord(rid(C, 1))).toBeDefined();
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'dropped']]);
    expect(store.calls).toEqual([`putDropped ${C}/1`]);
    expect(c.transport.batches()).toEqual([]);
  });

  it('of a writer in use connects again, and is kept for the next instance after three refusals in a row', async () => {
    const one = waiting(C, 1, [figure(rid(C, 1), L1, 'V')]);
    const two = waiting(C, 2, [figure(rid(C, 2), L1, 'W')]);
    const c = handClient({ adopted: [one, two] });
    await c.store.put(one);
    await c.store.put(two);
    const inUse = (batchNumber: number) =>
      c.transport.tell({
        type: 'refused',
        writer: C,
        batchNumber,
        retryable: false,
        reason: 'writerInUse',
      });
    c.connection.connect();
    await c.welcome(1);
    expect(c.transport.batches()).toEqual([`${C}/1`, `${C}/2`]);
    inUse(1);
    // The connection ended, and opens again after the wait of a connection that ended
    expect(c.connection.status).toBe('offline');
    expect(c.timers).toHaveLength(1);
    expect(c.timers[0]?.ms).toBeGreaterThanOrEqual(1000);
    c.runTimers();
    await c.welcome(2);
    expect(c.transport.hellos()[1]?.adopt).toEqual([C]);
    // One of its batches accepted: the refusals in a row count from none again
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 2 });
    inUse(2);
    c.runTimers();
    await c.welcome(3);
    inUse(2);
    c.runTimers();
    await c.welcome(4);
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'accepted']]);
    inUse(2);
    // The third in a row: kept, and the connection goes on
    expect(c.settled.map(told)).toEqual([
      [`${C}/1`, 'accepted'],
      [`${C}/2`, 'kept'],
    ]);
    expect(c.connection.status).toBe('online');
    expect(c.connection.adoptedWaitingCount).toBe(0);
    expect(c.counts).toEqual([1, 0]);
    // It stays waiting in the store, and the next hello does not name its writer
    expect((await c.store.list()).waiting).toEqual([two]);
    expect(c.store.of(two)).toEqual([`put ${C}/2`]);
    c.connection.close();
    c.connection.connect();
    await c.welcome(5);
    expect(c.transport.hellos()).toHaveLength(5);
    expect(c.transport.hellos()[4]?.adopt).toBeUndefined();
    expect(c.transport.batches().filter((b) => b === `${C}/2`)).toHaveLength(4);
  });
});

/** A message as a replica sends it */
const frame = (m: Record<string, Value>) =>
  encodeCanonicalValue(compactMessage(m as ValueObject, new WriterTable()));

/**
 * A connection the sequencer still holds of a user, driven by hand, that said hello: a connection
 * before, of an instance that closed. What the sequencer sends it is dropped
 */
function connectionBefore(server: MessageSequencer, user: string, writer: string) {
  server.socketOf(user)('ws://sequencer', []);
  const conn = [...server.connections].at(-1);
  if (!conn) throw new Error('no connection');
  conn.send = () => {};
  conn.receive(
    frame({
      type: 'hello',
      protocol: 'tsuzuri/1.0',
      document: DOCUMENT,
      writer,
      seen: server.hub.log.length,
      capabilities: ['presence'],
    }),
  );
  return conn;
}

describe('an acceptance whose batch attaches a block', () => {
  const ROWS: Record<string, Value>[] = [{ 'p.i': 0 }, { 'p.i': 1 }];

  /** A store of blocks that holds the blocks given, and fetches the others once let go */
  class HeldBlocks implements BlockStore {
    readonly held = new Set<string>();
    readonly fetches: string[][] = [];
    /** The fetches to fail, from the next one */
    failing = 0;
    /** Whether the rows of the blocks it holds cannot be read (it tells it holds them) */
    unreadable = false;
    readonly #waiting: (() => void)[] = [];

    getRows(name: string) {
      return this.held.has(name) && !this.unreadable ? blockRowsOf(ROWS) : undefined;
    }

    has(name: string): boolean {
      return this.held.has(name);
    }

    load(names: readonly string[]): Promise<void> {
      this.fetches.push([...names]);
      if (this.failing > 0) {
        this.failing--;
        return Promise.reject(new Error('not fetched'));
      }
      return new Promise((resolve) =>
        this.#waiting.push(() => {
          for (const name of names) this.held.add(name);
          resolve();
        }),
      );
    }

    /** Lets the fetches go */
    release(): void {
      for (const go of this.#waiting.splice(0)) go();
    }
  }

  /** An import of a writer: the rows of the block, in the first layer */
  const attach = (writer: string): Operation => ({
    type: 'attach',
    block: 'blk',
    kind: 'figure',
    writer,
    first: 1,
    count: ROWS.length,
    parent: L1,
    key: 'W',
  });

  /** A client of writer A whose replica reads the blocks given, connected */
  async function withBlocks(blocks: HeldBlocks, adopted: readonly Batch[] = []) {
    const replica = new Replica({ schema: DRAWING, writer: A, blocks });
    const c = handClient({ replica, blocks, ...(adopted.length > 0 && { adopted }) });
    for (const b of adopted) await c.store.put(b);
    c.connection.connect();
    await c.welcome(1);
    return c;
  }

  it('applies an adopted batch once its blocks came, settles it once as accepted, and what is due after it after it', async () => {
    const blocks = new HeldBlocks();
    const imported = waiting(C, 1, [attach(C)]);
    const c = await withBlocks(blocks, [imported]);
    expect(c.transport.batches()).toEqual([`${C}/1`]);
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 2 });
    // A batch of another writer that writes a row of the block
    c.transport.tell({
      type: 'batches',
      batches: [
        sequenced(B, 1, 3, [{ type: 'set', id: rid(C, 2), field: 'p.edited', value: true }]),
      ] as unknown as Value,
    });
    // It waits for its block, fetched as the acceptance came, and the batch after it for it
    expect(blocks.fetches).toEqual([['blk']]);
    expect(c.connection.stall).toBeNull();
    expect(c.replica.confirmed.serial).toBe(1);
    expect(c.settled).toEqual([]);
    expect(c.connection.adoptedWaitingCount).toBe(1);
    // Sent on the connection of now, its acceptance come: it cannot be dropped
    expect(c.connection.dropAdopted(C, 1)).toBe(false);
    blocks.release();
    await until(() => c.replica.confirmed.serial === 3);
    expect(c.connection.stall).toBeNull();
    expect(c.replica.confirmed.getRecord(rid(C, 1))).toBeDefined();
    expect(c.replica.confirmed.getRecord(rid(C, 2))?.fields.get('p.edited')).toBe(true);
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'accepted']]);
    expect(c.settled[0]?.applied?.operations.map((o) => o.status)).toEqual(['applied']);
    expect(c.connection.adoptedWaitingCount).toBe(0);
    expect(c.counts).toEqual([0]);
    expect(c.store.of(imported)).toEqual([`put ${C}/1`, `delete ${C}/1`]);
    expect((await c.store.list()).waiting).toEqual([]);
    expect(blocks.fetches).toEqual([['blk']]);
  });

  it('fetches the blocks of the batch as its acceptance comes, before the serials before it came', async () => {
    const blocks = new HeldBlocks();
    const imported = waiting(C, 1, [attach(C)]);
    const c = await withBlocks(blocks, [imported]);
    // The batch at serial 2 has not come yet
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 3 });
    expect(blocks.fetches).toEqual([['blk']]);
    expect(c.replica.confirmed.serial).toBe(1);
    c.transport.tell({
      type: 'batches',
      batches: [sequenced(B, 1, 2, [layer(B, 1, 'X')])] as unknown as Value,
    });
    // The batch at serial 2 is applied, and the acceptance waits for its block
    expect(c.replica.confirmed.serial).toBe(2);
    expect(c.settled).toEqual([]);
    blocks.release();
    await until(() => c.replica.confirmed.serial === 3);
    expect(c.connection.stall).toBeNull();
    expect(c.replica.confirmed.getRecord(rid(B, 1))).toBeDefined();
    expect(c.replica.confirmed.getRecord(rid(C, 1))).toBeDefined();
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'accepted']]);
    expect(blocks.fetches).toEqual([['blk']]);
  });

  it('fetches no block for an acceptance of a serial the confirmed state passed', async () => {
    const blocks = new HeldBlocks();
    const imported = waiting(C, 1, [attach(C)]);
    const c = await withBlocks(blocks, [imported]);
    c.transport.tell({
      type: 'batches',
      batches: [sequenced(B, 1, 2, [layer(B, 1, 'X')])] as unknown as Value,
    });
    expect(c.replica.confirmed.serial).toBe(2);
    // The acceptance it had, told again of a serial passed
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 2 });
    expect(blocks.fetches).toEqual([]);
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'accepted']]);
    expect(c.settled[0]?.applied).toBeUndefined();
    expect(c.connection.adoptedWaitingCount).toBe(0);
    expect(c.store.of(imported)).toEqual([`put ${C}/1`, `delete ${C}/1`]);
  });

  it('applies an own batch at its acceptance once its blocks came, when the store of blocks let them go', async () => {
    const blocks = new HeldBlocks();
    blocks.held.add('blk');
    const c = await withBlocks(blocks);
    c.replica.write([attach(A)], 'import');
    c.connection.sendWaiting();
    blocks.held.delete('blk');
    c.transport.tell({ type: 'accepted', writer: A, batchNumber: 1, serial: 2 });
    expect(blocks.fetches).toEqual([['blk']]);
    expect(c.connection.stall).toBeNull();
    expect(c.replica.confirmed.serial).toBe(1);
    expect(c.replica.waiting).toHaveLength(1);
    blocks.release();
    await until(() => c.replica.confirmed.serial === 2);
    expect(c.connection.stall).toBeNull();
    expect(c.replica.waiting).toEqual([]);
    expect(c.replica.confirmed.getRecord(rid(A, 2))).toBeDefined();
    expect(c.store.of({ writer: A, batchNumber: 1 })).toEqual([`put ${A}/1`, `delete ${A}/1`]);
  });

  it('keeps an acceptance that waits for its blocks across a reset to a snapshot before it', async () => {
    const blocks = new HeldBlocks();
    const imported = waiting(C, 1, [attach(C)]);
    const snapshot = snapshotOf(stateOf([]), 'snap');
    Object.assign(blocks, { readFiles: snapshot.blocks.readFiles });
    const c = await withBlocks(blocks, [imported]);
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 2 });
    c.transport.tell({ type: 'reset', snapshot: snapshot.reference as unknown as Value });
    await until(() => c.connection.status === 'online');
    expect(c.replica.confirmed.serial).toBe(1);
    expect(c.settled).toEqual([]);
    expect(c.connection.stall).toBeNull();
    blocks.release();
    await until(() => c.replica.confirmed.serial === 2);
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'accepted']]);
    expect(c.store.of(imported)).toEqual([`put ${C}/1`, `delete ${C}/1`]);
  });

  it('settles an acceptance that waits for its blocks once, at a reset to a snapshot that holds its serial', async () => {
    const blocks = new HeldBlocks();
    const imported = waiting(C, 1, [attach(C)]);
    const snapshot = snapshotOf(stateOf([sequenced(B, 1, 2, [layer(B, 1, 'X')])]), 'snap');
    Object.assign(blocks, { readFiles: snapshot.blocks.readFiles });
    const c = await withBlocks(blocks, [imported]);
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 2 });
    expect(blocks.fetches).toEqual([['blk']]);
    c.transport.tell({ type: 'reset', snapshot: snapshot.reference as unknown as Value });
    await until(() => c.connection.status === 'online' && c.replica.confirmed.serial === 2);
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'accepted']]);
    expect(c.settled[0]?.applied).toBeUndefined();
    expect(c.connection.adoptedWaitingCount).toBe(0);
    expect(c.store.of(imported)).toEqual([`put ${C}/1`, `delete ${C}/1`]);
    // The block that comes later applies nothing
    blocks.release();
    await until(() => blocks.held.has('blk'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(c.connection.stall).toBeNull();
    expect(c.replica.confirmed.serial).toBe(2);
    expect(c.replica.confirmed.getRecord(rid(C, 1))).toBeUndefined();
    expect(c.settled).toHaveLength(1);
    expect(c.connection.adoptedWaitingCount).toBe(0);
  });

  it('fetches the blocks of an acceptance again after a while when a fetch failed, nothing skipped', async () => {
    const blocks = new HeldBlocks();
    blocks.failing = 1;
    const imported = waiting(C, 1, [attach(C)]);
    const c = await withBlocks(blocks, [imported]);
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 2 });
    expect(blocks.fetches).toEqual([['blk']]);
    await until(() => c.timers.some((t) => t.ms === 1000));
    expect(c.connection.stall).toBeNull();
    expect(c.replica.confirmed.serial).toBe(1);
    expect(c.settled).toEqual([]);
    c.runTimers();
    expect(blocks.fetches).toEqual([['blk'], ['blk']]);
    blocks.release();
    await until(() => c.replica.confirmed.serial === 2);
    expect(c.connection.stall).toBeNull();
    expect(c.replica.confirmed.getRecord(rid(C, 1))).toBeDefined();
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'accepted']]);
    expect(c.settled[0]?.applied?.operations.map((o) => o.status)).toEqual(['applied']);
  });

  it('stops where the batch of an acceptance throws once its blocks came, told as a stop', async () => {
    const blocks = new HeldBlocks();
    blocks.unreadable = true;
    const imported = waiting(C, 1, [attach(C)]);
    const c = await withBlocks(blocks, [imported]);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 2 });
      blocks.release();
      await until(() => c.connection.stall !== null);
      expect(c.connection.stall?.serial).toBe(2);
      expect(String(c.connection.stall?.error)).toMatch(/cannot be read/);
      // No listener of the stops hears it: it is written to the console
      expect(logged).toHaveBeenCalledWith(c.connection.stall?.error);
      expect(c.replica.confirmed.serial).toBe(1);
      expect(c.settled).toEqual([]);
      expect(c.connection.adoptedWaitingCount).toBe(1);
    } finally {
      logged.mockRestore();
    }
  });

  it('deletes an own batch whose acceptance waits for its blocks when the sequencer closes with schema', async () => {
    const blocks = new HeldBlocks();
    blocks.held.add('blk');
    const c = await withBlocks(blocks);
    c.replica.write([attach(A)], 'import');
    c.connection.sendWaiting();
    blocks.held.delete('blk');
    c.transport.tell({ type: 'accepted', writer: A, batchNumber: 1, serial: 2 });
    expect(c.replica.confirmed.serial).toBe(1);
    expect(c.replica.waiting).toHaveLength(1);
    c.transport.tell({ type: 'closing', reason: 'schema', retryable: false });
    expect(c.connection.status).toBe('closed');
    expect(c.replica.waiting).toEqual([]);
    expect(c.replica.failed).toEqual([]);
    expect(c.store.of({ writer: A, batchNumber: 1 })).toEqual([`put ${A}/1`, `delete ${A}/1`]);
    // The block that comes later applies nothing
    blocks.release();
    await until(() => blocks.held.has('blk'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(c.replica.confirmed.serial).toBe(1);
    expect(c.replica.confirmed.getRecord(rid(A, 2))).toBeUndefined();
  });

  it('settles as accepted an adopted batch whose acceptance waits for its blocks when the sequencer closes with schema', async () => {
    const blocks = new HeldBlocks();
    const imported = waiting(C, 1, [attach(C)]);
    const c = await withBlocks(blocks, [imported]);
    c.transport.tell({ type: 'accepted', writer: C, batchNumber: 1, serial: 2 });
    c.transport.tell({ type: 'closing', reason: 'schema', retryable: false });
    expect(c.connection.status).toBe('closed');
    expect(c.settled.map(told)).toEqual([[`${C}/1`, 'accepted']]);
    expect(c.settled[0]?.applied).toBeUndefined();
    expect(c.store.of(imported)).toEqual([`put ${C}/1`, `delete ${C}/1`]);
    // The block that comes later applies nothing
    blocks.release();
    await until(() => blocks.held.has('blk'));
    expect(c.replica.confirmed.serial).toBe(1);
    expect(c.settled).toHaveLength(1);
  });
});

describe('a batch adopted while the connection before holds its writer', () => {
  it('is refused as in use, and sent once the connection opened again', async () => {
    const server = sequencer();
    const viewer = connected(server, B, { user: 'u1' });
    await settle(server, viewer);
    // The instance before closed (its page was read again); the sequencer holds its connection
    const before = connectionBefore(server, 'u1', A);
    expect(before.holds(A)).toBe(true);
    const batch: Batch = {
      writer: A,
      batchNumber: 1,
      seen: server.hub.log.length,
      purpose: 'edit',
      operations: [figure(rid(A, 1), L1, 'V')],
    };
    const store = new RecordingStore();
    await store.put(batch);
    const adopter = connected(server, C, { user: 'u1', localBatches: store, adopted: [batch] });
    const settled: AdoptedSettlement[] = [];
    adopter.connection.onAdoptedSettled((s) => settled.push(s));
    const refused: Refusal[] = [];
    adopter.connection.onRefusal((r) => refused.push(r));
    await until(() => refused.some((r) => r.writer === A && r.reason === 'writerInUse'));
    expect(before.open).toBe(false);
    await until(() => settled.length > 0);
    expect(settled.map(told)).toEqual([[`${A}/1`, 'accepted']]);
    expect(adopter.connection.adoptedWaitingCount).toBe(0);
    expect(adopter.replica.writer).toBe(C);
    expect(server.received.filter((m) => m.type === 'hello' && m.writer === C)).toHaveLength(2);
    await settle(server, adopter, viewer);
    expect(viewer.replica.confirmed.getRecord(rid(A, 1))).toBeDefined();
    expect((await store.list()).waiting).toEqual([]);
    expect(store.of(batch)).toEqual([`put ${A}/1`, `delete ${A}/1`]);
  });
});
