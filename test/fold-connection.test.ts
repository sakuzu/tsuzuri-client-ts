// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * What a connection does in tasks of a short time: it applies the batches due, and folds the records
 * into columns while batches come and once none did for a while. Cut into tasks or not, the document
 * is the same
 */

import { describe, expect, it } from 'vitest';
import type { Operation, SequencedBatch } from '../src/batch.js';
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
  listener: TransportListener | null = null;

  open(listener: TransportListener): void {
    this.listener = listener;
  }

  send(): void {}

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
  connection.connect();
  await until(() => transport.listener !== null);
  transport.listener?.onOpen();
  transport.tell({
    type: 'welcome',
    protocol: 'tsuzuri/1.0',
    serial: 0,
    snapshot: null,
    capabilities: [],
    limits: {},
    durable: true,
    readOnly: false,
  });
  let serial = 0;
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
    transport.tell({ type: 'batches', batches: list });
  };
  batches([{ type: 'create', id: L1, kind: 'layer', place: { parent: null, key: 'V' } }]);
  let made = 0;
  /** Operations that make `count` figures */
  const figures = (count: number) =>
    Array.from({ length: count }, () => figure(rid(S, ++made + 10), L1, `V${made}1`));
  return {
    replica,
    connection,
    transport,
    timers,
    batches,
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
});
