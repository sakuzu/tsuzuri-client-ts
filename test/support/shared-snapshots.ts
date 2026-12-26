// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Snapshots that share rows of the attaches of a document (the protocol, section 13.1, "Shared
 * rows"), as files of the store of blocks: {@link sharedSnapshot} makes one of a state, sharing the
 * rows a test chooses of those that may be shared, and {@link snapshotFiles} writes the files of
 * what a vector or a test gives
 *
 * Whether a row may be shared is told by the text of the section, and not by the functions under
 * test: its record is compared with the one {@link sharedRecord} makes
 */

import {
  type Block,
  blockFromPages,
  type ColumnType,
  manifestEntryOf,
  packBlock,
  packFile,
  type Row,
  type Value,
  valueToJSON,
  writeManifest,
  writePage,
} from '@sakuzu/tabane';
import {
  type BlockRow,
  type BlockState,
  type DocumentRecord,
  loadSummary,
  type RecordSummary,
  type Revision,
  type RevisionTuple,
  type RulesState,
  recordId,
  recordOfBlockRow,
  rowKey,
  type Schema,
  type SharedRows,
  type Summary,
  snapshotRow,
  summarize,
  summaryDigest,
  TsuzuriError,
} from '../../src/index.js';

/** The rows of the blocks of the imports of a document, by the names the attaches give them */
export type ImportRows = Readonly<Record<string, readonly BlockRow[]>>;

/** A row of a block of a snapshot */
export type OwnRow = BlockRow & { readonly id: string; readonly parent: string };

/** What a snapshot is written from */
export interface SnapshotParts {
  readonly importBlocks: ImportRows;
  readonly snapshotBlocks: readonly { readonly kind: string; readonly rows: readonly OwnRow[] }[];
  /** The `extra` of the manifest, whole */
  readonly extra: Readonly<Record<string, unknown>>;
}

/** The files of a snapshot */
export interface SnapshotFiles {
  readonly manifest: Uint8Array;
  /** The files of the blocks: those of the snapshot by their digests, the others by their names */
  readonly files: ReadonlyMap<string, Uint8Array>;
}

function columnsOf(schema: Schema, kind: string, own: boolean): Record<string, ColumnType> {
  const out: Record<string, ColumnType> = own
    ? { $elementDetails: 'value', $otherFields: 'value' }
    : {};
  for (const [name, c] of Object.entries(schema.kinds[kind]?.columns ?? {})) {
    out[name] = c.type;
    if (c.others !== undefined) out[c.others] = 'value';
  }
  return out;
}

/** The bytes of the UTF-8 of two strings in their order */
export function byBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

const NEUTRAL = 'FZZZZZZZZZZZZ';

/** A block of rows in pages of `size` rows */
function blockOf(
  columns: Record<string, ColumnType>,
  rows: readonly Row[],
  stem: string,
  size: number,
): Block {
  const pages: Uint8Array[] = [];
  const sizes: number[] = [];
  for (let at = 0; at < rows.length; at += size) {
    const some = rows.slice(at, at + size);
    pages.push(writePage({ place: { parent: '', stem, first: at }, columns, rows: some }));
    sizes.push(some.length);
  }
  return blockFromPages(pages, sizes);
}

/** The files of a snapshot: its manifest, its blocks, and the blocks of the imports */
export async function snapshotFiles(
  schema: Schema,
  parts: SnapshotParts,
  pageRows = 3,
): Promise<SnapshotFiles> {
  const files = new Map<string, Uint8Array>();
  const states = (parts.extra.blockStates ?? []) as readonly { block: string; kind: string }[];
  for (const [name, rows] of Object.entries(parts.importBlocks)) {
    // A block of a kind without columns is written as one of a kind that has them
    const kind = [
      states.find((b) => b?.block === name)?.kind ?? '',
      ...Object.keys(schema.kinds),
    ].find((k) => schema.kinds[k]?.columns) as string;
    const written = rows.map(
      (r, i) => ({ ...r, id: recordId(NEUTRAL, i + 1), key: undefined }) as unknown as Row,
    );
    files.set(name, packBlock(blockOf(columnsOf(schema, kind, false), written, 'V', pageRows)));
  }
  const entries: Awaited<ReturnType<typeof manifestEntryOf>>[] = [];
  for (const { kind, rows } of parts.snapshotBlocks) {
    const block = blockOf(columnsOf(schema, kind, true), rows as readonly Row[], '', pageRows);
    const entry = await manifestEntryOf(block);
    files.set(entry.digest, packBlock(block));
    entries.push(entry);
  }
  const manifest = packFile(
    writeManifest({
      coordinateSystem: { system: 'plane' },
      partition: { type: 'order' },
      blocks: entries,
      extra: parts.extra as Readonly<Record<string, Value>>,
    }),
  );
  return { manifest, files };
}

/** The revision of a tuple */
const revisionOfTuple = (t: RevisionTuple): Revision => ({
  serial: t[0],
  writer: t[1],
  batchNumber: t[2],
});

const tupleOf = (r: Revision): RevisionTuple => [r.serial, r.writer, r.batchNumber];

const sameTuple = (a?: RevisionTuple, b?: RevisionTuple) => JSON.stringify(a) === JSON.stringify(b);

/** The record a row of a group is, by the text of the section */
export function sharedRecord(
  schema: Schema,
  imports: ImportRows,
  attach: BlockState,
  i: number,
  group: Omit<SharedRows, 'attach' | 'rows'>,
): DocumentRecord {
  const at = {
    id: recordId(attach.writer, attach.first + i),
    parent: attach.parent,
    key: rowKey(attach.key, i),
    writer: attach.writer,
    added: revisionOfTuple(group.created),
    block: attach.name,
  };
  const none: DocumentRecord = {
    id: at.id,
    kind: attach.kind,
    fields: new Map(),
    shapes: new Map(),
    place: { parent: at.parent, key: at.key },
    deleted: false,
    created: at.added,
    base: null,
    writes: new Map(),
    block: attach.name,
  };
  const row = imports[attach.block]?.[attach.row + i];
  let r = none;
  try {
    // The row of a block of an import has its neutral id: only its values are read
    if (row) r = recordOfBlockRow(schema, attach.kind, { ...row, id: at.id }, at);
  } catch (err) {
    if (!(err instanceof TsuzuriError) || err.code !== 'blockRow') throw err;
  }
  if (group.replaced) r.base = revisionOfTuple(group.replaced);
  if (group.deleted) {
    r.deleted = true;
    if (!sameTuple(group.deleted, group.replaced)) {
      r.writes.set('$deleted', revisionOfTuple(group.deleted));
    }
  }
  if (group.restored) r.writes.set('$deleted', revisionOfTuple(group.restored));
  return r;
}

/** The summary of one record, `live` apart (it is of the records it is under) */
function summaryOfRecord(schema: Schema, r: DocumentRecord): string {
  const state = loadSummary({ serial: 1, records: [], blocks: [], order: {} }, schema);
  state.putRecord(r.id, r);
  const { live: _, ...rest } = summarize(state).records[0] as RecordSummary;
  return summaryDigest(rest as unknown as Summary);
}

/** The revisions of the group a record of a row would be in (null: it is written otherwise) */
function groupOf(r: DocumentRecord): Omit<SharedRows, 'attach' | 'rows'> | null {
  const tombstone = r.writes.get('$deleted');
  const last = tombstone ?? r.base;
  if (r.deleted && !last) return null;
  return {
    created: tupleOf(r.created),
    ...(r.base && { replaced: tupleOf(r.base) }),
    ...(r.deleted && last && { deleted: tupleOf(last) }),
    ...(!r.deleted && tombstone && { restored: tupleOf(tombstone) }),
  };
}

/**
 * A snapshot of a state that shares the rows `share` chooses of those that may be: the others are
 * in one block of each kind, or in the manifest
 */
export function sharedSnapshot(
  schema: Schema,
  state: RulesState,
  imports: ImportRows,
  share: (id: string) => boolean = () => true,
): SnapshotParts & { readonly shared: ReadonlySet<string> } {
  const summary = summarize(state);
  const shared = new Set<string>();
  const sharedRows: SharedRows[] = [];
  for (const { name } of summary.blocks) {
    const attach = state.getBlock(name) as BlockState;
    if (!schema.kinds[attach.kind]?.bulk || !schema.kinds[attach.kind]?.columns) continue;
    const groups = new Map<string, { group: object; rows: [number, number][] }>();
    for (let i = 0; i < attach.count; i++) {
      const id = recordId(attach.writer, attach.first + i);
      const r = state.getRecord(id) as DocumentRecord;
      const group = groupOf(r);
      if (!group || !share(id)) continue;
      const expected = sharedRecord(schema, imports, attach, i, group);
      if (summaryOfRecord(schema, r) !== summaryOfRecord(schema, expected)) continue;
      shared.add(id);
      const key = JSON.stringify(group);
      const of = groups.get(key) ?? { group, rows: [] };
      groups.set(key, of);
      const last = of.rows.at(-1);
      if (last && last[0] + last[1] === i) last[1]++;
      else of.rows.push([i, 1]);
    }
    for (const { group, rows } of groups.values()) {
      sharedRows.push({ attach: name, rows, ...group } as unknown as SharedRows);
    }
  }
  const inlineRecords: RecordSummary[] = [];
  const inlineBulkRecords: RecordSummary[] = [];
  const own = new Map<string, OwnRow[]>();
  for (const s of summary.records) {
    if (!schema.kinds[s.kind]?.bulk) inlineRecords.push(s);
    else if (shared.has(s.id)) continue;
    else if (s.texts || !s.place || !schema.kinds[s.kind]?.columns) inlineBulkRecords.push(s);
    else {
      const row = snapshotRow(schema, state.getRecord(s.id) as DocumentRecord);
      const list = own.get(s.kind) ?? [];
      list.push({ ...row, id: s.id, parent: s.place.parent ?? '' });
      own.set(s.kind, list);
    }
  }
  const snapshotBlocks = [...own].map(([kind, rows]) => ({
    kind,
    rows: rows.sort(
      (a, b) =>
        byBytes(a.parent, b.parent) ||
        byBytes(a.key as string, b.key as string) ||
        byBytes(a.id, b.id),
    ),
  }));
  return {
    importBlocks: imports,
    snapshotBlocks,
    shared,
    extra: {
      serial: state.serial,
      inlineRecords,
      inlineBulkRecords,
      blockStates: summary.blocks,
      ...(sharedRows.length > 0 && { sharedRows }),
      blockKinds: snapshotBlocks.map((b) => b.kind),
      summaryDigests: snapshotBlocks.map(() => 'digest'),
      summaryDigest: 'digest',
    },
  };
}

/** A value of a vector, a NaN of a row (which is no value of Tabane) being `$f64` of its bits */
export function valueOfVector<T>(v: T): T {
  const walk = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(walk);
    if (x === null || typeof x !== 'object') return x;
    if ('$f64' in x) return Number.NaN;
    return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]));
  };
  return walk(v) as T;
}

/** A value as the JSON of a vector */
export function jsonOf(v: unknown): unknown {
  return JSON.parse(JSON.stringify(valueToJSON(v as Value)));
}
