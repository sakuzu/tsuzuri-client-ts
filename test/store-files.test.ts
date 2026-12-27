// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The files of the store of blocks (`src/store-files.ts`): files of Tabane whose parts are stored
 * or compressed with zstd, read as they come, and what cannot be read refused
 */

import { Zstd } from '@hpcc-js/wasm-zstd';
import {
  type Cache,
  type Compressor,
  listFileParts,
  manifestEntryOf,
  packBlock,
  packFile,
  readBlock,
  readBlockFile,
  readRows,
  unpackFile,
  writeBlock,
  writeManifest,
} from '@sakuzu/tabane';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { blockRowFields } from '../src/block-rows.js';
import { recordId } from '../src/ids.js';
import { writeImportBlocks } from '../src/import-blocks.js';
import { sha256 } from '../src/sha256.js';
import { readSnapshot } from '../src/snapshot.js';
import {
  readStoreBlock,
  readStoreBlockInTasks,
  readStoreFile,
  writeStoreBlock,
} from '../src/store-files.js';
import { TaskSlicer } from '../src/task-slicer.js';
import { toHex } from '../src/util.js';
import { vectorSchema } from './scenarios/common.js';

const FEATURES = vectorSchema('features');

const zstd = await Zstd.load();
const ZSTD: Compressor = {
  compress: (raw) => zstd.compress(raw),
  decompress: (stored) => zstd.decompress(stored),
};

/** A block of rows of many values alike, whose pages zstd makes smaller */
function block() {
  return writeBlock({
    parent: '',
    stem: 'V',
    columns: { name: 'value' },
    rows: Array.from({ length: 200 }, (_, i) => ({
      id: recordId('FZZZZZZZZZZZZ', i + 1),
      values: { name: `the name of the row ${i % 10}` },
    })),
    targetRows: 50,
  });
}

/** The content of a manifest of a snapshot */
async function manifest(): Promise<Uint8Array> {
  const entry = await manifestEntryOf(block());
  return writeManifest({
    coordinateSystem: { system: 'plane' },
    partition: { type: 'order' },
    blocks: [entry],
    extra: {
      serial: 3,
      inlineRecords: [],
      inlineBulkRecords: [],
      blockStates: [],
      blockKinds: ['figure'],
      summaryDigests: ['d'],
      summaryDigest: 's',
      note: 'a manifest whose extra repeats '.repeat(20),
    },
  });
}

const methods = (file: Uint8Array) => listFileParts(file).map((p) => p.method);

/** The buffers of what was read */
function buffersOf(value: unknown, into = new Set<ArrayBuffer>()): Set<ArrayBuffer> {
  if (ArrayBuffer.isView(value)) into.add(value.buffer as ArrayBuffer);
  else if (Array.isArray(value)) for (const v of value) buffersOf(v, into);
  else if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value)) buffersOf(v, into);
  }
  return into;
}

describe('the files of the store of blocks', () => {
  it('are read with their parts stored, compressed with zstd, or with caches', async () => {
    const b = block();
    const caches: Cache[] = [{ part: 1, name: 'test', content: new Uint8Array([1, 2, 3]) }];
    const stored = packBlock(b);
    const compressed = packBlock(b, { compressor: ZSTD });
    const cached = packBlock(b, { compressor: ZSTD, caches });
    expect(methods(stored).every((m) => m === 'stored')).toBe(true);
    expect(methods(compressed)).toContain('zstd');
    const want = readBlockFile(stored).pages;
    for (const file of [stored, compressed, cached]) {
      expect((await readStoreBlock(file)).pages).toEqual(want);
      expect(await readStoreFile(file)).toEqual(unpackFile(stored));
    }
    expect((await readStoreBlock(cached)).caches).toEqual(caches);
    expect((await readStoreBlock(compressed)).caches).toEqual([]);

    const content = await manifest();
    for (const file of [packFile(content), packFile(content, { partEnds: [], compressor: ZSTD })]) {
      const s = await readSnapshot(file);
      expect(s.serial).toBe(3);
      expect(s.summaryDigest).toBe('s');
    }
    expect(methods(packFile(content, { partEnds: [], compressor: ZSTD }))).toEqual(['zstd']);
  });

  it('are read in tasks, a page after another, into what reading them at once gives', async () => {
    const file = packBlock(block(), {
      compressor: ZSTD,
      caches: [{ part: 1, name: 'test', content: new Uint8Array([1, 2, 3]) }],
    });
    const want = await readStoreBlock(file);
    expect(want.pages.length).toBeGreaterThan(2);
    let now = 0;
    let tasks = 0;
    const slicer = new TaskSlicer({ sliceMs: 1, getTime: () => now++ });
    const post = slicer.post.bind(slicer);
    slicer.post = (task) => {
      tasks++;
      post(task);
    };
    expect(await readStoreBlockInTasks(file, slicer)).toEqual(want);
    // A task is over the second time it is asked: it reads one page
    expect(tasks).toBeGreaterThan(want.pages.length / 2 - 1);
    await expect(readStoreBlockInTasks(new Uint8Array([1, 2, 3]))).rejects.toThrow();
  });

  it('refuses what is not a file, a part that does not decompress to its length, and a broken part', async () => {
    const content = await manifest();
    // The content of a manifest, as files were before they were files of Tabane
    await expect(readSnapshot(content)).rejects.toThrow();
    await expect(readStoreBlock(new Uint8Array([1, 2, 3]))).rejects.toThrow();
    // A part that says it holds one byte more than it decompresses to
    const short: Compressor = {
      compress: (raw) => zstd.compress(raw.subarray(0, raw.length - 1)),
      decompress: (stored) => zstd.decompress(stored),
    };
    const shorter = packFile(content, { partEnds: [], compressor: short });
    expect(methods(shorter)).toEqual(['zstd']);
    await expect(readSnapshot(shorter)).rejects.toThrow(/does not hold its length/);
    // A part whose zstd frame is broken
    const broken = packFile(content, { partEnds: [], compressor: ZSTD });
    const part = listFileParts(broken)[0];
    broken.fill(0, part?.stored.byteOffset, (part?.stored.byteOffset ?? 0) + 4);
    await expect(readStoreFile(broken)).rejects.toThrow();
  });

  it('gives what can be cloned, and its buffers moved to another thread', async () => {
    const read = await readStoreBlock(packBlock(block(), { compressor: ZSTD }));
    expect(structuredClone(read)).toEqual(read);
    // None is the memory of the module of zstd, which cannot be moved
    const moved = structuredClone(read, { transfer: [...buffersOf(read)] });
    expect(moved.pages).toHaveLength(read.pages.length);
  });

  it('are written from a block this client made, and read back to its content and its rows', async () => {
    const b = block();
    const file = await writeStoreBlock(b);
    // The head and each page in a part of its own, compressed with zstd as Tabane packs it, and no cache
    expect(file).toEqual(packBlock(b, { compressor: ZSTD }));
    expect(methods(file)).toContain('zstd');
    const read = await readStoreBlock(file);
    expect(read.pages).toEqual(readBlockFile(packBlock(b)).pages);
    expect(read.caches).toEqual([]);
    expect(await readStoreFile(file)).toEqual(b.content);

    // A block of an import, as the client writes one, comes back with the fields of its records
    const records = Array.from({ length: 30 }, (_, i) => ({
      type: 'Point',
      geometry: { type: 'Point', coordinates: [i, -i] },
      's.color': '#123456',
    }));
    const [one] = writeImportBlocks(FEATURES, 'feature', records);
    if (!one) throw new Error('no block');
    const importFile = await writeStoreBlock(one.block);
    // The name of the block, the SHA-256 of its content, is the name of its file
    expect(toHex(sha256(await readStoreFile(importFile)))).toBe(one.name);
    const pages = (await readStoreBlock(importFile)).pages;
    const fields = pages.flatMap((page) =>
      readRows(page).map((row) => blockRowFields(FEATURES, 'feature', row)),
    );
    expect(fields).toEqual(
      readBlock(one.block.content).flatMap((page) =>
        readRows(page).map((row) => blockRowFields(FEATURES, 'feature', row)),
      ),
    );
    expect(fields).toHaveLength(30);
  });
});

describe('a load of zstd that fails', () => {
  afterEach(() => {
    vi.doUnmock('@hpcc-js/wasm-zstd');
    vi.resetModules();
  });

  it('fails every read and write of the thread with its error, loaded once', async () => {
    vi.resetModules();
    const load = vi.fn(() => Promise.reject(new Error('no WebAssembly')));
    vi.doMock('@hpcc-js/wasm-zstd', () => ({ Zstd: { load } }));
    const fresh = await import('../src/store-files.js');
    const { readSnapshot } = await import('../src/snapshot.js');
    const file = packBlock(block(), { compressor: ZSTD });
    await expect(fresh.readStoreBlock(file)).rejects.toThrow('no WebAssembly');
    await expect(fresh.readStoreFile(file)).rejects.toThrow('no WebAssembly');
    await expect(readSnapshot(file)).rejects.toThrow('no WebAssembly');
    await expect(fresh.writeStoreBlock(block())).rejects.toThrow('no WebAssembly');
    expect(load).toHaveBeenCalledTimes(1);
  });
});
