// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The entry of the authors of an extension of the protocol (the protocol, section 22): what the
 * rules of an extension decide in the applying of a batch, and the parts of the rules an
 * extension builds on. A product that uses the protocol alone needs none of it
 *
 * The names of this entry are for the authors of extensions, and may change in a minor version.
 * They are fixed by a list in `test/index.test.ts`
 */

export {
  type AddedOperation,
  applyBatchWithRules,
  type BatchRules,
  type OperationContext,
  type OperationOutcome,
  RECORDS_OF_PART,
  type Replacement,
  type ReplaceRules,
  WAITING_SERIAL,
} from './apply.js';
export {
  type StepNaming,
  type StepState,
  type StepTag,
  type StepTagEvents,
  type StepTags,
  type StepWriteResult,
  type TargetKey,
  useStepNaming,
  useStepTags,
} from './history.js';
export { PreviousRecords, previousRecordBytes } from './previous-records.js';
export {
  type RecordBlockRow,
  RecordColumns,
  type RecordColumnsForm,
  type RecordSide,
} from './record-columns.js';
export {
  EMPTY_SET,
  hasId,
  holdsRun,
  idsOf,
  intersect,
  isEmptySet,
  isSubset,
  type RecordSet,
  runAt,
  setOf,
  setOfIds,
  sizeOf,
  subtract,
  union,
} from './record-sets.js';
export { batchKey, type IdMap, remapOperation, remapSelection } from './remap.js';
export {
  type MembersOfWrite,
  type ReplicaRules,
  showWaitingAgain,
  useReplicaRules,
} from './replica.js';
export { RecordMap, RecordNumbers, RunTable } from './run-table.js';
export { isSelection, rowRunOf, selectionSet } from './selection.js';
export { cloneShape, deletedAncestor } from './shape.js';
export { sharedBlocksOf } from './snapshot.js';
export {
  attachOver,
  hiddenRecords,
  lastWrittenByReplace,
  liveRunsOf,
  type ManyWrite,
  mayHoldRecords,
  OverlayRulesState,
  RecordingState,
  takeRecordsOf,
} from './store.js';
export { readStoreFile } from './store-files.js';
export { cloneText } from './text.js';
export { compareUtf8 } from './util.js';
