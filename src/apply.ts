// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rules: how a batch with its serial changes the state of a document (the protocol,
 * section 8)
 *
 * The rules are a function of the state, the batch and the schema, and of nothing else: two
 * replicas that apply the same batches in the order of their serials hold the same state. They
 * never read a clock, a random number or the order of a hash map.
 *
 * - The batches are applied in the order of their serials, so of two writes of one target the
 *   later serial stays, whoever wrote them; the seen serial and the previous writers of a batch
 *   are read for their form only (the protocol, section 8.3)
 * - Only the restores carry a condition (the protocol, section 8.4)
 * - A write of something that is not live is kept in its tombstone (`tombstoned`), and never brings
 *   it back (the protocol, section 8.5). A move (`place`, `attach`) is applied only when what it
 *   moves and where it moves it are live, and is skipped alone otherwise (`notLive`)
 * - The checks are made in the order of the protocol, Appendix B
 */

import { isSameValue, isValue, type Value, type ValueObject } from '@sakuzu/tabane';
import { axesCount, axesValueOf, pointFits, pointsFit } from './axes.js';
import {
  type AttachOperation,
  attachName,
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
  type PlaceOperation,
  type RestoreManyOperation,
  type RestoreOperation,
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
import { TsuzuriError } from './errors.js';
import type { GivenUp } from './given-up.js';
import {
  elementId,
  FIXED_WRITER,
  isRecordId,
  isServerWriter,
  isWriterId,
  parseElementId,
  parseRecordId,
  recordId,
  rowIdsOf,
} from './ids.js';
import { isOrderKey } from './order-key.js';
import { hasId, type RecordRun, type RecordSet } from './record-sets.js';
import {
  canPlace,
  type FieldSchema,
  fieldSchemaOf,
  isFieldName,
  isPlacedKind,
  isValidFieldValue,
  MAX_FIELD_DEPTH,
  mergeOf,
  nestsWithin,
  parseVersion,
  type Schema,
} from './schema.js';
import { isSelection, rowRunOf, selectionSet } from './selection.js';
import {
  buildElements,
  cloneShape,
  deletedAncestor,
  elementCount,
  isPoint,
  isPointList,
  pointsOf,
  type Revision,
  type Shape,
  type ShapeElement,
} from './shape.js';
import {
  AttachedRows,
  attachOver,
  type BlockRows,
  type BlockState,
  cloneBlock,
  type DocumentRecord,
  isLive,
  lastWrittenByReplace,
  mayHoldRecords,
  OverlayRulesState,
  ownsShape,
  putFieldValue,
  type RecordHead,
  type RulesState,
  revisionOf,
  takeRecordsOf,
  valueOfField,
} from './store.js';
import { loadSummary, type Summary } from './summary.js';
import {
  cloneText,
  codePoints,
  insertCharacters,
  isUnicode,
  type TextCharacter,
  type TextIds,
  type TextTable,
  tableOfWhole,
  textValue,
} from './text.js';

/**
 * Why an operation was not applied (the protocol, section 8.5). It skips the whole batch, unless
 * the operation has a condition
 */
export type SkipReason =
  /** It makes a record, an element or the rows of a block whose id is taken */
  | 'exists'
  /** Its record or block is not there */
  | 'missing'
  /** The parent is not there */
  | 'parentMissing'
  /** The schema does not let the kind be placed under the parent */
  | 'parentKind'
  /** The parent is the record itself or under it */
  | 'cycle'
  /** The kind is not placed, or is placed and has no place */
  | 'notPlaceable'
  /** The field is written by the writers of servers only */
  | 'serverOnly'
  /** The operation is malformed, its value does not fit the field, or a point does not fit the axes of its shape */
  | 'invalid'
  /** The operation is of a type this implementation does not define */
  | 'unsupported'
  | keyof ExtensionReasons;

/**
 * The reasons an extension adds, for which a batch is skipped whole (the protocol, section 22), as
 * the keys of this interface: an extension adds one by declaring it in this interface of this module
 * (`declare module`). The protocol adds none
 */
// biome-ignore lint/suspicious/noEmptyInterface: the reasons of extensions are declared into it
export interface ExtensionReasons {}

/**
 * The statuses an extension adds to the results of operations (the protocol, section 22), as the
 * keys of this interface: an extension adds one by declaring it in this interface of this module
 * (`declare module`). The protocol adds none
 */
// biome-ignore lint/suspicious/noEmptyInterface: the statuses of extensions are declared into it
export interface ExtensionStatuses {}

/** What happened to an operation (the protocol, section 8.10) */
export type OperationStatus =
  /** It was applied */
  | 'applied'
  /** It would not change anything (the value it writes is the value there) */
  | 'unchanged'
  /** It wrote something that is not live: its value is kept in the tombstone */
  | 'tombstoned'
  /** Its condition did not hold */
  | 'conditionFailed'
  /**
   * It names an element the shape field does not have (skipped alone), or, as a reason, its
   * record or block is not there
   */
  | 'missing'
  /**
   * It moves a record that is not live, or to a parent that is not live (a `place`, an `attach`):
   * skipped alone (the protocol, section 8.5)
   */
  | 'notLive'
  | SkipReason
  | keyof ExtensionStatuses;

/** What happened to one operation */
export interface OperationResult {
  /** What became of the operation */
  readonly status: OperationStatus;
  /**
   * For a `textRestore`: the ids of the characters whose condition did not hold, in the order of
   * its `characters`. For a `restoreMany`: the ids of the records of its selection that are
   * tombstones whose condition did not hold, in the order of its selection. Empty when it held for
   * every one, or when the operation stopped before its condition (the protocol, section 8.10)
   */
  readonly lost?: readonly string[];
}

/** What applying a batch did */
export interface Applied {
  /** The serial of the batch */
  readonly serial: number;
  /** Why the batch was skipped whole, and at which operation (undefined when it was applied) */
  readonly skipped?: {
    /** Why */
    readonly reason: SkipReason;
    /** The index of the operation */
    readonly operation: number;
  };
  /** One result per operation (empty when the batch was skipped whole) */
  readonly operations: readonly OperationResult[];
  /**
   * The records it changed itself, the rows of a block that was detached or attached again among
   * them. What is under a record deleted, restored or moved changes with it, and is not named here
   */
  readonly touched: ReadonlySet<string>;
  /**
   * What it wrote of the records of {@link touched}: their field names, `$place` and `$deleted`. A
   * record it made, put whole or changed otherwise is not in it, nor is any of a batch that attached
   * or detached a block (undefined then): anything of it may have changed
   */
  readonly written?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * The rows of the blocks it attached for the first time, by runs of their ids: they changed, and
   * are not in {@link touched} (none when omitted)
   */
  readonly rows?: readonly RecordRun[];
  /** The blocks it attached or detached */
  readonly blocks: ReadonlySet<string>;
  /**
   * The records whose values an operation of an extension gave up (the protocol, section 22), and
   * the attaches it gave up with them, by their names: the state holds none of them any more. None
   * of them was live, and they are not in {@link touched} nor in {@link blocks} (undefined when no
   * operation called `giveUp`, and with none of either when one did and found none: the ids an
   * extension keeps may have changed)
   */
  readonly gaveUp?: {
    /** The records */
    readonly records: RecordSet;
    /** The names of the attaches */
    readonly blocks: readonly string[];
  };
}

/** The rows of the blocks, by name */
export interface BlockSource {
  /** The rows of a block (undefined when the block cannot be read) */
  getRows(name: string): BlockRows | undefined;
}

/** The snapshots a `replace` names */
export interface SnapshotSource {
  /** The state a snapshot holds, by its name (undefined when it cannot be read) */
  getSnapshot(name: string): Summary | undefined;
}

/** What the rules read besides the state and the batch */
export interface ApplyEnvironment {
  /** The schema of the document */
  readonly schema: Schema;
  /** The blocks the batches attach */
  readonly blocks?: BlockSource;
  /** The snapshots a replace or a migrate names */
  readonly snapshots?: SnapshotSource;
  /**
   * Only the records named here are changed; the operations on others are taken as applied
   * already. A replica uses it to apply its waiting batches again to some records only
   */
  readonly scope?: ReadonlySet<string>;
  /**
   * The batch is applied ahead: a replica applies its own batch over what it shows before the
   * sequencer gives it a serial. The serial of the state does not move
   */
  readonly ahead?: boolean;
}

/** What a replace puts back, as the rules of an extension decide it */
export interface Replacement {
  /** The records, by id */
  readonly records: ReadonlyMap<string, DocumentRecord>;
  /** The blocks, by name (undefined to take one away) */
  readonly blocks: ReadonlyMap<string, BlockState | undefined>;
}

/** What the rules of an extension decide of a `replace` */
export interface ReplaceRules {
  /** What it puts back in place of its snapshot (undefined: what the protocol says) */
  instead(index: number): Replacement | undefined;
  /** Told what it put as the protocol says: the records and blocks `state` holds of the batch */
  after(index: number, state: OverlayRulesState): void;
}

/** What the rules give an operation an extension adds */
export interface OperationContext {
  /** The state with what the batch wrote before the operation (to read only) */
  readonly state: OverlayRulesState;
  /** The batch of the operation */
  readonly batch: SequencedBatch;
  /** The index of the operation in the batch */
  readonly index: number;
  /** The schema of the document */
  readonly schema: Schema;
  /** What the writes of the batch are last written by */
  readonly revision: Revision;
  /** The batch is applied ahead of its serial */
  readonly ahead: boolean;
  /** The records the batch is applied again to (undefined: all of them) */
  readonly scope?: ReadonlySet<string>;
  /** The records the batch is applied again to, by runs (undefined: all of them) */
  readonly only?: RecordSet;
  /** A record to change whole: the batch's own copy of it, of its shapes too */
  writeWhole(id: string): DocumentRecord;
  /**
   * Gives up the values of records that are not live, and attaches no row of which is a record any
   * more (the protocol, section 22): the state holds none of them once the batch is applied, and
   * `givenUp` is what it holds of them from then on ({@link RulesState.givenUp}). For an operation
   * alone in its batch, once
   */
  giveUp(givenUp: GivenUp, records: RecordSet, blocks: readonly string[]): void;
}

/** What an operation an extension adds did, or why it stopped */
export type OperationOutcome =
  | OperationResult
  /** A check failed, as a check of the protocol fails: it skips the batch, or the operation alone */
  | {
      /** Why the check failed */
      readonly skip: SkipReason;
    }
  /** The operation is skipped alone, whatever it is */
  | {
      /** Skips the operation alone, with this status */
      readonly alone: 'conditionFailed' | 'missing' | 'notLive';
    };

/** An operation an extension adds, and how it is applied */
export interface AddedOperation {
  /**
   * Whether it names its records by selections: applying a batch again to some records only
   * leaves it to the operation (which reads {@link OperationContext.scope} and
   * {@link OperationContext.only}), as for an operation of many records. Otherwise it is left out
   * as an operation of one record is, by its member `id`
   */
  readonly selects?: boolean;
  /** Applies the operation, after the checks of its form the protocol makes of every operation */
  apply(op: ValueObject, context: OperationContext): OperationOutcome;
}

/**
 * What the rules of an extension decide in the applying of one batch, by more than the state at
 * the serial before it (the protocol, section 22). Each member is optional: without it, the batch
 * is applied as the protocol says. Each method takes the index of an operation in the batch
 */
export interface BatchRules {
  /** The operations the extension adds, by their type */
  readonly operations?: ReadonlyMap<string, AddedOperation>;
  /**
   * Why the batch is skipped whole, with the index -1, asked once its header is found of its form
   * (undefined: it is applied)
   */
  skipsWhole?(): SkipReason | undefined;
  /**
   * The status of an operation, decided before its checks: it is neither checked nor applied
   * (undefined: it is). `state` holds what the batch wrote before it
   */
  settled?(index: number, state: RulesState): OperationStatus | undefined;
  /**
   * The status of a `set`, a `setMany`, a `vertexMove`, a `vertexInsert` or a `partInsert`, decided
   * once its checks hold and before it writes: it writes nothing then (undefined: it writes)
   */
  afterChecks?(index: number): OperationStatus | undefined;
  /**
   * Whether a write of a field of one record takes effect: of a `set`, or of one record of a
   * `setMany`. When it does not, nothing of it is written, and it counts as applied
   */
  writes?(index: number, id: string, field: string, state: RulesState): boolean;
  /**
   * The points to write over a shape field of a record, of the structure of those given (one
   * point, or nested lists of points): of a `vertexMove`, a `vertexInsert`, a `partInsert`, or a
   * whole write of the field with a value
   *
   * @param axes - The axes of the shape when the write is applied (undefined when it has none)
   */
  points?(index: number, id: string, field: string, axes: Value | undefined, points: Value): Value;
  /** Told that a `setMany` wrote one record of its selection the value it held (`unchanged`) */
  unchanged?(index: number, id: string): void;
  /** What a `replace` puts */
  readonly replace?: ReplaceRules;
  /**
   * A check that fails skips the operation alone, with its reason as the status, and the batch
   * goes on (a batch applied again as an earlier applying of it decided)
   */
  readonly skipAlone?: boolean;
  /**
   * Only the records of this set are changed: the batch is applied again to them, and the rest of
   * it is shown already
   */
  readonly only?: RecordSet;
}

/**
 * The serial of a write of a batch that waits for its serial, applied ahead over what a replica
 * shows: the last of every write
 */
export const WAITING_SERIAL = Number.MAX_SAFE_INTEGER;

/** An error of the environment (a block or a snapshot that cannot be read), not of the batch */
function environment(message: string): TsuzuriError {
  return new TsuzuriError('environment', message);
}

/** A check that failed: it skips the whole batch, or the operation alone when it has a condition */
class Skip {
  constructor(readonly reason: SkipReason) {}
}

/**
 * An operation skipped alone whatever it is: a condition that does not hold, an element the shape
 * field does not have, or a move of what is not live or to where is not (the protocol, sections
 * 8.4, 8.5 and 8.8)
 */
class Alone {
  constructor(readonly status: 'conditionFailed' | 'missing' | 'notLive') {}
}

/**
 * An operation that names a record whose values an extension gave up, where the order of the checks
 * looks the record up (the protocol, section 22): it is skipped alone, with the status of an
 * operation of its type on what is not live ({@link statusOnGivenUp})
 */
class OnGivenUp {}

/**
 * The status of an operation on a record whose values an extension gave up: there is no tombstone
 * to keep a value in, no revision of a delete for a condition to hold, and nothing to delete. A
 * `deleteMany` and a `restoreMany` pass over the record, and answer for all of theirs
 */
function statusOnGivenUp(type: string): OperationStatus {
  switch (type) {
    case 'delete':
      return 'unchanged';
    case 'restore':
      return 'conditionFailed';
    case 'place':
      return 'notLive';
    default:
      return 'tombstoned';
  }
}

function isStr(v: unknown): v is string {
  return typeof v === 'string';
}

function isNat(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** Whether something is a plain object, not an array nor a value of a kind of its own */
function isPlainObject(v: unknown): v is ValueObject {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Whether a condition is well formed: `{revision: {writer, batchNumber}}` */
function isCondition(c: unknown): c is Condition {
  if (!isPlainObject(c)) return false;
  const keys = Object.keys(c);
  if (keys.length !== 1 || keys[0] !== 'revision') return false;
  const l = c.revision;
  return (
    isPlainObject(l) &&
    Object.keys(l).length === 2 &&
    isWriterId(l.writer) &&
    isNat(l.batchNumber) &&
    l.batchNumber >= 1
  );
}

/** The operations this implementation defines (the others are `unsupported`) */
const OPERATIONS: ReadonlySet<string> = new Set([
  'create',
  'set',
  'place',
  'delete',
  'restore',
  'max',
  'attach',
  'detach',
  'vertexMove',
  'vertexInsert',
  'vertexDelete',
  'partInsert',
  'partDelete',
  'vertexRestore',
  'partRestore',
  'textInsert',
  'textDelete',
  'textRestore',
  'setMany',
  'deleteMany',
  'restoreMany',
  'replace',
  'migrate',
]);

/**
 * The operations not applied again to some records only: a replica applies a waiting batch again
 * whole when it reaches the rows of its attaches
 */
const BLOCK_OR_WHOLE: ReadonlySet<string> = new Set(['attach', 'detach', 'replace', 'migrate']);

/** The operations of many records (the protocol, section 7.6) */
const MANY: ReadonlySet<string> = new Set(['setMany', 'deleteMany', 'restoreMany']);

/** The operations that must carry a condition; no other may (the protocol, section 8.4) */
const CONDITIONAL: ReadonlySet<string> = new Set([
  'restore',
  'vertexRestore',
  'partRestore',
  'textRestore',
  'restoreMany',
]);

/**
 * Whether a value has the lists and the points of another, each point of as many numbers, null
 * where the other has null and a finite number where it has a number
 */
function sameStructure(v: Value, like: Value): boolean {
  if (!Array.isArray(v) || !Array.isArray(like)) return false;
  const a = v as readonly Value[];
  const b = like as readonly Value[];
  if (a.length !== b.length) return false;
  if (isPoint(like)) {
    return (
      isPoint(v) &&
      b.every((x, i) => {
        const y = a[i];
        return x === null ? y === null : typeof y === 'number' && Number.isFinite(y);
      })
    );
  }
  return b.every((x, i) => sameStructure(a[i] as Value, x));
}

/** Applies one batch, in the order of its serial */
export function applyBatch(state: RulesState, b: SequencedBatch, env: ApplyEnvironment): Applied {
  return applyBatchWithRules(state, b, env, undefined);
}

/**
 * Applies one batch, in the order of its serial, with what the rules of an extension decide of it
 * (the protocol, section 22): {@link applyBatch} when `rules` is undefined
 */
export function applyBatchWithRules(
  state: RulesState,
  b: SequencedBatch,
  env: ApplyEnvironment,
  rules: BatchRules | undefined,
): Applied {
  if (!env.scope && !env.ahead) {
    if (b.serial !== state.serial + 1) {
      throw new TsuzuriError('outOfOrder', `the serial ${b.serial} after ${state.serial}`);
    }
  }
  return new BatchRun(state, b, env, rules).run();
}

/** The operations, and the records of an operation of many, applied between two parts */
export const RECORDS_OF_PART = 1024;

/**
 * Applies one batch, in the order of its serial, in parts: a task that takes them as long as it has
 * time for them lets the page go on between them. What it writes is put in the state in the last
 * parts: the state holds a part of it between them, and the serial of the batch only after them,
 * and nothing else may write the state before the end
 */
export function* applyBatchInParts(
  state: RulesState,
  b: SequencedBatch,
  env: ApplyEnvironment,
): Generator<void, Applied, void> {
  if (b.serial !== state.serial + 1) {
    throw new TsuzuriError('outOfOrder', `the serial ${b.serial} after ${state.serial}`);
  }
  return yield* new BatchRun(state, b, env, undefined).parts();
}

/** What a generator gives once it is run to its end */
function ended<T>(parts: Generator<void, T, void>): T {
  for (;;) {
    const part = parts.next();
    if (part.done) return part.value;
  }
}

class BatchRun {
  readonly #me: Revision;
  /** The records and blocks the batch writes, over the state, put in it once the batch is applied */
  readonly state: OverlayRulesState;
  readonly #touched = new Set<string>();
  /** The rows of the blocks it attached, by runs (not in {@link #touched}) */
  readonly #rows: RecordRun[] = [];
  /** What the batch wrote of each record of {@link #touched} it wrote target by target */
  readonly #written = new Map<string, ReadonlySet<string>>();
  /** The records the batch changed otherwise than target by target */
  readonly #whole = new Set<string>();
  /** One set for each target the batch wrote: many records share it */
  readonly #targets = new Map<string, ReadonlySet<string>>();
  readonly #blocks = new Set<string>();
  /** The rows of the blocks the batch attached, by the names of the blocks */
  readonly #blockRows = new Map<string, BlockRows>();
  /** The shapes the batch copied to change them */
  readonly #ownShapes = new WeakSet<Shape>();
  /** The tables of texts the batch made or copied to change them */
  readonly #ownTexts = new WeakSet<TextTable>();

  /** What the rules of an extension decide of the batch (undefined: none) */
  readonly #rules: BatchRules | undefined;
  /** What an operation of an extension gave up ({@link OperationContext.giveUp}) */
  #gaveUp: Applied['gaveUp'];

  constructor(
    readonly target: RulesState,
    readonly b: SequencedBatch,
    readonly env: ApplyEnvironment,
    rules: BatchRules | undefined,
  ) {
    this.#rules = rules;
    // A batch applied ahead of its serial (after the serial of the state) is last written by a
    // write of no serial yet: what it shows does not follow the batches that come before it
    // meanwhile. A batch with its serial applied again over the state ahead keeps its serial
    const waits = env.ahead === true && b.serial > target.serial;
    this.#me = {
      serial: waits ? WAITING_SERIAL : b.serial,
      writer: b.writer,
      batchNumber: b.batchNumber,
    };
    // The rules of an extension may read which rows of the blocks are apart from what their block
    // made of them
    this.state = new OverlayRulesState(target, { rowsApart: rules !== undefined });
  }

  run(): Applied {
    return ended(this.parts());
  }

  /** Applies the batch; what it gives way at is {@link applyBatchInParts} */
  *parts(): Generator<void, Applied, void> {
    const results: OperationResult[] = [];
    // The writer, the batch number, the seen serial and the previous writers are read for their
    // form only
    if (
      !isWriterId(this.b.writer) ||
      this.b.writer === FIXED_WRITER ||
      !isNat(this.b.batchNumber) ||
      this.b.batchNumber < 1 ||
      !isNat(this.b.seen) ||
      !previousWritersWellFormed(this.b)
    ) {
      return this.#finish({ reason: 'invalid', operation: -1 }, []);
    }
    const reason = this.#rules?.skipsWhole?.();
    if (reason !== undefined) return this.#finish({ reason, operation: -1 }, []);
    for (let i = 0; i < this.b.operations.length; i++) {
      const op = this.b.operations[i];
      if (i % RECORDS_OF_PART === RECORDS_OF_PART - 1) yield;
      let result: OperationResult;
      try {
        result = this.#isPlainSetMany(op)
          ? yield* this.#setManyParts(op as SetManyOperation, i)
          : this.#op(op, i);
      } catch (e) {
        if (e instanceof Alone) {
          result = takesLost(op) ? { status: e.status, lost: [] } : { status: e.status };
        } else if (e instanceof OnGivenUp) {
          const status = statusOnGivenUp(op.type);
          result = takesLost(op) ? { status, lost: [] } : { status };
        } else if (!(e instanceof Skip)) {
          throw e;
        } else if (this.#rules?.skipAlone) {
          // Applied again as an earlier applying of it decided, an operation that cannot be applied
          // now is skipped alone
          result = { status: e.reason };
        } else if (isConditional(op) && e.reason !== 'invalid' && e.reason !== 'unsupported') {
          // An operation with a condition (a restore) is skipped alone; a `restoreMany` that
          // stopped before its condition names no record it lost
          result = takesLost(op) ? { status: e.reason, lost: [] } : { status: e.reason };
        } else {
          // Nothing of the batch is put in the state
          return this.#finish({ reason: e.reason, operation: i }, []);
        }
      }
      results.push(result);
    }
    // The rows put whole, then the writes of many records (of those rows too), the records and the
    // blocks the batch wrote are put in the state: a record it wrote holds the writes of many
    for (const [rows, which] of this.state.heldAttachedRows()) {
      if (this.target.putAttachedRows) {
        this.target.putAttachedRows(rows, which);
        continue;
      }
      for (let i = 0; i < rows.block.count; i++) {
        if (((which[i >> 3] as number) & (1 << (i & 7))) !== 0) {
          this.target.putRecord(rows.getId(i), rows.getRecord(i));
        }
      }
    }
    if (this.target instanceof OverlayRulesState) {
      for (const many of this.state.heldMany()) this.target.putMany(many);
    }
    let put = 0;
    for (const [id, r] of this.state.heldRecords()) {
      this.target.putRecord(id, r ?? undefined);
      if (++put % RECORDS_OF_PART === 0) yield;
    }
    for (const [name, b] of this.state.heldBlocks()) this.target.putBlock(name, b ?? undefined);
    if (this.#gaveUp) {
      takeRecordsOf(this.target, this.#gaveUp.records);
      for (const name of this.#gaveUp.blocks) this.target.putBlock(name, undefined);
    }
    if (this.state.holdsGivenUp) this.target.givenUp = this.state.givenUp;
    return this.#finish(undefined, results);
  }

  #finish(skipped: Applied['skipped'], operations: OperationResult[]): Applied {
    // A batch moves the serial on even when it is skipped whole
    if (!this.#replaying) this.target.serial = this.b.serial;
    return {
      serial: this.b.serial,
      skipped,
      operations,
      touched: skipped ? new Set() : this.#touched,
      ...(!skipped && this.#rows.length > 0 && { rows: this.#rows }),
      ...(!skipped && this.#blocks.size === 0 && { written: this.#written }),
      blocks: skipped ? new Set() : this.#blocks,
      ...(!skipped && this.#gaveUp && { gaveUp: this.#gaveUp }),
    };
  }

  // === Helpers ===

  /** Whether the run applies a waiting batch again (no serial of its own) */
  get #replaying(): boolean {
    return this.env.scope !== undefined || this.env.ahead === true;
  }

  /** A target of a record to change: the batch's own copy of the record */
  #write(id: string, target: string): DocumentRecord {
    this.#touched.add(id);
    this.#note(id, target);
    return this.state.writable(id);
  }

  /** Notes what the batch wrote of a record */
  #note(id: string, target: string): void {
    if (this.#whole.has(id)) return;
    const had = this.#written.get(id);
    if (had?.has(target)) return;
    if (had) {
      this.#written.set(id, new Set([...had, target]));
      return;
    }
    let one = this.#targets.get(target);
    if (!one) {
      one = new Set([target]);
      this.#targets.set(target, one);
    }
    this.#written.set(id, one);
  }

  /** A record to change whole, with its shapes: the batch's own copy of them too */
  #writeShapes(id: string): DocumentRecord {
    this.#touched.add(id);
    this.#whole.add(id);
    this.#written.delete(id);
    const w = this.state.writable(id);
    for (const field of w.shapes.keys()) this.#ownShape(w, field);
    return w;
  }

  /** A shape of a record the batch changes, to change: the batch's own copy of it */
  #ownShape(w: DocumentRecord, field: string): Shape {
    const shape = w.shapes.get(field) as Shape;
    if (this.#ownShapes.has(shape)) return shape;
    if (ownsShape(w, shape)) {
      this.#ownShapes.add(shape);
      return shape;
    }
    const own = cloneShape(shape);
    w.shapes.set(field, own);
    this.#ownShapes.add(own);
    return own;
  }

  /** The value of a field of a record: a shape is read only of a field that merges as one */
  #valueOf(r: DocumentRecord, field: string): Value | undefined {
    if (mergeOf(this.env.schema, r.kind, field) !== 'shape') return r.fields.get(field);
    return valueOfField(r, field);
  }

  #put(id: string, record: DocumentRecord | undefined): void {
    this.#touched.add(id);
    this.#whole.add(id);
    this.#written.delete(id);
    this.state.putRecord(id, record);
  }

  #setBlock(name: string, b: BlockState | undefined): void {
    this.#blocks.add(name);
    this.state.putBlock(name, b);
  }

  /** The rows of a block, as changed by the batch (their liveness follows the block) */
  #touchRows(b: BlockState): void {
    for (let i = 0; i < b.count; i++) this.#touched.add(recordId(b.writer, b.first + i));
  }

  #server(kind: string, field: string): void {
    if (fieldSchemaOf(this.env.schema, kind, field).serverOnly && !isServerWriter(this.b.writer)) {
      throw new Skip('serverOnly');
    }
  }

  /**
   * What the record an operation names is, read without making a row of a block into a record:
   * the id is a string (`invalid`), the record exists (`missing`)
   */
  #head(id: unknown): RecordHead {
    if (!isStr(id)) throw new Skip('invalid');
    const h = this.state.getRecordHead(id);
    if (!h) throw new Skip('missing');
    return h;
  }

  /** Whether an id is that of a record whose values an extension gave up (the state holds none) */
  #isGivenUp(id: string): boolean {
    return this.state.givenUp?.ids.has(id) === true;
  }

  /**
   * The record an operation names: the id is a string (`invalid`), the record exists (`missing`), and
   * its values were not given up ({@link OnGivenUp})
   */
  #rec(id: unknown): DocumentRecord {
    if (!isStr(id)) throw new Skip('invalid');
    const r = this.state.getRecord(id);
    if (!r) throw this.#isGivenUp(id) ? new OnGivenUp() : new Skip('missing');
    return r;
  }

  /**
   * The status of a write of a record, of the liveness of the record before the write: `tombstoned`
   * when it is not live, or when what it writes is a tombstone or under one
   */
  #status(id: string, alsoHidden = false): OperationResult {
    return { status: alsoHidden || !isLive(this.state, id) ? 'tombstoned' : 'applied' };
  }

  /**
   * Checks a place for a record of a kind, in the order of the protocol, Appendix B: its form,
   * then the root or a parent that is there, and a parent that may hold the kind. A parent whose
   * values were given up is not live, and its kind is not known. Returns whether the parent is live
   */
  #checkPlace(kind: string, place: unknown): boolean {
    if (!isPlainObject(place)) throw new Skip('invalid');
    const p = place as Record<string, unknown>;
    if (!(p.parent === null || isStr(p.parent)) || !isStr(p.key) || !isOrderKey(p.key)) {
      throw new Skip('invalid');
    }
    if (p.parent === null) {
      if (!canPlace(this.env.schema, kind, null)) throw new Skip('parentKind');
      return true;
    }
    const parent = this.state.getRecord(p.parent);
    if (!parent) {
      if (this.#isGivenUp(p.parent)) return false;
      throw new Skip('parentMissing');
    }
    if (!canPlace(this.env.schema, kind, parent.kind)) throw new Skip('parentKind');
    return isLive(this.state, p.parent);
  }

  /** A move of a record under itself or under a record under it (`cycle`) */
  #checkCycle(parent: string | null, self: string): void {
    for (let cur: string | null = parent; cur !== null; ) {
      if (cur === self) throw new Skip('cycle');
      cur = this.state.getRecord(cur)?.place?.parent ?? null;
    }
  }

  /** Checks the condition of a restore against a last write */
  #hold(c: Condition, last: Revision): void {
    if (last.writer !== c.revision.writer || last.batchNumber !== c.revision.batchNumber)
      throw new Alone('conditionFailed');
  }

  /** Checks a value against its field, the points of a shape against its axes (`invalid`) */
  #value(kind: string, field: string, v: unknown): void {
    if (!isValue(v)) throw new Skip('invalid');
    const f = fieldSchemaOf(this.env.schema, kind, field);
    if (!isValidFieldValue(f, v)) throw new Skip('invalid');
    if (f.merge === 'shape' && v !== null) {
      const points = pointsOf(v, f.points ?? null);
      if (points === undefined) throw new Skip('invalid');
      if (!pointsFit(points, axesCount(f, v))) throw new Skip('invalid');
    }
    if (f.merge === 'max' && v !== null && !(typeof v === 'number' && Number.isFinite(v))) {
      throw new Skip('invalid');
    }
  }

  /** What the points written to a shape a record holds must be: the axes of its value now */
  #axesOf(r: DocumentRecord, field: string, shape: Shape): number | null {
    return axesCount(fieldSchemaOf(this.env.schema, r.kind, field), shape.rest);
  }

  /** The axes of a shape as its value holds them (undefined when the field or the value has none) */
  #axesValue(kind: string, field: string, rest: ValueObject | null): Value | undefined {
    return axesValueOf(fieldSchemaOf(this.env.schema, kind, field), rest);
  }

  /** A whole write of a shape, with the points the rules of an extension give */
  #pointsOfWhole(index: number, id: string, field: string, f: FieldSchema, v: Value): Value {
    const points = pointsOf(v, f.points ?? null) as Value;
    const rest = f.points === undefined ? null : (v as ValueObject);
    const rules = this.#rules as BatchRules;
    const given = (rules.points as NonNullable<BatchRules['points']>)(
      index,
      id,
      field,
      axesValueOf(f, rest),
      points,
    );
    if (!sameStructure(given, points)) {
      throw environment('the points given are not of the lists of the points written');
    }
    if (f.points === undefined) return given;
    return { ...(v as ValueObject), [f.points]: given };
  }

  /** Writes the value of a field of a record being made or written */
  #putField(
    r: DocumentRecord,
    field: string,
    v: Value | undefined,
    ids: { writer: string; batchNumber: number },
  ) {
    putFieldValue(this.env.schema, r, field, v, ids);
  }

  /** What an operation an extension adds did, as the rules take it */
  #outcome(o: OperationOutcome): OperationResult {
    if ('skip' in o) throw new Skip(o.skip);
    if ('alone' in o) throw new Alone(o.alone);
    return o;
  }

  /** What an operation an extension adds is given */
  #context(index: number): OperationContext {
    const { env } = this;
    return {
      state: this.state,
      batch: this.b,
      index,
      schema: env.schema,
      revision: this.#me,
      ahead: env.ahead === true,
      ...(env.scope && { scope: env.scope }),
      ...(this.#rules?.only && { only: this.#rules.only }),
      writeWhole: (id) => this.#writeShapes(id),
      giveUp: (givenUp, records, blocks) => {
        this.state.givenUp = givenUp;
        this.#gaveUp = { records, blocks };
      },
    };
  }

  // === Operations ===

  #op(op: Operation, index: number): OperationResult {
    if (op === null || typeof op !== 'object' || !isStr((op as { type?: unknown }).type)) {
      throw new Skip('invalid');
    }
    const name = (op as { type: string }).type;
    const added = OPERATIONS.has(name) ? undefined : this.#rules?.operations?.get(name);
    if (!OPERATIONS.has(name) && !added) throw new Skip('unsupported');
    const c = (op as { condition?: unknown }).condition;
    if (CONDITIONAL.has(name) ? !isCondition(c) : c !== undefined) throw new Skip('invalid');
    const rules = this.#rules;
    if (rules) {
      const only = rules.only;
      if (only && !added?.selects && !MANY.has(name)) {
        // Applied again to some records only: the rest of it is shown already
        const id = (op as { id?: unknown }).id;
        if (!isStr(id) || !hasId(only, id)) return { status: 'applied' };
      }
      if (added) {
        if (this.env.scope && !added.selects) {
          const id = (op as { id?: unknown }).id;
          if (isStr(id) && !this.env.scope.has(id)) return { status: 'applied' };
        }
        const settled = rules.settled?.(index, this.state);
        if (settled !== undefined) return { status: settled };
        return this.#outcome(added.apply(op as unknown as ValueObject, this.#context(index)));
      }
    }
    if (this.env.scope) {
      // Applying a waiting batch again to some records only: the rest of it is shown already
      if (BLOCK_OR_WHOLE.has(op.type)) return { status: 'applied' };
      // An operation of many records is applied to the records of its selection in the scope
      if (op.type === 'setMany') return this.#setMany(op, index);
      if (op.type === 'deleteMany') return this.#deleteMany(op);
      if (op.type === 'restoreMany') return this.#restoreMany(op);
      const id = (op as { id?: unknown }).id;
      if (isStr(id) && !this.env.scope.has(id)) return { status: 'applied' };
    }
    if (rules?.settled) {
      const settled = rules.settled(index, this.state);
      if (settled !== undefined) return { status: settled };
    }
    switch (op.type) {
      case 'create':
        return this.#create(op);
      case 'set':
        return this.#set(op, index);
      case 'place':
        return this.#place(op);
      case 'delete':
        return this.#delete(op);
      case 'restore':
        return this.#restore(op);
      case 'max':
        return this.#max(op);
      case 'attach':
        return this.#attach(op);
      case 'detach':
        return this.#detach(op);
      case 'vertexMove':
        return this.#vertexMove(op, index);
      case 'vertexInsert':
        return this.#insert(op, false, index);
      case 'partInsert':
        return this.#insert(op, true, index);
      case 'vertexDelete':
        return this.#elementDelete(op, false);
      case 'partDelete':
        return this.#elementDelete(op, true);
      case 'vertexRestore':
        return this.#elementRestore(op, false);
      case 'partRestore':
        return this.#elementRestore(op, true);
      case 'textInsert':
        return this.#textInsert(op);
      case 'textDelete':
        return this.#textDelete(op);
      case 'textRestore':
        return this.#textRestore(op);
      case 'setMany':
        return this.#setMany(op, index);
      case 'deleteMany':
        return this.#deleteMany(op);
      case 'restoreMany':
        return this.#restoreMany(op);
      case 'replace':
        return this.#replace(op.snapshot, index);
      case 'migrate':
        return this.#migrate(op);
      default:
        throw new Skip('unsupported');
    }
  }

  #create(op: CreateOperation): OperationResult {
    if (!isStr(op.id) || !isRecordId(op.id) || !isStr(op.kind)) throw new Skip('invalid');
    if (op.kind.length === 0 || op.kind.startsWith('$')) throw new Skip('invalid');
    if (!isServerWriter(this.b.writer) && parseRecordId(op.id)?.writer !== this.b.writer) {
      throw new Skip('invalid');
    }
    const fields = op.fields === undefined ? {} : op.fields;
    if (!isPlainObject(fields)) throw new Skip('invalid');
    for (const [k, v] of Object.entries(fields)) {
      if (!isFieldName(k)) throw new Skip('invalid');
      this.#value(op.kind, k, v);
    }
    if (this.state.getRecord(op.id) || this.#isGivenUp(op.id)) throw new Skip('exists');
    const placed = isPlacedKind(this.env.schema, op.kind);
    if (placed && op.place === undefined) throw new Skip('notPlaceable');
    if (!placed && op.place !== undefined) throw new Skip('notPlaceable');
    const parentLive = op.place === undefined ? true : this.#checkPlace(op.kind, op.place);
    for (const k of Object.keys(fields)) this.#server(op.kind, k);
    const r: DocumentRecord = {
      id: op.id,
      kind: op.kind,
      fields: new Map(),
      shapes: new Map(),
      place: op.place ? { parent: op.place.parent, key: op.place.key } : null,
      deleted: false,
      created: this.#me,
      base: null,
      writes: new Map(),
      block: null,
    };
    const ids = { writer: this.b.writer, batchNumber: this.b.batchNumber };
    for (const [k, v] of Object.entries(fields)) this.#putField(r, k, v, ids);
    this.#put(op.id, r);
    // Made under a parent that is not live, the record is made there and is not live
    return { status: parentLive ? 'applied' : 'tombstoned' };
  }

  /**
   * A write of one value to a field of every record of a selection, as a `set` of each (the
   * protocol, sections 7.6 and 8.13, Appendix B): the form of the selection and the field name
   * (`invalid`); then for each record in the order of the selection (the rows, then the ids), the
   * checks of `set`: the record (a block that is not there, and a row its block does not have, are
   * `missing`), the value against its field and the points of a shape against the axes of the
   * value (`invalid`), the field not given to servers (`serverOnly`). A record named twice is
   * checked and written once. Each record is then written as a `set` writes it: the same value is
   * `unchanged` for it, and a record that is not live keeps the value in its tombstone. The
   * operation is `applied` when it changed a record that is live, else `tombstoned` when it changed
   * one that is not, else `unchanged`. The records whose values were given up are passed over, and
   * it is `tombstoned` when it names no other
   */
  /** Whether an operation is a `setMany` applied whole (not again to some records only) */
  #isPlainSetMany(op: Operation): boolean {
    if (op === null || typeof op !== 'object' || op.type !== 'setMany') return false;
    return (
      (op as { condition?: unknown }).condition === undefined &&
      !this.env.scope &&
      this.#rules === undefined
    );
  }

  #setMany(op: SetManyOperation, index: number): OperationResult {
    return ended(this.#setManyParts(op, index));
  }

  *#setManyParts(op: SetManyOperation, index: number): Generator<void, OperationResult, void> {
    if (!isStr(op.field) || !isFieldName(op.field) || !isSelection(op.selection)) {
      throw new Skip('invalid');
    }
    const field = op.field;
    const has = Object.hasOwn(op, 'value');
    // Applied again to some records only: the rest of it is shown already
    const scope = this.env.scope;
    const only = this.#rules?.only;
    const seen = new Set<string>();
    const records: { id: string; kind: string }[] = [];
    const kinds = new Set<string>();
    /** The records passed over: their values were given up */
    let passed = 0;
    const check = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      if ((scope && !scope.has(id)) || (only && !hasId(only, id))) return;
      if (this.#isGivenUp(id)) {
        passed++;
        return;
      }
      const { kind } = this.#head(id);
      if (!kinds.has(kind)) {
        if (has) this.#value(kind, field, op.value);
        this.#server(kind, field);
        kinds.add(kind);
      }
      records.push({ id, kind });
    };
    for (const [name, list] of op.selection.rows ?? []) {
      for (const x of list) {
        const [first, count] = typeof x === 'number' ? [x, 1] : x;
        for (let i = first; i < first + count; i++) {
          check(this.#rowId(name, i));
          if (seen.size % RECORDS_OF_PART === 0) yield;
        }
      }
    }
    for (const id of op.selection.ids ?? []) {
      check(id);
      if (seen.size % RECORDS_OF_PART === 0) yield;
    }
    if (passed > 0 && records.length === 0) throw new OnGivenUp();
    const rules = this.#rules;
    if (rules?.afterChecks) {
      const status = rules.afterChecks(index);
      if (status !== undefined) return { status };
    }
    if (this.#keepMany(op, kinds, has)) return { status: 'applied' };
    let changed: 'none' | 'tombstoned' | 'applied' = 'none';
    let done = 0;
    for (const { id, kind } of records) {
      const status = this.#setOne(id, kind, field, has, op.value, index, changed === 'applied');
      if (status === 'applied') changed = 'applied';
      else if (status === 'tombstoned' && changed === 'none') changed = 'tombstoned';
      else if (status === 'unchanged') rules?.unchanged?.(index, id);
      if (++done % RECORDS_OF_PART === 0) yield;
    }
    return { status: changed === 'none' ? 'unchanged' : changed };
  }

  /**
   * Keeps a `setMany` of a batch applied ahead to apply to each record when it is read, in place
   * of a copy of each record over what a replica shows: whether it was kept. A whole write of a
   * shape makes new elements for each record, and a state that does not keep it writes each record.
   * What a batch applied ahead did of each record is read of it when it comes with its serial
   */
  #keepMany(op: SetManyOperation, kinds: ReadonlySet<string>, has: boolean): boolean {
    const { env, target } = this;
    if (this.#rules || !env.ahead || env.scope) return false;
    if (!(target instanceof OverlayRulesState)) return false;
    for (const kind of kinds) {
      if (fieldSchemaOf(env.schema, kind, op.field).merge === 'shape') return false;
    }
    const set = selectionSet(this.state, op.selection);
    if (set === 'missing') return false;
    this.state.putMany({
      set,
      field: op.field,
      has,
      value: op.value,
      write: this.#me,
      schema: env.schema,
    });
    return true;
  }

  /**
   * Writes the field of one record of an operation of many records, past its checks, as a `set`
   * writes it: its status
   *
   * @param applied - The operation is applied already: whether this record is live is not read
   */
  #setOne(
    id: string,
    kind: string,
    field: string,
    has: boolean,
    written: Value | undefined,
    index: number,
    applied: boolean,
  ): 'applied' | 'unchanged' | 'tombstoned' {
    let value = written as Value;
    const rules = this.#rules;
    if (rules) {
      // A write the rules of an extension take no effect of is not written, and counts as applied
      if (rules.writes && !rules.writes(index, id, field, this.state)) return 'applied';
      const f = fieldSchemaOf(this.env.schema, kind, field);
      if (rules.points && f.merge === 'shape' && has && value !== null) {
        value = this.#pointsOfWhole(index, id, field, f, value);
      }
    }
    const r = this.state.getRecord(id) as DocumentRecord;
    const current = this.#valueOf(r, field);
    const same = has ? current !== undefined && isSameValue(current, value) : current === undefined;
    if (same) return 'unchanged';
    const w = this.#write(id, field);
    this.#putField(w, field, has ? value : undefined, {
      writer: this.b.writer,
      batchNumber: this.b.batchNumber,
    });
    w.writes.set(field, this.#me);
    // Once a record that is live changed, the operation is applied
    return !applied && this.#status(id).status === 'tombstoned' ? 'tombstoned' : 'applied';
  }

  #set(op: SetOperation, index: number): OperationResult {
    if (!isStr(op.field) || !isFieldName(op.field)) throw new Skip('invalid');
    const has = Object.hasOwn(op, 'value');
    const r = this.#rec(op.id);
    if (has) this.#value(r.kind, op.field, op.value);
    this.#server(r.kind, op.field);
    let value = op.value as Value;
    const rules = this.#rules;
    if (rules) {
      const status = rules.afterChecks?.(index);
      if (status !== undefined) return { status };
      // A write the rules of an extension take no effect of is not written, and counts as applied
      if (rules.writes && !rules.writes(index, op.id, op.field, this.state)) {
        return { status: 'applied' };
      }
      const f = fieldSchemaOf(this.env.schema, r.kind, op.field);
      if (rules.points && f.merge === 'shape' && has && value !== null) {
        value = this.#pointsOfWhole(index, op.id, op.field, f, value);
      }
    }
    const current = this.#valueOf(r, op.field);
    const same = has ? current !== undefined && isSameValue(current, value) : current === undefined;
    if (same) return { status: 'unchanged' };
    // A whole write of a shape makes new elements and keeps none of those before it as
    // tombstones: a write of an element the field had before that comes after is `missing` (the
    // protocol, section 8.8)
    const w = this.#write(op.id, op.field);
    this.#putField(w, op.field, has ? value : undefined, {
      writer: this.b.writer,
      batchNumber: this.b.batchNumber,
    });
    w.writes.set(op.field, this.#me);
    return this.#status(op.id);
  }

  /**
   * A move: the record; the kind is placed and the record has a place; the place; the record and
   * the parent are live, else the move is skipped alone (`notLive`), so that it never moves what
   * is not live nor puts a record where it is not; the same place; a cycle
   */
  #place(op: PlaceOperation): OperationResult {
    const r = this.#rec(op.id);
    if (!isPlacedKind(this.env.schema, r.kind) || !r.place) throw new Skip('notPlaceable');
    const parentLive = this.#checkPlace(r.kind, { parent: op.parent, key: op.key });
    if (!parentLive || !isLive(this.state, op.id)) throw new Alone('notLive');
    if (r.place.parent === op.parent && r.place.key === op.key) return { status: 'unchanged' };
    this.#checkCycle(op.parent, op.id);
    const w = this.#write(op.id, '$place');
    const from = w.place;
    w.place = { parent: op.parent, key: op.key };
    this.state.moved(op.id, from);
    w.writes.set('$place', this.#me);
    return { status: 'applied' };
  }

  /**
   * A delete: the record; a tombstone already changes nothing. A record that is not live only for
   * a container (under a tombstone, a row of a detached block) becomes a tombstone of its own,
   * kept so when the container comes back (`tombstoned`), unless an operation before in the batch
   * made one of its containers so: then it comes back with the container (`unchanged`)
   */
  #delete(op: DeleteOperation): OperationResult {
    const r = this.#rec(op.id);
    if (r.deleted) return { status: 'unchanged' };
    const live = isLive(this.state, r.id);
    if (!live && this.#notLiveByThisBatch(r.id)) return { status: 'unchanged' };
    // A delete does not meet the writes of the fields: it is applied
    const w = this.#write(op.id, '$deleted');
    w.deleted = true;
    w.writes.set('$deleted', this.#me);
    return { status: live ? 'applied' : 'tombstoned' };
  }

  /** Whether a write is one of this batch */
  #mine(w: Revision): boolean {
    return w.writer === this.b.writer && w.batchNumber === this.b.batchNumber;
  }

  /**
   * Whether an operation before in this batch made a record, or one of the records it is under,
   * a tombstone, or detached the block one of them is a row of
   */
  #notLiveByThisBatch(id: string): boolean {
    let guard = 0;
    for (let cur: string | null = id; cur !== null; ) {
      const r = this.state.getRecord(cur);
      if (!r) return false;
      if (r.deleted && this.#mine(revisionOf(r, '$deleted'))) return true;
      if (r.block !== null) {
        const b = this.state.getBlock(r.block);
        if (b && !b.attached && this.#mine(b.revision)) return true;
      }
      cur = r.place?.parent ?? null;
      if (++guard > 1_000_000) throw new TsuzuriError('invalidState', 'a cycle of places');
    }
    return false;
  }

  #restore(op: RestoreOperation): OperationResult {
    const r = this.#rec(op.id);
    if (!r.deleted) return { status: 'unchanged' };
    this.#hold(op.condition, revisionOf(r, '$deleted'));
    const w = this.#write(op.id, '$deleted');
    w.deleted = false;
    w.writes.set('$deleted', this.#me);
    return { status: 'applied' };
  }

  /**
   * The records of the selection of an operation of many records, each once, in the order of the
   * selection (the rows, then the ids): the form of the selection (`invalid`), then a block that
   * is not there and a row its block does not have are `missing`, and each record `check` is given
   * is the record (`invalid`, `missing`), unless its values were given up. Those out of the records
   * the batch is applied again to are left out
   */
  #manyRecords(selection: unknown, check: (id: string) => void): string[] {
    if (!isSelection(selection)) throw new Skip('invalid');
    const scope = this.env.scope;
    const only = this.#rules?.only;
    const seen = new Set<string>();
    const records: string[] = [];
    const add = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      if (!this.#isGivenUp(id)) check(id);
      if ((scope && !scope.has(id)) || (only && !hasId(only, id))) return;
      records.push(id);
    };
    for (const [name, list] of selection.rows ?? []) {
      for (const x of list) {
        const [first, count] = typeof x === 'number' ? [x, 1] : x;
        for (let i = first; i < first + count; i++) add(this.#rowId(name, i));
      }
    }
    for (const id of selection.ids ?? []) add(id);
    return records;
  }

  /**
   * The id of a row a selection names by its number in an attach: a block that is not there, and a
   * row its block does not have, are `missing`, but for a row whose values were given up with its
   * attach
   */
  #rowId(name: string, i: number): string {
    const b = this.state.getBlock(name);
    const run = b ? undefined : rowRunOf(this.state, name, i, 1);
    if (run) return recordId(run.writer, run.first);
    if (!b || i >= b.count) throw new Skip('missing');
    return recordId(b.writer, b.first + i);
  }

  /**
   * A delete of every record of a selection, as a `delete` of each (the protocol, sections 7.6
   * and 8.13, Appendix B): the form of the selection (`invalid`), then for each record in the
   * order of the selection, once for a record named twice, the checks of `delete`. The records
   * are then deleted one after another in that order, those before a record being for it as
   * operations before it in the batch. It is `applied` when it made a live record a tombstone,
   * else `tombstoned` when it made only records that were not live tombstones of their own, else
   * `unchanged`
   */
  #deleteMany(op: DeleteManyOperation): OperationResult {
    const records = this.#manyRecords(op.selection, (id) => this.#rec(id));
    let changed: 'none' | 'tombstoned' | 'applied' = 'none';
    for (const id of records) {
      if (this.#isGivenUp(id)) continue;
      const { status } = this.#delete({ type: 'delete', id });
      if (status === 'applied') changed = 'applied';
      else if (status === 'tombstoned' && changed === 'none') changed = 'tombstoned';
    }
    return { status: changed === 'none' ? 'unchanged' : changed };
  }

  /**
   * A restore of every record of a selection with the condition of the operation (the protocol,
   * sections 7.6 and 8.13, Appendix B): its condition and the form of the selection (`invalid`),
   * then for each record in the order of the selection, once for a record named twice, whether it
   * is there (else the operation is skipped alone, `missing`, and brings back none). It brings
   * back each record that is a tombstone whose revision is the delete its condition names; a
   * record that is not a tombstone is `unchanged` for it. It is `applied` when it brought back one
   * record at least, and names in `lost` the tombstones whose condition did not hold; when it
   * brings back none, it is `conditionFailed` when the condition did not hold for a record, else
   * `unchanged`. A record whose values were given up is a tombstone whose condition does not hold
   */
  #restoreMany(op: RestoreManyOperation): OperationResult {
    const records = this.#manyRecords(op.selection, (id) => this.#rec(id));
    const lost: string[] = [];
    let brought = false;
    for (const id of records) {
      const r = this.state.getRecord(id);
      if (!r) {
        lost.push(id);
        continue;
      }
      if (!r.deleted) continue;
      const last = revisionOf(r, '$deleted');
      if (last.writer !== op.condition.revision.writer) {
        lost.push(id);
        continue;
      }
      if (last.batchNumber !== op.condition.revision.batchNumber) {
        lost.push(id);
        continue;
      }
      const w = this.#write(id, '$deleted');
      w.deleted = false;
      w.writes.set('$deleted', this.#me);
      brought = true;
    }
    if (brought) return { status: 'applied', lost };
    return { status: lost.length > 0 ? 'conditionFailed' : 'unchanged', lost };
  }

  #max(op: MaxOperation): OperationResult {
    if (!isStr(op.field) || !isFieldName(op.field)) throw new Skip('invalid');
    if (typeof op.value !== 'number' || !Number.isFinite(op.value)) throw new Skip('invalid');
    const r = this.#rec(op.id);
    const merge = mergeOf(this.env.schema, r.kind, op.field);
    if (merge === 'shape') throw new Skip('invalid');
    this.#value(r.kind, op.field, op.value);
    this.#server(r.kind, op.field);
    const current = r.fields.get(op.field);
    if (current !== undefined && current !== null && typeof current !== 'number') {
      throw new Skip('invalid');
    }
    if (typeof current === 'number' && current >= op.value) return { status: 'unchanged' };
    const w = this.#write(op.id, op.field);
    w.fields.set(op.field, op.value);
    w.writes.set(op.field, this.#me);
    return this.#status(op.id);
  }

  #attach(op: AttachOperation): OperationResult {
    if (
      !isStr(op.block) ||
      op.block.length === 0 ||
      !isStr(op.kind) ||
      op.kind.length === 0 ||
      op.kind.startsWith('$') ||
      !isStr(op.writer) ||
      !isWriterId(op.writer) ||
      !isNat(op.first) ||
      !isNat(op.count) ||
      op.count < 1 ||
      !Number.isSafeInteger(op.first + op.count) ||
      (op.row !== undefined && !isNat(op.row)) ||
      !Number.isSafeInteger((op.row ?? 0) + op.count)
    ) {
      throw new Skip('invalid');
    }
    if (!isPlacedKind(this.env.schema, op.kind)) throw new Skip('notPlaceable');
    // The attach is named by the id of its first record (the protocol, section 7.2)
    const name = attachName(op);
    const old = this.state.getBlock(name);
    if (!old && this.#isGivenUp(name)) throw new Alone('notLive');
    if (old) {
      // A name attached before: attached now, or a redo with the same members, which makes no id
      // and so may be written by any writer
      if (old.attached) throw new Skip('exists');
      if (
        old.block !== op.block ||
        old.kind !== op.kind ||
        old.writer !== op.writer ||
        old.first !== op.first ||
        old.count !== op.count ||
        old.row !== (op.row ?? 0) ||
        old.parent !== op.parent ||
        old.key !== op.key
      ) {
        throw new Skip('invalid');
      }
    } else {
      // A new name: ids of the writer of the batch (any for a writer of a server), from 1
      if (op.writer !== this.b.writer && !isServerWriter(this.b.writer)) {
        throw new Skip('invalid');
      }
      if (op.first < 1) throw new Skip('invalid');
      if (attachOver(this.state, op.writer, op.first, op.count)) throw new Skip('exists');
      if (this.state.givenUp?.ids.overlaps(op.writer, op.first, op.count)) throw new Skip('exists');
      // The records are asked for one by one only when the state does not tell there is none
      if (
        mayHoldRecords(this.state, op.writer, op.first, op.count) &&
        rowIdsOf(op.writer, op.first, op.count).some((id) => this.state.getRecord(id) !== undefined)
      ) {
        throw new Skip('exists');
      }
    }
    // An attach puts its rows under a parent that is live, else it is skipped alone
    if (!this.#checkPlace(op.kind, { parent: op.parent, key: op.key })) {
      throw new Alone('notLive');
    }
    if (old) {
      // Attached again (a redo): its rows are live again with their values as they are now,
      // the writes of other writers included; a row a writer deleted stays deleted
      const next = cloneBlock(old);
      next.attached = true;
      next.revision = this.#me;
      this.#setBlock(name, next);
      this.#touchRows(next);
      return { status: 'applied' };
    }
    // The attach decides the ids, the kind, the place and the number of the records, whatever
    // the block holds (the protocol, section 7.2): the block gives the values of its rows only
    this.#putRows(op, this.#rowsOf(op.block));
    return { status: 'applied' };
  }

  /** The rows of a block, asked of the source once: many attaches of a batch may take its rows */
  #rowsOf(block: string): BlockRows {
    let rows = this.#blockRows.get(block);
    if (!rows) {
      rows = this.env.blocks?.getRows(block);
      if (!rows) throw environment(`the block ${block} cannot be read`);
      this.#blockRows.set(block, rows);
    }
    return rows;
  }

  /**
   * Puts the rows of an attach made for the first time, and the attach as attached
   */
  #putRows(op: AttachOperation, rows: BlockRows): void {
    const block: BlockState = {
      name: attachName(op),
      block: op.block,
      kind: op.kind,
      writer: op.writer,
      first: op.first,
      count: op.count,
      row: op.row ?? 0,
      parent: op.parent,
      key: op.key,
      attached: true,
      revision: this.#me,
    };
    // Every row: by its run, no id made
    const which = new Uint8Array((op.count + 7) >> 3).fill(0xff);
    this.#rows.push({ writer: op.writer, first: op.first, count: op.count });
    this.state.putAttachedRows(new AttachedRows(this.env.schema, block, rows), which);
    this.#setBlock(block.name, block);
  }

  #detach(op: DetachOperation): OperationResult {
    // The name of an attach is a record id of a writer, never an opaque id
    if (!isStr(op.attach) || !parseRecordId(op.attach)) throw new Skip('invalid');
    const b = this.state.getBlock(op.attach);
    if (!b && this.#isGivenUp(op.attach)) return { status: 'unchanged' };
    if (!b) throw new Skip('missing');
    if (!b.attached) return { status: 'unchanged' };
    // Every row stays a record with what any writer wrote in it, and is no longer live
    const next = cloneBlock(b);
    next.attached = false;
    next.revision = this.#me;
    this.#setBlock(op.attach, next);
    this.#touchRows(next);
    return { status: 'applied' };
  }

  // === Shapes ===

  /**
   * The shape of a shape field of a record, in the order of the protocol, Appendix B: the field
   * name, the record, the field merges as a shape, the field is not given to servers, then the
   * field holds a shape (else the operation is `missing`, alone)
   */
  #shape(op: { id: unknown; field: unknown }): { r: DocumentRecord; shape: Shape } {
    if (!isStr(op.field) || !isFieldName(op.field)) throw new Skip('invalid');
    const r = this.#rec(op.id);
    if (mergeOf(this.env.schema, r.kind, op.field) !== 'shape') throw new Skip('invalid');
    this.#server(r.kind, op.field);
    const shape = r.shapes.get(op.field);
    if (!shape) throw new Alone('missing');
    return { r, shape };
  }

  /**
   * An element of a shape, which must be there (it may be a tombstone). One that is not there (a
   * whole write may have taken it away) skips its operation alone (`missing`)
   */
  #element(shape: Shape, el: unknown): ShapeElement {
    if (!isStr(el)) throw new Skip('invalid');
    const n = shape.index.get(el);
    if (!n) throw new Alone('missing');
    return n;
  }

  /** The element of the same id in the record about to be changed */
  #mutable(
    id: string,
    field: string,
    el: string | null,
  ): { w: DocumentRecord; shape: Shape; n: ShapeElement } {
    const w = this.#write(id, field);
    const shape = this.#ownShape(w, field);
    const n = el === null ? shape.root : (shape.index.get(el) as ShapeElement);
    return { w, shape, n };
  }

  #vertexMove(op: VertexMoveOperation, index: number): OperationResult {
    if (!isPoint(op.at as Value)) throw new Skip('invalid');
    const { r, shape } = this.#shape(op);
    const n = this.#element(shape, op.element);
    if (!n.point) throw new Skip('invalid');
    if (!pointFits(op.at, this.#axesOf(r, op.field, shape))) throw new Skip('invalid');
    let at: readonly (number | null)[] = op.at;
    const rules = this.#rules;
    if (rules) {
      const status = rules.afterChecks?.(index);
      if (status !== undefined) return { status };
      if (rules.points) {
        const axes = this.#axesValue(r.kind, op.field, shape.rest);
        const moved = rules.points(index, op.id, op.field, axes, op.at as Value);
        if (!sameStructure(moved, op.at as Value)) {
          throw environment('the point given is not of the numbers of the point written');
        }
        at = moved as readonly (number | null)[];
      }
    }
    const same = n.point.length === at.length && n.point.every((x, i) => Object.is(x, at[i]));
    if (same) return { status: 'unchanged' };
    // A move of a vertex that is a tombstone, or under one, is kept in it
    const hidden = deletedAncestor(n) !== null;
    const m = this.#mutable(op.id, op.field, op.element);
    m.n.point = [...at];
    m.n.revision = this.#me;
    return this.#status(op.id, hidden);
  }

  #insert(
    op: VertexInsertOperation | PartInsertOperation,
    part: boolean,
    index: number,
  ): OperationResult {
    let value = part ? (op as PartInsertOperation).value : (op as VertexInsertOperation).at;
    if (part ? !isPointList(value as Value) : !isPoint(value as Value)) throw new Skip('invalid');
    if (
      (op.in !== undefined && !isStr(op.in)) ||
      (op.after !== undefined && !isStr(op.after)) ||
      (op.before !== undefined && !isStr(op.before)) ||
      (op.after !== undefined && op.before !== undefined)
    ) {
      throw new Skip('invalid');
    }
    const id = isStr(op.element) ? parseElementId(op.element) : null;
    // The new elements take the numbers from the one named, none over 2^53 - 1 (section 3.3)
    const count = elementCount(value as Value);
    if (
      !id ||
      id.writer !== this.b.writer ||
      id.batchNumber !== this.b.batchNumber ||
      id.index > Number.MAX_SAFE_INTEGER - count + 1
    )
      throw new Skip('invalid');
    const { r, shape } = this.#shape(op);
    // What the insert names is looked up first: an element the field does not have (a whole
    // write may have taken it away) skips the operation alone, before any other check of it
    const inList = op.in === undefined ? undefined : this.#element(shape, op.in);
    const named = op.after ?? op.before;
    const next = named === undefined ? undefined : this.#element(shape, named);
    if (inList === undefined && next === undefined && !rootHoldsNoElement(shape)) {
      // An insert at the root that names no element is applied only when the root holds none:
      // its writer saw an empty shape, which a whole write since has filled
      throw new Alone('missing');
    }
    const list = inList ?? shape.root;
    if (!list.children) throw new Skip('invalid');
    let at = 0;
    if (next !== undefined) {
      if (next.parent !== list) throw new Skip('invalid');
      at = list.children.indexOf(next) + (op.after !== undefined ? 1 : 0);
    }
    // The elements of a list are all points or all lists
    const sibling = list.children[0];
    if (sibling && (sibling.point !== null) === part) throw new Skip('invalid');
    // The value of the field nests no deeper than one written whole may, whatever is deleted
    let above = shape.key === null ? 0 : 1;
    for (let p: ShapeElement | null = list; p !== null; p = p.parent) above += 1;
    if (!nestsWithin(value as Value, MAX_FIELD_DEPTH - above)) throw new Skip('invalid');
    if (!pointsFit(value as Value, this.#axesOf(r, op.field, shape))) throw new Skip('invalid');
    for (let k = 0; k < count; k++) {
      if (shape.index.has(elementId(id.writer, id.batchNumber, id.index + k)))
        throw new Skip('exists');
    }
    const rules = this.#rules;
    if (rules) {
      const status = rules.afterChecks?.(index);
      if (status !== undefined) return { status };
      if (rules.points) {
        const axes = this.#axesValue(r.kind, op.field, shape.rest);
        const given = rules.points(index, op.id, op.field, axes, value as Value);
        if (!sameStructure(given, value as Value)) {
          throw environment('the points given are not of the lists of the points written');
        }
        value = given as typeof value;
      }
    }
    // An element added in a list that is a tombstone, or under one, is kept in it
    const hidden = deletedAncestor(list) !== null;
    const m = this.#mutable(op.id, op.field, op.in ?? null);
    const built = buildElements(
      value as Value,
      m.n,
      (k) => elementId(id.writer, id.batchNumber, k),
      id.index,
      this.#me,
      m.shape.index,
    );
    (m.n.children as ShapeElement[]).splice(at, 0, built.node);
    return this.#status(op.id, hidden);
  }

  /**
   * A delete of a vertex or a part: a tombstone already changes nothing. One that is not live only
   * for a container (a part above it that is a tombstone, a record that is not live) becomes a
   * tombstone of its own (`tombstoned`), unless an operation before in the batch made one of its
   * containers so (`unchanged`), as a record does
   */
  #elementDelete(op: VertexDeleteOperation | PartDeleteOperation, part: boolean): OperationResult {
    const { r, shape } = this.#shape(op);
    const n = this.#element(shape, op.element);
    if (n.parent === null || (n.point !== null) === part) throw new Skip('invalid');
    if (n.deleted) return { status: 'unchanged' };
    const under = deletedAncestor(n) !== null;
    const live = isLive(this.state, op.id);
    if (under || !live) {
      for (let p: ShapeElement | null = n.parent; p !== null; p = p.parent) {
        if (p.deleted && this.#mine(elementLast(r, op.field, p))) return { status: 'unchanged' };
      }
      if (!live && this.#notLiveByThisBatch(op.id)) return { status: 'unchanged' };
    }
    const m = this.#mutable(op.id, op.field, op.element);
    m.n.deleted = true;
    m.n.revision = this.#me;
    return { status: under || !live ? 'tombstoned' : 'applied' };
  }

  #elementRestore(
    op: VertexRestoreOperation | PartRestoreOperation,
    part: boolean,
  ): OperationResult {
    const { r, shape } = this.#shape(op);
    const n = this.#element(shape, op.element);
    if (n.parent === null || (n.point !== null) === part) throw new Skip('invalid');
    if (!n.deleted) return { status: 'unchanged' };
    // It does not look at the parts the element is in, nor at the record
    this.#hold(op.condition, elementLast(r, op.field, n));
    const m = this.#mutable(op.id, op.field, op.element);
    m.n.deleted = false;
    m.n.revision = this.#me;
    return { status: 'applied' };
  }

  // === Texts ===

  /**
   * The text field an operation names (the protocol, Appendix B): the field name (`invalid`), the
   * record, the field merges as text and its value is a string or absent (`invalid`), the field is
   * not given to servers (`serverOnly`)
   */
  #text(op: { id: unknown; field: unknown }): { r: DocumentRecord; table: TextTable } {
    if (!isStr(op.field) || !isFieldName(op.field)) throw new Skip('invalid');
    const r = this.#rec(op.id);
    if (mergeOf(this.env.schema, r.kind, op.field) !== 'text') throw new Skip('invalid');
    const v = r.fields.get(op.field);
    if (v !== undefined && !isStr(v)) throw new Skip('invalid');
    this.#server(r.kind, op.field);
    return { r, table: textTableOf(this.state, r, op.field) };
  }

  /**
   * A character of a text, which must be there (it may be a tombstone). One that is not there (a
   * whole write may have taken it away) skips its operation alone (`missing`)
   */
  #character(t: TextTable, id: string): TextCharacter {
    const c = t.index.get(id);
    if (!c) throw new Alone('missing');
    return c;
  }

  /** The table of a text field of the record about to be changed: the batch's own copy of it */
  #ownText(id: string, field: string, table: TextTable): { w: DocumentRecord; t: TextTable } {
    const w = this.#write(id, field);
    const had = w.texts?.get(field);
    if (had && this.#ownTexts.has(had)) return { w, t: had };
    // A table the field had not yet is the one made of its string, with the ids of its whole
    // write: no other record holds it
    const own = had ? cloneText(had) : table;
    const texts = new Map(w.texts ?? []);
    texts.set(field, own);
    w.texts = texts;
    this.#ownTexts.add(own);
    return { w, t: own };
  }

  /**
   * Adds characters (the protocol, section 8.12, Appendix B): the text is a non-empty string of
   * Unicode, `after` and `before` are not both there, the id of the writer and batch, the numbers
   * of the new characters at most 2^53 - 1 (`invalid`); the text; `after` or `before` as a character (`missing`, alone); the ids are free (`exists`);
   * live, else the characters are added in the tombstone (`tombstoned`)
   */
  #textInsert(op: TextInsertOperation): OperationResult {
    if (!isStr(op.text) || op.text.length === 0 || !isUnicode(op.text)) throw new Skip('invalid');
    if (
      (op.after !== undefined && !isStr(op.after)) ||
      (op.before !== undefined && !isStr(op.before)) ||
      (op.after !== undefined && op.before !== undefined)
    ) {
      throw new Skip('invalid');
    }
    const id = isStr(op.character) ? parseElementId(op.character) : null;
    // The new characters take the numbers from the one named, none over 2^53 - 1 (section 3.3)
    const texts = codePoints(op.text);
    if (
      !id ||
      id.writer !== this.b.writer ||
      id.batchNumber !== this.b.batchNumber ||
      id.index > Number.MAX_SAFE_INTEGER - texts.length + 1
    )
      throw new Skip('invalid');
    const { table } = this.#text(op);
    const named = op.after ?? op.before;
    if (named !== undefined) this.#character(table, named);
    for (let k = 0; k < texts.length; k++) {
      if (table.index.has(elementId(id.writer, id.batchNumber, id.index + k)))
        throw new Skip('exists');
    }
    const live = isLive(this.state, op.id);
    const { w, t } = this.#ownText(op.id, op.field, table);
    const added: TextCharacter[] = texts.map((text, k) => ({
      id: elementId(id.writer, id.batchNumber, id.index + k),
      text,
      deleted: false,
      created: this.#me,
      revision: null,
    }));
    insertCharacters(
      t,
      op.after !== undefined
        ? { after: op.after }
        : op.before !== undefined
          ? { before: op.before }
          : {},
      added,
    );
    w.fields.set(op.field, textValue(t));
    return { status: live ? 'applied' : 'tombstoned' };
  }

  /** The ids an operation of characters names: a list of character ids (`invalid`) */
  #characterIds(list: unknown): string[] {
    if (!Array.isArray(list)) throw new Skip('invalid');
    for (const c of list) if (!isStr(c) || !parseElementId(c)) throw new Skip('invalid');
    return list as string[];
  }

  /**
   * Deletes characters (the protocol, section 8.12, Appendix B): the form of the ids (`invalid`);
   * the text; each character (`missing`, alone); a character that is a tombstone already is
   * `unchanged`; on a record that is not live each other character becomes a tombstone
   * (`tombstoned`), or changes nothing (`unchanged`) when an operation before in the batch made its
   * record or a record above it a tombstone, or detached the block of one
   */
  #textDelete(op: TextDeleteOperation): OperationResult {
    const ids = this.#characterIds(op.characters);
    const { table } = this.#text(op);
    for (const c of ids) this.#character(table, c);
    const live = isLive(this.state, op.id);
    if (!live && this.#notLiveByThisBatch(op.id)) return { status: 'unchanged' };
    let changed = false;
    let own: { w: DocumentRecord; t: TextTable } | null = null;
    for (const c of ids) {
      if ((own?.t ?? table).index.get(c)?.deleted) continue;
      own ??= this.#ownText(op.id, op.field, table);
      const ch = own.t.index.get(c) as TextCharacter;
      ch.deleted = true;
      ch.revision = this.#me;
      changed = true;
    }
    if (!own) return { status: 'unchanged' };
    own.w.fields.set(op.field, textValue(own.t));
    return { status: changed && live ? 'applied' : 'tombstoned' };
  }

  /**
   * Brings back characters (the protocol, sections 8.4 and 8.12, Appendix B): it has a condition,
   * the form of the ids (`invalid`); the text; each character (`missing`, alone); then for each
   * character, it is a tombstone (else `unchanged` for it), and the condition: a character comes
   * back when it is a tombstone whose revision is the delete the condition names. It is `applied`
   * when it brings back one at least, and names in `lost` the tombstones whose condition did not
   * hold; when it brings back none, `conditionFailed` when the condition did not hold for a
   * character, else `unchanged`. A character named twice is brought back, or lost, once
   */
  #textRestore(op: TextRestoreOperation): OperationResult {
    const ids = this.#characterIds(op.characters);
    const { r, table } = this.#text(op);
    for (const c of ids) this.#character(table, c);
    const lost: string[] = [];
    const seen = new Set<string>();
    let own: { w: DocumentRecord; t: TextTable } | null = null;
    for (const c of ids) {
      if (seen.has(c)) continue;
      seen.add(c);
      const ch = (own?.t ?? table).index.get(c) as TextCharacter;
      if (!ch.deleted) continue;
      const last = ch.revision ?? ch.created ?? revisionOf(r, op.field);
      if (
        last.writer !== op.condition.revision.writer ||
        last.batchNumber !== op.condition.revision.batchNumber
      ) {
        lost.push(c);
        continue;
      }
      own ??= this.#ownText(op.id, op.field, table);
      const back = own.t.index.get(c) as TextCharacter;
      back.deleted = false;
      back.revision = this.#me;
    }
    if (!own) return { status: lost.length > 0 ? 'conditionFailed' : 'unchanged', lost };
    own.w.fields.set(op.field, textValue(own.t));
    return { status: 'applied', lost };
  }

  // === Replace ===

  #replace(name: unknown, index: number): OperationResult {
    if (!isStr(name)) throw new Skip('invalid');
    if (!isServerWriter(this.b.writer)) throw new Skip('invalid');
    const instead = this.#rules?.replace?.instead(index);
    if (instead) {
      // The rules of an extension give what the replace puts back
      for (const [id, r] of instead.records) this.#put(id, r);
      for (const [n, b] of instead.blocks) this.#setBlock(n, b);
      return { status: 'applied' };
    }
    const snap = this.env.snapshots?.getSnapshot(name);
    if (!snap) throw environment(`the snapshot ${name} cannot be read`);
    const next = loadSummary(snap, this.env.schema);
    // The fields merged by max keep the larger of the value now and the value of the snapshot
    for (const id of next.listRecordIds()) {
      const now = this.state.getRecord(id);
      const r = next.getRecord(id) as DocumentRecord;
      if (!now) continue;
      for (const [k, v] of now.fields) {
        if (mergeOf(this.env.schema, r.kind, k) !== 'max' || typeof v !== 'number') continue;
        const old = r.fields.get(k);
        if (typeof old !== 'number' || old < v) r.fields.set(k, v);
      }
    }
    // A record the snapshot does not hold (made after the version) becomes a tombstone with its
    // fields: it is not taken away, and a later write of it is kept in it
    for (const id of [...this.state.listRecordIds()]) {
      if (next.getRecord(id)) continue;
      const w = this.#writeShapes(id);
      w.deleted = true;
      this.#lastWrittenByReplace(w);
    }
    // A block the snapshot does not hold (attached after the version) becomes detached, as if a
    // detach took it back, with the replace its last write: its rows stay rows of it (section 8.9)
    for (const name of [...this.state.listBlockNames()]) {
      if (next.getBlock(name)) continue;
      const b = this.state.getBlock(name) as BlockState;
      const detached = cloneBlock(b);
      detached.attached = false;
      detached.revision = this.#me;
      this.#setBlock(name, detached);
      if (b.attached) this.#touchRows(detached);
    }
    for (const id of next.listRecordIds()) {
      const r = next.getRecord(id) as DocumentRecord;
      this.#lastWrittenByReplace(r);
      this.#put(id, r);
    }
    for (const name of next.listBlockNames()) {
      const b = next.getBlock(name) as BlockState;
      b.revision = this.#me;
      this.#setBlock(name, b);
    }
    this.#rules?.replace?.after(index, this.state);
    return { status: 'applied' };
  }

  // === Migrate ===

  /**
   * Puts the state of the snapshot in the place of the state (the protocol, section 7.4): its
   * records and blocks, each target with the last write the snapshot holds, so the `migrate` is
   * the last write of nothing. What the snapshot does not hold is no longer in the state
   */
  #migrate(op: MigrateOperation): OperationResult {
    if (!isStr(op.snapshot) || !isMigratedSchema(op.schema)) throw new Skip('invalid');
    if (!isServerWriter(this.b.writer)) throw new Skip('invalid');
    const snap = this.env.snapshots?.getSnapshot(op.snapshot);
    if (!snap) throw environment(`the snapshot ${op.snapshot} cannot be read`);
    const next = loadSummary(snap, this.env.schema);
    for (const id of [...this.state.listRecordIds()]) {
      if (!next.getRecord(id)) this.#put(id, undefined);
    }
    for (const name of [...this.state.listBlockNames()]) {
      if (!next.getBlock(name)) this.#setBlock(name, undefined);
    }
    for (const id of next.listRecordIds()) this.#put(id, next.getRecord(id) as DocumentRecord);
    for (const name of next.listBlockNames())
      this.#setBlock(name, next.getBlock(name) as BlockState);
    return { status: 'applied' };
  }

  /** Makes the replace the last write of every target of a record */
  #lastWrittenByReplace(r: DocumentRecord): void {
    lastWrittenByReplace(this.env.schema, r, this.#me);
  }
}

/**
 * Whether the previous writers of a batch are well formed: absent, or a non-empty list of writer
 * ids of clients, each once, not the writer of the batch
 */
function previousWritersWellFormed(b: SequencedBatch): boolean {
  const list = (b as { previousWriters?: unknown }).previousWriters;
  if (list === undefined) return true;
  if (!Array.isArray(list) || list.length === 0) return false;
  const seen = new Set<string>();
  for (const w of list) {
    if (!isWriterId(w) || isServerWriter(w) || w === FIXED_WRITER || w === b.writer) {
      return false;
    }
    if (seen.has(w)) return false;
    seen.add(w);
  }
  return true;
}

/** Whether the schema of a `migrate` is of its form: `{name, version}`, the version `MAJOR.MINOR` */
export function isMigratedSchema(v: unknown): v is MigrateOperation['schema'] {
  if (!isPlainObject(v as Value)) return false;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).length !== 2 || !isStr(o.name) || o.name.length === 0) return false;
  return isStr(o.version) && parseVersion(o.version) !== null;
}

/** Whether the result of an operation names what its condition lost: a `textRestore`, a `restoreMany` */
function takesLost(op: Operation): boolean {
  return (
    op !== null &&
    typeof op === 'object' &&
    (op.type === 'restoreMany' || op.type === 'textRestore')
  );
}

function isConditional(op: Operation): boolean {
  return (
    op !== null && typeof op === 'object' && (op as { condition?: unknown }).condition !== undefined
  );
}

/** Whether the root of a shape holds no element: a list without any, tombstones included */
/**
 * The ids of the characters of a text field written whole: those of the write that made it whole
 * (the protocol, section 3.3): the last write of the field, else, for a row of a block, the writer
 * of the block and the batch 0, else what made the record
 */
export function wholeTextIds(state: RulesState, r: DocumentRecord, field: string): TextIds {
  const w = r.writes.get(field);
  if (w) return w;
  if (r.block !== null) {
    const b = state.getBlock(r.block);
    if (b) return { writer: b.writer, batchNumber: 0 };
  }
  return r.created;
}

/**
 * The table of the characters of a text field of a record: the one it keeps, else one made of the
 * string it holds with the ids of its whole write (an absent field holds the empty string). Not to
 * be changed: the rules change a copy of it
 */
export function textTableOf(state: RulesState, r: DocumentRecord, field: string): TextTable {
  const kept = r.texts?.get(field);
  if (kept) return kept;
  const v = r.fields.get(field);
  return tableOfWhole(typeof v === 'string' ? v : '', wholeTextIds(state, r, field));
}

function rootHoldsNoElement(shape: Shape): boolean {
  return shape.root.children !== null && shape.root.children.length === 0;
}

/** The last write of an element (what made it, or the whole write of the field) */
export function elementLast(r: DocumentRecord, field: string, n: ShapeElement): Revision {
  return n.revision ?? n.created ?? revisionOf(r, field);
}
