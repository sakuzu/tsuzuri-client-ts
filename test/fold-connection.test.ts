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
import { Replica } from '../src/replica.js';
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
  const connection = new Connection({
    replica,
    transport,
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
  /** Operations that make `count` figures */
  const figures = (count: number) =>
    Array.from({ length: count }, () => figure(rid(S, ++made + 10), L1, `V${made}1`));
  return {
    replica,
    connection,
    transport,
    timers,
    batches,
    accept,
    log,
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
        const { writer } = replica;
        expect(writer).not.toBe(A);
        // Its batch comes with its serial on the next connection
        transport.listener?.onClose(1006, '');
        for (const { task } of c.timers) task();
        await c.welcome(2);
        await until(() => connection.status === 'online');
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
  /** The state a snapshot of the batches of a log gives */
  const openedFrom = (log: readonly SequencedBatch[]) => {
    const other = new Replica({ schema: DRAWING, writer: B });
    for (const b of log) other.receive(b);
    return other.confirmed;
  };
  /** Runs the timer that connects again */
  const again = (c: Client) =>
    c.timers
      .filter((t) => t.ms !== 1000)
      .at(-1)
      ?.task();
  /** The figure is in the document once, under the id it had, and nothing waits */
  const once = async (c: Client, opened: number) => {
    expect(c.replica.writer).not.toBe(A);
    await c.welcome(opened);
    await until(() => c.connection.status === 'online');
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

  it('is made again when the sequencer lost it since', async () => {
    const c = await waiting();
    c.transport.listener?.onClose(1006, '');
    again(c);
    await until(() => c.transport.opened === 2);
    c.transport.listener?.onOpen();
    c.transport.tell({
      type: 'welcome',
      protocol: 'tsuzuri/1.0',
      serial: 9,
      snapshot: null,
      capabilities: [],
      limits: {},
      durable: false,
      readOnly: false,
    });
    c.transport.tell(inUse);
    expect(c.replica.waiting.map((b) => b.writer)).toEqual([c.replica.writer]);
    expect(c.replica.writer).not.toBe(A);
    c.connection.close();
  });

  it('is made again when the sequencer holds another batch of its number', async () => {
    const other: SequencedBatch = {
      writer: A,
      batchNumber: 1,
      seen: 0,
      purpose: 'edit',
      operations: [figure(rid(A, 1), L1, 'Z')],
      serial: 10,
    };
    // Told of another batch in place of its own, before it applies it
    const c = await handClient(slicerOf(5));
    await idle();
    c.replica.write([figure(rid(A, 1), L1, 'W')]);
    c.connection.sendWaiting();
    c.batches(...Array.from({ length: 8 }, () => c.figures(1)));
    c.transport.tell({ type: 'batches', batches: [other] });
    expect(c.replica.confirmed.serial).toBeLessThan(9);
    c.transport.tell(inUse);
    expect(c.replica.waiting.map((b) => b.writer)).toEqual([c.replica.writer]);
    c.connection.close();

    // Refused as a collision by a sequencer that lost the batch it accepted, once the replica
    // opened from a snapshot that holds the other
    const d = await waiting();
    d.log[9] = other;
    d.connection.close();
    d.replica.reset(openedFrom(d.log));
    d.connection.connect();
    await d.welcome(2);
    await until(() => d.connection.status === 'online');
    expect(d.replica.waiting).toHaveLength(1);
    d.transport.tell({
      type: 'refused',
      writer: A,
      batchNumber: 1,
      retryable: false,
      reason: 'collision',
    });
    expect(d.replica.waiting.map((b) => b.writer)).toEqual([d.replica.writer]);
    expect(d.replica.writer).not.toBe(A);
    d.connection.close();
  });

  it('waits no more when the confirmed state holds it, and the listeners are told', async () => {
    const c = await waiting();
    const told: Batch[] = [];
    c.connection.onAlreadyConfirmed(({ batch }) => told.push(batch));
    c.connection.close();
    const [batch] = c.replica.waiting;
    // The replica is opened from a snapshot that holds the batch while no connection is open
    c.replica.reset(openedFrom(c.log));
    expect(c.replica.waiting).toEqual([batch]);
    c.connection.connect();
    await until(() => c.transport.opened === 2);
    c.transport.listener?.onOpen();
    c.transport.tell(inUse);
    expect(told).toEqual([batch]);
    expect(c.replica.waiting).toEqual([]);
    c.transport.listener?.onClose(1000, '');
    again(c);
    await once(c, 3);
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
    c.transport.tell(refusal(1, 'collision'));
    expect(c.replica.writer).not.toBe(A);

    const other = await handClient(NEVER_OVER());
    other.replica.write([figure(rid(A, 1), L1, 'W')]);
    other.connection.sendWaiting();
    other.transport.tell(refusal(1, 'collision'));
    expect(other.replica.writer).not.toBe(A);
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
