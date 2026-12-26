// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The batches of a document kept in IndexedDB, and the lock that lets one instance hold them
 *
 * A client keeps the batches that wait for their serials (and the ones not saved) across reloads
 * and its end. One instance at a time holds the store of a document, by a lock of Web Locks: the
 * instance that holds it writes its batches there and sends the batches the instances that closed
 * left (`adopt`); an instance that does not get it keeps its batches in memory, or waits for the
 * lock.
 */

import type { SkipReason } from './apply.js';
import type { Batch } from './batch.js';
import {
  decodeBatch,
  encodeBatch,
  type LocalBatchKey,
  type LocalBatchStore,
  type LocalBatchStoreContents,
} from './local-batch-store.js';
import type { FailedBatch, FailedBatchReason } from './replica.js';

/** The version of the database */
const VERSION = 1;
const WAITING = 'waiting';
const FAILED = 'failed';

/** A batch as the database holds it */
interface Row {
  readonly writer: string;
  readonly batchNumber: number;
  readonly bytes: Uint8Array;
  /** Why a batch not saved was not (absent for a batch that waits) */
  readonly reason?: FailedBatchReason;
  /** Why the sequencer would have skipped it whole, for one refused by its rules */
  readonly skipReason?: SkipReason;
}

/** The row of a batch that waits */
function waitingRow(batch: Batch): Row {
  return { writer: batch.writer, batchNumber: batch.batchNumber, bytes: encodeBatch(batch) };
}

/** The row of a batch not saved */
function failedRow({ batch, reason, skipReason }: FailedBatch): Row {
  return { ...waitingRow(batch), reason, ...(skipReason && { skipReason }) };
}

/** The options of {@link openIndexedDBLocalBatchStore} */
export interface IndexedDBLocalBatchStoreOptions {
  /** The name of the database (one per document) */
  readonly name: string;
  /** The IndexedDB to use (`globalThis.indexedDB` when omitted) */
  readonly indexedDB?: IDBFactory;
}

/**
 * Opens the store of the batches of a document in IndexedDB
 *
 * @throws when there is no IndexedDB, or the database cannot be opened
 */
export async function openIndexedDBLocalBatchStore(
  options: IndexedDBLocalBatchStoreOptions,
): Promise<LocalBatchStore> {
  const factory = options.indexedDB ?? globalThis.indexedDB;
  if (!factory) throw new Error('There is no IndexedDB');
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(options.name, VERSION);
    request.onupgradeneeded = () => {
      const opened = request.result;
      for (const name of [WAITING, FAILED]) {
        if (!opened.objectStoreNames.contains(name)) {
          opened.createObjectStore(name, { keyPath: ['writer', 'batchNumber'] });
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB did not open'));
  });
  return new IndexedDBLocalBatchStore(db);
}

class IndexedDBLocalBatchStore implements LocalBatchStore {
  constructor(readonly db: IDBDatabase) {}

  put(batch: Batch): Promise<void> {
    const row = waitingRow(batch);
    return this.#write([WAITING], (stores) => {
      stores[WAITING]?.put(row);
    });
  }

  delete(writerId: string, batchNumber: number): Promise<void> {
    return this.#write([WAITING], (stores) => {
      stores[WAITING]?.delete([writerId, batchNumber]);
    });
  }

  putFailed(failed: FailedBatch): Promise<void> {
    const row = failedRow(failed);
    return this.#write([WAITING, FAILED], (stores) => {
      stores[WAITING]?.delete([row.writer, row.batchNumber]);
      stores[FAILED]?.put(row);
    });
  }

  /**
   * The waiting batches made again under a new writer id, in one transaction: the store holds
   * them under the writer before or under the new one, never neither
   */
  changeWriter(
    _writer: string,
    deleted: readonly LocalBatchKey[],
    put: readonly Batch[],
    _remadeFrom: readonly (LocalBatchKey | null)[],
    failed: readonly FailedBatch[],
  ): Promise<void> {
    const rows = put.map(waitingRow);
    const failedRows = failed.map(failedRow);
    return this.#write([WAITING, FAILED], (stores) => {
      for (const k of deleted) stores[WAITING]?.delete([k.writer, k.batchNumber]);
      for (const row of rows) stores[WAITING]?.put(row);
      for (const row of failedRows) {
        stores[WAITING]?.delete([row.writer, row.batchNumber]);
        stores[FAILED]?.put(row);
      }
    });
  }

  deleteFailed(writerId: string, batchNumber: number): Promise<void> {
    return this.#write([FAILED], (stores) => {
      stores[FAILED]?.delete([writerId, batchNumber]);
    });
  }

  async list(): Promise<LocalBatchStoreContents> {
    const tx = this.db.transaction([WAITING, FAILED], 'readonly');
    const [waiting, failed] = await Promise.all([
      requestOf<Row[]>(tx.objectStore(WAITING).getAll()),
      requestOf<Row[]>(tx.objectStore(FAILED).getAll()),
    ]);
    return {
      waiting: waiting.map((row) => decodeBatch(row.bytes)),
      failed: failed.map((row) => ({
        batch: decodeBatch(row.bytes),
        reason: row.reason as FailedBatchReason,
        ...(row.skipReason && { skipReason: row.skipReason }),
      })),
    };
  }

  /** Runs writes in one transaction, resolved once it is done */
  #write(
    names: readonly string[],
    write: (stores: Record<string, IDBObjectStore>) => void,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction([...names], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB did not write'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB did not write'));
      const stores: Record<string, IDBObjectStore> = {};
      for (const name of names) stores[name] = tx.objectStore(name);
      write(stores);
    });
  }
}

function requestOf<T>(request: IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB did not read'));
  });
}

/** A lock held by this instance */
export interface InstanceLock {
  /** Lets go of the lock. The promise resolves once another instance can take it */
  release(): Promise<void>;
}

/** The Web Locks an instance asks for its lock, as far as this module uses them */
export interface InstanceLockManager {
  /** Asks for a lock, and holds it until the promise of `callback` settles */
  request(
    name: string,
    options: { ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<void> | undefined,
  ): Promise<unknown>;
}

/**
 * Takes the lock of the store of a document for this instance
 *
 * @param name - The name of the lock (one per document)
 * @param options - The Web Locks (`navigator.locks` when omitted), and whether to wait for the
 *   lock while another instance holds it
 * @returns The lock, or null when another instance holds it (and this one does not wait) or there
 *   are no Web Locks
 */
export function acquireInstanceLock(
  name: string,
  options: { locks?: InstanceLockManager; wait?: boolean } = {},
): Promise<InstanceLock | null> {
  const locks =
    options.locks ??
    (globalThis as { navigator?: { locks?: InstanceLockManager } }).navigator?.locks ??
    null;
  if (!locks) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const over: Promise<unknown> = locks.request(
      name,
      options.wait ? {} : { ifAvailable: true },
      (lock) => {
        if (!lock) {
          resolve(null);
          return undefined;
        }
        return new Promise<void>((letGo) => {
          const release = async () => {
            letGo();
            // Settled once the lock is let go of (rejected when it was taken from this instance)
            await over.catch(() => undefined);
          };
          resolve({ release });
        });
      },
    );
    over.catch(reject);
  });
}
