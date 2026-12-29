# tsuzuri-client-ts

[日本語](README.ja.md)

The client, in TypeScript, of [Tsuzuri](https://github.com/sakuzu/tsuzuri), a protocol that keeps a
document in sync between many writers. It applies the edits of every writer in one order, shows a
writer's own edits at once, takes edits back, and holds them while there is no connection. What
Tsuzuri is, and when to use something else, is said
[there](https://github.com/sakuzu/tsuzuri#readme).

The package is the side of the client only. You need a server that speaks
[the protocol](https://github.com/sakuzu/tsuzuri/blob/main/spec/protocol.md), which you write or run
yourself: [Writing a server](docs/server.md) tells how, with an example that runs in Node. A
sequencer in memory comes with the package, for tests and to try it.

## Install

```sh
npm install @sakuzu/tsuzuri-client @sakuzu/tabane
```

It runs in Node 22 or later, and in pages of the web and their Workers, as an ES module of ES2022.
The package has its types, which need the `DOM` library of TypeScript. A program for Node says
`"type": "module"` in its `package.json` to run the examples. The package depends on [`@sakuzu/tabane`](https://github.com/sakuzu/tabane-ts),
whose values are those of the records, and on
[`@hpcc-js/wasm-zstd`](https://github.com/hpcc-systems/hpcc-js-wasm), which adds about 250 KB.

## A first program

Two writers edit one document, over a sequencer in memory:

```ts
import { generateClientWriterId, keyBetween, recordId, type Schema } from '@sakuzu/tsuzuri-client';
import { MemoryClient, MemorySequencer, syncClients } from '@sakuzu/tsuzuri-client/testing';

// Name the kinds of records, where each may be placed, and their fields
const schema: Schema = {
  name: 'example.board',
  version: '1.0',
  kinds: {
    note: {
      parents: ['$root'],
      fields: { text: { type: 'string' }, color: { type: 'string' } },
    },
  },
};

const sequencer = new MemorySequencer({ schema });
const a = new MemoryClient(sequencer, { schema, writer: generateClientWriterId() });
const b = new MemoryClient(sequencer, { schema, writer: generateClientWriterId() });

// A makes a note, and B gets it
const note = recordId(a.replica.writer, 1);
a.edit([
  {
    type: 'create',
    id: note,
    kind: 'note',
    place: { parent: null, key: keyBetween(null, null) },
    fields: { text: 'Buy paint', color: 'yellow' },
  },
]);
syncClients(a, b);
console.log(b.getShownValue(note, 'text')); // 'Buy paint'

// Both edit it at the same time. Each sees its own edit at once
a.edit([{ type: 'set', id: note, field: 'text', value: 'Buy blue paint' }]);
b.edit([{ type: 'set', id: note, field: 'color', value: 'blue' }]);
console.log(b.getShownValue(note, 'text')); // 'Buy paint'

// Both edits stay, and both writers hold the same document
syncClients(a, b);
console.log(b.getShownValue(note, 'text')); // 'Buy blue paint'
console.log(a.getShownValue(note, 'color')); // 'blue'

// A takes back its own edit; that of B stays
a.history.undo();
syncClients(a, b);
console.log(b.getShownValue(note, 'text')); // 'Buy paint'
console.log(b.getShownValue(note, 'color')); // 'blue'
```

In a program, a `Connection` over a WebSocket takes the place of `MemoryClient` and `syncClients`.
[Using tsuzuri-client-ts](docs/usage.md#connect) shows how.

## Documents

- [Using tsuzuri-client-ts](docs/usage.md): connect, write and read, move the points of a shape,
  undo, work offline, and bring many records in
- [Writing a server](docs/server.md): what the other side does, an example to start from, and what
  to add for a product
- [The reference of the API](https://sakuzu.github.io/tsuzuri-client-ts/)
- [A guide to Tsuzuri](https://github.com/sakuzu/tsuzuri/blob/main/GUIDE.md), and its
  [specification](https://github.com/sakuzu/tsuzuri/blob/main/spec/protocol.md)
- [Writing an extension](docs/extensions.md): only for those who add operations of their own to the
  protocol

## The entry points

- `@sakuzu/tsuzuri-client` has the client: the replica, its history, the connection, presence, the
  store of what waits, and the blocks of an import
- `@sakuzu/tsuzuri-client/testing` has the sequencer in memory
- `@sakuzu/tsuzuri-client/sequencer-check` checks a server you wrote, as the command
  `tsuzuri-check-sequencer` does ([Test it](docs/server.md#test-it))
- `@sakuzu/tsuzuri-client/socket-worker` is the script of a Worker that holds the WebSocket
- `@sakuzu/tsuzuri-client/rules` is for the authors of extensions, and may change in a minor version

## Limits

- The document is in memory, its records in columns: 100,000 small shapes with their fields take
  about 20 MB. The package saves only the edits that have no serial yet and those that failed, in a
  store you give it
- It writes the blocks of an import, and reads those of a snapshot. Making a snapshot is the work of
  the server
- An undo takes back the steps of this instance. The history is not saved
- The protocol has limits of its own, and a sequencer may add its own on the size of an edit

## Errors

What the package refuses, it refuses with a `TsuzuriError`, whose `code` says why and whose
`details` say more. An edit that throws `skipped` changed nothing, unless it was too large for one
batch ([Write and read](docs/usage.md#write-and-read)).

## Versions

The package follows semantic versioning, apart from the version of the protocol, and
[CHANGELOG.md](CHANGELOG.md) records the changes. Version 1.1.0 implements Tsuzuri 1.1.0 and passes
its test vectors. The promise does not cover `@sakuzu/tsuzuri-client/rules`, nor the names of
`@sakuzu/tsuzuri-client/testing` for the tests of an extension (`MessageSequencer` among them):
depend on one minor version (`~1.1.0`) if you use them.

## Development

The tests read the vectors from clones next to this one: `../tsuzuri` and `../tabane`.

```sh
npm install
npm run typecheck
npm run lint
npm test
npm run build
npm run check:documents
```

To report a problem, see [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

Copyright 2026 SAKAIDA Atsushi. Licensed under the Apache License 2.0 ([LICENSE](LICENSE)).

`@hpcc-js/wasm-zstd` (Apache License 2.0) holds the zstd library in its WebAssembly (BSD-3-Clause,
Copyright (c) Meta Platforms, Inc. and affiliates). Neither it nor this package carries the notice
of zstd. If you ship a product with this package in it, put
[the notice of zstd](https://github.com/facebook/zstd/blob/dev/LICENSE) among those of your product.
