// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Clients connected to a sequencer that speaks the messages of the protocol over fake WebSockets:
 * in the thread of the client, and through the Worker of the socket
 */

import { DateTime, type Value } from '@sakuzu/tabane';
import { describe, expect, it, vi } from 'vitest';
import type { Operation } from '../src/batch.js';
import { type Closing, Connection, type ErrorSource } from '../src/connection.js';
import { MemoryLocalBatchStore } from '../src/local-batch-store.js';
import { Replica } from '../src/replica.js';
import { createSocketTransport } from '../src/transport.js';
import type { Message } from '../src/wire.js';
import { A, B, DRAWING, figure, L1, rid, square } from './scenarios/common.js';
import {
  connected,
  DOCUMENT,
  idle,
  sequencer,
  settle,
  until,
  workerOf,
} from './support/connected.js';
import { OPENINGS, openingOptions } from './support/openings.js';

const fieldsOf = (c: { replica: { confirmed: { getRecord(id: string): unknown } } }, id: string) =>
  (c.replica.confirmed.getRecord(id) as { fields: Map<string, Value> } | undefined)?.fields;

describe('a connection to a sequencer', () => {
  it('sends the batches of each client and applies the others in the order of their serials', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    expect(b.replica.confirmed.getRecord(L1)).toBeDefined();
    const id = rid(A, 1);
    a.history.edit([figure(id, L1, 'V', { geometry: square() })]);
    await settle(server, a, b);
    a.history.edit([{ type: 'set', id, field: 'p.name', value: 'a' }]);
    b.history.edit([{ type: 'set', id, field: 's.color', value: 'red' }]);
    await settle(server, a, b);
    expect(fieldsOf(a, id)?.get('p.name')).toBe('a');
    expect(fieldsOf(a, id)?.get('s.color')).toBe('red');
    expect(fieldsOf(b, id)).toEqual(fieldsOf(a, id));
    // Every batch came back with its serial, in order
    expect(a.replica.confirmed.serial).toBe(server.hub.log.length);
  });

  it('names openFromSnapshot in its hello when the source of the blocks reads the files of a snapshot', async () => {
    const server = sequencer();
    const hello = async (
      blocks: ConstructorParameters<typeof Connection>[0]['blocks'],
      capabilities?: readonly string[],
    ) => {
      const before = server.received.length;
      const c = new Connection({
        replica: new Replica({ schema: DRAWING, writer: A }),
        transport: createSocketTransport({
          url: 'ws://sequencer',
          createSocket: server.socketOf(),
        }),
        document: DOCUMENT,
        getCredential: () => 'token',
        ...(capabilities && { capabilities }),
        ...(blocks && { blocks }),
      });
      c.connect();
      await until(() => server.received.slice(before).some((m) => m.type === 'hello'));
      const sent = server.received.slice(before).find((m) => m.type === 'hello');
      c.close();
      return sent?.capabilities;
    };
    const reads = { getRows: () => undefined, readFiles: async () => {} };
    expect(await hello(reads, ['presence'])).toEqual(['presence', 'openFromSnapshot']);
    // A source that does not read the files of a snapshot: the replica builds from the batches
    expect(await hello({ getRows: () => undefined }, ['presence'])).toEqual(['presence']);
    expect(await hello(undefined)).toEqual([]);
    // Named by the product too, it is named once, and only on the condition of the connection
    expect(await hello(reads, ['openFromSnapshot', 'presence'])).toEqual([
      'presence',
      'openFromSnapshot',
    ]);
    expect(await hello({ getRows: () => undefined }, ['openFromSnapshot', 'presence'])).toEqual([
      'presence',
    ]);
  });

  it('connects again when the connection ends, and sends what was written meanwhile', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    const statuses: string[] = [];
    a.connection.subscribeStatus((status) => statuses.push(status));
    server.dropAll();
    const id = rid(A, 1);
    a.history.edit([figure(id, L1, 'V')]);
    b.history.edit([{ type: 'set', id: L1, field: 'name', value: 'L' }]);
    await settle(server, a, b);
    expect(b.replica.confirmed.getRecord(id)).toBeDefined();
    expect(fieldsOf(a, L1)?.get('name')).toBe('L');
    expect(server.received.filter((m) => m.type === 'hello')).toHaveLength(4);
    expect(statuses).toEqual(['offline', 'connecting', 'catchingUp', 'online']);
  });

  it('waits a doubled time and a random part of as much, within 30 seconds', async () => {
    const waitsWith = async (random: number): Promise<number[]> => {
      vi.spyOn(Math, 'random').mockReturnValue(random);
      const waits: number[] = [];
      const c = connected(sequencer(), A, {
        getCredential: () => Promise.reject(new Error('no ticket')),
        setTimer: (task, ms) => {
          waits.push(ms);
          setTimeout(task, 0);
        },
      });
      // What the credential throws is told to a listener (or else written to the console)
      c.connection.onError(() => undefined);
      await until(() => waits.length >= 7);
      c.connection.close();
      return waits.slice(0, 7);
    };
    try {
      expect(await waitsWith(0)).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
      expect(await waitsWith(0.5)).toEqual([1500, 3000, 6000, 12_000, 24_000, 30_000, 30_000]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('waits the time a closing tells before connecting again, for that connection only', async () => {
    const server = sequencer();
    const waits: number[] = [];
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const c = connected(server, A, {
      setTimer: (task, ms) => {
        waits.push(ms);
        setTimeout(task, 0);
      },
    });
    try {
      await settle(server, c);
      const dropAfter = async (closing: Message): Promise<void> => {
        const closed = new Promise<void>((resolve) => {
          const stop = c.connection.onClosing(() => {
            stop();
            resolve();
          });
        });
        server.broadcast(closing);
        await closed;
        server.dropAll();
        await settle(server, c);
      };
      await dropAfter({ type: 'closing', reason: 'full', retryable: true, retryAfter: 7000 });
      expect(waits).toEqual([7000]);
      // A shorter time does not bring the wait forward
      await dropAfter({ type: 'closing', reason: 'full', retryable: true, retryAfter: 10 });
      expect(waits).toEqual([7000, 1000]);
      await dropAfter({ type: 'closing', reason: 'shutdown', retryable: true });
      expect(waits).toEqual([7000, 1000, 1000]);
      server.dropAll();
      await settle(server, c);
      expect(waits).toEqual([7000, 1000, 1000, 1000]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('reads the address once the credential came, at every connection', async () => {
    const server = sequencer();
    let ticket = 0;
    const opened: string[] = [];
    const socket = server.socketOf();
    const c = connected(server, A, {
      transport: createSocketTransport({
        url: () => `ws://sequencer-${ticket}`,
        createSocket: (url, protocols) => {
          opened.push(url);
          return socket(url, protocols);
        },
      }),
      getCredential: async () => {
        ticket++;
        return 'token';
      },
    });
    await settle(server, c);
    server.dropAll();
    await settle(server, c);
    expect(opened).toEqual(['ws://sequencer-1', 'ws://sequencer-2']);
  });

  it('reads an address a promise gives, at every connection', async () => {
    const server = sequencer();
    let asked = 0;
    const opened: string[] = [];
    const socket = server.socketOf();
    const c = connected(server, A, {
      transport: createSocketTransport({
        url: async () => {
          asked++;
          await idle(1);
          return `ws://sequencer-${asked}`;
        },
        createSocket: (url, protocols) => {
          opened.push(url);
          return socket(url, protocols);
        },
      }),
    });
    await settle(server, c);
    server.dropAll();
    await settle(server, c);
    expect(opened).toEqual(['ws://sequencer-1', 'ws://sequencer-2']);
  });

  it('tells the listeners of the errors what the credential throws, and connects again', async () => {
    const server = sequencer();
    const thrown = new Error('no ticket');
    const rejected = new Error('the ticket was refused');
    let asked = 0;
    const c = connected(server, A, {
      connect: false,
      getCredential: () => {
        asked++;
        if (asked === 1) throw thrown;
        if (asked === 2) return Promise.reject(rejected);
        return 'token';
      },
    });
    const errors: unknown[] = [];
    c.connection.onError((error) => errors.push(error));
    c.connection.connect();
    await settle(server, c);
    expect(errors).toEqual([thrown, rejected]);
    expect(server.received.filter((m) => m.type === 'hello')).toHaveLength(1);
  });

  it('tells the listeners of the errors what the address and the socket throw, and connects again', async () => {
    const server = sequencer();
    const thrown = new Error('no address');
    const rejected = new Error('the address was refused');
    const unmade = new SyntaxError('not an address of a WebSocket');
    const socket = server.socketOf();
    let asked = 0;
    const c = connected(server, A, {
      connect: false,
      transport: createSocketTransport({
        url: () => {
          asked++;
          if (asked === 1) throw thrown;
          if (asked === 2) return Promise.reject(rejected);
          return asked === 3 ? 'ws://bad' : 'ws://sequencer';
        },
        createSocket: (url, protocols) => {
          if (url === 'ws://bad') throw unmade;
          return socket(url, protocols);
        },
      }),
    });
    const errors: unknown[] = [];
    c.connection.onError((error) => errors.push(error));
    c.connection.connect();
    await settle(server, c);
    expect(errors).toEqual([thrown, rejected, unmade]);
    expect(server.received.filter((m) => m.type === 'hello')).toHaveLength(1);
  });

  it.each(OPENINGS)(
    'tells the listeners of the errors where each came from, a snapshot opened %s',
    async (form) => {
      /** What the listener of a connection was told, the connection closed at the first */
      const toldOf = (connection: Connection): [unknown, ErrorSource][] => {
        const told: [unknown, ErrorSource][] = [];
        connection.onError((error, source) => {
          told.push([error, source]);
          connection.close();
        });
        return told;
      };
      const server = sequencer();
      // The credential
      const credential = new Error('no ticket');
      const a = connected(server, A, {
        connect: false,
        getCredential: () => {
          throw credential;
        },
      });
      const byCredential = toldOf(a.connection);
      a.connection.connect();
      // The address of the transport, and its socket
      const address = new Error('no address');
      const b = connected(server, B, {
        connect: false,
        transport: createSocketTransport({
          url: () => Promise.reject(address),
          createSocket: server.socketOf(),
        }),
      });
      const byAddress = toldOf(b.connection);
      b.connection.connect();
      const socket = new SyntaxError('not an address of a WebSocket');
      const c = connected(server, A, {
        connect: false,
        transport: createSocketTransport({
          url: 'ws://bad',
          createSocket: () => {
            throw socket;
          },
        }),
      });
      const bySocket = toldOf(c.connection);
      c.connection.connect();
      // A write of the local store
      const write = new Error('the store is full');
      const store = new MemoryLocalBatchStore();
      store.put = () => Promise.reject(write);
      const d = connected(server, B, { connect: false, localBatches: store });
      const byStore = toldOf(d.connection);
      d.history.edit([
        { type: 'create', id: rid(B, 1), kind: 'layer', place: { parent: null, key: 'W' } },
      ]);
      d.connection.sendWaiting();
      // An opening of a snapshot: its manifest is not one
      const named = sequencer();
      named.snapshot = { name: 'manifest', serial: 2, summaryDigest: 'digest' };
      const e = new Connection({
        replica: new Replica({ schema: DRAWING, writer: A }),
        transport: createSocketTransport({ url: 'ws://sequencer', createSocket: named.socketOf() }),
        document: DOCUMENT,
        getCredential: () => 'token',
        blocks: {
          getRows: () => undefined,
          readFiles: async (names, take) => {
            for (const name of names) await take(name, new Uint8Array([1, 2, 3]), []);
          },
        },
        setTimer: (task) => setTimeout(task, 1),
        ...openingOptions(form, DRAWING),
      });
      const bySnapshot = toldOf(e);
      e.connect();
      await until(() =>
        [byCredential, byAddress, bySocket, byStore, bySnapshot].every((told) => told.length > 0),
      );
      await idle(20);
      expect(byCredential).toEqual([[credential, 'credential']]);
      expect(byAddress).toEqual([[address, 'transport']]);
      expect(bySocket).toEqual([[socket, 'transport']]);
      expect(byStore).toEqual([[write, 'localBatches']]);
      expect(bySnapshot).toHaveLength(1);
      expect(bySnapshot[0]?.[1]).toBe('snapshot');
      expect(bySnapshot[0]?.[0]).toBeInstanceOf(Error);
    },
  );

  it('sends a batch refused for a while again, and keeps the read-only the sequencer tells', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    server.maintenance = true;
    const id = rid(A, 1);
    a.history.edit([figure(id, L1, 'V')]);
    a.connection.sendWaiting();
    // The batch reached the sequencer, and its refusal came back
    await until(() => server.received.some((m) => m.type === 'batch') && server.inFlight === 0);
    expect(a.replica.waiting).toHaveLength(1);
    server.maintenance = false;
    await settle(server, a, b);
    expect(b.replica.confirmed.getRecord(id)).toBeDefined();
    server.broadcast({ type: 'permission', readOnly: true });
    await until(() => b.connection.readOnly);
  });

  it('carries the messages through the Worker of the socket, every value as it was', async () => {
    const server = sequencer();
    const a = connected(server, A, { transport: workerOf(server) });
    const b = connected(server, B);
    await settle(server, a, b);
    const at = new DateTime(1_700_000_000, 0, 'offset', 540);
    const id = rid(B, 1);
    b.history.edit([figure(id, L1, 'V', { 'p.at': at })]);
    await settle(server, a, b);
    expect(fieldsOf(a, id)?.get('p.at')).toEqual(at);
    a.history.edit([{ type: 'set', id, field: 'p.by', value: 'a' }]);
    await settle(server, a, b);
    expect(fieldsOf(b, id)?.get('p.by')).toBe('a');
    expect(fieldsOf(b, id)?.get('p.at')).toEqual(at);
  });

  it('takes a new writer id when its own is refused as in use twice in a row, and connects with it', async () => {
    const server = sequencer();
    const a = connected(server, B);
    await settle(server, a);
    // Whichever connection sends them, the batches of the writer are refused
    const take = server.take.bind(server);
    server.take = (from, batch) => {
      if (batch.writer !== A) return take(from, batch);
      const { writer, batchNumber } = batch;
      from.send({
        type: 'refused',
        writer,
        batchNumber,
        retryable: false,
        reason: 'writerInUse',
      });
    };
    const twin = connected(server, A, { connect: false });
    const made = rid(A, 1);
    // Written before it connected: a layer at the root
    const op: Operation = {
      type: 'create',
      id: made,
      kind: 'layer',
      place: { parent: null, key: 'W' },
    };
    twin.history.edit([op]);
    twin.connection.connect();
    await settle(server, a, twin);
    const writer = twin.replica.writer;
    expect(writer).not.toBe(A);
    const hellos = server.received.filter((m) => m.type === 'hello').map((m) => m.writer);
    expect(hellos).toEqual([B, A, A, writer]);
    // The record it made has the id of its new writer, on both
    const again = rid(writer, 1);
    expect(a.replica.confirmed.getRecord(again)).toBeDefined();
    expect(twin.replica.confirmed.getRecord(again)).toBeDefined();
    expect(twin.replica.confirmed.getRecord(made)).toBeUndefined();
  });

  it('tells the read-only the sequencer gives, and a closing with its reason', async () => {
    const server = sequencer();
    server.readOnly = true;
    const a = connected(server, A);
    expect(a.connection.readOnly).toBe(false);
    const told: boolean[] = [];
    a.connection.subscribeReadOnly((readOnly) => told.push(readOnly));
    await until(() => a.connection.readOnly);
    server.broadcast({ type: 'permission', readOnly: false });
    await until(() => !a.connection.readOnly);
    expect(told).toEqual([true, false]);
    const closings: Closing[] = [];
    a.connection.onClosing((closing) => closings.push(closing));
    server.broadcast({ type: 'closing', reason: 'permission', retryable: false });
    await until(() => closings.length > 0);
    expect(closings).toEqual([{ reason: 'permission', retryable: false }]);
    expect(a.connection.status).toBe('closed');
  });

  it('keeps a batch refused for good for its writer, and a refusal tells the limit', async () => {
    const server = sequencer();
    const a = connected(server, A);
    await settle(server, a);
    server.batchBytes = 300;
    server.dropAll();
    await until(
      () => a.connection.status === 'online' && a.connection.welcome?.limits.batchBytes === 300,
    );
    const refusals: Message[] = [];
    const reshown: string[] = [];
    a.connection.onRefusal((r) => {
      refusals.push(r.message);
      reshown.push(...(r.reshown?.records ?? []));
    });
    a.replica.write([figure(rid(A, 1), L1, 'V', { 'p.text': 'x'.repeat(400) })]);
    a.connection.sendWaiting();
    await until(() => refusals.length > 0);
    expect(refusals[0]).toMatchObject({ reason: 'limit', retryable: false, limit: 'batchBytes' });
    expect(a.replica.waiting).toHaveLength(0);
    expect(a.replica.failed.map((f) => f.reason)).toEqual(['limit']);
    expect(reshown).toEqual([rid(A, 1)]);
  });

  it('sends the batches after a refused one as they are (the protocol, section 11.6)', async () => {
    const server = sequencer();
    const a = connected(server, A);
    await settle(server, a);
    a.replica.write([figure(rid(A, 1), L1, 'V'), figure(rid(A, 2), L1, 'W')]);
    a.connection.sendWaiting();
    await settle(server, a);
    server.batchBytes = 300;
    server.dropAll();
    await until(
      () => a.connection.status === 'online' && a.connection.welcome?.limits.batchBytes === 300,
    );
    a.replica.write([{ type: 'set', id: rid(A, 1), field: 'p.text', value: 'x'.repeat(400) }]);
    // It writes the record the refused batch wrote, and another
    const after = a.replica.write([
      { type: 'set', id: rid(A, 1), field: 'p.other', value: 'a' },
      { type: 'set', id: rid(A, 2), field: 'p.other', value: 'b' },
    ]);
    a.connection.sendWaiting();
    await until(() => a.replica.failed.length > 0 && a.replica.waiting.length === 0);
    expect(server.hub.log.at(-1)?.operations).toEqual(after.operations);
    const value = (id: string, field: string) =>
      a.replica.confirmed.getRecord(id)?.fields.get(field);
    expect(value(rid(A, 1), 'p.text')).toBeUndefined();
    expect(value(rid(A, 1), 'p.other')).toBe('a');
    expect(value(rid(A, 2), 'p.other')).toBe('b');
  });
});

describe('a connect while the connection is open, or waits to connect again', () => {
  /** A client whose waits are kept to be run by the test, and the sockets it made */
  function held(credential?: () => string | Promise<string>) {
    const server = sequencer();
    const made: string[] = [];
    const socket = server.socketOf();
    const waits: (() => void)[] = [];
    const c = connected(server, A, {
      transport: createSocketTransport({
        url: 'ws://sequencer',
        createSocket: (url, protocols) => {
          made.push(url);
          return socket(url, protocols);
        },
      }),
      ...(credential && { getCredential: credential }),
      setTimer: (task) => {
        waits.push(task);
      },
    });
    return { server, made, waits, c };
  }

  it('leaves the wait it began once a connect opened the connection meanwhile', async () => {
    const { server, made, waits, c } = held();
    await settle(server, c);
    server.dropAll();
    await until(() => c.connection.status === 'offline' && waits.length === 1);
    c.connection.connect();
    await settle(server, c);
    expect(made).toHaveLength(2);
    // The wait passes after the connection opened: it opens no other
    (waits.pop() as () => void)();
    await server.delivered();
    await idle(20);
    expect(c.connection.status).toBe('online');
    expect(made).toHaveLength(2);
    expect(server.received.filter((m) => m.type === 'hello')).toHaveLength(2);
  });

  it('leaves the credential of a connect when the connection before ends meanwhile, and opens after the wait', async () => {
    let holding = false;
    const gives: ((credential: string) => void)[] = [];
    const { server, made, waits, c } = held(() =>
      holding
        ? new Promise<string>((resolve) => {
            gives.push(resolve);
          })
        : 'token',
    );
    await settle(server, c);
    holding = true;
    c.connection.connect();
    expect(gives).toHaveLength(1);
    server.dropAll();
    await until(() => c.connection.status === 'offline' && waits.length === 1);
    gives[0]?.('token');
    await idle(20);
    expect(made).toHaveLength(1);
    expect(c.connection.status).toBe('offline');
    holding = false;
    (waits.pop() as () => void)();
    await settle(server, c);
    expect(made).toHaveLength(2);
    expect(server.received.filter((m) => m.type === 'hello')).toHaveLength(2);
  });
});
