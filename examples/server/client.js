// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A client to try the server: `node client.js ann`, and `node client.js ben` in another terminal.
 * A line you type becomes a note. Every client prints the notes when they change
 */

import { createInterface } from 'node:readline';
import {
  Connection,
  createSocketTransport,
  generateClientWriterId,
  keyBetween,
  orderedChildren,
  Replica,
  recordId,
} from '@sakuzu/tsuzuri-client';
import { schema } from './schema.js';

const user = process.argv[2] ?? 'ann';
const replica = new Replica({ schema, writer: generateClientWriterId() });
const connection = new Connection({
  replica,
  document: 'b6f7c1d0-0000-4000-8000-000000000001',
  transport: createSocketTransport({ url: `ws://127.0.0.1:${process.env.PORT ?? 8787}` }),
  getCredential: () => `token-of-${user}`,
});

const notes = () => orderedChildren(replica.shown, null);
const print = () => {
  console.log(
    notes()
      .map((id) => `- ${replica.shown.getRecord(id).fields.get('text')}`)
      .join('\n'),
  );
  console.log(`(${connection.status}, ${replica.waiting.length} waiting)`);
};
connection.onReceived(print);
connection.onReset(print);
connection.onRefusal(({ reason }) => console.log(`Refused: ${reason}`));
connection.onError((error, source) => console.error(source, error));
connection.subscribeStatus(() => console.log(`(${connection.status})`));

let lastNumber = 0;
connection.onWriterChange((change) => {
  lastNumber = change.lastRecordNumber;
});
connection.connect();

createInterface({ input: process.stdin })
  .on('line', (text) => {
    const last = notes().at(-1);
    const after = last ? replica.shown.getRecord(last).place.key : null;
    replica.write([
      {
        type: 'create',
        id: recordId(replica.writer, ++lastNumber),
        kind: 'note',
        place: { parent: null, key: keyBetween(after, null) },
        fields: { text },
      },
    ]);
    connection.sendWaiting();
    print();
  })
  .on('close', () => connection.close());
