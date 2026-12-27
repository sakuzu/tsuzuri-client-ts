// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** The sequencer of `examples/server` over WebSockets of its own port, for a test */

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type WebSocket, WebSocketServer } from 'ws';
import { Sequencer } from '../../examples/server/sequencer.js';
import type { CheckSequencerOptions, CheckUser } from '../../src/sequencer-check.js';

const SCHEMA = { name: 'example.board', version: '1.0' };

/** The credentials the server takes, and whom they are of */
const USERS = new Map([
  ['token-of-ann', { user: 'ann' }],
  ['token-of-ben', { user: 'ben' }],
  ['token-of-cat', { user: 'cat', readOnly: true }],
]);

const CREDENTIALS: Readonly<Record<CheckUser, string>> = {
  writer: 'token-of-ann',
  otherWriter: 'token-of-ben',
  reader: 'token-of-cat',
  badCredential: 'no-such-token',
};

/** A server that runs */
export interface ExampleServer {
  readonly url: string;
  /** The number of the connections open */
  readonly connections: () => number;
  /** Stops the sequencer as a crash does, and starts another over the same files */
  readonly restart: () => Promise<void>;
  readonly close: () => Promise<void>;
}

/** @param endDelay - How long after a WebSocket ended the sequencer learns of it (ms) */
export async function startExampleServer(endDelay = 0): Promise<ExampleServer> {
  const directory = mkdtempSync(join(tmpdir(), 'tsuzuri-check-'));
  const start = () =>
    new Sequencer({
      directory,
      schema: SCHEMA,
      authenticate: (credential) => USERS.get(credential as string) ?? null,
      batchBytes: 1 << 16,
    });
  let sequencer = start();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  server.on('connection', (socket: WebSocket) => {
    const connection = sequencer.connect({
      send: (bytes) => socket.send(bytes),
      close: () => socket.close(),
    });
    socket.on('message', (bytes: Buffer) => void connection.receive(new Uint8Array(bytes)));
    socket.on('error', () => {});
    socket.on('close', () => {
      if (endDelay > 0) setTimeout(() => connection.end(), endDelay);
      else connection.end();
    });
  });
  await once(server, 'listening');
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    connections: () => server.clients.size,
    restart: async () => {
      // The sequencer before is left as it is, as by a process that is gone
      sequencer = start();
      for (const socket of server.clients) socket.terminate();
    },
    close: async () => {
      for (const socket of server.clients) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

/** The options of a check of the server */
export function optionsOf(server: ExampleServer): CheckSequencerOptions {
  return {
    schema: SCHEMA,
    createDocument: () => randomUUID(),
    getAccess: (_, user) => ({ url: server.url, credential: CREDENTIALS[user] }),
    createOperations: (id) => [
      { type: 'create', id, kind: 'note', place: { parent: null, key: 'V' }, fields: {} },
    ],
    restart: server.restart,
  };
}
