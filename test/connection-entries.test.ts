// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The entries of a connection an extension builds on: the replica checks the manifest of a
 * snapshot and opens from the snapshot itself, a batch the replica throws at stays due and the
 * connection stops there until it goes on, an extension opens a snapshot it names, sends messages
 * and hears those of a type the protocol does not use and the batches the connection passes over,
 * the product reads the files of the blocks itself, the maintenance is told, and a batch received
 * tells who wrote it and when the sequencer took it
 */

import { Zstd } from '@hpcc-js/wasm-zstd';
import {
  type Cache,
  type ColumnType,
  type Compressor,
  listFileParts,
  manifestEntryOf,
  packBlock,
  packFile,
  readBlockFile,
  type Value,
  writeBlock,
  writeManifest,
} from '@sakuzu/tabane';
import { describe, expect, it, vi } from 'vitest';
import type { Batch, SequencedBatch } from '../src/batch.js';
import type { BlockStore } from '../src/block-gate.js';
import { snapshotRow } from '../src/block-rows.js';
import type { ErrorSource, SnapshotReference, Stall } from '../src/connection.js';
import type { DocumentOpening } from '../src/document-opening.js';
import { TsuzuriError } from '../src/errors.js';
import {
  type AlreadyConfirmedBatch,
  type ReceivedBatch,
  Replica,
  type ReplicaOptions,
} from '../src/replica.js';
import { useReplicaRules } from '../src/rules.js';
import { isBulkKind } from '../src/schema.js';
import { openSnapshot, putSnapshotBlock, type Snapshot, snapshotState } from '../src/snapshot.js';
import type { DocumentRecord, RulesState } from '../src/store.js';
import { readStoreBlockInTasks } from '../src/store-files.js';
import { recordSummary, summarize } from '../src/summary.js';
import { TaskSlicer } from '../src/task-slicer.js';
import { MemoryClient, MemorySequencer, type MessageSequencer } from '../src/testing.js';
import { createSocketTransport, type Transport } from '../src/transport.js';
import type { Message } from '../src/wire.js';
import { A, B, C, DRAWING, figure, L1, rid, square } from './scenarios/common.js';
import { connected, idle, sequencer, settle, until } from './support/connected.js';
import { OPENINGS, openingOptions } from './support/openings.js';
import { protocolRules } from './support/replica-rules.js';

// The connection reads the files of the blocks with the function the client gives: counted, so as
// to see when it reads one
vi.mock('../src/store-files.js', async (original) => {
  const actual = await original<typeof import('../src/store-files.js')>();
  return { ...actual, readStoreBlockInTasks: vi.fn(actual.readStoreBlockInTasks) };
});

/**
 * A replica that waits while it holds: as the rules of an extension that wait for something, it
 * refuses every batch with its serial, and keeps as accepted an own batch accepted at the next
 * serial. It notes the snapshots it checks and opens from
 */
class WaitingReplica extends Replica {
  holding = false;
  /** The batches it was given with their serials, refused ones too */
  receives = 0;
  readonly checked: Snapshot[] = [];
  readonly opened: (Snapshot | null)[] = [];
  /** What it throws as it checks the next manifest, once */
  refuseManifest: unknown;

  constructor(options: ReplicaOptions) {
    super(options);
    const make = protocolRules(options, { follows: true });
    useReplicaRules(this, (confirmed) => ({
      ...make(confirmed),
      heldBack: () =>
        this.holding ? new TsuzuriError('environment', 'the replica waits') : undefined,
    }));
  }

  override receive(b: SequencedBatch): ReceivedBatch {
    this.receives++;
    return super.receive(b);
  }

  override checkSnapshot(snapshot: Snapshot): void {
    this.checked.push(snapshot);
    const refused = this.refuseManifest;
    if (refused === undefined) return;
    this.refuseManifest = undefined;
    throw refused;
  }

  override resetFromSnapshot(confirmed: RulesState, snapshot: Snapshot | null): void {
    this.opened.push(snapshot);
    super.resetFromSnapshot(confirmed, snapshot);
  }
}

/**
 * A transport over a socket of the sequencer whose listener keeps what the connection throws out
 * of a message (it goes to the transport): the frames after it are read on. Without it, what is
 * thrown leaves the handler of the frame of the socket, and the frames the transport holds already
 * wait for the next frame (`Connection.stall`)
 */
function catching(server: MessageSequencer, thrown: unknown[]): Transport {
  const inner = createSocketTransport({ url: 'ws://sequencer', createSocket: server.socketOf() });
  return {
    open: (listener, time) =>
      inner.open(
        {
          onOpen: () => listener.onOpen(),
          onMessage: (message, bytes, writers) => {
            try {
              listener.onMessage(message, bytes, writers);
            } catch (error) {
              thrown.push(error);
            }
          },
          onError: (error) => listener.onError?.(error),
          onClose: (code, reason) => listener.onClose(code, reason),
        },
        time,
      ),
    send: (message) => inner.send(message),
    close: () => inner.close(),
  };
}

/** The columns of the rows of a kind in a block of a snapshot */
function snapshotColumns(kind: string): Record<string, ColumnType> {
  const out: Record<string, ColumnType> = { $elementDetails: 'value', $otherFields: 'value' };
  for (const [name, c] of Object.entries(DRAWING.kinds[kind]?.columns ?? {})) {
    out[name] = c.type;
    if (c.others !== undefined) out[c.others] = 'value';
  }
  return out;
}

/**
 * The compressor the store of blocks writes its files with, zstd, which a product of the test that
 * reads the files itself reads them with too
 */
const ZSTD: Compressor = await (async () => {
  const zstd = await Zstd.load();
  return {
    compress: (raw: Uint8Array) => zstd.compress(raw),
    decompress: (stored: Uint8Array) => zstd.decompress(stored),
  };
})();

/**
 * The files of a snapshot of a state, put in a store of files as the store of blocks keeps them
 * (files of Tabane whose parts are compressed with zstd when it makes them smaller): its manifest,
 * which holds the records of the kinds that are not bulk, and one block of the figures under the
 * first layer
 */
async function snapshotOf(
  state: RulesState,
  name: string,
  files: Map<string, Uint8Array>,
  rowsOfPage?: number,
): Promise<SnapshotReference> {
  const records = summarize(state).records;
  const inline = records
    .filter((r) => !isBulkKind(DRAWING, r.kind))
    .map((r) => recordSummary(state, r.id));
  const figures = records.filter((r) => r.kind === 'figure').map((r) => r.id);
  const entries: Awaited<ReturnType<typeof manifestEntryOf>>[] = [];
  if (figures.length > 0) {
    const block = writeBlock({
      parent: L1,
      stem: '',
      columns: snapshotColumns('figure'),
      rows: figures.map((id) => snapshotRow(DRAWING, state.getRecord(id) as DocumentRecord)),
      ...(rowsOfPage !== undefined && { targetRows: rowsOfPage }),
    });
    const entry = await manifestEntryOf(block);
    files.set(entry.digest, packBlock(block, { compressor: ZSTD }));
    entries.push(entry);
  }
  const summaryDigest = `${name}-digest`;
  files.set(
    name,
    packFile(
      writeManifest({
        coordinateSystem: { system: 'plane' },
        partition: { type: 'order' },
        blocks: entries,
        extra: {
          serial: state.serial,
          inlineRecords: inline as unknown as Value,
          inlineBulkRecords: [],
          blockStates: [],
          blockKinds: entries.map(() => 'figure'),
          summaryDigests: entries.map((_, k) => `block-${k}`),
          summaryDigest,
        },
      }),
      { partEnds: [], compressor: ZSTD },
    ),
  );
  return { name, serial: state.serial, summaryDigest };
}

/** A store of blocks that reads the files of a store of files */
function storeOf(files: ReadonlyMap<string, Uint8Array>): BlockStore {
  return {
    getRows: () => undefined,
    readFiles: async (names, take) => {
      for (const name of names) {
        const file = files.get(name);
        if (file) await take(name, file, []);
      }
    },
  };
}

/** The state of the document up to a serial, as a replica that applied the batches holds it */
function stateAt(server: MessageSequencer, serial: number): RulesState {
  const r = new Replica({ schema: DRAWING, writer: C });
  for (const b of server.hub.log.slice(0, serial)) r.receive(b);
  return r.confirmed;
}

const layer = (writer: string, n: number, key: string) =>
  ({
    type: 'create',
    id: rid(writer, n),
    kind: 'layer',
    place: { parent: null, key },
  }) as const;

/** A client of a waiting replica, and what it tells */
function waitingClient(
  server: MessageSequencer,
  writer: string,
  options: Parameters<typeof connected>[2] = {},
) {
  const replica = new WaitingReplica({ schema: DRAWING, writer });
  const thrown: unknown[] = [];
  const c = connected(server, writer, {
    replica,
    transport: catching(server, thrown),
    ...options,
  });
  const stalls: (Stall | null)[] = [];
  c.connection.subscribeStall((stall) => stalls.push(stall));
  const received: ReceivedBatch[] = [];
  c.connection.onReceived((r) => received.push(r));
  return { ...c, replica, thrown, stalls, received };
}

describe('the replica opens from a snapshot itself', () => {
  it.each(OPENINGS)(
    'checks the manifest before the product opens it, and opens from it, opened %s',
    async (form) => {
      const server = sequencer();
      const a = connected(server, A);
      await settle(server, a);
      a.history.edit([layer(A, 1, 'W')]);
      await settle(server, a);
      const files = new Map<string, Uint8Array>();
      const reference = await snapshotOf(a.replica.confirmed, 'n1', files);
      server.snapshot = reference;
      const order: string[] = [];
      const product = openingOptions(form, DRAWING).openDocument;
      const replica = new WaitingReplica({ schema: DRAWING, writer: B });
      const check = replica.checkSnapshot.bind(replica);
      replica.checkSnapshot = (snapshot) => {
        order.push('check');
        check(snapshot);
      };
      const b = connected(server, B, {
        replica,
        blocks: storeOf(files),
        ...(product && {
          openDocument: (snapshot: Snapshot | null) => {
            order.push('openDocument');
            return product(snapshot);
          },
        }),
      });
      await settle(server, a, b);
      expect(replica.checked.map((s) => s.serial)).toEqual([reference.serial]);
      expect(replica.opened.map((s) => s?.serial)).toEqual([reference.serial]);
      expect(replica.opened[0]).toBe(replica.checked[0]);
      if (product) expect(order).toEqual(['check', 'openDocument']);
      expect(b.replica.confirmed.getRecord(rid(A, 1))).toBeDefined();
    },
  );

  it.each(OPENINGS)(
    'opens from the snapshot of a reset, and from the empty document, opened %s',
    async (form) => {
      const server = sequencer();
      const files = new Map<string, Uint8Array>();
      const b = waitingClient(server, B, {
        blocks: storeOf(files),
        ...openingOptions(form, DRAWING),
      });
      await settle(server, b);
      b.history.edit([layer(B, 1, 'W')]);
      await settle(server, b);
      const reference = await snapshotOf(b.replica.confirmed, 'n2', files);
      const resets: (SnapshotReference | null)[] = [];
      b.connection.onReset((s) => resets.push(s));
      server.resetOf(B, reference);
      await until(() => resets.length === 1);
      await settle(server, b);
      expect(b.replica.checked.map((s) => s.serial)).toEqual([reference.serial]);
      expect(b.replica.opened).toEqual([b.replica.checked[0]]);
      server.resetOf(B, null);
      await until(() => resets.length === 2);
      // The empty document has no manifest to check
      expect(b.replica.checked).toHaveLength(1);
      expect(b.replica.opened).toHaveLength(2);
      expect(b.replica.opened[1]).toBeNull();
    },
  );

  it.each(OPENINGS)(
    'a manifest the replica refuses ends the connection before the product opens it, opened %s',
    async (form) => {
      const server = sequencer();
      const a = connected(server, A);
      await settle(server, a);
      const files = new Map<string, Uint8Array>();
      server.snapshot = await snapshotOf(a.replica.confirmed, 'n1', files);
      const replica = new WaitingReplica({ schema: DRAWING, writer: B });
      const refused = new TsuzuriError('invalidSummary', 'not the manifest of a snapshot: x');
      replica.refuseManifest = refused;
      const opened: (Snapshot | null)[] = [];
      const product = openingOptions('by the product', DRAWING).openDocument;
      const b = connected(server, B, {
        replica,
        blocks: storeOf(files),
        ...(form === 'by the product' && {
          openDocument: (snapshot: Snapshot | null) => {
            opened.push(snapshot);
            return (product as NonNullable<typeof product>)(snapshot);
          },
        }),
      });
      const errors: [unknown, ErrorSource][] = [];
      b.connection.onError((error, source) => errors.push([error, source]));
      await settle(server, a, b);
      expect(errors).toEqual([[refused, 'snapshot']]);
      // Checked twice, opened once: on the connection after the one it ended
      expect(replica.checked).toHaveLength(2);
      expect(replica.opened).toHaveLength(1);
      if (form === 'by the product') expect(opened).toHaveLength(1);
      const hellos = server.received.filter((m) => m.type === 'hello' && m.writer === B);
      expect(hellos).toHaveLength(2);
    },
  );
});

describe('a batch the replica throws at', () => {
  it('stays due: the connection stops there once, gives the replica nothing more, and goes on', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = waitingClient(server, B);
    await settle(server, a, b);
    const at = server.hub.log.length;
    const receives = b.replica.receives;
    b.received.length = 0;
    b.replica.holding = true;
    a.history.edit([layer(A, 1, 'W')]);
    a.connection.sendWaiting();
    await until(() => b.connection.stall !== null);
    expect(b.connection.stall?.serial).toBe(at + 1);
    const { error } = b.connection.stall as Stall;
    expect(error).toBeInstanceOf(TsuzuriError);
    // Two more batches come: the replica is not given any, and nothing more is thrown
    a.history.edit([layer(A, 2, 'X')]);
    a.connection.sendWaiting();
    await settle(server, a);
    a.history.edit([layer(A, 3, 'Y')]);
    a.connection.sendWaiting();
    await settle(server, a);
    await server.delivered();
    await idle(10);
    expect(b.replica.receives).toBe(receives + 1);
    expect(b.stalls).toEqual([{ serial: at + 1, error }]);
    expect(b.replica.confirmed.serial).toBe(at);
    // Gone on while the replica waits still: it stops again, and tells what it threw
    b.connection.applyDue();
    // It is told to the listener, not thrown out of the message
    expect(b.thrown).toEqual([]);
    expect(b.stalls).toHaveLength(3);
    expect(b.stalls[1]).toBeNull();
    expect(b.stalls[2]?.serial).toBe(at + 1);
    expect(b.stalls[2]?.error).toBeInstanceOf(TsuzuriError);
    // Gone on once it can apply them: every batch due, once each
    b.replica.holding = false;
    b.connection.applyDue();
    expect(b.connection.stall).toBeNull();
    expect(b.stalls.at(-1)).toBeNull();
    expect(b.replica.confirmed.serial).toBe(at + 3);
    expect(b.received.map((r) => r.applied.serial)).toEqual([at + 1, at + 2, at + 3]);
    await settle(server, a, b);
  });

  it('is thrown out of the message when nothing hears the stops', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const replica = new WaitingReplica({ schema: DRAWING, writer: B });
    const thrown: unknown[] = [];
    const b = connected(server, B, { replica, transport: catching(server, thrown) });
    await settle(server, a, b);
    replica.holding = true;
    a.history.edit([layer(A, 1, 'W')]);
    a.connection.sendWaiting();
    await until(() => b.connection.stall !== null);
    expect(thrown).toEqual([b.connection.stall?.error]);
  });

  it('keeps an own acceptance the replica kept as accepted, and applies it once the connection goes on', async () => {
    const server = sequencer();
    const b = waitingClient(server, B);
    await settle(server, b);
    const at = server.hub.log.length;
    b.received.length = 0;
    b.replica.holding = true;
    b.history.edit([layer(B, 1, 'W')]);
    b.connection.sendWaiting();
    await until(() => b.connection.stall !== null);
    expect(b.connection.stall).toEqual({ serial: at + 1, error: undefined });
    expect(b.thrown).toEqual([]);
    expect(b.replica.confirmed.serial).toBe(at);
    b.replica.holding = false;
    b.connection.applyDue();
    expect(b.replica.confirmed.serial).toBe(at + 1);
    expect(b.received.map((r) => [r.applied.serial, r.own])).toEqual([[at + 1, true]]);
    expect(b.replica.waiting).toEqual([]);
  });

  it('goes on at the hello of a new connection, and at a reset', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = waitingClient(server, B);
    await settle(server, a, b);
    b.replica.holding = true;
    a.history.edit([layer(A, 1, 'W')]);
    a.connection.sendWaiting();
    await until(() => b.connection.stall !== null);
    b.replica.holding = false;
    server.dropAll();
    await settle(server, a, b);
    expect(b.stalls).toEqual([expect.objectContaining({ serial: 2 }), null]);
    b.replica.holding = true;
    a.history.edit([layer(A, 2, 'X')]);
    a.connection.sendWaiting();
    await until(() => b.connection.stall !== null);
    b.replica.holding = false;
    server.resetOf(B, null);
    await settle(server, a, b);
    expect(b.stalls.slice(2)).toEqual([expect.objectContaining({ serial: 3 }), null]);
    expect(b.replica.confirmed.getRecord(rid(A, 2))).toBeDefined();
  });

  it('stops there when the replica throws at the first batch due once it opened from a snapshot', async () => {
    const server = sequencer();
    const a = connected(server, A);
    await settle(server, a);
    const at = server.hub.log.length;
    const files = new Map<string, Uint8Array>();
    server.snapshot = await snapshotOf(a.replica.confirmed, 'n1', files);
    a.history.edit([layer(A, 1, 'W')]);
    a.history.edit([layer(A, 2, 'X')]);
    await settle(server, a);
    // The store of blocks answers once the batches after the snapshot are due
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = storeOf(files);
    const b = waitingClient(server, B, {
      connect: false,
      blocks: {
        ...store,
        readFiles: async (names, take) => {
          await released;
          await store.readFiles?.(names, take);
        },
      },
    });
    const errors: [unknown, ErrorSource][] = [];
    b.connection.onError((error, source) => errors.push([error, source]));
    const passed: number[] = [];
    b.connection.onPassedBatches((batches) => passed.push(...batches.map((x) => x.serial)));
    b.replica.holding = true;
    b.connection.connect();
    await until(() => passed.length === at);
    await server.delivered();
    release();
    await until(() => b.connection.stall !== null);
    expect(b.connection.stall?.serial).toBe(at + 1);
    expect(b.connection.stall?.error).toBeInstanceOf(TsuzuriError);
    // Not a failure of the opening: no error, the same connection, nothing thrown to the transport
    expect(errors).toEqual([]);
    expect(b.thrown).toEqual([]);
    expect(b.connection.status).toBe('catchingUp');
    expect(server.received.filter((m) => m.type === 'hello' && m.writer === B)).toHaveLength(1);
    expect(b.replica.confirmed.serial).toBe(at);
    b.replica.holding = false;
    b.connection.applyDue();
    expect(b.replica.confirmed.serial).toBe(at + 2);
    expect(b.connection.status).toBe('online');
    expect(b.stalls).toEqual([expect.objectContaining({ serial: at + 1 }), null]);
  });
  it('gives the replica its own acceptances a snapshot of a reset holds before those after it', async () => {
    const server = sequencer();
    const files = new Map<string, Uint8Array>();
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = storeOf(files);
    const b = waitingClient(server, B, {
      blocks: {
        ...store,
        readFiles: async (names, take) => {
          await released;
          await store.readFiles?.(names, take);
        },
      },
    });
    await settle(server, b);
    const at = server.hub.log.length;
    // B writes two batches; the reset comes before their acceptances, which come as the snapshot
    // of the reset, holding the first, is opened
    b.history.edit([layer(B, 1, 'Y')]);
    b.history.edit([layer(B, 2, 'Z')]);
    b.connection.sendWaiting();
    const confirmed: AlreadyConfirmedBatch[] = [];
    b.connection.onAlreadyConfirmed((c) => confirmed.push(c));
    const reference = { name: 'r', serial: at + 1, summaryDigest: 'r-digest' };
    server.resetOf(B, reference);
    await until(() => server.hub.log.length === at + 2);
    await server.delivered();
    expect(b.replica.confirmed.serial).toBe(at);
    await snapshotOf(stateAt(server, at + 1), 'r', files);
    release();
    await until(() => b.replica.confirmed.serial === at + 2);
    await idle(10);
    expect(b.stalls).toEqual([]);
    expect(b.replica.waiting).toEqual([]);
    expect(confirmed.map((c) => c.batch.batchNumber)).toEqual([1]);
    expect(b.replica.confirmed.getRecord(rid(B, 2))).toBeDefined();
    await settle(server, b);
  });
});

describe('a gap in the serials that come', () => {
  it('is filled by asking for the batches after the confirmed state, once', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = waitingClient(server, B);
    await settle(server, a, b);
    const at = server.hub.log.length;
    // Taken by the sequencer and handed to nobody
    const lost = (n: number): Batch => ({
      writer: C,
      batchNumber: n,
      seen: at,
      purpose: 'edit',
      operations: [layer(C, n, 'Q')],
    });
    server.hub.submit(lost(1));
    server.hub.submit(lost(2));
    a.history.edit([layer(A, 1, 'W')]);
    a.history.edit([layer(A, 2, 'X')]);
    a.connection.sendWaiting();
    await until(() => b.replica.confirmed.serial === at + 4);
    await until(() => a.replica.confirmed.serial === at + 4);
    const asked = server.received.filter((m) => m.type === 'catchUp');
    expect(asked.map((m) => m.serial)).toEqual([at, at]);
    // Another gap is asked for again
    server.hub.submit(lost(3));
    a.history.edit([layer(A, 3, 'Y')]);
    a.connection.sendWaiting();
    await until(() => b.replica.confirmed.serial === at + 6);
    await settle(server, a, b);
  });

  /** A batch of a writer without a connection: taken by the sequencer, and handed to nobody */
  const lostBatch = (n: number): Batch => ({
    writer: C,
    batchNumber: n,
    seen: 0,
    purpose: 'edit',
    operations: [layer(C, n, 'Q')],
  });

  it('is filled when it is the first thing after a hello that was up to date', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = waitingClient(server, B);
    a.history.edit([layer(A, 1, 'W')]);
    a.connection.sendWaiting();
    await settle(server, a, b);
    b.connection.close();
    b.connection.connect();
    await settle(server, b);
    const at = server.hub.log.length;
    const before = server.received.length;
    server.hub.submit(lostBatch(1));
    a.history.edit([layer(A, 2, 'X')]);
    a.connection.sendWaiting();
    await until(() => b.replica.confirmed.serial === at + 2);
    await settle(server, a, b);
    const asked = server.received.slice(before).filter((m) => m.type === 'catchUp');
    expect(asked.map((m) => m.serial)).toEqual([at, at]);
  });

  it('is filled after a catchUp of the product that had nothing to give', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = waitingClient(server, B);
    a.history.edit([layer(A, 1, 'W')]);
    a.connection.sendWaiting();
    await settle(server, a, b);
    const at = server.hub.log.length;
    expect(b.connection.sendMessage({ type: 'catchUp', serial: at })).toBe(true);
    await settle(server, b);
    server.hub.submit(lostBatch(1));
    a.history.edit([layer(A, 2, 'X')]);
    a.connection.sendWaiting();
    await until(() => b.replica.confirmed.serial === at + 2);
    await settle(server, a, b);
  });
});

describe('a snapshot an extension names', () => {
  it('opens as a reset, keeps what is due after it, and goes on applying', async () => {
    const server = sequencer();
    const files = new Map<string, Uint8Array>();
    const a = connected(server, A);
    const b = waitingClient(server, B, { blocks: storeOf(files) });
    await settle(server, a, b);
    const at = server.hub.log.length;
    const before = await snapshotOf(b.replica.confirmed, 'before', files);
    b.replica.holding = true;
    a.history.edit([layer(A, 1, 'W')]);
    a.history.edit([layer(A, 2, 'X')]);
    a.connection.sendWaiting();
    await settle(server, a);
    await until(() => b.connection.stall !== null);
    const resets: (SnapshotReference | null)[] = [];
    b.connection.onReset((s) => resets.push(s));
    b.replica.holding = false;
    expect(b.connection.resetFrom(before)).toBe(true);
    // Refused while it opens one
    expect(b.connection.resetFrom(before)).toBe(false);
    await until(() => b.replica.confirmed.serial === at + 2);
    expect(resets).toEqual([before]);
    expect(b.replica.opened.map((s) => s?.serial)).toEqual([at]);
    expect(b.stalls).toEqual([expect.objectContaining({ serial: at + 1 }), null]);
    expect(b.connection.status).toBe('online');
    // It asks for nothing: the extension does
    expect(server.received.some((m) => m.type === 'catchUp')).toBe(false);
    expect(b.replica.confirmed.getRecord(rid(A, 2))).toBeDefined();
  });

  it('after what the replica has: what is due up to it is left, and the rest applied', async () => {
    const server = sequencer();
    const files = new Map<string, Uint8Array>();
    const a = connected(server, A);
    const b = waitingClient(server, B, { blocks: storeOf(files) });
    await settle(server, a, b);
    const at = server.hub.log.length;
    b.replica.holding = true;
    a.history.edit([layer(A, 1, 'W')]);
    a.history.edit([layer(A, 2, 'X')]);
    a.connection.sendWaiting();
    await settle(server, a);
    await until(() => b.connection.stall !== null);
    const after = await snapshotOf(stateAt(server, at + 1), 'after', files);
    b.replica.holding = false;
    const receives = b.replica.receives;
    expect(b.connection.resetFrom(after)).toBe(true);
    await until(() => b.replica.confirmed.serial === at + 2);
    // Only the batch after the snapshot was given
    expect(b.replica.receives).toBe(receives + 1);
    expect(b.replica.confirmed.getRecord(rid(A, 1))).toBeDefined();
    expect(b.replica.confirmed.getRecord(rid(A, 2))).toBeDefined();
  });

  it.each([1, 2])(
    'that holds an own batch accepted while the connection stopped, of %i written: the batches wait no more',
    async (written) => {
      const server = sequencer();
      const files = new Map<string, Uint8Array>();
      const a = connected(server, A);
      const b = waitingClient(server, B, { blocks: storeOf(files) });
      await settle(server, a, b);
      const at = server.hub.log.length;
      b.replica.holding = true;
      a.history.edit([layer(A, 1, 'W')]);
      a.connection.sendWaiting();
      await until(() => b.connection.stall !== null);
      // B writes while it stopped: its batch is accepted after the one it stopped at
      // and a second one, accepted after the snapshot, when it writes two
      b.history.edit([layer(B, 1, 'Y')]);
      if (written === 2) b.history.edit([layer(B, 2, 'Z')]);
      b.connection.sendWaiting();
      await until(() => server.hub.log.length === at + 1 + written);
      await server.delivered();
      expect(b.replica.waiting).toHaveLength(written);
      const after = await snapshotOf(stateAt(server, at + 2), 'after', files);
      b.replica.holding = false;
      expect(b.connection.resetFrom(after)).toBe(true);
      await until(() => b.replica.confirmed.serial === at + 1 + written);
      await idle(10);
      expect(b.replica.waiting).toEqual([]);
      expect(b.connection.status).toBe('online');
      expect(b.connection.stall).toBeNull();
      expect(b.replica.confirmed.getRecord(rid(B, 1))).toBeDefined();
      if (written === 2) expect(b.replica.confirmed.getRecord(rid(B, 2))).toBeDefined();
    },
  );

  it('that holds an own batch kept as accepted: it is told once the reset is', async () => {
    const server = sequencer();
    const files = new Map<string, Uint8Array>();
    const b = waitingClient(server, B, { blocks: storeOf(files) });
    await settle(server, b);
    const at = server.hub.log.length;
    b.replica.holding = true;
    b.history.edit([layer(B, 1, 'Y')]);
    b.connection.sendWaiting();
    await until(() => b.connection.stall !== null);
    expect(b.replica.waiting).toHaveLength(1);
    const told: string[] = [];
    b.connection.onReset(() => told.push('reset'));
    b.connection.onAlreadyConfirmed((c) => told.push(`batch ${c.batch.batchNumber}`));
    const after = await snapshotOf(stateAt(server, at + 1), 'after', files);
    b.replica.holding = false;
    expect(b.connection.resetFrom(after)).toBe(true);
    await until(() => b.replica.confirmed.serial === at + 1);
    await idle(10);
    expect(b.replica.waiting).toEqual([]);
    expect(told).toEqual(['reset', 'batch 1']);
  });

  it('that holds two own batches whose acceptances came after: a listener that closes hears no more', async () => {
    const server = sequencer();
    const files = new Map<string, Uint8Array>();
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = storeOf(files);
    const b = waitingClient(server, B, {
      blocks: {
        ...store,
        readFiles: async (names, take) => {
          await released;
          await store.readFiles?.(names, take);
        },
      },
    });
    await settle(server, b);
    const at = server.hub.log.length;
    let told = 0;
    b.connection.onAlreadyConfirmed(() => {
      told++;
      b.connection.close();
    });
    b.history.edit([layer(B, 1, 'Y')]);
    b.history.edit([layer(B, 2, 'Z')]);
    b.connection.sendWaiting();
    server.resetOf(B, { name: 'after', serial: at + 2, summaryDigest: 'after-digest' });
    await until(() => server.hub.log.length === at + 2);
    await server.delivered();
    await snapshotOf(stateAt(server, at + 2), 'after', files);
    release();
    await until(() => b.connection.status === 'closed');
    expect(told).toBe(1);
  });

  it('is refused while the connection is not welcomed, or is closed', async () => {
    const server = sequencer();
    const files = new Map<string, Uint8Array>();
    const reference = await snapshotOf(stateAt(server, 1), 'n1', files);
    const b = waitingClient(server, B, { blocks: storeOf(files), connect: false });
    expect(b.connection.resetFrom(reference)).toBe(false);
    b.connection.connect();
    await settle(server, b);
    b.connection.close();
    expect(b.connection.resetFrom(reference)).toBe(false);
    expect(b.replica.opened).toEqual([]);
  });
});

describe('the messages of an extension', () => {
  it('are sent on a connection welcomed only, and those of a type the protocol does not use are heard', async () => {
    const server = sequencer();
    server.otherMessage = (m, answer) => answer({ type: 'answered', to: m.ask ?? null });
    const b = waitingClient(server, B, { connect: false });
    const heard: Message[] = [];
    b.connection.onMessage((m) => heard.push(m));
    expect(b.connection.sendMessage({ type: 'ask', ask: 0 })).toBe(false);
    b.connection.connect();
    await settle(server, b);
    expect(b.connection.sendMessage({ type: 'ask', ask: 1 })).toBe(true);
    await until(() => heard.length === 1);
    expect(heard).toEqual([{ type: 'answered', to: 1 }]);
    expect(server.received.filter((m) => m.type === 'ask').map((m) => m.ask)).toEqual([1]);
    b.connection.close();
    expect(b.connection.sendMessage({ type: 'ask', ask: 2 })).toBe(false);
  });

  it('hears the batches the connection passes over, and a batch due twice is applied once', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = waitingClient(server, B);
    await settle(server, a, b);
    a.history.edit([layer(A, 1, 'W')]);
    await settle(server, a, b);
    const at = server.hub.log.length;
    const passed: number[][] = [];
    b.connection.onPassedBatches((batches) => passed.push(batches.map((x) => x.serial)));
    expect(b.connection.sendMessage({ type: 'catchUp', serial: 0 })).toBe(true);
    await until(() => passed.length === 1);
    expect(passed).toEqual([Array.from({ length: at }, (_, i) => i + 1)]);
    // The batches due come again with a catchUp: each is applied once
    b.replica.holding = true;
    a.history.edit([layer(A, 2, 'X')]);
    a.history.edit([layer(A, 3, 'Y')]);
    a.connection.sendWaiting();
    await settle(server, a);
    await until(() => b.connection.stall !== null);
    b.connection.sendMessage({ type: 'catchUp', serial: at });
    await until(() => server.received.some((m) => m.type === 'catchUp' && m.serial === at));
    await server.delivered();
    await idle(10);
    b.replica.holding = false;
    b.received.length = 0;
    b.connection.applyDue();
    expect(b.received.map((r) => r.applied.serial)).toEqual([at + 1, at + 2]);
    await settle(server, a, b);
    expect(b.received).toHaveLength(2);
  });
});

describe('the files of the blocks of a snapshot', () => {
  /** A document with two figures, its snapshot, and a client to open it */
  async function setup() {
    const server = sequencer();
    const a = connected(server, A);
    await settle(server, a);
    a.history.edit([
      figure(rid(A, 1), L1, 'V1', { geometry: square() }),
      figure(rid(A, 2), L1, 'V2', { geometry: square(20) }),
    ]);
    await settle(server, a);
    const files = new Map<string, Uint8Array>();
    server.snapshot = await snapshotOf(a.replica.confirmed, 'n1', files);
    return { server, a, files };
  }

  /** A product that opens the document in memory, and reads the files itself when told */
  function product(readsFiles: () => 'reads' | 'throws' | 'not') {
    const calls: string[] = [];
    const given: { file: Uint8Array; caches: readonly Cache[] }[] = [];
    const openDocument = (snapshot: Snapshot | null): DocumentOpening => {
      const state = snapshotState(snapshot as Snapshot, DRAWING);
      const way = readsFiles();
      const opening: DocumentOpening = {
        putBlock: (block, rowBlocks) => {
          calls.push('putBlock');
          putSnapshotBlock(state, DRAWING, block, rowBlocks);
        },
        finish: () => state,
        abandon: () => {
          calls.push('abandon');
        },
      };
      if (way === 'not') return opening;
      return {
        ...opening,
        putBlockFile: (block, file, caches) => {
          calls.push('putBlockFile');
          given.push({ file, caches });
          if (way === 'throws') throw new Error('the product cannot read the file');
          putSnapshotBlock(state, DRAWING, block, readBlockFile(file, { compressor: ZSTD }).pages);
        },
      };
    };
    return { calls, given, openDocument };
  }

  /** The name of the file of the block of the snapshot */
  const blockName = (files: ReadonlyMap<string, Uint8Array>) =>
    [...files.keys()].find((n) => n !== 'n1') as string;

  /** A store of blocks that does something as soon as a file was given, while it is read */
  function storeThen(
    files: ReadonlyMap<string, Uint8Array>,
    then: (name: string) => void,
    file: (name: string) => Uint8Array | undefined = (name) => files.get(name),
  ): BlockStore {
    return {
      getRows: () => undefined,
      readFiles: async (names, take) => {
        for (const name of names) {
          const content = file(name);
          if (!content) continue;
          const taken = take(name, content, []);
          // The gate starts the take a microtask after it is given: what follows comes as it reads
          await Promise.resolve();
          then(name);
          await taken;
        }
      },
    };
  }

  /** A file whose part compressed with zstd is broken: its frame no longer begins as one */
  function broken(file: Uint8Array): Uint8Array {
    const copy = file.slice();
    const part = listFileParts(copy).find((p) => p.method === 'zstd');
    if (!part) throw new Error('the file has no part compressed with zstd');
    copy.fill(0, part.stored.byteOffset, part.stored.byteOffset + 4);
    return copy;
  }

  it('are kept with their parts compressed with zstd, and read so', async () => {
    const { server, a, files } = await setup();
    for (const name of ['n1', blockName(files)]) {
      const parts = listFileParts(files.get(name) as Uint8Array);
      expect(parts.some((p) => p.method === 'zstd')).toBe(true);
    }
    const b = connected(server, B, { blocks: storeOf(files) });
    await settle(server, a, b);
    expect(b.replica.confirmed.getRecord(rid(A, 2))).toBeDefined();
    // Opened out of a connection, from the same files
    const { snapshot, state } = await openSnapshot(files.get('n1') as Uint8Array, {
      schema: DRAWING,
      getFile: (name) => files.get(name) as Uint8Array,
    });
    expect(snapshot.serial).toBe(b.replica.confirmed.serial);
    expect(state.getRecord(rid(A, 2))).toEqual(b.replica.confirmed.getRecord(rid(A, 2)));
    await expect(
      openSnapshot(files.get('n1') as Uint8Array, {
        schema: DRAWING,
        getFile: (name) => broken(files.get(name) as Uint8Array),
      }),
    ).rejects.toThrow('ZSTD_CONTENTSIZE_ERROR');
  });

  it('given by a store that does not wait for each take, are read one after another, and the opening waits for them', async () => {
    const { server, a, files } = await setup();
    const store = (file: (name: string) => Uint8Array | undefined): BlockStore => ({
      getRows: () => undefined,
      readFiles: async (names, take) => {
        for (const name of names) {
          const content = file(name);
          if (content) void Promise.resolve(take(name, content, [])).catch(() => undefined);
        }
      },
    });
    const not = product(() => 'not');
    const b = connected(server, B, {
      blocks: store((name) => files.get(name)),
      openDocument: not.openDocument,
    });
    await settle(server, a, b);
    expect(not.calls).toEqual(['putBlock']);
    expect(b.replica.confirmed.getRecord(rid(A, 2))).toBeDefined();
    // A file that cannot be read is told, though the store went on
    const name = blockName(files);
    let first = true;
    const c = connected(server, C, {
      blocks: store((n) => {
        const file = files.get(n);
        if (n !== name || !file || !first) return file;
        first = false;
        return broken(file);
      }),
    });
    const errors: ErrorSource[] = [];
    c.connection.onError((_, source) => errors.push(source));
    await settle(server, a, c);
    expect(errors).toEqual(['snapshot']);
    expect(c.replica.confirmed.getRecord(rid(A, 2))).toBeDefined();
  });

  it('are given to the product that reads them itself, and read by the connection otherwise', async () => {
    const { server, a, files } = await setup();
    const reads = product(() => 'reads');
    vi.mocked(readStoreBlockInTasks).mockClear();
    const b = connected(server, B, { blocks: storeOf(files), openDocument: reads.openDocument });
    await settle(server, a, b);
    expect(reads.calls).toEqual(['putBlockFile']);
    // The product that reads the files itself reads them where it chooses: the connection does not
    expect(readStoreBlockInTasks).not.toHaveBeenCalled();
    const name = [...files.keys()].find((n) => n !== 'n1') as string;
    expect(reads.given).toEqual([{ file: files.get(name), caches: [] }]);
    expect(b.replica.confirmed.getRecord(rid(A, 2))).toBeDefined();
    const not = product(() => 'not');
    const c = connected(server, C, { blocks: storeOf(files), openDocument: not.openDocument });
    await settle(server, a, c);
    expect(not.calls).toEqual(['putBlock']);
    expect(readStoreBlockInTasks).toHaveBeenCalledTimes(1);
    expect(c.replica.confirmed.getRecord(rid(A, 2))).toBeDefined();
  });

  it('are read a page after another in tasks, into the same document', async () => {
    const { server, a, files } = await setup();
    a.history.edit(Array.from({ length: 200 }, (_, i) => figure(rid(A, i + 3), L1, `W${i + 1}1`)));
    await settle(server, a);
    server.snapshot = await snapshotOf(a.replica.confirmed, 'n2', files, 10);
    let now = 0;
    let tasks = 0;
    const slicer = new TaskSlicer({ sliceMs: 1, getTime: () => now++ });
    const post = slicer.post.bind(slicer);
    slicer.post = (task) => {
      tasks++;
      post(task);
    };
    const b = connected(server, B, { blocks: storeOf(files), slicer });
    await settle(server, a, b);
    expect(tasks).toBeGreaterThanOrEqual(10);
    expect(summarize(b.replica.confirmed)).toEqual(summarize(a.replica.confirmed));
  });

  it('not read by the source of the blocks are told once, and the connection stays closed until connect', async () => {
    const { server, a } = await setup();
    const waits: number[] = [];
    const b = connected(server, B, {
      blocks: { getRows: () => undefined },
      setTimer: (task, ms) => {
        waits.push(ms);
        setTimeout(task, 1);
      },
    });
    const errors: [unknown, ErrorSource][] = [];
    b.connection.onError((error, source) => errors.push([error, source]));
    // It names no `openFromSnapshot`, and builds the document from the batches
    await settle(server, a, b);
    expect(errors).toEqual([]);
    const waited = waits.length;
    server.resetOf(B, server.snapshot);
    await until(() => b.connection.status === 'closed');
    await idle(20);
    expect(b.connection.status).toBe('closed');
    expect(errors.map(([error, source]) => [(error as TsuzuriError).code, source])).toEqual([
      ['environment', 'snapshot'],
    ]);
    expect(waits).toHaveLength(waited);
    // What it held is as it was
    expect(b.replica.confirmed.getRecord(rid(A, 2))).toBeDefined();
    b.connection.connect();
    await settle(server, a, b);
    // A listener told of it that connects again is not closed
    server.snapshot = null;
    const c = connected(server, C, { blocks: { getRows: () => undefined } });
    await settle(server, c);
    c.connection.onError(() => {
      c.connection.close();
      c.connection.connect();
    });
    server.resetOf(C, { name: 'n1', serial: 1, summaryDigest: '' });
    await settle(server, a, c);
  });

  it('a file of a block that cannot be read ends the connection, which opens again', async () => {
    const { server, a, files } = await setup();
    const name = blockName(files);
    let first = true;
    const not = product(() => 'not');
    const b = connected(server, B, {
      blocks: storeThen(
        files,
        () => {},
        (n) => {
          const file = files.get(n);
          if (n !== name || !file || !first) return file;
          first = false;
          return broken(file);
        },
      ),
      openDocument: not.openDocument,
    });
    const errors: [unknown, ErrorSource][] = [];
    b.connection.onError((error, source) => errors.push([error, source]));
    await settle(server, a, b);
    expect(errors.map(([, source]) => source)).toEqual(['snapshot']);
    expect(not.calls).toEqual(['abandon', 'putBlock']);
    expect(server.received.filter((m) => m.type === 'hello' && m.writer === B)).toHaveLength(2);
    expect(b.replica.confirmed.getRecord(rid(A, 2))).toBeDefined();
  });

  for (const [action, manifest] of [
    ['close', 'unreadable'],
    ['connect', 'unreadable'],
    ['close', 'readable'],
    ['connect', 'readable'],
  ] as const) {
    it(`a ${action} while a manifest that is ${manifest} is read leaves the opening of then: nothing is told, and nothing of the product is called`, async () => {
      const { server, a, files } = await setup();
      const opened: (Snapshot | null)[] = [];
      let once = true;
      // A manifest that cannot be read: what fails in the opening left ends nothing. One that can:
      // the opening left goes no further
      const garbage = manifest === 'unreadable' ? new Uint8Array([1, 2, 3]) : files.get('n1');
      const b = connected(server, B, {
        blocks: storeThen(
          files,
          (name) => {
            if (name !== 'n1' || !once) return;
            once = false;
            if (action === 'close') b.connection.close();
            else b.connection.connect();
          },
          (name) => (name === 'n1' && once ? garbage : files.get(name)),
        ),
        openDocument: (snapshot) => {
          opened.push(snapshot);
          return product(() => 'not').openDocument(snapshot);
        },
      });
      // The opening left does not check the manifest it read: after a close the replica refuses
      // what it is given, and after a connect it checks the manifest of the connection it moved to
      // only
      let checks = 0;
      const check = b.replica.checkSnapshot.bind(b.replica);
      b.replica.checkSnapshot = (snapshot) => {
        checks++;
        if (action === 'close') throw new Error('the replica refuses the snapshot');
        check(snapshot);
      };
      const errors: [unknown, ErrorSource][] = [];
      b.connection.onError((error, source) => errors.push([error, source]));
      const statuses: string[] = [];
      b.connection.subscribeStatus((status) => statuses.push(status));
      // A closed connection does not settle: what follows the read of the manifest is waited for
      if (action === 'close') await until(() => !once && b.connection.status === 'closed');
      for (let i = 0; i < 10; i++) await idle();
      if (action === 'connect') await settle(server, a, b);
      expect(errors).toEqual([]);
      if (action === 'close') {
        expect(opened).toEqual([]);
        expect(checks).toBe(0);
        expect(b.connection.status).toBe('closed');
        return;
      }
      expect(checks).toBe(1);
      // The connection it moved to was not closed by the read of the connection before: it opened
      // the document once, from the manifest it read
      expect(statuses).not.toContain('offline');
      expect(opened).toHaveLength(1);
      expect(b.connection.status).toBe('online');
      expect(b.replica.confirmed.getRecord(rid(A, 2))).toBeDefined();
    });
  }

  it('a close while a file of a block is read gives the product nothing more', async () => {
    const { server, files } = await setup();
    const name = blockName(files);
    const calls: string[] = [];
    const b = connected(server, B, {
      blocks: storeThen(files, (n) => {
        if (n === name) b.connection.close();
      }),
      openDocument: (snapshot) => {
        const state = snapshotState(snapshot as Snapshot, DRAWING);
        return {
          putBlock: () => calls.push('putBlock'),
          finish: () => {
            calls.push('finish');
            return state;
          },
          abandon: () => calls.push('abandon'),
        };
      },
    });
    const errors: [unknown, ErrorSource][] = [];
    b.connection.onError((error, source) => errors.push([error, source]));
    // A closed connection does not settle: what follows the read of the block is waited for
    await until(() => b.connection.status === 'closed');
    for (let i = 0; i < 10; i++) await idle();
    expect(calls).toEqual(['abandon']);
    expect(errors).toEqual([]);
  });

  it('a product that throws as it reads one ends the connection, as a file that is not a block', async () => {
    const { server, a, files } = await setup();
    let first = true;
    const reads = product(() => {
      const way = first ? 'throws' : 'reads';
      first = false;
      return way;
    });
    const b = connected(server, B, { blocks: storeOf(files), openDocument: reads.openDocument });
    const errors: [unknown, ErrorSource][] = [];
    b.connection.onError((error, source) => errors.push([error, source]));
    await settle(server, a, b);
    expect(reads.calls).toEqual(['putBlockFile', 'abandon', 'putBlockFile']);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.[1]).toBe('snapshot');
    expect(server.received.filter((m) => m.type === 'hello' && m.writer === B)).toHaveLength(2);
    expect(b.replica.confirmed.getRecord(rid(A, 1))).toBeDefined();
  });

  it('a product that connects again as it throws is told the error, and the connection it moved to goes on', async () => {
    const { server, a, files } = await setup();
    let first = true;
    let moved = () => {};
    const reads = product(() => {
      const way = first ? 'throws' : 'reads';
      first = false;
      return way;
    });
    const b = connected(server, B, {
      blocks: storeOf(files),
      connect: false,
      openDocument: (snapshot) => {
        const opening = reads.openDocument(snapshot);
        const put = opening.putBlockFile;
        if (!put) return opening;
        return {
          ...opening,
          putBlockFile: (block, file, caches) => {
            moved();
            put(block, file, caches);
          },
        };
      },
    });
    moved = () => {
      moved = () => {};
      b.connection.connect();
    };
    const errors: [unknown, ErrorSource][] = [];
    b.connection.onError((error, source) => errors.push([error, source]));
    const statuses: string[] = [];
    b.connection.subscribeStatus((status) => statuses.push(status));
    b.connection.connect();
    await settle(server, a, b);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.[1]).toBe('snapshot');
    // Not ended by the error: the connection the product moved to went on
    expect(statuses).not.toContain('offline');
    expect(b.replica.confirmed.getRecord(rid(A, 1))).toBeDefined();
  });
});

describe('the maintenance of the sequencer', () => {
  it('is told as it comes, and is over once the connection closed, ended, or said hello again', async () => {
    const server = sequencer();
    const a = connected(server, A);
    await settle(server, a);
    const told: boolean[] = [];
    a.connection.subscribeMaintenance((on) => told.push(on));
    const sendWaiting = vi.spyOn(a.connection, 'sendWaiting');
    server.broadcast({ type: 'maintenance', on: true });
    await until(() => a.connection.maintenance);
    expect(sendWaiting).not.toHaveBeenCalled();
    server.broadcast({ type: 'maintenance', on: true });
    await server.delivered();
    expect(told).toEqual([true]);
    server.broadcast({ type: 'maintenance', on: false });
    await until(() => !a.connection.maintenance);
    expect(told).toEqual([true, false]);
    expect(sendWaiting).toHaveBeenCalledTimes(1);
    sendWaiting.mockRestore();
    // Closed
    server.broadcast({ type: 'maintenance', on: true });
    await until(() => a.connection.maintenance);
    a.connection.close();
    expect(a.connection.maintenance).toBe(false);
    expect(told).toEqual([true, false, true, false]);
    a.connection.connect();
    await settle(server, a);
    // Ended
    server.broadcast({ type: 'maintenance', on: true });
    await until(() => a.connection.maintenance);
    const atOffline: boolean[] = [];
    const stop = a.connection.subscribeStatus((status) => {
      if (status === 'offline') atOffline.push(a.connection.maintenance);
    });
    server.dropAll();
    await until(() => atOffline.length > 0);
    stop();
    expect(atOffline).toEqual([false]);
    await settle(server, a);
    // A hello on a new connection, with no end between
    server.broadcast({ type: 'maintenance', on: true });
    await until(() => a.connection.maintenance);
    const hellos = server.received.filter((m) => m.type === 'hello').length;
    a.connection.connect();
    await until(() => server.received.filter((m) => m.type === 'hello').length > hellos);
    expect(a.connection.maintenance).toBe(false);
    expect(told).toEqual([true, false, true, false, true, false, true, false]);
    await settle(server, a);
  });

  it('ended, is over before a message can be sent on the connection that ended', async () => {
    const server = sequencer();
    const a = connected(server, A);
    await settle(server, a);
    const sent: boolean[] = [];
    a.connection.subscribeMaintenance((on) => {
      if (!on) sent.push(a.connection.sendMessage({ type: 'extended', body: 'x' }));
    });
    server.broadcast({ type: 'maintenance', on: true });
    await until(() => a.connection.maintenance);
    server.dropAll();
    await until(() => sent.length > 0);
    expect(sent).toEqual([false]);
    await settle(server, a);
    expect(a.connection.sendMessage({ type: 'extended', body: 'y' })).toBe(true);
  });
});

describe('who wrote a batch received, and when the sequencer took it', () => {
  it('are those a batch of another writer holds, and none of an own batch applied at its acceptance', async () => {
    const server = sequencer({ attribution: { getNow: () => 1000 } });
    const a = connected(server, A, { user: 'ua' });
    const b = connected(server, B, { user: 'ub' });
    await settle(server, a, b);
    const atA: ReceivedBatch[] = [];
    const atB: ReceivedBatch[] = [];
    a.connection.onReceived((r) => atA.push(r));
    b.connection.onReceived((r) => atB.push(r));
    a.history.edit([layer(A, 1, 'W')]);
    await settle(server, a, b);
    expect(atB.map((r) => [r.acceptedAt, r.user])).toEqual([[1000, { id: 'ua', verified: true }]]);
    expect(atA.map((r) => r.own)).toEqual([true]);
    expect('acceptedAt' in (atA[0] as ReceivedBatch)).toBe(false);
    expect('user' in (atA[0] as ReceivedBatch)).toBe(false);
  });

  it('are those an own batch holds as it comes with its serial, and none when the sequencer stamps none', () => {
    const stamped = new MemorySequencer({ attribution: { getNow: () => 7 } });
    const c = new MemoryClient(stamped, { schema: DRAWING, writer: C, user: 'uc' });
    c.edit([layer(C, 1, 'W')]);
    c.send();
    c.receive();
    expect(c.received.map((r) => [r.own, r.acceptedAt, r.user])).toEqual([
      [true, 7, { id: 'uc', verified: true }],
    ]);
    const plain = new MemorySequencer();
    const d = new MemoryClient(plain, { schema: DRAWING, writer: C });
    d.edit([layer(C, 1, 'W')]);
    d.send();
    d.receive();
    expect(plain.log[0]).not.toHaveProperty('acceptedAt');
    expect(d.received[0]).not.toHaveProperty('acceptedAt');
    expect(d.received[0]).not.toHaveProperty('user');
  });
});
