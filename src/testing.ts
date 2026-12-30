// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * `@sakuzu/tsuzuri-client/testing`: a sequencer in memory and the clients it serves, to run two or
 * more replicas in one test
 *
 * The sequencer gives every batch the next serial, drops a batch it has already (the same writer
 * and number with the same digest) and refuses for good one whose digest differs (two instances
 * that share a writer id), and one that names as its previous writers a writer of another user.
 * With the blocks a test puts in its store ({@link MemorySequencer.putBlock}), it refuses for good
 * (`invalid`) an attach of such a block that is not of an import, does not have every row the attach
 * counts, or holds a column its kind does not have in the schema it is given (the protocol,
 * section 11.5). A content that is not a block of Tabane is kept as a block of no row. A file a
 * test makes fail to be read ({@link MemorySequencer.failNextRead}) is not kept, and the batch is
 * refused not for good (`busy`). It keeps every batch, so a client that comes back catches up from
 * the serial it had, and stamps who wrote each and when it took it when a test asks it to
 * ({@link MemorySequencerOptions.attribution}). Nothing is delivered until a test says so, which
 * lets a test choose the order in which concurrent batches meet. It is a tool of tests: it keeps
 * everything in memory and checks no permission.
 *
 * ```ts
 * const sequencer = new MemorySequencer();
 * const a = new MemoryClient(sequencer, { schema, writer: generateClientWriterId() });
 * const b = new MemoryClient(sequencer, { schema, writer: generateClientWriterId() });
 * a.edit([{ type: 'create', id, kind: 'layer', place: { parent: null, key: 'V' } }]);
 * syncClients(a, b);
 * ```
 *
 * The names this entry exports are fixed by a list in `test/index.test.ts`. `MessageSequencer`,
 * `MessageSequencerOptions`, `ServerConnection`, `Message`, `RowBlockReader`, `remapReferences`,
 * `rowIdsOf` and `sha256` are for the tests of an extension of the protocol, and may change in a
 * minor version.
 */

import { type ColumnType, readBlock, type Value } from '@sakuzu/tabane';
import { type Batch, batchDigest, type Operation, type SequencedBatch } from './batch.js';
import { UndoHistory, type UndoHistoryOptions } from './history.js';
import { isServerWriter } from './ids.js';
import { type ReceivedBatch, type RefusalReason, Replica, type ReplicaOptions } from './replica.js';
import { extensionsOf, type Schema } from './schema.js';
import { type Summary, summarize } from './summary.js';
import { getOwn, toHex } from './util.js';

/** The answer of a sequencer in memory to a batch: its serial, or a refusal */
export type MemorySequencerAnswer =
  | {
      /** The serial it gave the batch */
      readonly serial: number;
    }
  | {
      /** The reason of the refusal (`collision`, `invalid`) */
      readonly refused: RefusalReason;
      /** Whether the batch may be sent again (a refusal that is not retryable is for good) */
      readonly retryable: boolean;
    };

/**
 * What the sequencer knows of a block it read (the protocol, section 11.5): the number of its
 * rows, its columns by name and type, and whether it is of an import (no page holds what made its
 * rows, deleted rows or revisions of cells). A content that is not a block of Tabane is read as a
 * block of no row and no column
 */
interface ReadBlock {
  readonly rows: number;
  readonly columns: ReadonlyMap<string, ColumnType>;
  readonly ofImport: boolean;
}

/** What a sequencer in memory is made with */
export interface MemorySequencerOptions {
  /**
   * The schema of the document: the digest of a batch takes the members the extensions of the
   * schema add to a batch (a batch is digested of the members of the protocol alone when omitted),
   * and the columns of a block are checked against the columns of the kind of its attach (not
   * checked when omitted, or for a kind the schema does not name)
   */
  readonly schema?: Schema;
  /**
   * Stamps on every batch it takes the members of the protocol that tell who wrote it and when it
   * took it (the protocol, section 6.2): `acceptedAt`, the time `getNow` gives (`Date.now` when
   * omitted), and `user`, `{id, verified: true}` of the user of the batch. None when omitted
   */
  readonly attribution?: {
    /** The time to stamp, in ms */
    readonly getNow?: () => number;
  };
}

/**
 * Reads what the sequencer keeps of a block: a content that is not a block of Tabane reads as a
 * block of no row and no column (the content of a name does not change: it is not read again)
 */
function readOf(content: Uint8Array): ReadBlock {
  try {
    const pages = readBlock(content);
    const columns = new Map<string, ColumnType>();
    let rows = 0;
    let ofImport = true;
    for (const page of pages) {
      rows += page.length;
      if (page.created !== null || page.deleted !== null || page.revisions.names.length > 0) {
        ofImport = false;
      }
      for (const c of page.columns) columns.set(c.name, c.type);
    }
    return { rows, columns, ofImport };
  } catch {
    return { rows: 0, columns: new Map(), ofImport: true };
  }
}

/**
 * Whether every column of a block is a column of a kind (the protocol, section 11.5): one of its
 * `columns` of the same type, or the `others` column of its shape column, a `value` column. True
 * when the schema does not name the kind
 */
function columnsFit(schema: Schema | undefined, kind: string, block: ReadBlock): boolean {
  const k = schema ? getOwn(schema.kinds, kind) : undefined;
  if (!k) return true;
  const columns = k.columns ?? {};
  for (const [name, type] of block.columns) {
    const c = getOwn(columns, name);
    if (c?.type === type) continue;
    const others = Object.values(columns).some((x) => x.type === 'shape' && x.others === name);
    if (others && type === 'value') continue;
    return false;
  }
  return true;
}

/** A sequencer in memory */
export class MemorySequencer {
  /** Every batch it took, with its serial, in order */
  readonly log: SequencedBatch[] = [];
  /** The members of a batch its digest takes besides those of the protocol */
  readonly #members: readonly string[];
  /** The schema the columns of the blocks are checked against */
  readonly #schema: Schema | undefined;
  /** The time it stamps on a batch it takes, when it stamps who wrote it */
  readonly #now: (() => number) | undefined;

  constructor(options: MemorySequencerOptions = {}) {
    this.#members = options.schema ? extensionsOf(options.schema).batchMembers : [];
    this.#schema = options.schema;
    if (options.attribution) this.#now = options.attribution.getNow ?? Date.now;
  }

  readonly #taken = new Map<string, { digest: string; serial: number }>();
  /** The user who wrote the first batch of each writer */
  readonly #firstUsers = new Map<string, string>();
  /** The content of each block put, by name, and what was read of it at its first attach */
  readonly #blocks = new Map<string, { content: Uint8Array; read?: ReadBlock }>();

  /** The serial the sequencer gave a batch of a writer (undefined when it took none of it) */
  getSerial(writer: string, batchNumber: number): number | undefined {
    return this.#taken.get(`${writer}/${batchNumber}`)?.serial;
  }

  /**
   * The user a writer belongs to, who wrote its first batch (the protocol, section 11.5). None for a
   * writer the sequencer took no batch of, for one whose first batch came from no verified user (an
   * empty one), and for a writer of a server
   */
  getOwner(writer: string): string | undefined {
    if (isServerWriter(writer)) return undefined;
    return this.#firstUsers.get(writer) || undefined;
  }

  /** The serial of the last batch of a writer the sequencer took (0 for none) */
  getLastSerial(writer: string): number {
    for (let i = this.log.length - 1; i >= 0; i--) {
      if (this.log[i]?.writer === writer) return this.log[i]?.serial as number;
    }
    return 0;
  }

  /**
   * Puts a block in the store of blocks: its content (the bytes of the block once its parts are
   * decompressed), which the sequencer reads at the first attach that names it. An attach of a
   * block no test put is not checked
   */
  putBlock(name: string, content: Uint8Array): void {
    this.#blocks.set(name, { content });
  }

  /** The blocks whose next read fails */
  readonly #failing = new Set<string>();

  /**
   * Makes the next read of a block put fail, as a file of a block that cannot be fetched or read
   * for a while: the batch that attaches it is refused not for good (`busy`), and nothing of the
   * block is kept, so the next batch reads it
   */
  failNextRead(name: string): void {
    this.#failing.add(name);
  }

  /**
   * Takes a batch of a user (taken as verified, but for an empty one): gives it the next
   * serial, or the one it had, or refuses it
   */
  submit(batch: Batch, user = 'user'): MemorySequencerAnswer {
    const key = `${batch.writer}/${batch.batchNumber}`;
    const digest = toHex(batchDigest(batch, this.#members));
    const had = this.#taken.get(key);
    if (had) {
      if (had.digest === digest) return { serial: had.serial };
      return { refused: 'collision', retryable: false };
    }
    // A batch names as its previous writers only writers of its user
    for (const w of batch.previousWriters ?? []) {
      if (user === '' || this.getOwner(w) !== user) return { refused: 'invalid', retryable: false };
    }
    // An attach of a block of the store names a block of an import that has the rows it counts,
    // `row + count` or more, whose columns are those of its kind
    for (const op of batch.operations as readonly unknown[]) {
      if (op === null || typeof op !== 'object') continue;
      const o = op as Partial<Record<'type' | 'block' | 'kind' | 'count' | 'row', unknown>>;
      if (o.type !== 'attach' || typeof o.block !== 'string') continue;
      const held = this.#blocks.get(o.block);
      if (!held) continue;
      if (!held.read && this.#failing.delete(o.block)) {
        // A block that could not be read is read again at the next batch
        return { refused: 'busy', retryable: true };
      }
      held.read ??= readOf(held.content);
      const read = held.read;
      if (
        !read.ofImport ||
        typeof o.count !== 'number' ||
        (o.row !== undefined && typeof o.row !== 'number') ||
        read.rows < (o.row ?? 0) + o.count ||
        (typeof o.kind === 'string' && !columnsFit(this.#schema, o.kind, read))
      ) {
        return { refused: 'invalid', retryable: false };
      }
    }
    const now = this.#now;
    const sequenced: SequencedBatch = {
      ...batch,
      serial: this.log.length + 1,
      ...(now && { acceptedAt: now(), user: { id: user, verified: true } }),
    };
    this.log.push(sequenced);
    this.#taken.set(key, { digest, serial: sequenced.serial });
    if (!this.#firstUsers.has(batch.writer)) this.#firstUsers.set(batch.writer, user);
    return { serial: sequenced.serial };
  }
}

/** The options of {@link MemoryClient}: those of its replica, and its own */
export interface MemoryClientOptions extends ReplicaOptions {
  /** The user the client writes for (`user` when omitted) */
  readonly user?: string;
  /** The limits of its history */
  readonly history?: UndoHistoryOptions;
  /** Makes the replica of the client (a `Replica` of the options when omitted) */
  readonly createReplica?: (options: ReplicaOptions) => Replica;
  /** Makes the history of the replica (an `UndoHistory` when omitted) */
  readonly createHistory?: (
    replica: Replica,
    limits: UndoHistoryOptions | undefined,
  ) => UndoHistory;
}

/** A client of a sequencer in memory: a replica, its history and its link to the sequencer */
export class MemoryClient {
  /** Its replica */
  readonly replica: Replica;
  /** Its history */
  readonly history: UndoHistory;
  /** Whether it sends and receives (false while offline) */
  online = true;
  /** What receiving each batch did, in order */
  readonly received: ReceivedBatch[] = [];
  /** The user the client writes for (`user` when the options name none) */
  readonly user: string;

  constructor(
    /** The sequencer it sends to */
    readonly sequencer: MemorySequencer,
    options: MemoryClientOptions,
  ) {
    this.user = options.user ?? 'user';
    this.replica = options.createReplica ? options.createReplica(options) : new Replica(options);
    this.history = options.createHistory
      ? options.createHistory(this.replica, options.history)
      : new UndoHistory(this.replica, options.history);
  }

  /** Makes an edit, put on the history; returns the number of its batch */
  edit(operations: readonly Operation[], purpose = 'edit'): number {
    return this.history.edit(operations, purpose);
  }

  /** Sends the batches not sent yet (nothing while offline) */
  send(): void {
    if (!this.online) return;
    for (const b of this.replica.takeOutgoing()) {
      const answer = this.sequencer.submit(b, this.user);
      if ('refused' in answer) this.replica.refuse(b.batchNumber, answer.retryable, answer.refused);
    }
  }

  /** Applies the batches of the sequencer it has not applied, up to a serial (nothing offline) */
  receive(upTo = Number.POSITIVE_INFINITY): void {
    if (!this.online) return;
    for (const b of this.sequencer.log.slice(this.replica.confirmed.serial)) {
      if (b.serial > upTo) break;
      const r = this.replica.receive(b);
      this.history.receive(r);
      this.received.push(r);
    }
  }

  /** Goes offline: what is written meanwhile waits */
  goOffline(): void {
    this.online = false;
    this.replica.setMark('offline', true);
  }

  /** Comes back: sends again what waits (the sequencer drops what it has), then catches up */
  goOnline(): void {
    this.online = true;
    this.replica.setMark('offline', false);
    this.replica.resend();
    this.send();
  }

  /** The summary of the confirmed state */
  getConfirmedSummary(): Summary {
    return summarize(this.replica.confirmed);
  }

  /** The summary of the shown state */
  getShownSummary(): Summary {
    return summarize(this.replica.shown);
  }

  /** The value of a field of a record as shown (undefined when there is none) */
  getShownValue(id: string, field: string): Value | undefined {
    return this.getShownSummary().records.find((r) => r.id === id)?.fields[field];
  }
}

/** Sends and receives on every client until nothing waits (on the clients online) */
export function syncClients(...clients: MemoryClient[]): void {
  for (let i = 0; i < 10; i++) {
    for (const c of clients) c.send();
    for (const c of clients) c.receive();
    if (clients.every((c) => c.replica.waiting.length === 0 || !c.online)) return;
  }
}

// What the tests of an extension of the protocol use besides: these names may change in a minor
// version, as those of `@sakuzu/tsuzuri-client/rules`
export { rowIdsOf } from './ids.js';
export {
  type Message,
  MessageSequencer,
  type MessageSequencerOptions,
  type ServerConnection,
} from './message-sequencer.js';
export { remapReferences } from './remap.js';
export { type ColumnSelection, RowBlockReader } from './row-block-reader.js';
export { sha256 } from './sha256.js';
