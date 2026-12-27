// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** The sequencer over WebSockets: `node server.js` */

import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { firstOperations, schema } from './schema.js';
import { Sequencer } from './sequencer.js';

// Two users to try it. In your program, check a token of your own here: a signed one that is
// valid for a short time, say
const USERS = new Map([
  ['token-of-ann', 'ann'],
  ['token-of-ben', 'ben'],
]);

const sequencer = new Sequencer({
  directory: process.env.DATA ?? fileURLToPath(new URL('data', import.meta.url)),
  schema,
  firstOperations,
  authenticate: (credential, _document) => {
    const user = typeof credential === 'string' ? USERS.get(credential) : undefined;
    return user ? { user, readOnly: false } : null;
  },
});

const server = new WebSocketServer({
  host: '127.0.0.1',
  port: Number(process.env.PORT ?? 8787),
  // Above the limit of a batch, so that a batch over it is refused and the connection stays
  maxPayload: sequencer.batchBytes * 4,
});

server.on('connection', (socket) => {
  const connection = sequencer.connect({
    send: (bytes) => socket.send(bytes),
    close: () => socket.close(),
  });
  let answers = true;
  const heartbeat = setInterval(() => {
    // A network that fails ends no connection by itself
    if (!answers) return socket.terminate();
    answers = false;
    socket.ping();
  }, 30_000);
  socket.on('pong', () => {
    answers = true;
  });
  socket.on('message', (bytes, isBinary) => {
    if (isBinary) connection.receive(bytes);
    else connection.end(); // every message of the protocol is binary
  });
  socket.on('error', (error) => console.error('A socket failed:', error));
  socket.on('close', () => {
    clearInterval(heartbeat);
    connection.end();
  });
});
server.on('listening', () => {
  console.log(`Listening on ws://127.0.0.1:${server.address().port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    sequencer.close();
    server.close(() => process.exit(0));
  });
}
