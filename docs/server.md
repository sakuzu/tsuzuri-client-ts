# Writing a server

[日本語](server.ja.md)

The package is the side of the client. The other side is a sequencer: a server that gives the
batches of a document one order, keeps them, and hands them to every replica. This page tells what
it does, with [an example](https://github.com/sakuzu/tsuzuri-client-ts/tree/main/examples/server)
of about 700 lines that runs in Node, and what to add to the example for a product. You may write
yours in any language: what binds it is
[the protocol](https://github.com/sakuzu/tsuzuri/blob/main/spec/protocol.md), whose sections this
page names.

## Run the example

Take the folder `examples/server` of the repository, and in it:

```sh
npm install
npm start
```

In two other terminals, start two clients. A line you type in one becomes a note in both:

```sh
npm run client ann
npm run client ben
```

Stop the server, type a line, and start the server again: the line waits in the client and goes when
the connection is back.

- `sequencer.js` is the sequencer. It takes and gives frames of bytes, and knows no WebSocket
- `batch-log.js` keeps the batches of a document in a file
- `server.js` puts the sequencer behind WebSockets, with the package
  [`ws`](https://github.com/websockets/ws), and says who a user is
- `schema.js` is the schema, which the server and the clients share
- `client.js` is the client. [Using tsuzuri-client-ts](usage.md) shows a whole one

To serve the documents of a product you have, give its schema in a file of JSON:

```sh
DOCUMENT_FILE=document.json npm start
```

The file has the `schema`, and may have `firstOperations`: what the server writes into a new document
before anyone else, such as a record of settings and a first container.

```json
{
  "schema": {
    "name": "example.plan",
    "version": "1.0",
    "kinds": {
      "settings": { "parents": ["$root"], "fields": { "title": { "type": "string" } } }
    }
  },
  "firstOperations": [
    {
      "type": "create",
      "id": "0000000000000-0",
      "kind": "settings",
      "place": { "parent": null, "key": "V" },
      "fields": { "title": "New plan" }
    }
  ]
}
```

They are one batch of a writer of the server, with the serial 1. The ids of what it makes are those
of the writer `0000000000000`, whose records every client knows beforehand (section 3.1).
`client.js` writes notes, so it does not fit another schema.

## What the server decides, and what it leaves

The server decides the order, and who may write. It does not merge: it never applies an operation,
nor looks at a value. Each replica applies the batches in the order of their serials by the same
rules, and so all come to the same document. An edit that no longer fits, such as one of a record
that is not there, has its serial as any other, and the replicas skip it.

So the work for a batch is small, and the same however large the document is. The server needs the
[rules](https://github.com/sakuzu/tsuzuri/blob/main/spec/protocol.md#8-the-rules) only when it makes
snapshots or refuses early what would be skipped.

## Read and write the messages

A binary frame of the WebSocket holds one message, in the compact form of the protocol (section
11.8). In JavaScript, the package reads and writes it:

```js
    const message = readableMessage(
      /** @type {ValueObject} */ (decodeCanonicalValue(bytes)),
      this.#received,
    );
```

A `WriterTable` holds the writers a side named so far, which later messages give as numbers. Each
connection has two, one for each direction, as long as it lasts. A frame that cannot be read closes
the connection. Take the frames of a connection one after the other: the example waits for the
credential of the first to be checked before it reads the second.

In another language, write this part first, and check it with
[`vectors/compact.json`](https://github.com/sakuzu/tsuzuri/blob/main/vectors/README.md). The numbers
of the writers are of one connection and one direction: read the ids with the table of the connection
a batch came on, and write them with that of each it goes to. The digest of a batch is that of its
readable form (section 6.1), which `vectors/batch-digests.json` checks. The values in the messages
are those of [Tabane](https://github.com/sakuzu/tabane), which has vectors too.

## Welcome a replica

A replica sends `hello` first (section 11.2). The example checks, in this order:

1. The form of the message and the version of the protocol
2. The credential, by your `authenticate`, which gives the id of the user and whether they may only
   read this document
3. The schema: its name and its major version are those of the document

It checks the form of the id of the document, a UUID in small letters, before it makes the name of a
file of it. A document nobody opened before is made then, so your `authenticate` also says which
documents there are.

Then it decides the writer ids the `hello` names (section 11.5). One connection at a time writes as
a writer, and a writer belongs to the user who wrote its first batch:

- A writer of another user is refused: the connection is closed with `writerInUse`, and its client
  goes on with a new writer id. One that is only named in `adopt` is set aside
- When a connection of the same user holds the writer, it is closed and gives way. This is a client
  that connects again before the server knows that its connection before is gone. The new
  connection does not write as that writer yet: a batch the log does not hold is refused, and the
  client connects once more, to write as the same writer. It goes on with a new writer id only when
  it is refused then too

What refuses a connection is told in `closing`, with whether the client should try again. The rest is
the answer:

```js
    this.send({
      type: 'welcome',
      protocol: 'tsuzuri/1.0',
      serial: document.serial,
      snapshot: null,
      capabilities: ['textMerge'],
      limits: { batchBytes, recordBytes: 0, records: 0, presenceBytes: 0 },
      durable: true,
      readOnly: this.#readOnly,
    });
    this.#catchUp(document, hello.seen);
```

`seen` is the last serial the replica has. It gets the batches after it, which may be none, or all.
A replica that has more than the log, as after a backup was put back, is told `reset` and starts
again; what it wrote and has no serial yet still comes. That works only while the log is shorter than
what the replica has. Once others wrote more, the serials of the replica are those of other batches,
and nothing tells so. When you put back a backup that lacks accepted batches, give the document a new
id, under which every replica starts from nothing. The edits that still wait in a client are of the
old id: they do not go to the new one by themselves.

Send a long log in messages of a few megabytes. A client may not take a larger one: the WebSocket of
Node 22 takes about 128 MiB. The example begins a new message after 200 batches or 4 MiB.

Nothing waits between the choice of the writers and the last line. A batch another connection writes
meanwhile would otherwise be missing, or come twice.

## Take a batch

For each batch, the example asks in this order:

1. Has the batch its form (section 6.1), with no member under a number nobody named (section 11.8)?
2. Does the log hold a batch of this writer and number? Then, with the same digest, it is one sent
   again since its answer was lost: it is answered `accepted` with the serial it had, whatever the
   connection may write now. With another digest it is a `collision`. When the log holds none, but
   took a higher number of the writer, it cannot tell, and the batch is `unverifiable`
3. May it write: does the connection hold the writer, may the user write, and are the previous
   writers it names those of the user?
4. Can the server serve it: no operation that only a server writes (`replace` and `migrate`), none
   that needs what the server does not have (`attach`), and no more bytes than the limit

The order is that of section 11.5. A `no` to 1, 3 or 4 is a `refused` with its reason (section 11.6),
as `collision` and `unverifiable` are, and the connection stays. Else the batch gets its serial:

```js
    /** @type {KeptBatch} */
    const sequenced = {
      ...batch,
      serial: document.serial + 1,
      acceptedAt: Date.now(),
      user: { id: this.user, verified: true },
    };
    if (!canBeSent(sequenced)) return refuse('invalid');
    try {
      document.append(sequenced);
    } catch (error) {
      // What the file holds is not known now: everyone connects again, and it is read again
      console.error('A batch could not be kept:', error);
      return this.#sequencer.fail(document);
    }
    // Nothing is told before the batch is kept
    this.send({ type: 'accepted', writer, batchNumber, serial: sequenced.serial });
    for (const other of document.connections) {
      if (other !== this) other.send({ type: 'batches', batches: [sequenced] });
    }
```

What the sequencer adds to a batch, every replica gets with it (section 6.2): the serial, the time it
was taken, and the user who wrote it. A server with more ways in also tells how the batch came
(`route`) and what the permissions allowed (`decision`).

These must hold in every server:

- Before you keep a batch, make sure you can write the message that hands it on. A batch that can be
  read may be one that cannot be written: it has a member of a number nobody gave, or an operation
  deeper than `batches` has room for (section 6.1). Once such a batch is in the log, nobody can open
  the document again. `canBeSent` writes the message and refuses the batch as `invalid` when that
  fails
- Keep first, tell after. `welcome` says with `durable: true` that an accepted batch survives a
  crash, and a client then forgets that it waited. If you tell before the batch is safe, say
  `durable: false`
- One place gives the serials of a document. Two processes that write one document break it, and the
  example does not guard against that: run one. With many processes, send every connection of a
  document to the one that has it, or let a transaction of your database give the serial
- Each connection gets its `batches` and `accepted` in the order of the serials, with none left out.
  The example does one batch from start to end before the next. If yours waits for a database in
  between, keep the order when it goes on

A server may also refuse a batch for now, with `retryable: true`, as when it is busy. It then
refuses the later batches of that writer on that connection with `outOfOrder`, until the refused one
comes again. The example refuses for now only when the file of a document is full. It leaves
`outOfOrder` out there, since a full document takes none of the later batches either.

## Keep the batches

What must be kept of a document is its batches with their serials, and of each writer its highest
number and the user of its first batch. The example has them in one file, and the rest is read from
it when the document opens. It writes a checksum with each batch, and one of its length. So it tells
two things apart when it reads the file:

- The last batch was written in part when the machine stopped. Nobody was told of it: it is dropped,
  a line of the log of the server says so, and its bytes are put in a file beside. A last batch that
  was whole and is damaged later looks the same, which is why the bytes are kept
- The file is damaged before that. Batches that were accepted may follow, so the document does not
  open. The error names the byte: look there before you put a backup back. A crash may leave this
  too, when the disk wrote the end of the last batch and not its start. Cut the file at that byte only
  when no later place of it has a head whose checksum fits: such a head is of a batch that was accepted.
  Copy the file first, since an accepted last batch damaged later looks the same

In a database, a table of batches is enough, whose key is the document and the serial, and that is
unique by the document, the writer and the number. `encodeBatch` and `decodeBatch` give the bytes of
a batch.

## What to add for a product

The example shows the exchange, and is not yet all that section 19 asks of every sequencer: it has no
snapshots, and does not tell a connection that its permission changed. It names only the capability
`textMerge`, which asks nothing of a server, and the clients do without the rest. In the order in
which you will likely want it:

- Your users. `authenticate` in `server.js` knows two tokens. Check a token of yours, and what its
  user may do with the document. When that changes, tell the connection with `permission`, or close
  it
- TLS, and a check of the `Origin` of the pages that connect. The example listens on this machine
  only
- A limit on slow connections. The example hands every frame to the socket, which keeps what the
  network does not take yet. Send a long log in parts as it drains, and close with `behind` a
  connection that holds too much
- Limits on what one client may ask: connections that send no `hello`, frames that wait while the
  credential is checked, a `catchUp` of the whole log again and again, and batches without pause. The
  example has a limit on the bytes of a frame and of a batch only
- A store that does not stop the others. The example waits for the disk at each batch, and every
  document of the process waits with it. It also reads a file whole, which Node does up to 2 GiB: a
  document whose file comes near that takes no more batches (`maintenance`)
- Presence, to show who is there (section 16)
- Snapshots (sections 12 and 13.1). Until then a replica that opens a document gets every batch since
  its beginning, and the example holds them all in memory. A job applies the batches with the rules
  and writes the state from time to time, and a replica opens from the latest. It is the largest part
  to write. The package reads snapshots, and does not write them
- Blocks, to bring many records in with one batch (section 13.2). The server keeps the files, and
  checks each before it takes a batch that names it

Section 19 lists what every sequencer must do, and what each capability adds.

## Test it

The vectors of the protocol check the rules, not the exchange of messages. The command
`tsuzuri-check-sequencer` checks the exchange, with a server that runs, in any language. It connects
over WebSockets, sends right and wrong messages, and compares what comes with the protocol.

Write its options as the default of a file of JavaScript. These, of
[`examples/server/check.config.mjs`](../examples/server/check.config.mjs), are for the server of the
example:

```js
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
```

Start the server, then run the command:

```sh
npx -p @sakuzu/tsuzuri-client tsuzuri-check-sequencer check.config.mjs
```

It writes to the documents `createDocument` gives. Use it only with documents made for the check, and
never with those of your users.

- `getAccess` gives how each of four users connects: `writer` and `otherWriter` may write and are two
  people, `reader` may only read, and `badCredential` is refused. Give null for one you do not have
- `createOperations` gives operations your schema takes, which make the record of the id given
- `canUseExistingDocument` is `true` for a server that writes into a new document first, as the
  example does with `firstOperations`: the command stops at a document that holds batches otherwise
- `restart` kills the server and starts it again. With it, the command checks that what was accepted
  is still there

Each check says `passed`, `failed` with what was expected and exchanged, or `notChecked` with the
reason. The command exits with 1 when a check failed, with 2 when none failed but the server was not
available for some, and with 3 when it could not start or go on. `--only <id>` runs one check, and `--json`
prints the report as JSON. A test in JavaScript calls `checkSequencer` of
`@sakuzu/tsuzuri-client/sequencer-check` with the same options, and reads the report.

The command does not check everything: the end of its report names what it leaves out, such as
snapshots and blocks. Nor can it see inside your server. Check these with tests of your own. The test
of the example, [`test/example-server.test.ts`](../test/example-server.test.ts), is a start:

- Two clients that write at the same time come to one document: compare the
  `summaryDigest(summarize(replica.confirmed))` of each
- Nobody hears of a batch that could not be kept
- A batch that can be read and not written is refused, and the document still opens
- A log of many megabytes comes to a new client
