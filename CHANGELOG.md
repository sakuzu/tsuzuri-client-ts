# Changelog

All notable changes to `@sakuzu/tsuzuri-client` are recorded here. This file follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The package follows semantic versioning,
apart from the version of the protocol it implements, and each version published is tagged `vX.Y.Z`.

## [1.1.0] - Unreleased

It implements Tsuzuri 1.0.0, as 1.0.0 does. It adds:

- The command `tsuzuri-check-sequencer`, and `checkSequencer` in
  `@sakuzu/tsuzuri-client/sequencer-check`: they connect to a sequencer that runs, whatever it is
  written in, and check that it exchanges the messages of the protocol as the specification says.
  `docs/server.md` tells how to use them. They do not check snapshots, blocks and some other parts,
  which their report names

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
