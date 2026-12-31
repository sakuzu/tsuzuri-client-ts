# Changelog

All notable changes to `@sakuzu/tsuzuri-client` are recorded here. This file follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The package follows semantic versioning,
apart from the version of the protocol it implements, and each version published is tagged `vX.Y.Z`.

## [1.1.0] - 2026-12-31

It implements Tsuzuri 1.1.0, whose rules are those of 1.0.0. It adds:

- The command `tsuzuri-check-sequencer`, and `checkSequencer` in
  `@sakuzu/tsuzuri-client/sequencer-check`: they connect to a sequencer that runs, whatever it is
  written in, and check that it exchanges the messages of the protocol as the specification says.
  `docs/server.md` tells how to use them. They do not check snapshots, blocks and some other parts,
  which their report names
- A document in memory takes much less of it. `MemoryRulesState` folds the records the batches
  changed into columns (`foldRecords`, `unfoldedCount`, `columnRowCount`), and reads of a snapshot
  only the fields asked for. A `Connection` tells it when to: a second after the last batch, and
  sooner when many records wait. The document is the same
- `TaskSlicer`, and `taskSlicer` the thread shares: work done 50 ms at a time. A `Connection` applies
  the batches, folds the records and reads the files of a snapshot so (its option `slicer`), and the
  page draws in between. `readStoreBlockInTasks` reads the file of a block so
- `Replica.viewNow` gives what the writer of a replica sees at a moment, and `Replica.write`,
  `Replica.split` and `UndoHistory.edit` take it as `view`: what lasts (a drag) is written from what
  its writer saw when it began. For an extension, it holds more than the seen serial: `ReplicaRules`
  has `view` and `remapMembers`, and its `members` is given what a batch is written from. The option
  `seen` stays, for a replica of the protocol alone
- `valueOfField` gives the value of one field of a record, without reading the others
- `Replica.acceptedSerialOf` gives the serial of a batch the sequencer accepted, while it waits still
- Members a state of your own may have, all optional: `getValue` and `takeShape` of a record, and
  `takeRecords` of `RulesState`, which takes away many records at once. `PresenceLink.getWriter` is
  optional too
- In `@sakuzu/tsuzuri-client/testing`: `RowBlockReader.values`, and the fields to read as the second
  argument of `RowBlockReader.row` (`ColumnSelection`)
- `createImportBlockWriter` writes the blocks of an import of rows given a part at a time, the same
  as `writeImportBlockRows` writes of all of them at once
- `LocalBatchStore.accept` (optional) is given a batch that leaves the store because it has its
  serial, with that serial and what applying it did: a store may keep what the document does not hold
  of it. A store without it is given `delete`, as before
- For the authors of extensions, what Tsuzuri 1.1.0 lets one do in its section 22: an operation may
  give up the values of records that are not live and keep their ids (`OperationContext.giveUp`,
  `GivenUpIds`, `RulesState.givenUp`), and the operations of the protocol on such a record are
  answered as on one that is not live. An extension may also skip a batch whole for a reason of its
  own (`BatchRules.skipsWhole`, `ExtensionReasons`). `Replica.givenUpOf` tells a connection the ids
  a snapshot keeps
- The example of a server takes the schema of a product, and what to write first into a new document,
  from a file (`DOCUMENT_FILE`)

It changes:

- A `Connection` whose batch is refused with `writerInUse` connects again once under the same writer
  id, and takes a new one only when it is refused again: a connection that failed and came back
  before the sequencer knew no longer loses its writer id
- An own batch refused with `writerInUse` or `collision` is told to the listeners of `onRefusal` with
  `retryable` true, though the message of the sequencer says false: it waits still, and the
  connection sends it again, or makes it again under a new writer id (one it cannot make again is in
  the `failed` of `onWriterChange`, as before). A listener that takes a refusal
  that is not `retryable` out of the history, as `docs/usage.md` shows, leaves it there
- A `Connection` told to open a snapshot, whose store of blocks has no `readFiles`, tells one error
  of the code `environment` and closes. Before, it asked again and again without an end, and held
  the thread
- `Replica.split` gives the characters a text gets the number of the batch they go in. Before, a
  change of texts over the limit was refused from its second batch on
- A `Connection` closed and opened again fetches at once the blocks that failed before. Before, it
  still waited as after those failures, up to 30 seconds
- A `Connection` whose writer id cannot be used names a new one when it connects again, and the
  replica takes it (`onWriterChange`) once it caught up, as the protocol says (section 11.5). Before,
  it took it at once, and the document got twice a batch the sequencer had taken and the replica had
  not applied yet
- An undo or a redo after a change of the writer id takes back the batch it is of, also when a batch
  of the writer id before had the same number
- `Replica.receive` takes an own batch though one that waited before it waits still: the sequencer
  may have refused that one. Before, it threw, and the connection stopped
- `Replica.receive` applies a batch of the writer id of the replica that no batch waits for, as one
  of another writer. Before, it threw, and the connection stopped. When such a batch shows that
  another instance writes under the writer id, the `Connection` takes a new one as after
  `collision`, before it sends what waits
- What a replica throws as a `Connection` gives it a batch is told to the listeners of
  `subscribeStall` only, when there is one. Before, it was thrown out of the message too, and a page
  told an uncaught error each time a version was restored
- A redo of a step undone before it was sent works when the step added points, parts or characters.
  Before, it threw each time. When a step so undone would be skipped whole at its redo, it leaves the
  history, and the redo gives `unchanged`; before, each redo threw at it, as it does still for an
  extension that keeps the steps or names the step
- `Replica.dropUnsent` drops no batch that was sent once, also when the sequencer refused it to be
  sent again: it may have kept it. An undo of it is a batch of its own. Before, what was undone could
  come back
- An undo no longer puts back the value of an earlier batch the sequencer refused, when a later batch
  came before the client heard of the refusal
- An edit made as several batches, some of which were refused or skipped whole, can still be taken
  back and made again: the batches the sequencer took. Before, `UndoHistory.forgetBatch`, `receive`
  and `changeWriter` forgot the whole step, and what the others had changed could not be undone. The
  step leaves the history when nothing is left of it. What a redo made before the refusal writes of
  a batch refused is taken back by the next undo
- An undo that did not take back a part of its step leaves that part to the next undo, also when a redo
  waited after it or was refused, and when an extension names the step
- The time to put back what an undo or a redo did not write grows with the number of its targets, no
  longer with its square
- The two steps a new writer id cuts a step taken back into are made again in their order
- An undo works after a redo that found nothing to delete, as the undo before it had not been applied
- `MessageSequencer` of `@sakuzu/tsuzuri-client/testing` passes on the presences that follow a batch
  it refused and then took
- A value of a member of the presence of another writer that waits for its serial is not shown over
  one that came after it. Before, the cursor of another could go back to where it was when the
  replica was behind. The later one waits with it, as the sequencer holds them (section 16)
- A writer is not told gone while a value of a member of it waits, and the presences that waited for
  one serial are told once. A listener is never told of a writer what is not so any more, when one
  before it closed the connection, say
- The example of a server looks at the batches it took before at what the connection may write, so
  that a batch sent again is `accepted` on any connection, and a number it dropped is `unverifiable`
  (section 11.5). It refuses a batch that holds a member under a number without a name, which it kept
  without that member before (section 11.8)
- It needs `@sakuzu/tabane` 1.1.0

It changes in `@sakuzu/tsuzuri-client/rules`, for the authors of extensions, who depend on one minor
version (`~1.1.0`):

- `BatchRules.replace`, `ReplaceRules`, `Replacement` and `lastWrittenByReplace` are gone: a
  `replace` puts what the version holds, and an extension no longer changes it
- `ReplicaRules.members` is given what the batch is written from (`MembersOfWrite`), and
  `ReplicaRules` may have `view` and `remapMembers`
- `StepNaming.remapKey` gives a list of keys, `StepNaming.disjoint` is new and required, and
  `StepNaming.putBack` is given the mark of the undo or the redo that goes, not the number of its batch
- `RunTable` has `putAll` and `deleteWhere`. `rowRunOf`, `hiddenRecords` and `compareUtf8` are new

## [1.0.0] - 2026-12-26

The first version. It implements Tsuzuri 1.0.0, and passes its test vectors.

### Added

In `@sakuzu/tsuzuri-client`:

- `Replica` holds the confirmed state and the shown state of a writer, and the batches that wait.
  `applyBatch` is the rules of the protocol on one state
- `UndoHistory` takes back and makes again the steps of a writer
- `Connection` connects a replica to a sequencer, over a WebSocket in the thread of the client
  (`createSocketTransport`) or in a Worker (`createWorkerTransport`), and opens again when it ends
- `LocalBatchStore` keeps the batches that wait when the client is closed, in IndexedDB
  (`openIndexedDBLocalBatchStore`) or in memory (`MemoryLocalBatchStore`)
- `writeImportBlocks` writes many records as blocks of rows, and `writeStoreBlock` and
  `readStoreBlock` their files
- `openSnapshot` opens a snapshot, one block at a time. A connection does it by itself, into a state
  in memory or into one of the product (`openDocument`)
- `Presence` shows what the writers show of themselves
- `checkSchema` checks a schema, and `summaryDigest` tells whether two states agree

In `@sakuzu/tsuzuri-client/testing`: a sequencer in memory (`MemorySequencer`) and its clients
(`MemoryClient`).

In `@sakuzu/tsuzuri-client/socket-worker`: the script of the Worker that holds the WebSocket.

In `@sakuzu/tsuzuri-client/rules`: what the authors of extensions of the protocol need.

What to know before you use it:

- It has no server. The sequencer and the store of blocks are yours to write: `docs/server.md` tells
  how, with an example of a sequencer in `examples/server`
- `@sakuzu/tsuzuri-client/rules`, and the names of `@sakuzu/tsuzuri-client/testing` for the tests of
  an extension, may change in a minor version
- What it refuses, it refuses with a `TsuzuriError`
- A product that ships the package carries the notice of zstd ([README](README.md#license))
