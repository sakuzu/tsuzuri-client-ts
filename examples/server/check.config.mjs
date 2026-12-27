// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

// @ts-check

/**
 * The options of `tsuzuri-check-sequencer` for the server of `server.js`. Start the server, then run
 * `npx -p @sakuzu/tsuzuri-client tsuzuri-check-sequencer check.config.mjs`. It writes new documents
 * into the data of the server
 */

import { randomUUID } from 'node:crypto';

/** @type {Partial<Record<import('@sakuzu/tsuzuri-client/sequencer-check').CheckUser, string>>} */
const tokens = {
  writer: 'token-of-ann',
  otherWriter: 'token-of-ben',
  badCredential: 'no-such-token',
};

/** @type {import('@sakuzu/tsuzuri-client/sequencer-check').CheckSequencerOptions} */
export default {
  schema: { name: 'example.board', version: '1.0' },
  createDocument: () => randomUUID(),
  // The server has no user who may only read: what needs one is not checked
  getAccess: (_document, user) => {
    const credential = tokens[user];
    return credential ? { url: 'ws://127.0.0.1:8787', credential } : null;
  },
  createOperations: (id) => [
    { type: 'create', id, kind: 'note', place: { parent: null, key: 'V' }, fields: {} },
  ],
};
