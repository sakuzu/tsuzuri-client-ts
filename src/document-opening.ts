// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A document a connection opens into a state of the product's own
 * (`ConnectionOptions.openDocument`): what the product is given and when, and the opening as the
 * connection holds it ({@link OpeningDocument}), which alone calls the functions of the product
 */

import type { Cache, Page } from '@sakuzu/tabane';

import type { GivenUp } from './given-up.js';
import type { Schema } from './schema.js';
import {
  checkSharedRows,
  putSharedBlock,
  putSnapshotBlock,
  type Snapshot,
  type SnapshotBlock,
  snapshotState,
} from './snapshot.js';
import { MemoryRulesState, type RulesState } from './store.js';

/**
 * A document being opened into a state of the product's own
 *
 * A connection opens the document from a snapshot when the replica holds nothing, and again when
 * the sequencer no longer keeps the batches (a `reset`). The product is given the manifest it read
 * (`openDocument`), each block as its file comes (`putBlock`), and gives the confirmed state the
 * replica opens from once every block was put (`finish`). Meanwhile the replica stays on the
 * confirmed state it had: the product makes the new one beside it. What the product calls of the
 * connection in these functions (`close`, `connect`, `sendWaiting`) is taken as a call from a
 * listener of the connection.
 *
 * A snapshot may share rows of the attaches (`sharedRows` of the snapshot): the blocks of the
 * imports they are read from are given too, each once (`putSharedBlock`, or `putSharedBlockFile`),
 * in any order with those of the snapshot. The product puts them with the function
 * `putSharedBlock` of the package, and calls `checkSharedRows` in its `finish`, on the state it
 * put the blocks in, before it changes what it shows: once `finish` returned, the document it
 * showed before is given up. What `checkSharedRows` throws, `finish` throws, and the connection
 * tells it as any error of `finish`.
 *
 * An opening ends once, by one of: `finish` is called (whether it returns or throws), `putBlock` or
 * `putSharedBlock` throws, or `abandon` is called. Nothing of it is called once it ended, a file
 * that comes late neither. It is marked ended before `abandon` is called: a close in `abandon` does
 * not call it again.
 *
 * `abandon` is called whenever the connection no longer goes on with an opening that did not end,
 * there and then:
 *
 * - In `close`, a close in a function of the product too: nothing more of the opening is called
 *   once that function returned
 * - When the connection ends: its transport ended, or what could not be opened ended it
 * - When the next reset comes, or a welcome again that opens the document again: before the next
 *   `openDocument`
 * - When `connect` opens the connection again. From outside, the opening is left once the
 *   credential came, as the new transport is opened: until then it goes on, and may finish. In a
 *   function of the product, it is left as that function returns
 * - When a file of a block cannot be read as a block: the connection ends too
 * - When the connection was closed or ended as `openDocument` returned: at once, on what it gave
 * - When the snapshot shares rows and what `openDocument` gave takes no shared block: the
 *   connection tells it (`snapshot`) and ends, as for a file that cannot be read. A document is
 *   never opened with those rows missing
 *
 * A file the store of blocks fails to read is not one of these: it is read again after a while, as
 * the blocks of the batches are, and the opening goes on meanwhile. An error of the product
 * (`openDocument` throws or gives what is not an opening, `putBlock` or `putSharedBlock` throws,
 * `finish` throws or gives what is not a state at the serial of the snapshot) is not abandoned
 * either: it is told to the listeners of the errors (`snapshot`) there and then, and the connection
 * ends, to open again after a while from a new `openDocument`; when the product closed or connected
 * the connection in that call, it is told only. What `abandon` throws is told to the listeners of the errors too.
 */
export interface DocumentOpening {
  /**
   * Takes a block of the snapshot as its file holds it: its row blocks,
   * and the caches of the file. Called once per block, in any order.
   */
  putBlock(block: SnapshotBlock, rowBlocks: readonly Page[], caches: readonly Cache[]): void;
  /**
   * Takes a block of the snapshot as the bytes of its file, which the product reads itself (in a
   * Worker, for instance): its row blocks and its caches are what `readStoreBlock` reads of it,
   * the caches the store of blocks gave with it (`caches`) taking the place of those of the same
   * part and name. When the product gives it, the connection reads no file of a block and calls it
   * in place of `putBlock`, once per block, in any order. What it throws is taken as a file that is
   * not a block: told to the listeners of the errors (`snapshot`), the opening is abandoned and the
   * connection ends
   */
  putBlockFile?(block: SnapshotBlock, file: Uint8Array, caches: readonly Cache[]): void;
  /**
   * Takes a block of an import the snapshot shares rows of, by its name, as {@link putBlock} takes
   * one of the snapshot. Called once per block, however many attaches and groups of `sharedRows`
   * read it. A product gives this or {@link putSharedBlockFile} to open a snapshot that shares rows
   */
  putSharedBlock?(block: string, pages: readonly Page[], caches: readonly Cache[]): void;
  /**
   * Takes a block of an import the snapshot shares rows of as the bytes of its file, as
   * {@link putBlockFile} takes one of the snapshot, in place of {@link putSharedBlock}
   */
  putSharedBlockFile?(block: string, file: Uint8Array, caches: readonly Cache[]): void;
  /**
   * Every block was put: returns the confirmed state the replica opens
   * from. The product changes what it shows only here, once `checkSharedRows` of the package
   * returned.
   */
  finish(): RulesState;
  /** The opening is given up (when: {@link DocumentOpening}): `finish` will not be called */
  abandon?(): void;
}

/**
 * The opening of a document into a state in memory: what a connection does when the product gives
 * none
 *
 * @param givenUp - What the snapshot holds of the records whose values an extension gave up
 */
export function memoryOpening(
  snapshot: Snapshot | null,
  schema: Schema,
  givenUp?: GivenUp,
): DocumentOpening {
  const state = snapshot ? snapshotState(snapshot, schema) : new MemoryRulesState(schema);
  if (givenUp) state.givenUp = givenUp;
  return {
    putBlock: (block, rowBlocks) => putSnapshotBlock(state, schema, block, rowBlocks),
    ...(snapshot && {
      putSharedBlock: (block, pages) => putSharedBlock(state, schema, snapshot, block, pages),
    }),
    finish: () => {
      if (snapshot) checkSharedRows(state, snapshot);
      return state;
    },
  };
}

/** Whether a value is what `openDocument` is to give */
export function isDocumentOpening(value: unknown): value is DocumentOpening {
  if (value === null || typeof value !== 'object') return false;
  const o = value as Partial<Record<keyof DocumentOpening, unknown>>;
  const absentOrFunction = (f: unknown) => f === undefined || typeof f === 'function';
  return (
    typeof o.putBlock === 'function' &&
    typeof o.finish === 'function' &&
    absentOrFunction(o.abandon) &&
    absentOrFunction(o.putBlockFile) &&
    absentOrFunction(o.putSharedBlock) &&
    absentOrFunction(o.putSharedBlockFile)
  );
}

/** The functions a state cannot be without */
const STATE_FUNCTIONS = [
  'getRecord',
  'putRecord',
  'listChildIds',
  'listRecordIds',
  'getBlock',
  'putBlock',
  'listBlockNames',
] as const;

/** Whether what `finish` gave is a state at a serial */
export function isStateAt(value: unknown, serial: number): value is RulesState {
  if (value === null || typeof value !== 'object') return false;
  const s = value as Partial<Record<keyof RulesState, unknown>>;
  return s.serial === serial && STATE_FUNCTIONS.every((name) => typeof s[name] === 'function');
}

/**
 * The caches of a block: those its file holds, then those the store of blocks gave with the file
 * (for a store whose files do not hold them). Of two of the same part and name, the one the store
 * gave is kept
 */
export function blockCaches(inFile: readonly Cache[], given: readonly Cache[]): readonly Cache[] {
  if (given.length === 0) return inFile;
  const key = (c: Cache) => `${c.part}/${c.name}`;
  const gave = new Set(given.map(key));
  return [...inFile.filter((c) => !gave.has(key(c))), ...given];
}

/** A block given to an opening: one of the snapshot, or one of an import, whose rows it shares */
export type GivenBlock = { readonly own: SnapshotBlock } | { readonly shared: string };

/** The name of a block given to an opening */
export function nameOfGiven(block: GivenBlock): string {
  return 'own' in block ? block.own.entry.digest : block.shared;
}

/** The function of a product that takes the bytes of the file of a block (undefined for none) */
function fileTaker(
  product: DocumentOpening,
  block: GivenBlock,
): ((file: Uint8Array, caches: readonly Cache[]) => void) | undefined {
  if ('own' in block) {
    if (!product.putBlockFile) return undefined;
    return (file, caches) => product.putBlockFile?.(block.own, file, caches);
  }
  if (!product.putSharedBlockFile) return undefined;
  return (file, caches) => product.putSharedBlockFile?.(block.shared, file, caches);
}

/** Calls the product from an opening, as the connection calls a listener */
export interface OpeningHost {
  /** Calls a function of the product: whether the connection is where it was once it returned */
  call(f: () => void): boolean;
  /** What `abandon` threw */
  abandonThrew(error: unknown): void;
}

/**
 * Abandons a document that was left: called once, by the one that left it. Whether the connection
 * is where it was once the product returned
 */
export type Abandon = () => boolean;

/** Where an opening is once `begin` or `put` called the product */
export type Step =
  /** It goes on. `stayed`: whether the connection is where it was once the product returned */
  | { readonly goes: true; readonly stayed: boolean }
  /** Nothing was called (it ended before), or it was left in the call: it ended */
  | { readonly over: true }
  /** The product failed, which ended it */
  | { readonly failed: unknown; readonly stayed: boolean }
  /**
   * It cannot be read, and did not end: the file is not a block (nothing was called), the product
   * that reads the files itself threw (`putBlockFile`, `putSharedBlockFile`), or, at `begin`, the
   * product takes no shared block of a snapshot that shares rows
   */
  | { readonly unreadable: unknown };

/** Where an opening is once `finish` called the product */
export type Finished =
  /** The replica opens from the state the product gave */
  | { readonly opens: RulesState }
  | { readonly over: true }
  | { readonly failed: unknown; readonly stayed: boolean };

/** What a function of the product returned or threw */
type Result<T> = { readonly value: T } | { readonly thrown: unknown };

/** What a call of the product did: what it returned or threw, and where the connection is then */
interface Called<T> {
  readonly stayed: boolean;
  readonly result: Result<T>;
}

const OVER: { readonly over: true } = { over: true };

/**
 * A document a connection opens: the serial of its snapshot, what the product gave to open it
 * into, the blocks put, and whether it ended. The functions of the product are called here only,
 * through {@link OpeningDocument.#call}: never once it ended, and one that ends it is marked first
 */
export class OpeningDocument {
  /** The serial of the snapshot (0 for the empty document) */
  readonly serial: number;
  readonly #host: OpeningHost;
  #product: DocumentOpening | null = null;
  #ended = false;
  readonly #put = new Set<string>();

  constructor(serial: number, host: OpeningHost) {
    this.serial = serial;
    this.#host = host;
  }

  /** Whether it ended: nothing of the product is called any more */
  get ended(): boolean {
    return this.#ended;
  }

  /**
   * Whether the product reads the file of a block itself (`putBlockFile`, `putSharedBlockFile`): the
   * connection then does not read it. False before the product opened the document
   */
  readsFile(block: GivenBlock): boolean {
    return this.#product !== null && fileTaker(this.#product, block) !== undefined;
  }

  /**
   * The product opens the document (`openDocument`, given as `open`). One left while the product
   * opened it is abandoned at once
   *
   * @param shares - Whether the snapshot shares rows: the product is to take their blocks
   */
  begin(open: () => unknown, shares = false): Step {
    const called = this.#call(open);
    if (!called) return OVER;
    const { stayed, result } = called;
    if (!('value' in result) || !isDocumentOpening(result.value)) {
      this.#ended = true;
      return {
        failed:
          'thrown' in result
            ? result.thrown
            : new Error('openDocument gave what is not an opening of a document'),
        stayed,
      };
    }
    const product = result.value;
    this.#product = product;
    if (this.#ended) {
      this.#abandon(product);
      return OVER;
    }
    // Told once the connection stayed only: one that moved leaves the opening (`goes`)
    if (stayed && shares && !product.putSharedBlock && !product.putSharedBlockFile) {
      return { unreadable: new Error('the opening takes no block of the rows a snapshot shares') };
    }
    return { goes: true, stayed };
  }

  /**
   * The product takes a block, once each (one put already is dropped): `read` gives its row blocks
   * and caches, and what it throws is given as unreadable, the product called for nothing. Nothing
   * is read once it ended
   */
  put(
    block: GivenBlock,
    read: () => {
      readonly rowBlocks: readonly Page[];
      readonly caches: readonly Cache[];
    },
  ): Step {
    if (this.#ended) return OVER;
    const name = nameOfGiven(block);
    if (this.#put.has(name)) return { goes: true, stayed: true };
    let rowBlocks: readonly Page[];
    let caches: readonly Cache[];
    try {
      ({ rowBlocks, caches } = read());
    } catch (error) {
      return { unreadable: error };
    }
    this.#put.add(name);
    const called = this.#call(() => {
      const product = this.#given();
      if ('own' in block) product.putBlock(block.own, rowBlocks, caches);
      else product.putSharedBlock?.(block.shared, rowBlocks, caches);
    });
    if (!called) return OVER;
    const { stayed, result } = called;
    if ('thrown' in result) {
      this.#ended = true;
      return { failed: result.thrown, stayed };
    }
    return this.#ended ? OVER : { goes: true, stayed };
  }

  /**
   * The product takes a block from the bytes of its file when it reads the files itself
   * (`putBlockFile`, `putSharedBlockFile`), once each: what it throws is given as unreadable, or as
   * a failure told only when the product moved the connection as it threw. Otherwise as
   * {@link put}, `read` reading the file
   */
  putFile(
    block: GivenBlock,
    file: Uint8Array,
    caches: readonly Cache[],
    read: () => {
      readonly rowBlocks: readonly Page[];
      readonly caches: readonly Cache[];
    },
  ): Step {
    if (this.#ended) return OVER;
    const take = fileTaker(this.#given(), block);
    if (!take) return this.put(block, read);
    const name = nameOfGiven(block);
    if (this.#put.has(name)) return { goes: true, stayed: true };
    this.#put.add(name);
    const called = this.#call(() => take(file, caches));
    if (!called || this.#ended) return OVER;
    const { stayed, result } = called;
    if ('thrown' in result) {
      if (stayed) return { unreadable: result.thrown };
      // The product moved the connection as it threw: told only, as `put` tells it
      this.#ended = true;
      return { failed: result.thrown, stayed: false };
    }
    return { goes: true, stayed };
  }

  /** The product gives the state the replica opens from: it ends here */
  finish(): Finished {
    const called = this.#call(() => this.#given().finish(), true);
    if (!called) return OVER;
    const { stayed, result } = called;
    if ('value' in result && isStateAt(result.value, this.serial)) return { opens: result.value };
    return {
      failed:
        'thrown' in result
          ? result.thrown
          : new Error(`finish gave what is not a state at the serial ${this.serial}`),
      stayed,
    };
  }

  /**
   * It is left, and ended: the abandon owed to the product, which the one that left it calls once
   * it settled what the connection is. Null when it ended already, the product has not given it
   * yet ({@link begin} abandons it then), or gave one without `abandon`
   */
  leave(): Abandon | null {
    if (this.#ended) return null;
    this.#ended = true;
    const product = this.#product;
    return product?.abandon ? () => this.#abandon(product) : null;
  }

  /** What the product gave to open the document into (`begin` went on) */
  #given(): DocumentOpening {
    return this.#product as DocumentOpening;
  }

  /**
   * Calls a function of the product: never once the opening ended, and marked ended first when
   * the call ends it. Null when nothing was called
   */
  #call<T>(call: () => T, ends = false): Called<T> | null {
    if (this.#ended) return null;
    if (ends) this.#ended = true;
    let result: Result<T> = { thrown: undefined };
    const stayed = this.#host.call(() => {
      try {
        result = { value: call() };
      } catch (thrown) {
        result = { thrown };
      }
    });
    return { stayed, result };
  }

  /** Tells the product the opening is given up: what it throws is told by the host */
  #abandon(product: DocumentOpening): boolean {
    if (!product.abandon) return true;
    return this.#host.call(() => {
      try {
        product.abandon?.();
      } catch (error) {
        this.#host.abandonThrew(error);
      }
    });
  }
}
