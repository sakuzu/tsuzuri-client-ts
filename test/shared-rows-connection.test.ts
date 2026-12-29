// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A connection that opens a document from a snapshot that shares rows (the protocol, section 13.1,
 * "Shared rows"): each block of an import is fetched once, the product takes it as rows or as its
 * file, and a document with rows missing is never opened
 */

import type { Page, Value } from '@sakuzu/tabane';
import { describe, expect, it, vi } from 'vitest';
import type { AttachOperation } from '../src/batch.js';
import type { BlockStore } from '../src/block-gate.js';
import { blockRowFields } from '../src/block-rows.js';
import type { ErrorSource } from '../src/connection.js';
import type { DocumentOpening } from '../src/document-opening.js';
import { GivenUpIds } from '../src/given-up.js';
import { writeImportBlocks } from '../src/import-blocks.js';
import { setOfIds } from '../src/record-sets.js';
import { Replica } from '../src/replica.js';
import { RowBlockReader } from '../src/row-block-reader.js';
import {
  checkSharedRows,
  putSharedBlock,
  putSnapshotBlock,
  type Snapshot,
  snapshotState,
} from '../src/snapshot.js';
import type { BlockRows, RulesState } from '../src/store.js';
import { readStoreBlock, readStoreBlockInTasks, writeStoreBlock } from '../src/store-files.js';
import { summarize, summaryDigest } from '../src/summary.js';
import { A, B, C, DRAWING, L1, rid } from './scenarios/common.js';
import { connected, idle, sequencer, settle, until } from './support/connected.js';
import { OPENINGS, openingOptions } from './support/openings.js';
import { type SnapshotParts, sharedSnapshot, snapshotFiles } from './support/shared-snapshots.js';

// The connection reads the files of the blocks with the function the client gives: counted, so as
// to see when it reads one
vi.mock('../src/store-files.js', async (original) => {
  const actual = await original<typeof import('../src/store-files.js')>();
  return { ...actual, readStoreBlockInTasks: vi.fn(actual.readStoreBlockInTasks) };
});

const digestOf = (state: RulesState) => summaryDigest(summarize(state));

/**
 * A document of two attaches of one block and one of another, a row of the first written since,
 * with the files of a snapshot that shares the others, as `change` makes it
 */
async function setup(change: (parts: SnapshotParts) => SnapshotParts = (p) => p) {
  const server = sequencer();
  const importOf = (at: number) => {
    const [made] = writeImportBlocks(
      DRAWING,
      'figure',
      Array.from({ length: 4 }, (_, i) => ({
        geometry: { type: 'Point', coordinates: [at + i, i] },
        'p.n': at + i,
      })),
    );
    if (!made) throw new Error('no block');
    return made;
  };
  const [one, two] = [importOf(0), importOf(10)] as const;
  const files = new Map<string, Uint8Array>();
  const pages = new Map<string, readonly Page[]>();
  for (const { name, block } of [one, two]) {
    const file = await writeStoreBlock(block);
    files.set(name, file);
    pages.set(name, (await readStoreBlock(file)).pages);
  }
  const imports = Object.fromEntries(
    [...pages].map(([name, list]) => [
      name,
      list.flatMap((page) => {
        const reader = new RowBlockReader(page);
        return Array.from({ length: page.length }, (_, i) => reader.row(i));
      }),
    ]),
  );
  const rowsOf = (name: string): BlockRows => {
    const rows = imports[name] ?? [];
    return {
      count: rows.length,
      getRow: (i) =>
        blockRowFields(DRAWING, 'figure', rows[i] as (typeof rows)[number]) as Record<
          string,
          Value
        >,
    };
  };
  /** The files read, in order */
  const read: string[] = [];
  /** A store of the files that fails to read those `fails` names */
  const store = (fails: (name: string) => boolean = () => false): BlockStore => ({
    getRows: rowsOf,
    readFiles: async (names, take) => {
      for (const name of names) {
        if (fails(name)) throw new Error(`no file ${name}`);
        read.push(name);
        await take(name, files.get(name) as Uint8Array, []);
      }
    },
  });
  /** A client whose replica reads the blocks a batch attaches */
  const client = (writer: string, options: NonNullable<Parameters<typeof connected>[2]> = {}) =>
    connected(server, writer, {
      replica: new Replica({ schema: DRAWING, writer, blocks: { getRows: rowsOf } }),
      blocks: store(),
      ...options,
    });
  const a = client(A);
  await settle(server, a);
  const attach = (block: string, first: number, key: string): AttachOperation => ({
    type: 'attach',
    block,
    kind: 'figure',
    writer: A,
    first,
    count: 4,
    parent: L1,
    key,
  });
  a.history.edit([
    attach(one.name, 1, 'V1V'),
    attach(one.name, 5, 'V2V'),
    attach(two.name, 9, 'V3V'),
  ]);
  a.history.edit([{ type: 'set', id: rid(A, 2), field: 'p.n', value: 99 }]);
  await settle(server, a);
  const state = a.replica.confirmed;
  const written = await snapshotFiles(DRAWING, change(sharedSnapshot(DRAWING, state, imports)));
  for (const [name, file] of written.files) if (!files.has(name)) files.set(name, file);
  files.set('manifest', written.manifest);
  server.snapshot = { name: 'manifest', serial: state.serial, summaryDigest: 'digest' };
  const own = [...files.keys()].find((n) => ![one.name, two.name, 'manifest'].includes(n));
  return {
    server,
    a,
    state,
    store,
    client,
    read,
    one: one.name,
    two: two.name,
    own: own as string,
  };
}

/** A product that takes the shared blocks as `way` says, and notes what is called */
function product(way: 'rows' | 'files' | 'neither' | 'throws') {
  const calls: string[] = [];
  const openDocument = (snapshot: Snapshot | null): DocumentOpening => {
    if (!snapshot) throw new Error('no snapshot');
    const state = snapshotState(snapshot, DRAWING);
    return {
      putBlock: (block, pages) => {
        calls.push(`own ${block.entry.digest}`);
        putSnapshotBlock(state, DRAWING, block, pages);
      },
      ...(way === 'rows' && {
        putSharedBlock: (name, pages) => {
          calls.push(`rows ${name}`);
          putSharedBlock(state, DRAWING, snapshot, name, pages);
        },
      }),
      ...((way === 'files' || way === 'throws') && {
        putSharedBlockFile: (name) => {
          calls.push(`file ${name}`);
          if (way === 'throws') throw new Error('not a file of a block');
        },
      }),
      finish: () => {
        calls.push('finish');
        if (way === 'rows') checkSharedRows(state, snapshot);
        return state;
      },
      abandon: () => {
        calls.push('abandon');
      },
    };
  };
  return { calls, openDocument };
}

describe('a connection that opens from a snapshot that shares rows', () => {
  it.each(OPENINGS)('fetches each block once, and opens to the document, %s', async (form) => {
    const { server, a, state, client, read, one, two, own } = await setup();
    const b = client(B, { ...openingOptions(form, DRAWING) });
    await settle(server, a, b);
    // Those of the snapshot first; the block two attaches name once
    expect(read).toEqual(['manifest', own, one, two]);
    expect(digestOf(b.replica.confirmed)).toBe(digestOf(state));
    // The document goes on: a row shared is written, and undone
    b.history.edit([{ type: 'set', id: rid(A, 12), field: 'p.n', value: -1 }]);
    await settle(server, a, b);
    expect(digestOf(b.replica.confirmed)).toBe(digestOf(a.replica.confirmed));
    b.history.undo();
    await settle(server, a, b);
    expect(b.replica.confirmed.getRecord(rid(A, 12))?.fields.get('p.n')).toBe(13);
    expect(digestOf(b.replica.confirmed)).toBe(digestOf(a.replica.confirmed));
  });

  it('opens one whose row an extension gave up, which its replica tells', async () => {
    const gone = rid(A, 10);
    const { server, a, client, two } = await setup((parts) => ({
      ...parts,
      extra: {
        ...parts.extra,
        sharedRows: (parts.extra.sharedRows as { attach: string }[]).map((g) =>
          g.attach === rid(A, 9)
            ? {
                ...g,
                rows: [
                  [0, 1],
                  [2, 2],
                ],
              }
            : g,
        ),
      },
    }));
    class KeepingReplica extends Replica {
      override givenUpOf() {
        return { ids: GivenUpIds.NONE.put(1, setOfIds([gone])) };
      }
    }
    const b = client(B, {
      replica: new KeepingReplica({ schema: DRAWING, writer: B }),
    });
    await settle(server, a, b);
    expect(b.replica.confirmed.getBlock(rid(A, 9))?.block).toBe(two);
    expect(b.replica.confirmed.getRecord(gone)).toBeUndefined();
    expect(b.replica.confirmed.getRecord(rid(A, 11))?.fields.get('p.n')).toBe(12);
  });

  it('gives the shared blocks as rows, or as files it does not read', async () => {
    const { server, a, client, one, two, own } = await setup();
    const rows = product('rows');
    const b = client(B, { openDocument: rows.openDocument });
    await settle(server, a, b);
    expect(rows.calls).toEqual([`own ${own}`, `rows ${one}`, `rows ${two}`, 'finish']);
    vi.mocked(readStoreBlockInTasks).mockClear();
    const files = product('files');
    const c = client(C, { openDocument: files.openDocument });
    await settle(server, a, c);
    expect(files.calls).toEqual([`own ${own}`, `file ${one}`, `file ${two}`, 'finish']);
    // The block of the snapshot only, which the product takes as rows
    expect(readStoreBlockInTasks).toHaveBeenCalledTimes(1);
  });

  it('waits for a shared block that cannot be fetched, and fetches it again', async () => {
    const { server, a, state, client, store, read, one, two, own } = await setup();
    let failures = 2;
    const rows = product('rows');
    const b = client(B, {
      blocks: store((name) => name === two && failures-- > 0),
      openDocument: rows.openDocument,
    });
    const errors: ErrorSource[] = [];
    b.connection.onError((_, source) => errors.push(source));
    await settle(server, a, b);
    expect(read).toEqual(['manifest', own, one, two]);
    expect(rows.calls).toEqual([`own ${own}`, `rows ${one}`, `rows ${two}`, 'finish']);
    expect(errors).toEqual([]);
    expect(digestOf(b.replica.confirmed)).toBe(digestOf(state));
  });

  it('is not opened by a product that takes no shared block: it is told, and abandoned', async () => {
    const { client, read } = await setup();
    const neither = product('neither');
    const b = client(B, { openDocument: neither.openDocument });
    const errors: [unknown, ErrorSource][] = [];
    b.connection.onError((error, source) => {
      errors.push([error, source]);
      if (errors.length === 2) b.connection.close();
    });
    await until(() => b.connection.status === 'closed');
    for (let i = 0; i < 5; i++) await idle();
    expect(errors.map(([, source]) => source)).toEqual(['snapshot', 'snapshot']);
    expect(String(errors[0]?.[0])).toContain('shares');
    expect(neither.calls).toEqual(['abandon', 'abandon']);
    // No block is read
    expect(read).toEqual(['manifest', 'manifest']);
    expect(b.replica.confirmed.serial).toBe(0);
  });

  it('is abandoned when the product cannot read the file of a shared block', async () => {
    const { client, one, own } = await setup();
    const throws = product('throws');
    const b = client(B, { openDocument: throws.openDocument });
    const errors: [unknown, ErrorSource][] = [];
    b.connection.onError((error, source) => {
      errors.push([error, source]);
      b.connection.close();
    });
    await until(() => b.connection.status === 'closed');
    expect(errors.map(([, source]) => source)).toEqual(['snapshot']);
    expect(String(errors[0]?.[0])).toContain('not a file of a block');
    expect(throws.calls).toEqual([`own ${own}`, `file ${one}`, 'abandon']);
  });

  it('reads a block named as its own and as one of an import as its own, and is refused', async () => {
    const { client, read, one, two, own } = await setup();
    // The manifest is read as it is, but for the block of the snapshot, which takes the name `two`
    const rows = product('rows');
    const b = client(B, {
      openDocument: (snapshot) => {
        const block = snapshot?.blocks[0];
        if (block) (block.entry as { digest: string }).digest = two;
        return rows.openDocument(snapshot);
      },
    });
    const errors: [unknown, ErrorSource][] = [];
    b.connection.onError((error, source) => {
      errors.push([error, source]);
      b.connection.close();
    });
    await until(() => b.connection.status === 'closed');
    expect(read).toEqual(['manifest', two, one]);
    expect(read).not.toContain(own);
    expect(rows.calls).toEqual([`own ${two}`, `rows ${one}`, 'finish']);
    expect(errors.map(([error]) => (error as { code?: string }).code)).toEqual(['invalidSummary']);
  });

  it('opens a snapshot that shares none in a product that takes no shared block', async () => {
    const { server, a, state, client } = await setup((parts) => {
      const { sharedRows: _, ...extra } = parts.extra;
      return { ...parts, extra: { ...extra, blockStates: [] } };
    });
    const neither = product('neither');
    const b = client(B, { openDocument: neither.openDocument });
    await settle(server, a, b);
    expect(neither.calls.at(-1)).toBe('finish');
    expect(b.replica.confirmed.serial).toBe(state.serial);
  });

  it.each(OPENINGS)('leaves the replica as it was when a row is missing, %s', async (form) => {
    const { server, a, client } = await setup((parts) => {
      const [first, ...others] = parts.extra.sharedRows as readonly Record<string, unknown>[];
      const sharedRows = [{ ...first, rows: [[2, 2]] }, ...others];
      return { ...parts, extra: { ...parts.extra, sharedRows } };
    });
    const errors: [unknown, ErrorSource][] = [];
    const c = client(C, { ...openingOptions(form, DRAWING) });
    c.connection.onError((error, source) => {
      errors.push([error, source]);
      c.connection.close();
    });
    await until(() => c.connection.status === 'closed');
    expect(errors.map(([, source]) => source)).toEqual(['snapshot']);
    expect(errors[0]?.[0]).toMatchObject({ code: 'invalidSummary' });
    expect(c.replica.confirmed.serial).toBe(0);
    // One that shows the document keeps it over a reset to that snapshot
    const held = a.replica.confirmed;
    const told: unknown[] = [];
    a.connection.onError((error) => {
      told.push(error);
      a.connection.close();
    });
    server.resetOf(A, server.snapshot);
    await until(() => a.connection.status === 'closed');
    expect(told).toHaveLength(1);
    expect(a.replica.confirmed).toBe(held);
  });
});
