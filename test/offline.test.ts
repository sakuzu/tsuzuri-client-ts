// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Offline (the protocol, section 17): the batches kept until they have their serials (in IndexedDB
 * on the web), an instance that sends what a closed instance left, the batches not saved kept for
 * the writer, and the writes of a client while its connection is down
 */

import { DateTime } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { Batch } from '../src/batch.js';
import { Connection } from '../src/connection.js';
import {
  acquireInstanceLock,
  openIndexedDBLocalBatchStore,
} from '../src/indexeddb-local-batch-store.js';
import { MemoryLocalBatchStore } from '../src/local-batch-store.js';
import { summarize } from '../src/summary.js';
import { createSocketTransport } from '../src/transport.js';
import { A, B, figure, L1, rid } from './scenarios/common.js';
import { connected, sequencer, settle, until } from './support/connected.js';
import { FakeIndexedDB, FakeLocks } from './support/fake-indexeddb.js';

const A2 = '1AAAAAAAAAAA2';

describe('the store of the batches in IndexedDB', () => {
  it('keeps the batches waiting and not saved, every value as it was written', async () => {
    const idb = new FakeIndexedDB();
    const store = await openIndexedDBLocalBatchStore({ name: 'doc', indexedDB: idb.factory });
    const batch = (n: number): Batch => ({
      writer: A,
      batchNumber: n,
      seen: 3,
      purpose: 'edit',
      operations: [
        {
          type: 'set',
          id: `${A}-1`,
          field: 'p.at',
          value: new DateTime(1_700_000_000, 5, 'offset', 540),
        },
      ],
    });
    await store.put(batch(1));
    await store.put(batch(2));
    await store.putFailed({ batch: batch(2), reason: 'cycle' });
    await store.delete(A, 1);
    await store.put(batch(3));
    const again = await openIndexedDBLocalBatchStore({ name: 'doc', indexedDB: idb.factory });
    const contents = await again.list();
    expect(contents.waiting).toEqual([batch(3)]);
    expect(contents.waiting[0]?.operations[0]).toMatchObject({ value: expect.any(DateTime) });
    expect(contents.failed).toEqual([{ batch: batch(2), reason: 'cycle' }]);
    await again.deleteFailed(A, 2);
    expect((await store.list()).failed).toEqual([]);
  });

  it('lets one instance at a time hold the store of a document', async () => {
    const locks = new FakeLocks();
    const first = await acquireInstanceLock('doc', { locks });
    expect(first).not.toBeNull();
    expect(await acquireInstanceLock('doc', { locks })).toBeNull();
    const waiting = acquireInstanceLock('doc', { locks, wait: true });
    first?.release();
    const next = await waiting;
    expect(next).not.toBeNull();
    await next?.release();
    expect(await acquireInstanceLock('doc', { locks })).not.toBeNull();
  });
});

describe('a client that was not connected', () => {
  it('keeps its batches until they have their serials, and the next instance sends what a closed one left', async () => {
    const server = sequencer();
    const idb = new FakeIndexedDB();
    const store = await openIndexedDBLocalBatchStore({ name: 'doc', indexedDB: idb.factory });
    const a = connected(server, A, { localBatches: store });
    const b = connected(server, B);
    await settle(server, a, b);
    server.dropAll();
    a.connection.close();
    const id = rid(A, 1);
    a.history.edit([figure(id, L1, 'V')]);
    a.history.edit([{ type: 'set', id, field: 'p.name', value: 'offline' }]);
    a.connection.sendWaiting();
    // The writes of the local store are asynchronous, as those of IndexedDB are
    await until(async () => (await store.list()).waiting.length === 2);
    expect((await store.list()).waiting.map((x) => x.batchNumber)).toEqual([1, 2]);
    // The instance is gone; the next one takes the lock, and sends the batches under their writer
    const reopened = await openIndexedDBLocalBatchStore({ name: 'doc', indexedDB: idb.factory });
    const left = await reopened.list();
    const a2 = connected(server, A2, { localBatches: reopened, adopted: left.waiting });
    await settle(server, a2, b);
    await until(async () => (await reopened.list()).waiting.length === 0);
    expect(server.received.filter((m) => m.type === 'hello').at(-1)?.adopt).toEqual([A]);
    expect(b.replica.confirmed.getRecord(id)?.fields.get('p.name')).toBe('offline');
    expect(summarize(a2.replica.confirmed)).toEqual(summarize(b.replica.confirmed));
  });

  it('applies the rest of a batch whose move into a layer deleted meanwhile is skipped', async () => {
    const server = sequencer();
    const pending = new MemoryLocalBatchStore();
    const a = connected(server, A, { localBatches: pending });
    const b = connected(server, B);
    const l2 = rid(A, 1);
    const id = rid(A, 2);
    await settle(server, a, b);
    a.history.edit([{ type: 'create', id: l2, kind: 'layer', place: { parent: null, key: 'W' } }]);
    a.history.edit([figure(id, L1, 'V')]);
    await settle(server, a, b);
    server.dropAll();
    a.connection.close();
    a.replica.setMark('offline', true);
    // The move is applied only when the record and the layer are live: it is skipped alone
    // (notLive), and the record stays in its layer
    a.history.edit([{ type: 'place', id, parent: l2, key: 'V' }]);
    b.history.edit([{ type: 'delete', id: l2 }]);
    await settle(server, b);
    // The same replica connects again, on a new connection
    a.replica.setMark('offline', false);
    const connection = new Connection({
      replica: a.replica,
      transport: createSocketTransport({ url: 'ws://sequencer', createSocket: server.socketOf() }),
      document: 'doc',
      getCredential: () => 'token',
      localBatches: pending,
      setTimer: (task) => setTimeout(task, 1),
    });
    connection.connect();
    await until(
      () => connection.status === 'online' && a.replica.confirmed.serial === server.hub.log.length,
    );
    connection.sendWaiting();
    await until(() => a.replica.waiting.length === 0);
    await until(async () => (await pending.list()).waiting.length === 0);
    expect(a.replica.failed).toEqual([]);
    expect(a.replica.unapplied.flatMap((u) => u.operations.map((o) => o.status))).toEqual([
      'notLive',
    ]);
    expect(a.replica.confirmed.getRecord(id)?.place?.parent).toBe(L1);
    await settle(server, b);
    expect(summarize(a.replica.confirmed)).toEqual(summarize(b.replica.confirmed));
    connection.close();
  });

  it('keeps a batch that cannot be saved for the writer, in the store too', async () => {
    const server = sequencer();
    const pending = new MemoryLocalBatchStore();
    const a = connected(server, A, { localBatches: pending });
    const b = connected(server, B);
    await settle(server, a, b);
    a.history.edit([figure(rid(A, 1), L1, 'V')]);
    const batch = a.replica.waiting[0]?.batchNumber as number;
    a.replica.refuse(batch, false, 'invalid');
    a.connection.sendWaiting();
    await settle(server, a, b);
    await until(async () => (await pending.list()).failed.length > 0);
    expect(a.replica.failed.map((f) => f.reason)).toEqual(['invalid']);
    expect((await pending.list()).failed.map((f) => f.reason)).toEqual(['invalid']);
    expect((await pending.list()).waiting).toEqual([]);
    expect(summarize(a.replica.confirmed)).toEqual(summarize(b.replica.confirmed));
  });
});

describe('the writes of a client while its connection is down', () => {
  it('keeps them, sends them once it connects again, and they take effect on arrival', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    const id = rid(A, 1);
    await settle(server, a, b);
    a.history.edit([figure(id, L1, 'V', { 'p.n': 1 })]);
    await settle(server, a, b);
    server.dropAll();
    // While it is down, A writes: the batch waits, and shows over the confirmed state
    a.history.edit([{ type: 'set', id, field: 'p.n', value: 2 }]);
    a.connection.sendWaiting();
    expect(a.replica.waiting).toHaveLength(1);
    expect(a.replica.shown.getRecord(id)?.fields.get('p.n')).toBe(2);
    await settle(server, a, b);
    // Sent once it connected again, the write is applied with its serial on both
    expect(a.replica.confirmed.getRecord(id)?.fields.get('p.n')).toBe(2);
    expect(summarize(a.replica.confirmed)).toEqual(summarize(b.replica.confirmed));
  });
});
