// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * What a connection does in tasks of a short time: it applies the batches due, and folds the records
 * into columns while batches come and once none did for a while. Cut into tasks or not, the document
 * is the same
 */

import { describe, expect, it, vi } from 'vitest';
import type { Batch, Operation, SequencedBatch } from '../src/batch.js';
import { Connection } from '../src/connection.js';
import { UndoHistory } from '../src/history.js';
import { Presence } from '../src/presence.js';
import { Replica, type WriterChange } from '../src/replica.js';
import type { MemoryRulesState } from '../src/store.js';
import { summarize, summaryDigest } from '../src/summary.js';
import { TaskSlicer } from '../src/task-slicer.js';
import type { Transport, TransportListener } from '../src/transport.js';
import type { Message } from '../src/wire.js';
import { A, B, DRAWING, figure, L1, rid, S } from './scenarios/common.js';
import { connected, DOCUMENT, idle, sequencer, settle, until } from './support/connected.js';

/** A slicer whose tasks do `units` pieces of work: each time it is asked, its clock moves on */
function slicerOf(units: number): TaskSlicer {
  let now = 0;
  return new TaskSlicer({ sliceMs: units, getTime: () => now++ });
}

/** A transport driven by hand */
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
}

/** A client of writer A over a transport driven by hand, welcomed at the serial of an empty document */
async function handClient(slicer: TaskSlicer) {
  const replica = new Replica({ schema: DRAWING, writer: A });
  const transport = new HandTransport();
  const timers: { readonly task: () => void; readonly ms: number }[] = [];
  const presence = new Presence({
    getConfirmedSerial: () => replica.confirmed.serial,
    getWriter: () => replica.writer,
  });
  const connection = new Connection({
    replica,
    transport,
    presence,
    document: DOCUMENT,
    getCredential: () => 'token',
    slicer,
    setTimer: (task, ms) => timers.push({ task, ms }),
  });
  let serial = 0;
  const log: SequencedBatch[] = [];
  /** Answers the hello of the transport opened next, with the batches after the serial it has */
  const welcome = async (opened: number) => {
    await until(() => transport.opened === opened && transport.listener !== null);
    transport.listener?.onOpen();
    transport.tell({
      type: 'welcome',
      protocol: 'tsuzuri/1.0',
      serial,
      snapshot: null,
      capabilities: [],
      limits: {},
      durable: true,
      readOnly: false,
    });
    const seen = replica.confirmed.serial;
    if (serial > seen) transport.tell({ type: 'batches', batches: log.slice(seen) });
  };
  connection.connect();
  await welcome(1);
  /** Tells batches of a writer of a server in one message, each of the operations given */
  const batches = (...operations: Operation[][]) => {
    const list = operations.map((ops): SequencedBatch => {
      serial++;
      return {
        writer: S,
        batchNumber: serial,
        seen: 0,
        purpose: 'edit',
        operations: ops,
        serial,
      };
    });
    log.push(...list);
    transport.tell({ type: 'batches', batches: list });
  };
  batches([{ type: 'create', id: L1, kind: 'layer', place: { parent: null, key: 'V' } }]);
  let made = 0;
  /** Tells the client that a batch of it was accepted */
  const accept = (batch: Batch) => {
    serial++;
    log.push({ ...batch, serial });
    transport.tell({
      type: 'accepted',
      writer: batch.writer,
      batchNumber: batch.batchNumber,
      serial,
    });
  };
  /** Loses the last batch, as a sequencer that keeps its log late does */
  const lose = () => {
    log.pop();
    serial--;
  };
  /** Operations that make `count` figures */
  const figures = (count: number) =>
    Array.from({ length: count }, () => figure(rid(S, ++made + 10), L1, `V${made}1`));
  return {
    replica,
    connection,
    presence,
    transport,
    timers,
    batches,
    accept,
    log,
    lose,
    welcome,
    figures,
    confirmed: () => replica.confirmed as MemoryRulesState,
    /** The timers set and not run yet of a time */
    timersOf: (ms: number) => timers.filter((t) => t.ms === ms),
  };
}

const NEVER_OVER = () => new TaskSlicer({ getTime: () => 0 });

describe('the batches due, applied in tasks', () => {
  it('leaves the rest of the batches of one message to other tasks, once the time is used', async () => {
    const slicer = slicerOf(10);
    const c = await handClient(slicer);
    await idle();
    /** The serial as each task ends */
    const steps: number[] = [];
    const post = slicer.post.bind(slicer);
    slicer.post = (task) => {
      steps.push(c.replica.confirmed.serial);
      post(task);
    };
    c.batches(...Array.from({ length: 200 }, () => c.figures(1)));
    expect(steps).toEqual([c.replica.confirmed.serial]);
    // A batch that comes meanwhile waits for its turn
    c.batches(c.figures(1));
    expect(c.replica.confirmed.serial).toBe(steps[0]);
    await until(() => c.replica.confirmed.serial === 202);
    // No task applied more than its time lets it
    for (const [i, serial] of [...steps, 202].entries()) {
      expect(serial - (steps[i - 1] ?? 1)).toBeLessThanOrEqual(10);
    }
    expect(steps.length).toBeGreaterThanOrEqual(20);
    expect([...c.replica.confirmed.listRecordIds()]).toHaveLength(202);
  });

  it('applies nothing more of a connection closed meanwhile', async () => {
    const c = await handClient(slicerOf(5));
    await idle();
    c.batches(...Array.from({ length: 50 }, () => c.figures(1)));
    c.connection.close();
    const { serial } = c.replica.confirmed;
    expect(serial).toBeLessThan(50);
    await idle(20);
    expect(c.replica.confirmed.serial).toBe(serial);
  });

  it('gives the document it gives in one task, over ends, connects and batches of its own', async () => {
    const server = sequencer();
    const writer = connected(server, B, { slicer: NEVER_OVER() });
    const cut = connected(server, A, { slicer: slicerOf(4) });
    await settle(server, writer, cut);
    for (let round = 0; round < 12; round++) {
      for (let k = 0; k < 20; k++) {
        const n = round * 20 + k + 1;
        writer.history.edit([figure(rid(B, n), L1, `V${n}1`)]);
        writer.history.edit([{ type: 'set', id: rid(B, n), field: 'p.n', value: n }]);
      }
      writer.connection.sendWaiting();
      cut.history.edit([figure(rid(A, round + 1), L1, `W${round + 1}1`)]);
      cut.connection.sendWaiting();
      await idle(1);
      // What is left is so as an end, a close, a reset or an acceptance comes
      if (round % 4 === 1) for (const c of [...server.connections]) if (c.writer === A) c.drop();
      if (round % 4 === 2) {
        cut.connection.close();
        cut.connection.connect();
      }
      if (round % 4 === 3) server.resetOf(A, null);
    }
    await settle(server, writer, cut);
    const digest = (c: typeof cut) => summaryDigest(summarize(c.replica.confirmed));
    expect(digest(cut)).toBe(digest(writer));
    expect(cut.replica.writer).toBe(A);
    expect([...cut.replica.confirmed.listRecordIds()]).toHaveLength(2 + 240 + 12);
  });
});

describe('a batch accepted that waits for another task', () => {
  const ENDS = {
    'the connection is closed, its writer id in use': { type: 'closing', reason: 'writerInUse' },
    'a later batch is refused as a collision': { type: 'refused', reason: 'collision' },
  };
  for (const [what, message] of Object.entries(ENDS)) {
    it(`is not made again under a new writer id when ${what}`, async () => {
      for (let before = 0; before < 12; before++) {
        const c = await handClient(slicerOf(5));
        await idle();
        const { replica, connection, transport } = c;
        const refused = message.type === 'refused';
        replica.write([figure(rid(A, 1), L1, 'W')]);
        if (refused) replica.write([figure(rid(A, 2), L1, 'X')]);
        connection.sendWaiting();
        const [first] = replica.waiting;
        c.batches(...Array.from({ length: before }, () => c.figures(1)));
        c.accept(first as Batch);
        transport.tell({
          ...message,
          retryable: !refused,
          ...(refused && { writer: A, batchNumber: 2 }),
        });
        // Its batch comes with its serial on the next connection
        transport.listener?.onClose(1006, '');
        for (const { task } of c.timers) task();
        await c.welcome(2);
        await until(() => connection.status === 'online');
        const { writer } = replica;
        expect(writer).not.toBe(A);
        expect(replica.waiting.map((b) => b.writer)).toEqual(refused ? [writer] : []);
        const ids = [...replica.shown.listRecordIds()].filter((id) => !id.startsWith(S));
        expect(ids.filter((id) => id !== L1).sort()).toEqual(
          [rid(A, 1), ...(refused ? [rid(writer, 1)] : [])].sort(),
        );
        connection.close();
      }
    });
  }
});

describe('a batch whose serial was told, once the writer id changes', () => {
  const inUse = { type: 'closing', reason: 'writerInUse', retryable: true };
  type Client = Awaited<ReturnType<typeof handClient>>;
  /** A client of a figure accepted after eight batches: it did not reach it in the task of now */
  const waiting = async (): Promise<Client> => {
    const c = await handClient(slicerOf(5));
    await idle();
    c.replica.write([figure(rid(A, 1), L1, 'W')]);
    c.connection.sendWaiting();
    c.batches(...Array.from({ length: 8 }, () => c.figures(1)));
    c.accept(c.replica.waiting[0] as Batch);
    expect(c.replica.confirmed.serial).toBeLessThan(9);
    expect(c.replica.waiting).toHaveLength(1);
    return c;
  };
  /** Runs the timer that connects again */
  const again = (c: Client) =>
    c.timers
      .filter((t) => t.ms !== 1000)
      .at(-1)
      ?.task();
  /** The figure is in the document once, under the id it had, and nothing waits */
  const once = async (c: Client, opened: number) => {
    await c.welcome(opened);
    await until(() => c.connection.status === 'online');
    expect(c.replica.writer).not.toBe(A);
    expect(c.replica.waiting).toEqual([]);
    const own = [...c.replica.shown.listRecordIds()].filter((id) => !id.startsWith(S));
    expect(own.filter((id) => id !== L1)).toEqual([rid(A, 1)]);
    expect(c.transport.sent.filter((m) => m.type === 'batch')).toHaveLength(1);
    c.connection.close();
  };

  it('is there once when a listener told of the closing closes the connection', async () => {
    const c = await waiting();
    c.connection.onClosing(() => c.connection.close());
    c.transport.tell(inUse);
    expect(c.connection.status).toBe('closed');
    c.connection.connect();
    await once(c, 2);
  });

  it('is there once when the connection ended before, and the next one is closed', async () => {
    const c = await waiting();
    c.transport.listener?.onClose(1006, '');
    again(c);
    await until(() => c.transport.opened === 2);
    c.transport.listener?.onOpen();
    c.transport.tell(inUse);
    c.transport.listener?.onClose(1000, '');
    again(c);
    await once(c, 3);
  });

  it('is there once when a refusal ended the connection before', async () => {
    const c = await waiting();
    c.transport.tell({
      type: 'refused',
      writer: A,
      batchNumber: 1,
      retryable: false,
      reason: 'writerInUse',
    });
    expect(c.replica.writer).toBe(A);
    again(c);
    await until(() => c.transport.opened === 2);
    c.transport.listener?.onOpen();
    c.transport.tell(inUse);
    c.transport.listener?.onClose(1000, '');
    again(c);
    await once(c, 3);
  });

  it('has its turn on the connection still open, which tells no stop', async () => {
    const c = await waiting();
    const stalls: unknown[] = [];
    c.connection.subscribeStall((stall) => stalls.push(stall));
    c.transport.tell(inUse);
    await until(() => c.replica.confirmed.serial === 10);
    expect(stalls).toEqual([]);
    expect(c.replica.waiting).toEqual([]);
    expect(c.replica.confirmed.getRecord(rid(A, 1))?.deleted).toBe(false);
    c.connection.close();
  });

  it('is there once when its acceptance was lost', async () => {
    const c = await handClient(slicerOf(5));
    await idle();
    c.replica.write([figure(rid(A, 1), L1, 'W')]);
    c.connection.sendWaiting();
    const { listener } = c.transport;
    c.transport.close();
    c.accept(c.replica.waiting[0] as Batch);
    listener?.onClose(1006, '');
    again(c);
    await until(() => c.transport.opened === 2);
    c.transport.listener?.onOpen();
    c.transport.tell(inUse);
    c.transport.listener?.onClose(1000, '');
    again(c);
    await once(c, 3);
  });

  it.each([
    ['', 0],
    [', its serial given to another batch', 1],
    [', and other batches came since', 3],
  ])('is made again when the sequencer lost it since%s', async (_what, others) => {
    const c = await waiting();
    c.transport.tell(inUse);
    c.transport.listener?.onClose(1000, '');
    c.lose();
    for (let i = 0; i < others; i++) c.batches(c.figures(1));
    again(c);
    await c.welcome(2);
    await until(() => c.connection.status === 'online');
    const { writer } = c.replica;
    expect(writer).not.toBe(A);
    expect(c.replica.waiting.map((b) => [b.writer, b.batchNumber])).toEqual([[writer, 1]]);
    expect(c.transport.sent.at(-1)).toMatchObject({ type: 'batch', writer, batchNumber: 1 });
    c.connection.close();
  });

  it.each(['closing', 'refused'])(
    'is made again when the sequencer holds another batch of its number (%s)',
    async (type) => {
      const c = await handClient(slicerOf(5));
      await idle();
      c.replica.write([figure(rid(A, 1), L1, 'W')]);
      c.connection.sendWaiting();
      // Another instance under the writer id, of two batches: the client has one
      c.transport.tell(
        type === 'closing'
          ? inUse
          : { type, writer: A, batchNumber: 1, retryable: false, reason: 'collision' },
      );
      c.transport.listener?.onClose(1000, '');
      c.accept({
        writer: A,
        batchNumber: 1,
        seen: 0,
        purpose: 'edit',
        operations: [figure(rid(A, 1), L1, 'Z')],
      });
      c.accept({
        writer: A,
        batchNumber: 2,
        seen: 0,
        purpose: 'edit',
        operations: [figure(rid(A, 2), L1, 'Z1')],
      });
      again(c);
      await c.welcome(2);
      await until(() => c.connection.status === 'online');
      const { writer } = c.replica;
      expect(writer).not.toBe(A);
      const own = [...c.replica.shown.listRecordIds()].filter((id) => !id.startsWith(S));
      expect(own.filter((id) => id !== L1).sort()).toEqual(
        [rid(A, 1), rid(A, 2), rid(writer, 1)].sort(),
      );
      expect(c.replica.shown.getRecord(rid(A, 1))?.place?.key).toBe('Z');
      expect(c.replica.shown.getRecord(rid(writer, 1))?.place?.key).toBe('W');
      c.connection.close();
    },
  );

  it('is taken from the log though an earlier batch was refused as a collision', async () => {
    const c = await handClient(NEVER_OVER());
    const other: Batch = {
      writer: A,
      batchNumber: 1,
      seen: 0,
      purpose: 'edit',
      operations: [figure(rid(A, 7), L1, 'Z')],
    };
    c.replica.write([figure(rid(A, 1), L1, 'W')]);
    c.replica.write([figure(rid(A, 2), L1, 'X')]);
    c.connection.sendWaiting();
    const second = c.replica.waiting[1] as Batch;
    // The sequencer holds another first batch, and takes the second one
    c.transport.tell({
      type: 'refused',
      writer: A,
      batchNumber: 1,
      retryable: false,
      reason: 'collision',
    });
    c.accept(other);
    c.accept(second);
    again(c);
    await c.welcome(2);
    await until(() => c.connection.status === 'online');
    const { writer } = c.replica;
    expect(writer).not.toBe(A);
    expect(c.replica.waiting.map((b) => [b.writer, b.batchNumber])).toEqual([[writer, 1]]);
    const own = [...c.replica.shown.listRecordIds()].filter((id) => !id.startsWith(S));
    expect(own.filter((id) => id !== L1).sort()).toEqual(
      [rid(A, 2), rid(A, 7), rid(writer, 1)].sort(),
    );
    c.connection.close();
  });

  it('keeps its writer id on the connection that lost it, caught up again by a reset', async () => {
    const c = await handClient(NEVER_OVER());
    c.replica.write([figure(rid(A, 1), L1, 'W')]);
    c.connection.sendWaiting();
    const sent = c.transport.sent.length;
    c.transport.tell(inUse);
    c.transport.tell({ type: 'reset', snapshot: null });
    await until(() => c.connection.status === 'online');
    expect(c.replica.writer).toBe(A);
    expect(c.transport.sent.slice(sent).filter((m) => m.type === 'batch')).toMatchObject([
      { writer: A, batchNumber: 1 },
    ]);
    c.connection.close();
  });

  it('shows the presence of the instance that holds the writer id meanwhile', async () => {
    const c = await handClient(NEVER_OVER());
    c.transport.tell(inUse);
    c.transport.listener?.onClose(1000, '');
    again(c);
    // It is not caught up: the document is ahead of what came
    c.batches(c.figures(1));
    const tell = c.transport.tell.bind(c.transport);
    c.transport.tell = (m) => {
      if (m.type !== 'batches') tell(m);
    };
    await c.welcome(2);
    expect(c.connection.status).toBe('catchingUp');
    expect(c.replica.writer).toBe(A);
    c.transport.tell({ type: 'presence', writer: A, state: { cursor: [1, 1] }, drags: {} });
    expect([...c.presence.listOthers().keys()]).toEqual([A]);
    c.connection.close();
  });

  it('is applied when its acceptance comes again after the batch itself, once reset', async () => {
    const c = await handClient(slicerOf(5));
    await idle();
    c.batches(...Array.from({ length: 8 }, () => c.figures(1)));
    c.replica.write([figure(rid(A, 1), L1, 'W')]);
    c.connection.sendWaiting();
    c.accept(c.replica.waiting[0] as Batch);
    await until(() => c.replica.confirmed.serial === 10);
    expect(c.replica.waiting).toEqual([]);
    c.transport.tell({ type: 'reset', snapshot: null });
    await until(() => c.replica.confirmed.serial === 0);
    c.transport.tell({ type: 'batches', batches: c.log });
    expect(c.replica.confirmed.serial).toBeLessThan(10);
    c.transport.tell({ type: 'accepted', writer: A, batchNumber: 1, serial: 10 });
    await until(() => c.replica.confirmed.serial === 10);
    expect(c.replica.confirmed.getRecord(rid(A, 1))?.deleted).toBe(false);
    c.connection.close();
  });

  it('has the reason of a collision when the next writer id is in use before it is taken', async () => {
    const c = await handClient(NEVER_OVER());
    c.replica.write([figure(rid(A, 1), L1, 'W')]);
    c.connection.sendWaiting();
    const reasons: string[] = [];
    c.connection.onWriterChange((change) => reasons.push(change.reason));
    c.transport.tell({
      type: 'refused',
      writer: A,
      batchNumber: 1,
      retryable: false,
      reason: 'collision',
    });
    again(c);
    await until(() => c.transport.opened === 2);
    c.transport.listener?.onOpen();
    c.transport.tell(inUse);
    c.transport.listener?.onClose(1000, '');
    again(c);
    await c.welcome(3);
    await until(() => c.connection.status === 'online');
    expect(reasons).toEqual(['collision']);
    // It is taken once: the connection opened next names it, and the replica keeps it
    const { writer } = c.replica;
    c.transport.listener?.onClose(1006, '');
    again(c);
    await c.welcome(4);
    await until(() => c.connection.status === 'online');
    expect(reasons).toHaveLength(1);
    expect(c.replica.writer).toBe(writer);
    c.connection.close();
  });

  it('has the reason of a collision when another instance wrote under the writer id in use', async () => {
    const c = await handClient(NEVER_OVER());
    c.replica.write([figure(rid(A, 1), L1, 'W')]);
    c.connection.sendWaiting();
    const changes: WriterChange[] = [];
    c.connection.onWriterChange((change) => changes.push(change));
    c.transport.tell(inUse);
    c.transport.listener?.onClose(1000, '');
    c.accept(c.replica.waiting[0] as Batch);
    c.accept({
      writer: A,
      batchNumber: 2,
      seen: 0,
      purpose: 'edit',
      operations: [figure(rid(A, 2), L1, 'Z')],
    });
    again(c);
    await c.welcome(2);
    await until(() => c.connection.status === 'online');
    expect(changes.map((x) => x.reason)).toEqual(['collision']);
    expect(c.transport.opened).toBe(2);
    c.replica.write([figure(rid(c.replica.writer, 1), L1, 'X')]);
    expect(c.replica.waiting[0]?.previousWriters).toBeUndefined();
    c.connection.close();
  });

  it('is made again once, under the last writer id, when that of the next one is in use too', async () => {
    const c = await waiting();
    c.replica.write([figure(rid(A, 2), L1, 'X')]);
    c.transport.tell(inUse);
    c.transport.listener?.onClose(1000, '');
    again(c);
    await until(() => c.transport.opened === 2);
    c.transport.listener?.onOpen();
    // What is written before the replica caught up has the writer id it has
    c.replica.write([figure(rid(A, 3), L1, 'Y')]);
    c.transport.tell(inUse);
    c.transport.listener?.onClose(1000, '');
    again(c);
    let changes = 0;
    c.connection.onWriterChange(() => changes++);
    await c.welcome(3);
    await until(() => c.connection.status === 'online');
    const { writer } = c.replica;
    expect(changes).toBe(1);
    const hellos = c.transport.sent.filter((m) => m.type === 'hello').map((m) => m.writer);
    expect(hellos[0]).toBe(A);
    expect(new Set(hellos).size).toBe(3);
    expect(hellos[2]).toBe(writer);
    expect(c.replica.waiting.map((b) => [b.writer, b.batchNumber])).toEqual([
      [writer, 1],
      [writer, 2],
    ]);
    c.connection.close();
  });
});

describe('a writer id another instance writes under', () => {
  /** What the other instance wrote under the writer id A: figures and their numbers of batches */
  const others = (count: number): Batch[] =>
    Array.from({ length: count }, (_, i) => ({
      writer: A,
      batchNumber: i + 1,
      seen: 1,
      purpose: 'edit',
      operations: [figure(rid(A, i + 1), L1, `Z${i + 1}1`, { 's.color': 'blue' })],
    }));

  it.each([
    [0, 1],
    [0, 3],
    [1, 1],
    [1, 3],
    [2, 1],
    [2, 3],
    [3, 2],
  ])('is left before a batch is sent under it: %i waiting, %i taken', async (mine, taken) => {
    const server = sequencer();
    const a = connected(server, A);
    await settle(server, a);
    a.connection.close();
    await server.delivered();
    for (let i = 1; i <= mine; i++) {
      a.history.edit([figure(rid(A, i), L1, `W${i}1`, { 's.color': 'red' })]);
    }
    for (const b of others(taken)) server.hub.submit(b);
    const refused: string[] = [];
    a.connection.onRefusal((r) => refused.push(r.reason));
    const changes: WriterChange[] = [];
    a.connection.onWriterChange((change) => changes.push(change));
    a.connection.connect();
    await settle(server, a);
    const { writer } = a.replica;
    expect(writer).not.toBe(A);
    expect(refused).toEqual([]);
    expect(changes.map((c) => c.reason)).toEqual(['collision']);
    expect(server.hub.log.slice(1).map((b) => [b.writer, b.batchNumber])).toEqual([
      ...others(taken).map((b) => [A, b.batchNumber]),
      ...Array.from({ length: mine }, (_, i) => [writer, i + 1]),
    ]);
    expect(a.replica.failed).toEqual([]);
  });

  it('is left with the edits of a figure drawn, none of which writes the figure of the other', async () => {
    const server = sequencer();
    const a = connected(server, A);
    await settle(server, a);
    a.connection.close();
    await server.delivered();
    a.history.edit([figure(rid(A, 1), L1, 'W', { 's.color': 'red' })]);
    a.history.edit([{ type: 'set', id: rid(A, 1), field: 's.color', value: 'green' }]);
    a.history.edit([figure(rid(A, 2), L1, 'X')]);
    a.history.edit([{ type: 'delete', id: rid(A, 2) }]);
    for (const b of others(1)) server.hub.submit(b);
    a.connection.connect();
    await settle(server, a);
    const { writer, confirmed, failed } = a.replica;
    expect(confirmed.getRecord(rid(A, 1))?.fields.get('s.color')).toBe('blue');
    expect(confirmed.getRecord(rid(writer, 1))?.fields.get('s.color')).toBe('green');
    expect(confirmed.getRecord(rid(writer, 2))?.deleted).toBe(true);
    expect(failed).toEqual([]);
  });

  it('is left when the other took the number of a batch dropped before it was sent', async () => {
    const server = sequencer();
    const a = connected(server, A);
    await settle(server, a);
    a.connection.close();
    await server.delivered();
    a.history.edit([figure(rid(A, 1), L1, 'W')]);
    expect(a.history.undo()).toBe('dropped');
    a.history.edit([figure(rid(A, 2), L1, 'X')]);
    a.history.edit([{ type: 'set', id: rid(A, 2), field: 's.color', value: 'green' }]);
    // The batch of the other makes the same second figure
    const [first] = others(1) as [Batch];
    server.hub.submit({
      ...first,
      operations: [1, 2].map((n) => figure(rid(A, n), L1, `Z${n}1`, { 's.color': 'blue' })),
    });
    a.connection.connect();
    await settle(server, a);
    const { writer, confirmed, failed } = a.replica;
    expect(writer).not.toBe(A);
    expect(failed).toEqual([]);
    expect(confirmed.getRecord(rid(A, 2))?.fields.get('s.color')).toBe('blue');
    expect(confirmed.getRecord(rid(writer, 1))?.fields.get('s.color')).toBe('green');
  });

  it.each([
    ['undone', false],
    ['undone and redone', true],
  ])(
    'is kept for a batch the log had though it was refused as busy, %s since',
    async (_what, redone) => {
      const c = await handClient(NEVER_OVER());
      const history = new UndoHistory(c.replica);
      c.connection.onReceived((r) => history.receive(r));
      history.edit([figure(rid(A, 1), L1, 'W')]);
      c.connection.sendWaiting();
      const kept = c.replica.waiting[0] as Batch;
      // The owner of the document was lost before it answered: the next one sends what the log holds
      c.transport.tell({
        type: 'refused',
        writer: A,
        batchNumber: 1,
        retryable: true,
        reason: 'busy',
      });
      expect(history.undo()).toBeTypeOf('number');
      if (redone) expect(history.redo()).toBe('dropped');
      c.log.push({ ...kept, serial: 2 });
      c.transport.tell({ type: 'batches', batches: c.log.slice(1) });
      expect(c.connection.status).toBe('online');
      expect(c.replica.writer).toBe(A);
      expect(c.replica.waiting.map((b) => b.batchNumber)).toEqual(redone ? [] : [2]);
      const shown = c.replica.shown.getRecord(rid(A, 1));
      expect(shown?.deleted).toBe(!redone);
      expect(history.canRedo).toBe(!redone);
      c.connection.close();
    },
  );

  it('is left online too, once such a batch comes', async () => {
    const c = await handClient(NEVER_OVER());
    c.replica.write([figure(rid(A, 1), L1, 'W')]);
    c.connection.sendWaiting();
    c.accept(c.replica.waiting[0] as Batch);
    expect(c.connection.status).toBe('online');
    const theirs = { ...(others(2)[1] as Batch), serial: 3 };
    c.log.push(theirs);
    c.transport.tell({ type: 'batches', batches: [theirs] });
    expect(c.connection.status).not.toBe('online');
    expect(c.transport.listener).toBeNull();
    c.timers
      .filter((t) => t.ms !== 1000)
      .at(-1)
      ?.task();
    await until(() => c.transport.opened === 2);
    c.transport.listener?.onOpen();
    const hello = c.transport.sent.at(-1);
    expect(hello).toMatchObject({ type: 'hello', seen: 3 });
    expect(hello?.writer).not.toBe(A);
    c.connection.close();
  });

  it('is kept when the batches of the instance itself come again after a reset', async () => {
    const c = await handClient(NEVER_OVER());
    c.replica.write([figure(rid(A, 1), L1, 'W')]);
    c.connection.sendWaiting();
    c.accept(c.replica.waiting[0] as Batch);
    c.transport.tell({ type: 'reset', snapshot: null });
    await until(() => c.replica.confirmed.serial === 0);
    c.transport.tell({ type: 'batches', batches: c.log });
    await until(() => c.replica.confirmed.serial === 2);
    expect(c.connection.status).toBe('online');
    expect(c.replica.writer).toBe(A);
    expect(c.transport.opened).toBe(1);
    c.connection.close();
  });
});

describe('a batch refused as its writer id is in use', () => {
  const refusal = (batchNumber: number, reason = 'writerInUse') => ({
    type: 'refused',
    writer: A,
    batchNumber,
    retryable: false,
    reason,
  });

  it('is sent again at once under the same writer id, and a collision takes a new one', async () => {
    const c = await handClient(NEVER_OVER());
    c.replica.write([figure(rid(A, 1), L1, 'W')]);
    c.connection.sendWaiting();
    c.transport.tell(refusal(1));
    expect(c.replica.writer).toBe(A);
    const [timer] = c.timersOf(0);
    expect(c.timersOf(0)).toHaveLength(1);
    timer?.task();
    await c.welcome(2);
    await until(() => c.connection.status === 'online');
    expect(c.transport.sent.filter((m) => m.type === 'batch')).toHaveLength(2);
    // A collision names a new one at once
    for (const client of [c, await handClient(NEVER_OVER())]) {
      if (client !== c) {
        client.replica.write([figure(rid(A, 1), L1, 'W')]);
        client.connection.sendWaiting();
      }
      client.transport.tell(refusal(1, 'collision'));
      client.timersOf(0).at(-1)?.task();
      await client.welcome(client === c ? 3 : 2);
      await until(() => client.connection.status === 'online');
      expect(client.replica.writer).not.toBe(A);
    }
  });

  it.each([
    ['connect was called while it was open', false],
    ['it was closed and connected', true],
  ])('may be so once more when %s since', async (_what, closes) => {
    const c = await handClient(NEVER_OVER());
    c.replica.write([figure(rid(A, 1), L1, 'W')]);
    c.connection.sendWaiting();
    c.transport.tell(refusal(1));
    c.timersOf(0)[0]?.task();
    await c.welcome(2);
    await until(() => c.connection.status === 'online');
    if (closes) c.connection.close();
    c.connection.connect();
    await c.welcome(3);
    await until(() => c.connection.status === 'online');
    c.transport.tell(refusal(1));
    expect(c.replica.writer).toBe(A);
    // Closed in place of the connection that would try again, it begins anew too
    c.connection.close();
    c.connection.connect();
    await c.welcome(4);
    await until(() => c.connection.status === 'online');
    c.transport.tell(refusal(1));
    expect(c.replica.writer).toBe(A);
  });
});

describe('the records folded by a connection', () => {
  it('are those left a second after the last batch, and none once another batch came', async () => {
    const c = await handClient(NEVER_OVER());
    c.batches(c.figures(700));
    expect(c.confirmed().unfoldedCount).toBe(700);
    const [first] = c.timersOf(1000);
    expect(c.timersOf(1000)).toHaveLength(1);
    c.batches(c.figures(10));
    const [, second] = c.timersOf(1000);
    // A batch came since: the first wait folds nothing, and the second one does
    first?.task();
    await idle();
    expect(c.confirmed().unfoldedCount).toBe(710);
    second?.task();
    expect(c.confirmed().unfoldedCount).toBe(0);
    expect(c.confirmed().columnRowCount).toBe(710);
  });

  it('stop being folded in their tasks when a batch comes, and go on a second after it', async () => {
    const c = await handClient(slicerOf(1));
    await idle();
    c.batches(c.figures(3000));
    await until(() => c.timersOf(1000).length === 1);
    c.timersOf(1000)[0]?.task();
    await until(() => c.confirmed().unfoldedCount < 3000);
    c.batches(c.figures(1));
    await until(() => c.timersOf(1000).length === 2);
    const left = c.confirmed().unfoldedCount;
    expect(left).toBeGreaterThan(0);
    await idle(20);
    expect(c.confirmed().unfoldedCount).toBe(left);
    c.timersOf(1000)[1]?.task();
    await until(() => c.confirmed().unfoldedCount === 0);
    expect(c.confirmed().columnRowCount).toBe(3001);
  });

  it('are folded without a wait while there are more than 8,192, before the next batch', async () => {
    const c = await handClient(NEVER_OVER());
    const seen: number[] = [];
    c.connection.onReceived(() => seen.push(c.confirmed().unfoldedCount));
    c.batches(...Array.from({ length: 30 }, () => c.figures(1000)));
    expect(c.replica.confirmed.serial).toBe(31);
    // Each batch is applied over at most as many
    for (const count of seen) expect(count).toBeLessThanOrEqual(8192 + 1000);
    expect(c.confirmed().unfoldedCount).toBeLessThanOrEqual(8192);
    expect(c.confirmed().unfoldedCount).toBeGreaterThan(8192 - 512);
  });

  it('are left as they are by a connection closed meanwhile', async () => {
    const c = await handClient(NEVER_OVER());
    c.batches(c.figures(5));
    c.connection.close();
    for (const { task } of c.timersOf(1000)) task();
    await idle();
    expect(c.confirmed().unfoldedCount).toBe(5);
  });

  it('are left as they are when a listener closes the connection at the last batch', async () => {
    const c = await handClient(NEVER_OVER());
    c.connection.onReceived(() => c.connection.close());
    c.batches(c.figures(5));
    expect(c.connection.status).toBe('closed');
    for (const { task } of c.timersOf(1000)) task();
    await idle();
    expect(c.confirmed().unfoldedCount).toBe(5);
  });

  it('are folded in tasks too while there are more than 8,192, one task posted at a time', async () => {
    const slicer = slicerOf(4);
    const c = await handClient(slicer);
    await idle();
    let folds = 0;
    const foldsOfTasks: number[] = [];
    const fold = vi.spyOn(c.confirmed(), 'foldRecords');
    const post = slicer.post.bind(slicer);
    let posted = 0;
    slicer.post = (task) => {
      expect(++posted).toBe(1);
      foldsOfTasks.push(fold.mock.calls.length - folds);
      folds = fold.mock.calls.length;
      post(() => {
        posted--;
        task();
      });
    };
    c.batches(c.figures(20_000));
    c.batches(c.figures(1));
    c.batches(c.figures(1));
    await until(() => c.replica.confirmed.serial === 4);
    expect(fold.mock.calls.length).toBeGreaterThan(20);
    foldsOfTasks.push(fold.mock.calls.length - folds);
    expect(Math.max(...foldsOfTasks)).toBeLessThanOrEqual(4);
  });

  it('are left by the task posted for the rest once the connection is closed', async () => {
    const c = await handClient(slicerOf(4));
    await idle();
    c.batches(c.figures(20_000));
    c.batches(c.figures(1));
    const left = c.confirmed().unfoldedCount;
    expect(left).toBeGreaterThan(8192);
    c.connection.close();
    await idle(20);
    expect(c.confirmed().unfoldedCount).toBe(left);
  });

  it.each([
    ['folds none of them', () => false],
    [
      'throws',
      () => {
        throw new Error('no page');
      },
    ],
  ])('do not stop the batches when the state %s', async (_what, foldRecords) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = await handClient(NEVER_OVER());
    vi.spyOn(c.confirmed(), 'foldRecords').mockImplementation(foldRecords);
    c.batches(c.figures(9000));
    c.batches(c.figures(1), c.figures(1));
    expect(c.replica.confirmed.serial).toBe(4);
    for (const { task } of c.timersOf(1000)) task();
    expect(c.connection.stall).toBeNull();
    // Told once
    expect(error.mock.calls.length).toBeLessThanOrEqual(1);
    error.mockRestore();
  });
});
