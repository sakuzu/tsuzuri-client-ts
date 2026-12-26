// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The table of the writers of the sequencer, as a connection looks its writers up by their numbers
 * and back (`getWriterNumber`, `getWriterByNumber`): the writers each message adds, given by the
 * transport, and the table kept from one welcome to the next. And the sequencer of the tests that
 * keeps one table for the document (`oneWriterTable`)
 */

import {
  decodeCanonicalValue,
  encodeCanonicalValue,
  type Value,
  type ValueObject,
} from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { MEMBER_NUMBERS } from '../src/compact.js';
import { FIXED_WRITER } from '../src/ids.js';
import type { MessageSequencer } from '../src/message-sequencer.js';
import { createSocketTransport, type MessageSocket } from '../src/transport.js';
import { type Message, MessageCodec } from '../src/wire.js';
import { A, B, C, figure, L1, rid, S, square } from './scenarios/common.js';
import { connected, idle, sequencer, settle, until, workerOf } from './support/connected.js';

/** The writer of the fixed ids, which the batch of the server that sets the document up names */
const F = FIXED_WRITER;
const D = '1DDDDDDDDDDDD';
const E = '1EEEEEEEEEEEE';

/** The connection of the sequencer whose hello named a writer */
function serverConnectionOf(server: MessageSequencer, writer: string) {
  const c = [...server.connections].find((o) => o.writer === writer);
  if (!c) throw new Error(`no connection of ${writer}`);
  return c;
}

/** Writes a figure of a writer, its number of record `n` */
function draw(client: ReturnType<typeof connected>, n: number, fields: Record<string, Value> = {}) {
  client.history.edit([
    figure(rid(client.replica.writer, n), L1, `V${n}`, { geometry: square(), ...fields }),
  ]);
}

/**
 * A socket of the sequencer whose frames are seen as they are delivered (in the compact form), and
 * whose frames to the sequencer wait until they are let go when `hold` is set
 */
function watchedSocket(server: MessageSequencer, hold = false) {
  const make = server.socketOf();
  const frames: ValueObject[] = [];
  const held: Uint8Array<ArrayBuffer>[] = [];
  let holding = hold;
  let send: ((data: Uint8Array<ArrayBuffer>) => void) | null = null;
  const createSocket = (url: string, protocols: readonly string[]): MessageSocket => {
    const socket = make(url, protocols);
    const fake = socket as MessageSocket & { deliver(bytes: Uint8Array): void };
    const deliver = fake.deliver.bind(fake);
    fake.deliver = (bytes) => {
      frames.push(decodeCanonicalValue(bytes) as ValueObject);
      deliver(bytes);
    };
    const realSend = socket.send.bind(socket);
    send = realSend;
    socket.send = (data) => {
      if (holding) held.push(data);
      else realSend(data);
    };
    return socket;
  };
  return {
    createSocket,
    frames,
    held,
    /** Sends what waited, and the next frames at once */
    letGo(): void {
      holding = false;
      for (const data of held.splice(0)) send?.(data);
    },
  };
}

const TYPE = String(MEMBER_NUMBERS.type);
const WRITERS = String(MEMBER_NUMBERS.writers);

describe('the writers of the sequencer, by their numbers', () => {
  it('looks up both ways the writers the messages added, as their numbers came', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    // The batch of the server came after the welcome, and named its writer and the fixed one
    for (const c of [a, b]) {
      expect(c.connection.getWriterNumber(S)).toBe(0);
      expect(c.connection.getWriterByNumber(0)).toBe(S);
      expect(c.connection.getWriterNumber(F)).toBe(1);
      expect(c.connection.getWriterByNumber(1)).toBe(F);
    }
    draw(a, 1);
    await settle(server, a, b);
    // A later batch added its writer after them; the acceptance added it on its own connection
    for (const c of [a, b]) {
      expect(c.connection.getWriterNumber(A)).toBe(2);
      expect(c.connection.getWriterByNumber(2)).toBe(A);
      expect(c.connection.getWriterNumber(S)).toBe(0);
    }
  });

  it('looks up the writers the welcome carried, when the sequencer keeps one table', async () => {
    const server = sequencer();
    server.oneWriterTable = true;
    const a = connected(server, A);
    await settle(server, a);
    draw(a, 1);
    await settle(server, a);
    const b = connected(server, B, { connect: false });
    // Told before the batches after the welcome come: the welcome carried them
    const atWelcome: (number | null)[] = [];
    b.connection.subscribeStatus((status) => {
      if (status === 'catchingUp') {
        atWelcome.push(b.connection.getWriterNumber(S), b.connection.getWriterNumber(A));
      }
    });
    b.connection.connect();
    await settle(server, a, b);
    expect(atWelcome).toEqual([0, 2]);
    expect(b.connection.getWriterByNumber(0)).toBe(S);
    expect(b.connection.getWriterByNumber(2)).toBe(A);
  });

  it('gives null for a writer or a number the table does not have, and adds none', async () => {
    const server = sequencer();
    const a = connected(server, A, { connect: false });
    // None before the first welcome
    expect(a.connection.getWriterNumber(S)).toBeNull();
    expect(a.connection.getWriterByNumber(0)).toBeNull();
    a.connection.connect();
    await settle(server, a);
    draw(a, 1);
    await settle(server, a);
    // The table has S, the fixed writer and A: 3 writers
    expect(a.connection.getWriterByNumber(2)).toBe(A);
    expect(a.connection.getWriterByNumber(3)).toBeNull();
    expect(a.connection.getWriterNumber(C)).toBeNull();
    expect(a.connection.getWriterNumber(C)).toBeNull();
    expect(a.connection.getWriterByNumber(3)).toBeNull();
    expect(a.connection.getWriterByNumber(2)).toBe(A);
    for (const n of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(a.connection.getWriterByNumber(n)).toBeNull();
    }
    // A writer looked up was not added: the next one the sequencer names takes number 3
    const b = connected(server, B);
    await settle(server, a, b);
    draw(b, 1);
    await settle(server, a, b);
    expect(a.connection.getWriterNumber(B)).toBe(3);
    expect(a.connection.getWriterNumber(C)).toBeNull();
  });

  it('keeps the table of the last welcome until the next one, which starts a new table', async () => {
    const server = sequencer();
    const waits: (() => void)[] = [];
    const a = connected(server, A, { setTimer: (task) => waits.push(task) });
    const b = connected(server, B);
    await settle(server, a, b);
    draw(b, 1);
    await settle(server, a, b);
    expect(a.connection.getWriterNumber(B)).toBe(2);
    serverConnectionOf(server, A).drop();
    await until(() => a.connection.status === 'offline');
    // Ended, and not welcomed again: the table of the connection before answers
    expect(a.connection.getWriterNumber(S)).toBe(0);
    expect(a.connection.getWriterNumber(B)).toBe(2);
    expect(a.connection.getWriterByNumber(2)).toBe(B);
    // Connected again, caught up: no batch came, so the new table names no writer yet
    for (const wait of waits.splice(0)) wait();
    await settle(server, a, b);
    expect(a.connection.getWriterNumber(B)).toBeNull();
    expect(a.connection.getWriterNumber(S)).toBeNull();
    expect(a.connection.getWriterByNumber(0)).toBeNull();
    draw(a, 1);
    await settle(server, a, b);
    expect(a.connection.getWriterNumber(A)).toBe(0);
  });

  for (const one of [false, true]) {
    it(`keeps the writers that came before the welcome of a connection (one table: ${one})`, async () => {
      const server = sequencer();
      server.oneWriterTable = one;
      const a = connected(server, A);
      await settle(server, a);
      // The hello of B waits: the sequencer sends it the batch of A before its welcome
      const socket = watchedSocket(server, true);
      const b = connected(server, B, {
        transport: createSocketTransport({
          url: 'ws://sequencer',
          createSocket: socket.createSocket,
        }),
      });
      await until(() => socket.held.length === 1);
      draw(a, 1);
      await settle(server, a);
      expect(socket.frames.map((f) => f[TYPE])).toEqual(['batches']);
      expect(b.connection.getWriterNumber(A)).toBeNull();
      socket.letGo();
      await settle(server, a, b);
      expect(socket.frames.map((f) => f[TYPE])).toEqual(['batches', 'welcome', 'batches']);
      // One table: the batch of the server named S and the fixed writer for A first. One per
      // connection: the batch of A came first to B, and its layer is of the fixed writer
      const numbers = one ? { [S]: 0, [F]: 1, [A]: 2 } : { [A]: 0, [F]: 1, [S]: 2 };
      for (const [writer, n] of Object.entries(numbers)) {
        expect(b.connection.getWriterNumber(writer)).toBe(n);
        expect(b.connection.getWriterByNumber(n)).toBe(writer);
      }
    });
  }

  it('has the writer of a batch to look up in a listener of that batch', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    const seen: (number | null)[] = [];
    b.connection.onReceived((r) => {
      if (r.batch.writer === A) seen.push(b.connection.getWriterNumber(A));
    });
    draw(a, 1);
    await settle(server, a, b);
    expect(seen).toEqual([2]);
  });

  it('has the writers through the Worker of the socket', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B, { transport: workerOf(server) });
    await settle(server, a, b);
    draw(a, 1);
    await settle(server, a, b);
    expect(b.connection.getWriterNumber(S)).toBe(0);
    expect(b.connection.getWriterNumber(A)).toBe(2);
    expect(b.connection.getWriterByNumber(2)).toBe(A);
  });
});

describe('the writers a transport gives with a message', () => {
  it('gives the writers each message added, a long one decoded in parts too', async () => {
    const socket: MessageSocket = {
      binaryType: 'blob',
      send: () => {},
      close: () => {},
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
    };
    const transport = createSocketTransport({ url: 'ws://sequencer', createSocket: () => socket });
    const came: { type: string; bytes: number; writers: readonly string[] }[] = [];
    transport.open({
      onOpen: () => {},
      onMessage: (message, bytes, writers) => came.push({ type: message.type, bytes, writers }),
      onClose: () => {},
    });
    const sequencerSide = new MessageCodec();
    const frame = (m: Message): void => {
      const bytes = sequencerSide.encode(m);
      socket.onmessage?.({ data: bytes.slice().buffer } as MessageEvent<ArrayBuffer>);
    };
    const batch = (writer: string, serial: number, name: string): Value => ({
      writer,
      batchNumber: 1,
      seen: 0,
      serial,
      purpose: 'edit',
      operations: [
        { type: 'create', id: rid(writer, 1), kind: 'figure', fields: { name } },
        // A record of another writer named in an operation
        { type: 'delete', id: rid(E, 1) },
      ],
    });
    socket.onopen?.({} as Event);
    frame({ type: 'batches', batches: [batch(S, 1, 'short')] });
    frame({ type: 'batches', batches: [batch(D, 2, 'x'.repeat(1 << 17))] });
    frame({ type: 'accepted', writer: S, batchNumber: 1, serial: 1 });
    frame({ type: 'accepted', writer: C, batchNumber: 1, serial: 3 });
    await until(() => came.length === 4);
    await idle();
    expect(came[1]?.bytes).toBeGreaterThanOrEqual(1 << 16);
    expect(came.map((c) => c.writers)).toEqual([[S, E], [D], [], [C]]);
    expect(came.map((c) => c.type)).toEqual(['batches', 'batches', 'accepted', 'accepted']);
    transport.close();
  });
});

describe('a message of a transport that cannot be decoded', () => {
  it('reads no message of the connection after it, so that no writer is told out of its number', async () => {
    const socket: MessageSocket = {
      binaryType: 'blob',
      send: () => {},
      // The socket is still open while it closes: the frames that come meanwhile are left
      close: () => {},
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
    };
    const transport = createSocketTransport({ url: 'ws://sequencer', createSocket: () => socket });
    const came: { type: string; writers: readonly string[] }[] = [];
    transport.open({
      onOpen: () => {},
      onMessage: (message, _bytes, writers) => came.push({ type: message.type, writers }),
      onClose: () => {},
    });
    const deliver = (bytes: Uint8Array): void =>
      socket.onmessage?.({ data: bytes.slice().buffer } as MessageEvent<ArrayBuffer>);
    socket.onopen?.({} as Event);
    // A message that adds the writer D to the table of the codec and has no type
    deliver(encodeCanonicalValue({ [String(MEMBER_NUMBERS.writers)]: [D] }));
    // A message after it that adds E (number 1 on the side of the codec)
    deliver(new MessageCodec().encode({ type: 'accepted', writer: E, batchNumber: 1, serial: 1 }));
    await idle();
    expect(came).toEqual([]);
    transport.close();
  });
});

describe('the sequencer of the tests that keeps one table of its writers', () => {
  it('numbers a writer the same on every connection, one that connects later too', async () => {
    const server = sequencer();
    server.oneWriterTable = true;
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    draw(a, 1);
    draw(b, 1);
    await settle(server, a, b);
    const table = [...server.writerTable.ids];
    expect([...table].sort()).toEqual([A, B, F, S].sort());
    for (const c of [a, b]) {
      table.forEach((writer, n) => {
        expect(c.connection.getWriterNumber(writer)).toBe(n);
        expect(c.connection.getWriterByNumber(n)).toBe(writer);
      });
    }
    // One that connects later: its welcome carries the whole table, its first frame
    const socket = watchedSocket(server);
    const c = connected(server, C, {
      transport: createSocketTransport({
        url: 'ws://sequencer',
        createSocket: socket.createSocket,
      }),
    });
    await settle(server, a, b, c);
    expect(socket.frames[0]?.[TYPE]).toBe('welcome');
    expect(socket.frames[0]?.[WRITERS]).toEqual(table);
    // The batches after it carry none of them again
    expect(socket.frames.slice(1).some((f) => f[WRITERS] !== undefined)).toBe(false);
    table.forEach((writer, n) => {
      expect(c.connection.getWriterNumber(writer)).toBe(n);
      expect(c.connection.getWriterByNumber(n)).toBe(writer);
    });
  });

  it('adds to the next message of a connection, in order, the writers another one put in', async () => {
    const server = sequencer();
    server.oneWriterTable = true;
    const socket = watchedSocket(server);
    const a = connected(server, A, {
      transport: createSocketTransport({
        url: 'ws://sequencer',
        createSocket: socket.createSocket,
      }),
    });
    const b = connected(server, B);
    await settle(server, a, b);
    draw(a, 1);
    await settle(server, a, b);
    const before = server.writerTable.ids.length;
    // A message to B alone names two writers new to the table: a batch of a serial B has, which
    // it leaves
    serverConnectionOf(server, B).send({
      type: 'batches',
      batches: [
        {
          writer: D,
          batchNumber: 1,
          seen: 0,
          serial: 1,
          purpose: 'edit',
          operations: [{ type: 'delete', id: rid(E, 1) }],
        },
      ],
    });
    await settle(server, a, b);
    expect(server.writerTable.ids.slice(before)).toEqual([D, E]);
    expect(a.connection.getWriterNumber(D)).toBeNull();
    const sent = socket.frames.length;
    // The next message to A names none of them, and carries both
    serverConnectionOf(server, A).send({ type: 'notice', body: 'next' });
    await settle(server, a, b);
    expect(socket.frames.slice(sent).map((f) => f[WRITERS])).toEqual([[D, E]]);
    for (const c of [a, b]) {
      expect(c.connection.getWriterNumber(D)).toBe(before);
      expect(c.connection.getWriterNumber(E)).toBe(before + 1);
      expect(c.connection.getWriterByNumber(before + 1)).toBe(E);
    }
  });
});
