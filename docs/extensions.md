# Writing an extension

[日本語](extensions.ja.md)

An extension adds to the protocol what some products need, such as an operation of their own. A
program that uses the protocol as it is needs nothing of this document. What an extension may add is
in [section 22](https://github.com/sakuzu/tsuzuri/blob/main/spec/protocol.md#22-extensions) of the
protocol, and it is a specification of its own: every replica and the sequencer must decide the same
way.

`@sakuzu/tsuzuri-client/rules` is the entry for the authors of extensions. Its names may change in a
minor version, so depend on one minor version of the package (`~1.0.0`).

## An operation of your own

This one adds an amount to a number. With `set`, of two writers who each add 1, one is lost.

```ts
import {
  type Batch,
  checkSchema,
  type Extension,
  MemoryRulesState,
  type Operation,
  type SequencedBatch,
} from '@sakuzu/tsuzuri-client';
import {
  type AddedOperation,
  applyBatchWithRules,
  type BatchRules,
} from '@sakuzu/tsuzuri-client/rules';

const increase: AddedOperation = {
  apply(op, context) {
    const { id, field, by } = op;
    if (typeof id !== 'string' || typeof field !== 'string' || typeof by !== 'number') {
      return { skip: 'invalid' }; // skips the batch whole
    }
    const record = context.state.getRecord(id);
    if (!record) return { skip: 'missing' };
    if (record.deleted) return { alone: 'notLive' }; // skips this operation alone
    const value = record.fields.get(field);
    const copy = context.writeWhole(id); // the batch's own copy, to change
    copy.fields.set(field, (typeof value === 'number' ? value : 0) + by);
    copy.writes.set(field, context.revision); // who wrote the field last
    return { status: 'applied' };
  },
};
const rules: BatchRules = { operations: new Map([['increase', increase]]) };
```

`applyBatchWithRules` applies a batch as `applyBatch` does, with your rules:

```ts
const extension: Extension = {
  name: 'example.increase', // its capability, and its name in a schema
  major: 1,
  operations: { increase: { ids: [['id', 'record']] } }, // the members that hold ids
  memberNumbers: { by: 69 }, // the numbers of the members it adds, in the compact form
};
const schema = checkSchema(
  {
    name: 'example.votes',
    version: '1.0',
    extensions: { 'example.increase': 1 }, // a client without it does not open the document
    kinds: { item: { parents: ['$root'], fields: { votes: { type: 'number' } } } },
  },
  { extensions: [extension] },
);

const state = new MemoryRulesState();
const [a, b] = ['1AAAAAAAAAAAA', '1BBBBBBBBBBBB'];
const apply = (
  serial: number,
  writer: string,
  batchNumber: number,
  seen: number,
  operation: object,
) => {
  const operations = [operation as Operation];
  const batch: Batch = { writer, batchNumber, seen, purpose: 'edit', operations };
  const sequenced: SequencedBatch = { ...batch, serial };
  return applyBatchWithRules(state, sequenced, { schema }, rules);
};
const id = `${a}-1`;
apply(1, a, 1, 0, { type: 'create', id, kind: 'item', place: { parent: null, key: 'V' } });
apply(2, a, 2, 1, { type: 'increase', id, field: 'votes', by: 1 });
apply(3, b, 1, 1, { type: 'increase', id, field: 'votes', by: 1 }); // B had not seen the increase of A
console.log(state.getRecord(id)?.fields.get('votes')); // 2
```

An operation reads the state before it, the batch and the schema only. Reading a clock, a random
number or a setting would make the replicas drift apart.

## What the rules decide

`BatchRules` is one object for each batch. Besides the operations you add, it decides:

- a status before the checks of an operation (`settled`) or after them (`afterChecks`)
- whether a write of a field takes effect (`writes`)
- the points a write puts in a shape (`points`)
- what a `replace` puts (`replace`)
- the records a batch is applied again to (`only`), and whether a check that fails skips its
  operation alone (`skipAlone`)
- whether the batch is skipped whole, and why (`skipsWhole`)

An operation alone in its batch may also give up the values of records that are not live, with
`giveUp` of its context. The state keeps what your extension puts there (`givenUp`), the ids at
least, and an operation of the protocol on one of them is answered as on a record that is not live.

The entry also has the parts the rules are made of, to build on: a state over another
(`OverlayRulesState`), one that records what was there before (`RecordingState`), and sets of
records (`RecordSet`, `union`, `subtract` and others).

## Give them to a client

- `checkSchema(schema, { extensions })` checks what your extension adds to a schema, and refuses a
  schema that needs an extension you do not have. The replica and the connection read the extensions
  from the schema it returned
- The transport reads the messages, so it takes the extensions too, as an object of `Extensions`:
  `createSocketTransport({ url, extensions: extensionsOf(schema) })`, with the schema `checkSchema`
  returned. For a Worker, write a script of your own that calls
  `startSocketWorker(self, { extensions: new Extensions([extension]) })` in place of
  `@sakuzu/tsuzuri-client/socket-worker`
- `useReplicaRules` gives a replica your rules, before it applies any batch. A `ReplicaRules` keeps
  the shown state too, so it applies the waiting batches again as others come. What its `members` adds
  to a batch may depend on what the writer saw when it began: `view` keeps that, and
  `Replica.viewNow` hands it to the product, which gives it back to `write`
- `useStepNaming` gives a history how your extension takes a step back by naming it in one operation
- An extension that marks the batches it writes adds its marks to `WriteMark` by declaration merging
  of `ExtensionMarks`, and its statuses to `OperationStatus` by that of `ExtensionStatuses`.
  Its reasons to skip a batch whole go in `ExtensionReasons` the same way

## Messages of your own

A `Connection` passes on what the protocol leaves to extensions:

- `sendMessage` sends a message, and `onMessage` hears those of a type the protocol does not use
- `onPassedBatches` hears the batches that came and were not applied, being held already
- When your replica throws at a batch, because it waits for something, the connection stops there
  and keeps the batches after it. `stall` and `subscribeStall` tell it, and `applyDue` goes on
- `resetFrom` opens the document again from a snapshot your extension names
- `Replica.checkSnapshot` and `Replica.resetFromSnapshot` may be overridden, to read what your
  extension adds to a snapshot. One that keeps the ids of records it gave up overrides
  `Replica.givenUpOf` too, which the state a connection makes in memory is given

`readStoreFile` of the entry for extensions reads a file of the store of blocks that is not a block
of rows.
