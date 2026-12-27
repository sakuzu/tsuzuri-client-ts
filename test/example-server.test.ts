// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The example of a server (`examples/server`, told in `docs/server.md`) with the connections of the
 * package, over sockets in memory in place of WebSockets
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeCanonicalValue, encodeCanonicalValue, type ValueObject } from '@sakuzu/tabane';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sequencer } from '../examples/server/sequencer.js';
import type { Operation } from '../src/batch.js';
import { compactMessage, readableMessage, WriterTable } from '../src/compact.js';
import { Connection } from '../src/connection.js';
import { generateClientWriterId, recordId } from '../src/ids.js';
import { Replica } from '../src/replica.js';
import type { Schema } from '../src/schema.js';
import { summarize, summaryDigest } from '../src/summary.js';
import { createSocketTransport, type MessageSocket } from '../src/transport.js';

/** What a test does when the file of a document is made to survive a crash */
const disk = vi.hoisted(() => ({ onSync: () => {} }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const fsyncSync = (file: number) => {
    disk.onSync();
    fs.fsyncSync(file);
  };
  return { ...fs, fsyncSync };
});

const DOCUMENT = 'b6f7c1d0-0000-4000-8000-000000000001';
const SCHEMA: Schema = {
  name: 'example.board',
  version: '1.0',
  kinds: { note: { parents: ['$root'], fields: { text: { type: 'string' } } } },
};

let directory: string;
let sequencer: Sequencer;
/** The sockets open, to end them as a network that fails */
const sockets = new Set<() => void>();
const connections: Connection[] = [];
/** Whether what the server sends is lost on its way */
let lost = false;

const open = (batchBytes?: number, documentBytes?: number) =>
  new Sequencer({
    directory,
    schema: SCHEMA,
    // A credential is the id of the user, `reader` one who may only read
    authenticate: async (credential) =>
      typeof credential === 'string' && credential !== ''
        ? { user: credential, readOnly: credential === 'reader' }
        : null,
    ...(batchBytes !== undefined && { batchBytes }),
    ...(documentBytes !== undefined && { documentBytes }),
  });

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'tsuzuri-server-'));
  sequencer = open();
});

afterEach(() => {
  for (const c of connections.splice(0)) c.close();
  sequencer.close();
  sockets.clear();
  lost = false;
  disk.onSync = () => {};
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true });
});

/** A socket of a client, its frames taken by the sequencer that runs when it opens */
function createSocket(): MessageSocket {
  let closed = false;
  const end = () => {
    if (closed) return;
    closed = true;
    sockets.delete(end);
    setTimeout(() => socket.onclose?.({ code: 1000, reason: '' } as CloseEvent), 0);
  };
  const server = sequencer.connect({
    send: (bytes) => {
      if (lost) return;
      const data = new Uint8Array(bytes).buffer;
      setTimeout(() => socket.onmessage?.({ data } as MessageEvent<ArrayBuffer>), 0);
    },
    close: end,
  });
  const socket: MessageSocket = {
    binaryType: 'arraybuffer',
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send: (bytes) => {
      if (!closed) void server.receive(new Uint8Array(bytes));
    },
    close: () => server.end(),
  };
  sockets.add(() => server.end());
  setTimeout(() => socket.onopen?.({} as Event), 0);
  return socket;
}

function client(user: string, writer = generateClientWriterId()) {
  const replica = new Replica({ schema: SCHEMA, writer });
  const connection = new Connection({
    replica,
    document: DOCUMENT,
    transport: createSocketTransport({ url: 'ws://example', createSocket }),
    getCredential: () => user,
    random: () => 0,
  } as ConstructorParameters<typeof Connection>[0]);
  connection.onError(() => {});
  connections.push(connection);
  connection.connect();
  let last = 0;
  const note = (text: string) => {
    const id = recordId(replica.writer, ++last);
    const place = { parent: null, key: 'V' };
    replica.write([{ type: 'create', id, kind: 'note', place, fields: { text } }]);
    connection.sendWaiting();
    return id;
  };
  const textOf = (id: string) => replica.confirmed.getRecord(id)?.fields.get('text');
  return { replica, connection, note, textOf };
}
type Client = ReturnType<typeof client>;

const until = (done: () => boolean) => vi.waitFor(() => expect(done()).toBe(true), 4000);
const settled = (serial: number, ...clients: Client[]) =>
  until(() =>
    clients.every(
      ({ replica }) => replica.waiting.length === 0 && replica.confirmed.serial === serial,
    ),
  );

/** A client that writes the messages itself */
function raw() {
  const answers: Record<string, unknown>[] = [];
  const sent = new WriterTable();
  const received = new WriterTable();
  const sizes: number[] = [];
  let closed = false;
  const server = sequencer.connect({
    send: (bytes) => {
      sizes.push(bytes.length);
      answers.push(readableMessage(decodeCanonicalValue(bytes) as ValueObject, received));
    },
    close: () => {
      closed = true;
    },
  });
  return {
    answers,
    sizes,
    isClosed: () => closed,
    send: (m: Record<string, unknown>) =>
      server.receive(encodeCanonicalValue(compactMessage(m as ValueObject, sent))),
    frame: (bytes: Uint8Array) => server.receive(bytes),
    end: () => server.end(),
  };
}

const W = '1AAAAAAAAAAAA';
const V = '1BBBBBBBBBBBB';
const hello = (more: Record<string, unknown> = {}) => ({
  type: 'hello',
  protocol: 'tsuzuri/1.0',
  document: DOCUMENT,
  writer: W,
  seen: 0,
  schema: { name: 'example.board', version: '1.0' },
  capabilities: [],
  credential: 'ann',
  ...more,
});
const batch = (batchNumber: number, more: Record<string, unknown> = {}) => ({
  type: 'batch',
  writer: W,
  batchNumber,
  seen: 0,
  purpose: 'edit',
  operations: [{ type: 'set', id: `${W}-1`, field: 'text', value: batchNumber }] as Operation[],
  ...more,
});

describe('the example of a server', () => {
  it('hands the edits of each to the others, and keeps them for the next process', async () => {
    const a = client('ann');
    const b = client('ben');
    const id = a.note('Buy paint');
    await settled(1, a, b);
    expect(b.textOf(id)).toBe('Buy paint');
    for (let i = 0; i < 300; i++) {
      a.note(`a ${i}`);
      b.note(`b ${i}`);
    }
    await settled(601, a, b);

    // Another process reads what was kept: the clients go on, and a new one gets it all
    sequencer.close();
    sequencer = open();
    const c = client('ann');
    await settled(601, c);
    c.note('after');
    await settled(602, a, b, c);
    const digests = [a, b, c].map(({ replica }) => summaryDigest(summarize(replica.confirmed)));
    expect(new Set(digests).size).toBe(1);
  }, 15_000);

  it('writes the first batch of a new document, once', async () => {
    const operations: Operation[] = [
      {
        type: 'create',
        id: '0000000000000-0',
        kind: 'note',
        place: { parent: null, key: 'V' },
        fields: { text: 'Welcome' },
      },
    ];
    const start = () => {
      sequencer = new Sequencer({
        directory,
        schema: SCHEMA,
        firstOperations: operations,
        authenticate: (user) => ({ user: String(user) }),
      });
    };
    // A process that stopped before the batch was kept left an empty file
    writeFileSync(join(directory, `${DOCUMENT}.log`), '');
    start();
    const first = raw();
    await first.send(hello());
    const told = first.answers.slice(1);
    expect(told).toEqual([
      {
        type: 'batches',
        batches: [
          {
            writer: '8000000000000',
            batchNumber: 1,
            seen: 0,
            purpose: 'setup',
            operations,
            serial: 1,
            acceptedAt: expect.any(Number),
          },
        ],
      },
    ]);
    // The batches of the users follow it, in this process and in the next
    await first.send(batch(1));
    expect(first.answers.at(-1)).toMatchObject({ type: 'accepted', serial: 2 });
    first.end();
    sequencer.close();
    start();
    const a = client('ann');
    await settled(2, a);
    expect(a.textOf('0000000000000-0')).toBe('Welcome');
    const id = a.note('after');
    await settled(3, a);
    expect(a.textOf(id)).toBe('after');
    const again = raw();
    await again.send(hello({ writer: V }));
    const batches = again.answers.slice(1).flatMap((m) => m.batches as { writer: string }[]);
    expect(batches.map((b) => b.writer)).toEqual(['8000000000000', W, a.replica.writer]);
    expect([batches[0]]).toEqual(told[0]?.batches);
  });

  it('opens no document whose first batch cannot be sent, and keeps nothing of it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    sequencer = new Sequencer({
      directory,
      schema: SCHEMA,
      firstOperations: [{ type: 'create', unknown: undefined }] as unknown as Operation[],
      authenticate: () => ({ user: 'ann' }),
    });
    const c = raw();
    await c.send(hello());
    expect(c.answers).toEqual([{ type: 'closing', reason: 'unavailable', retryable: true }]);
    expect(readFileSync(join(directory, `${DOCUMENT}.log`))).toHaveLength(0);
  });

  it('takes the schema and the first operations of a file, and has its own without one', async () => {
    const path = '../examples/server/schema.js';
    const load = async (file: string | undefined) => {
      vi.stubEnv('DOCUMENT_FILE', file);
      vi.resetModules();
      return (await import(path)) as typeof import('../examples/server/schema.js');
    };
    try {
      expect(await load(undefined)).toMatchObject({ schema: SCHEMA, firstOperations: [] });
      const file = join(directory, 'document.json');
      const given = {
        schema: { ...SCHEMA, name: 'example.other' },
        firstOperations: [{ type: 'create', id: '0000000000000-0', kind: 'note' }],
      };
      writeFileSync(file, JSON.stringify(given));
      expect(await load(file)).toMatchObject(given);
      writeFileSync(file, JSON.stringify({ schema: { name: 'example.other' } }));
      await expect(load(file)).rejects.toThrow();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('gives one serial to a batch sent again', async () => {
    const a = client('ann');
    await until(() => a.connection.status === 'online');
    const watcher = raw();
    await watcher.send(hello({ credential: 'ben' }));
    // The batches come and are kept, and the network fails before the answers come
    lost = true;
    const ids = [a.note('one'), a.note('two')];
    await until(() => watcher.answers.filter((m) => m.type === 'batches').length === 2);
    expect(a.replica.waiting).toHaveLength(2);
    for (const end of [...sockets]) end();
    lost = false;
    await settled(2, a);
    watcher.end();
    expect(ids.map(a.textOf)).toEqual(['one', 'two']);

    const c = raw();
    await c.send(hello());
    for (const n of [1, 1, 3, 2]) await c.send(batch(n));
    await c.send(batch(1, { purpose: 'undo' }));
    expect(c.answers.filter((m) => m.type !== 'welcome' && m.type !== 'batches')).toEqual([
      { type: 'accepted', writer: W, batchNumber: 1, serial: 3 },
      { type: 'accepted', writer: W, batchNumber: 1, serial: 3 },
      { type: 'accepted', writer: W, batchNumber: 3, serial: 4 },
      expect.objectContaining({ batchNumber: 2, retryable: false, reason: 'unverifiable' }),
      expect.objectContaining({ batchNumber: 1, retryable: false, reason: 'collision' }),
    ]);
  });

  it('refuses a batch it cannot take, and keeps the connection', async () => {
    sequencer = open(1000);
    const c = raw();
    await c.send(hello({ adopt: [V] }));
    const refused: [Record<string, unknown>, string][] = [
      [batch(1, { writer: '1CCCCCCCCCCCC' }), 'invalid'],
      [batch(1, { writer: '8SSSSSSSSSSSS' }), 'invalid'],
      [batch(0), 'invalid'],
      [batch(1, { seen: -1 }), 'invalid'],
      [batch(1, { operations: [{ type: 'migrate' }] }), 'invalid'],
      [batch(1, { operations: [{ type: 'attach' }] }), 'invalid'],
      [batch(1, { previousWriters: ['1CCCCCCCCCCCC'] }), 'invalid'],
      [batch(1, { operations: [{ type: 'set', value: 'x'.repeat(1000) }] }), 'limit'],
    ];
    for (const [b, reason] of refused) {
      await c.send(b);
      expect(c.answers.at(-1)).toMatchObject({ type: 'refused', retryable: false, reason });
    }
    await c.send(batch(1, { writer: V }));
    await c.send(batch(1, { previousWriters: [V], time: 5 }));
    expect(c.answers.at(-1)).toMatchObject({ type: 'accepted', serial: 2 });

    const reader = raw();
    await reader.send(hello({ writer: '1DDDDDDDDDDDD', credential: 'reader' }));
    expect(reader.answers[0]).toMatchObject({ type: 'welcome', readOnly: true });
    await reader.send(batch(1, { writer: '1DDDDDDDDDDDD' }));
    expect(reader.answers.at(-1)).toMatchObject({ type: 'refused', reason: 'readOnly' });
  });

  it('looks at what it took before at what the connection may write', async () => {
    const first = raw();
    await first.send(hello());
    await first.send(batch(1));
    await first.send(batch(3));
    // A connection that names another writer only: of the same user, and of another
    for (const named of [{ writer: V }, { writer: '1DDDDDDDDDDDD', credential: 'ben' }]) {
      const other = raw();
      await other.send(hello(named));
      await other.send(batch(1));
      expect(other.answers.at(-1)).toMatchObject({ type: 'accepted', serial: 1 });
      await other.send(batch(1, { purpose: 'other' }));
      expect(other.answers.at(-1)).toMatchObject({ type: 'refused', reason: 'collision' });
      await other.send(batch(2));
      expect(other.answers.at(-1)).toMatchObject({ type: 'refused', reason: 'unverifiable' });
      await other.send(batch(4));
      expect(other.answers.at(-1)).toMatchObject({ type: 'refused', reason: 'invalid' });
      other.end();
    }
    // One that adopts it while another user holds it
    const adopts = raw();
    await adopts.send(hello({ writer: V, adopt: [W], credential: 'ben' }));
    await adopts.send(batch(2));
    expect(adopts.answers.at(-1)).toMatchObject({ type: 'refused', reason: 'unverifiable' });
    await adopts.send(batch(4));
    expect(adopts.answers.at(-1)).toMatchObject({ type: 'refused', reason: 'writerInUse' });
  });

  it('refuses a batch it could read and not hand on', async () => {
    const nested = (depth: number) => {
      let v: unknown = 1;
      for (let i = 0; i < depth; i++) v = [v];
      return v;
    };
    const c = raw();
    await c.send(hello());
    // The bytes of batches no writer of the package writes: the members are numbers (11.8)
    const frame = (
      batchNumber: number,
      operation: Record<string, unknown>,
      more: Record<string, unknown> = {},
    ) =>
      c.frame(
        encodeCanonicalValue({
          '0': 'batch',
          ...(batchNumber === 1 && { '28': [W] }),
          '10': 0,
          '11': batchNumber,
          '12': 0,
          '13': 'edit',
          '14': [operation],
          ...more,
        } as ValueObject),
      );
    const set = (value: unknown) => ({ '0': 'set', '1': [0, 1], '2': 'text', '3': value });
    const refused = [
      { ...set(1), '99': 1 },
      { '0': 'restore', '1': [0, 1], '9': { '18': { '10': [1] } } },
      set(nested(28)),
      set(nested(29)),
    ];
    for (const [i, operation] of refused.entries()) {
      await frame(i + 1, operation);
      expect(c.answers.at(-1)).toMatchObject({ batchNumber: i + 1, reason: 'invalid' });
    }
    // One the batch itself holds, which its digest would not count
    await frame(5, set(1), { '99': 1 });
    expect(c.answers.at(-1)).toMatchObject({ batchNumber: 5, reason: 'invalid' });
    await frame(5, set(nested(27)));
    expect(c.answers.at(-1)).toMatchObject({ type: 'accepted', serial: 1 });
    c.end();
    const later = raw();
    await later.send(hello({ writer: V }));
    expect(later.answers.at(-1)).toMatchObject({ type: 'batches', batches: [{ batchNumber: 5 }] });
  });

  it('tells nobody of a batch before it is kept, nor of one it cannot keep', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const a = raw();
    const b = raw();
    await a.send(hello());
    await b.send(hello({ writer: V }));
    const file = join(directory, `${DOCUMENT}.log`);
    const told: number[][] = [];
    disk.onSync = () => told.push([a.answers.length, b.answers.length]);
    await a.send(batch(1));
    expect(told).toEqual([[1, 1]]);
    expect([a.answers.length, b.answers.length]).toEqual([2, 2]);

    const kept = readFileSync(file);
    disk.onSync = () => {
      throw new Error('the disk is full');
    };
    await a.send(batch(2));
    for (const c of [a, b]) {
      expect(c.answers.slice(2)).toEqual([
        { type: 'closing', reason: 'unavailable', retryable: true },
      ]);
      expect(c.isClosed()).toBe(true);
    }
    expect(readFileSync(file).equals(kept)).toBe(true);
    disk.onSync = () => {};
    const again = raw();
    await again.send(hello({ seen: 1 }));
    await again.send(batch(2));
    expect(again.answers.at(-1)).toMatchObject({ type: 'accepted', serial: 2 });
  });

  it('sends a long log in messages a client can take', async () => {
    const c = raw();
    await c.send(hello());
    const value = 'x'.repeat(900_000);
    for (let n = 1; n <= 10; n++) {
      await c.send(batch(n, { operations: [{ type: 'set', id: `${W}-1`, field: 'text', value }] }));
    }
    for (let n = 11; n <= 230; n++) await c.send(batch(n));
    const later = raw();
    await later.send(hello({ writer: V }));
    expect(Math.max(...later.sizes)).toBeLessThan(4.1 * 2 ** 20);
    const parts = later.answers.slice(1).map((m) => (m.batches as { serial: number }[]).length);
    expect(parts).toEqual([4, 4, 200, 22]);
    expect(later.answers.slice(1).flatMap((m) => m.batches)).toMatchObject(
      Array.from({ length: 230 }, (_, i) => ({ serial: i + 1 })),
    );
  });

  it('takes no batch for now once the file of a document is full', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    sequencer = open(undefined, 100);
    const c = raw();
    await c.send(hello());
    for (const n of [1, 2, 3, 1]) await c.send(batch(n));
    const full = { type: 'refused', retryable: true, reason: 'maintenance' };
    expect(c.answers.slice(1)).toMatchObject([
      { type: 'accepted', batchNumber: 1, serial: 1 },
      { ...full, batchNumber: 2 },
      { ...full, batchNumber: 3 },
      { type: 'accepted', batchNumber: 1, serial: 1 },
    ]);
    expect(error).toHaveBeenCalledTimes(1);
    c.end();
    // With room again, the batches that waited are taken
    sequencer = open();
    const again = raw();
    await again.send(hello({ seen: 1 }));
    for (const n of [2, 3]) await again.send(batch(n));
    expect(again.answers.slice(-2)).toMatchObject([{ serial: 2 }, { serial: 3 }]);
  });

  it('closes a connection it cannot serve, and says why', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const closed: [Record<string, unknown>, string][] = [
      [hello({ seen: 'x' }), 'invalid'],
      [hello({ document: '../other' }), 'invalid'],
      [hello({ writer: '8SSSSSSSSSSSS' }), 'invalid'],
      [hello({ protocol: 'tsuzuri/2.0' }), 'protocol'],
      [hello({ credential: '' }), 'credential'],
      [hello({ schema: { name: 'example.board', version: '2.0' } }), 'schema'],
    ];
    for (const [m, reason] of closed) {
      const c = raw();
      await c.send(m);
      expect(c.answers).toEqual([{ type: 'closing', reason, retryable: false }]);
      expect(c.isClosed()).toBe(true);
    }
    expect(readdirSync(directory)).toEqual([]);
    // What checks the credentials fails: the client tries again later
    sequencer = new Sequencer({
      directory,
      schema: SCHEMA,
      authenticate: () => Promise.reject(new Error('no answer')),
    });
    const waits = raw();
    await waits.send(hello());
    expect(waits.answers).toEqual([{ type: 'closing', reason: 'unavailable', retryable: true }]);
    sequencer = open();
    const c = raw();
    await c.send(hello());
    // What came with the frame that closes the connection is not taken
    void c.frame(new Uint8Array([1, 2, 3]));
    await c.send(batch(1));
    expect(c.isClosed()).toBe(true);
    const next = raw();
    await next.send(hello());
    expect(next.answers).toMatchObject([{ type: 'welcome', serial: 0 }]);
  });

  it('lets one connection write as a writer, and none of another user', async () => {
    const first = raw();
    await first.send(hello());
    await first.send(batch(1));
    // Another user names the writer, while it is open and after
    const other = raw();
    await other.send(hello({ credential: 'ben' }));
    expect(other.answers).toEqual([{ type: 'closing', reason: 'writerInUse', retryable: true }]);
    expect(first.isClosed()).toBe(false);
    // A writer that wrote nothing yet is of the connection that has it
    const silent = raw();
    await silent.send(hello({ writer: V }));
    const takes = raw();
    await takes.send(hello({ writer: V, credential: 'ben' }));
    expect(takes.answers).toEqual([{ type: 'closing', reason: 'writerInUse', retryable: true }]);
    expect(silent.isClosed()).toBe(false);
    silent.end();
    // A user who adopts a writer of another does not write as it
    const adopts = raw();
    await adopts.send(hello({ writer: V, adopt: [W], credential: 'ben' }));
    await adopts.send(batch(2));
    expect(adopts.answers.at(-1)).toMatchObject({ type: 'refused', reason: 'writerInUse' });
    // The same user takes the place of the connection before, and does not hold the writer yet
    const second = raw();
    await second.send(hello());
    expect(first.answers.at(-1)).toMatchObject({ type: 'closing', reason: 'writerInUse' });
    expect(first.isClosed()).toBe(true);
    await second.send(batch(1));
    expect(second.answers.at(-1)).toMatchObject({ type: 'accepted', serial: 1 });
    await second.send(batch(2));
    expect(second.answers.at(-1)).toMatchObject({ type: 'refused', reason: 'writerInUse' });
    second.end();
    const late = raw();
    await late.send(hello({ credential: 'ben' }));
    expect(late.answers).toEqual([{ type: 'closing', reason: 'writerInUse', retryable: true }]);
    const third = raw();
    await third.send(hello({ seen: 1 }));
    await third.send(batch(2));
    expect(third.answers.at(-1)).toMatchObject({ type: 'accepted', serial: 2 });
  });

  it('drops a batch written in part, and does not open a file damaged elsewhere', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const file = join(directory, `${DOCUMENT}.log`);
    const first = raw();
    await first.send(hello());
    await first.send(batch(1));
    const one = readFileSync(file);
    await first.send(batch(2));
    const two = readFileSync(file);
    await first.send(batch(3));
    first.end();
    const three = readFileSync(file);

    const openWith = async (bytes: Uint8Array) => {
      writeFileSync(file, bytes);
      const c = raw();
      await c.send(hello());
      c.end();
      return c.answers;
    };
    const zeros = (n: number) => Buffer.alloc(n);
    // The third batch, as a crash can leave it
    const inPart = [
      three.subarray(0, two.length + 3),
      three.subarray(0, two.length + 40),
      three.subarray(0, three.length - 1),
      Buffer.concat([two, zeros(3)]),
      Buffer.concat([two, zeros(500)]),
      Buffer.concat([three.subarray(0, two.length + 20), zeros(500)]),
      Buffer.concat([three.subarray(0, three.length - 5), zeros(5)]),
    ];
    for (const [i, bytes] of inPart.entries()) {
      const answers = await openWith(bytes);
      expect(answers[0], `${i}`).toMatchObject({ type: 'welcome', serial: 2 });
      expect(readFileSync(file).equals(two), `${i}`).toBe(true);
    }
    expect(console.error).toHaveBeenCalledTimes(inPart.length);
    expect(readdirSync(directory).length).toBeGreaterThan(1);

    // Any byte of a batch before the last: its length, its digest, the check of them, its bytes
    for (const at of [0, 1, 3, 10, 38, 45]) {
      const bytes = Buffer.from(three);
      bytes[one.length + at] = (bytes[one.length + at] as number) ^ 1;
      expect(await openWith(bytes), `${at}`).toEqual([
        { type: 'closing', reason: 'unavailable', retryable: true },
      ]);
      expect(readFileSync(file).equals(bytes), `${at}`).toBe(true);
    }
  });

  it('starts a replica again that has more than the log', async () => {
    const c = raw();
    await c.send(hello());
    await c.send(batch(1));
    await c.send({ type: 'catchUp', serial: 9 });
    expect(c.answers.slice(-2)).toMatchObject([
      { type: 'reset', snapshot: null },
      { type: 'batches', batches: [{ serial: 1, user: { id: 'ann', verified: true } }] },
    ]);
  });
});
