// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The blocks the batches attach, fetched before the batches are applied (the protocol, section
 * 13.2)
 *
 * A replica reads the rows of a block when it applies the batch that attaches it, and cannot wait
 * then. The connection keeps the batches that came until their turn in the order of the serials;
 * the gate fetches the blocks they attach as soon as they come (a few at once, the blocks of the
 * earlier batches first), and the connection applies a batch only once its blocks are held. So a
 * batch waits for its blocks, the batches after it wait for it (none goes past it), and a batch of
 * another writer that writes a row of a block not applied yet is applied after the block.
 *
 * A block that cannot be fetched stops the batches there: the source of the blocks tells it, and
 * the gate fetches it again after a while (1 second, twice as long each time up to 30 seconds).
 * Nothing is skipped. The failures are those of one opening by the product: closing the connection
 * forgets them (`forgetFailures`).
 *
 * With a source of blocks that cannot fetch (`has` and `load`), every block is taken as held.
 *
 * The files of a snapshot pass through the gate too, but are not held: each is handed on as it
 * comes (`readFiles`), and the ones that cannot be read are read again after a while, as above.
 */

import type { Cache } from '@sakuzu/tabane';
import type { BlockSource } from './apply.js';
import type { AttachOperation, Batch } from './batch.js';
import { TsuzuriError } from './errors.js';

/** Takes a file the store of blocks gave: its name, its content and the caches of its file */
export type FileTaker = (
  name: string,
  content: Uint8Array,
  caches: readonly Cache[],
) => void | Promise<void>;

/**
 * The blocks of the document: the rows of each (what an attach puts), and the content and the
 * caches of the blocks it holds
 *
 * A source of blocks that can tell whether it holds a block and fetch the ones it does not
 * (`has` and `load`) lets a connection fetch the blocks a batch attaches before it applies the
 * batch; without them, every block is taken as held
 */
export interface BlockStore extends BlockSource {
  /** The content of a block (its bytes once its parts are decompressed); undefined when unknown */
  getContent?(name: string): Uint8Array | undefined;
  /**
   * The caches of the file of a block, each after the part of its row block (the part of row
   * block `k` is `k + 1`); undefined when unknown
   */
  getCaches?(name: string): readonly Cache[] | undefined;
  /**
   * Keeps a block this client made (a block of an import, `writeImportBlocks`): its rows are given
   * by `getRows` from then on, and its file is put in the store of blocks, with its caches, before
   * the batch that attaches it is sent. The promise, when it gives one, resolves once the store of
   * blocks holds it
   */
  add?(name: string, content: Uint8Array, caches?: readonly Cache[]): void | Promise<void>;
  /** Whether it holds a block (its rows can be given) */
  has?(name: string): boolean;
  /** Fetches the blocks it does not hold; the promise rejects when one could not be fetched */
  load?(names: readonly string[]): Promise<void>;
  /**
   * Reads the files of a snapshot, in the order of their names, without holding them: each is given
   * to `take` as it comes, and each file it gives is given before the promise settles. The takes run
   * one after another in that order, whether or not the source waits for the promise each gives:
   * the gate (so the connection) waits for every take given before the promise settles. The promise
   * rejects when one could not be read. A source without it opens no snapshot
   */
  readFiles?(names: readonly string[], take: FileTaker): Promise<void>;
}

/** The longest wait before fetching again (ms) */
const MAX_DELAY = 30_000;

/** The names of the blocks a batch attaches, each once: many attaches may take the rows of one */
function attachedBlocks(batch: Batch): string[] {
  const attaches = batch.operations.filter((op): op is AttachOperation => op.type === 'attach');
  return [...new Set(attaches.map((op) => op.block))];
}

/** What the gate knows of the fetches since the connection was closed last */
interface Fetches {
  /** The blocks being fetched */
  readonly loading: Set<string>;
  /** The failures in a row */
  failures: number;
  /** Whether a fetch failed and the gate waits to fetch again */
  waiting: boolean;
}

const newFetches = (): Fetches => ({ loading: new Set(), failures: 0, waiting: false });

/** The blocks the batches attach, fetched before the batches are applied */
export class BlockGate {
  readonly #blocks: BlockStore | null;
  readonly #source: BlockStore | null;
  readonly #ready: () => void;
  readonly #setTimer: (task: () => void, ms: number) => void;
  #fetches = newFetches();

  /**
   * @param blocks - The blocks of the document
   * @param ready - Told when blocks came (the batches waiting for them may be applied), and when
   *   a fetch failed (`failing`)
   */
  constructor(
    blocks: BlockStore | null,
    ready: () => void,
    setTimer: (task: () => void, ms: number) => void,
  ) {
    this.#blocks = blocks?.has && blocks.load ? blocks : null;
    this.#source = blocks;
    this.#ready = ready;
    this.#setTimer = setTimer;
  }

  /** Whether a fetch failed, and the blocks are fetched again after a while */
  get failing(): boolean {
    return this.#fetches.waiting;
  }

  /**
   * Forgets the failures, and the wait after them: the connection was closed, and opened again it
   * fetches at once. A fetch that runs still gives its blocks, and its failure counts no more (a
   * source may end the fetches as the connection is closed)
   */
  forgetFailures(): void {
    this.#fetches = newFetches();
  }

  /** Whether every block a batch attaches is held */
  ready(batch: Batch): boolean {
    const blocks = this.#blocks;
    if (!blocks) return true;
    return attachedBlocks(batch).every((name) => blocks.has?.(name) === true);
  }

  /** Fetches the blocks the batches attach that are not held, those of the first batches first */
  want(batches: Iterable<Batch>): void {
    const fetches = this.#fetches;
    if (fetches.waiting) return;
    const list = [...batches];
    const blocks = this.#blocks;
    if (!blocks) return;
    for (const batch of list) {
      const names = attachedBlocks(batch).filter(
        (name) => !blocks.has?.(name) && !fetches.loading.has(name),
      );
      if (names.length === 0) continue;
      for (const name of names) fetches.loading.add(name);
      const done = () => {
        for (const name of names) fetches.loading.delete(name);
      };
      (blocks.load?.(names) ?? Promise.resolve()).then(
        () => {
          done();
          fetches.failures = 0;
          this.#ready();
        },
        () => {
          done();
          this.#failed(fetches);
        },
      );
    }
  }

  /** Whether the source of the blocks reads the files of a snapshot */
  get readsFiles(): boolean {
    return this.#source?.readFiles !== undefined;
  }

  /**
   * Reads files of a snapshot, in the order of their names, again after a while from the first one
   * that could not be read, until every one came
   *
   * @param take - Takes each file, one after another in the order they come, even when the source
   *   does not wait for one before it gives the next: what it throws rejects once the takes
   *   given ended, the file is not read again
   * @param wanted - Whether the files are still wanted: the reading ends when they are not
   * @returns Whether every file came
   * @throws TsuzuriError (`environment`) when the source of the blocks reads no file of a snapshot
   */
  async readFiles(
    names: readonly string[],
    take: FileTaker,
    wanted: () => boolean,
  ): Promise<boolean> {
    const source = this.#source;
    if (!source?.readFiles) {
      throw new TsuzuriError('environment', 'the source of the blocks reads no file of a snapshot');
    }
    const left = new Set(names);
    let failures = 0;
    let thrown: { readonly error: unknown } | null = null;
    // The takes given, one after another: the last of them, which never rejects
    let taking: Promise<void> = Promise.resolve();
    while (left.size > 0) {
      if (!wanted()) return false;
      let failed = false;
      const before = left.size;
      try {
        await source.readFiles([...left], (name, content, caches) => {
          if (!wanted() || thrown) return Promise.resolve();
          left.delete(name);
          const taken = taking.then(async () => {
            if (!wanted() || thrown) return;
            try {
              await take(name, content, caches);
            } catch (error) {
              thrown = { error };
              throw error;
            }
          });
          taking = taken.catch(() => undefined);
          return taken;
        });
      } catch {
        failed = true;
      }
      await taking;
      if (thrown) throw (thrown as { readonly error: unknown }).error;
      if (!wanted()) return false;
      // A source that gave none of the files left, and told no failure, is asked again after a while
      // too
      if (failed || left.size === before) {
        const wait = Math.min(1000 * 2 ** failures++, MAX_DELAY);
        await new Promise<void>((resolve) => this.#setTimer(resolve, wait));
      }
    }
    return wanted();
  }

  /**
   * Puts again the blocks of this client a batch attaches, which the sequencer does not hold
   * (`blockMissing`): the source of the blocks tells a put that fails
   */
  putAgain(batch: Batch): void {
    const blocks = this.#blocks;
    if (!blocks?.add || !blocks.getContent) return;
    for (const name of attachedBlocks(batch)) {
      const content = blocks.getContent(name);
      if (!content) continue;
      const put = blocks.add(name, content, blocks.getCaches?.(name));
      if (put) put.catch(() => undefined);
    }
  }

  /**
   * A fetch failed: the blocks are fetched again after a while, when they are wanted then (the
   * caller asks again once told, `ready`)
   */
  #failed(fetches: Fetches): void {
    if (fetches !== this.#fetches || fetches.waiting) return;
    fetches.waiting = true;
    const wait = Math.min(1000 * 2 ** fetches.failures++, MAX_DELAY);
    this.#setTimer(() => {
      fetches.waiting = false;
      if (fetches === this.#fetches) this.#ready();
    }, wait);
    this.#ready();
  }
}
