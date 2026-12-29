// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Where an instance keeps its batches until they have their serials, across reloads and the end
 * of the client (the local store, the protocol, section 17)
 *
 * The client keeps every batch it makes here until the sequencer gives it its serial, and the
 * batches it could not save (skipped whole by the rules, refused for good, or not made again
 * under a new writer id), never dropping them: the writer may write them again, or export them.
 * An instance that opens the document next takes the batches a closed instance left and sends them
 * under the writer of that instance (`adopt`).
 *
 * The store is given to the connection, so that a client keeps it in IndexedDB
 * (`indexeddb-local-batch-store.ts`) and a test in memory ({@link MemoryLocalBatchStore}). A
 * batch is kept as the canonical bytes of its value, so that every value (a date among them)
 * comes back as it was written.
 */

import { decodeCanonicalValue, encodeCanonicalValue, type Value } from '@sakuzu/tabane';
import type { Applied, SkipReason } from './apply.js';
import type { Batch } from './batch.js';
import type { FailedBatch, FailedBatchReason } from './replica.js';

/** What a local store of batches holds */
export interface LocalBatchStoreContents {
  /** The batches that wait for their serials, by writer and in the order of their numbers */
  readonly waiting: readonly Batch[];
  /** The batches not saved */
  readonly failed: readonly FailedBatch[];
}

/** The key of a batch in a local store: its writer and its number */
export interface LocalBatchKey {
  /** The writer id */
  readonly writer: string;
  /** The number of the batch */
  readonly batchNumber: number;
}

/**
 * Where the batches of a document wait
 *
 * The connection calls it in the order the batches move, and does not wait for a write before
 * the next: a store applies the calls in the order they came. What a write rejects with is told to
 * the listeners of the errors of the connection (`localBatches`)
 */
export interface LocalBatchStore {
  /** Keeps a batch that waits for its serial */
  put(batch: Batch): Promise<void>;
  /**
   * Forgets a batch that waits: it has its serial, or was dropped before it was sent (an undo,
   * `Replica.dropUnsent`)
   */
  delete(writerId: string, batchNumber: number): Promise<void>;
  /**
   * Forgets a batch that waits because it has its serial, in place of {@link delete}: called once
   * the confirmed state reached that serial, and before a batch after it is applied, unless the
   * replica opened from a snapshot that holds more. A store that has it may keep what the document
   * does not hold of the batch: what it wrote over what is no more there, for instance. A store
   * without it is given `delete`. A batch the sequencer accepted when the replica is closed with
   * `schema` is given to `delete`: its serial is not reached
   *
   * @param batch - The batch as it was sent
   * @param serial - Its serial
   * @param applied - What applying it did, operation by operation. Undefined when it was not
   *   applied here: the replica opened from a snapshot that holds it already
   */
  accept?(batch: Batch, serial: number, applied: Applied | undefined): Promise<void>;
  /** Keeps a batch not saved: it no longer waits (its row of a waiting batch goes with it) */
  putFailed(failed: FailedBatch): Promise<void>;
  /** Forgets a batch not saved (the writer wrote it again, or let it go) */
  deleteFailed(writerId: string, batchNumber: number): Promise<void>;
  /** Everything it holds */
  list(): Promise<LocalBatchStoreContents>;
  /**
   * The waiting batches made again under a new writer id (`Connection` after `collision` or
   * `writerInUse`), in one call: a store that writes them at once (one transaction) never holds
   * the batches neither under the writer before nor under the new one. A store without it is given
   * the same as `delete`, `put` and `putFailed` calls. A key is in one list at most
   *
   * @param writer - The new writer id
   * @param deleted - The batches of the writer before that leave the store
   * @param put - The batches that wait now and the store does not hold: those made again, and the
   *   waiting batches the sequencer accepted, which keep their keys
   * @param remadeFrom - For each of `put`, at the same index, the key of the batch it was made
   *   again from, null for one not made again
   * @param failed - The waiting batches not made again (they would be skipped whole), under their
   *   keys before: they are kept as failed
   * @param recordIds - The id of each record the batches made again make, by its id before
   *   (`WriterChange.recordIds`)
   */
  changeWriter?(
    writer: string,
    deleted: readonly LocalBatchKey[],
    put: readonly Batch[],
    remadeFrom: readonly (LocalBatchKey | null)[],
    failed: readonly FailedBatch[],
    recordIds: ReadonlyMap<string, string>,
  ): Promise<void>;
  /**
   * A batch adopted from an instance that closed, which the product gave up before it was sent
   * (`Connection.dropAdopted`). A store without it keeps the batch waiting, and the next instance
   * adopts it again
   */
  putDropped?(batch: Batch): Promise<void>;
}

/** The bytes of a batch */
export function encodeBatch(batch: Batch): Uint8Array {
  return encodeCanonicalValue(batch as unknown as Value);
}

/** A batch of its bytes */
export function decodeBatch(bytes: Uint8Array): Batch {
  return decodeCanonicalValue(bytes) as unknown as Batch;
}

/** The order of batches: by writer, then by number */
function byWriterAndNumber(a: Batch, b: Batch): number {
  if (a.writer !== b.writer) return a.writer < b.writer ? -1 : 1;
  return a.batchNumber - b.batchNumber;
}

/** A store of the batches in memory (a test, or a client that keeps nothing across reloads) */
export class MemoryLocalBatchStore implements LocalBatchStore {
  readonly #waiting = new Map<string, Uint8Array>();
  readonly #failed = new Map<
    string,
    { bytes: Uint8Array; reason: FailedBatchReason; skipReason?: SkipReason }
  >();

  async put(batch: Batch): Promise<void> {
    this.#waiting.set(key(batch.writer, batch.batchNumber), encodeBatch(batch));
  }

  async delete(writerId: string, batchNumber: number): Promise<void> {
    this.#waiting.delete(key(writerId, batchNumber));
  }

  async putFailed(failed: FailedBatch): Promise<void> {
    const k = key(failed.batch.writer, failed.batch.batchNumber);
    this.#waiting.delete(k);
    const { reason, skipReason } = failed;
    this.#failed.set(k, {
      bytes: encodeBatch(failed.batch),
      reason,
      ...(skipReason && { skipReason }),
    });
  }

  async deleteFailed(writerId: string, batchNumber: number): Promise<void> {
    this.#failed.delete(key(writerId, batchNumber));
  }

  async list(): Promise<LocalBatchStoreContents> {
    const waiting = [...this.#waiting.values()].map(decodeBatch).sort(byWriterAndNumber);
    const failed = [...this.#failed.values()]
      .map(({ bytes, reason, skipReason }) => ({
        batch: decodeBatch(bytes),
        reason,
        ...(skipReason && { skipReason }),
      }))
      .sort((a, b) => byWriterAndNumber(a.batch, b.batch));
    return { waiting, failed };
  }
}

function key(writerId: string, batchNumber: number): string {
  return `${writerId}/${batchNumber}`;
}
