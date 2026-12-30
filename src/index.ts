// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A client of the Tsuzuri protocol. Batches of changes are given one serial by a sequencer and
 * applied by every replica in that order, with the rules of this package (the protocol)
 *
 * The names this entry exports are fixed by a list in `test/index.test.ts`: adding or taking
 * one away means editing the list too.
 */

export {
  type Applied,
  type ApplyEnvironment,
  applyBatch,
  type BlockSource,
  type ExtensionReasons,
  type ExtensionStatuses,
  type OperationResult,
  type OperationStatus,
  type SkipReason,
  type SnapshotSource,
  textTableOf,
} from './apply.js';
export {
  type AttachOperation,
  attachName,
  type Batch,
  type BatchPurpose,
  batchDigest,
  type Condition,
  type CreateOperation,
  type DeleteManyOperation,
  type DeleteOperation,
  type DetachOperation,
  type MaxOperation,
  type MigrateOperation,
  type Operation,
  type PartDeleteOperation,
  type PartInsertOperation,
  type PartRestoreOperation,
  type Place,
  type PlaceOperation,
  type ReplaceOperation,
  type RestoreManyOperation,
  type RestoreOperation,
  type Selection,
  type SequencedBatch,
  type SetManyOperation,
  type SetOperation,
  type TextDeleteOperation,
  type TextInsertOperation,
  type TextRestoreOperation,
  type VertexDeleteOperation,
  type VertexInsertOperation,
  type VertexMoveOperation,
  type VertexRestoreOperation,
} from './batch.js';
export type { BlockStore, FileTaker } from './block-gate.js';
export {
  type BlockRow,
  type BlockRowPlace,
  type BlockRowReason,
  blockRowFields,
  blockRowOfRecord,
  dimensionsOfPage,
  recordOfBlockRow,
  snapshotRow,
} from './block-rows.js';
export {
  compactMessage,
  compactOperations,
  readableMessage,
  readableMessageInParts,
  readableOperations,
  WriterTable,
} from './compact.js';
export {
  type AdoptedOutcome,
  type AdoptedSettlement,
  type Closing,
  Connection,
  type ConnectionOptions,
  type ConnectionStatus,
  type ErrorSource,
  type Refusal,
  type SnapshotReference,
  type Stall,
  type Welcome,
} from './connection.js';
export type { DocumentOpening } from './document-opening.js';
export { TsuzuriError, type TsuzuriErrorCode, type TsuzuriErrorDetails } from './errors.js';
export {
  type Extension,
  type ExtensionOperation,
  Extensions,
  type IdKind,
  type ShapeRevisions,
} from './extension.js';
export { type GivenUp, type GivenUpGroup, GivenUpIds } from './given-up.js';
export {
  type ExtensionHistoryResults,
  type HistoryResult,
  UndoHistory,
  type UndoHistoryOptions,
} from './history.js';
export {
  elementId,
  FIXED_WRITER,
  generateClientWriterId,
  isRecordId,
  isServerWriter,
  isWriterId,
  parseElementId,
  parseRecordId,
  recordId,
} from './ids.js';
export {
  createImportBlockWriter,
  type ImportBlock,
  type ImportBlockOptions,
  type ImportBlockRow,
  type ImportBlockWriter,
  importBlockRow,
  writeImportBlockRows,
  writeImportBlocks,
} from './import-blocks.js';
export {
  acquireInstanceLock,
  type IndexedDBLocalBatchStoreOptions,
  type InstanceLock,
  type InstanceLockManager,
  openIndexedDBLocalBatchStore,
} from './indexeddb-local-batch-store.js';
export {
  decodeBatch,
  encodeBatch,
  type LocalBatchKey,
  type LocalBatchStore,
  type LocalBatchStoreContents,
  MemoryLocalBatchStore,
} from './local-batch-store.js';
export {
  compareKeys,
  isOrderKey,
  type KeySpread,
  keyBetween,
  MAX_STEM_LENGTH,
  rowKey,
  rowSuffix,
  spreadKeys,
} from './order-key.js';
export {
  type FollowedBatch,
  Presence,
  type PresenceChange,
  type PresenceLink,
  type PresenceMembers,
  type PresenceOptions,
  type PresenceTerms,
  type ShownPresence,
} from './presence.js';
export { mergeRuns, type RecordRun } from './record-sets.js';
export {
  type Acceptance,
  type AcceptedStamps,
  type AlreadyConfirmedBatch,
  type ExtensionMarks,
  type FailedBatch,
  type FailedBatchReason,
  type ReceivedBatch,
  type RefusalReason,
  Replica,
  type ReplicaOptions,
  type Reshown,
  ShownRulesState,
  type UnappliedOperations,
  type WriteMark,
  type WriterChange,
  type WriterChangeReason,
  type WriterView,
} from './replica.js';
export {
  type BlockColumn,
  type BlockColumns,
  type BlockColumnType,
  type CheckSchemaOptions,
  canPlace,
  checkSchema,
  extensionsOf,
  type FieldMerge,
  type FieldSchema,
  type FieldType,
  fieldSchemaOf,
  isBulkKind,
  isFieldName,
  isPlacedKind,
  isSameMajor,
  isValidFieldValue,
  type KindSchema,
  mergeOf,
  parseVersion,
  ROOT,
  type Schema,
} from './schema.js';
export {
  elementCount,
  isPoint,
  isPointList,
  isPoints,
  namedKey,
  namedOfKey,
  type Revision,
  type Shape,
  type ShapeElement,
  shapeFromValue,
  shapeValue,
} from './shape.js';
export type { SharedRows } from './shared-rows.js';
export {
  blockSummaryDigest,
  checkSharedRows,
  type OpenedSnapshot,
  type OpenSnapshotOptions,
  openSnapshot,
  putSharedBlock,
  putSnapshotBlock,
  readSnapshot,
  type Snapshot,
  type SnapshotBlock,
  snapshotState,
  snapshotSummaryDigest,
} from './snapshot.js';
export {
  AttachedRows,
  type BlockRows,
  type BlockState,
  type ChildKeys,
  cloneRecord,
  type DocumentRecord,
  headOf,
  isLive,
  LazyMap,
  MemoryRulesState,
  orderedChildren,
  type ParentRun,
  READ_ALL,
  type RecordHead,
  type RulesState,
  revisionOf,
  type SnapshotRows,
  valueOfField,
} from './store.js';
export { readStoreBlock, readStoreBlockInTasks, writeStoreBlock } from './store-files.js';
export {
  type BlockSummary,
  type CharacterSummary,
  type ElementSummary,
  loadSummary,
  type RecordSummary,
  type RevisionTuple,
  type ShapeSummary,
  type Summary,
  summarize,
  summaryDigest,
  type TextSummary,
} from './summary.js';
export { TaskSlicer, type TaskSlicerOptions, taskSlicer } from './task-slicer.js';
export type { TextCharacter, TextTable } from './text.js';
export { DEFAULT_TIMEOUT_MS } from './time-limit.js';
export {
  createSocketTransport,
  createWorkerTransport,
  type MessageSocket,
  type SocketTransportOptions,
  type SocketWorkerEvent,
  type SocketWorkerOptions,
  type SocketWorkerRequest,
  type SocketWorkerScope,
  startSocketWorker,
  type Transport,
  type TransportListener,
  type WorkerLike,
  type WorkerTransportOptions,
} from './transport.js';
export { type Message, MessageCodec } from './wire.js';
