// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The files of the store of blocks as a server writes them (the protocol, sections 13.1 and 13.2,
 * Appendix A): `vectors/store-files.json` gives the manifest of a snapshot and the blocks of its
 * rows, with their parts stored and compressed with zstd, a manifest whose part is not compressed
 * and a block with caches, and what a reader reads of each; `vectors/store-files-parents.json` gives
 * the same of rows of many parents. The readers of the client read them from the bytes as they are
 */

import { readFileSync } from 'node:fs';
import { listFileParts, readRows, type Value, valueFromJSON } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { sha256 } from '../src/sha256.js';
import {
  blockSummaryDigest,
  openSnapshot,
  putSnapshotBlock,
  readSnapshot,
  type Snapshot,
  snapshotState,
  snapshotSummaryDigest,
} from '../src/snapshot.js';
import { readStoreBlock, readStoreFile } from '../src/store-files.js';
import { fromHex, toHex } from '../src/util.js';
import { BASE_VECTORS, vectorSchema } from './scenarios/common.js';

interface VectorCache {
  readonly part: number;
  readonly name: string;
  readonly method: 'stored' | 'zstd';
  readonly content: string;
}

interface VectorFile {
  readonly name: string;
  readonly content: 'manifest' | 'block';
  readonly origin: 'server' | 'tabane-go';
  readonly parts: readonly ('stored' | 'zstd')[];
  readonly caches?: readonly VectorCache[];
  readonly file: string;
  readonly read: {
    // Of a manifest
    readonly serial?: number;
    readonly summaryDigest: string;
    readonly blocks?: readonly { name: string; kind: string; summaryDigest: string }[];
    readonly extra?: unknown;
    // Of a block of rows
    readonly snapshot?: string;
    readonly rows?: number;
    readonly caches?: readonly VectorCache[];
  };
}

interface Vector {
  readonly protocol: string;
  readonly schema: string;
  readonly batches: readonly {
    operations: readonly {
      id: string;
      kind: string;
      place: { parent: string | null; key: string };
    }[];
  }[];
  readonly files: readonly VectorFile[];
}

const label = (f: VectorFile) =>
  `${f.content} ${f.name.slice(0, 12)} (${f.origin}, ${f.parts.join(' ')})`;

describe.each(['store-files.json', 'store-files-parents.json'])(
  'the files of the store of blocks of the vectors: %s',
  (vector) => {
    const VECTOR = JSON.parse(readFileSync(`${BASE_VECTORS}${vector}`, 'utf8')) as Vector;
    const SCHEMA = vectorSchema(VECTOR.schema);
    const FILES = VECTOR.files.map((f) => ({ ...f, bytes: fromHex(f.file) }));

    /** The file of a name, as the server writes it */
    function serverFile(name: string): Uint8Array {
      const f = FILES.find((x) => x.name === name && x.origin === 'server');
      if (!f) throw new Error(`no file ${name} of the server`);
      return f.bytes;
    }

    it('have every kind of file, with parts stored and compressed', () => {
      expect(VECTOR.protocol).toBe('tsuzuri/1.0');
      for (const content of ['manifest', 'block'] as const) {
        const parts = new Set(FILES.filter((f) => f.content === content).flatMap((f) => f.parts));
        expect([...parts].sort()).toEqual(['stored', 'zstd']);
      }
      expect(FILES.some((f) => (f.caches ?? []).length > 0)).toBe(true);
      expect(new Set(FILES.map((f) => f.origin))).toEqual(new Set(['server', 'tabane-go']));
    });

    for (const f of FILES) {
      it(`give the content of their name and the parts they say: ${label(f)}`, async () => {
        const parts = listFileParts(f.bytes);
        expect(parts.map((p) => p.method)).toEqual(f.parts);
        expect(toHex(sha256(await readStoreFile(f.bytes)))).toBe(f.name);
        const stored = parts.flatMap((p, part) =>
          p.caches.map((c) => ({ part, name: c.name, method: c.method })),
        );
        const said = (f.read.caches ?? []).map(({ part, name, method }) => ({
          part,
          name,
          method,
        }));
        expect(stored).toEqual(said);
      });
    }

    for (const f of FILES.filter((x) => x.content === 'manifest')) {
      it(`read as a manifest: ${label(f)}`, async () => {
        const snapshot = await readSnapshot(f.bytes);
        expect(snapshot.serial).toBe(f.read.serial);
        expect(snapshot.summaryDigest).toBe(f.read.summaryDigest);
        expect(snapshotSummaryDigest(snapshot)).toBe(f.read.summaryDigest);
        expect(
          snapshot.blocks.map((b) => ({
            name: b.entry.digest,
            kind: b.kind,
            summaryDigest: b.summaryDigest,
          })),
        ).toEqual(f.read.blocks);
        expect(snapshot.extra).toEqual(valueFromJSON(f.read.extra as never) as Value);
        // Opened whole from the files of the server
        const opened = await openSnapshot(f.bytes, { schema: SCHEMA, getFile: serverFile });
        expect(opened.snapshot.serial).toBe(f.read.serial);
      });
    }

    /** The state of a manifest with the rows of all its blocks */
    // The state of the manifest, with the rows of its blocks. The block of the file under test comes
    // from that file, so that the values of its own pages are what the summary reads.
    async function stateOf(name: string, own: (typeof FILES)[number]) {
      const snapshot: Snapshot = await readSnapshot(serverFile(name));
      const state = snapshotState(snapshot, SCHEMA);
      for (const b of snapshot.blocks) {
        const file = b.entry.digest === own.name ? own.bytes : serverFile(b.entry.digest);
        putSnapshotBlock(state, SCHEMA, b, (await readStoreBlock(file)).pages);
      }
      return state;
    }

    for (const f of FILES.filter((x) => x.content === 'block')) {
      it(`read as a block of rows: ${label(f)}`, async () => {
        const read = await readStoreBlock(f.bytes);
        expect(read.pages.reduce((n, p) => n + p.length, 0)).toBe(f.read.rows);
        const state = await stateOf(f.read.snapshot as string, f);
        expect(blockSummaryDigest(state, read.pages)).toBe(f.read.summaryDigest);
        expect(
          read.caches.map((c) => ({ part: c.part, name: c.name, content: toHex(c.content) })),
        ).toEqual(
          (f.read.caches ?? []).map(({ part, name, content }) => ({ part, name, content })),
        );
      });
    }
  },
);

describe('the rows of many parents of the vectors', () => {
  const VECTOR = JSON.parse(
    readFileSync(`${BASE_VECTORS}store-files-parents.json`, 'utf8'),
  ) as Vector;
  const SCHEMA = vectorSchema(VECTOR.schema);
  const bytesOf = new Map(
    VECTOR.files.filter((f) => f.origin === 'server').map((f) => [f.name, fromHex(f.file)]),
  );
  const manifest = VECTOR.files.find((f) => f.content === 'manifest' && f.origin === 'server');

  it('have the places the batches gave them, in the order of their parents and keys', async () => {
    const snapshot = await readSnapshot(bytesOf.get(manifest?.name as string) as Uint8Array);
    const places = new Map(
      VECTOR.batches.flatMap((b) => b.operations.map((o) => [o.id, o.place] as const)),
    );
    const figures = VECTOR.batches
      .flatMap((b) => b.operations)
      .filter((o) => o.kind === 'figure')
      .map((o) => ({ id: o.id, parent: o.place.parent ?? '', key: o.place.key }));
    // The ids of the vector are ASCII: the order of the strings is that of their UTF-8
    const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    figures.sort((a, b) => order(a.parent, b.parent) || order(a.key, b.key));

    const rows: { id: string; parent: string; key: string }[] = [];
    const state = snapshotState(snapshot, SCHEMA);
    const parentsOf: string[][] = [];
    for (const b of snapshot.blocks) {
      const { pages } = await readStoreBlock(bytesOf.get(b.entry.digest) as Uint8Array);
      const read = pages.flatMap((p) => readRows(p));
      rows.push(...read.map((r) => ({ id: r.id, parent: r.parent ?? '', key: r.key as string })));
      parentsOf.push([...new Set(read.map((r) => r.parent ?? ''))]);
      expect(b.entry.keyRange?.parents).toEqual(parentsOf.at(-1));
      putSnapshotBlock(state, SCHEMA, b, pages);
    }
    expect(rows).toEqual(figures);
    for (const r of figures) {
      expect(state.getRecord(r.id)?.place).toEqual(places.get(r.id));
    }
    // What the vector is for: the root first, a block of many parents, and a parent in two blocks
    expect(parentsOf[0]?.[0]).toBe('');
    expect(parentsOf.some((p) => p.length >= 3)).toBe(true);
    expect(parentsOf.some((p, i) => i > 0 && p[0] === parentsOf[i - 1]?.at(-1))).toBe(true);
  });
});
