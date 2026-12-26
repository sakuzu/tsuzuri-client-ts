// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A fake IndexedDB and fake Web Locks, as far as the store of the batches uses them, for tests
 * that run without a runtime of the web
 *
 * The databases live as long as the factory, so a test opens one again as an instance that opens the
 * document after another closed. Requests and transactions complete in a later task, as they do in
 * a runtime of the web. The values are copied with `structuredClone` when they are written and read.
 */

import type { InstanceLockManager } from '../../src/indexeddb-local-batch-store.js';

type Listener = (() => void) | null;

class FakeRequest<T> {
  result!: T;
  error: Error | null = null;
  onsuccess: Listener = null;
  onerror: Listener = null;
  onupgradeneeded: Listener = null;
}

class FakeStore {
  readonly rows = new Map<string, unknown>();
  constructor(readonly keyPath: readonly string[]) {}

  keyOf(value: unknown): string {
    return JSON.stringify(this.keyPath.map((k) => (value as Record<string, unknown>)[k]));
  }
}

class FakeObjectStore {
  constructor(
    readonly store: FakeStore,
    readonly tx: FakeTransaction,
  ) {}

  put(value: unknown): FakeRequest<unknown> {
    return this.tx.run(() => {
      this.store.rows.set(this.store.keyOf(value), structuredClone(value));
      return undefined;
    });
  }

  delete(key: unknown): FakeRequest<unknown> {
    return this.tx.run(() => {
      this.store.rows.delete(JSON.stringify(key));
      return undefined;
    });
  }

  getAll(): FakeRequest<unknown[]> {
    return this.tx.run(() => [...this.store.rows.values()].map((row) => structuredClone(row)));
  }
}

class FakeTransaction {
  oncomplete: Listener = null;
  onerror: Listener = null;
  onabort: Listener = null;
  error: Error | null = null;
  #pending = 0;
  #done = false;

  constructor(readonly db: FakeDatabase) {
    // A transaction with no request completes too
    setTimeout(() => this.#maybeComplete(), 0);
  }

  objectStore(name: string): FakeObjectStore {
    const store = this.db.stores.get(name);
    if (!store) throw new Error(`no object store ${name}`);
    return new FakeObjectStore(store, this);
  }

  run<T>(work: () => T): FakeRequest<T> {
    const request = new FakeRequest<T>();
    this.#pending++;
    setTimeout(() => {
      request.result = work();
      request.onsuccess?.();
      this.#pending--;
      this.#maybeComplete();
    }, 0);
    return request;
  }

  #maybeComplete(): void {
    if (this.#done || this.#pending > 0) return;
    this.#done = true;
    this.oncomplete?.();
  }
}

class FakeDatabase {
  readonly stores = new Map<string, FakeStore>();
  readonly objectStoreNames = {
    contains: (name: string) => this.stores.has(name),
  };

  createObjectStore(name: string, options: { keyPath: string | string[] }): void {
    const keyPath = Array.isArray(options.keyPath) ? options.keyPath : [options.keyPath];
    this.stores.set(name, new FakeStore(keyPath));
  }

  transaction(_names: string | string[], _mode?: string): FakeTransaction {
    return new FakeTransaction(this);
  }
}

/** A fake IndexedDB: open a database by name, which stays as long as the factory */
export class FakeIndexedDB {
  readonly #databases = new Map<string, { version: number; db: FakeDatabase }>();

  open(name: string, version = 1): FakeRequest<FakeDatabase> {
    const request = new FakeRequest<FakeDatabase>();
    setTimeout(() => {
      let entry = this.#databases.get(name);
      const upgrade = !entry || entry.version < version;
      if (!entry) {
        entry = { version, db: new FakeDatabase() };
        this.#databases.set(name, entry);
      }
      entry.version = Math.max(entry.version, version);
      request.result = entry.db;
      if (upgrade) request.onupgradeneeded?.();
      request.onsuccess?.();
    }, 0);
    return request;
  }

  /** The factory as the type of IndexedDB */
  get factory(): IDBFactory {
    return this as unknown as IDBFactory;
  }
}

/** Fake Web Locks: one holder per name, the others waiting in turn */
export class FakeLocks implements InstanceLockManager {
  readonly #held = new Set<string>();
  readonly #queues = new Map<string, (() => void)[]>();

  async request(
    name: string,
    options: { ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<void> | undefined,
  ): Promise<unknown> {
    if (this.#held.has(name)) {
      if (options.ifAvailable) return callback(null);
      await new Promise<void>((resolve) => {
        const queue = this.#queues.get(name) ?? [];
        queue.push(resolve);
        this.#queues.set(name, queue);
      });
    }
    this.#held.add(name);
    try {
      return await callback({ name });
    } finally {
      this.#held.delete(name);
      this.#queues.get(name)?.shift()?.();
    }
  }
}
