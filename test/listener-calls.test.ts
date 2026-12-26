// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A listener of a connection, or of its presence, that closes or connects the connection: it does
 * as a call from outside does then, and what the connection was doing when it told the listener is
 * left
 *
 * A script runs a connection through every way it tells what is outside it. It runs once with
 * listeners that do nothing, which lists their calls; then once for each call, whose listener
 * closes the connection, connects it, or closes and connects it, over a transport that tells its
 * end later and over one that tells it as it is closed.
 */

import { packFile, writeManifest } from '@sakuzu/tabane';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Operation, SequencedBatch } from '../src/batch.js';
import { Connection, type ConnectionStatus, type SnapshotReference } from '../src/connection.js';
import { MemoryLocalBatchStore } from '../src/local-batch-store.js';
import { Presence } from '../src/presence.js';
import { type ReceivedBatch, Replica } from '../src/replica.js';
import { createSocketTransport, type Transport, type TransportListener } from '../src/transport.js';
import type { Message } from '../src/wire.js';
import { B, DRAWING, rid, A as WRITER } from './scenarios/common.js';
import { connected, DOCUMENT, sequencer } from './support/connected.js';
import { OPENINGS, type OpeningForm, openingOptions } from './support/openings.js';

type Action = 'close' | 'connect' | 'closeConnect';
type Ending = 'later' | 'atOnce';

/** The longest the clock is moved on at the end of a run (ms) */
const AFTER = 120_000;

/** The listeners of a connection, by the names of the methods that subscribe them */
const SUBSCRIBERS = Object.getOwnPropertyNames(Connection.prototype).filter((name) =>
  /^(subscribe|on)(?!Adopted)[A-Z]/.test(name),
);

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** What a run saw */
interface Seen {
  /** The calls of the listeners, in order: the name of the listener and, for the status, its value */
  readonly calls: string[];
  /** The statuses told, in order */
  readonly statuses: ConnectionStatus[];
  /** The statuses told once the listener acted */
  readonly statusesAfter: ConnectionStatus[];
  /** The status when the listener acted, and once the connection went on from it */
  statusAtHook: ConnectionStatus | null;
  statusOnceGoneOn: ConnectionStatus | null;
  /** The transports opened, the credentials asked, the presences told connected, in all */
  opens: number;
  asks: number;
  /** The same, once the listener acted */
  opensAfter: number;
  asksAfter: number;
  connectedAfter: number;
  /** The waits the connection set once the listener acted */
  waitsAfter: number;
  /** The messages sent once the listener acted */
  readonly sentAfter: Message[];
}

/** The ways the script makes a step fail, each once */
interface Faults {
  credential: 'token' | 'throw' | 'never';
  url: 'ok' | 'throw';
  store: boolean;
  closingAtOpen: boolean;
  /**
   * How the files of a snapshot are read, by name, a reading each: what is not a manifest, or the
   * manifest after a while (the manifest at once when none is left)
   */
  readonly reads: Map<string, ('garbage' | 'slow')[]>;
}

/** Runs the script; at the call `hook.at` of a listener, the listener does `hook.action` */
async function run(
  form: OpeningForm,
  ending: Ending,
  hook?: { readonly at: number; readonly action: Action },
) {
  const server = sequencer();
  const faults: Faults = {
    credential: 'token',
    url: 'ok',
    store: false,
    closingAtOpen: false,
    reads: new Map(),
  };
  const seen: Seen = {
    calls: [],
    statuses: [],
    statusesAfter: [],
    statusAtHook: null,
    statusOnceGoneOn: null,
    opens: 0,
    asks: 0,
    opensAfter: 0,
    asksAfter: 0,
    connectedAfter: 0,
    waitsAfter: 0,
    sentAfter: [],
  };
  let acted = false;
  /** Whether the script goes on with what it does to the connection itself */
  let halted = false;
  const clearFaults = () => {
    faults.credential = 'token';
    faults.url = 'ok';
    faults.store = false;
    faults.closingAtOpen = false;
    faults.reads.clear();
    server.maintenance = false;
    server.batchBytes = 0;
  };

  // The snapshots the store of blocks reads
  const manifests = new Map<string, Uint8Array>();
  const snapshotAt = (name: string, ahead = 0): SnapshotReference => {
    const serial = server.hub.log.length + ahead;
    const summaryDigest = `digest-${name}`;
    manifests.set(
      name,
      packFile(
        writeManifest({
          coordinateSystem: { system: 'plane' },
          partition: { type: 'order' },
          blocks: [],
          extra: {
            serial,
            inlineRecords: [],
            inlineBulkRecords: [],
            blockStates: [],
            blockKinds: [],
            summaryDigests: [],
            summaryDigest,
          },
        }),
      ),
    );
    return { name, serial, summaryDigest };
  };

  /** What the replica throws as it receives the next batch, once (a replica that waits) */
  const refusal = new Error('the replica waits');
  let refuseNext = false;
  const replica = new (class extends Replica {
    override receive(b: SequencedBatch): ReceivedBatch {
      if (refuseNext) {
        refuseNext = false;
        throw refusal;
      }
      return super.receive(b);
    }
  })({ schema: DRAWING, writer: WRITER });
  const presence = new Presence({
    getConfirmedSerial: () => replica.confirmed.serial,
    getWriter: () => replica.writer,
  });
  const connectedOf = presence.connect.bind(presence);
  presence.connect = (link, terms) => {
    if (acted) seen.connectedAfter++;
    connectedOf(link, terms);
  };
  const store = new MemoryLocalBatchStore();
  const put = store.put.bind(store);
  store.put = (batch) => {
    if (!faults.store) return put(batch);
    faults.store = false;
    return Promise.reject(new Error('the store is full'));
  };
  const inner = createSocketTransport({
    url: () => {
      if (faults.url === 'ok') return 'ws://sequencer';
      faults.url = 'ok';
      throw new Error('no address');
    },
    createSocket: server.socketOf(),
  });
  let current: TransportListener | null = null;
  const transport: Transport = {
    open: (listener, time) => {
      seen.opens++;
      if (acted) seen.opensAfter++;
      const wrapped: TransportListener = {
        onOpen: () => {
          listener.onOpen();
          if (!faults.closingAtOpen) return;
          faults.closingAtOpen = false;
          listener.onMessage({ type: 'closing', reason: 'permission', retryable: false }, 0, []);
        },
        onMessage: (message, bytes, writers) => {
          // What the replica throws goes to the transport: the frames after it are read on
          try {
            listener.onMessage(message, bytes, writers);
          } catch (error) {
            if (error !== refusal) throw error;
          }
        },
        onError: (error) => listener.onError?.(error),
        onClose: (code, reason) => {
          if (current === wrapped) current = null;
          listener.onClose(code, reason);
        },
      };
      current = wrapped;
      inner.open(wrapped, time);
    },
    send: (message) => {
      if (acted) seen.sentAfter.push(message);
      inner.send(message);
    },
    close: () => {
      const listener = current;
      current = null;
      inner.close();
      if (!listener) return;
      if (ending === 'atOnce') listener.onClose(1000, '');
      else setTimeout(() => listener.onClose(1000, ''), 0);
    },
  };
  const connection = new Connection({
    replica,
    transport,
    document: DOCUMENT,
    getCredential: () => {
      seen.asks++;
      if (acted) seen.asksAfter++;
      const credential = faults.credential;
      faults.credential = 'token';
      if (credential === 'throw') throw new Error('no ticket');
      if (credential === 'never') return new Promise<string>(() => undefined);
      return 'token';
    },
    capabilities: ['presence'],
    presence,
    blocks: {
      getRows: () => undefined,
      readFiles: async (names, take) => {
        for (const name of names) {
          const how = faults.reads.get(name)?.shift();
          if (how === 'garbage') {
            await take(name, new Uint8Array([1, 2, 3]), []);
            continue;
          }
          if (how === 'slow') await new Promise((resolve) => setTimeout(resolve, 300));
          const content = manifests.get(name);
          if (content) await take(name, content, []);
        }
      },
    },
    localBatches: store,
    setTimer: (task, ms) => {
      if (acted) seen.waitsAfter++;
      setTimeout(task, ms);
    },
    ...openingOptions(form, DRAWING),
  });

  const record = (call: string) => {
    seen.calls.push(call);
    if (!hook || acted || seen.calls.length - 1 !== hook.at) return;
    acted = true;
    seen.statusAtHook = connection.status;
    // The script does no more once the listener closed the connection. What it made to fail is
    // left to fail when the listener only closes it, so that what the connection was doing shows
    if (hook.action !== 'connect') halted = true;
    if (hook.action === 'closeConnect') clearFaults();
    if (hook.action !== 'connect') connection.close();
    if (hook.action !== 'close') connection.connect();
    queueMicrotask(() => {
      seen.statusOnceGoneOn = connection.status;
    });
  };
  for (const name of SUBSCRIBERS) {
    const subscribe = (connection as unknown as Record<string, (l: (v: unknown) => void) => void>)[
      name
    ] as (l: (v: unknown) => void) => void;
    subscribe.call(connection, (value: unknown) => {
      if (name === 'subscribeStatus') {
        const status = value as ConnectionStatus;
        seen.statuses.push(status);
        if (acted) seen.statusesAfter.push(status);
        record(`${name}:${status}`);
      } else {
        record(name);
      }
    });
  }
  presence.subscribe(() => record('presence'));

  let made = 0;
  const write = (fields?: Record<string, string>) => {
    const op: Operation = {
      type: 'create',
      id: rid(replica.writer, 1000 + ++made),
      kind: 'layer',
      place: { parent: null, key: 'W' },
      ...(fields && { fields }),
    };
    replica.write([op]);
    connection.sendWaiting();
  };
  const drop = () => {
    for (const c of [...server.connections]) if (c.open && c.writer !== B) c.drop();
  };
  const control = (act: () => void) => {
    if (!halted) act();
  };

  const other = connected(server, B);
  /** What the script does, in order: a step, or a time to move the clock on (ms) */
  const script: (number | (() => void))[] = [
    // The presence of another writer, shown from the first connection
    () => other.presence.set({ state: { cursor: [0, 0] } }),
    200,
    // A snapshot that cannot be opened; one being opened when a connect from outside comes, whose
    // connection opens with the presence of the other writer shown and cannot open it; one opened
    () => {
      faults.reads.set('first', ['garbage', 'slow', 'garbage']);
      server.snapshot = snapshotAt('first');
      control(() => connection.connect());
    },
    1100,
    () => control(() => connection.connect()),
    3000,
    // A batch of another writer, and one of this writer accepted
    () => {
      other.replica.write([
        { type: 'create', id: rid(B, 1), kind: 'layer', place: { parent: null, key: 'W' } },
      ]);
      other.connection.sendWaiting();
    },
    200,
    () => write(),
    200,
    // A presence of another writer
    () => other.presence.set({ state: { cursor: [1, 2] } }),
    200,
    // The permission, and a notice
    () => server.broadcast({ type: 'permission', readOnly: true }),
    100,
    () => server.broadcast({ type: 'permission', readOnly: false }),
    100,
    () => server.broadcast({ type: 'notice', body: { event_type: 'a.b' } }),
    100,
    // A message of an extension
    () => server.broadcast({ type: 'extended', body: 'x' }),
    100,
    // A batch the replica throws at: the connection stops, and goes on
    () => {
      refuseNext = true;
      other.replica.write([
        { type: 'create', id: rid(B, 2), kind: 'layer', place: { parent: null, key: 'W' } },
      ]);
      other.connection.sendWaiting();
    },
    200,
    () => control(() => connection.applyDue()),
    100,
    // A connection that opens read-only, and one that opens not
    () => {
      server.readOnly = true;
      drop();
    },
    2000,
    () => {
      server.readOnly = false;
      drop();
    },
    2000,
    // A reset to a snapshot
    () => server.resetOf(replica.writer, snapshotAt('reset')),
    300,
    // A reset to a snapshot that holds a batch whose acceptance comes after it
    () => {
      write();
      write();
      server.resetOf(replica.writer, snapshotAt('held', 2));
    },
    300,
    // A refusal for a while, in a maintenance, and its end
    () => {
      server.maintenance = true;
      server.broadcast({ type: 'maintenance', on: true });
      write();
    },
    200,
    () => {
      server.maintenance = false;
      server.broadcast({ type: 'maintenance', on: false });
    },
    1500,
    // A closing that may be retried after a while, and the end of the transport
    () => server.broadcast({ type: 'closing', reason: 'full', retryable: true, retryAfter: 2000 }),
    50,
    () => drop(),
    3000,
    // A refusal for good, over the limit of the bytes of a batch
    () => {
      server.batchBytes = 300;
      drop();
    },
    2000,
    () => write({ name: 'x'.repeat(400) }),
    300,
    () => {
      server.batchBytes = 0;
      drop();
    },
    2000,
    // A refusal of the writer id while a batch waits, and the batch made again
    () => {
      server.maintenance = true;
      write();
    },
    200,
    () =>
      server.broadcast({
        type: 'refused',
        writer: replica.writer,
        batchNumber: 1,
        reason: 'collision',
        retryable: false,
      }),
    2000,
    () => {
      server.maintenance = false;
      server.broadcast({ type: 'maintenance', on: false });
    },
    1500,
    // A refusal of the writer id, and a closing of a writer id another connection holds
    () =>
      server.broadcast({
        type: 'refused',
        writer: replica.writer,
        batchNumber: 1,
        reason: 'collision',
        retryable: false,
      }),
    2000,
    () => server.broadcast({ type: 'closing', reason: 'writerInUse', retryable: true }),
    50,
    () => drop(),
    2000,
    // A credential that throws, and one that does not come
    () => {
      faults.credential = 'throw';
      drop();
    },
    5000,
    () => {
      faults.credential = 'never';
      drop();
    },
    10_000,
    // An address that throws, and a write of the local store that fails
    () => {
      faults.url = 'throw';
      drop();
    },
    5000,
    () => {
      faults.store = true;
      write();
    },
    300,
    // A closing that is not retryable before the welcome, and after it
    () => {
      faults.closingAtOpen = true;
      drop();
    },
    2000,
    () => control(() => connection.connect()),
    1000,
    () => server.broadcast({ type: 'closing', reason: 'permission', retryable: false }),
    200,
    () => control(() => connection.connect()),
    1000,
    // A close, a write while closed, and a connect
    () => {
      control(() => connection.close());
      write();
    },
    200,
    () => control(() => connection.connect()),
    1000,
  ];
  for (const item of script) {
    // Once a listener closed the connection, the script does no more
    if (halted) break;
    if (typeof item === 'number') await tick(item);
    else item();
  }
  await tick(AFTER);
  return {
    seen,
    connection,
    replica,
    clearFaults,
    write,
    /** Closes the connection, writes while it is closed, connects it: what it sent meanwhile */
    async again(): Promise<Message[]> {
      clearFaults();
      connection.close();
      const sent = seen.sentAfter.length;
      acted = true;
      write();
      connection.connect();
      await tick(5000);
      return seen.sentAfter.slice(sent);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(OPENINGS)(
  'the script of the calls of the listeners, a snapshot opened %s',
  (form) => {
    it('calls every listener, and the status with each of its values', async () => {
      const { seen, connection } = await run(form, 'later');
      const called = new Set(seen.calls.map((call) => call.split(':')[0]));
      expect([...called].sort()).toEqual([...SUBSCRIBERS, 'presence'].sort());
      expect(new Set(seen.statuses)).toEqual(
        new Set(['connecting', 'catchingUp', 'online', 'offline', 'closed']),
      );
      expect(connection.status).toBe('online');
    });
  },
);

describe.each(
  OPENINGS.flatMap((form) =>
    (['later', 'atOnce'] as const).map((ending) => [form, ending] as const),
  ),
)('a listener, a snapshot opened %s, over a transport that tells its end %s', (form, ending) => {
  /** The calls of a run with listeners that do nothing, and what it saw */
  async function baseline() {
    const { seen } = await run(form, ending);
    return seen;
  }

  /** Closes, writes and connects: the connection catches up, and sends what was written */
  async function opensAgain(r: Awaited<ReturnType<typeof run>>, at: number, action: Action) {
    const sent = await r.again();
    const where = `${action} at call ${at}`;
    expect(r.connection.status, where).toBe('online');
    expect(
      sent.some((m) => m.type === 'batch' && m.writer === r.replica.writer),
      where,
    ).toBe(true);
  }

  it('that closes the connection: it stays closed, and opens once connect is called', async () => {
    const base = await baseline();
    for (let at = 0; at < base.calls.length; at++) {
      const r = await run(form, ending, { at, action: 'close' });
      const { seen } = r;
      const where = `close at call ${at} (${base.calls[at]})`;
      expect(seen.statusesAfter, where).toEqual(seen.statusAtHook === 'closed' ? [] : ['closed']);
      expect(r.connection.status, where).toBe('closed');
      expect(seen.asksAfter, where).toBe(0);
      expect(seen.opensAfter, where).toBe(0);
      expect(seen.sentAfter, where).toEqual([]);
      expect(seen.connectedAfter, where).toBe(0);
      expect(seen.waitsAfter, where).toBe(0);
      // Opened by a connect: one transport, one hello of the same writer
      r.clearFaults();
      r.connection.connect();
      await tick(5000);
      expect(r.connection.status, where).toBe('online');
      expect(seen.opensAfter, where).toBe(1);
      const hellos = seen.sentAfter.filter((m) => m.type === 'hello');
      expect(
        hellos.map((m) => m.writer),
        where,
      ).toEqual([r.replica.writer]);
      await opensAgain(r, at, 'close');
    }
  }, 600_000);

  it('that closes and connects the connection: it opens once', async () => {
    const base = await baseline();
    for (let at = 0; at < base.calls.length; at++) {
      const r = await run(form, ending, { at, action: 'closeConnect' });
      const { seen } = r;
      const where = `close and connect at call ${at} (${base.calls[at]})`;
      expect(r.connection.status, where).toBe('online');
      expect(seen.asksAfter, where).toBe(1);
      expect(seen.opensAfter, where).toBe(1);
      expect(
        seen.sentAfter.filter((m) => m.type === 'hello'),
        where,
      ).toHaveLength(1);
      await opensAgain(r, at, 'closeConnect');
    }
  }, 600_000);

  it('that connects the connection: as a connect from outside, it ends online', async () => {
    const base = await baseline();
    for (let at = 0; at < base.calls.length; at++) {
      const r = await run(form, ending, { at, action: 'connect' });
      const { seen } = r;
      const where = `connect at call ${at} (${base.calls[at]})`;
      if (seen.statusAtHook === 'connecting') {
        // A connect while connecting does nothing
        expect(seen.statuses, where).toEqual(base.statuses);
        expect(seen.opens, where).toBe(base.opens);
      } else {
        // It connects as a connect from outside does: what the connection was doing is left
        expect(seen.statusOnceGoneOn, where).toBe('connecting');
        expect(r.connection.status, where).toBe('online');
        expect(seen.opens, where).toBeLessThanOrEqual(base.opens + 1);
      }
      await opensAgain(r, at, 'connect');
    }
  }, 600_000);
});
