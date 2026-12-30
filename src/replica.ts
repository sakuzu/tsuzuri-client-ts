// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A replica: what a writer holds of a document (the protocol, section 9)
 *
 * A replica holds two states:
 *
 * - The confirmed state: the batches applied in the order of their serials
 * - The shown state: the confirmed state with the writer's own batches that wait for their
 *   serials applied over it
 *
 * The shown state is an overlay of records over the confirmed one: a waiting batch is applied to
 * copies of the records it writes, and the other records are read through. When a batch with a
 * serial changes a record the overlay holds, only that record is made again: its copy is
 * dropped and the waiting batches are applied to it again. When it changes what the waiting
 * batches read besides (a container of a move, the rows of a waiting attach: `waiting-tree.ts`),
 * they are applied again whole. A waiting write of a field another writer wrote first still shows:
 * the own batch will have a later serial, and its write will stay (the protocol, section 9).
 */

import type { Value } from '@sakuzu/tabane';
import {
  type Applied,
  type ApplyEnvironment,
  applyBatch,
  applyBatchInParts,
  type BlockSource,
  isMigratedSchema,
  type OperationStatus,
  type SkipReason,
  type SnapshotSource,
  WAITING_SERIAL,
} from './apply.js';
import {
  type Batch,
  batchDigest,
  type Condition,
  type Operation,
  type SequencedBatch,
} from './batch.js';
import { splitByBytes } from './batch-bytes.js';
import { TsuzuriError } from './errors.js';
import type { GivenUp } from './given-up.js';
import {
  FIXED_WRITER,
  isServerWriter,
  isWriterId,
  parseElementId,
  parseRecordId,
  recordId,
  rowIdsOf,
} from './ids.js';
import type { RecordRun } from './record-sets.js';
import { batchKey, type IdMap, remapOperation, rowsOf } from './remap.js';
import { RunCover } from './run-table.js';
import { checkExtensions, extensionsOf, isSameMajor, mergeOf, type Schema } from './schema.js';
import { isSelection, selectionIds } from './selection.js';
import { checkSharedKinds, sharedAttachesOf } from './shared-rows.js';
import type { Snapshot } from './snapshot.js';
import {
  type BlockState,
  type DocumentRecord,
  MemoryRulesState,
  OverlayRulesState,
  RecordingState,
  type RulesState,
} from './store.js';
import { compareBytes } from './util.js';
import { attachNameOf, headIn, WaitingTree } from './waiting-tree.js';

/**
 * Whether two batches are made of the same values, as a batch and its copy with a serial are:
 * what the digest of a batch reads is then the same, and they need no digest to compare
 *
 * @param members - The members the extensions add to a batch, which the digest takes
 */
function sameParts(a: Batch, b: Batch, members: readonly string[]): boolean {
  const x = a as unknown as Readonly<Record<string, unknown>>;
  const y = b as unknown as Readonly<Record<string, unknown>>;
  return (
    a.writer === b.writer &&
    a.batchNumber === b.batchNumber &&
    a.seen === b.seen &&
    a.purpose === b.purpose &&
    a.operations === b.operations &&
    a.previousWriters === b.previousWriters &&
    members.every((m) => x[m] === y[m])
  );
}

/** The serial a waiting batch is applied with over the shown state */
export { WAITING_SERIAL };

/**
 * The shown state of a replica: copies of the records its waiting batches write, over the
 * confirmed state, which the other records are read through to
 */
export class ShownRulesState extends OverlayRulesState {}

/**
 * What a sequencer added to a batch when it took it, of the members an extension adds (the
 * protocol, sections 6.2 and 22), which the acceptance of the batch holds: by their names
 */
export type AcceptedStamps = Readonly<Record<string, Value>>;

/** A batch of the replica's writer that waits for its serial */
interface Waiting {
  readonly batch: Batch;
  /** Whether it was handed out to be sent, and not to be sent again since */
  sent: boolean;
  /** Whether it was handed out once: the sequencer may have it, though it is to be sent again */
  handedOut?: boolean;
  /** The serial the sequencer accepted it at, before the confirmed state reached it */
  accepted?: number;
  /** What the sequencer added to it, as its acceptance told */
  stamps?: AcceptedStamps;
  /** Whether the shown state skips it whole, since a batch of another writer or a refusal */
  skipped?: boolean;
  /** The records it writes */
  records: ReadonlySet<string>;
  /** Whether a selection of it named rows that were not there: its records are read again */
  unread?: boolean;
  /** The attaches it attaches or detaches, by their names */
  readonly blocks: ReadonlySet<string>;
}

/**
 * What the shown state may show otherwise because the waiting batches were applied again
 * ({@link ReceivedBatch.reshown}, {@link Replica.refuse}): the product draws it again
 */
export interface Reshown {
  /**
   * The records (those there are no longer among them). What is under each may show otherwise too,
   * and is not named here
   */
  readonly records: ReadonlySet<string>;
  /**
   * The rows of the attaches of the waiting batches, and of the batch that left them, by runs of
   * their ids: they may not be among the records
   */
  readonly rows: readonly RecordRun[];
}

/** What receiving a batch with its serial did */
export interface ReceivedBatch {
  /** What applying it did */
  readonly applied: Applied;
  /** Whether it was a batch of this replica's writer */
  readonly own: boolean;
  /** The batch as it was sent (for an own batch) */
  readonly batch: Batch;
  /**
   * An own batch: the records and the attaches it changed, as they were in the confirmed state
   * just before it (undefined for one that was not), from which the history takes the previous
   * values of its step (the protocol, section 10.1)
   */
  readonly previous?: {
    /** The records, by id (undefined for one that was not there) */
    readonly records: ReadonlyMap<string, DocumentRecord | undefined>;
    /** The attaches, by name (undefined for one that was not there) */
    readonly blocks: ReadonlyMap<string, BlockState | undefined>;
  };
  /**
   * What the shown state may show otherwise besides what `applied` names, because the waiting
   * batches were applied again (the protocol, section 9): a move that waits is no longer shown
   * once another writer deletes the container it goes to, for instance. For an own batch, the
   * records it wrote are in it, whatever became of them. Absent when nothing was applied again,
   * and in a replica with the rules of an extension
   */
  readonly reshown?: Reshown;
  /**
   * When the sequencer took the batch (the protocol, section 6.2), as the batch with its serial
   * held it (a batch of `batches`, an own one too). Absent for an own batch applied at its
   * acceptance: an acceptance does not hold it (section 11.4)
   */
  readonly acceptedAt?: number;
  /**
   * Who wrote the batch, as the sequencer knows them, and whether that was verified (the protocol,
   * section 6.2), as the batch with its serial held it. Absent as {@link acceptedAt} is
   */
  readonly user?: {
    /** The id of the user */
    readonly id: string;
    /** Whether the sequencer verified it */
    readonly verified: boolean;
  };
}

/**
 * A waiting batch that left the waiting ones because the confirmed state holds it already: the
 * replica opened from a snapshot that holds it. Nothing was applied
 */
export interface AlreadyConfirmedBatch {
  /** The batch as it was sent */
  readonly batch: Batch;
  /**
   * What the shown state may show otherwise, the batch being no longer applied over the confirmed
   * state: what others wrote after it, before the snapshot, shows now. Absent in a replica with the
   * rules of an extension, and when the batch left as the replica opened from the snapshot: every
   * record is drawn again then
   */
  readonly reshown?: Reshown;
}

/**
 * What an acceptance did ({@link Replica.accept}). Both are absent when the batch is kept as
 * accepted until the confirmed state reaches its serial, and when it does not wait
 */
export interface Acceptance {
  /** What receiving the batch did, when it was applied now */
  readonly received?: ReceivedBatch;
  /** The batch taken out of the waiting ones, when the confirmed state holds it already */
  readonly alreadyConfirmed?: AlreadyConfirmedBatch;
}

/** What a batch with its serial holds of who wrote it and when the sequencer took it */
function takenOf(b: SequencedBatch): Pick<ReceivedBatch, 'acceptedAt' | 'user'> {
  const o = b as unknown as Readonly<Record<string, unknown>>;
  const at = o.acceptedAt;
  const user = o.user as Readonly<Record<string, unknown>> | null | undefined;
  return {
    ...(typeof at === 'number' && Number.isFinite(at) && { acceptedAt: at }),
    ...(user !== null &&
      typeof user === 'object' &&
      !Array.isArray(user) &&
      typeof user.id === 'string' && { user: { id: user.id, verified: user.verified === true } }),
  };
}

/**
 * Why the sequencer refused a batch (the protocol, section 11.6): for good (`readOnly`,
 * `collision`, `unverifiable`, `writerInUse`, `invalid`, `rules`, and `limit` when it says so),
 * or to send again (`blockMissing`, `maintenance`, `busy`, `outOfOrder`, and `limit` when it
 * says so)
 */
export type RefusalReason =
  | 'readOnly'
  | 'collision'
  | 'writerInUse'
  | 'invalid'
  | 'rules'
  | 'limit'
  | 'blockMissing'
  | 'maintenance'
  | 'busy'
  | 'unverifiable'
  | 'outOfOrder';

/**
 * Why a batch of a writer was not saved (the protocol, section 17): a reason a batch is skipped
 * whole for, a reason the sequencer refused it for good, or `schema` for a batch that waited when
 * the sequencer closed the replica with `schema` (written for a major version of the schema the
 * document is not of)
 */
export type FailedBatchReason = SkipReason | RefusalReason | 'schema';

/**
 * A batch this replica's writer could not save: skipped whole (as it was, or as it would be made
 * again under a new writer id), or refused for good
 */
export interface FailedBatch {
  /** The batch */
  readonly batch: Batch;
  /** Why */
  readonly reason: FailedBatchReason;
  /**
   * Why the sequencer would have skipped the batch whole, for one it refused by its rules
   * (`rules`), as its refusal told (`skipped`, the protocol, section 11.4). Absent otherwise, and
   * when the refusal did not tell it
   */
  readonly skipReason?: SkipReason;
}

/**
 * Why a replica makes a new writer id ({@link Replica.changeWriter}): the sequencer refused the one
 * it had because another instance sent other batches under it (`collision`; the connection need not
 * wait for the refusal when it is sent such a batch), or because another connection holds it
 * (`writerInUse`)
 */
export type WriterChangeReason = 'collision' | 'writerInUse';

/** What making the waiting batches again under a new writer id did ({@link Replica.changeWriter}) */
export interface WriterChange {
  /** Why */
  readonly reason: WriterChangeReason;
  /** The writer id before */
  readonly previous: string;
  /** The writer id now */
  readonly writer: string;
  /** The waiting batches made again, in their order (to send) */
  readonly batches: readonly Batch[];
  /**
   * The number of each batch made again, by its number before. A batch kept as failed has none,
   * and leaves unused the number it would have taken
   */
  readonly renumbered: ReadonlyMap<number, number>;
  /**
   * The id of each record the waiting batches make (the rows of the new attaches included, and so
   * the names of the new attaches, the ids of their first rows), by its id before. The product
   * shows the records under their new ids. The ids a batch kept as failed would have made are in
   * it too: the batches after it name them so
   */
  readonly recordIds: ReadonlyMap<string, string>;
  /**
   * The runs of the ids of the rows of the new attaches, before (of the writer id before): the
   * elements of these rows, which have the ids of the writer of the attach and the batch 0, take
   * the writer id now in the operations that name them
   */
  readonly rowRuns: readonly {
    /** The number of the first */
    readonly first: number;
    /** How many */
    readonly count: number;
  }[];
  /**
   * The number of the last record of the new writer these ids took (0 for none): the next
   * record the product makes takes the number after it
   */
  readonly lastRecordNumber: number;
  /** The waiting batches that were not made again, kept as failed */
  readonly failed: readonly FailedBatch[];
}

/**
 * A mark of the batches a writer writes, which the product sets: while it is offline (`offline`),
 * and the batches that waited when the document was replaced (`replace`). The operations of a
 * marked batch that are skipped alone as `missing` or `notLive` are kept for the writer
 * ({@link Replica.unapplied}). The marks stay on the device
 */
export type WriteMark = 'offline' | 'replace' | keyof ExtensionMarks;

/**
 * The marks an extension adds to those of the batches a writer writes (the protocol, section 22),
 * as the keys of this interface: an extension adds one by declaring it in this interface of this
 * module (`declare module`). The protocol adds none
 */
// biome-ignore lint/suspicious/noEmptyInterface: the marks of extensions are declared into it
export interface ExtensionMarks {}

/**
 * The operations of a batch of this writer that were not applied, kept for the writer: one
 * skipped alone as `missing` or `notLive` when its batch was marked, or when it writes an element
 * a whole write of the writer that took no effect made. A batch skipped whole is kept as a
 * {@link FailedBatch}
 */
export interface UnappliedOperations {
  /** The batch as it was sent */
  readonly batch: Batch;
  /** The marks the batch was written with */
  readonly marks: readonly WriteMark[];
  /** The operations not applied, with their index in the batch and their status */
  readonly operations: readonly {
    /** Its index in the batch */
    readonly index: number;
    /** The operation */
    readonly operation: Operation;
    /** What became of it */
    readonly status: OperationStatus;
  }[];
}

/** The options of a replica */
export interface ReplicaOptions {
  /** The schema of the document */
  readonly schema: Schema;
  /** The writer id of this instance */
  readonly writer: string;
  /** The rows of the blocks the batches attach */
  readonly blocks?: BlockSource;
  /** The snapshots a replace or a migrate names */
  readonly snapshots?: SnapshotSource;
  /**
   * The confirmed state to start from: a state of the product's own, or a snapshot loaded
   * (`loadSummary`, `openSnapshot`). An empty document in memory when omitted
   */
  readonly confirmed?: RulesState;
  /** The number of the last batch of this writer (0 when omitted) */
  readonly lastBatchNumber?: number;
  /**
   * Whether the sequencer accepted a batch of this writer already (an instance opened again):
   * only such a writer id is named as a previous writer after {@link Replica.changeWriter}. False
   * when omitted
   */
  readonly hasAcceptedBatches?: boolean;
  /** The most bytes of the message of a batch ({@link Replica.batchBytes}); 0 when omitted */
  readonly batchBytes?: number;
}

/** The environment of each replica, to apply over its shown state */
const ENVIRONMENTS = new WeakMap<Replica, ApplyEnvironment>();

/**
 * How a replica applies batches when the rules of an extension decide of them (the protocol,
 * section 22): to its confirmed state, and over its shown state, where the batches that wait are
 * applied in their order as a session the rules keep. A replica of the protocol alone applies each
 * batch with the rules of the protocol
 */
export interface ReplicaRules {
  /** The shown state over a confirmed state (and a scratch state of the batches that wait) */
  shownOver(confirmed: RulesState): ShownRulesState;
  /** Applies a batch with its serial to the confirmed state */
  confirm(b: SequencedBatch): Applied;
  /** What a batch of this writer applied with its serial changed, as it was before it */
  previousOf(serial: number): ReceivedBatch['previous'] | undefined;
  /** Whether the session over a shown state holds the batches that wait, in their order */
  holds(shown: ShownRulesState, waiting: readonly Batch[]): boolean;
  /** Starts the session again over a shown state made empty: it holds no batch yet */
  start(shown: ShownRulesState): void;
  /** Applies a batch that waits over the shown state, after those the session holds */
  add(batch: Batch): Applied;
  /**
   * Takes the batch that waits at an index out of the session: it was applied with its serial
   * (what it did), or dropped (null). False when the session cannot follow: the batches that wait
   * are applied again whole
   */
  remove(index: number, applied: Applied | null): boolean;
  /**
   * Follows a batch of another writer applied to the confirmed state. False when the session
   * cannot follow: the batches that wait are applied again whole
   */
  follow(b: SequencedBatch, applied: Applied): boolean;
  /** Applies batches over a scratch state made empty, in their order: what each did */
  over(scratch: ShownRulesState, batches: readonly Batch[]): readonly Applied[];
  /** Told what a batch this writer made did over the shown state */
  made?(batch: Batch, applied: Applied): void;
  /**
   * Why no batch is applied with its serial now (undefined when they are): the error a batch
   * received meanwhile is refused with. A batch accepted at the next serial waits as accepted
   */
  heldBack?(): TsuzuriError | undefined;
  /**
   * What the extension keeps of what the writer sees now ({@link Replica.viewNow}), given back to
   * {@link ReplicaRules.members} when a batch is written from it. It holds waiting batches as they
   * are, and not by their numbers: {@link MembersOfWrite.latest} tells what became of them
   *
   * @param isLate - Whether the product does not show a record as the replica does yet
   */
  view?(isLate?: (id: string) => boolean): unknown;
  /** Members a batch written now gets, which its digest takes */
  members?(write: MembersOfWrite): Readonly<Record<string, Value>>;
  /**
   * The members of a waiting batch made again under a new writer id ({@link Replica.changeWriter}),
   * which name batches of its own by `batches` (by the keys of {@link batchKey}) and writers of
   * `writers` only: the new one and the previous writers the batch names. As they were when omitted
   */
  remapMembers?(
    members: Readonly<Record<string, Value>>,
    batches: IdMap['batches'],
    writers: readonly string[],
  ): Readonly<Record<string, Value>>;
  /** Whether an operation of a batch of this writer that is of a status is kept for the writer */
  keepsForWriter?(status: OperationStatus): boolean;
  /** An operation made again under a new writer id ({@link Replica.changeWriter}) */
  remap?(op: Operation, map: IdMap): Operation;
}

/** What a batch is written from, for the members an extension adds to it */
export interface MembersOfWrite {
  /** The operations of the batch, in their order */
  readonly operations: readonly Operation[];
  /**
   * What the extension kept of what the writer saw ({@link ReplicaRules.view}); undefined for a
   * batch written with a seen serial alone
   */
  readonly view: unknown;
  /** The writer ids the batch may name: the one of the replica, and the previous writers it names */
  readonly writers: readonly string[];
  /**
   * Whether the operations are to be split into batches ({@link Replica.split}): the members are to
   * take no fewer bytes than those of any batch of a part of the operations
   */
  readonly largest: boolean;
  /**
   * A batch the view holds as it is now, with the ids each change of the writer id since gave its
   * records ({@link Replica.changeWriter}), in their order; undefined when it could not be made again
   */
  latest(batch: Batch):
    | {
        /** The batch as it is now */
        readonly batch: Batch;
        /** The ids of each change of the writer id since, in the order of the changes */
        readonly maps: readonly IdMap[];
      }
    | undefined;
}

/**
 * What the writer of a replica sees at a moment ({@link Replica.viewNow}): a batch that ends what
 * began before (a drag) is written from what its writer saw when it began. Only
 * {@link Replica.viewNow} makes one: a replica refuses any other object
 */
export interface WriterView {
  /** The serial the writer saw: the confirmed serial of the replica then */
  readonly seen: number;
}

/** Gives a replica the rules of an extension ({@link useReplicaRules}) */
let giveRules: (replica: Replica, make: (confirmed: RulesState) => ReplicaRules) => boolean;

/** How many times a replica was reset, for the history */
export let resetsOf: (replica: Replica) => number;

/**
 * Whether a replica received a batch another instance wrote under the writer id it has: it is to
 * take a new one, as after a `collision` (the protocol, section 11.5)
 */
export let sharesWriter: (replica: Replica) => boolean;

/** Shows the batches that wait of a replica again whole ({@link showWaitingAgain}) */
let showAgain: (replica: Replica) => void;

/**
 * Gives a replica the rules of an extension, from now on: a replica that applied no batch takes
 * them, made over its confirmed state (and made again over each state it is reset to,
 * {@link Replica.reset}), and shows its waiting batches again with them
 *
 * @returns Whether the replica applies its batches with them from now on (false for a replica
 *   that applied a batch already)
 */
export function useReplicaRules(
  replica: Replica,
  make: (confirmed: RulesState) => ReplicaRules,
): boolean {
  return giveRules(replica, make);
}

/** Applies the waiting batches of a replica over its shown state again, whole */
export function showWaitingAgain(replica: Replica): void {
  showAgain(replica);
}

/**
 * The environment to apply operations of the writer of a replica over a state ahead of their
 * serial, as its shown state is (for its history)
 */
export function aheadEnvironment(replica: Replica): ApplyEnvironment {
  return { ...(ENVIRONMENTS.get(replica) as ApplyEnvironment), ahead: true };
}

/** What a writer holds of a document */
export class Replica {
  /** The schema of the document */
  readonly schema: Schema;
  /** The batches skipped whole or refused for good, kept for the writer (never dropped) */
  readonly failed: FailedBatch[] = [];
  readonly #waiting: Waiting[] = [];
  readonly #blocks?: BlockSource;
  readonly #snapshots?: SnapshotSource;
  #writer: string;
  /** The writer ids this instance had before, in the order it had them */
  #previousWriters: string[] = [];
  /** The writer ids of this instance the sequencer accepted a batch of */
  readonly #acceptedWriters = new Set<string>();
  /**
   * The names of the attaches the batches of this instance whose acceptance came named, since it
   * was made (the protocol, section 11.5): a new writer id keeps them
   */
  readonly #acceptedAttaches = new Set<string>();
  #confirmed: RulesState;
  #shown: ShownRulesState;
  #nextBatch: number;
  /** Whether another instance wrote a batch under the writer id of now ({@link sharesWriter}) */
  #sharesWriter = false;
  /** The numbers of the batches of the writer id of now dropped before they were sent */
  readonly #dropped = new Set<number>();
  /** What an extension kept of what the writer saw, by the views given ({@link viewNow}) */
  readonly #views = new WeakMap<WriterView, { readonly extension: unknown }>();
  /** The batches made again under another writer id: what each became (null when it could not be) */
  readonly #becameOf = new WeakMap<Batch, { readonly batch: Batch; readonly map: IdMap } | null>();
  /** How many times it was reset */
  #resets = 0;
  /** What the waiting batches read of the tree (null until it is asked for) */
  #tree: WaitingTree | null = null;
  /** The members the extensions of the schema add to a batch, which its digest takes */
  readonly #members: readonly string[];
  /** The marks the batches written now get */
  readonly #marks = new Set<WriteMark>();
  /** The marks of the batches that wait, by `writer/number` */
  readonly #batchMarks = new Map<string, WriteMark[]>();
  /** The batches of this writer whose whole writes took no effect, by `writer/number` */
  readonly #lostWholes = new Set<string>();
  /** The operations of the batches of this writer that were not applied, kept for the writer */
  readonly unapplied: UnappliedOperations[] = [];
  /**
   * The most bytes of the message of a batch the sequencer takes: `batchBytes` of the limits of
   * its welcome (the protocol, section 11.7), 0 for none. A connection sets it from each welcome.
   * The history makes a write over it as several batches joined into one step
   * ({@link Replica.split}); {@link Replica.write} makes one batch as it is given
   */
  batchBytes: number;

  /** A batch moved the document to a major version of the schema this replica is not of */
  #moved = false;
  /** The replica was closed with `schema` ({@link close}): it writes no more batches */
  #closed = false;
  /** How the rules of an extension apply batches (undefined: the rules of the protocol) */
  #rules: ReplicaRules | undefined;
  /** What makes the rules of an extension over a confirmed state */
  #makeRules: ((confirmed: RulesState) => ReplicaRules) | undefined;
  /** Whether a batch was applied to the confirmed state since it was given (made, or reset) */
  #applied = false;

  static {
    giveRules = (replica, make) => replica.#useRules(make);
    showAgain = (replica) => replica.#showWaiting();
    resetsOf = (replica) => replica.#resets;
    sharesWriter = (replica) => replica.#sharesWriter;
  }

  /**
   * @throws TsuzuriError (`invalidInput`) when `writer` is not a writer id that writes batches
   * @throws TsuzuriError (`extensionMissing`) when the schema needs an extension this
   *   implementation does not have at the major version it names (the protocol, section 22)
   */
  constructor(o: ReplicaOptions) {
    if (!isWriterId(o.writer) || o.writer === FIXED_WRITER) {
      throw new TsuzuriError('invalidInput', `not a writer id that writes: ${o.writer}`);
    }
    checkExtensions(o.schema);
    this.#writer = o.writer;
    this.schema = o.schema;
    this.#confirmed = o.confirmed ?? new MemoryRulesState(o.schema);
    this.#members = extensionsOf(o.schema).batchMembers;
    this.#shown = this.#newShown(this.#confirmed);
    this.#blocks = o.blocks;
    this.#snapshots = o.snapshots;
    this.#nextBatch = (o.lastBatchNumber ?? 0) + 1;
    if (o.hasAcceptedBatches) this.#acceptedWriters.add(o.writer);
    this.batchBytes = o.batchBytes ?? 0;
    ENVIRONMENTS.set(this, this.#env());
  }

  /** The shown state over a confirmed state */
  #newShown(confirmed: RulesState): ShownRulesState {
    if (this.#rules) return this.#rules.shownOver(confirmed);
    return new ShownRulesState(confirmed, { rowsApart: false });
  }

  #useRules(make: (confirmed: RulesState) => ReplicaRules): boolean {
    if (this.#rules) return true;
    if (this.#applied) return false;
    this.#makeRules = make;
    this.#rules = make(this.#confirmed);
    this.#shown = this.#newShown(this.#confirmed);
    this.#showWaiting();
    return true;
  }

  /** Shows batches that wait over the confirmed state, with the rules of an extension, whole */
  #showAll(batches: readonly Batch[]): Applied[] {
    this.#shown.clear();
    const rules = this.#rules as ReplicaRules;
    rules.start(this.#shown);
    return batches.map((b) => rules.add(b));
  }

  /** Applies the waiting batches again when the session of the rules does not hold them applied */
  #holdWaiting(rules: ReplicaRules): void {
    if (!rules.holds(this.#shown, this.waiting)) this.#showAll(this.waiting);
  }

  /**
   * Follows a change of the batches that wait in the session of the rules of an extension (which
   * held `held` before it), or shows them again whole when the session cannot
   */
  #follow(held: readonly Batch[], f: (rules: ReplicaRules) => boolean): void {
    const rules = this.#rules as ReplicaRules;
    if (!rules.holds(this.#shown, held) || !f(rules)) this.#showAll(this.waiting);
  }

  /**
   * An estimate of the memory the replica keeps besides its records, in bytes, for the memory a
   * product counts: the last writes of its confirmed state (0 when the state does not count them)
   */
  estimateMemory(): {
    /** The bytes of the last writes */
    readonly lastWrites: number;
  } {
    return { lastWrites: this.#confirmed.estimateRevisionBytes?.() ?? 0 };
  }

  /** The marks the batches written now get */
  get marks(): ReadonlySet<WriteMark> {
    return this.#marks;
  }

  /** Sets a mark of the batches written from now on, or takes it away */
  setMark(mark: WriteMark, on: boolean): void {
    if (on) this.#marks.add(mark);
    else this.#marks.delete(mark);
  }

  /** The marks a batch of this writer that waits was written with */
  listMarks(batchNumber: number): readonly WriteMark[] {
    return this.#batchMarks.get(batchKey(this.#writer, batchNumber)) ?? [];
  }

  /**
   * Keeps for the writer the operations of an own batch with its serial that were not applied,
   * and notes its whole writes that took no effect
   */
  #keepUnapplied(batch: Batch, applied: Applied): void {
    const key = batchKey(batch.writer, batch.batchNumber);
    const marks = this.#batchMarks.get(key) ?? [];
    this.#batchMarks.delete(key);
    if (applied.skipped) {
      this.#lostWholes.add(key);
      return;
    }
    const kept: UnappliedOperations['operations'][number][] = [];
    batch.operations.forEach((op, index) => {
      const status = applied.operations[index]?.status;
      if (status === undefined) return;
      if (op.type === 'set' && status !== 'applied' && status !== 'tombstoned') {
        const r = this.#confirmed.getRecord(op.id);
        if (r && mergeOf(this.schema, r.kind, op.field) === 'shape') this.#lostWholes.add(key);
      }
      if (op.type === 'setMany' && status !== 'applied' && status !== 'tombstoned') {
        const ids = isSelection(op.selection) ? selectionIds(this.#confirmed, op.selection) : [];
        const whole = (id: string) => {
          const r = this.#confirmed.getRecord(id);
          return r !== undefined && mergeOf(this.schema, r.kind, op.field) === 'shape';
        };
        if (Array.isArray(ids) && ids.some(whole)) this.#lostWholes.add(key);
      }
      const lost = status === 'missing' || status === 'notLive';
      if (
        this.#rules?.keepsForWriter?.(status) === true ||
        (lost && (marks.length > 0 || this.#namesLost(op)))
      ) {
        kept.push({ index, operation: op, status });
      }
    });
    if (kept.length > 0) this.unapplied.push({ batch, marks, operations: kept });
  }

  /** Whether an operation names an element a whole write of this writer that took no effect made */
  #namesLost(op: Operation): boolean {
    if (this.#lostWholes.size === 0) return false;
    const o = op as unknown as Record<string, unknown>;
    return ['element', 'in', 'after', 'before'].some((k) => {
      const v = o[k];
      const p = typeof v === 'string' ? parseElementId(v) : null;
      return p !== null && this.#lostWholes.has(`${p.writer}/${p.batchNumber}`);
    });
  }

  /**
   * The sequencer accepted a batch of this writer at a serial (the protocol, section 9). When the
   * confirmed state is just before that serial, the batch is applied now. When the confirmed state
   * holds it already (a snapshot it opened from), it leaves the waiting batches. Otherwise it is
   * kept as accepted: it is not sent again nor made again under a new writer id, and shows over the
   * confirmed state until the batch comes with its serial
   *
   * @param stamps - What the sequencer added to the batch of the members an extension adds, as
   *   its acceptance holds it: the batch is applied with them, as the other replicas apply it.
   *   Those an earlier acceptance of it told are kept when omitted
   */
  accept(batchNumber: number, serial: number, stamps?: AcceptedStamps): Acceptance {
    const w = this.#waiting[this.#placeOf(batchNumber)];
    if (!w) return {};
    if (serial <= this.#confirmed.serial) {
      const alreadyConfirmed = this.dropConfirmed(batchNumber);
      return alreadyConfirmed ? { alreadyConfirmed } : {};
    }
    const told = stamps ?? w.stamps;
    if (serial === this.#confirmed.serial + 1 && this.#rules?.heldBack?.() === undefined) {
      return { received: this.receive({ ...told, ...w.batch, serial }) };
    }
    w.sent = true;
    w.accepted = serial;
    if (told) w.stamps = told;
    this.#noteAccepted(w.batch);
    return {};
  }

  /** Notes that the sequencer took a batch of this instance: its writer id, and its attaches */
  #noteAccepted(batch: Batch): void {
    this.#acceptedWriters.add(batch.writer);
    for (const name of attachNamesOf(batch)) this.#acceptedAttaches.add(name);
  }

  /** The writer id of this instance (a new one after {@link changeWriter}) */
  get writer(): string {
    return this.#writer;
  }

  /** The confirmed state: the batches applied in the order of their serials */
  get confirmed(): RulesState {
    return this.#confirmed;
  }

  /** The shown state: the confirmed state with the waiting batches applied over it */
  get shown(): ShownRulesState {
    return this.#shown;
  }

  /** The number the next batch will have */
  get nextBatchNumber(): number {
    return this.#nextBatch;
  }

  /** The batches that wait for their serials, in their order */
  get waiting(): readonly Batch[] {
    return this.#waiting.map((w) => w.batch);
  }

  /**
   * The serial the sequencer accepted a waiting batch at, before the confirmed state reached it
   * (undefined for one it has not accepted, and one that does not wait)
   */
  acceptedSerialOf(writer: string, batchNumber: number): number | undefined {
    return this.#waiting.find(
      ({ batch }) => batch.batchNumber === batchNumber && batch.writer === writer,
    )?.accepted;
  }

  #env(extra?: Partial<ApplyEnvironment>): ApplyEnvironment {
    return { schema: this.schema, blocks: this.#blocks, snapshots: this.#snapshots, ...extra };
  }

  /**
   * What the writer sees now: the confirmed serial, and what an extension of the schema keeps of the
   * batches that wait. What lasts (a drag) takes it when it begins, and gives it to {@link write} or
   * to the history when it ends. It is of this replica only, and is not kept outside of memory
   *
   * @param options.isLate - For a product that shows the changes of the replica later than they come
   *   (in a store of its own, a part at a time): whether it does not show a record as the replica
   *   does yet. None when omitted
   */
  viewNow(options: { readonly isLate?: (id: string) => boolean } = {}): WriterView {
    const view: WriterView = Object.freeze({ seen: this.#confirmed.serial });
    const rules = this.#rules;
    if (rules?.view) this.#holdWaiting(rules);
    this.#views.set(view, { extension: rules?.view?.(options.isLate) });
    return view;
  }

  /** The members an extension adds to a batch of operations written from a view */
  #membersFor(
    operations: readonly Operation[],
    from: { readonly seen?: number; readonly view?: WriterView },
    previousWriters: readonly string[],
    largest: boolean,
  ): Readonly<Record<string, Value>> {
    const rules = this.#rules;
    if (!rules?.members) return {};
    this.#holdWaiting(rules);
    let view: unknown;
    if (from.view) view = this.#views.get(from.view)?.extension;
    else if (from.seen === undefined) view = rules.view?.();
    return rules.members({
      operations,
      view,
      writers: [this.#writer, ...previousWriters],
      largest,
      latest: (batch) => {
        const maps: IdMap[] = [];
        let now = batch;
        for (;;) {
          const next = this.#becameOf.get(now);
          if (next === null) return undefined;
          if (next === undefined) return { batch: now, maps };
          now = next.batch;
          maps.push(next.map);
        }
      },
    });
  }

  /** The seen serial of a write from a view of this replica, or from a serial */
  #seenOf(from: { readonly seen?: number; readonly view?: WriterView }): number {
    if (!from.view) return from.seen ?? this.#confirmed.serial;
    if (from.seen !== undefined || !this.#views.has(from.view)) {
      throw new TsuzuriError(
        'invalidInput',
        from.seen === undefined
          ? 'the view is not one this replica gave'
          : 'a batch is written from a view or from a seen serial, not both',
      );
    }
    return from.view.seen;
  }

  /**
   * Makes a batch of operations, applies it over the shown state at once and keeps it to be sent
   *
   * @param options.view - What its writer saw when it began ({@link viewNow}), for a batch that ends
   *   what began before (a drag). What the writer sees now when omitted
   * @param options.seen - The serial its writer saw when it began, for a replica of the protocol
   *   alone: an extension that reads more of what the writer saw reads it of `view` only
   * @param options.members - Members an extension of the schema adds to a batch (the protocol,
   *   section 22), by their names: the digest of the batch takes them. None when omitted
   * @throws TsuzuriError (`invalidInput`) for a member no extension of the schema adds to a batch,
   *   a view another replica gave, and a view with a seen serial
   * @throws TsuzuriError (`skipped`) when the batch would be skipped whole even now (nothing is
   *   kept)
   * @throws TsuzuriError (`schema`) once the replica was closed with `schema` ({@link close}): the
   *   sequencer would refuse every batch it made
   */
  write(
    operations: readonly Operation[],
    purpose = 'edit',
    options: {
      readonly view?: WriterView;
      readonly seen?: number;
      readonly members?: Readonly<Record<string, Value>>;
    } = {},
  ): Batch {
    if (this.#closed) {
      throw new TsuzuriError('schema', 'the replica was closed with schema: it writes no batch');
    }
    const previousWriters = this.#namedPreviousWriters();
    const seen = this.#seenOf(options);
    const members = {
      ...this.#membersFor(operations, options, previousWriters, false),
      ...options.members,
    };
    for (const m of Object.keys(members)) {
      if (!this.#members.includes(m)) {
        throw new TsuzuriError('invalidInput', `no extension of the schema adds ${m} to a batch`);
      }
    }
    const batch = this.#make({
      ...members,
      writer: this.#writer,
      batchNumber: this.#nextBatch,
      seen,
      purpose,
      operations,
      ...(previousWriters.length > 0 && { previousWriters }),
    } as Batch);
    if (this.#marks.size > 0)
      this.#batchMarks.set(batchKey(batch.writer, batch.batchNumber), [...this.#marks]);
    return batch;
  }

  /**
   * The operations of the batches a write of operations makes, in order: one list when the message
   * of its batch is within {@link batchBytes}, else lists each within it (`batch-bytes.ts`). The
   * operations of one record next to each other stay in one batch; those over the limit alone are
   * a batch of their own, which the sequencer refuses
   *
   * @param options.view - What the batches are written from: the one each is then given to
   *   {@link write} with, as an extension may add members to them by it
   * @throws TsuzuriError (`invalidInput`) for a view another replica gave, and a view with a seen
   *   serial
   */
  split(
    operations: readonly Operation[],
    purpose = 'edit',
    options: { readonly view?: WriterView; readonly seen?: number } = {},
  ): (readonly Operation[])[] {
    this.#seenOf(options);
    const previousWriters = this.#namedPreviousWriters();
    const members = this.#membersFor(operations, options, previousWriters, true);
    const parts = splitByBytes(
      {
        writer: this.#writer,
        purpose,
        ...(previousWriters.length > 0 && { previousWriters }),
        ...(Object.keys(members).length > 0 && { members }),
      },
      operations,
      this.batchBytes,
      extensionsOf(this.schema),
    );
    if (parts.length === 1) return parts;
    // The batches after the first are made after it, with the next numbers: the ids of the
    // elements made for the first number name the number of the batch they go in
    const writer = this.#writer;
    const first = this.#nextBatch;
    return parts.map((part, k) => {
      if (k === 0) return part;
      const map: IdMap = {
        records: new Map(),
        batches: new Map([[batchKey(writer, first), { writer, batchNumber: first + k }]]),
      };
      return part.map((op) => (namesBatch(op, writer, first) ? remapOperation(op, map) : op));
    });
  }

  /**
   * The writer ids this instance had before that its batches name (the protocol, section 11.5):
   * after `writerInUse`, every batch names those the sequencer accepted a batch of, so that the
   * batches of the instance stay those of one instance
   */
  #namedPreviousWriters(): string[] {
    return this.#previousWriters.filter((w) => this.#acceptedWriters.has(w));
  }

  /** Applies a batch over the shown state and keeps it to be sent, or throws `skipped` */
  #make(batch: Batch): Batch {
    let applied: Applied;
    const rules = this.#rules;
    if (rules) {
      // The batch is applied after the waiting ones, which the session of the rules holds
      // applied: they are not applied again
      this.#holdWaiting(rules);
      applied = rules.add(batch);
      if (applied.skipped) this.#showAll(this.waiting);
    } else {
      applied = applyBatch(
        this.#shown,
        { ...batch, serial: WAITING_SERIAL },
        this.#env({ ahead: true }),
      );
    }
    if (applied.skipped) {
      const { reason, operation } = applied.skipped;
      throw new TsuzuriError(
        'skipped',
        `the batch would be skipped (${reason} at operation ${operation})`,
        { reason, operation },
      );
    }
    this.#nextBatch = batch.batchNumber + 1;
    // With the rules of an extension, the rules apply the waiting batches again and read what
    // each names themselves: the records and attaches it writes are not read, and not counted (a
    // selection of many rows is not made a set of ids)
    const targets = rules
      ? { records: new Set<string>(), blocks: new Set<string>() }
      : targetsOf(batch, this.#shown);
    this.#waiting.push({ batch, sent: false, ...targets });
    this.#tree = null;
    rules?.made?.(batch, applied);
    return batch;
  }

  /** Hands out the batches not sent yet, in their order, and marks them sent */
  takeOutgoing(): Batch[] {
    const out: Batch[] = [];
    for (const w of this.#waiting) {
      if (w.sent) continue;
      w.sent = true;
      w.handedOut = true;
      out.push(w.batch);
    }
    return out;
  }

  /**
   * Marks every waiting batch as not sent, so that {@link takeOutgoing} hands them out again (after a
   * new connection: the sequencer drops those it has already)
   */
  resend(): void {
    for (const w of this.#waiting) if (w.accepted === undefined) w.sent = false;
  }

  /**
   * The place among the waiting batches of the one of a number of the present writer id (-1 for
   * none): one accepted before a change of the writer id may have the same number
   */
  #placeOf(batchNumber: number): number {
    return this.#waiting.findIndex(
      ({ batch: b }) => b.batchNumber === batchNumber && b.writer === this.#writer,
    );
  }

  /** Whether a batch waits to be sent, or to be sent again */
  isUnsent(batchNumber: number): boolean {
    return this.#waiting[this.#placeOf(batchNumber)]?.sent === false;
  }

  /**
   * Takes back the last waiting batch when it was never sent (an undo before sending): it is
   * dropped as if it had never been made. Returns whether it was. One refused to be sent again is
   * not dropped: the sequencer may have kept it all the same (its document lost its owner before the
   * answer)
   */
  dropUnsent(batchNumber: number): boolean {
    const last = this.#waiting.at(-1);
    if (!last || last.sent || last.handedOut || last.batch.batchNumber !== batchNumber) {
      return false;
    }
    const held = this.waiting;
    const whole = this.#rules !== undefined && this.#reaches(last, true);
    this.#waiting.pop();
    this.#dropped.add(batchNumber);
    if (!this.#rules) {
      this.#tree?.leave(last.batch);
      this.#remake(last.records, last.blocks);
    } else if (whole) this.#showAll(this.waiting);
    else this.#follow(held, (rules) => rules.remove(held.length - 1, null));
    return true;
  }

  /**
   * The sequencer closed the connection with `schema` (the protocol, sections 7.4 and 11.4): the
   * schema of the replica is not of the name and the major version of the document, which a
   * `migrate` may have moved. Every waiting batch the sequencer did not accept is kept for the
   * writer as failed (`schema`, section 17); one it accepted (kept as accepted, {@link accept})
   * has its serial, and leaves the waiting batches only. The replica applies no more batches and
   * writes none ({@link write} throws). The connection calls it when the sequencer closes it so,
   * and when a batch it receives moves the document to another major version
   *
   * @returns The batches kept, in their order
   */
  close(reason: 'schema'): readonly FailedBatch[] {
    const kept = this.#waiting
      .filter((w) => w.accepted === undefined)
      .map((w): FailedBatch => ({ batch: w.batch, reason }));
    this.#moved = true;
    this.#closed = true;
    if (this.#waiting.length === 0) return kept;
    const records = new Set<string>();
    const blocks = new Set<string>();
    for (const w of this.#waiting) {
      for (const id of w.records) records.add(id);
      for (const n of w.blocks) blocks.add(n);
    }
    this.#waiting.length = 0;
    this.failed.push(...kept);
    if (this.#rules) this.#showAll(this.waiting);
    else this.#remake(records, blocks);
    return kept;
  }

  /**
   * Refuses a batch of a server that moves the document to a major version of the schema this
   * replica is not of (a `migrate` of the form of the protocol, Appendix B), and every batch after
   * it: the replica of the major version before applies no batch from the `migrate` on
   */
  #checkMajor(b: SequencedBatch): void {
    if (!this.#moved && isServerWriter(b.writer)) {
      for (const op of b.operations as readonly unknown[]) {
        if (op === null || typeof op !== 'object') continue;
        const o = op as { type?: unknown; snapshot?: unknown; schema?: unknown };
        if (o.type !== 'migrate' || typeof o.snapshot !== 'string') continue;
        if (!isMigratedSchema(o.schema) || isSameMajor(o.schema, this.schema)) continue;
        this.#moved = true;
      }
    }
    if (this.#moved) {
      throw new TsuzuriError(
        'schema',
        `the document moved to another major version of its schema than ${this.schema.version}`,
      );
    }
  }

  /**
   * A refusal of a batch by the sequencer: to send again (`retryable`) or for good (kept as failed)
   *
   * @param skipReason - Why the sequencer would have skipped the batch whole, for a refusal by its
   *   rules (`rules`): kept with the batch ({@link FailedBatch.skipReason})
   * @returns What the shown state may show otherwise, the records of the batch among it; null when
   *   the batch still waits or never did, and in a replica with the rules of an extension
   */
  refuse(
    batchNumber: number,
    retryable: boolean,
    reason: RefusalReason,
    skipReason?: SkipReason,
  ): Reshown | null {
    const i = this.#placeOf(batchNumber);
    if (i < 0) return null;
    const w = this.#waiting[i];
    if (retryable) {
      w.sent = false;
      return null;
    }
    const held = this.waiting;
    const whole = this.#rules !== undefined && this.#reaches(w, true);
    this.#waiting.splice(i, 1);
    this.failed.push({ batch: w.batch, reason, ...(skipReason && { skipReason }) });
    if (!this.#rules) {
      this.#tree?.leave(w.batch);
      return this.#remake(w.records, w.blocks);
    }
    if (whole) this.#showAll(this.waiting);
    else this.#follow(held, (rules) => rules.remove(i, null));
    return null;
  }

  /**
   * Takes a waiting batch out that the confirmed state holds already: the sequencer accepted it
   * at a serial the confirmed state passed (a snapshot the replica opened from holds it). It is
   * not applied again. A connection takes out so, too, a batch the sequencer accepted when the
   * replica is closed with `schema` ({@link close}): it has its serial, which the replica will
   * not reach. Returns null when it did not wait
   */
  dropConfirmed(batchNumber: number): AlreadyConfirmedBatch | null {
    const i = this.#placeOf(batchNumber);
    if (i < 0) return null;
    const [w] = this.#waiting.splice(i, 1);
    this.#noteAccepted(w.batch);
    this.#batchMarks.delete(batchKey(w.batch.writer, w.batch.batchNumber));
    if (!this.#rules) this.#tree?.leave(w.batch);
    const reshown = this.#remake(w.records, w.blocks);
    return { batch: w.batch, ...(reshown && { reshown }) };
  }

  /**
   * Applies a batch with its serial. A batch of the writer id of this instance is its own only when
   * a waiting batch has its number and its digest. Any other is applied as a batch of another writer:
   * one of another instance that shares the writer id (the protocol, section 11.5), or one of this
   * instance that no longer waits and comes back after a reset (the protocol, section 12)
   */
  receive(b: SequencedBatch): ReceivedBatch {
    this.#checkMajor(b);
    const held = this.#rules?.heldBack?.();
    if (held) throw held;
    // A batch accepted before the confirmed state reached it (under the writer id it had then)
    const accepted = this.#waiting.findIndex(
      (w) =>
        w.accepted === b.serial &&
        w.batch.writer === b.writer &&
        w.batch.batchNumber === b.batchNumber,
    );
    if (accepted >= 0) return this.#receiveWaiting(accepted, b);
    if (b.writer === this.#writer) {
      const at = this.#placeOf(b.batchNumber);
      // One that waited before it waits still: the sequencer refused it, and its refusal was lost or
      // is answered once the replica caught up
      if (at >= 0 && this.#isSame((this.#waiting[at] as Waiting).batch, b)) {
        return this.#receiveWaiting(at, b);
      }
      // This instance made another batch of the number, sent none of it, or made none yet: another
      // instance made it
      if (at >= 0 || b.batchNumber >= this.#nextBatch || this.#dropped.has(b.batchNumber)) {
        this.#sharesWriter = true;
      }
    }
    return this.#received(b, this.#confirm(b));
  }

  /**
   * {@link receive} in parts (`applyBatchInParts`): no other batch is received before the
   * end, and it is taken to its end. A batch that waits here, and one of this writer, is one part
   */
  *receiveInParts(b: SequencedBatch): Generator<void, ReceivedBatch, void> {
    this.#checkMajor(b);
    const accepted = this.#waiting.some(
      (w) =>
        w.accepted === b.serial &&
        w.batch.writer === b.writer &&
        w.batch.batchNumber === b.batchNumber,
    );
    // A batch applied with the rules of an extension is one part
    if (this.#rules || accepted || b.writer === this.#writer) return this.receive(b);
    this.#applied = true;
    return this.#received(b, yield* applyBatchInParts(this.#confirmed, b, this.#env()));
  }

  /** A batch of another writer was applied to the confirmed state */
  #received(b: SequencedBatch, applied: Applied): ReceivedBatch {
    // A batch skipped whole may hold what is not an operation
    if (!applied.skipped && b.operations.some((op) => op.type === 'replace')) {
      // The document was replaced: the waiting batches stay as they are, to be sent with their
      // numbers and their seen serials and applied over the restored document as any batch (the
      // protocol, sections 8.9 and 17). They are marked, and shown again over it
      for (const w of this.#waiting) {
        const key = batchKey(w.batch.writer, w.batch.batchNumber);
        this.#batchMarks.set(key, [
          ...new Set([...(this.#batchMarks.get(key) ?? []), 'replace' as const]),
        ]);
      }
      const again = this.#rules ? null : this.#showAgain(new Set(), new Set());
      if (this.#rules) this.#showWaiting();
      return { applied, own: false, batch: b, ...(again && { reshown: again }), ...takenOf(b) };
    }
    if (applied.gaveUp) {
      // What the waiting batches name may be given up, and be answered otherwise from now on
      this.#showWaiting();
      return { applied, own: false, batch: b, ...takenOf(b) };
    }
    if (this.#rules) {
      // The waiting batches the records it changed reach are applied again, and those only
      if (this.#waiting.length > 0) {
        const reached = this.#treeOfWaiting().isReachedBy(applied);
        if (reached || this.#treeOfWaiting().isOutdatedBy(applied)) this.#tree = null;
        const tree = this.#treeOfWaiting();
        const whole =
          (reached && tree.isOrdered) ||
          tree.needsAll(applied.touched, applied.rows, applied.blocks);
        if (whole) this.#showAll(this.waiting);
        else this.#follow(this.waiting, (rules) => rules.follow(b, applied));
      }
      return { applied, own: false, batch: b, ...takenOf(b) };
    }
    let reshown: Reshown | null = null;
    if (this.#waiting.length > 0) {
      const tree = this.#treeOfWaiting();
      // What a waiting batch names is made again, though it changed nothing of it when it was written
      const records = new Set<string>();
      for (const id of applied.touched) {
        if (tree.records.has(id) || this.#shown.holds(id)) records.add(id);
      }
      for (const id of this.#heldOfRuns(applied.rows)) records.add(id);
      const blocks = new Set<string>();
      for (const n of applied.blocks) {
        if (tree.blocks.has(n) || this.#shown.holdsBlock(n)) blocks.add(n);
      }
      if (tree.isReachedBy(applied)) reshown = this.#showAgain(records, blocks);
      else {
        if (tree.isOutdatedBy(applied)) this.#tree = null;
        reshown = this.#remake(records, blocks);
      }
    }
    return { applied, own: false, batch: b, ...(reshown && { reshown }), ...takenOf(b) };
  }

  /** The ids of the rows of runs the shown state holds of its own (none made when it holds none) */
  *#heldOfRuns(runs: readonly RecordRun[] | undefined): Iterable<string> {
    for (const run of runs ?? []) {
      if (!this.#shown.holdsRun(run.writer, run.first, run.count)) continue;
      for (const id of rowIdsOf(run.writer, run.first, run.count)) {
        if (this.#shown.holds(id)) yield id;
      }
    }
  }

  /** Whether a batch received is a waiting one: the same parts, or the same digest */
  #isSame(mine: Batch, b: SequencedBatch): boolean {
    const members = this.#members;
    return (
      sameParts(mine, b, members) ||
      compareBytes(batchDigest(mine, members), batchDigest(b, members)) === 0
    );
  }

  /** Applies a waiting batch of this instance with its serial, and takes it out of the waiting ones */
  #receiveWaiting(at: number, b: SequencedBatch): ReceivedBatch {
    const first = this.#waiting[at] as Waiting;
    const held = this.waiting;
    const { applied, previous } = this.#confirmOwn(b);
    const whole = this.#rules !== undefined && this.#reaches(first, !isAsWritten(applied));
    this.#waiting.splice(at, 1);
    this.#noteAccepted(first.batch);
    if (applied.skipped) this.failed.push({ batch: first.batch, reason: applied.skipped.reason });
    this.#keepUnapplied(first.batch, applied);
    if (this.#rules) {
      // What it showed is in the confirmed state now; the waiting batches it reaches are applied
      // again
      if (whole) this.#showAll(this.waiting);
      else this.#follow(held, (rules) => rules.remove(at, applied));
      return { applied, own: true, batch: first.batch, ...previous, ...takenOf(b) };
    }
    this.#tree?.leave(first.batch);
    const records = new Set([
      ...first.records,
      ...applied.touched,
      ...this.#heldOfRuns(applied.rows),
    ]);
    const blocks = new Set([...first.blocks, ...applied.blocks]);
    // The batches that waited before it come after it now, and may read what it changed
    const reshown =
      at > 0 && this.#treeOfWaiting().isReachedBy(applied)
        ? this.#showAgain(records, blocks)
        : this.#remake(records, blocks);
    return {
      applied,
      own: true,
      batch: first.batch,
      ...previous,
      ...(reshown && { reshown }),
      ...takenOf(b),
    };
  }

  /** Applies a batch to the confirmed state */
  #confirm(b: SequencedBatch): Applied {
    this.#applied = true;
    if (this.#rules) return this.#rules.confirm(b);
    return applyBatch(this.#confirmed, b, this.#env());
  }

  /** Applies an own batch to the confirmed state, with what it changed as it was before it */
  #confirmOwn(b: SequencedBatch): { applied: Applied; previous: Pick<ReceivedBatch, 'previous'> } {
    this.#applied = true;
    const rules = this.#rules;
    if (rules) {
      const applied = rules.confirm(b);
      const previous = applied.skipped ? undefined : rules.previousOf(b.serial);
      return { applied, previous: previous ? { previous } : {} };
    }
    const rec = new RecordingState(this.#confirmed);
    const applied = applyBatch(rec, b, this.#env());
    return { applied, previous: previousOf(rec, applied) };
  }

  /**
   * Opens the document again from a snapshot (when the sequencer no longer keeps the batches
   * after the serial of the confirmed state, the protocol, section 12): the confirmed state
   * becomes the state given, and the waiting batches are applied over it again. The product shows
   * every record again. The batches after the snapshot may hold batches of this writer that no
   * longer wait: they are applied as any batch
   */
  reset(confirmed: RulesState): void {
    // A batch accepted at a serial the snapshot holds leaves the waiting batches (the protocol,
    // section 9)
    for (let i = this.#waiting.length - 1; i >= 0; i--) {
      const at = (this.#waiting[i] as Waiting).accepted;
      if (at !== undefined && at <= confirmed.serial) this.#waiting.splice(i, 1);
    }
    this.#resets++;
    this.#confirmed = confirmed;
    this.#applied = false;
    if (this.#makeRules) this.#rules = this.#makeRules(confirmed);
    this.#shown = this.#newShown(confirmed);
    this.#showWaiting();
  }

  /**
   * Checks the manifest of a snapshot a connection opens the replica from, as soon as it is read
   * and before the product opens the document from it (`ConnectionOptions.openDocument`): what an
   * extension adds to its `extra` (the protocol, section 22). What it throws ends the opening as a
   * manifest that cannot be read does: told to the listeners of the errors (`snapshot`), the
   * connection ends and opens again after a while. The replica of the protocol checks that its
   * schema takes the kinds of the attaches whose rows the snapshot shares, before a block is
   * fetched (`putSharedBlock` checks them too)
   */
  checkSnapshot(snapshot: Snapshot): void {
    checkSharedKinds(this.schema, sharedAttachesOf(snapshot));
  }

  /**
   * What a snapshot {@link checkSnapshot} read holds of the records whose values an extension gave up
   * (the protocol, section 22), which the state a connection opens in memory holds before its blocks
   * are put: a row an import shares may be among them. The replica of the protocol knows of none
   */
  givenUpOf(_snapshot: Snapshot): GivenUp | undefined {
    return undefined;
  }

  /**
   * Opens the replica again from the state a connection opened from a snapshot, in place of
   * {@link reset}: the snapshot is the one whose manifest {@link checkSnapshot} read (null for the
   * empty document), from which an extension reads what it adds to the `extra`. The replica of the
   * protocol resets to the state
   */
  resetFromSnapshot(confirmed: RulesState, _snapshot: Snapshot | null): void {
    this.reset(confirmed);
  }

  /**
   * With the rules of an extension: whether the others are applied again whole once a waiting batch
   * leaves (`changes`: what it showed changes, being refused or applied otherwise)
   */
  #reaches(w: Waiting, changes: boolean): boolean {
    const tree = this.#treeOfWaiting();
    tree.leave(w.batch);
    if (tree.needsAllOf(w.batch)) return true;
    if (!changes) return false;
    const ofBlocks = w.batch.operations.some((op) => op.type === 'attach' || op.type === 'detach');
    return ofBlocks || tree.isReachedByBatch(w.batch);
  }

  /** What the waiting batches read of the tree (it may name what left them) */
  #treeOfWaiting(): WaitingTree {
    this.#tree ??= new WaitingTree(this.#waiting, this.#confirmed);
    return this.#tree;
  }

  /**
   * Makes the shown state again whole, and tells what it may show otherwise: what the waiting
   * batches write, and the records and the attaches given (those of a batch that left them)
   */
  #showAgain(
    records: ReadonlySet<string>,
    blocks: ReadonlySet<string>,
    dropped: readonly RecordRun[] = [],
  ): Reshown {
    const tree = this.#treeOfWaiting();
    const names = new Set([...tree.blocks, ...blocks]);
    const rows = new Map<string, RecordRun>();
    const addRows = () => {
      for (const n of names) {
        const b = this.#shown.getBlock(n);
        if (b) rows.set(n, { writer: b.writer, first: b.first, count: b.count });
      }
    };
    addRows();
    this.#showWaiting();
    addRows();
    const again = new Set([...tree.records, ...this.#treeOfWaiting().records, ...records]);
    return { records: again, rows: [...rows.values(), ...dropped] };
  }

  /** Makes the shown state again whole: the waiting batches applied over the confirmed state */
  #showWaiting(): void {
    this.#tree = null;
    if (this.#rules) {
      this.#showAll(this.waiting);
      return;
    }
    this.#shown.clear();
    for (const w of this.#waiting) {
      const b = { ...w.batch, serial: WAITING_SERIAL };
      w.skipped = applyBatch(this.#shown, b, this.#env({ ahead: true })).skipped !== undefined;
      if (w.unread) Object.assign(w, targetsOf(w.batch, this.#shown));
    }
  }

  /**
   * Makes the waiting batches again under a new writer id, after the sequencer refused the one this
   * instance had (`collision`: another instance sent other batches under it; `writerInUse`:
   * another connection holds it), as the protocol says (section 11.5). Each waiting batch the
   * sequencer did not accept is made again in its order, with the next number of the new writer,
   * the seen serial it had, and the writer ids the instance had before that the sequencer accepted
   * a batch of in `previousWriters` (none when there is none, and none after `collision`), so that
   * the batches of the instance stay those of one instance. The records the waiting batches make
   * take ids of the new writer from 1, and the elements they make and the conditions that name
   * them follow. No block is written again. The first `attach` of each name that no batch of the
   * instance whose acceptance came holds is a new attach: its `writer` and `first` take the next
   * numbers of the new writer, and a later `attach` of the same name takes them too; the names of
   * the attaches the operations name (a `detach`, the `rows` of a selection) and the ids of the
   * selections follow, and the elements of the rows of a new attach take the new writer (and the
   * batch 0). A batch is checked as it is made again, over the confirmed state, the waiting batches
   * the sequencer accepted, and the batches made again before it: one that would be skipped whole is kept as failed, and the ids, names
   * and number it would take are taken still, so that the batches after it never name what another
   * instance made under the writer id before. The product shows the records under their new ids,
   * takes the numbers of its records from {@link WriterChange.lastRecordNumber}, and gives the
   * change to the history. The first attach of each name whose `writer` is the writer id before
   * and that no batch of the instance whose acceptance came holds is new, counted in the order of
   * the waiting batches, those skipped whole included; a redo of an attach of another writer keeps
   * its name. The confirmed state does not tell which attaches the instance made: the names of its
   * accepted batches are those it saw accepted, a waiting batch accepted before its serial came
   * included. After `collision`, a waiting redo of an attach the
   * other instance made under the writer id before is made again as a new attach
   *
   * @throws TsuzuriError (`invalidInput`) when the writer id is not one of a client, or is
   *   one the instance had
   */
  changeWriter(writer: string, options: { reason?: WriterChangeReason } = {}): WriterChange {
    const previous = this.#writer;
    const reason = options.reason ?? 'writerInUse';
    const had = [...this.#previousWriters, previous];
    if (
      !isWriterId(writer) ||
      writer === FIXED_WRITER ||
      isServerWriter(writer) ||
      had.includes(writer)
    ) {
      throw new TsuzuriError('invalidInput', `not a new writer id of a client: ${writer}`);
    }
    // Only a writer id the sequencer accepted a batch of has writes to name (and is tied to the
    // user of this instance); the batches name none when there is none. After `collision`, the
    // writer id before is the writer of another instance: none is named (the protocol, section
    // 11.5)
    const previousWriters =
      reason === 'collision' ? [] : had.filter((w) => this.#acceptedWriters.has(w));
    // A batch the sequencer accepted already is not made again
    const accepted = this.#waiting.filter((w) => w.accepted !== undefined);
    // The attaches the batches of the instance whose acceptance came hold keep their names
    const held = new Set(this.#acceptedAttaches);
    for (const w of accepted) for (const name of attachNamesOf(w.batch)) held.add(name);
    // The new ids, taken in the order of the waiting batches
    const renumbered = new Map<number, number>();
    const batches = new Map<string, { writer: string; batchNumber: number }>();
    const records = new Map<string, string>();
    const rowRuns: { first: number; count: number }[] = [];
    let lastRecordNumber = 0;
    const take = (ops: readonly Operation[]) => {
      for (const op of ops) {
        if (op.type === 'create' && !records.has(op.id)) {
          if (parseRecordId(op.id)?.writer === previous) {
            records.set(op.id, recordId(writer, ++lastRecordNumber));
          }
        } else if (op.type === 'attach' && op.writer === previous) {
          // A new attach: the first of its name that no accepted batch of the instance holds
          const name = attachNameOf(op);
          if (name === null || records.has(name) || held.has(name)) continue;
          const first = lastRecordNumber + 1;
          for (let i = 0; i < op.count; i++) {
            records.set(recordId(previous, op.first + i), recordId(writer, first + i));
          }
          lastRecordNumber += op.count;
          rowRuns.push({ first: op.first, count: op.count });
        }
      }
    };
    const map: IdMap = { records, batches, rows: [] };
    const remake = (b: Batch, number: number): Batch => {
      const m: IdMap = { ...map, rows: rowsOf(previous, writer, rowRuns) };
      const rules = this.#rules;
      const members = membersOf(b, this.#members);
      return {
        // A batch made again holds the members an extension added to it, which may name its batches
        ...(rules?.remapMembers?.(members, batches, [writer, ...previousWriters]) ?? members),
        writer,
        batchNumber: number,
        seen: b.seen,
        purpose: b.purpose,
        operations: b.operations.map((op) =>
          rules?.remap ? rules.remap(op, m) : remapOperation(op, m),
        ),
        ...(previousWriters.length > 0 && { previousWriters }),
      } as Batch;
    };
    // Each waiting batch as it is made again, applied over the confirmed state, the waiting batches
    // the sequencer accepted, and the batches made again before it
    const rules = this.#rules;
    const scratch = rules ? rules.shownOver(this.#confirmed) : new ShownRulesState(this.#confirmed);
    // The batches the sequencer accepted already come before those made again, as they stay
    const ahead = accepted.map((w) => w.batch);
    if (!rules) {
      for (const b of ahead) {
        applyBatch(scratch, { ...b, serial: WAITING_SERIAL }, this.#env({ ahead: true }));
      }
    }
    const again: { before: Batch; batch: Batch }[] = [];
    const failed: FailedBatch[] = [];
    let number = 0;
    for (const w of this.#waiting) {
      if (w.accepted !== undefined) continue;
      number++;
      batches.set(batchKey(previous, w.batch.batchNumber), { writer, batchNumber: number });
      take(w.batch.operations);
      const batch = remake(w.batch, number);
      let applied: Applied;
      if (rules) {
        scratch.clear();
        applied = rules
          .over(scratch, [...ahead, ...again.map((x) => x.batch), batch])
          .at(-1) as Applied;
      } else {
        applied = applyBatch(
          scratch,
          { ...batch, serial: WAITING_SERIAL },
          this.#env({ ahead: true }),
        );
      }
      if (applied.skipped) {
        // Kept for its writer: its ids, names and number stay taken
        this.#becameOf.set(w.batch, null);
        failed.push({ batch: w.batch, reason: applied.skipped.reason });
        continue;
      }
      renumbered.set(w.batch.batchNumber, number);
      again.push({ before: w.batch, batch });
    }
    // The waiting batches made again, over the confirmed state
    this.#writer = writer;
    this.#previousWriters = reason === 'collision' ? [] : had;
    this.#waiting.splice(0, this.#waiting.length, ...accepted);
    this.#tree = null;
    this.#shown.clear();
    if (rules) this.#showAll(accepted.map((w) => w.batch));
    else {
      for (const w of accepted) {
        applyBatch(this.#shown, { ...w.batch, serial: WAITING_SERIAL }, this.#env({ ahead: true }));
      }
    }
    const made: Batch[] = [];
    const madeMap: IdMap = { ...map, rows: rowsOf(previous, writer, rowRuns) };
    for (const { before, batch } of again) {
      // Its marks follow its new number
      const marks = this.#batchMarks.get(batchKey(previous, before.batchNumber));
      this.#batchMarks.delete(batchKey(previous, before.batchNumber));
      if (marks) this.#batchMarks.set(batchKey(writer, batch.batchNumber), marks);
      this.#becameOf.set(before, { batch, map: madeMap });
      try {
        made.push(this.#make(batch));
      } catch (e) {
        if (!(e instanceof TsuzuriError) || e.code !== 'skipped') throw e;
        this.#becameOf.set(before, null);
        renumbered.delete(before.batchNumber);
        failed.push({ batch: before, reason: e.details?.reason as SkipReason });
      }
    }
    this.#nextBatch = number + 1;
    this.#sharesWriter = false;
    this.#dropped.clear();
    this.failed.push(...failed);
    scratch.clear();
    return {
      reason,
      previous,
      writer,
      batches: made,
      renumbered,
      recordIds: records,
      rowRuns,
      lastRecordNumber,
      failed,
    };
  }

  /**
   * Drops the copies of records and blocks and applies the waiting batches to them again: to all
   * they write, when what they do to one follows what they do to another. Returns what the shown
   * state may show otherwise (null for nothing, and with the rules of an extension)
   */
  #remake(records: ReadonlySet<string>, blocks: ReadonlySet<string>): Reshown | null {
    if (this.#rules) {
      // With the rules of an extension, a batch may change how the waiting ones apply anywhere
      this.#showAll(this.waiting);
      return null;
    }
    if (records.size === 0 && blocks.size === 0) return null;
    if (this.#waiting.length === 0) this.#tree = null;
    const tree = this.#waiting.length > 0 ? this.#treeOfWaiting() : null;
    // The rows of a block the batch taken out attached are made again (the shown state holds them
    // with the block)
    const rows: RecordRun[] = [];
    for (const n of blocks) {
      const b = this.#shown.getBlock(n);
      if (b && this.#shown.holdsBlock(n)) {
        rows.push({ writer: b.writer, first: b.first, count: b.count });
      }
    }
    if (tree?.needsAll(records, rows, blocks)) return this.#showAgain(records, blocks);
    const scope = new Set(records);
    for (const run of rows) {
      for (let i = 0; i < run.count; i++) scope.add(recordId(run.writer, run.first + i));
    }
    // What the waiting batches read, as it showed (undefined for one read through)
    const were = new Map<string, string | undefined>();
    if (tree?.readsRecords) {
      for (const id of scope) {
        if (tree.reads(id)) {
          were.set(id, this.#shown.holds(id) ? this.#standingOf(id) : undefined);
        }
      }
    }
    const attaches = [...blocks].filter((n) => tree?.readsBlock(n) && this.#shown.getBlock(n));
    for (const id of scope) this.#shown.drop(id);
    for (const n of blocks) this.#shown.dropBlock(n);
    if (attaches.some((n) => !this.#shown.getBlock(n))) {
      return this.#showAgain(records, blocks, rows);
    }
    // Read before a batch is applied again: over a container that went back to where it was, the
    // moves the shown state still holds may make a cycle
    for (const [id, was] of were) {
      if (was !== this.#standingOf(id)) return this.#showAgain(records, blocks, rows);
    }
    for (const w of this.#waiting) {
      if (
        ![...w.records].some((id) => scope.has(id)) &&
        ![...w.blocks].some((n) => blocks.has(n))
      ) {
        continue;
      }
      const b = { ...w.batch, serial: WAITING_SERIAL };
      // One skipped whole, now or before, shows otherwise what it writes besides
      if (w.skipped || applyBatch(this.#shown, b, this.#env({ scope })).skipped) {
        return this.#showAgain(records, blocks, rows);
      }
    }
    // The rows of an attach are told by their run
    if (rows.length === 0) return { records: scope, rows };
    const apart = new Set<string>();
    const cover = new RunCover(rows);
    for (const id of records) if (!cover.has(id)) apart.add(id);
    return { records: apart, rows };
  }

  /** What a move reads of a container in the shown state: where it is, and whether it is live */
  #standingOf(id: string): string {
    const r = headIn(this.#shown, id);
    if (!r) return 'none';
    const detached = r.block !== null && this.#shown.getBlock(r.block)?.attached === false;
    return `${r.deleted || detached ? 'gone' : 'there'} ${r.parent ?? ''}`;
  }
}

/** The members of a batch the extensions add, by their names */
function membersOf(b: Batch, members: readonly string[]): Record<string, Value> {
  const out: Record<string, Value> = {};
  const all = b as unknown as Readonly<Record<string, Value | undefined>>;
  for (const m of members) {
    const v = all[m];
    if (v !== undefined) out[m] = v;
  }
  return out;
}

/** What an own batch changed, as it was before it (nothing for a batch skipped whole) */
function previousOf(rec: RecordingState, applied: Applied): Pick<ReceivedBatch, 'previous'> {
  if (applied.skipped) return {};
  return { previous: { records: rec.before, blocks: rec.blocksBefore } };
}

/** Whether an operation names an element, a character or a condition of a batch of a writer */
function namesBatch(op: Operation, writer: string, batch: number): boolean {
  const o = op as unknown as Record<string, unknown>;
  const named = (v: unknown): boolean => {
    const p = typeof v === 'string' ? parseElementId(v) : null;
    return p !== null && p.writer === writer && p.batchNumber === batch;
  };
  // The characters of a text have IDs of the same form as the elements of a shape
  if (['element', 'in', 'after', 'before', 'character'].some((k) => named(o[k]))) return true;
  if (Array.isArray(o.characters) && o.characters.some(named)) return true;
  const c = o.condition as Condition | undefined;
  return c?.revision.writer === writer && c.revision.batchNumber === batch;
}

/** Whether every operation of a batch with its serial was applied, as its writer saw it */
function isAsWritten(applied: Applied): boolean {
  return !applied.skipped && applied.operations.every((o) => o.status === 'applied');
}

/** The names of the attaches the operations of a batch attach */
function attachNamesOf(b: Batch): string[] {
  const out: string[] = [];
  for (const op of b.operations) {
    if (op.type !== 'attach') continue;
    const name = attachNameOf(op);
    if (name !== null) out.push(name);
  }
  return out;
}

/** The records and attaches a batch writes */
function targetsOf(
  b: Batch,
  state: RulesState,
): { records: Set<string>; blocks: Set<string>; unread: boolean } {
  let unread = false;
  const records = new Set<string>();
  const blocks = new Set<string>();
  for (const op of b.operations) {
    if (op.type === 'attach') {
      const name = attachNameOf(op);
      if (name !== null) blocks.add(name);
    } else if (op.type === 'detach') {
      if (typeof op.attach === 'string') blocks.add(op.attach);
    } else if (op.type === 'setMany' || op.type === 'deleteMany' || op.type === 'restoreMany') {
      // The records of its selection, as the state it was applied to names them: a batch that
      // leaves the waiting ones and wrote one of them applies this one again to it
      const ids = isSelection(op.selection) ? selectionIds(state, op.selection) : [];
      if (ids === 'missing') unread = true;
      else for (const id of ids) records.add(id);
    } else if ('id' in op) records.add(op.id);
  }
  return { records, blocks, unread };
}
