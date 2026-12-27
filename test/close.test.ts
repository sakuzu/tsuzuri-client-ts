// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A connection closed, by the client or by a closing that is not retryable, and opened again with
 * `connect`: the same writer says hello, sends what it wrote meanwhile and shows what it showed,
 * and nothing begun before the close opens a connection
 */

import { packFile, writeManifest } from '@sakuzu/tabane';
import { describe, expect, it, vi } from 'vitest';
import { Connection } from '../src/connection.js';
import { Presence, type ShownPresence } from '../src/presence.js';
import { Replica } from '../src/replica.js';
import {
  createSocketTransport,
  type MessageSocket,
  type Transport,
  type TransportListener,
} from '../src/transport.js';
import { A, B, DRAWING, figure, L1, rid } from './scenarios/common.js';
import {
  type Connected,
  connected,
  DOCUMENT,
  idle,
  sequencer,
  settle,
  until,
} from './support/connected.js';
import { OPENINGS, openingOptions } from './support/openings.js';

const hellos = (server: ReturnType<typeof sequencer>) =>
  server.received.filter((m) => m.type === 'hello');

const shownOf = (c: Connected, writer: string) => {
  const p: ShownPresence | undefined = c.presence.listOthers().get(writer);
  return p && { state: p.state, drags: p.drags };
};

/** A fake WebSocket of the sequencer that counts the sockets made */
function counted(server: ReturnType<typeof sequencer>): {
  readonly made: string[];
  readonly createSocket: (url: string, protocols: readonly string[]) => MessageSocket;
} {
  const made: string[] = [];
  const socket = server.socketOf();
  return {
    made,
    createSocket: (url, protocols) => {
      made.push(url);
      return socket(url, protocols);
    },
  };
}

/** A transport of the sequencer that tells its listener of the end at once, as it is closed */
function closingAtOnce(server: ReturnType<typeof sequencer>): Transport {
  const inner = createSocketTransport({ url: 'ws://sequencer', createSocket: server.socketOf() });
  let told: TransportListener | null = null;
  return {
    open: (listener, time) => {
      told = listener;
      inner.open(listener, time);
    },
    send: (message) => inner.send(message),
    close: () => {
      const listener = told;
      told = null;
      inner.close();
      listener?.onClose(1000, '');
    },
  };
}

describe('a closed connection', () => {
  it('opens again with connect, as the same writer, and sends what was written while closed', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    a.connection.close();
    expect(a.connection.status).toBe('closed');
    const id = rid(A, 1);
    a.history.edit([figure(id, L1, 'V')]);
    a.connection.sendWaiting();
    await server.delivered();
    await idle(20);
    // Nothing opens while it is closed
    expect(a.connection.status).toBe('closed');
    expect(hellos(server)).toHaveLength(2);
    expect(b.replica.confirmed.getRecord(id)).toBeUndefined();
    a.connection.connect();
    await settle(server, a, b);
    expect(hellos(server).map((m) => m.writer)).toEqual([A, B, A]);
    expect(a.replica.writer).toBe(A);
    expect(b.replica.confirmed.getRecord(id)).toBeDefined();
    expect(a.replica.confirmed.getRecord(id)).toBeDefined();
  });

  it('shows again what the writer showed before, and what it set while closed, without setting it again', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    a.presence.set({ state: { cursor: [1, 2] }, drags: { grab: 'x' } });
    await until(() => shownOf(b, A) !== undefined);
    a.connection.close();
    // The sequencer tells the others the writer is gone once its connection ended
    await until(() => shownOf(b, A) === undefined);
    // The close sent no presence: the writer did not leave
    expect(server.received.filter((m) => m.type === 'presence')).toHaveLength(1);
    expect(a.presence.own).toEqual({ state: { cursor: [1, 2] }, drags: { grab: 'x' } });
    a.presence.set({ state: { tool: 'pen' } });
    a.connection.connect();
    await until(() => shownOf(b, A)?.state.tool === 'pen');
    expect(shownOf(b, A)).toEqual({ state: { cursor: [1, 2], tool: 'pen' }, drags: { grab: 'x' } });
  });

  it('opens again after a closing that is not retryable, and not before connect is called', async () => {
    const server = sequencer();
    const a = connected(server, A);
    await settle(server, a);
    server.broadcast({ type: 'closing', reason: 'permission', retryable: false });
    await until(() => a.connection.status === 'closed');
    await server.delivered();
    await idle(20);
    expect(a.connection.status).toBe('closed');
    expect(hellos(server)).toHaveLength(1);
    a.connection.connect();
    await settle(server, a);
    expect(hellos(server).map((m) => m.writer)).toEqual([A, A]);
  });

  it('counts the waits before connecting again from the shortest once closed', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const waits: number[] = [];
      const c = connected(sequencer(), A, {
        connect: false,
        getCredential: () => Promise.reject(new Error('no ticket')),
        setTimer: (task, ms) => {
          waits.push(ms);
          setTimeout(task, 0);
        },
      });
      c.connection.onError(() => undefined);
      c.connection.connect();
      await until(() => waits.length >= 4);
      c.connection.close();
      const before = waits.length;
      c.connection.connect();
      await until(() => waits.length >= before + 2);
      c.connection.close();
      expect(waits.slice(0, 4)).toEqual([1000, 2000, 4000, 8000]);
      expect(waits.slice(before, before + 2)).toEqual([1000, 2000]);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('what a connection began before it was closed', () => {
  it('a wait before connecting again opens nothing while closed, nor a second connection after connect', async () => {
    const server = sequencer();
    const sockets = counted(server);
    const waits: (() => void)[] = [];
    const c = connected(server, A, {
      transport: createSocketTransport({
        url: 'ws://sequencer',
        createSocket: sockets.createSocket,
      }),
      setTimer: (task) => {
        waits.push(task);
      },
    });
    await settle(server, c);
    // A wait that passes while the connection is closed
    server.dropAll();
    await until(() => c.connection.status === 'offline' && waits.length === 1);
    const first = waits.pop() as () => void;
    c.connection.close();
    first();
    await idle(20);
    expect(c.connection.status).toBe('closed');
    expect(sockets.made).toHaveLength(1);
    c.connection.connect();
    await settle(server, c);
    expect(sockets.made).toHaveLength(2);
    // A wait that passes once the connection opened again after the close
    server.dropAll();
    await until(() => c.connection.status === 'offline' && waits.length === 1);
    const second = waits.pop() as () => void;
    c.connection.close();
    c.connection.connect();
    await settle(server, c);
    second();
    await server.delivered();
    await idle(20);
    expect(c.connection.status).toBe('online');
    expect(sockets.made).toHaveLength(3);
    expect(hellos(server)).toHaveLength(3);
    expect(waits).toEqual([]);
  });

  it('a credential being asked opens nothing while closed, nor a second connection after connect', async () => {
    const server = sequencer();
    const sockets = counted(server);
    const gives: ((credential: string) => void)[] = [];
    const c = connected(server, A, {
      connect: false,
      transport: createSocketTransport({
        url: 'ws://sequencer',
        createSocket: sockets.createSocket,
      }),
      getCredential: () =>
        new Promise<string>((resolve) => {
          gives.push(resolve);
        }),
    });
    c.connection.connect();
    c.connection.close();
    c.connection.connect();
    c.connection.close();
    expect(gives).toHaveLength(2);
    // Comes while the connection is closed
    gives[0]?.('token');
    await idle(20);
    expect(sockets.made).toEqual([]);
    expect(c.connection.status).toBe('closed');
    c.connection.connect();
    // Comes once the connection was opened again after the close, before its own credential
    gives[1]?.('token');
    await idle(20);
    expect(sockets.made).toEqual([]);
    expect(c.connection.status).toBe('connecting');
    gives[2]?.('token');
    await settle(server, c);
    await idle(20);
    expect(sockets.made).toHaveLength(1);
    expect(hellos(server)).toHaveLength(1);
  });

  it('an address being asked makes no socket, and the one of after the close opens', async () => {
    const server = sequencer();
    const sockets = counted(server);
    const addresses: ((url: string) => void)[] = [];
    const c = connected(server, A, {
      connect: false,
      transport: createSocketTransport({
        url: () =>
          new Promise<string>((resolve) => {
            addresses.push(resolve);
          }),
        createSocket: sockets.createSocket,
      }),
    });
    c.connection.connect();
    await until(() => addresses.length === 1);
    c.connection.close();
    c.connection.connect();
    await until(() => addresses.length === 2);
    addresses[0]?.('ws://before');
    await idle(20);
    expect(sockets.made).toEqual([]);
    addresses[1]?.('ws://after');
    await settle(server, c);
    expect(sockets.made).toEqual(['ws://after']);
  });

  it.each(OPENINGS)(
    'a snapshot being opened tells nothing, and leaves the connection opened after the close, opened %s',
    async (form) => {
      const server = sequencer();
      server.snapshot = { name: 'manifest', serial: 2, summaryDigest: 'digest' };
      // Each reading gives a manifest that is not one, once let go
      const reads: (() => void)[] = [];
      const connection = new Connection({
        replica: new Replica({ schema: DRAWING, writer: A }),
        transport: createSocketTransport({
          url: 'ws://sequencer',
          createSocket: server.socketOf(),
        }),
        document: DOCUMENT,
        getCredential: () => 'token',
        blocks: {
          getRows: () => undefined,
          readFiles: (names, take) =>
            new Promise<void>((resolve, reject) => {
              reads.push(() => {
                Promise.resolve(take(names[0] as string, new Uint8Array([1, 2, 3]), [])).then(
                  resolve,
                  reject,
                );
              });
            }),
        },
        setTimer: (task) => setTimeout(task, 1),
        ...openingOptions(form, DRAWING),
      });
      const errors: unknown[] = [];
      connection.onError((error) => errors.push(error));
      connection.connect();
      await until(() => reads.length === 1);
      connection.close();
      connection.connect();
      await until(() => reads.length === 2);
      reads[0]?.();
      await idle(20);
      expect(errors).toEqual([]);
      expect(connection.status).toBe('catchingUp');
      // The one of the connection of now is read
      reads[1]?.();
      await until(() => errors.length > 0);
      expect(errors).toHaveLength(1);
      connection.close();
    },
  );

  it('a listener of the errors that closes the connection keeps it closed', async () => {
    const waits: number[] = [];
    let asked = 0;
    const c = connected(sequencer(), A, {
      connect: false,
      getCredential: () => {
        asked++;
        throw new Error('no ticket');
      },
      setTimer: (_task, ms) => {
        waits.push(ms);
      },
    });
    c.connection.onError(() => c.connection.close());
    c.connection.connect();
    await idle(20);
    expect(c.connection.status).toBe('closed');
    expect(asked).toBe(1);
    expect(waits).toEqual([]);
  });

  it('a listener of the errors that closes the connection when the address throws keeps it closed', async () => {
    const server = sequencer();
    const waits: number[] = [];
    let asked = 0;
    const c = connected(server, A, {
      connect: false,
      transport: createSocketTransport({
        url: () => {
          asked++;
          throw new Error('no address');
        },
        createSocket: server.socketOf(),
      }),
      setTimer: (_task, ms) => {
        waits.push(ms);
      },
    });
    const statuses: string[] = [];
    c.connection.subscribeStatus((status) => statuses.push(status));
    c.connection.onError(() => c.connection.close());
    c.connection.connect();
    await idle(20);
    expect(c.connection.status).toBe('closed');
    expect(statuses).toEqual(['connecting', 'closed']);
    expect(asked).toBe(1);
    expect(waits).toEqual([]);
  });
});

describe('a close and an end, in their order', () => {
  /** A connection whose credential throws once told to, and whose waits are kept, not run */
  function waiting(transport?: (server: ReturnType<typeof sequencer>) => Transport) {
    const server = sequencer();
    const waits: number[] = [];
    const tasks: (() => void)[] = [];
    const state = { failing: false };
    const c = connected(server, A, {
      ...(transport && { transport: transport(server) }),
      getCredential: () => {
        if (state.failing) throw new Error('no ticket');
        return 'token';
      },
      setTimer: (task, ms) => {
        waits.push(ms);
        tasks.push(task);
      },
    });
    c.connection.onError(() => undefined);
    return { server, waits, tasks, state, c };
  }

  it('a transport that tells its end as it is closed: closed, with no end and no wait', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const { server, waits, state, c } = waiting(closingAtOnce);
      await settle(server, c);
      const statuses: string[] = [];
      c.connection.subscribeStatus((status) => statuses.push(status));
      c.connection.close();
      expect(statuses).toEqual(['closed']);
      expect(waits).toEqual([]);
      // The waits count from the shortest
      state.failing = true;
      c.connection.connect();
      await until(() => waits.length > 0);
      expect(waits).toEqual([1000]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('a listener of the end that closes the connection: closed, with no wait', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const { server, waits, state, c } = waiting();
      await settle(server, c);
      const stop = c.connection.subscribeStatus((status) => {
        if (status !== 'offline') return;
        stop();
        c.connection.close();
      });
      server.dropAll();
      await until(() => c.connection.status === 'closed');
      await idle(20);
      expect(waits).toEqual([]);
      state.failing = true;
      c.connection.connect();
      await until(() => waits.length > 0);
      expect(waits).toEqual([1000]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('the time a closing told to wait is left by a close', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const { server, waits, state, c } = waiting();
      await settle(server, c);
      const heard = new Promise<void>((resolve) => {
        c.connection.onClosing(() => resolve());
      });
      server.broadcast({ type: 'closing', reason: 'full', retryable: true, retryAfter: 7000 });
      await heard;
      c.connection.close();
      state.failing = true;
      c.connection.connect();
      await until(() => waits.length > 0);
      expect(waits).toEqual([1000]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('a listener of the close that connects: the connection opens and catches up', async () => {
    const server = sequencer();
    const c = connected(server, A);
    await settle(server, c);
    let once = true;
    c.connection.subscribeStatus((status) => {
      if (status !== 'closed' || !once) return;
      once = false;
      c.connection.connect();
    });
    c.connection.close();
    await settle(server, c);
    expect(c.connection.status).toBe('online');
    expect(hellos(server)).toHaveLength(2);
  });

  it('a credential that rejects after a close is told to no listener', async () => {
    const server = sequencer();
    const rejects: ((error: unknown) => void)[] = [];
    const c = connected(server, A, {
      connect: false,
      getCredential: () =>
        new Promise<string>((_resolve, reject) => {
          rejects.push(reject);
        }),
      setTimer: () => undefined,
    });
    const told: unknown[] = [];
    c.connection.onError((error) => told.push(error));
    c.connection.connect();
    c.connection.close();
    // Rejects while the connection is closed
    rejects[0]?.(new Error('the first'));
    await idle(20);
    expect(told).toEqual([]);
    c.connection.connect();
    c.connection.close();
    c.connection.connect();
    // Rejects once the connection was opened again, before its own credential
    rejects[1]?.(new Error('the second'));
    await idle(20);
    expect(told).toEqual([]);
    expect(c.connection.status).toBe('connecting');
    const third = new Error('the third');
    rejects[2]?.(third);
    await until(() => told.length > 0);
    expect(told).toEqual([third]);
  });

  it('a listener of a new writer id that closes the connection: closed, with no wait', async () => {
    const { server, waits, tasks, c } = waiting();
    await settle(server, c);
    c.connection.onWriterChange(() => c.connection.close());
    server.broadcast({
      type: 'refused',
      writer: A,
      batchNumber: 1,
      reason: 'collision',
      retryable: false,
    });
    // Told once it caught up on the connection that names the new one
    await until(() => tasks.length > 0);
    expect(c.replica.writer).toBe(A);
    tasks[0]?.();
    await until(() => c.connection.status === 'closed');
    await idle(20);
    expect(c.replica.writer).not.toBe(A);
    expect(waits).toEqual([0]);
  });

  it('a refusal of the writer id over a transport that tells its end as it is closed: no wait', async () => {
    const { server, waits, c } = waiting(closingAtOnce);
    await settle(server, c);
    server.broadcast({
      type: 'refused',
      writer: A,
      batchNumber: 1,
      reason: 'collision',
      retryable: false,
    });
    await until(() => waits.length > 0);
    await idle(20);
    expect(waits).toEqual([0]);
  });
});

describe('a listener that closes or connects the connection', () => {
  it('of the presence, closing it as the others go at an end: closed, with no wait', async () => {
    const server = sequencer();
    const waits: number[] = [];
    const a = connected(server, A, {
      setTimer: (_task, ms) => {
        waits.push(ms);
      },
    });
    const b = connected(server, B);
    await settle(server, a, b);
    b.presence.set({ state: { cursor: [1, 2] } });
    await until(() => a.presence.listOthers().has(B));
    const statuses: string[] = [];
    a.connection.subscribeStatus((status) => statuses.push(status));
    a.presence.subscribe((_writer, shown) => {
      if (shown === null) a.connection.close();
    });
    for (const c of [...server.connections]) if (c.writer === A) c.drop();
    await until(() => a.connection.status === 'closed');
    await idle(30);
    expect(statuses).toEqual(['closed']);
    expect(waits).toEqual([]);
    expect(hellos(server).filter((m) => m.writer === A)).toHaveLength(1);
  });

  it('of the presence, connecting it as the others go at a close: it opens after the close', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    b.presence.set({ state: { cursor: [1, 2] } });
    await until(() => a.presence.listOthers().has(B));
    const statuses: string[] = [];
    a.connection.subscribeStatus((status) => statuses.push(status));
    let once = true;
    a.presence.subscribe((_writer, shown) => {
      if (shown !== null || !once) return;
      once = false;
      a.connection.connect();
    });
    a.connection.close();
    await settle(server, a, b);
    expect(statuses).toEqual(['closed', 'connecting', 'catchingUp', 'online']);
    expect(hellos(server).filter((m) => m.writer === A)).toHaveLength(2);
  });

  it('of the status, closing it as it connects: nothing is asked or opened', async () => {
    const server = sequencer();
    const sockets = counted(server);
    let asked = 0;
    const c = connected(server, A, {
      connect: false,
      transport: createSocketTransport({
        url: 'ws://sequencer',
        createSocket: sockets.createSocket,
      }),
      getCredential: () => {
        asked++;
        return 'token';
      },
    });
    const stop = c.connection.subscribeStatus((status) => {
      if (status !== 'connecting') return;
      stop();
      c.connection.close();
    });
    c.connection.connect();
    await idle(20);
    expect(c.connection.status).toBe('closed');
    expect(asked).toBe(0);
    expect(sockets.made).toEqual([]);
  });

  it('of the status, closing it as it catches up: the presence is not passed on', async () => {
    const server = sequencer();
    const c = connected(server, A, { connect: false });
    c.presence.set({ state: { cursor: [1, 2] } });
    const stop = c.connection.subscribeStatus((status) => {
      if (status !== 'catchingUp') return;
      stop();
      c.connection.close();
    });
    c.connection.connect();
    await until(() => c.connection.status === 'closed');
    await server.delivered();
    await idle(20);
    expect(c.presence.passedOn).toBe(false);
    expect(server.received.filter((m) => m.type === 'presence')).toEqual([]);
  });

  it('of the status, connecting it once online after a new writer id: the presence still follows the batches made again', async () => {
    for (const action of ['connect', 'close, then connect'] as const) {
      const server = sequencer();
      const a = connected(server, A, { setTimer: (task, ms) => setTimeout(task, Math.min(ms, 1)) });
      await settle(server, a);
      a.presence.set({ state: { cursor: [1, 2] } });
      await server.delivered();
      // A batch waits, not sent, when the writer id is refused
      a.history.edit([figure(rid(A, 1), L1, 'V')]);
      const from = server.received.length;
      let changed = false;
      let acted = false;
      a.connection.onWriterChange(() => {
        changed = true;
      });
      a.connection.subscribeStatus((status) => {
        if (!changed || acted || status !== 'online') return;
        acted = true;
        if (action === 'connect') a.connection.connect();
        else a.connection.close();
      });
      server.broadcast({
        type: 'refused',
        writer: A,
        batchNumber: 1,
        reason: 'collision',
        retryable: false,
      });
      await until(() => acted);
      await idle(20);
      if (action !== 'connect') a.connection.connect();
      await settle(server, a);
      await idle(20);
      const presences = server.received.slice(from).filter((m) => m.type === 'presence');
      expect(
        presences.some((m) => m.follows !== undefined),
        action,
      ).toBe(true);
    }
  });

  it.each(OPENINGS)(
    'of the presence, closing it at the welcome of a connect while a snapshot opened %s: no snapshot is read after',
    async (form) => {
      const server = sequencer();
      const b = connected(server, B);
      await settle(server, b);
      b.history.edit([figure(rid(B, 1), L1, 'V')]);
      await settle(server, b);
      const serial = server.hub.log.length;
      const manifest = packFile(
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
            summaryDigest: 'digest',
          },
        }),
      );
      server.snapshot = { name: 'manifest', serial, summaryDigest: 'digest' };
      // Each reading waits to be let go: the first gives the manifest, the later ones what is not one
      const reads: (() => void)[] = [];
      const replica = new Replica({ schema: DRAWING, writer: A });
      const presence = new Presence({
        getConfirmedSerial: () => replica.confirmed.serial,
        getWriter: () => replica.writer,
      });
      const waits: number[] = [];
      const connection = new Connection({
        replica,
        transport: createSocketTransport({
          url: 'ws://sequencer',
          createSocket: server.socketOf(),
        }),
        document: DOCUMENT,
        getCredential: () => 'token',
        capabilities: ['presence'],
        presence,
        blocks: {
          getRows: () => undefined,
          readFiles: (names, take) =>
            new Promise<void>((resolve, reject) => {
              reads.push(() => {
                const content = reads.length > 1 ? new Uint8Array([1, 2, 3]) : manifest;
                Promise.resolve(take(names[0] as string, content, [])).then(resolve, reject);
              });
            }),
        },
        setTimer: (task, ms) => {
          waits.push(ms);
          setTimeout(task, 1);
        },
        ...openingOptions(form, DRAWING),
      });
      const statuses: string[] = [];
      connection.subscribeStatus((status) => statuses.push(status));
      connection.onError(() => undefined);
      connection.connect();
      await until(() => reads.length === 1 && connection.status === 'catchingUp');
      b.presence.set({ state: { cursor: [1, 2] } });
      await until(() => presence.listOthers().has(B));
      let closedAt = -1;
      presence.subscribe((_writer, shown) => {
        if (shown !== null || closedAt >= 0) return;
        closedAt = statuses.length;
        connection.close();
      });
      // A connect from outside while the snapshot is opened: the next welcome forgets the others
      connection.connect();
      await until(() => closedAt >= 0);
      await idle(20);
      expect(connection.status).toBe('closed');
      expect(reads).toHaveLength(1);
      const waited = waits.length;
      for (const read of reads) read();
      await idle(60);
      expect(connection.status).toBe('closed');
      expect(statuses.slice(closedAt)).toEqual(['closed']);
      expect(waits).toHaveLength(waited);
    },
  );

  it('of the end a refusal of the writer id makes, closing it: the listeners of the refusals are told all the same', async () => {
    const server = sequencer();
    const a = connected(server, A, { setTimer: () => undefined });
    await settle(server, a);
    let refusals = 0;
    a.connection.onRefusal(() => refusals++);
    a.connection.subscribeStatus((status) => {
      if (status === 'offline') a.connection.close();
    });
    server.broadcast({
      type: 'refused',
      writer: A,
      batchNumber: 1,
      reason: 'collision',
      retryable: false,
    });
    await until(() => a.connection.status === 'closed');
    await idle(20);
    expect(refusals).toBe(1);
  });
});
