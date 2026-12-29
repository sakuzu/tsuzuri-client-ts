// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The shared rows of a snapshot (the protocol, section 13.1, "Shared rows"): the snapshots of
 * `vectors/shared-rows.json`, and documents written at random, each opened from a snapshot that
 * shares rows and from one that shares none
 */

import { readFileSync } from 'node:fs';
import type { Value } from '@sakuzu/tabane';
import { describe, expect, it, vi } from 'vitest';
import { applyBatch } from '../src/apply.js';
import type { AttachOperation, Operation, SequencedBatch } from '../src/batch.js';
import type { BlockRow } from '../src/block-rows.js';
import { blockRowFields } from '../src/block-rows.js';
import { TsuzuriError } from '../src/errors.js';
import { GivenUpIds } from '../src/given-up.js';
import { setOfIds } from '../src/record-sets.js';
import { Replica } from '../src/replica.js';
import { checkSchema, type Schema } from '../src/schema.js';
import type { SharedRows } from '../src/shared-rows.js';
import {
  checkSharedRows,
  openSnapshot,
  putSharedBlock,
  putSnapshotBlock,
  readSnapshot,
  type Snapshot,
  sharedBlocksOf,
  snapshotState,
  snapshotSummaryDigest,
} from '../src/snapshot.js';
import { type BlockRows, MemoryRulesState, type RulesState } from '../src/store.js';
import { readStoreBlock } from '../src/store-files.js';
import { type Summary, summarize, summaryDigest } from '../src/summary.js';
import {
  A,
  AXES,
  B,
  BASE_VECTORS,
  eid,
  figure,
  L1,
  rid,
  S,
  Seq,
  square,
  vectorSchema,
} from './scenarios/common.js';
import {
  type ImportRows,
  jsonOf,
  type OwnRow,
  type SnapshotFiles,
  type SnapshotParts,
  sharedSnapshot,
  snapshotFiles,
  valueOfVector,
} from './support/shared-snapshots.js';

const L2 = rid(S, 2);

/** A state that takes each row as a record */
class PlainState extends MemoryRulesState {
  override putSnapshotRows = undefined as unknown as MemoryRulesState['putSnapshotRows'];
}

/** Opens a snapshot block by block into a state of the test, the shared blocks first */
async function openInto(
  state: RulesState,
  snapshot: Snapshot,
  schema: Schema,
  files: SnapshotFiles['files'],
): Promise<void> {
  const pages = async (name: string) => (await readStoreBlock(files.get(name) as Uint8Array)).pages;
  for (const name of sharedBlocksOf(snapshot)) {
    putSharedBlock(state, schema, snapshot, name, await pages(name));
  }
  for (const b of snapshot.blocks) {
    putSnapshotBlock(state, schema, b, await pages(b.entry.digest));
  }
  checkSharedRows(state, snapshot);
}

/** A plain state of what the manifest of a snapshot holds */
function plainStateOf(snapshot: Snapshot, schema: Schema): PlainState {
  const plain = new PlainState();
  const loaded = snapshotState(snapshot, schema);
  plain.serial = loaded.serial;
  for (const id of loaded.listRecordIds()) plain.putRecord(id, loaded.getRecord(id));
  for (const name of loaded.listBlockNames()) plain.putBlock(name, loaded.getBlock(name));
  return plain;
}

const open = (schema: Schema, { manifest, files }: SnapshotFiles) =>
  openSnapshot(manifest, { schema, getFile: (name) => files.get(name) as Uint8Array });

/** The code and the reason of what a function throws */
async function refusal(f: () => unknown): Promise<readonly [string, string | undefined] | null> {
  try {
    await f();
    return null;
  } catch (err) {
    if (!(err instanceof TsuzuriError)) throw err;
    return [err.code, err.details?.reason];
  }
}

// === The vectors ===

interface OpenCase extends SnapshotParts {
  readonly name: string;
  readonly schema: string;
  readonly state: Summary;
  readonly digest: string;
}

interface RefusedCase {
  readonly name: string;
  readonly from: string;
  readonly at: 'manifest' | 'rows';
  readonly extra: Readonly<Record<string, unknown>>;
  readonly snapshotBlocks?: SnapshotParts['snapshotBlocks'];
}

const VECTORS = JSON.parse(readFileSync(`${BASE_VECTORS}shared-rows.json`, 'utf8')) as {
  readonly open: readonly OpenCase[];
  readonly refused: readonly RefusedCase[];
};

const partsOf = (c: SnapshotParts): SnapshotParts => ({
  importBlocks: valueOfVector(c.importBlocks),
  snapshotBlocks: valueOfVector(c.snapshotBlocks),
  extra: valueOfVector(c.extra),
});

describe('the snapshots of the vectors', () => {
  it.each(VECTORS.open)('$name: opens to its state', async (c) => {
    const schema = vectorSchema(c.schema);
    for (const pageRows of [1, 2, 100]) {
      const written = await snapshotFiles(schema, partsOf(c), pageRows);
      const { snapshot, state } = await open(schema, written);
      expect(jsonOf(summarize(state))).toEqual(c.state);
      expect(summaryDigest(summarize(state))).toBe(c.digest);
      expect(snapshotSummaryDigest(snapshot)).toBe(c.extra.summaryDigest);
      expect(snapshot.sharedRows).toEqual(c.extra.sharedRows ?? []);
      expect(snapshot.extra).toEqual({});
      new Replica({ schema, writer: A }).checkSnapshot(snapshot);
      const plain = plainStateOf(snapshot, schema);
      await openInto(plain, snapshot, schema, written.files);
      expect(summaryDigest(summarize(plain))).toBe(c.digest);
    }
  });

  it.each(VECTORS.refused)('$name: is refused', async (c) => {
    const from = VECTORS.open.find((x) => x.name === c.from) as OpenCase;
    const schema = vectorSchema(from.schema);
    const extra: Record<string, unknown> = { ...from.extra, ...c.extra };
    const written = await snapshotFiles(
      schema,
      partsOf({ ...from, snapshotBlocks: c.snapshotBlocks ?? from.snapshotBlocks, extra }),
    );
    const wanted =
      c.name === 'kind-not-of-the-schema'
        ? ['blockRow', 'columnsMissing']
        : ['invalidSummary', undefined];
    expect(await refusal(() => open(schema, written))).toEqual(wanted);
    // What the manifest and the schema tell is told before a block is read
    const replica = new Replica({ schema, writer: A });
    const early = await refusal(async () =>
      replica.checkSnapshot(await readSnapshot(written.manifest)),
    );
    expect(early).toEqual(c.at === 'manifest' ? wanted : null);
  });
});

// === What the vectors do not hold ===

/** The drawing with a field of the figures of the largest value, and a bulk kind of no columns */
const LARGEST: Schema = (() => {
  const json = JSON.parse(readFileSync(`${BASE_VECTORS}schemas/drawing.json`, 'utf8'));
  json.kinds.figure.fields['p.rank'] = { type: 'number', merge: 'max' };
  json.kinds.dot = { parents: ['layer'], bulk: true, fields: { n: { type: 'number' } } };
  return checkSchema(json as Schema);
})();

const rowsOf = (count: number, at = 0): BlockRow[] =>
  Array.from({ length: count }, (_, i) => ({
    values: {
      ...((at + i) % 7 !== 3 && {
        geometry:
          i % 2 === 0
            ? { name: 'Point', depth: 0 as const, points: [at + i, i] }
            : {
                name: 'Polygon',
                depth: 2 as const,
                points: [
                  [
                    [i, 0],
                    [i + 5, 0],
                    [i + 5, 5],
                    [i, 0],
                  ],
                ],
              },
      }),
      properties: { n: at + i, rank: i % 5 },
      ...(i % 3 === 0 && { style: { color: `c${i}` } }),
    },
  })) as unknown as BlockRow[];

/** Applies batches to a state, the blocks being those of the test */
function applierOf(
  schema: Schema,
  imports: ImportRows,
  snapshots: ReadonlyMap<string, Summary> = new Map(),
) {
  const env = {
    schema,
    blocks: {
      getRows: (name: string): BlockRows | undefined => {
        const rows = imports[name];
        const kind = name === 'dots' ? 'dot' : 'figure';
        return (
          rows && {
            count: rows.length,
            getRow: (i) => blockRowFields(schema, kind, rows[i] as BlockRow),
          }
        );
      },
    },
    snapshots: { getSnapshot: (name: string) => snapshots.get(name) },
  };
  return (state: RulesState, batch: SequencedBatch) => applyBatch(state, batch, env);
}

const layer = (id: string, key: string): Operation => ({
  type: 'create',
  id,
  kind: 'layer',
  place: { parent: null, key },
  fields: {},
});

const attachOf = (
  block: string,
  first: number,
  count: number,
  more: Partial<AttachOperation> = {},
): AttachOperation => ({
  type: 'attach',
  block,
  kind: 'figure',
  writer: A,
  first,
  count,
  parent: L1,
  key: 'V',
  ...more,
});

/** The state of batches, and a function that opens a snapshot of it sharing what it may */
function documentOf(imports: ImportRows, batches: readonly SequencedBatch[]) {
  const apply = applierOf(LARGEST, imports);
  const state = new MemoryRulesState();
  const results = batches.map((b) => apply(state, b));
  const parts = sharedSnapshot(LARGEST, state, imports);
  return { state, parts, results, apply };
}

const groupsOf = (parts: SnapshotParts) =>
  (parts.extra.sharedRows ?? []) as readonly Record<string, unknown>[];

describe('the shared rows of a snapshot', () => {
  it('refuses rows of a bulk kind without columns', async () => {
    const q = new Seq();
    q.add(S, 0, [layer(L1, 'V')]);
    q.add(A, 1, [attachOf('dots', 1, 2, { kind: 'dot' })]);
    const imports = { dots: [{ values: {} }, { values: {} }] as unknown as BlockRow[] };
    const { state, parts } = documentOf(imports, q.batches);
    // The records are of the manifest
    expect(parts.extra.inlineBulkRecords).toHaveLength(2);
    const inManifest = await open(LARGEST, await snapshotFiles(LARGEST, parts));
    expect(summaryDigest(summarize(inManifest.state))).toBe(summaryDigest(summarize(state)));
    const sharedRows = [{ attach: rid(A, 1), rows: [[0, 2]], created: [2, A, 1] }];
    const written = await snapshotFiles(LARGEST, {
      ...parts,
      extra: { ...parts.extra, inlineBulkRecords: [], sharedRows },
    });
    const snapshot = await readSnapshot(written.manifest);
    const missing = ['blockRow', 'columnsMissing'];
    expect(
      await refusal(() => new Replica({ schema: LARGEST, writer: A }).checkSnapshot(snapshot)),
    ).toEqual(missing);
    const put = () =>
      putSharedBlock(snapshotState(snapshot, LARGEST), LARGEST, snapshot, 'dots', []);
    expect(await refusal(put)).toEqual(missing);
  });

  it('gives the texts of a row the characters of the batch 0 of the writer of the attach', async () => {
    // The name of a figure is of no column of a block: the text is one of a kind with a column
    const json = JSON.parse(readFileSync(`${BASE_VECTORS}schemas/drawing.json`, 'utf8'));
    json.kinds.figure.columns.title = { type: 'value', field: 'name' };
    const schema = checkSchema(json as Schema);
    const imports = {
      blk: ['ab', 'cd'].map((title) => ({ values: { title } })) as unknown as BlockRow[],
    };
    const q = new Seq();
    q.add(S, 0, [layer(L1, 'V')]);
    q.add(A, 1, [layer(rid(A, 9), 'W')]);
    q.add(A, 2, [attachOf('blk', 1, 2)]);
    const apply = applierOf(schema, imports);
    const state = new MemoryRulesState();
    for (const b of q.batches) apply(state, b);
    const parts = sharedSnapshot(schema, state, imports);
    expect(parts.shared.size).toBe(2);
    const opened = await open(schema, await snapshotFiles(schema, parts));
    const insert = q.add(B, 3, [
      {
        type: 'textInsert',
        id: rid(A, 1),
        field: 'name',
        after: eid(A, 0, 0),
        character: eid(B, 1, 0),
        text: 'x',
      },
    ]);
    expect(apply(state, insert).operations).toEqual([{ status: 'applied' }]);
    apply(opened.state, insert);
    expect(opened.state.getRecord(rid(A, 1))?.fields.get('name')).toBe('axb');
    expect(summaryDigest(summarize(opened.state))).toBe(summaryDigest(summarize(state)));
  });

  it('gives the rows of 61 or more their keys, and takes more groups than one of an attach', async () => {
    const q = new Seq();
    q.add(S, 0, [layer(L1, 'V')]);
    q.add(A, 1, [attachOf('blk', 1, 4000)]);
    for (let k = 0; k < 40; k++) q.add(B, 2, [{ type: 'delete', id: rid(A, 60 + k * 90) }]);
    const { state, parts } = documentOf({ blk: rowsOf(4000) }, q.batches);
    expect(groupsOf(parts)).toHaveLength(41);
    // The state holds the rows of an attach once, however many groups there are
    const put = vi.spyOn(MemoryRulesState.prototype, 'putSnapshotRows');
    expect(parts.snapshotBlocks).toEqual([]);
    const opened = await open(LARGEST, await snapshotFiles(LARGEST, parts, 700));
    expect(put.mock.calls.map(([rows]) => [rows.count, rows.runs.length])).toEqual([[4000, 1]]);
    put.mockRestore();
    expect(summaryDigest(summarize(opened.state))).toBe(summaryDigest(summarize(state)));
    for (const id of [rid(A, 59), rid(A, 60), rid(A, 61), rid(A, 4000)]) {
      expect(opened.state.getRecordHead(id)?.deleted).toBe(state.getRecord(id)?.deleted);
      expect(opened.state.getRecordHead(id)?.hasShape('geometry')).toBe(
        state.getRecord(id)?.shapes.has('geometry'),
      );
      expect(opened.state.getRecordHead(id)?.block).toBe(rid(A, 1));
    }
  });

  it('gives the rows of an attach made again after one refused what the one applied made', async () => {
    const q = new Seq();
    q.add(S, 0, [layer(L1, 'V')]);
    // Its parent is not there yet: the batch is skipped, and the name of the attach is free
    q.add(A, 1, [attachOf('blk', 1, 3, { parent: L2 })]);
    q.add(A, 2, [attachOf('blk', 1, 3)]);
    const { state, parts, results } = documentOf({ blk: rowsOf(3) }, q.batches);
    expect(results[1]?.skipped?.reason).toBe('parentMissing');
    expect(groupsOf(parts)).toEqual([{ attach: rid(A, 1), rows: [[0, 3]], created: [3, A, 2] }]);
    const opened = await open(LARGEST, await snapshotFiles(LARGEST, parts));
    expect(summaryDigest(summarize(opened.state))).toBe(summaryDigest(summarize(state)));
  });

  it('refuses revisions of a group in an order no document gives', async () => {
    const q = new Seq();
    q.add(S, 0, [layer(L1, 'V')]);
    q.add(A, 1, [layer(rid(A, 9), 'W')]);
    q.add(A, 2, [attachOf('blk', 1, 3)]);
    const { parts } = documentOf({ blk: rowsOf(3) }, q.batches);
    const [group] = groupsOf(parts);
    const read = async (more: Record<string, unknown>) => {
      const extra = { ...parts.extra, sharedRows: [{ ...group, ...more }] };
      const { manifest } = await snapshotFiles(LARGEST, { ...parts, extra });
      return refusal(() => readSnapshot(manifest));
    };
    const refused = ['invalidSummary', undefined];
    const made = [3, A, 2];
    expect(group?.created).toEqual(made);
    for (const more of [
      { restored: [2, B, 1] },
      { restored: [3, B, 1] },
      { restored: [3, A, 3] },
      { replaced: [3, S, 1] },
      { replaced: made, deleted: [3, B, 1] },
      { replaced: [5, S, 2], deleted: [5, S, 3] },
      { replaced: [5, S, 2], restored: [4, S, 2] },
      { deleted: [4, B] },
      { deleted: [4, B, 1.5] },
      { restored: [4, 'x', 1] },
    ]) {
      expect(await read(more), JSON.stringify(more)).toEqual(refused);
    }
    for (const more of [
      { restored: made },
      { deleted: made },
      { replaced: made },
      { replaced: made, deleted: made },
      { replaced: made, restored: made },
      { replaced: [5, S, 2], restored: [5, S, 2] },
      { replaced: [5, S, 2], deleted: [6, S, 3] },
    ]) {
      expect(await read(more), JSON.stringify(more)).toBeNull();
    }
  });

  it('refuses an attach whose rows cannot be told by their numbers', async () => {
    const q = new Seq();
    q.add(S, 0, [layer(L1, 'V')]);
    q.add(A, 1, [attachOf('blk', 1, 3)]);
    const { parts } = documentOf({ blk: rowsOf(3) }, q.batches);
    const [attach] = parts.extra.blockStates as readonly object[];
    const wrong = [
      { count: '3' },
      { count: 2 ** 32 + 8 },
      { first: 0 },
      { writer: 'x' },
      { row: -1 },
      { key: 1 },
    ];
    const more = [{ parent: 7 }, { first: 2 }, { revision: [1, A] }];
    const states = [...wrong, ...more].map((x) => [null, { ...attach, ...x }]);
    const { parent: _, ...unplaced } = attach as Record<string, unknown>;
    // The last two: one that names no parent, and two of one name
    for (const blockStates of [...states, [unplaced], [attach, attach]]) {
      const extra = { ...parts.extra, blockStates };
      const { manifest } = await snapshotFiles(LARGEST, { ...parts, importBlocks: {}, extra });
      expect(await refusal(() => readSnapshot(manifest)), JSON.stringify(blockStates)).toEqual([
        'invalidSummary',
        undefined,
      ]);
    }
  });

  it('refuses a block put twice, or none put, and is checked again the same', async () => {
    const q = new Seq();
    q.add(S, 0, [layer(L1, 'V')]);
    q.add(A, 1, [attachOf('blk', 1, 9)]);
    q.add(B, 2, [{ type: 'set', id: rid(A, 4), field: 'p.n', value: -1 }]);
    const { parts } = documentOf({ blk: rowsOf(9) }, q.batches);
    const { manifest, files } = await snapshotFiles(LARGEST, parts);
    const snapshot = await readSnapshot(manifest);
    const state = snapshotState(snapshot, LARGEST);
    const refused = ['invalidSummary', undefined];
    expect(await refusal(() => checkSharedRows(state, snapshot))).toEqual(refused);
    await openInto(state, snapshot, LARGEST, files);
    checkSharedRows(state, snapshot);
    const { pages } = await readStoreBlock(files.get('blk') as Uint8Array);
    // A block no attach whose rows are shared names puts nothing
    putSharedBlock(state, LARGEST, snapshot, 'other', pages);
    checkSharedRows(state, snapshot);
    putSharedBlock(state, LARGEST, snapshot, 'blk', pages);
    expect(await refusal(() => checkSharedRows(state, snapshot))).toEqual(refused);
  });

  it('takes a row an extension gave up as one that is there, and refuses one it did not', async () => {
    const q = new Seq();
    q.add(S, 0, [layer(L1, 'V')]);
    q.add(A, 1, [attachOf('blk', 1, 5)]);
    q.add(B, 2, [{ type: 'delete', id: rid(A, 2) }]);
    const { parts } = documentOf({ blk: rowsOf(5) }, q.batches);
    const groups = parts.extra.sharedRows as readonly SharedRows[];
    const sharedRows = groups.filter((g) => !g.deleted) as unknown as Value;
    const extra = { ...parts.extra, sharedRows };
    const { manifest, files } = await snapshotFiles(LARGEST, { ...parts, extra });
    const snapshot = await readSnapshot(manifest);
    const refused = ['invalidSummary', undefined];
    const checked = async (ids?: string[]) => {
      const state = snapshotState(snapshot, LARGEST);
      if (ids) state.givenUp = { ids: GivenUpIds.NONE.put(4, setOfIds(ids)) };
      return refusal(() => openInto(state, snapshot, LARGEST, files));
    };
    expect(groups).toHaveLength(2);
    expect(await checked()).toEqual(refused);
    expect(await checked([rid(A, 2), 'some-id'])).toBeNull();
    // A row that is there too, or a record of the manifest
    expect(await checked([rid(A, 2), rid(A, 3)])).toEqual(refused);
    expect(await checked([rid(A, 2), L1])).toEqual(refused);
  });

  it('puts the rows in a state that holds no attach, as the attaches of the snapshot are', async () => {
    const q = new Seq();
    q.add(S, 0, [layer(L1, 'V')]);
    q.add(A, 1, [attachOf('blk', 1, 5)]);
    q.add(B, 2, [{ type: 'delete', id: rid(A, 2) }]);
    const { state, parts } = documentOf({ blk: rowsOf(5) }, q.batches);
    const { manifest, files } = await snapshotFiles(LARGEST, parts);
    const snapshot = await readSnapshot(manifest);
    const bare = new MemoryRulesState();
    const { pages } = await readStoreBlock(files.get('blk') as Uint8Array);
    putSharedBlock(bare, LARGEST, snapshot, 'blk', pages);
    expect([...bare.listChildIds(L1)].sort()).toEqual([...state.listChildIds(L1)].sort());
    for (const id of state.listChildIds(L1)) {
      const want = state.getRecord(id);
      const got = bare.getRecord(id);
      expect([got?.block, got?.deleted, [...(got?.fields ?? [])]]).toEqual([
        want?.block,
        want?.deleted,
        [...(want?.fields ?? [])],
      ]);
    }
  });

  it('reads the points of a row by the axes of the row, beside others', async () => {
    const shape = (axes: string | null, point: readonly number[]) =>
      ({
        dimensions: 'xyzm',
        values: {
          shape: { name: 'Point', depth: 0, points: point },
          ...(axes && { shapeKeys: { axes } }),
        },
      }) as unknown as BlockRow;
    const nan = Number.NaN;
    const imports = {
      blk: [
        shape(null, [1, 2, nan, nan]),
        shape('xym', [1, 2, nan, 4]),
        shape('xyz', [1, 2, 3, nan]),
      ],
    };
    const attach = attachOf('blk', 1, 3, { kind: 'area', parent: null });
    const env = {
      schema: AXES,
      blocks: {
        getRows: (name: string) => ({
          count: 3,
          getRow: (i: number) =>
            blockRowFields(AXES, 'area', imports[name as 'blk'][i] as BlockRow) as Record<
              string,
              Value
            >,
        }),
      },
    };
    const state = new MemoryRulesState();
    const q = new Seq();
    q.add(A, 0, [attach]);
    applyBatch(state, q.batches[0] as SequencedBatch, env);
    const parts = sharedSnapshot(AXES, state, imports);
    expect(parts.shared.size).toBe(3);
    const opened = await open(AXES, await snapshotFiles(AXES, parts));
    expect(summaryDigest(summarize(opened.state))).toBe(summaryDigest(summarize(state)));
  });
});

// === Documents written at random ===

/** Numbers from 0 to 1, the same for the same seed */
function randomOf(seed: number): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    return (s >>> 8) / 2 ** 24;
  };
}

/** Writes the batches of a document at random, over what the state of now holds */
class RandomWriter {
  readonly seq = new Seq();
  readonly snapshots = new Map<string, Summary>();
  readonly #random: () => number;
  readonly #attaches: AttachOperation[] = [];
  readonly #deletes: { ids: string[]; revision: { writer: string; batchNumber: number } }[] = [];
  #nextRow = 1;
  #nextLayer = 10;

  constructor(seed: number) {
    this.#random = randomOf(seed);
  }

  pick(n: number): number {
    return Math.floor(this.#random() * n);
  }

  start(): SequencedBatch {
    return this.seq.add(S, 0, [layer(L1, 'V'), layer(L2, 'W')]);
  }

  /** The next batch, some of whose operations change nothing or are refused */
  next(state: RulesState): SequencedBatch {
    const writer = [A, B][this.pick(2)] as string;
    const what = this.#random();
    if (this.#attaches.length === 0 || what < 0.15) return this.#attach();
    if (what < 0.22) {
      const name = `v${this.snapshots.size}`;
      const saved = structuredClone(summarize(state)) as Summary;
      // What the product does not restore is not as it was in the version
      for (const r of saved.records) {
        if (r.kind === 'figure' && this.pick(8) === 0) {
          (r.fields as Record<string, Value>)['p.n'] = 1000 + this.pick(9);
        }
      }
      this.snapshots.set(name, saved);
    }
    if (what < 0.27 && this.snapshots.size > 0) {
      return this.seq.add(S, state.serial, [
        { type: 'replace', snapshot: `v${this.pick(this.snapshots.size)}` },
      ]);
    }
    const operations = Array.from({ length: 1 + this.pick(3) }, () => this.#edit(state, writer));
    return this.seq.add(writer, state.serial, operations);
  }

  #attach(): SequencedBatch {
    const operations = Array.from({ length: 1 + this.pick(3) }, (_, k) => {
      const count = 1 + this.pick(9);
      const row = this.pick(12);
      const op = attachOf(['blk', 'more'][this.pick(2)] as string, this.#nextRow, count, {
        ...(row > 0 && { row }),
        parent: this.pick(3) === 0 ? L2 : L1,
        key: `V${k + 1}`,
      });
      this.#nextRow += count + this.pick(2);
      this.#attaches.push(op);
      return op;
    });
    return this.seq.add(A, this.seq.next - 1, operations);
  }

  #edit(state: RulesState, writer: string): Operation {
    const attach = this.#attaches[this.pick(this.#attaches.length)] as AttachOperation;
    const id = rid(A, attach.first + this.pick(attach.count));
    const revision = { writer, batchNumber: this.seq.nextBatch(writer) };
    switch (this.pick(13)) {
      case 0:
        return { type: 'set', id, field: 'p.n', value: this.pick(100) };
      case 1:
        return { type: 'max', id, field: 'p.rank', value: this.pick(9) };
      case 2:
        return { type: 'place', id, parent: this.pick(2) ? L1 : L2, key: `k${1 + this.pick(9)}` };
      case 3:
      case 4:
        this.#deletes.push({ ids: [id], revision });
        return { type: 'delete', id };
      case 5: {
        const rows = [[rid(A, attach.first), [[0, attach.count]]]];
        const ids = Array.from({ length: attach.count }, (_, i) => rid(A, attach.first + i));
        this.#deletes.push({ ids, revision });
        return { type: 'deleteMany', selection: { rows } } as unknown as Operation;
      }
      case 6:
      case 7: {
        const some = this.#deletes[this.pick(this.#deletes.length)];
        if (!some) return { type: 'delete', id };
        return {
          type: 'restore',
          id: some.ids[this.pick(some.ids.length)] as string,
          condition: { revision: some.revision },
        };
      }
      case 8:
        return { type: 'detach', attach: rid(A, attach.first) };
      case 9:
        return attach;
      case 10:
        return {
          type: 'textInsert',
          id,
          field: 'name',
          character: eid(writer, revision.batchNumber, this.#nextLayer++),
          text: 'n',
        };
      case 11: {
        const shape = state.getRecord(id)?.shapes.get('geometry');
        const element = [...(shape?.index.values() ?? [])].find((e) => e.point);
        if (!element) return { type: 'set', id, field: 'geometry', value: square(this.pick(9)) };
        return {
          type: 'vertexMove',
          id,
          field: 'geometry',
          element: element.id as string,
          at: [this.pick(50), this.pick(50)],
        };
      }
      default:
        return figure(rid(A, 100_000 + this.#nextLayer++), L1, 'V5V', { 'p.n': 1 });
    }
  }
}

describe('a document written at random', () => {
  const imports: ImportRows = { blk: rowsOf(15), more: rowsOf(17, 100) };
  /** What the documents came to, so that the test is seen to try it */
  const applied = new Map<string, number>();
  const note = (batch: SequencedBatch, results: readonly { readonly status: string }[]) =>
    results.forEach(({ status }, i) => {
      const { type } = batch.operations[i] as Operation;
      if (status === 'applied') applied.set(type, (applied.get(type) ?? 0) + 1);
    });
  const met = { shared: 0, own: 0, replaced: 0, deleted: 0, restored: 0, after: 0 };

  it.each(Array.from({ length: 60 }, (_, i) => i + 1))(
    'opens the same whatever rows are shared, and takes the batches after: seed %i',
    async (seed) => {
      const w = new RandomWriter(seed);
      const apply = applierOf(LARGEST, imports, w.snapshots);
      const state = new MemoryRulesState();
      apply(state, w.start());
      for (let k = 0; k < 12 + w.pick(25); k++) {
        const batch = w.next(state);
        note(batch, apply(state, batch).operations);
      }
      const want = summaryDigest(summarize(state));
      const opened: RulesState[] = [];
      for (const share of [() => true, () => w.pick(2) === 0, () => false]) {
        const parts = sharedSnapshot(LARGEST, state, imports, share);
        met.shared += parts.shared.size;
        met.own += parts.snapshotBlocks.reduce((n, b) => n + (b.rows as OwnRow[]).length, 0);
        for (const g of groupsOf(parts)) {
          for (const k of ['replaced', 'deleted', 'restored'] as const) if (g[k]) met[k]++;
        }
        const written = await snapshotFiles(LARGEST, parts, 1 + w.pick(6));
        const { snapshot, state: whole } = await open(LARGEST, written);
        const plain = plainStateOf(snapshot, LARGEST);
        await openInto(plain, snapshot, LARGEST, written.files);
        for (const s of [whole, plain]) expect(summaryDigest(summarize(s))).toBe(want);
        for (const id of state.listRecordIds()) {
          const [head, wanted] = [whole, plain].map((s) => {
            const h = s.getRecordHead(id);
            return [h?.kind, h?.parent, h?.deleted, h?.block, h?.hasShape('geometry')];
          });
          expect(head).toEqual(wanted);
        }
        opened.push(whole, plain);
      }
      for (let k = 0; k < 15; k++) {
        const batch = w.next(state);
        const result = apply(state, batch);
        if (!result.skipped) met.after++;
        const after = summaryDigest(summarize(state));
        for (const s of opened) {
          expect(apply(s, batch)).toEqual(result);
          expect(summaryDigest(summarize(s))).toBe(after);
        }
      }
    },
  );

  it('met every group, rows shared and not, and batches after', () => {
    for (const [what, n] of Object.entries(met)) expect(n, what).toBeGreaterThan(20);
    const types = ['attach', 'detach', 'replace', 'set', 'max', 'place', 'delete', 'deleteMany'];
    for (const type of [...types, 'restore', 'textInsert', 'vertexMove', 'create']) {
      expect(applied.get(type) ?? 0, type).toBeGreaterThan(20);
    }
  });
});
