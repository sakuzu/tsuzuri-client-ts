// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A connection of a replica to a sequencer (the protocol, sections 11, 12, 16 and 17)
 *
 * It says hello with the serial the replica has and the writers of the instances that closed whose
 * batches it sends (`adopt`), takes the batches and the acceptances in the order of their serials
 * (an own batch is applied at the serial of its acceptance, from the copy kept), and sends the
 * batches of its writer once it caught up with the serial of the document the welcome told. A batch
 * written before the document was replaced is sent as it is, and applied over the replaced one as
 * any batch.
 *
 * - A refusal of a batch not for good sends it again later; for good, keeps it for the writer
 * - The local store of the batches (`local-batch-store.ts`) is kept as the batches move: a batch
 *   that waits is put, one that has its serial (applied here, or held by the confirmed state
 *   already) or was dropped before it was sent (an undo) is deleted, and one skipped whole or
 *   refused for good is put as failed in place of its row. When the sequencer closes the
 *   connection with `schema`, or a batch moves the document to another major version of the
 *   schema, the replica is closed (`Replica.close`) and every waiting batch is kept as failed,
 *   but one the sequencer gave a serial already, which is deleted
 * - The batches adopted from the instances that closed are settled once each, as the product hears
 *   (`onAdoptedSettled`): accepted (applied whole or in part), failed (skipped whole, refused for
 *   good, or closed with `schema`), kept (their writer refused as in use three times in a row:
 *   left waiting in the local store for the next instance) or dropped by the product
 *   (`dropAdopted`)
 * - A refusal of the writer id (`collision`: another instance sent other batches under it;
 *   `writerInUse`: another connection holds it) connects again with a new writer id, and once
 *   caught up makes the batches that wait still again under it. The first `writerInUse` in a row
 *   only connects again under the same writer id: its connection before most often holds it, which
 *   the sequencer then closed. A batch another instance wrote under the writer id, seen once caught
 *   up, does as a `collision` before anything is sent
 * - The blocks the batches attach are fetched as the batches come, and a batch is applied once its
 *   blocks are held (`block-gate.ts`), whether it comes with its serial or an acceptance applies it
 *   (an own batch, or one adopted): the batches after it wait for it, and a block that cannot be
 *   fetched stops them there (fetched again after a while), never skipped. Only the blocks of the
 *   batch applied are looked at: the waiting batches of the writer that the replica applies again
 *   over the confirmed state then are not, so a store of blocks keeps the blocks they attach while
 *   they wait (one it let go stops the connection at a block that cannot be read). A block of this
 *   client the sequencer does not hold (`blockMissing`) is put again
 * - A replica that holds nothing opens from the snapshot its welcome names, and any replica from
 *   the one a `reset` names (none: from the empty document), when the source of the blocks reads
 *   the files of a snapshot. The batches of its writer stay as they are, and are sent again once it
 *   caught up. The product may open the document into a state of its own (`openDocument`,
 *   `document-opening.ts`); the connection makes one in memory otherwise. Its hello then names
 *   the capability `openFromSnapshot`, so that the sequencer may send it only the batches after
 *   the snapshot (the protocol, section 12)
 * - The batches of its writer are sent again when the maintenance of the sequencer ends, which it
 *   tells (`maintenance`)
 * - A batch the replica throws at stays due: the connection stops there (`stall`) until it goes on
 *   (`applyDue`), says hello again, or opens a snapshot, so that a replica of an extension that
 *   waits for something is given the batches again once it can apply them
 * - An extension sends messages (`sendMessage`), hears those of a type the protocol does not use
 *   and the batches the connection passes over, and opens a snapshot it names as a reset
 *   (`resetFrom`); the replica checks the manifest of a snapshot and opens from it itself
 *   (`Replica.checkSnapshot`, `Replica.resetFromSnapshot`)
 * - The presence (`presence.ts`) is told when the connection opens and ends, and of what comes
 * - The writers the sequencer numbered are looked up by their numbers, and the numbers by the
 *   writers (`getWriterNumber`, `getWriterByNumber`), in the table of the last connection welcomed
 * - A closed connection stays closed until `connect` is called, and opens then as one that ended:
 *   the same writer says hello, sends what it wrote meanwhile, and shows what it showed before
 * - A listener of the connection, or of its presence, may close it or connect it, as a call from
 *   outside does then: what the connection was doing when it told the listener is left
 * - When the connection ends, it opens again after a while (1 second, twice as long each time up
 *   to 30 seconds, each wait made longer by a random part so that the clients cut off together do
 *   not come back together, and not before the time a closing told), the credential taken again;
 *   a closing that is not retryable closes it, as `close` does. A connection whose credential and
 *   transport take longer together than its time limit counts as one that ended (when no time is
 *   given, 5 seconds for the credential and the time of the transport, `time-limit.ts`). What the
 *   credential, and the address and the socket of the transport (`TransportListener.onError`), throw
 *   is told to the listeners of the errors, with where it came from (`ErrorSource`)
 */

import type { Cache, Page, Value } from '@sakuzu/tabane';
import type { Applied, SkipReason } from './apply.js';
import { type Batch, batchDigest, type SequencedBatch } from './batch.js';
import { BlockGate, type BlockStore } from './block-gate.js';
import { WriterTable } from './compact.js';
import {
  type Abandon,
  blockCaches,
  type DocumentOpening,
  type Finished,
  type GivenBlock,
  memoryOpening,
  OpeningDocument,
  type OpeningHost,
  type Step,
} from './document-opening.js';
import { TsuzuriError } from './errors.js';
import { generateClientWriterId } from './ids.js';
import type { LocalBatchKey, LocalBatchStore } from './local-batch-store.js';
import type { FollowedBatch, Presence, PresenceLink } from './presence.js';
import {
  type AcceptedStamps,
  type AlreadyConfirmedBatch,
  type FailedBatchReason,
  type ReceivedBatch,
  type RefusalReason,
  type Replica,
  type Reshown,
  sharesWriter,
  type WriterChange,
  type WriterChangeReason,
} from './replica.js';
import { extensionsOf } from './schema.js';
import { readSnapshot, type Snapshot, sharedBlocksOf } from './snapshot.js';
import type { RulesState } from './store.js';
import { readStoreBlockInTasks } from './store-files.js';
import { type TaskSlicer, taskSlicer } from './task-slicer.js';
import { DEFAULT_TIMEOUT_MS, withinReach } from './time-limit.js';
import type { Transport, TransportListener } from './transport.js';
import { compareBytes } from './util.js';
import { type Message, PROTOCOL } from './wire.js';

/**
 * Where a connection stopped applying the batches (`Connection.stall`): the replica threw as it
 * received the batch of a serial, or kept as accepted, without applying it, an own batch accepted at
 * it (a replica of an extension that waits for something before it applies batches). The batch and
 * those after it stay due, unapplied, until the connection goes on (`Connection.applyDue`)
 */
export interface Stall {
  /** The serial of the batch, or of the acceptance */
  readonly serial: number;
  /** What the replica threw (undefined for an acceptance it kept) */
  readonly error: unknown;
}

/** A snapshot as the sequencer names it (the protocol, section 11.3) */
export interface SnapshotReference {
  /** The name of its manifest in the store of blocks */
  readonly name: string;
  /** The serial it holds the document at */
  readonly serial: number;
  /** Its summary digest */
  readonly summaryDigest: string;
}

/** The state of a connection */
export type ConnectionStatus =
  /** Opening, or saying hello */
  | 'connecting'
  /** Taking the batches up to the serial of the document */
  | 'catchingUp'
  /** Caught up: the batches of the writer are sent as they are made */
  | 'online'
  /** The connection ended; it opens again after a while */
  | 'offline'
  /** Closed by the client, or by a closing that is not retryable: it opens when `connect` is called */
  | 'closed';

/** Where an error told to the listeners of the errors of a connection came from */
export type ErrorSource =
  /** The credential (`ConnectionOptions.getCredential`) threw or rejected */
  | 'credential'
  /** The transport could not open: its address or its socket threw (`TransportListener.onError`) */
  | 'transport'
  /**
   * A snapshot could not be opened (the replica, or a listener of the reset, failed as it opened
   * too), or the product failed to open it or to give it up (`openDocument`)
   */
  | 'snapshot'
  /** A write of the local store of the batches failed */
  | 'localBatches';

/** What the sequencer said when the connection opened */
export interface Welcome {
  /** The version of the protocol it speaks */
  readonly protocol: string;
  /** The serial of the document then */
  readonly serial: number;
  /** The latest snapshot of the document (null when it has none) */
  readonly snapshot: SnapshotReference | null;
  /** The capabilities it has */
  readonly capabilities: readonly string[];
  /** Its limits: the most bytes of a batch, of a record, of the presence of a writer, 0 for none */
  readonly limits: {
    /** The most bytes of a batch */
    readonly batchBytes: number;
    /** The most bytes of a record */
    readonly recordBytes: number;
    /** The most records of the document */
    readonly records: number;
    /** The most bytes of the presence of a writer */
    readonly presenceBytes: number;
  };
  /** Whether an acceptance means the batch survives a crash of the sequencer */
  readonly durable: boolean;
  /** Whether the connection may write */
  readonly readOnly: boolean;
  /** The message as it came, for what the members above do not tell */
  readonly message: Message;
}

/** A refusal of a batch by the sequencer */
export interface Refusal {
  /** The writer of the batch */
  readonly writer: string;
  /** The number of the batch */
  readonly batchNumber: number;
  /**
   * Whether the batch may be sent again (a refusal that is not retryable is for good). True for an
   * own batch refused with `writerInUse` or `collision`, whatever `message` says: it waits still,
   * and is sent again as it is, or made again under a new writer id with another number. One that
   * cannot be made again is told by {@link Connection.onWriterChange} (`failed`). An adopted batch
   * is told as `message` says: hear {@link Connection.onAdoptedSettled} for what became of it
   */
  readonly retryable: boolean;
  /** Why it was refused */
  readonly reason: RefusalReason;
  /**
   * For a refusal by the rules of the sequencer (`rules`): why it would have skipped the batch
   * whole, as the refusal told (`skipped`, the protocol, section 11.4). Absent otherwise
   */
  readonly skipReason?: SkipReason;
  /**
   * What the shown state may show otherwise, the batch being taken out of it: its records
   * and its rows, and those of the batches that wait which cannot do without it. Absent when it still waits (or is
   * made again under a new writer id), for an adopted batch, and with the rules of an extension
   */
  readonly reshown?: Reshown;
  /** The message as it came (the limit and its values, the reason of the rules) */
  readonly message: Message;
}

/** How a batch adopted from an instance that closed was settled ({@link AdoptedSettlement}) */
export type AdoptedOutcome =
  /**
   * The sequencer accepted it, and it was applied: every operation applied, unchanged or
   * tombstoned (or it was held by the confirmed state already, or the replica was closed with
   * `schema` before its serial came: nothing was applied here). It leaves the local store. What it
   * wrote may not show: a tombstoned operation wrote under a record deleted meanwhile
   */
  | 'accepted'
  /**
   * The sequencer accepted it, and it was applied in part: an operation of another status
   * (skipped alone, its condition failed, or a status of an extension). It leaves the local store
   */
  | 'partial'
  /**
   * Not saved: skipped whole once accepted, refused for good, or waiting when the replica was
   * closed with `schema`. It is put as failed in the local store
   */
  | 'failed'
  /**
   * Not sent by this instance: its writer was refused as in use (`writerInUse`) three times in a
   * row. It stays waiting in the local store, for the next instance to adopt
   */
  | 'kept'
  /** The product gave it up ({@link Connection.dropAdopted}) */
  | 'dropped';

/** A batch adopted from an instance that closed, settled ({@link Connection.onAdoptedSettled}) */
export interface AdoptedSettlement {
  /** The writer id of the instance that closed */
  readonly writer: string;
  /** The number of the batch */
  readonly batchNumber: number;
  /** The batch */
  readonly batch: Batch;
  /** How it was settled */
  readonly outcome: AdoptedOutcome;
  /** Why it was not saved (`failed` only) */
  readonly reason?: FailedBatchReason;
  /** Why the sequencer would have skipped it whole, for a refusal by its rules (`failed` only) */
  readonly skipReason?: SkipReason;
  /**
   * What applying it did, when it was applied here (`accepted` and `partial`; absent for one the
   * confirmed state held already): a `partial` one names the operations not applied
   */
  readonly applied?: Applied;
}

/** The end of a connection the sequencer told (`closing`) */
export interface Closing {
  /**
   * Why (the protocol, section 11.4: `credential`, `permission`, `schema`, `full`, `writerInUse`,
   * and the others). A reason this client does not know is told as the sequencer sent it
   */
  readonly reason: string;
  /**
   * Whether the connection may open again (it is closed when not, as by `close`, but when a
   * listener of the closing closed it or connected it)
   */
  readonly retryable: boolean;
}

/** The options of {@link Connection} */
export interface ConnectionOptions {
  /** The replica it connects */
  readonly replica: Replica;
  /** What carries the messages */
  readonly transport: Transport;
  /** The id of the document */
  readonly document: string;
  /**
   * The credential, taken again before every connection (opaque to the protocol). What it throws
   * or rejects with is told to the listeners of the errors, and the connection opens again after a
   * while
   */
  getCredential(): string | Promise<string>;
  /**
   * The longest wait of a connection, from when the credential is asked until the transport opened
   * (ms): the transport is given what the credential left of it (`Transport.open`), and one that
   * takes longer counts as a connection that ended. When omitted, the credential is waited for 5
   * seconds (`DEFAULT_TIMEOUT_MS`), and the transport for its own time
   */
  readonly timeoutMs?: number;
  /**
   * The capabilities this client uses. The connection alone decides `openFromSnapshot`: it adds
   * it when the source of the blocks reads the files of a snapshot, and drops it from these
   * otherwise
   */
  readonly capabilities?: readonly string[];
  /** The presence of the writers of the document */
  readonly presence?: Presence;
  /** The blocks of the document: those the batches attach, and the files of the snapshots */
  readonly blocks?: BlockStore;
  /** Where the batches of the writer wait until they have their serials */
  readonly localBatches?: LocalBatchStore;
  /**
   * The waiting batches of the instances that closed, which this instance sends under their
   * writers (`adopt`): it holds the lock of their local store. Each is settled once
   * (`Connection.onAdoptedSettled`); those not settled when the instance closes stay waiting in the
   * local store
   */
  readonly adopted?: readonly Batch[];
  /**
   * Opens the document from a snapshot (null: from the empty document) into a state of the
   * product's own. When omitted, the connection makes a state in memory.
   */
  openDocument?(snapshot: Snapshot | null): DocumentOpening;
  /** Runs a task once a time has passed (`setTimeout` when omitted) */
  setTimer?(task: () => void, ms: number): void;
  /**
   * Tells when a task used its time: the batches due, the records to be folded and the files of a
   * snapshot left then go to another task (`taskSlicer` when omitted, shared by the thread)
   */
  readonly slicer?: TaskSlicer;
  /** The time the writer claims a batch was made (`Date.now` when omitted) */
  getNow?(): number;
}

/** What waits for its turn in the order of the serials */
type Due =
  | { readonly batch: SequencedBatch }
  | {
      readonly accepted: {
        readonly writer: string;
        readonly batchNumber: number;
        readonly stamps: AcceptedStamps;
      };
    };

/**
 * Where a connection is once it told what is outside it (a listener of its own, or its presence):
 * a listener may close it or connect it
 */
type Told =
  /** Where it was: what it was doing goes on */
  | 'same'
  /** The connection of then is over (it was closed, or it ended): what it was doing is left */
  | 'ended'
  /** Its status changed (it was connected): what it was doing is left */
  | 'moved';

/** The longest wait before connecting again (ms) */
const MAX_DELAY = 30_000;

/**
 * The most records of the confirmed state that wait to be folded while batches are applied: they
 * take about 24 MB
 */
const MOST_UNFOLDED = 8192;

/** The wait after the last batch before the records left are folded (ms) */
const FOLD_AFTER = 1000;

/** The reasons of a refusal of the writer id of the replica */
const WRITER_REFUSALS: ReadonlySet<string> = new Set(['collision', 'writerInUse']);

/**
 * The refusals `writerInUse` in a row of the batches of an adopted writer after which the connection
 * sends them no more (they are kept for the next instance)
 */
const ADOPTED_IN_USE_TRIES = 3;

/** The statuses of the operations of a batch applied whole (the others leave it applied in part) */
const WHOLE_STATUSES: ReadonlySet<string> = new Set(['applied', 'unchanged', 'tombstoned']);

/**
 * The capability a hello names when the replica opens from the snapshot its welcome names (the
 * protocol, section 12)
 */
const OPEN_FROM_SNAPSHOT = 'openFromSnapshot';

/** The members of an acceptance the protocol names */
const ACCEPTED_MEMBERS: ReadonlySet<string> = new Set(['type', 'writer', 'batchNumber', 'serial']);

function count(v: Value | undefined): number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0;
}

/** The limits of a welcome, 0 for one it does not tell */
function limitsOf(v: Value | undefined): Welcome['limits'] {
  const o =
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? (v as Readonly<Record<string, Value>>)
      : {};
  return {
    batchBytes: count(o.batchBytes),
    recordBytes: count(o.recordBytes),
    records: count(o.records),
    presenceBytes: count(o.presenceBytes),
  };
}

/** The snapshot a message names (null for none) */
function snapshotOf(value: Value | undefined): SnapshotReference | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { name, serial, summaryDigest } = value as Readonly<Record<string, Value>>;
  if (typeof name !== 'string' || typeof serial !== 'number' || typeof summaryDigest !== 'string') {
    return null;
  }
  return { name, serial, summaryDigest };
}

/** The snapshot a manifest file holds: it rejects when it is not a manifest of the one named */
async function manifestOf(file: Uint8Array, reference: SnapshotReference): Promise<Snapshot> {
  const snapshot = await readSnapshot(file);
  if (snapshot.serial !== reference.serial || snapshot.summaryDigest !== reference.summaryDigest) {
    throw new Error(`the manifest ${reference.name} is not of the snapshot named`);
  }
  return snapshot;
}

/** A block read from its file: its row blocks, and its caches */
interface BlockRead {
  readonly rowBlocks: readonly Page[];
  readonly caches: readonly Cache[];
}

/** The time a closing tells to wait before connecting again, in ms: 0 when it tells none */
function waitOf(after: Value | undefined): number {
  return typeof after === 'number' && Number.isFinite(after) && after > 0 ? after : 0;
}

/** What the credential threw or rejected with, apart from a credential that did not come in time */
class CredentialFailure {
  readonly error: unknown;

  constructor(error: unknown) {
    this.error = error;
  }
}

function batchKey(writer: string, batchNumber: number): string {
  return `${writer}/${batchNumber}`;
}

function keyOf(batch: LocalBatchKey): string {
  return batchKey(batch.writer, batch.batchNumber);
}

/** The reason a refusal by the rules tells (`skipped`), undefined when it tells none */
function skipReasonOf(skipped: Value | undefined): SkipReason | undefined {
  if (skipped === null || typeof skipped !== 'object' || Array.isArray(skipped)) return undefined;
  const reason = (skipped as Readonly<Record<string, Value>>).reason;
  return typeof reason === 'string' && reason !== '' ? (reason as SkipReason) : undefined;
}

/** A connection of a replica to a sequencer */
export class Connection {
  readonly #options: ConnectionOptions;
  readonly #replica: Replica;
  readonly #setTimer: (task: () => void, ms: number) => void;
  readonly #slicer: TaskSlicer;
  readonly #due = new Map<number, Due>();
  /**
   * The batches asked for that may still come: those after `from`, up to the first due then (`to`),
   * or up to the serial of the welcome (null, for the hello, until the replica has it)
   */
  #asked: { readonly from: number; readonly to: number | null } | null = null;
  readonly #statusListeners = new Set<(status: ConnectionStatus) => void>();
  readonly #noticeListeners = new Set<(body: Value) => void>();
  readonly #refusalListeners = new Set<(refusal: Refusal) => void>();
  readonly #resetListeners = new Set<(snapshot: SnapshotReference | null) => void>();
  readonly #readOnlyListeners = new Set<(readOnly: boolean) => void>();
  readonly #closingListeners = new Set<(closing: Closing) => void>();
  readonly #receivedListeners = new Set<(received: ReceivedBatch) => void>();
  readonly #alreadyConfirmedListeners = new Set<(confirmed: AlreadyConfirmedBatch) => void>();
  readonly #writerListeners = new Set<(change: WriterChange) => void>();
  readonly #errorListeners = new Set<(error: unknown, source: ErrorSource) => void>();
  readonly #stallListeners = new Set<(stall: Stall | null) => void>();
  readonly #messageListeners = new Set<(message: Message) => void>();
  readonly #passedListeners = new Set<(batches: readonly SequencedBatch[]) => void>();
  readonly #maintenanceListeners = new Set<(on: boolean) => void>();
  readonly #adoptedSettledListeners = new Set<(settlement: AdoptedSettlement) => void>();
  readonly #adoptedWaitingListeners = new Set<(count: number) => void>();
  readonly #gate: BlockGate;
  /** Where the connection stopped applying the batches (null while it applies them) */
  #stall: Stall | null = null;
  /** Whether the batches due are being applied now */
  #applying = false;
  /** Whether the sequencer takes no batches, as it told last (`maintenance`) */
  #maintenance = false;
  #readOnly = false;
  #status: ConnectionStatus = 'offline';
  #welcome: Welcome | null = null;
  /** The connection (its session) the sequencer welcomed last: a message is sent on it only */
  #welcomedIn = -1;
  /** The serial of the document the welcome told (caught up once the replica has it) */
  #target = 0;
  #attempt = 0;
  /** The time the last closing told to wait before connecting again (ms) */
  #after = 0;
  /**
   * The document being opened: the batches wait until it is open, and what comes of the serials
   * its snapshot holds is left. It is the one of the connection of now, until it ends, the
   * connection is over, or the next reset comes; it is taken away here and marked ended at once
   * (`#endOpening`), so one that did not end is always the one here
   */
  #opening: OpeningDocument | null = null;
  /**
   * The number of the connection of now, one more when a transport is opened, when a connection
   * ends and when it is closed: what began under an earlier one (a wait before connecting again, a
   * credential being asked, a transport or a snapshot being opened) is left
   */
  #session = 0;
  /** The batches of the writer of the replica sent on this connection, by number */
  readonly #sent = new Set<number>();
  /** The waiting batches of the replica put in the local store, by `writer/number` */
  readonly #kept = new Map<string, Batch>();
  /** The batches kept for their writer (`Replica.failed`), already put in the local store */
  #failedKept = 0;
  /**
   * The waiting batches of the instances that closed, by `writer/number`, until they are settled
   * ({@link onAdoptedSettled})
   */
  readonly #adopted = new Map<string, Batch>();
  /** Those sent on this connection */
  readonly #adoptedSent = new Set<string>();
  /**
   * The refusals `writerInUse` in a row of each adopted writer, since one of its batches was
   * accepted
   */
  readonly #adoptedInUse = new Map<string, number>();
  /**
   * Whether the connection of now is the one opened at once, under the same writer id, after a batch
   * was refused with `writerInUse`: such a refusal on it makes the replica take another id
   */
  #sameWriterAgain = false;
  /** Whether the next connection is one ({@link #sameWriterAgain}) */
  #triesSameWriter = false;
  /** Whether the rest of what is due goes on in another task */
  #goesOnLater = false;
  /** The number of the last wait before the records left are folded: one more ends those before */
  #foldTurn = 0;
  /** The confirmed state whose records could not be folded (`foldRecords` threw): they are left */
  #unfoldable: RulesState | null = null;
  /**
   * The writer id the replica is to take, and why: the connection names it already, and the batches
   * that wait are made again under it once the replica caught up. Until then one the sequencer took
   * under the writer id before comes with the others, and waits no more. Null for none
   */
  #nextWriter: { readonly writer: string; readonly reason: WriterChangeReason } | null = null;
  /** The writer id the hello of the last connection named */
  #named: string | null = null;
  /** Whether the next presence sent again follows the batches made again under a new writer id */
  #remade = false;
  /**
   * The table of the writers of the sequencer (the protocol, section 11.8) the lookups answer
   * from: the one of the last connection welcomed, kept after it ended until the next welcome
   * (empty before the first)
   */
  #writers = new WriterTable();
  /** How a document being opened calls the product: as a listener is called */
  readonly #host: OpeningHost = {
    call: (f) => this.#tell(f) === 'same',
    abandonThrew: (error) => {
      this.#tellError(error, 'snapshot');
    },
  };

  constructor(options: ConnectionOptions) {
    this.#options = options;
    this.#replica = options.replica;
    this.#slicer = options.slicer ?? taskSlicer;
    this.#setTimer = options.setTimer ?? ((task, ms) => setTimeout(task, ms));
    // Applied again as blocks come, out of a promise or a timer: what the replica throws then is
    // told to the listeners of the stop (written to the console when none hears it), as nothing
    // would catch it
    this.#gate = new BlockGate(options.blocks ?? null, () => this.#apply(false), this.#setTimer);
    for (const b of options.adopted ?? []) {
      if (b.writer !== this.#replica.writer)
        this.#adopted.set(batchKey(b.writer, b.batchNumber), b);
    }
  }

  /** The state of the connection */
  get status(): ConnectionStatus {
    return this.#status;
  }

  /** What the sequencer said in its welcome (null before one) */
  get welcome(): Welcome | null {
    return this.#welcome;
  }

  /** Whether the connection may not write, as the sequencer told it last; false before a welcome */
  get readOnly(): boolean {
    return this.#readOnly;
  }

  /**
   * Whether the sequencer takes no batches now, as it told last (`maintenance`, the protocol,
   * section 11.4): false before it told it, and again once the connection closed or ended and once
   * a new connection says hello (a sequencer still in maintenance tells it again)
   */
  get maintenance(): boolean {
    return this.#maintenance;
  }

  /**
   * Where the connection stopped applying the batches, null while it applies them. When the
   * replica throws as it receives a batch (a replica of an extension that waits for something
   * before it applies batches), the connection keeps the batch due and stops there: the batches
   * that come after it are kept due, unapplied, and the replica is not given the batch again until
   * the connection goes on ({@link applyDue}), says hello on a new connection, or opens a
   * snapshot (a `reset`, or {@link resetFrom}). An own batch accepted at the next serial that the
   * replica keeps as accepted without applying it stops it so too. The connection tells once that
   * it stopped, with what the replica threw ({@link subscribeStall}). When none hears it, that is
   * thrown out of the message, to the transport: out of the message of a transport over a
   * WebSocket, it leaves the handler of the frame, and the frames the transport holds already, not
   * read yet, are read as the next frame comes. A batch due that the replica throws at as soon as
   * it opened from a snapshot is written to the console when none hears it: the opening did not fail
   */
  get stall(): Stall | null {
    return this.#stall;
  }

  /**
   * Hears that the connection stopped applying the batches (its {@link stall}), and that it applies
   * them again (null): once each. A listener does not call {@link applyDue}: it goes on once the
   * replica can apply them, outside the listener
   */
  subscribeStall(listener: (stall: Stall | null) => void): () => void {
    return subscribe(this.#stallListeners, listener);
  }

  /** Hears the changes of the maintenance the sequencer tells ({@link maintenance}) */
  subscribeMaintenance(listener: (on: boolean) => void): () => void {
    return subscribe(this.#maintenanceListeners, listener);
  }

  /**
   * Hears the messages of a type the protocol does not use, which an extension adds (the protocol,
   * section 22), as they come: the connection does nothing else with them
   */
  onMessage(listener: (message: Message) => void): () => void {
    return subscribe(this.#messageListeners, listener);
  }

  /**
   * Hears the batches of a `batches` the connection passes over, in their order: those of the
   * serials the replica has (those of the snapshot being opened, while one is), which it does not
   * apply. An extension reads in them what the replica needs of the batches it applied before
   * (those it asked for with `catchUp`)
   */
  onPassedBatches(listener: (batches: readonly SequencedBatch[]) => void): () => void {
    return subscribe(this.#passedListeners, listener);
  }

  /**
   * Sends a message on the connection of now, while it is caught up or catches up (as the presence
   * sends): a message of an extension (the protocol, section 22), or a `catchUp`. Whether it was
   * sent: false while the connection is not welcomed, or is closed or ended
   */
  sendMessage(message: Message): boolean {
    if (this.#welcomedIn !== this.#session) return false;
    if (this.#status !== 'online' && this.#status !== 'catchingUp') return false;
    if (message.type === 'catchUp' && typeof message.serial === 'number') {
      // With nothing due, no gap is known that the answer fills: the next one is asked for
      const to = this.#firstDue();
      if (to !== null) this.#asked = { from: message.serial, to };
    }
    this.#options.transport.send(message);
    return true;
  }

  /**
   * Goes on applying the batches due after the connection stopped ({@link stall}): once the
   * replica can apply them again (an extension that gave it what it waited for). The batch it
   * stopped at is given to the replica again. What the replica throws is not thrown out of it:
   * the connection stops there again, and tells it with what the replica threw (written to the
   * console when no listener hears it). What a listener of the received batches throws goes out
   * of it, as out of a message. Called while the batches are being applied (from a listener of
   * the received batches, for instance), it only lets them go on
   */
  applyDue(): void {
    if (this.#setStall(null) !== 'same') return;
    if (this.#applying) return;
    this.#apply(false);
  }

  /**
   * Opens the replica from a snapshot an extension names, as when the sequencer tells a `reset`
   * (the product opens the document, `openDocument`, and the listeners of the reset are told), on
   * the connection of now: what is due after the serial of the snapshot stays due, the status and
   * the serial the connection catches up to stay as they are, and the connection goes on applying
   * the batches if it had stopped ({@link stall}). The batches between the snapshot and those due
   * are not asked for: the extension asks for them (`catchUp`, {@link sendMessage}) once the
   * listeners of the reset are told. Refused (false) while a snapshot is being opened, and while
   * the connection is not caught up nor catching up
   */
  resetFrom(snapshot: SnapshotReference): boolean {
    if (this.#opening !== null) return false;
    if (this.#status !== 'online' && this.#status !== 'catchingUp') return false;
    this.#openDocument(snapshot);
    return true;
  }

  /**
   * The number of a writer in the table of the writers of the sequencer (the protocol, section
   * 11.8), null when the table does not have it: the table is that of the last connection
   * welcomed, the writers its messages named so far, kept after the connection ended until the
   * next welcome; before the first welcome it is empty. When the sequencer keeps one table for the
   * document, the numbers are those of the document; otherwise they are those of that connection
   * alone. A writer looked up is not added to the table
   */
  getWriterNumber(writer: string): number | null {
    return this.#writers.getNumber(writer) ?? null;
  }

  /**
   * The writer of a number in the table of the writers of the sequencer, as
   * {@link getWriterNumber} has it: null when the table has no writer of that number, and for a
   * number that is not an integer from 0
   */
  getWriterByNumber(number: number): string | null {
    if (!Number.isInteger(number) || number < 0) return null;
    return this.#writers.ids[number] ?? null;
  }

  /**
   * The batches adopted from the instances that closed (`ConnectionOptions.adopted`) not settled
   * yet: they wait for the sequencer, and are not shown before it accepts them
   */
  get adoptedWaitingCount(): number {
    return this.#adopted.size;
  }

  /** Hears the changes of {@link adoptedWaitingCount}, with the count then */
  subscribeAdoptedWaitingCount(listener: (count: number) => void): () => void {
    return subscribe(this.#adoptedWaitingListeners, listener);
  }

  /**
   * Hears that a batch adopted from an instance that closed was settled, once for each: accepted,
   * applied whole or in part, failed, kept for the next instance, or dropped
   * ({@link AdoptedOutcome}). The local store was written then (`delete`, `putFailed`,
   * `putDropped`; nothing for `kept`), and {@link adoptedWaitingCount} counts one less. A batch the
   * instance closes before it is settled stays waiting in the local store, for the next instance
   */
  onAdoptedSettled(listener: (settlement: AdoptedSettlement) => void): () => void {
    return subscribe(this.#adoptedSettledListeners, listener);
  }

  /**
   * Gives up a batch adopted from an instance that closed, not settled yet (a product that cannot
   * put a block it attaches): it is not sent, the local store is told (`putDropped`; a store
   * without it keeps the batch waiting) and it settles as `dropped`. Whether it was: false for a
   * batch not adopted or settled already, and for one sent on the connection of now whose answer
   * has not come (the sequencer may take it; a refusal to send again lets it be dropped)
   *
   * The connection knows only what it sent itself. A batch the instance before sent, or an earlier
   * connection of this one, may have been taken by the sequencer, its acceptance lost as the
   * connection ended: dropped, it settles as `dropped` all the same, and is put so in the store,
   * while the document holds it (the catch-up applies it as a batch of another writer). The
   * connection does not mend that later. A product that must not drop a batch the sequencer took
   * lets the connection send it first: the sequencer answers a batch it took with its acceptance
   * before it checks the blocks (the protocol, section 11.5), so a refusal to send again
   * (`blockMissing`, heard by `onRefusal`) says it was not taken, and it may be dropped
   * then
   */
  dropAdopted(writer: string, batchNumber: number): boolean {
    const key = batchKey(writer, batchNumber);
    const batch = this.#adopted.get(key);
    if (!batch || this.#adoptedSent.has(key)) return false;
    this.#settleAdopted(batch, 'dropped');
    return true;
  }

  /** Hears the changes of the state of the connection */
  subscribeStatus(listener: (status: ConnectionStatus) => void): () => void {
    return subscribe(this.#statusListeners, listener);
  }

  /** Hears the changes of the read-only of the connection */
  subscribeReadOnly(listener: (readOnly: boolean) => void): () => void {
    return subscribe(this.#readOnlyListeners, listener);
  }

  /** Hears the ends of the connection the sequencer tells (`closing`) */
  onClosing(listener: (closing: Closing) => void): () => void {
    return subscribe(this.#closingListeners, listener);
  }

  /** Hears the messages of the operator (`notice`) */
  onNotice(listener: (body: Value) => void): () => void {
    return subscribe(this.#noticeListeners, listener);
  }

  /** Hears the refusals of batches */
  onRefusal(listener: (refusal: Refusal) => void): () => void {
    return subscribe(this.#refusalListeners, listener);
  }

  /**
   * Hears that the replica opened from a snapshot (null: from the empty document): the product
   * shows every record again
   */
  onReset(listener: (snapshot: SnapshotReference | null) => void): () => void {
    return subscribe(this.#resetListeners, listener);
  }

  /** Hears what receiving each batch with its serial did, in the order of the serials */
  onReceived(listener: (received: ReceivedBatch) => void): () => void {
    return subscribe(this.#receivedListeners, listener);
  }

  /**
   * Hears that an own batch left the waiting ones with nothing received: a snapshot the replica
   * opened from holds it ({@link onReset}, told before). When its acceptance came after the
   * opening, `reshown` names what the product draws again
   */
  onAlreadyConfirmed(listener: (confirmed: AlreadyConfirmedBatch) => void): () => void {
    return subscribe(this.#alreadyConfirmedListeners, listener);
  }

  /**
   * Hears that the replica took a new writer id, the batches that waited still made again under it:
   * once caught up on the connection that names it
   */
  onWriterChange(listener: (change: WriterChange) => void): () => void {
    return subscribe(this.#writerListeners, listener);
  }

  /**
   * Hears what failed, and where it came from: the credential, the address and the socket of the
   * transport, an opening of a snapshot, a write of the local store. A listener may close the
   * connection
   */
  onError(listener: (error: unknown, source: ErrorSource) => void): () => void {
    return subscribe(this.#errorListeners, listener);
  }

  /**
   * Opens the connection, a closed one too: after a close, the waits before connecting again count
   * from the shortest again. A document being opened into a state of the product is abandoned as
   * `DocumentOpening` tells
   */
  connect(): void {
    if (this.#status === 'connecting') return;
    if (this.#setStatus('connecting') !== 'same') return;
    void this.#open();
  }

  /**
   * Closes the connection until `connect` is called: nothing opens meanwhile, and what was begun
   * before (a wait before connecting again, a credential being asked, a transport or a snapshot
   * being opened) is left, and the batches that waited for their turn are forgotten, with the wait
   * before a block that failed is fetched again (a block being fetched is fetched to its end, and
   * held). What the writer shows in the presence is kept, and
   * sent when the connection opens again (a writer that leaves the document calls
   * `Presence.leave` first); the sequencer tells the others the writer is gone once its connection
   * ended. A document being opened into a state of the product is abandoned (`DocumentOpening`)
   */
  close(): void {
    if (this.#status === 'closed') return;
    // Ended first: what the transport tells as it closes is left
    const left = this.#endSession();
    try {
      this.#attempt = 0;
      this.#after = 0;
      this.#foldTurn++;
      this.#triesSameWriter = false;
      this.#gate.forgetFailures();
      this.#options.transport.close();
      // Told once closed: a listener may connect it again, and the presence is told all the same
      this.#setStatus('closed');
      this.#setMaintenance(false);
      this.#tell(() => this.#options.presence?.disconnect());
    } finally {
      // Abandoned last, whatever a listener did or threw
      left?.();
    }
  }

  /**
   * Keeps the batches the replica made in the local store, and sends those not sent yet once
   * caught up (a product calls it after it writes)
   */
  sendWaiting(): void {
    this.#keep();
    if (this.#status !== 'online') return;
    const time = (this.#options.getNow ?? Date.now)();
    for (const [key, batch] of this.#adopted) {
      if (this.#adoptedSent.has(key)) continue;
      this.#adoptedSent.add(key);
      this.#sendBatch(batch, time);
    }
    for (const batch of this.#replica.takeOutgoing()) {
      this.#sent.add(batch.batchNumber);
      this.#sendBatch(batch, time);
    }
  }

  #sendBatch(batch: Batch, time: number): void {
    this.#options.transport.send({
      ...(batch as unknown as Readonly<Record<string, Value>>),
      type: 'batch',
      operations: batch.operations as unknown as Value,
      ...(batch.previousWriters && { previousWriters: [...batch.previousWriters] }),
      time,
    });
  }

  /**
   * Keeps the local store as the batches of the replica are, once each: a batch that waits is put,
   * one put that no longer waits is deleted (dropped before it was sent: one that has its serial
   * was deleted when it came, and one kept for the writer is not), and one kept for the writer is
   * put as failed, after the deletes, in place of its row
   */
  #keep(): void {
    const store = this.#options.localBatches;
    if (!store) return;
    this.#failedLeave();
    const waiting = this.#replica.waiting;
    for (const batch of waiting) {
      const key = keyOf(batch);
      if (this.#kept.has(key)) continue;
      this.#kept.set(key, batch);
      this.#store(store.put(batch));
    }
    // Every waiting batch is kept now: one more kept no longer waits
    if (this.#kept.size > waiting.length) {
      const live = new Set(waiting.map(keyOf));
      for (const [key, batch] of [...this.#kept]) {
        if (live.has(key)) continue;
        this.#kept.delete(key);
        this.#store(store.delete(batch.writer, batch.batchNumber));
      }
    }
    this.#keepFailed(store);
  }

  /** The batches kept for the writer and not put in the local store yet leave those that wait */
  #failedLeave(): void {
    const failed = this.#replica.failed;
    for (let i = this.#failedKept; i < failed.length; i++) {
      const f = failed[i];
      if (f) this.#kept.delete(keyOf(f.batch));
    }
  }

  /** Puts in the local store the batches kept for the writer since, in their order */
  #keepFailed(store: LocalBatchStore): void {
    const failed = this.#replica.failed;
    for (; this.#failedKept < failed.length; this.#failedKept++) {
      const f = failed[this.#failedKept];
      if (f) this.#store(store.putFailed(f));
    }
  }

  /**
   * A batch of the replica, or one adopted, has its serial, and the confirmed state reached it: it
   * leaves the local store (`LocalBatchStore.accept`), where a connection before may have put it too
   *
   * @param applied - What applying it did (undefined: a snapshot the replica opened from holds it)
   */
  #leaveStore(batch: Batch, serial: number, applied?: Applied): void {
    this.#kept.delete(keyOf(batch));
    const store = this.#options.localBatches;
    if (!store) return;
    this.#store(
      store.accept?.(batch, serial, applied) ?? store.delete(batch.writer, batch.batchNumber),
    );
  }

  /** A write of the local store: what fails is told */
  #store(write: Promise<void>): void {
    write.catch((error: unknown) => this.#tellError(error, 'localBatches'));
  }

  async #open(): Promise<void> {
    // A close, or an end, while the credential is asked leaves this opening
    const begun = this.#session;
    const timeoutMs = this.#options.timeoutMs;
    const asked = performance.now();
    let credential: string;
    try {
      credential = await withinReach(
        this.#askCredential(),
        'the credential',
        timeoutMs ?? DEFAULT_TIMEOUT_MS,
      );
    } catch (error) {
      if (this.#session !== begun) return;
      // What the credential threw is told; one that did not come in time failed in nothing
      if (error instanceof CredentialFailure) this.#tellError(error.error, 'credential');
      // Left when a listener closed it (the session of then is over)
      this.#ended(begun);
      return;
    }
    if (this.#session !== begun) return;
    // The transport waits for what the credential left of the time (none left: it did not come in
    // time)
    const left = timeoutMs === undefined ? undefined : timeoutMs - (performance.now() - asked);
    if (left !== undefined && left <= 0) {
      this.#ended(begun);
      return;
    }
    const session = ++this.#session;
    this.#sameWriterAgain = this.#triesSameWriter;
    this.#triesSameWriter = false;
    // A document the connection before was opening is left (a connect came meanwhile)
    if (!this.#leave()) return;
    // The table of the writers of the sequencer starts again with each transport, as its codec
    // does: it holds the writers that came before the welcome too, and the lookups answer from it
    // once the welcome came
    const writers = new WriterTable();
    const listener: TransportListener = {
      onOpen: () => {
        if (this.#session === session) this.#hello(credential);
      },
      onMessage: (message, _bytes, added) => {
        if (this.#session !== session) return;
        // A listener told of the message finds the writers it added
        writers.add(added);
        if (message.type === 'welcome') this.#writers = writers;
        this.#message(message);
      },
      onError: (error) => {
        if (this.#session === session) this.#tellError(error, 'transport');
      },
      onClose: () => this.#ended(session),
    };
    this.#options.transport.open(listener, left);
  }

  /** The credential, asked now: what it throws or rejects with comes as a {@link CredentialFailure} */
  #askCredential(): Promise<string> {
    try {
      return Promise.resolve(this.#options.getCredential()).catch((error: unknown) => {
        throw new CredentialFailure(error);
      });
    } catch (error) {
      return Promise.reject(new CredentialFailure(error));
    }
  }

  #hello(credential: string): void {
    this.#named = this.#nextWriter?.writer ?? this.#replica.writer;
    this.#attempt = 0;
    this.#due.clear();
    this.#sent.clear();
    // Again: a connection opened over one that is open ends no session, and a listener told as one
    // ended may have marked some
    this.#adoptedSent.clear();
    // A new connection applies the batches it is sent, the sequencer in maintenance telling it again
    if (this.#setStall(null) !== 'same') return;
    if (this.#setMaintenance(false) !== 'same') return;
    this.#asked = { from: this.#replica.confirmed.serial, to: null };
    const schema = this.#replica.schema;
    const adopt = [...new Set([...this.#adopted.values()].map((b) => b.writer))];
    this.#options.transport.send({
      type: 'hello',
      protocol: PROTOCOL,
      document: this.#options.document,
      writer: this.#named,
      ...(adopt.length > 0 && { adopt }),
      seen: this.#replica.confirmed.serial,
      schema: { name: schema.name, version: schema.version },
      capabilities: this.#helloCapabilities(),
      credential,
    });
  }

  /**
   * The capabilities a hello names: those of the options, and `openFromSnapshot` when the source
   * of the blocks reads the files of a snapshot. That is the condition on which a replica that
   * holds nothing opens from the snapshot its welcome names (`#welcomed`), and it never builds the
   * document from the batches then: a snapshot it cannot read yet is read again, or ends the
   * connection. The source is the one of the connection for its life, so what the hello names
   * and what the replica does agree. The connection alone decides `openFromSnapshot`: the options
   * name it or not, it is named on that condition only
   */
  #helloCapabilities(): string[] {
    const capabilities = (this.#options.capabilities ?? []).filter((c) => c !== OPEN_FROM_SNAPSHOT);
    if (this.#gate.readsFiles) capabilities.push(OPEN_FROM_SNAPSHOT);
    return capabilities;
  }

  #message(m: Message): void {
    switch (m.type) {
      case 'welcome':
        this.#welcomed(m);
        return;
      case 'batches': {
        const came: SequencedBatch[] = [];
        const passedOver: SequencedBatch[] = [];
        const passed = this.#opening?.serial ?? this.#replica.confirmed.serial;
        for (const batch of (m.batches ?? []) as unknown as SequencedBatch[]) {
          if (batch.serial <= passed) {
            passedOver.push(batch);
            continue;
          }
          this.#due.set(batch.serial, { batch });
          came.push(batch);
        }
        // The blocks they attach are fetched now, before their turn
        this.#gate.want(came);
        if (passedOver.length > 0 && this.#passedListeners.size > 0) {
          const told = this.#tell(() => {
            for (const listener of [...this.#passedListeners]) {
              try {
                listener(passedOver);
              } catch (error) {
                console.error('Error in a listener of the batches passed over:', error);
              }
            }
          });
          if (told !== 'same') return;
        }
        this.#apply();
        return;
      }
      case 'accepted': {
        const stamps = this.#stampsOf(m);
        const accepted = {
          writer: m.writer as string,
          batchNumber: m.batchNumber as number,
          stamps,
        };
        const serial = m.serial as number;
        const due: Due = { accepted };
        // The batch itself may have come before, with the others of the log
        if (!this.#due.has(serial)) this.#due.set(serial, due);
        // The blocks its batch attaches are fetched now, before its turn, as for those of
        // `batches`: not for a serial passed (a snapshot being opened holds it, or it is old),
        // whose batch is not applied
        if (serial > (this.#opening?.serial ?? this.#replica.confirmed.serial)) {
          const batch = this.#batchOf(due);
          if (batch) this.#gate.want([batch]);
        }
        this.#apply();
        return;
      }
      case 'refused':
        this.#refused(m);
        return;
      case 'reset': {
        // The batches due are left: the sequencer sends those after the snapshot again. The
        // acceptances stay, as no message tells them again: those of the serials the snapshot
        // holds are given once it opened (`#passedAcceptances`), so that the batch they accept,
        // own or adopted, waits no more
        for (const [serial, due] of [...this.#due]) if ('batch' in due) this.#due.delete(serial);
        if (this.#setStall(null) !== 'same') return;
        if (this.#status === 'online') this.#target = snapshotOf(m.snapshot)?.serial ?? 0;
        if (this.#setStatus('catchingUp') !== 'same') return;
        void this.#openDocument(snapshotOf(m.snapshot));
        return;
      }
      case 'presence':
        this.#tell(() => this.#options.presence?.receive(m));
        return;
      case 'notice':
        this.#tell(() => {
          for (const listener of [...this.#noticeListeners]) {
            try {
              listener(m.body ?? null);
            } catch (error) {
              console.error('Error in a listener of the notices:', error);
            }
          }
        });
        return;
      case 'permission':
        this.#permission(m.readOnly === true);
        return;
      case 'maintenance':
        this.#setMaintenance(m.on === true);
        if (m.on !== true) this.sendWaiting();
        return;
      case 'closing': {
        const closing: Closing = {
          reason: typeof m.reason === 'string' ? m.reason : '',
          retryable: m.retryable === true,
        };
        this.#after = waitOf(m.retryAfter);
        // The schema of the replica is not of the document: what waits is kept for its writer,
        // before the listeners are told
        if (!closing.retryable && closing.reason === 'schema') this.#closeSchema();
        const told = this.#tell(() => {
          for (const listener of [...this.#closingListeners]) listener(closing);
        });
        if (!closing.retryable) {
          // Closed as by `close`, but where a listener closed it or connected it
          if (told === 'same') this.close();
          return;
        }
        // Another connection holds the writer id: the next one names a new one, whatever a listener
        // did
        if (closing.reason === 'writerInUse') this.#leaveWriter('writerInUse');
        return;
      }
      default:
        // A message of a type the protocol does not use is told to its listeners (an extension
        // reads it), and left otherwise
        this.#tell(() => {
          for (const listener of [...this.#messageListeners]) {
            try {
              listener(m);
            } catch (error) {
              console.error('Error in a listener of the messages:', error);
            }
          }
        });
        return;
    }
  }

  /** What an acceptance holds of the members an extension of the schema adds to a batch */
  #stampsOf(m: Message): AcceptedStamps {
    const stamped = extensionsOf(this.#replica.schema).stampedMembers;
    const out: Record<string, Value> = {};
    for (const [k, v] of Object.entries(m)) {
      if (!ACCEPTED_MEMBERS.has(k) && stamped.includes(k)) out[k] = v;
    }
    return out;
  }

  #welcomed(m: Message): void {
    const capabilities = Array.isArray(m.capabilities)
      ? (m.capabilities as readonly Value[]).filter((c): c is string => typeof c === 'string')
      : [];
    const welcome: Welcome = {
      protocol: typeof m.protocol === 'string' ? m.protocol : '',
      serial: typeof m.serial === 'number' ? m.serial : 0,
      snapshot: snapshotOf(m.snapshot),
      capabilities,
      limits: limitsOf(m.limits),
      durable: m.durable === true,
      readOnly: m.readOnly === true,
      message: m,
    };
    this.#welcome = welcome;
    this.#welcomedIn = this.#session;
    this.#target = welcome.serial;
    // The batches the writer makes keep within the limit the sequencer tells
    this.#replica.batchBytes = welcome.limits.batchBytes;
    if (this.#permission(welcome.readOnly) !== 'same') return;
    if (this.#setStatus('catchingUp') !== 'same') return;
    // The presence forgets the others it held (a connect while open goes to its next welcome with
    // no end): a listener of the presence may close or connect it
    const told = this.#tell(() =>
      this.#options.presence?.connect(this.#presenceLink(), {
        passedOn: capabilities.includes('presence'),
        limit: welcome.limits.presenceBytes,
      }),
    );
    if (told !== 'same') return;
    // A replica above the serial of the document waits for its reset
    if (this.#replica.confirmed.serial > this.#target) return;
    const snapshot = welcome.snapshot;
    if (
      this.#replica.confirmed.serial === 0 &&
      snapshot &&
      snapshot.serial > 0 &&
      this.#gate.readsFiles
    ) {
      void this.#openDocument(snapshot);
      return;
    }
    this.#catchUp();
  }

  /** The link the presence sends through */
  #presenceLink(): PresenceLink {
    const session = this.#session;
    return {
      send: (message) => {
        if (this.#session !== session) return;
        if (this.#status !== 'online' && this.#status !== 'catchingUp') return;
        this.#options.transport.send(message);
      },
      getFollowed: () => this.#followed(),
      getWriter: () => this.#named ?? this.#replica.writer,
    };
  }

  /**
   * The last batch the replica made, once sent on this connection: the batches not sent yet are
   * sent first. Null when it made none, when this connection did not send it, or holds it back
   */
  #followed(): FollowedBatch | null {
    const last = this.#replica.nextBatchNumber - 1;
    if (last < 1) return null;
    if (!this.#sent.has(last)) this.sendWaiting();
    if (!this.#sent.has(last)) return null;
    return { writer: this.#replica.writer, batchNumber: last };
  }

  /**
   * Opens the document from a snapshot (from the empty document for null), the document being
   * opened before left first. With no snapshot, the product opens the empty document
   * (`openDocument`, a state in memory when it gives none) and the replica opens from it in this
   * call, with no wait; a snapshot is read first (`#readSnapshot`). A source of the blocks that
   * reads no file of a snapshot is told as an error, once, and closes the connection
   */
  #openDocument(reference: SnapshotReference | null): void {
    if (!this.#leave()) return;
    if (reference && !this.#gate.readsFiles) {
      // Opened again, it would be told of the snapshot again: it stays closed until `connect`
      const error = new TsuzuriError(
        'environment',
        `the source of the blocks reads no file of a snapshot (${reference.name})`,
      );
      if (this.#tellError(error, 'snapshot') === 'same') this.close();
      return;
    }
    const session = this.#session;
    const opening = new OpeningDocument(reference?.serial ?? 0, this.#host);
    this.#opening = opening;
    if (reference) {
      void this.#readSnapshot(opening, reference, session);
      return;
    }
    if (this.#begin(opening, null, session)) this.#finishOpening(opening, null, null, session);
  }

  /**
   * Reads a snapshot into the document being opened: its manifest, then what the product opens it
   * into, then each block as its file comes, then the replica opens. What cannot be read is told
   * as it comes, and ends the connection: nothing ends through what the store of blocks gives
   */
  async #readSnapshot(
    opening: OpeningDocument,
    reference: SnapshotReference,
    session: number,
  ): Promise<void> {
    const snapshot = await this.#readManifest(opening, reference, session);
    // The opening, left meanwhile, calls nothing of the product
    if (!snapshot || !this.#begin(opening, snapshot, session)) return;
    if (await this.#putBlocks(opening, snapshot, session)) {
      this.#finishOpening(opening, reference, snapshot, session);
    }
  }

  /**
   * The product opens the document (`openDocument`, a state in memory when it gives none): whether
   * the opening goes on
   */
  #begin(opening: OpeningDocument, snapshot: Snapshot | null, session: number): boolean {
    const begun = opening.begin(
      () =>
        this.#options.openDocument
          ? this.#options.openDocument(snapshot)
          : memoryOpening(
              snapshot,
              this.#replica.schema,
              snapshot ? this.#replica.givenUpOf(snapshot) : undefined,
            ),
      (snapshot?.sharedRows.length ?? 0) > 0,
    );
    return this.#goesOn(opening, begun, session);
  }

  /**
   * Every block was put: the replica opens from the state the product gives (`finish`), a
   * listener having closed the connection in it too, with no wait between, and the batches after
   * it are applied. What fails as the replica opens ends the connection, which opens again after a
   * while
   */
  #finishOpening(
    opening: OpeningDocument,
    reference: SnapshotReference | null,
    snapshot: Snapshot | null,
    session: number,
  ): void {
    const finished = opening.finish();
    this.#endOpening(opening);
    if (!('opens' in finished)) {
      this.#goesOn(opening, finished, session);
      return;
    }
    const state = finished.opens;
    try {
      // A batch a snapshot holds leaves what is due. An acceptance stays: it is given once the
      // replica opened, as of a serial it passed, so that its batch, own or adopted, waits no more
      for (const [serial, due] of [...this.#due]) {
        if (serial <= state.serial && 'batch' in due) this.#due.delete(serial);
      }
      const waited = this.#replica.waiting.flatMap((batch) => {
        const serial = this.#replica.acceptedSerialOf(batch.writer, batch.batchNumber);
        return serial === undefined ? [] : [{ batch, serial }];
      });
      this.#replica.resetFromSnapshot(state, snapshot);
      // The batches kept as accepted that the snapshot holds left as it opened
      const waits = new Set(this.#replica.waiting.map(keyOf));
      const left = waited.filter(({ batch }) => !waits.has(keyOf(batch)));
      for (const { batch, serial } of left) this.#leaveStore(batch, serial);
      let told = this.#tell(() => {
        for (const listener of [...this.#resetListeners]) listener(reference);
      });
      for (const { batch } of left) {
        if (told === 'same') told = this.#tellAlreadyConfirmed({ batch });
      }
      // The replica opened again applies the batches due: a stop before it is over
      if (told === 'same' && this.#setStall(null) !== 'same') return;
      // What is due is forgotten when a listener closed it, and what follows looks at the status.
      // A batch the replica throws at stops the connection there, as on a message: the opening
      // did not fail
      this.#apply(false);
    } catch (error) {
      // Of the connection of then only: one closed or ended meanwhile is over
      if (this.#session === session) this.#fail(error, session, opening);
    }
  }

  /**
   * The manifest of a snapshot, read as its file comes: null when it is no longer wanted, or could
   * not be read (which ended the connection there and then). The file is read with a wait between
   * (zstd may be loaded first): an opening left meanwhile reads nothing more, and what failed in
   * it ends no connection
   */
  async #readManifest(
    opening: OpeningDocument,
    reference: SnapshotReference,
    session: number,
  ): Promise<Snapshot | null> {
    let snapshot: Snapshot | null = null;
    const came = await this.#gate.readFiles(
      [reference.name],
      async (_name, file) => {
        let read: Snapshot;
        try {
          read = await manifestOf(file, reference);
        } catch (error) {
          if (this.#reading(opening, session)) this.#fail(error, session, opening);
          return;
        }
        if (!this.#reading(opening, session)) return;
        try {
          // The replica checks what an extension adds to the manifest, before the product opens it
          this.#replica.checkSnapshot(read);
          snapshot = read;
        } catch (error) {
          this.#fail(error, session, opening);
        }
      },
      () => !opening.ended,
    );
    return came ? snapshot : null;
  }

  /**
   * Whether a file read for an opening of the connection of `session` is still wanted, after the
   * wait of the read: a close, a connect or a reset meanwhile left the opening, or the connection
   */
  #reading(opening: OpeningDocument, session: number): boolean {
    return !opening.ended && this.#session === session;
  }

  /**
   * Gives the product each block of the snapshot, then each block of an import whose rows it
   * shares, as its file comes: a file the manifest does not name is dropped. Whether every block
   * was put, the opening going on. Nothing is thrown: a file that is not a block ends the connection
   * there and then. The file is read (`readStoreBlockInTasks`, with a wait between) only for a
   * product that does not read the files itself: an opening left meanwhile is given nothing more
   */
  async #putBlocks(
    opening: OpeningDocument,
    snapshot: Snapshot,
    session: number,
  ): Promise<boolean> {
    const blocks = new Map<string, GivenBlock>();
    for (const own of snapshot.blocks) blocks.set(own.entry.digest, { own });
    // A block of the snapshot is never one of an import: of a manifest that names one as both, it is
    // read as the first, and the rows shared of it are missing (`checkSharedRows`)
    for (const shared of sharedBlocksOf(snapshot)) {
      if (!blocks.has(shared)) blocks.set(shared, { shared });
    }
    return this.#gate.readFiles(
      [...blocks.keys()],
      async (name, file, given) => {
        const block = blocks.get(name);
        if (!block) return;
        // The product that reads the files itself is given the file, which is not read here
        let read: () => BlockRead = () => {
          throw new Error('a file of a block the product reads itself was read');
        };
        if (!opening.readsFile(block)) {
          try {
            const { pages, caches } = await readStoreBlockInTasks(file, this.#slicer);
            const rows: BlockRead = { rowBlocks: pages, caches: blockCaches(caches, given) };
            read = () => rows;
          } catch (error) {
            read = () => {
              throw error;
            };
          }
          if (!this.#reading(opening, session)) return;
        }
        const put = opening.putFile(block, file, given, read);
        this.#goesOn(opening, put, session);
      },
      () => !opening.ended,
    );
  }

  /**
   * Whether the document being opened goes on after a call of the product, whichever it was. One
   * that ended is taken away. One the connection moved from in the call (it was connected) is left
   * and abandoned. An error of the product, or a file that is not a block, is told there and then,
   * and ends the connection, unless the product closed or connected it in that call
   */
  #goesOn(
    opening: OpeningDocument,
    step: Step | Exclude<Finished, { opens: unknown }>,
    session: number,
  ): boolean {
    if (opening.ended) this.#endOpening(opening);
    if ('over' in step) return false;
    if ('unreadable' in step) {
      this.#fail(step.unreadable, session, opening);
      return false;
    }
    if ('failed' in step) {
      if (step.stayed) this.#fail(step.failed, session, opening);
      else this.#tellError(step.failed, 'snapshot');
      return false;
    }
    if (step.stayed) return true;
    this.#leave(opening);
    return false;
  }

  /**
   * What failed in the connection of `session` is told (`snapshot`), and ends it: it opens again
   * after a while. A listener of the errors that closed or connected it leaves the document being
   * opened
   */
  #fail(error: unknown, session: number, opening: OpeningDocument): void {
    if (this.#tellError(error, 'snapshot') !== 'same') {
      this.#leave(opening);
      return;
    }
    this.#options.transport.close();
    this.#ended(session);
  }

  /**
   * Takes away the document being opened (`opening` only, when it is the one), marked ended: the
   * abandon owed to the product, which the caller calls once it settled what the connection is
   */
  #endOpening(opening: OpeningDocument | null = this.#opening): Abandon | null {
    if (opening === null || this.#opening !== opening) return null;
    this.#opening = null;
    return opening.leave();
  }

  /**
   * Leaves the document being opened (`opening` only, when it is the one): abandoned now. Whether
   * the connection is where it was once the product returned
   */
  #leave(opening?: OpeningDocument): boolean {
    return this.#endOpening(opening)?.() ?? true;
  }

  /**
   * Applies what is due in the order of the serials, until the connection stops ({@link stall}).
   * What the replica throws is thrown, the connection stopped (`rethrow`), or told to the
   * listeners of the stop only
   */
  #apply(rethrow = true): void {
    if (this.#opening !== null || this.#stall !== null) return;
    // Those of the serials a snapshot it opened from holds first: an own batch accepted after them
    // follows them in the order of the writer
    this.#passedAcceptances();
    this.#applying = true;
    let applied = false;
    let folds = true;
    try {
      for (;;) {
        // The records that wait to be folded are, before the next batch, once there are many
        if (folds && this.#unfolded > MOST_UNFOLDED) {
          if (this.#pauses()) break;
          folds = this.#foldPage();
          continue;
        }
        const next = this.#replica.confirmed.serial + 1;
        const due = this.#due.get(next);
        if (!due) break;
        // A batch with its serial, or the own or adopted batch an acceptance applies: it waits for
        // its blocks, and what is due after it for it
        const batch = this.#batchOf(due);
        if (batch && !this.#gate.ready(batch)) {
          this.#gate.want(this.#dueBatches());
          break;
        }
        if (this.#pauses()) break;
        this.#due.delete(next);
        applied = true;
        let r: ReceivedBatch | null;
        let adopted: Batch | undefined;
        try {
          if ('batch' in due) {
            r = this.#replica.receive(due.batch);
            // A batch adopted that the instance before sent, its acceptance not heard
            adopted = this.#adoptedOf(due.batch);
          } else ({ r, adopted } = this.#acceptance(next, due.accepted));
        } catch (error) {
          // The batch stays due, and the connection stops there. A batch that moved the document
          // to another major version of the schema closes the replica first
          this.#due.set(next, due);
          if (error instanceof TsuzuriError && error.code === 'schema') this.#closeSchema();
          const isHeard = this.#stallListeners.size > 0;
          const told = this.#setStall({ serial: next, error }, !rethrow);
          if (rethrow && !isHeard) throw error;
          if (told !== 'same') return;
          break;
        }
        if (r) this.#received(r);
        if (adopted && r) this.#adoptedApplied(adopted, r.applied);
        // An acceptance of a batch that does not wait here moves nothing: the serial is not
        // applied. One the replica kept as accepted stays due, and the connection stops there
        if (this.#replica.confirmed.serial < next) {
          if (!('accepted' in due)) break;
          this.#due.set(next, due);
          if (this.#setStall({ serial: next, error: undefined }) !== 'same') return;
          break;
        }
        // A listener that opens a snapshot leaves what is due to it
        if (this.#opening !== null) break;
      }
    } finally {
      this.#applying = false;
    }
    this.#passedAcceptances();
    this.#tell(() => this.#options.presence?.confirm());
    this.#keep();
    this.#catchUp();
    this.#fillGap();
    if (applied && this.#status !== 'closed') this.#foldLater();
  }

  /**
   * Whether the task of now used its time: the rest of what is due is applied in another one. It
   * waits meanwhile as it does for a block
   */
  #pauses(): boolean {
    if (!this.#slicer.isOver) return false;
    if (this.#goesOnLater) return true;
    this.#goesOnLater = true;
    this.#slicer.post(() => {
      this.#goesOnLater = false;
      if (this.#status === 'closed') return;
      if (this.#due.size > 0 || this.#unfolded > MOST_UNFOLDED) this.#apply(false);
    });
    return true;
  }

  /** The number of the records of the confirmed state that wait to be folded into columns */
  get #unfolded(): number {
    const { confirmed } = this.#replica;
    return confirmed === this.#unfoldable ? 0 : (confirmed.unfoldedCount ?? 0);
  }

  /** Folds a page of records: whether it left fewer to fold, or more are to be */
  #foldPage(): boolean {
    const before = this.#unfolded;
    return this.#foldOnce() || this.#unfolded < before;
  }

  /** Folds a page of records: whether more are to be. The document goes on when a state throws */
  #foldOnce(): boolean {
    const { confirmed, schema } = this.#replica;
    try {
      return confirmed.foldRecords?.(schema) ?? false;
    } catch (error) {
      this.#unfoldable = confirmed;
      console.error('The records of the document cannot be folded:', error);
      return false;
    }
  }

  /** Folds the records left once no batch was applied for a while */
  #foldLater(): void {
    const turn = ++this.#foldTurn;
    if (this.#unfolded === 0) return;
    const task = () => this.#foldRest(turn);
    if (this.#options.setTimer) {
      this.#options.setTimer(task, FOLD_AFTER);
      return;
    }
    // A process of Node does not wait for it: nothing is lost when the records are not folded
    const timer = setTimeout(task, FOLD_AFTER) as number | { unref?(): void };
    if (typeof timer === 'object') timer.unref?.();
  }

  /** Folds the records left, until a batch is applied or the connection is closed */
  #foldRest(turn: number): void {
    if (this.#foldTurn !== turn || this.#unfolded === 0) return;
    while (!this.#slicer.isOver) if (!this.#foldOnce()) return;
    this.#slicer.post(() => this.#foldRest(turn));
  }

  /** The lowest of the serials due, null when nothing is */
  #firstDue(): number | null {
    let first: number | null = null;
    for (const serial of this.#due.keys()) if (first === null || serial < first) first = serial;
    return first;
  }

  /**
   * Asks the sequencer for the batches after the confirmed state when what is due starts after
   * the next serial: they did not come (the protocol, section 9). Asks nothing while an answer is
   * waited for: the serial is the one asked from, or the gap asked for is not filled yet. A gap in
   * the answer of the hello itself is asked for, once the serial has moved
   */
  #fillGap(): void {
    if (this.#opening !== null || this.#stall !== null || this.#due.size === 0) return;
    const { serial } = this.#replica.confirmed;
    if (this.#due.has(serial + 1)) return;
    const asked = this.#asked;
    if (asked?.from === serial) return;
    if (asked && asked.to !== null && serial < asked.to - 1) return;
    this.sendMessage({ type: 'catchUp', serial });
  }

  /**
   * Gives the replica the acceptances due at the serials it passed (a snapshot it opened from
   * holds them, or the acceptance told an old serial), and drops what else is due there. A batch
   * they accept that waited leaves the local store, as a batch adopted settles: the confirmed state
   * holds it already
   */
  #passedAcceptances(): void {
    for (const [serial, due] of [...this.#due]) {
      // A listener that closes the connection leaves what is due
      if (serial > this.#replica.confirmed.serial || this.#due.get(serial) !== due) continue;
      this.#due.delete(serial);
      if (!('accepted' in due)) continue;
      const { writer, batchNumber, stamps } = due.accepted;
      if (writer === this.#replica.writer) {
        const { received, alreadyConfirmed } = this.#replica.accept(batchNumber, serial, stamps);
        if (received) this.#received(received);
        if (alreadyConfirmed) {
          this.#leaveStore(alreadyConfirmed.batch, serial);
          this.#tellAlreadyConfirmed(alreadyConfirmed);
        }
        continue;
      }
      const adopted = this.#adopted.get(batchKey(writer, batchNumber));
      if (!adopted) continue;
      this.#adoptedInUse.delete(writer);
      this.#settleAdopted(adopted, 'accepted', {}, serial);
    }
  }

  #tellAlreadyConfirmed(confirmed: AlreadyConfirmedBatch): Told {
    return this.#tell(() => {
      for (const listener of [...this.#alreadyConfirmedListeners]) listener(confirmed);
    });
  }

  /** The waiting batch of a number of the present writer id of the replica, undefined for none */
  #waitingBatch(batchNumber: number): Batch | undefined {
    return this.#replica.waiting.find(
      (b) => b.batchNumber === batchNumber && b.writer === this.#replica.writer,
    );
  }

  /** The waiting batches of the present writer id of the replica by their numbers */
  #waitingByNumber(): Map<number, Batch> {
    const out = new Map<number, Batch>();
    const { writer, waiting } = this.#replica;
    for (const b of waiting) if (b.writer === writer) out.set(b.batchNumber, b);
    return out;
  }

  /**
   * Gives the replica an acceptance due at a serial: what receiving it did (null when it applied
   * nothing), and the batch of an instance that closed it applied, which leaves the local store
   */
  #acceptance(
    serial: number,
    accepted: Extract<Due, { accepted: unknown }>['accepted'],
  ): { r: ReceivedBatch | null; adopted?: Batch } {
    const { writer, batchNumber, stamps } = accepted;
    if (writer === this.#replica.writer) {
      return { r: this.#replica.accept(batchNumber, serial, stamps).received ?? null };
    }
    const adopted = this.#adopted.get(batchKey(writer, batchNumber));
    if (!adopted) return { r: null };
    // A batch of an instance that closed, applied once, as its acceptance
    const r = this.#replica.receive({ ...stamps, ...adopted, serial });
    return { r, adopted };
  }

  /**
   * The batch adopted that a batch of `batches` is (the same writer, number and digest), undefined
   * for none
   */
  #adoptedOf(b: Batch): Batch | undefined {
    if (this.#adopted.size === 0) return undefined;
    const adopted = this.#adopted.get(keyOf(b));
    return adopted && this.#sameDigest(adopted, b) ? adopted : undefined;
  }

  /** Whether two batches have the same digest */
  #sameDigest(a: Batch, b: Batch): boolean {
    const members = extensionsOf(this.#replica.schema).batchMembers;
    return compareBytes(batchDigest(a, members), batchDigest(b, members)) === 0;
  }

  /**
   * The batches, of the writer and adopted, that what is due tells the sequencer gave a serial
   * already, by `writer/number`: an acceptance, or a batch of `batches` of the same digest
   */
  #dueWithSerial(): Set<string> {
    const out = new Set<string>();
    for (const due of this.#due.values()) {
      if ('accepted' in due) {
        out.add(batchKey(due.accepted.writer, due.accepted.batchNumber));
        continue;
      }
      const b = due.batch;
      const own =
        b.writer === this.#replica.writer &&
        this.#replica.waiting.some(
          (w) => w.batchNumber === b.batchNumber && this.#sameDigest(w, b),
        );
      if (own || this.#adoptedOf(b)) out.add(keyOf(b));
    }
    return out;
  }

  /**
   * A batch adopted was applied with its serial: it settles as accepted, applied in part, or
   * failed when it was skipped whole (put as failed in place of its row, never deleted first)
   */
  #adoptedApplied(batch: Batch, applied: Applied): void {
    this.#adoptedInUse.delete(batch.writer);
    if (applied.skipped) {
      this.#settleAdopted(batch, 'failed', { reason: applied.skipped.reason });
      return;
    }
    const whole = applied.operations.every((o) => WHOLE_STATUSES.has(o.status));
    this.#settleAdopted(batch, whole ? 'accepted' : 'partial', { applied }, applied.serial);
  }

  /**
   * Settles a batch adopted, once: it leaves the batches adopted, the local store is written as it
   * settled, and the listeners are told. What follows goes on whatever a listener did
   *
   * @param serial - The serial of one accepted, which the confirmed state reached (undefined when
   *   the replica is closed before it)
   */
  #settleAdopted(
    batch: Batch,
    outcome: AdoptedOutcome,
    told: Pick<AdoptedSettlement, 'reason' | 'skipReason' | 'applied'> = {},
    serial?: number,
  ): void {
    const key = keyOf(batch);
    if (!this.#adopted.delete(key)) return;
    this.#adoptedSent.delete(key);
    const store = this.#options.localBatches;
    if (store) {
      if (outcome === 'accepted' || outcome === 'partial') {
        if (serial !== undefined) this.#leaveStore(batch, serial, told.applied);
        else this.#store(store.delete(batch.writer, batch.batchNumber));
      } else if (outcome === 'failed' && told.reason) {
        const { reason, skipReason } = told;
        this.#store(store.putFailed({ batch, reason, ...(skipReason && { skipReason }) }));
      } else if (outcome === 'dropped' && store.putDropped) {
        this.#store(store.putDropped(batch));
      }
    }
    const settlement: AdoptedSettlement = {
      writer: batch.writer,
      batchNumber: batch.batchNumber,
      batch,
      outcome,
      ...told,
    };
    const count = this.#adopted.size;
    this.#tell(() => {
      for (const listener of [...this.#adoptedSettledListeners]) {
        try {
          listener(settlement);
        } catch (error) {
          console.error('Error in a listener of the batches adopted:', error);
        }
      }
      for (const listener of [...this.#adoptedWaitingListeners]) {
        try {
          listener(count);
        } catch (error) {
          console.error('Error in a listener of the batches adopted:', error);
        }
      }
    });
  }

  /**
   * The sequencer closed the connection with `schema`, or a batch moved the document to another
   * major version of the schema: the replica is closed, every waiting batch is put as failed in the
   * local store, and the batches adopted not settled yet fail too (they would be adopted and sent
   * again at every opening otherwise). A batch the sequencer gave a serial already (its acceptance
   * came, or it came with `batches`, and waits for its turn) is not: it leaves the local store, as
   * the protocol keeps a batch there until it has its serial (section 17), and one adopted settles
   * as accepted, with nothing applied. So does an own batch the replica kept as accepted
   * (`Replica.close`)
   */
  #closeSchema(): void {
    const served = this.#dueWithSerial();
    const writer = this.#replica.writer;
    for (const b of this.#replica.waiting) {
      if (b.writer === writer && served.has(keyOf(b))) this.#replica.dropConfirmed(b.batchNumber);
    }
    this.#replica.close('schema');
    this.#keep();
    for (const batch of [...this.#adopted.values()]) {
      if (served.has(keyOf(batch))) this.#settleAdopted(batch, 'accepted');
      else this.#settleAdopted(batch, 'failed', { reason: 'schema' });
    }
  }

  /**
   * Sets where the connection stopped applying the batches (null: it applies them), and tells its
   * listeners when it changed. What the replica threw is written to the console when no listener
   * hears it and nothing else tells it (`lonely`)
   */
  #setStall(stall: Stall | null, lonely = false): Told {
    if (stall === null && this.#stall === null) return 'same';
    this.#stall = stall;
    if (lonely && this.#stallListeners.size === 0) console.error(stall?.error);
    if (this.#stallListeners.size === 0) return 'same';
    return this.#tell(() => {
      for (const listener of [...this.#stallListeners]) {
        try {
          listener(stall);
        } catch (error) {
          console.error('Error in a listener of the stops:', error);
        }
      }
    });
  }

  /** Sets the maintenance the sequencer tells, and tells its listeners when it changed */
  #setMaintenance(on: boolean): Told {
    if (this.#maintenance === on) return 'same';
    this.#maintenance = on;
    return this.#tell(() => {
      for (const listener of [...this.#maintenanceListeners]) {
        try {
          listener(on);
        } catch (error) {
          console.error('Error in a listener of the maintenance:', error);
        }
      }
    });
  }

  /**
   * A batch received with its serial: the local store and the listeners are told. What follows
   * goes on whatever a listener did: what is due is forgotten when it closed the connection
   */
  #received(r: ReceivedBatch): void {
    if (r.own) {
      // One skipped whole is kept for the writer: it is put as failed at once, in place of its
      // row, so that a stop before the end of the batches due loses no row
      if (r.applied.skipped) this.#keep();
      else this.#leaveStore(r.batch, r.applied.serial, r.applied);
    }
    this.#tell(() => {
      for (const listener of [...this.#receivedListeners]) listener(r);
    });
  }

  /**
   * The batch applied when what is due has its turn: the batch with its serial, or the own batch
   * waiting or the adopted batch an acceptance accepts (undefined for none: it applies nothing)
   *
   * @param waiting - Gives the waiting batch of the writer of a number (`#waitingBatch` when
   *   omitted)
   */
  #batchOf(
    due: Due,
    waiting: (batchNumber: number) => Batch | undefined = (n) => this.#waitingBatch(n),
  ): Batch | undefined {
    if ('batch' in due) return due.batch;
    const { writer, batchNumber } = due.accepted;
    if (writer === this.#replica.writer) return waiting(batchNumber);
    return this.#adopted.get(batchKey(writer, batchNumber));
  }

  /** The batches applied when what is due has its turn, in the order of their serials */
  #dueBatches(): Batch[] {
    // The waiting batches looked up by their numbers, once for all the acceptances due: this runs
    // at each message while a batch waits for its blocks
    let byNumber: Map<number, Batch> | undefined;
    const waiting = (n: number) => {
      byNumber ??= this.#waitingByNumber();
      return byNumber.get(n);
    };
    return [...this.#due.entries()]
      .sort(([a], [b]) => a - b)
      .flatMap(([, due]) => {
        const batch = this.#batchOf(due, waiting);
        return batch ? [batch] : [];
      });
  }

  /** Once the replica has the serial of the welcome, the batches of the writer are sent */
  #catchUp(): void {
    if (this.#opening !== null) return;
    if (this.#status !== 'catchingUp' && this.#status !== 'online') return;
    if (this.#replica.confirmed.serial < this.#target) return;
    if (this.#leaveShared() || this.#status === 'online') return;
    // The hello is answered: a gap that follows is asked for, also at the serial it named
    if (this.#asked?.to === null) this.#asked = null;
    // Not on the connection that lost the writer id before: what it sent may be in the log still
    const next = this.#nextWriter;
    if (next && next.writer === this.#named && this.#changeWriter(next) !== 'same') return;
    // What follows is left when a listener closed or connected it: the presence that waits for the
    // batches made again stays marked to be sent once online
    if (this.#setStatus('online') !== 'same') return;
    this.#replica.resend();
    this.sendWaiting();
    if (this.#remade) {
      // The presence that waited for a batch made again follows it
      this.#remade = false;
      this.#tell(() => this.#options.presence?.resend({ afterChanges: true }));
    }
  }

  #refused(m: Message): void {
    const reason = String(m.reason) as RefusalReason;
    const skipReason = reason === 'rules' ? skipReasonOf(m.skipped) : undefined;
    let refusal: Refusal = {
      writer: String(m.writer),
      batchNumber: typeof m.batchNumber === 'number' ? m.batchNumber : -1,
      retryable: m.retryable === true,
      reason,
      ...(skipReason && { skipReason }),
      message: m,
    };
    if (refusal.writer !== this.#replica.writer && refusal.batchNumber >= 0) {
      this.#adoptedRefused(refusal);
    } else if (refusal.batchNumber >= 0) {
      if (reason === 'writerInUse' && !this.#sameWriterAgain) {
        // The connection before may be held by the sequencer still: it closes it as it takes in a
        // connection of the same user, so the next one has the writer id. Once in a row only
        refusal = { ...refusal, retryable: true };
        this.#triesSameWriter = true;
        this.#ended(this.#session, 0);
        this.#options.transport.close();
      } else if (WRITER_REFUSALS.has(reason)) {
        // The writer id cannot be used: the connection opens again at once, and names a new one.
        // Ended first: what the transport tells as it closes is left
        refusal = { ...refusal, retryable: true };
        this.#leaveWriter(reason as WriterChangeReason);
        this.#ended(this.#session, 0);
        this.#options.transport.close();
      } else if (refusal.retryable) {
        // Sent again after a while; its blocks put again when the sequencer does not hold them
        if (reason === 'blockMissing') {
          const batch = this.#waitingBatch(refusal.batchNumber);
          if (batch) this.#gate.putAgain(batch);
        }
        this.#replica.refuse(refusal.batchNumber, true, reason);
        this.#sent.delete(refusal.batchNumber);
        this.#setTimer(() => this.sendWaiting(), 1000);
      } else {
        const reshown = this.#replica.refuse(refusal.batchNumber, false, reason, skipReason);
        if (reshown) refusal = { ...refusal, reshown };
        this.#keep();
        // The sequencer dropped the presence that waited for the batch
        this.#tell(() => this.#options.presence?.resend());
      }
    }
    this.#tell(() => {
      for (const listener of [...this.#refusalListeners]) listener(refusal);
    });
  }

  /**
   * A refusal of a batch adopted from an instance that closed. One for good settles it as failed.
   * One to send again sends it again after a while, its blocks put again when the sequencer does
   * not hold them. Its writer in use (another connection holds it: a connection before, which the
   * sequencer closes once this one was taken in, the protocol, section 11.5) ends the connection,
   * which opens again after the wait of a connection that ended and adopts the writer again; the
   * third in a row keeps the batches of the writer for the next instance
   */
  #adoptedRefused(refusal: Refusal): void {
    const key = batchKey(refusal.writer, refusal.batchNumber);
    const batch = this.#adopted.get(key);
    if (!batch) return;
    if (refusal.reason === 'writerInUse') {
      const count = (this.#adoptedInUse.get(refusal.writer) ?? 0) + 1;
      if (count < ADOPTED_IN_USE_TRIES) {
        this.#adoptedInUse.set(refusal.writer, count);
        this.#ended(this.#session);
        this.#options.transport.close();
        return;
      }
      // Sent no more: the next hello does not name the writer
      this.#adoptedInUse.delete(refusal.writer);
      for (const b of [...this.#adopted.values()]) {
        if (b.writer === refusal.writer) this.#settleAdopted(b, 'kept');
      }
      return;
    }
    if (refusal.retryable) {
      if (refusal.reason === 'blockMissing') this.#gate.putAgain(batch);
      this.#adoptedSent.delete(key);
      this.#setTimer(() => this.sendWaiting(), 1000);
      return;
    }
    const { reason, skipReason } = refusal;
    this.#settleAdopted(batch, 'failed', { reason, ...(skipReason && { skipReason }) });
  }

  /**
   * The writer id of the replica cannot be used: the next connection names a new one, which the
   * replica takes once it caught up on it ({@link #changeWriter}, the protocol, section 11.5)
   */
  #leaveWriter(reason: WriterChangeReason): void {
    // After a collision the writer id before is that of another instance, whatever came since
    const collided = this.#nextWriter?.reason === 'collision';
    this.#nextWriter = {
      writer: generateClientWriterId(),
      reason: collided ? 'collision' : reason,
    };
  }

  /**
   * Leaves the writer id when the batches received show that another instance writes under it: as
   * after a `collision`, but before a batch is sent under it. The sequencer would take the later
   * ones though it refuses the first. Returns whether the connection ended for it
   */
  #leaveShared(): boolean {
    if (this.#nextWriter || !sharesWriter(this.#replica)) return false;
    this.#leaveWriter('collision');
    this.#ended(this.#session, 0);
    this.#options.transport.close();
    return true;
  }

  /**
   * Makes the waiting batches again under the new writer id the connection named. The local store
   * is given the change in one call when it takes one (`LocalBatchStore.changeWriter`), the batches
   * kept for the writer before it put first
   */
  #changeWriter({ writer, reason }: { writer: string; reason: WriterChangeReason }): Told {
    this.#nextWriter = null;
    // Another instance wrote under it, though the connection was told it is in use only
    if (sharesWriter(this.#replica)) reason = 'collision';
    const store = this.#options.localBatches;
    if (store) {
      this.#failedLeave();
      this.#keepFailed(store);
    }
    const before = this.#replica.waiting;
    const change = this.#replica.changeWriter(writer, { reason });
    if (store) this.#keepChange(store, before, change);
    this.#sent.clear();
    this.#remade = change.batches.length > 0;
    this.#keep();
    return this.#tell(() => {
      for (const listener of [...this.#writerListeners]) listener(change);
    });
  }

  /**
   * The local store of a writer change: the batches of the writer before that no longer wait leave
   * it, but those kept as failed (put as failed in place of their rows); the batches that wait now
   * are put. In one call when the store takes it; else as deletes, and {@link #keep} puts the rest
   */
  #keepChange(store: LocalBatchStore, before: readonly Batch[], change: WriterChange): void {
    const waiting = this.#replica.waiting;
    const stay = new Set(waiting.map(keyOf));
    const failed = new Set(change.failed.map((f) => keyOf(f.batch)));
    const deleted: LocalBatchKey[] = [];
    for (const b of before) {
      const key = keyOf(b);
      if (stay.has(key)) continue;
      if (this.#kept.delete(key) && !failed.has(key)) {
        deleted.push({ writer: b.writer, batchNumber: b.batchNumber });
      }
    }
    if (!store.changeWriter) {
      for (const k of deleted) this.#store(store.delete(k.writer, k.batchNumber));
      return;
    }
    const madeFrom = new Map([...change.renumbered].map(([from, to]) => [to, from]));
    const put: Batch[] = [];
    const remadeFrom: (LocalBatchKey | null)[] = [];
    for (const b of waiting) {
      const key = keyOf(b);
      if (this.#kept.has(key)) continue;
      this.#kept.set(key, b);
      put.push(b);
      const from = b.writer === change.writer ? madeFrom.get(b.batchNumber) : undefined;
      remadeFrom.push(from === undefined ? null : { writer: change.previous, batchNumber: from });
    }
    // The batches kept as failed are put by this call, after those put before it
    this.#failedKept = this.#replica.failed.length;
    this.#store(
      store.changeWriter(change.writer, deleted, put, remadeFrom, change.failed, change.recordIds),
    );
  }

  #permission(readOnly: boolean): Told {
    if (this.#readOnly === readOnly) return 'same';
    this.#readOnly = readOnly;
    return this.#tell(() => {
      for (const listener of [...this.#readOnlyListeners]) listener(readOnly);
    });
  }

  #tellError(error: unknown, source: ErrorSource): Told {
    return this.#tell(() => {
      if (this.#errorListeners.size === 0) console.error(error);
      for (const listener of [...this.#errorListeners]) listener(error, source);
    });
  }

  /**
   * The connection of now is over: what it began is left (`#session`), and what came on it is
   * forgotten. The caller tells the presence once it settled what the connection is, and abandons
   * the document it was opening, given back
   */
  #endSession(): Abandon | null {
    this.#session++;
    this.#due.clear();
    this.#adoptedSent.clear();
    return this.#endOpening();
  }

  /**
   * Tells what is outside the connection: its listeners and its presence are called here only.
   * Says where the connection is then, for the caller to go on only where it was
   */
  #tell(call: () => void): Told {
    const session = this.#session;
    const status = this.#status;
    call();
    if (this.#session !== session) return 'ended';
    return this.#status === status ? 'same' : 'moved';
  }

  /**
   * The connection of `session` ended: it opens again after a while (`delay` ms when given). Left
   * when that connection is over already (it was closed, by a listener too)
   */
  #ended(session: number, delay?: number): void {
    if (this.#session !== session) return;
    const left = this.#endSession();
    try {
      const next = this.#session;
      const wait = delay ?? Math.max(this.#after, this.#backOff());
      this.#after = 0;
      if (
        this.#setMaintenance(false) === 'same' &&
        this.#tell(() => this.#options.presence?.disconnect()) === 'same' &&
        this.#setStatus('offline') === 'same'
      ) {
        this.#setTimer(() => {
          if (this.#session === next) this.connect();
        }, wait);
      }
    } finally {
      // A document being opened is abandoned, whatever a listener did or threw
      left?.();
    }
  }

  /** The next wait before connecting again: the doubled one and a random part of as much */
  #backOff(): number {
    return Math.min(1000 * 2 ** this.#attempt++ * (1 + Math.random()), MAX_DELAY);
  }

  /** Sets the status, and tells its listeners when it changed */
  #setStatus(status: ConnectionStatus): Told {
    if (this.#status === status) return 'same';
    this.#status = status;
    return this.#tell(() => {
      for (const listener of [...this.#statusListeners]) listener(status);
    });
  }
}

function subscribe<T>(set: Set<T>, listener: T): () => void {
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}
