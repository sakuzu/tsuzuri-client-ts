// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Clients connected to a sequencer in memory that speaks the messages of the protocol: a replica,
 * its history, its presence and its connection, over a fake WebSocket or a Worker of the socket
 */

import type { ValueObject } from '@sakuzu/tabane';
import { Connection, type ConnectionOptions } from '../../src/connection.js';
import { UndoHistory } from '../../src/history.js';
import type { LocalBatchStore } from '../../src/local-batch-store.js';
import { Presence } from '../../src/presence.js';
import { Replica } from '../../src/replica.js';
import type { Schema } from '../../src/schema.js';
import {
  MemorySequencer,
  type MemorySequencerOptions,
  MessageSequencer,
} from '../../src/testing.js';
import {
  createSocketTransport,
  createWorkerTransport,
  type SocketWorkerEvent,
  type SocketWorkerRequest,
  startSocketWorker,
  type Transport,
} from '../../src/transport.js';
import { DRAWING, L1, S, SETTINGS } from '../scenarios/common.js';

export const DOCUMENT = 'b6f7c1d0-0000-4000-8000-000000000001';

/** Lets the tasks queued so far run */
export const idle = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until a condition holds, looked at again after the tasks queued meanwhile ran */
export async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await condition()) return;
    await idle();
  }
  throw new Error('the condition did not come');
}

/** A sequencer over messages, with the document set up: the settings and the first layer */
export function sequencer(options?: MemorySequencerOptions): MessageSequencer {
  const hub = new MemorySequencer(options);
  hub.submit(
    {
      writer: S,
      batchNumber: 1,
      seen: 0,
      purpose: 'setup',
      operations: [
        { type: 'create', id: SETTINGS, kind: 'settings', fields: { background: 'white' } },
        {
          type: 'create',
          id: L1,
          kind: 'layer',
          place: { parent: null, key: 'V' },
          fields: { name: 'Layer 1' },
        },
      ],
    },
    'server',
  );
  return new MessageSequencer(hub);
}

export interface Connected {
  readonly replica: Replica;
  readonly history: UndoHistory;
  readonly presence: Presence;
  readonly connection: Connection;
}

/** A client of a sequencer over messages, connected */
export function connected(
  server: MessageSequencer,
  writer: string,
  options: {
    readonly transport?: Transport;
    readonly schema?: Schema;
    readonly user?: string;
    /** The `user` of its presence, as the sequencer sets it */
    readonly presenceUser?: ValueObject;
    readonly localBatches?: LocalBatchStore;
    readonly connect?: boolean;
    /** The replica of the client (a `Replica` of the writer when omitted) */
    readonly replica?: Replica;
  } & Partial<
    Pick<
      ConnectionOptions,
      'getCredential' | 'setTimer' | 'adopted' | 'blocks' | 'openDocument' | 'slicer'
    >
  > = {},
): Connected {
  const replica = options.replica ?? new Replica({ schema: options.schema ?? DRAWING, writer });
  const history = new UndoHistory(replica);
  const presence = new Presence({
    getConfirmedSerial: () => replica.confirmed.serial,
    getWriter: () => replica.writer,
  });
  const connection = new Connection({
    replica,
    transport:
      options.transport ??
      createSocketTransport({
        url: 'ws://sequencer',
        createSocket: server.socketOf(options.user, options.presenceUser),
      }),
    document: DOCUMENT,
    getCredential: options.getCredential ?? (() => 'token'),
    capabilities: ['presence'],
    presence,
    setTimer: options.setTimer ?? ((task) => setTimeout(task, 1)),
    ...(options.localBatches && { localBatches: options.localBatches }),
    ...(options.adopted && { adopted: options.adopted }),
    ...(options.blocks && { blocks: options.blocks }),
    ...(options.slicer && { slicer: options.slicer }),
    ...(options.openDocument && { openDocument: options.openDocument }),
  });
  connection.onReceived((r) => history.receive(r));
  connection.onWriterChange((change) => history.changeWriter(change));
  if (options.connect !== false) connection.connect();
  return { replica, history, presence, connection };
}

/** Waits until every client is caught up and has nothing waiting */
export async function settle(
  server: MessageSequencer,
  ...clients: Pick<Connected, 'replica' | 'connection'>[]
): Promise<void> {
  for (let i = 0; i < 100; i++) {
    for (const c of clients) c.connection.sendWaiting();
    await server.delivered();
    await idle(2);
    const done = clients.every(
      (c) =>
        c.connection.status === 'online' &&
        c.replica.waiting.length === 0 &&
        c.replica.confirmed.serial === server.hub.log.length,
    );
    if (done && server.inFlight === 0) return;
  }
  throw new Error('the clients did not settle');
}

/** A Worker of the socket in the same thread: the client and the scope post to each other */
export function workerOf(server: MessageSequencer): Transport {
  const toClient: ((event: MessageEvent<SocketWorkerEvent>) => void)[] = [];
  const toWorker: ((event: MessageEvent<SocketWorkerRequest>) => void)[] = [];
  const clone = <T>(data: T): T => structuredClone(data);
  startSocketWorker(
    {
      postMessage: (message) => {
        const data = clone(message);
        setTimeout(() => {
          for (const listener of toClient) listener({ data } as MessageEvent<SocketWorkerEvent>);
        }, 0);
      },
      addEventListener: (_type, listener) => toWorker.push(listener),
    },
    { createSocket: server.socketOf() },
  );
  return createWorkerTransport({
    url: 'ws://sequencer',
    worker: {
      postMessage: (message) => {
        const data = clone(message);
        setTimeout(() => {
          for (const listener of toWorker) listener({ data } as MessageEvent<SocketWorkerRequest>);
        }, 0);
      },
      addEventListener: (_type, listener) => toClient.push(listener),
    },
  });
}
