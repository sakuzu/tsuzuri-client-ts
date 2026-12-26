// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The Worker of the socket: the script a client starts as a module Worker, which holds the
 * WebSocket to the sequencer and reads and writes its bytes (`transport.ts`, `createWorkerTransport`
 * in the thread of the client). It carries the messages of the protocol alone: a client of an
 * extension starts its own Worker with `startSocketWorker` and its extensions
 */

import { type SocketWorkerScope, startSocketWorker } from './transport.js';

// Started when the script runs as a Worker (not when a module imports it elsewhere)
const scope = globalThis as unknown as Partial<SocketWorkerScope> & { document?: unknown };
if (typeof scope.document === 'undefined' && typeof scope.postMessage === 'function') {
  startSocketWorker(scope as SocketWorkerScope);
}
