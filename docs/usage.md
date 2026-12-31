# Using tsuzuri-client-ts

[日本語](usage.ja.md)

This document shows how to connect a client, write and read records, move the points of a shape,
take an edit back, keep what is written offline, and bring many records in at once. The pieces of
code follow each other and make one program for Node 22 or later. The
[README of Tsuzuri](https://github.com/sakuzu/tsuzuri#readme) says what a replica, a batch, a serial
and a sequencer are.

## Describe the records

A schema names the kinds of records, where each may be placed, and their fields. This one is of a
plan of floors with walls on them.

```ts
import { readRows } from '@sakuzu/tabane';
import {
  type Batch,
  type BlockRows,
  type BlockStore,
  blockRowFields,
  Connection,
  checkSchema,
  createSocketTransport,
  type DocumentRecord,
  dimensionsOfPage,
  elementId,
  generateClientWriterId,
  isLive,
  keyBetween,
  type LocalBatchStore,
  MemoryLocalBatchStore,
  type Operation,
  orderedChildren,
  Replica,
  Presence,
  type RecordRun,
  type Reshown,
  readStoreBlock,
  recordId,
  rowKey,
  type Schema,
  shapeValue,
  TsuzuriError,
  UndoHistory,
  writeImportBlocks,
  writeStoreBlock,
} from '@sakuzu/tsuzuri-client';
import { MemorySequencer, MessageSequencer } from '@sakuzu/tsuzuri-client/testing';

const schema: Schema = checkSchema({
  name: 'example.plan',
  version: '1.0',
  coordinateSystem: 'plan',
  kinds: {
    floor: { parents: ['$root'], fields: { name: { type: 'string' } } },
    wall: {
      parents: ['floor'],
      bulk: true, // there may be many
      fields: {
        outline: { type: 'object', merge: 'shape', points: 'points' }, // merged point by point
        material: { type: 'string' },
        height: { type: 'number' },
      },
      columns: {
        // how walls are written as rows of a block: see "Bring many records in"
        outline: { type: 'shape', field: 'outline' },
        material: { type: 'value', field: 'material' },
        height: { type: 'value', field: 'height' },
      },
    },
  },
});
```

`checkSchema` throws when the schema is not well formed.
[The specification of the schema](https://github.com/sakuzu/tsuzuri/blob/main/spec/schema.md) says
what it may hold. Every client of a document uses the same schema, and a change of it follows the
rules of its [versions](https://github.com/sakuzu/tsuzuri/blob/main/spec/schema.md#14-versions).

## Connect

What changes is told by listeners and drawn again by you. Here a `Map` of the records that show
stands in for the screen:

```ts
function createScreen(replica: Replica) {
  const shown = new Map<string, DocumentRecord>(); // your screen
  const draw = (ids: Iterable<string>) => {
    for (const id of ids) {
      const record = replica.shown.getRecord(id);
      if (record && isLive(replica.shown, id)) shown.set(id, record);
      else shown.delete(id);
      draw(orderedChildren(replica.shown, id)); // a delete names the container only
    }
  };
  const drawRows = (rows: readonly RecordRun[] = []) => {
    // rows are runs of the numbers of a writer: many ids, told short
    for (const { writer, first, count } of rows)
      for (let i = 0; i < count; i++) draw([recordId(writer, first + i)]);
  };
  const drawReshown = (reshown?: Reshown) => {
    draw(reshown?.records ?? []);
    drawRows(reshown?.rows);
  };
  const drawAll = () => {
    shown.clear();
    draw(orderedChildren(replica.shown, null));
  };
  const drawBatch = ({ operations }: Batch) => {
    for (const operation of operations) {
      if ('id' in operation) draw([operation.id]);
      else if (operation.type === 'attach') drawRows([operation]);
      else if (operation.type === 'detach') {
        const rows = replica.shown.getBlock(operation.attach);
        if (rows) drawRows([rows]);
      } else drawAll(); // such as one of many records: draw only what it names in a large document
    }
  };
  return { shown, draw, drawRows, drawReshown, drawBatch, drawAll };
}
```

`draw` goes on to everything under a record: a batch that deletes, restores or moves a container
names the container only, and what is in it goes and comes with it. `isLive` tells whether a record
shows. It is false when the record, or one it is under, was deleted or its import was taken back.

You put a client together from its parts. The `Replica` holds the document, the `UndoHistory` the
steps an undo takes back, the `Presence` who is there, and the `Connection` sends and receives.

```ts
interface ClientOptions {
  createSocket: ReturnType<MessageSequencer['socketOf']>; // only for the stand-in below
  localBatches?: LocalBatchStore; // see "Work offline"
  adopted?: readonly Batch[];
  blocks?: BlockStore; // see "Bring many records in"
}

function createClient({ createSocket, ...options }: ClientOptions) {
  // A new writer id for every instance: never save one to use it again
  const writer = generateClientWriterId();
  const replica = new Replica({ schema, writer, ...(options.blocks && { blocks: options.blocks }) });
  const screen = createScreen(replica);
  const presence = new Presence({
    getConfirmedSerial: () => replica.confirmed.serial,
    getWriter: () => replica.writer,
  });
  const history = new UndoHistory(replica);
  const connection = new Connection({
    replica,
    document: 'b6f7c1d0-0000-4000-8000-000000000001',
    transport: createSocketTransport({ url: 'wss://sync.example.com', createSocket }),
    getCredential: () => 'a token of yours', // asked again at every connection
    presence, // see "Show who is there"
    capabilities: ['blocks', 'presence'],
    ...options,
  });
  connection.onReceived((received) => {
    history.receive(received);
    screen.draw(received.applied.touched);
    screen.drawRows(received.applied.rows);
    screen.drawReshown(received.reshown); // waiting edits that show otherwise now
    if (received.own && received.applied.skipped) {
      // Skipped whole: tell the user. The batch is kept in replica.failed
    }
  });
  connection.onRefusal((refusal) => {
    if (refusal.retryable || refusal.writer !== replica.writer) return;
    history.forgetBatch(refusal.batchNumber);
    screen.drawReshown(refusal.reshown);
    // Here, tell the user that the edit was not taken. The batch is kept in replica.failed
  });
  connection.onAdoptedSettled(({ outcome, batch, reason }) => {
    // An edit of an instance that was closed: see "Work offline"
    if (outcome === 'failed' || outcome === 'partial') console.warn(outcome, reason, batch);
  });
  connection.onReset(() => {
    screen.drawAll(); // the document was opened from a snapshot
  });
  connection.onAlreadyConfirmed(({ reshown }) => {
    screen.drawReshown(reshown); // an edit that waited was already in that snapshot
  });
  connection.onError((error, source) => console.error(source, error));

  // The id of a new record is the writer and a number not used before
  let lastNumber = 0;
  connection.onWriterChange((change) => {
    history.changeWriter(change);
    lastNumber = change.lastRecordNumber;
    // The records of the edits without a serial have new ids: replace here those you hold, by
    // change.recordIds. Tell the user of change.failed
    screen.drawAll();
  });
  const takeNumbers = (count: number) => {
    lastNumber += count;
    return lastNumber - count + 1; // the first of them
  };
  const newId = () => recordId(replica.writer, takeNumbers(1));

  // No listener hears a write of your own when it is made: draw it and send it here
  const write = <T>(change: () => T): T => {
    const before = new Set(replica.waiting);
    try {
      return change();
    } finally {
      // A large edit may throw after its first batches were made, and an undo of an edit not
      // sent takes its batch away
      const after = new Set(replica.waiting);
      for (const batch of before) if (!after.has(batch)) screen.drawBatch(batch);
      for (const batch of after) if (!before.has(batch)) screen.drawBatch(batch);
      connection.sendWaiting();
    }
  };
  const edit = (operations: Operation[], purpose = 'edit') =>
    write(() => history.edit(operations, purpose));
  const undo = () => write(() => history.undo());
  const redo = () => write(() => history.redo());
  return { replica, presence, connection, screen, takeNumbers, newId, edit, undo, redo };
}
```

Every program needs these listeners. The history follows the batches as they come, and an edit that
was refused must leave it, and the screen. When the sequencer refuses a batch as its writer id is in
use, the connection opens again under the same id once, since what holds it is most often its own
connection before. When it is refused again, or another connection takes the id over, it takes a new
id by itself: the records of the edits without a serial get new ids, and the numbers of new records
go on from where the change left them. The undo steps are lost when the id collided with that of
another writer.

The package has no server. For your program, you write a sequencer that speaks
[the messages of the protocol](https://github.com/sakuzu/tsuzuri/blob/main/spec/protocol.md#11-connection)
over a WebSocket ([Writing a server](server.md)).
Here a sequencer in memory stands in for it, through `createSocket`. With a server, leave
`createSocket` out.

```ts
const memory = new MemorySequencer({ schema });
const server = new MessageSequencer(memory);

const a = createClient({ createSocket: server.socketOf('user-a') });
const b = createClient({ createSocket: server.socketOf('user-b') });
a.connection.connect();
b.connection.connect();

// For this document only: waits until the clients hold all the server has
type Client = ReturnType<typeof createClient>;
const isSettled = ({ connection, replica }: Client) =>
  connection.status === 'online' &&
  replica.waiting.length === 0 &&
  replica.confirmed.serial === memory.log.length;
async function settled(...clients: Client[]) {
  while (!clients.every(isSettled)) await new Promise((resolve) => setTimeout(resolve, 1));
}

await settled(a, b);
console.log(a.connection.status); // 'online'
```

`connection.status` is `connecting`, `catchingUp`, `online`, `offline` or `closed`, and
`subscribeStatus` hears it change. A connection that ends opens again by itself, after 1 second at
first and up to 30 seconds later on. `connection.close()` ends it until you call `connect()`.

To keep the thread that draws free, a Worker can hold the WebSocket and read its bytes. Use
`createWorkerTransport` in place of `createSocketTransport`:

```js
import { createWorkerTransport } from '@sakuzu/tsuzuri-client';

const transport = createWorkerTransport({
  url: 'wss://sync.example.com',
  worker: new Worker(new URL('@sakuzu/tsuzuri-client/socket-worker', import.meta.url), {
    type: 'module',
  }),
});
```

How the address of the Worker is written depends on your bundler.

## Write and read

An edit is a list of operations, made into one batch and applied together. It shows in the writer's
own replica at once.

```ts
const floor = a.newId();
const wall = a.newId();
a.edit([
  {
    type: 'create',
    id: floor,
    kind: 'floor',
    place: { parent: null, key: keyBetween(null, null) },
    fields: { name: 'Ground floor' },
  },
  {
    type: 'create',
    id: wall,
    kind: 'wall',
    place: { parent: floor, key: keyBetween(null, null) },
    fields: { outline: { points: [[0, 0], [4, 0], [4, 3]] }, material: 'brick' },
  },
]);
console.log(a.replica.shown.getRecord(wall)?.fields.get('material')); // 'brick'
console.log(b.replica.shown.getRecord(wall)); // undefined

await settled(a, b);
console.log(b.replica.shown.getRecord(wall)?.fields.get('material')); // 'brick'
console.log(b.screen.shown.has(wall)); // true
```

- `replica.shown` is what to draw: the document with the writer's own waiting edits over it.
  `replica.confirmed` is the document as the sequencer numbered it
- A field merged as `shape` is not in `fields` but in `shapes`, as a tree of points. `shapeValue`
  gives its value back
- A deleted record is still read, with `deleted` set. `orderedChildren` lists the ids of the records
  under a parent in their order, deleted ones too: `isLive` tells which of them to show

A key orders the records of one parent. `keyBetween` makes one between two others, null being an
end:

```ts
const second = a.newId();
const keyOf = (id: string) => a.replica.shown.getRecord(id)?.place?.key ?? null;
a.edit([
  {
    type: 'create',
    id: second,
    kind: 'wall',
    place: { parent: floor, key: keyBetween(keyOf(wall), null) },
    fields: { material: 'wood' },
  },
]);
console.log(orderedChildren(a.replica.shown, floor).indexOf(second)); // 1

// Before the first one now
a.edit([{ type: 'place', id: second, parent: floor, key: keyBetween(null, keyOf(wall)) }]);
console.log(orderedChildren(a.replica.shown, floor).indexOf(second)); // 0

a.edit([
  { type: 'set', id: wall, field: 'height', value: 2.4 },
  { type: 'set', id: second, field: 'height', value: 2.4 },
]);
```

An edit whose batch would be skipped whole throws and makes nothing:

```ts
try {
  a.edit([{ type: 'set', id: 'no-such-record', field: 'height', value: 3 }]);
} catch (error) {
  if (!(error instanceof TsuzuriError)) throw error;
  console.log(error.code); // 'skipped'
  console.log(error.details?.reason); // 'missing'
}
```

A sequencer may limit the bytes of a batch. An edit over the limit is made as several batches, which
are one step of the undo. When a later one cannot be applied, those before it are made all the same,
and `details.made` says how many operations they hold.

## Move the points of a shape

Each point of a shape has an id. Two writers who move different points of one shape both keep what
they did.

```ts
await settled(a, b);
const pointsOf = (client: Client) =>
  (client.replica.shown.getRecord(wall)?.shapes.get('outline')?.root.children ?? []).filter(
    (point) => !point.deleted,
  );
const movePoint = (client: Client, index: number, at: number[]) => {
  const element = pointsOf(client)[index]?.id;
  if (!element) throw new Error('no such point');
  client.edit([{ type: 'vertexMove', id: wall, field: 'outline', element, at }]);
};
movePoint(a, 0, [1, 1]);
movePoint(b, 2, [5, 3]);
await settled(a, b);

const outline = b.replica.shown.getRecord(wall)?.shapes.get('outline');
if (!outline) throw new Error('the wall has no outline');
console.log(JSON.stringify(shapeValue(outline))); // '{"points":[[1,1],[4,0],[5,3]]}'
```

`vertexInsert` and `vertexDelete` add and take away a point. You give a new point its id: the writer,
the number of the batch it is made in, and a number not used before in that batch. Name the point it
goes `after` or `before`:

```ts
const corner = pointsOf(a)[1]?.id;
if (!corner) throw new Error('no such point');
const element = elementId(a.replica.writer, a.replica.nextBatchNumber, 0);
a.edit([
  { type: 'vertexInsert', id: wall, field: 'outline', after: corner, element, at: [4, 1] },
]);
console.log(pointsOf(a).length); // 4
a.edit([{ type: 'vertexDelete', id: wall, field: 'outline', element }]);
console.log(pointsOf(a).length); // 3
```

A `set` of the whole field gives every
point a new id, so a move of a point another writer made meanwhile is lost: write only what changed.
Points deleted stay in the tree with `deleted` set, until the field is written whole.

## Take an edit back

```ts
const heightOf = (client: Client) => client.replica.shown.getRecord(wall)?.fields.get('height');
a.edit([{ type: 'set', id: wall, field: 'height', value: 3 }]);
b.edit([{ type: 'set', id: wall, field: 'material', value: 'stone' }]);
await settled(a, b);

a.undo();
await settled(a, b);
console.log(heightOf(b)); // 2.4
console.log(b.replica.shown.getRecord(wall)?.fields.get('material')); // 'stone'

a.redo();
console.log(heightOf(a)); // 3
```

An undo takes back the last step of its own writer, and nothing another wrote to other fields. `undo`
and `redo` of `createClient` call those of the history, draw what changed and send it. The history
returns the number of the batch it made, `'dropped'` when it took away a batch not sent yet instead,
`'unchanged'` when there was nothing to write, or null when there is no step.

Edits that belong together, such as those of one drag, are one step with
`history.edit(operations, 'edit', { join: true })` for each after the first. `canUndo` and `canRedo`
say whether there is a step, and the options `maxSteps` and `maxBytes` of `UndoHistory` limit what
is kept.

## Work offline

Edits go on without a connection, and are sent when it opens again. To keep them when the program is
closed meanwhile, give the connection a store of the batches that wait, `localBatches`. An instance
that opens later gives the batches it finds there as `adopted`, and the connection sends them.

```ts
const stored = new MemoryLocalBatchStore(); // on the web: openIndexedDBLocalBatchStore
const c = createClient({ createSocket: server.socketOf('user-a'), localBatches: stored });
c.connection.connect();
await settled(c);

c.connection.close(); // the network is gone
c.edit([{ type: 'set', id: wall, field: 'height', value: 3.5 }]);
console.log(heightOf(c)); // 3.5
console.log(c.replica.waiting.length); // 1

// The program is closed here, and opened again
const left = await stored.list();
const d = createClient({
  createSocket: server.socketOf('user-a'),
  localBatches: stored,
  adopted: left.waiting,
});
d.connection.connect();
await settled(d);
while (d.connection.adoptedWaitingCount > 0) await new Promise((resolve) => setTimeout(resolve, 1));
await settled(b, d);
console.log(heightOf(b)); // 3.5
```

An adopted edit is shown once the sequencer accepted it, not before, and is on the history of no
one. `onAdoptedSettled` tells what became of each. `accepted` does not mean that it shows: a record
made under a container that another writer deleted meanwhile is in the document, and is not live. One
that failed is not in `replica.failed`, but in the `failed` of the store.

On the web, keep the batches in IndexedDB. Only one instance may send what is left there, so it
takes a lock first. An instance that does not get the lock works without a local store, or waits for
it with `{ wait: true }`. Name both by the user too: the edits one user left must not be sent as
those of another.

```js
import { acquireInstanceLock, openIndexedDBLocalBatchStore } from '@sakuzu/tsuzuri-client';

const name = `plan-${userId}-${documentId}`;
const lock = await acquireInstanceLock(name); // null when another instance holds it
const localBatches = lock ? await openIndexedDBLocalBatchStore({ name }) : undefined;
const left = await localBatches?.list();

// When the document is closed, so that it can be opened again in the same page
connection.close();
await lock?.release();
```

`left.waiting` goes to `adopted`. Each closed instance is one writer, and a sequencer may refuse a
connection that names more than about 1,000: give the batches of the others to a later connection.
`left.failed` has the batches that were not taken, with the reason of each: show them to the user,
and call `deleteFailed` for those dealt with. The store holds the edits that have no serial yet and
those that failed, not the document.

## Show who is there

Presence is what a writer shows of itself, such as a cursor or a selection. It is passed on to the
others and never saved. You choose the names, and a value is any value of JSON.

```ts
const e = createClient({ createSocket: server.socketOf('user-e') });
const f = createClient({ createSocket: server.socketOf('user-f') });
f.presence.subscribe((writer, shown) => {
  // Draw here what the writer shows; null when it is gone
});
e.connection.connect();
f.connection.connect();
await settled(e, f);

e.presence.set({ state: { selection: [wall] } });
while (f.presence.listOthers().size === 0) await new Promise((resolve) => setTimeout(resolve, 1));
const shown = f.presence.listOthers().get(e.replica.writer);
console.log(JSON.stringify(shown?.state) === JSON.stringify({ selection: [wall] })); // true
```

`null` as the value of a name takes it away. Set what changes many times a second, such as a cursor,
at a pace you choose: each call sends a message.

## Bring many records in

Thousands of records come in as blocks: files of rows, which go to a store of blocks, and one batch
that attaches them. The batch stays short however many the rows are.

The connection asks a `BlockStore` of yours for the blocks, which fetches the files your server
keeps. Every client of a document with blocks needs one: without it, a client cannot apply the batch
that attaches them. The clients above have none, so they are closed first. Here a `Map` stands in
for the server.

```ts
for (const client of [a, b, d, e, f]) client.connection.close();

const files = new Map<string, Uint8Array>(); // the store of blocks of the server, by name

function createBlockStore(): BlockStore {
  const rows = new Map<string, BlockRows>();
  const read = async (name: string) => {
    const file = files.get(name); // GET .../blocks/{name}
    if (!file) throw new Error(`no block ${name}`);
    return file;
  };
  const report = (error: unknown): never => {
    console.error(error); // the connection tries again, and tells no one
    throw error;
  };
  return {
    getRows: (name) => rows.get(name),
    has: (name) => rows.has(name),
    load: async (names) => {
      const loadBlock = async (name: string) => {
        const { pages } = await readStoreBlock(await read(name));
        const fields = pages.flatMap((page) => {
          const dimensions = dimensionsOfPage(page);
          return readRows(page).map((row) =>
            // The only kind with columns here. A block does not name its kind: with more, have your
            // server keep the kind given at the PUT, and answer it with the file
            blockRowFields(schema, 'wall', { ...row, ...(dimensions && { dimensions }) }),
          );
        });
        const getRow = (index: number) => {
          const row = fields[index];
          if (!row) throw new RangeError(`no row ${index} in the block ${name}`);
          return row;
        };
        rows.set(name, { count: fields.length, getRow });
      };
      for (const name of names) await loadBlock(name).catch(report);
    },
    // The files of a snapshot: see "Open a large document"
    readFiles: async (names, take) => {
      for (const name of names) await take(name, await read(name).catch(report), []);
    },
  };
}
```

A `load` or a `readFiles` that rejects is called again after a while, 1 second at first and up to 30
later, and the document waits for it. This is told to no listener, so report it in the store, as
above.

A server that has snapshots needs a store with `readFiles`. Without it, the connection cannot open a
snapshot: `onError` tells a `TsuzuriError` of the code `environment`, once, and the connection stays
`closed` until you call `connect`.

This store makes an object of every row. A program with very many rows keeps the columns instead,
and makes a row only when `getRow` asks for it.

The importer writes the blocks, puts their files, and attaches the rows under a parent:

```ts
const importerBlocks = createBlockStore();
const importer = createClient({
  createSocket: server.socketOf('user-a'),
  blocks: importerBlocks,
});
const reader = createClient({
  createSocket: server.socketOf('user-b'),
  blocks: createBlockStore(),
});
importer.connection.connect();
reader.connection.connect();
await settled(importer, reader);

const walls = Array.from({ length: 10_000 }, (_, i) => ({
  outline: { points: [[i, 0], [i, 3]] },
  material: i % 2 ? 'brick' : 'wood',
}));
const blocks = writeImportBlocks(schema, 'wall', walls);
for (const { name, block } of blocks) {
  files.set(name, await writeStoreBlock(block)); // PUT .../blocks/{name}, before the batch
  await importerBlocks.load?.([name]);
}

// Nothing is awaited from here on: the writer id may change meanwhile
const upper = importer.newId();
importer.edit([
  {
    type: 'create',
    id: upper,
    kind: 'floor',
    place: { parent: null, key: keyBetween(null, null) },
  },
]);
const state = importer.replica.shown;
const last = orderedChildren(state, upper).at(-1);
const key = keyBetween(last ? (state.getRecord(last)?.place?.key ?? null) : null, null);
const attaches = blocks.map(
  ({ name, count }, i): Operation => ({
    type: 'attach',
    block: name,
    kind: 'wall',
    writer: importer.replica.writer,
    first: importer.takeNumbers(count), // the rows get these numbers of the writer as their ids
    count,
    parent: upper,
    key: rowKey(key, i),
  }),
);
importer.edit(attaches, 'import');
await settled(importer, reader);
console.log(orderedChildren(reader.replica.shown, upper).length); // 10000
```

A row is a record like any other from then on: you write its fields, move its points and delete it
by its id. An undo takes the whole import back. Blocks are cut at 4 MiB, and hold the kinds that
have `columns` in the schema. When a column has
[`closedDepth`](https://github.com/sakuzu/tsuzuri/blob/main/spec/schema.md#15-blocks), as for the
rings of a polygon, give the rings open, without the last point of a ring of GeoJSON: the row closes
them. A record that a row cannot hold makes `writeImportBlocks` throw, with
its index in `details.record`.

## Open a large document

A client that connects for the first time gets every batch of the document. To make this short, your
server writes a
[snapshot](https://github.com/sakuzu/tsuzuri/blob/main/spec/protocol.md#131-snapshots) now and then,
and names the latest in its welcome. A connection whose block store has `readFiles` then opens the
document from the snapshot and gets only the batches after it. `onReset` tells when it did, and
every record is to be drawn again.

The package reads snapshots, and does not write the file of one. For a server in TypeScript,
`snapshotRow` gives the row of a record, and `snapshotSummaryDigest` and `blockSummaryDigest` the
digests a snapshot holds. The manifest that lists its blocks is of Tabane (`writeManifest`), and
[the protocol](https://github.com/sakuzu/tsuzuri/blob/main/spec/protocol.md#131-snapshots) says what
it holds.

The state is in memory, as the default of the `Replica`. The connection keeps it small: it folds the
records that batches changed into columns, a page at a time, a second after the last batch, or sooner
when more than 8,192 wait. It folds, applies the batches and reads the files of a snapshot for 50 ms
at a time, and then lets the page draw. Work of your own on the same thread can share these times
with `taskSlicer`: `await taskSlicer.pause()` between two parts of it waits only when the 50 ms are
used. A program that applies batches without a connection calls `foldRecords(schema)` of the
`MemoryRulesState` itself, once per page, until it returns `false`.

A program that keeps the document in tables
of its own gives the connection `openDocument`, which takes the blocks of the snapshot as they come
and returns a state of yours ([DocumentOpening][document-opening], [RulesState][rules-state]).

## When something goes wrong

- An edit of this instance that was refused for good, or skipped whole because of what others did
  meanwhile, leaves the shown state. It is kept in `replica.failed` with its reason, so that you can
  tell the user or offer it again
- An edit too large for one batch is made as several. When only some of them are refused, the others
  stay in the document, and in the history: an undo takes those back
- An operation may be skipped alone, such as a move of a record another writer deleted. The
  `applied.operations` of `onReceived` has the result of each
- `onClosing` tells why the sequencer ended the connection. When `retryable` is false, such as for a
  permission that was lost, the connection stays closed until you call `connect()`
- `connection.readOnly` says that the sequencer takes no edits of this user
- `onError` hears a credential or a local store that failed, a socket whose address did not come or
  that could not be made (not one in a Worker), and a snapshot that cannot be opened. It does not
  hear a block store that could not fetch, nor a connection that dropped: `subscribeStatus` tells
  that one, and the connection tries both again

What the package itself refuses, it refuses with a `TsuzuriError`, whose `code` says why.

```ts
for (const client of [importer, reader]) client.connection.close();
```

## Test your program

`@sakuzu/tsuzuri-client/testing` has the sequencer in memory. `MemoryClient` is a client of it
without a connection, for a test that chooses the order in which edits meet: nothing is sent or
received until the test says so. The [README](../README.md#a-first-program) shows it.

`MessageSequencer`, which this document uses as its server, speaks the real messages over sockets in
memory. It serves tests only: it checks no permission, saves nothing, and its names may change in a
minor version.

[document-opening]: https://sakuzu.github.io/tsuzuri-client-ts/interfaces/index.DocumentOpening.html
[rules-state]: https://sakuzu.github.io/tsuzuri-client-ts/interfaces/index.RulesState.html
