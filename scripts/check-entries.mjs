// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Imports the entries of the package built, by the names its users write, and sees that they are
 * parts of one package: a client of `/testing` holds the replica of the first entry
 */

import { generateClientWriterId, Replica } from '@sakuzu/tsuzuri-client';
import { applyBatchWithRules } from '@sakuzu/tsuzuri-client/rules';
import { checkSequencer } from '@sakuzu/tsuzuri-client/sequencer-check';
import { MemoryClient, MemorySequencer } from '@sakuzu/tsuzuri-client/testing';

const schema = {
  name: 'check.entries',
  version: '1.0',
  kinds: { note: { parents: ['$root'], fields: {} } },
};
const client = new MemoryClient(new MemorySequencer({ schema }), {
  schema,
  writer: generateClientWriterId(),
});
if (!(client.replica instanceof Replica)) throw new Error('the entries hold two replicas');
if (typeof applyBatchWithRules !== 'function') throw new Error('./rules has no rules');
if (typeof checkSequencer !== 'function') throw new Error('./sequencer-check has no check');
// Outside a Worker the script of the Worker does nothing
await import('@sakuzu/tsuzuri-client/socket-worker');
console.log('the five entries import, and are parts of one package');
