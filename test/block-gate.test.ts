// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The blocks the batches attach, fetched by a connection before it applies the batches: between
 * clients connected to a sequencer over fake WebSockets, their blocks in a store of blocks in
 * memory whose fetches a test holds or fails
 */

import type { Value } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { BlockGate, type BlockStore, type FileTaker } from '../src/block-gate.js';
import { Connection } from '../src/connection.js';
import { Replica } from '../src/replica.js';
import type { BlockRows } from '../src/store.js';
import { createSocketTransport } from '../src/transport.js';
import { A, B, DRAWING, L1, rid } from './scenarios/common.js';
import { blockRowsOf } from './support/block-rows.js';
import { DOCUMENT, idle, sequencer, settle, until } from './support/connected.js';

const ROWS: Record<string, Value>[] = Array.from({ length: 5 }, (_, i) => ({ 'p.i': i }));

/** A store of blocks in memory: it holds the blocks given, and fetches the others when told */
class Blocks implements BlockStore {
  readonly #held = new Map<string, readonly Record<string, Value>[]>();
  readonly fetches: string[] = [];
  /** The fetches that fail before one comes, by block */
  readonly failures = new Map<string, number>();
  /** Whether the fetches wait to be let go */
  holding = false;
  readonly #waiting: (() => void)[] = [];

  constructor(readonly source: Readonly<Record<string, readonly Record<string, Value>[]>>) {}

  hold(rows: string): this {
    this.#held.set(rows, this.source[rows] ?? []);
    return this;
  }

  getRows(name: string): BlockRows | undefined {
    const rows = this.#held.get(name);
    return rows ? blockRowsOf(rows as Record<string, Value>[]) : undefined;
  }

  has(name: string): boolean {
    return this.#held.has(name);
  }

  load(names: readonly string[]): Promise<void> {
    this.fetches.push(...names);
    return new Promise((resolve, reject) => {
      const go = () => {
        for (const name of names) {
          const left = this.failures.get(name) ?? 0;
          if (left > 0) {
            this.failures.set(name, left - 1);
            reject(new Error(`the block ${name} did not come`));
            return;
          }
        }
        for (const name of names) this.hold(name);
        resolve();
      };
      if (this.holding) this.#waiting.push(go);
      else setTimeout(go, 0);
    });
  }

  release(): void {
    this.holding = false;
    for (const go of this.#waiting.splice(0)) go();
  }
}

function client(
  server: ReturnType<typeof sequencer>,
  writer: string,
  blocks: Blocks,
  setTimer: (task: () => void, ms: number) => void = (task) => setTimeout(task, 1),
) {
  const replica = new Replica({ schema: DRAWING, writer, blocks });
  const connection = new Connection({
    replica,
    transport: createSocketTransport({ url: 'ws://sequencer', createSocket: server.socketOf() }),
    document: DOCUMENT,
    getCredential: () => 'token',
    blocks,
    setTimer,
  });
  connection.connect();
  return { replica, connection };
}

const attach = (first: number) => ({
  type: 'attach' as const,
  block: 'blk',
  kind: 'figure',
  writer: A,
  first,
  count: ROWS.length,
  parent: L1,
  key: 'W',
});

describe('a connection that fetches the blocks of the batches', () => {
  it('applies a batch once its blocks came, and the batches after it after it', async () => {
    const server = sequencer();
    const a = client(server, A, new Blocks({ blk: ROWS }).hold('blk'));
    const bBlocks = new Blocks({ blk: ROWS });
    const b = client(server, B, bBlocks);
    await settle(server, a, b);
    bBlocks.holding = true;
    a.replica.write([attach(1)], 'import');
    a.replica.write([{ type: 'set', id: rid(A, 4), field: 'p.edited', value: true }]);
    a.replica.write([{ type: 'set', id: L1, field: 'name', value: 'renamed' }]);
    a.connection.sendWaiting();
    await until(() => a.replica.waiting.length === 0 && bBlocks.fetches.length > 0);
    await server.delivered();
    await idle(10);
    // B waits for the block, and the batches after it wait for it
    const attached = server.hub.getSerial(A, 1) as number;
    expect(b.replica.confirmed.serial).toBe(attached - 1);
    expect(b.replica.confirmed.getRecord(rid(A, 1))).toBeUndefined();
    expect(b.connection.status).toBe('online');
    bBlocks.release();
    await until(() => b.replica.confirmed.serial === server.hub.log.length);
    expect(b.replica.confirmed.getRecord(rid(A, 4))?.fields.get('p.edited')).toBe(true);
    expect(b.replica.confirmed.getRecord(L1)?.fields.get('name')).toBe('renamed');
    expect(bBlocks.fetches).toEqual(['blk']);
  });

  it('stops at a block it cannot fetch, and fetches it again, skipping nothing', async () => {
    const server = sequencer();
    const a = client(server, A, new Blocks({ blk: ROWS }).hold('blk'));
    const bBlocks = new Blocks({ blk: ROWS });
    bBlocks.failures.set('blk', 3);
    const b = client(server, B, bBlocks);
    await settle(server, a, b);
    a.replica.write([attach(1)], 'import');
    a.replica.write([{ type: 'set', id: rid(A, 1), field: 'p.after', value: true }]);
    a.connection.sendWaiting();
    await until(() => a.replica.waiting.length === 0);
    await until(() => b.replica.confirmed.serial === server.hub.log.length);
    expect(bBlocks.fetches).toEqual(['blk', 'blk', 'blk', 'blk']);
    expect(b.replica.confirmed.getRecord(rid(A, 1))?.fields.get('p.after')).toBe(true);
    expect(b.replica.confirmed.getRecord(rid(A, 5))?.fields.get('p.i')).toBe(4);
  });

  it('applies a batch with a block on the connection opened again after a close', async () => {
    const server = sequencer();
    const a = client(server, A, new Blocks({ blk: ROWS }).hold('blk'));
    const bBlocks = new Blocks({ blk: ROWS });
    const b = client(server, B, bBlocks);
    await settle(server, a, b);
    bBlocks.holding = true;
    a.replica.write([attach(1)], 'import');
    a.replica.write([{ type: 'set', id: rid(A, 4), field: 'p.edited', value: true }]);
    a.connection.sendWaiting();
    await until(() => a.replica.waiting.length === 0 && bBlocks.fetches.length > 0);
    // B closes while its block is being fetched, and the block comes while it is closed
    b.connection.close();
    const before = b.replica.confirmed.serial;
    bBlocks.release();
    await idle(20);
    expect(b.replica.confirmed.serial).toBe(before);
    b.connection.connect();
    await until(
      () =>
        b.connection.status === 'online' && b.replica.confirmed.serial === server.hub.log.length,
    );
    expect(b.replica.confirmed.getRecord(rid(A, 5))?.fields.get('p.i')).toBe(4);
    expect(b.replica.confirmed.getRecord(rid(A, 4))?.fields.get('p.edited')).toBe(true);
  });

  it('fetches a block that failed while closed again only once opened again', async () => {
    const server = sequencer();
    const a = client(server, A, new Blocks({ blk: ROWS }).hold('blk'));
    const bBlocks = new Blocks({ blk: ROWS });
    const b = client(server, B, bBlocks);
    await settle(server, a, b);
    bBlocks.holding = true;
    bBlocks.failures.set('blk', 1);
    a.replica.write([attach(1)], 'import');
    a.connection.sendWaiting();
    await until(() => a.replica.waiting.length === 0 && bBlocks.fetches.length > 0);
    b.connection.close();
    bBlocks.release();
    await idle(30);
    // Nothing is fetched again while it is closed
    expect(bBlocks.fetches).toEqual(['blk']);
    b.connection.connect();
    await until(() => b.replica.confirmed.serial === server.hub.log.length);
    expect(bBlocks.fetches).toEqual(['blk', 'blk']);
    expect(b.replica.confirmed.getRecord(rid(A, 5))?.fields.get('p.i')).toBe(4);
  });

  it('fetches at once when opened again after a close, whatever failed before', async () => {
    const server = sequencer();
    const a = client(server, A, new Blocks({ blk: ROWS }).hold('blk'));
    const bBlocks = new Blocks({ blk: ROWS });
    bBlocks.failures.set('blk', 4);
    // The waits before a block is fetched again, which a test lets end by itself
    const waits: { readonly ms: number; readonly end: () => void }[] = [];
    const b = client(server, B, bBlocks, (task, ms) => {
      if (ms >= 1000) waits.push({ ms, end: task });
      else setTimeout(task, 1);
    });
    await settle(server, a, b);
    a.replica.write([attach(1)], 'import');
    a.connection.sendWaiting();
    await until(() => waits.length === 1);
    waits[0]?.end();
    await until(() => waits.length === 2);
    expect(waits.map(({ ms }) => ms)).toEqual([1000, 2000]);
    b.connection.close();
    b.connection.connect();
    // Fetched without the wait before, and the waits are counted from the shortest again
    await until(() => waits.length === 3);
    expect(bBlocks.fetches).toHaveLength(3);
    expect(waits[2]?.ms).toBe(1000);
    // The wait of before the close ends while the next one runs: nothing is fetched for it
    waits[1]?.end();
    await idle(20);
    expect(bBlocks.fetches).toHaveLength(3);
    // A fetch that runs as the connection is closed fails: it is not one of the next connection
    bBlocks.holding = true;
    waits[2]?.end();
    await until(() => bBlocks.fetches.length === 4);
    b.connection.close();
    b.connection.connect();
    await until(() => bBlocks.fetches.length === 5);
    bBlocks.release();
    await until(() => b.replica.confirmed.serial === server.hub.log.length);
    expect(waits).toHaveLength(3);
    expect(b.replica.confirmed.getRecord(rid(A, 5))?.fields.get('p.i')).toBe(4);
  });
});

describe('the files of a snapshot, read through the gate', () => {
  const FILE = new Uint8Array([1]);

  /**
   * A gate over a source that gives the names it is asked for, waiting for each take or not, and
   * fails once when `failAt` is given, after it gave that many files. What happens is noted
   */
  function gateOf(options: { awaits: boolean; failAt?: number }) {
    const seen: string[] = [];
    let failAt = options.failAt;
    const source: BlockStore = {
      getRows: () => undefined,
      readFiles: async (names, take) => {
        seen.push(`read:${names.join('')}`);
        for (const [i, name] of names.entries()) {
          if (failAt === i) {
            failAt = undefined;
            throw new Error('the store failed');
          }
          const taken = take(name, FILE, []);
          if (options.awaits) await taken;
          else void Promise.resolve(taken).catch(() => undefined);
        }
      },
    };
    const gate = new BlockGate(
      source,
      () => {},
      (task) => {
        seen.push('timer');
        setTimeout(task, 0);
      },
    );
    const take: FileTaker = async (name) => {
      seen.push(`start:${name}`);
      await idle(1);
      seen.push(`end:${name}`);
    };
    return { gate, seen, take };
  }

  it('takes each file one after another in its order, from a source that does not wait', async () => {
    const { gate, seen, take } = gateOf({ awaits: false });
    expect(await gate.readFiles(['a', 'b', 'c'], take, () => true)).toBe(true);
    expect(seen).toEqual(['read:abc', 'start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
  });

  for (const awaits of [true, false]) {
    it(`rejects with what a take throws, and takes no file after it (${awaits ? '' : 'not '}waiting)`, async () => {
      const taken: string[] = [];
      const { gate, seen } = gateOf({ awaits });
      const take: FileTaker = async (name) => {
        taken.push(name);
        if (name === 'b') throw new Error('not a file');
      };
      await expect(gate.readFiles(['a', 'b', 'c'], take, () => true)).rejects.toThrow('not a file');
      expect(taken).toEqual(['a', 'b']);
      expect(seen).toEqual(['read:abc']);
    });
  }

  it('reads again, after a while, the files not given when the source failed, once the takes given ended', async () => {
    const { gate, seen, take } = gateOf({ awaits: false, failAt: 2 });
    expect(await gate.readFiles(['a', 'b', 'c', 'd'], take, () => true)).toBe(true);
    expect(seen).toEqual([
      'read:abcd',
      'start:a',
      'end:a',
      'start:b',
      'end:b',
      'timer',
      'read:cd',
      'start:c',
      'end:c',
      'start:d',
      'end:d',
    ]);
  });

  it('takes no more once the files are no longer wanted', async () => {
    let wanted = true;
    const taken: string[] = [];
    const { gate } = gateOf({ awaits: false });
    const take: FileTaker = async (name) => {
      taken.push(name);
      wanted = false;
    };
    expect(await gate.readFiles(['a', 'b'], take, () => wanted)).toBe(false);
    expect(taken).toEqual(['a']);
  });

  it('ends without another wait once the files are no longer wanted, the source having failed', async () => {
    let wanted = true;
    const { gate, seen } = gateOf({ awaits: true, failAt: 1 });
    const take: FileTaker = async () => {
      wanted = false;
    };
    expect(await gate.readFiles(['a', 'b'], take, () => wanted)).toBe(false);
    expect(seen).toEqual(['read:ab']);
  });

  it('asks again, after a while, a source that gave no file and told no failure', async () => {
    let asked = 0;
    const waits: number[] = [];
    const gate = new BlockGate(
      {
        getRows: () => undefined,
        readFiles: async (names, take) => {
          if (++asked > 2) for (const name of names) await take(name, FILE, []);
        },
      },
      () => {},
      (task, ms) => {
        waits.push(ms);
        setTimeout(task, 0);
      },
    );
    const taken: string[] = [];
    const take: FileTaker = async (name) => {
      taken.push(name);
    };
    expect(await gate.readFiles(['a'], take, () => true)).toBe(true);
    expect(taken).toEqual(['a']);
    expect(waits).toEqual([1000, 2000]);
  });

  it('are refused by a source that reads no file of a snapshot, and by no source', async () => {
    for (const source of [{ getRows: () => undefined }, null]) {
      const gate = new BlockGate(
        source,
        () => {},
        () => {},
      );
      expect(gate.readsFiles).toBe(false);
      await expect(
        gate.readFiles(
          ['a'],
          async () => {},
          () => true,
        ),
      ).rejects.toMatchObject({
        code: 'environment',
      });
    }
  });
});
