// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A snapshot: the state of a document at a serial, as a manifest of the Tabane format (the
 * protocol, section 13.1). The records of the bulk kinds that can be rows are in its blocks, in the
 * order of their parents and keys; the other records and the state of every attach
 * are in the `extra` of the manifest, with what an extension adds to it (the protocol, section 22).
 *
 * A replica opens a document from a snapshot one block at a time: {@link readSnapshot} reads the
 * file of the manifest as the store of blocks gives it (section 13.2), {@link snapshotState} makes
 * the state of what it holds, and {@link putSnapshotBlock} puts the rows of a block in it. The state
 * keeps the columns of the rows and makes the record of a row only when it is read, so no more than
 * the rows being read are objects at a time.
 * The rows the snapshot shares are not in its blocks: {@link putSharedBlock} puts them from the
 * blocks of the imports, and {@link checkSharedRows} sees that none is missing.
 * {@link openSnapshot} does it all in order.
 *
 * The summary digests tell two implementations of the rules that drifted apart:
 * {@link snapshotSummaryDigest} and {@link blockSummaryDigest} are computed over a state at the
 * serial of the snapshot, before a batch after it is applied, and neither takes more than one
 * block at a time. Neither is the digest of a block, its name (the protocol, section 13.1).
 * A row of an opaque id holds it as a text id of Tabane, a run of the number 0 (Appendix A).
 */

import {
  type CoordinateDimensions,
  encodeCanonicalValue,
  type ManifestEntry,
  type Page,
  readFlag,
  readManifest,
  type Value,
  type ValueObject,
} from '@sakuzu/tabane';
import { type BlockRowPlace, dimensionsOfPage, recordOfBlockRow } from './block-rows.js';
import { TsuzuriError } from './errors.js';
import { parseRecordId, recordId } from './ids.js';
import type { RecordRun } from './record-sets.js';
import { RowBlockReader } from './row-block-reader.js';
import type { Schema } from './schema.js';
import { sha256 } from './sha256.js';
import {
  type AttachRun,
  type AttachRuns,
  attachRunsOf,
  checkEachRowOnce,
  checkSharedKinds,
  ImportPages,
  lastAttachAt,
  type SharedAttach,
  SharedAttachRows,
  type SharedRows,
  sharedAttachesOf,
  sharedRowsOf,
} from './shared-rows.js';
import type {
  BlockState,
  DocumentRecord,
  MemoryRulesState,
  ParentRun,
  RecordHead,
  RulesState,
  SnapshotRows,
} from './store.js';
import { readStoreBlock, readStoreFile } from './store-files.js';
import {
  type BlockSummary,
  loadSummary,
  type RecordSummary,
  recordSummary,
  type Summary,
} from './summary.js';
import { setOwn, toHex } from './util.js';

/** A block of a snapshot: its entry in the manifest, the kind of its rows and its summary digest */
export interface SnapshotBlock {
  /** Its entry in the manifest */
  readonly entry: ManifestEntry;
  /** The kind of its records */
  readonly kind: string;
  /** The digest of the summaries of its records */
  readonly summaryDigest: string;
}

/** What the manifest of a snapshot holds */
export interface Snapshot {
  /** The serial it holds the document at */
  readonly serial: number;
  /** The summaries of the records of the kinds that are not bulk */
  readonly inlineRecords: readonly RecordSummary[];
  /** The summaries of the records of a bulk kind that are not rows */
  readonly inlineBulkRecords: readonly RecordSummary[];
  /** The state of every attach, in the order of the UTF-8 bytes of its name */
  readonly blockStates: readonly BlockSummary[];
  /** Its blocks, in their order */
  readonly blocks: readonly SnapshotBlock[];
  /**
   * The rows of attaches the snapshot shares: it does not hold them in its blocks, and they are
   * read from the blocks of the attaches ({@link putSharedBlock}). Empty when it shares none
   */
  readonly sharedRows: readonly SharedRows[];
  /** The summary digest of the snapshot, as the manifest says it */
  readonly summaryDigest: string;
  /**
   * The members of the `extra` of the manifest the protocol does not use, which an extension adds
   * (the protocol, section 22), by their names
   */
  readonly extra: Readonly<Record<string, Value>>;
}

/** The members of the `extra` of the manifest of a snapshot the protocol uses (section 13.1) */
const EXTRA_MEMBERS: ReadonlySet<string> = new Set([
  'serial',
  'inlineRecords',
  'inlineBulkRecords',
  'blockStates',
  'sharedRows',
  'blockKinds',
  'summaryDigests',
  'summaryDigest',
]);

function notSnapshot(what: string): TsuzuriError {
  return new TsuzuriError('invalidSummary', `not the manifest of a snapshot: ${what}`);
}

function isNatural(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 0;
}

/**
 * Reads the file of the manifest of a snapshot, as the store of blocks gives it: a file of Tabane
 * whose parts may be compressed (the protocol, section 13.1)
 *
 * @throws TsuzuriError (`invalidSummary`) when the extra of the manifest is not that of a snapshot
 * @throws `TabaneError` when the bytes are not a file of Tabane, or its content not a manifest
 */
export async function readSnapshot(file: Uint8Array): Promise<Snapshot> {
  return snapshotOfContent(await readStoreFile(file));
}

/** Reads the content of the manifest of a snapshot, its file read (see {@link readSnapshot}) */
function snapshotOfContent(content: Uint8Array): Snapshot {
  const m = readManifest(content);
  const o = m.extra ?? {};
  const {
    serial,
    summaryDigest,
    inlineRecords,
    inlineBulkRecords,
    blockStates,
    blockKinds,
    summaryDigests,
  } = o;
  if (!isNatural(serial)) throw notSnapshot('serial');
  if (typeof summaryDigest !== 'string' || summaryDigest === '') {
    throw notSnapshot('summaryDigest');
  }
  if (
    !Array.isArray(inlineRecords) ||
    !Array.isArray(inlineBulkRecords) ||
    !Array.isArray(blockStates) ||
    !Array.isArray(blockKinds) ||
    !Array.isArray(summaryDigests) ||
    blockKinds.length !== m.blocks.length ||
    summaryDigests.length !== m.blocks.length
  ) {
    throw notSnapshot('lists');
  }
  const blocks = m.blocks.map((entry, i): SnapshotBlock => {
    const kind: unknown = blockKinds[i];
    const digest: unknown = summaryDigests[i];
    if (typeof kind !== 'string' || typeof digest !== 'string') throw notSnapshot('blocks');
    return { entry, kind, summaryDigest: digest };
  });
  return {
    serial,
    inlineRecords,
    inlineBulkRecords,
    blockStates,
    blocks,
    sharedRows: sharedRowsOf(o, blockStates),
    summaryDigest,
    extra: extraOf(o),
  };
}

/** The members of the `extra` of a manifest the protocol does not use */
function extraOf(o: Readonly<Record<string, unknown>>): Readonly<Record<string, Value>> {
  const out: Record<string, Value> = {};
  for (const [k, v] of Object.entries(o)) if (!EXTRA_MEMBERS.has(k)) setOwn(out, k, v as Value);
  return out;
}

/**
 * The state of what the manifest of a snapshot holds: every record and block but the rows of its
 * blocks
 */
export function snapshotState(snapshot: Snapshot, schema: Schema): MemoryRulesState {
  const summary: Summary = {
    serial: snapshot.serial,
    records: [...snapshot.inlineRecords, ...snapshot.inlineBulkRecords],
    blocks: snapshot.blockStates,
    order: {},
  };
  return loadSummary(summary, schema);
}

/** The attaches of a state */
function* attachesOf(state: RulesState): Iterable<AttachRun> {
  for (const name of state.listBlockNames()) yield state.getBlock(name) as BlockState;
}

/** The name of the attach a row is a row of (null for none): attaches never share an id */
function blockOfRow(attaches: AttachRuns, id: string): string | null {
  const p = parseRecordId(id);
  const list = p && attaches.get(p.writer);
  if (!p || !list) return null;
  const b = list[lastAttachAt(list, p.number)];
  return b && p.number < b.first + b.count ? b.name : null;
}

/** The parent a row block writes (the empty string for none), as a record has it */
function parentOf(parent: string): string | null {
  return parent === '' ? null : parent;
}

/** The rows of a row block of a snapshot, in the columns of the row block */
class RowBlockRows implements SnapshotRows {
  readonly parents: readonly ParentRun[];
  readonly count: number;
  readonly runs: readonly RecordRun[];
  readonly #rowBlock: Page;
  readonly #reader: RowBlockReader;
  readonly #schema: Schema;
  readonly #kind: string;
  readonly #dimensions: CoordinateDimensions | undefined;
  readonly #attaches: AttachRuns;

  constructor(rowBlock: Page, schema: Schema, kind: string, attaches: AttachRuns) {
    this.#rowBlock = rowBlock;
    this.#reader = new RowBlockReader(rowBlock);
    this.#schema = schema;
    this.#kind = kind;
    this.#dimensions = dimensionsOfPage(rowBlock);
    this.#attaches = attaches;
    this.parents = rowBlock.places.map((p) => ({ parent: parentOf(p.parent), count: p.rows }));
    this.count = rowBlock.length;
    this.runs = rowBlock.ids.map(([writer, first, count]) => ({ writer, first, count }));
  }

  getHead(i: number): RecordHead {
    return {
      kind: this.#kind,
      parent: parentOf(this.#reader.parent(i)),
      deleted: readFlag(this.#rowBlock.deleted, i),
      block: blockOfRow(this.#attaches, this.#reader.id(i)),
      hasShape: (field) => this.getRecord(i).shapes.has(field),
    };
  }

  getRecord(i: number): DocumentRecord {
    const row = { ...this.#reader.row(i), dimensions: this.#dimensions };
    const at: BlockRowPlace = {
      id: null,
      parent: parentOf(row.parent as string),
      key: row.key as string,
      writer: '',
      added: { serial: 0, writer: '', batchNumber: 0 },
      block: blockOfRow(this.#attaches, row.id),
    };
    return recordOfBlockRow(this.#schema, this.#kind, row, at);
  }
}

/** The blocks of the attaches of each state the rows of a snapshot are read into */
const ATTACHES = new WeakMap<RulesState, AttachRuns>();

/**
 * The ids of the rows put in each state from the blocks of a snapshot and of its shared rows, the
 * runs of each block as its rows hold them: a state that takes a row again does not tell it
 */
const PUT = new WeakMap<RulesState, (readonly RecordRun[])[]>();

/** Puts rows of a snapshot in a state, noting their ids */
function putRows(state: RulesState, rows: SnapshotRows): void {
  const put = PUT.get(state);
  if (put) put.push(rows.runs);
  else PUT.set(state, [rows.runs]);
  if (state.putSnapshotRows) {
    state.putSnapshotRows(rows);
    return;
  }
  for (let i = 0; i < rows.count; i++) {
    const r = rows.getRecord(i);
    state.putRecord(r.id, r);
  }
}

/**
 * Puts the rows of a block of a snapshot in a state of what its manifest holds
 * ({@link snapshotState}), in any order of the blocks: the state keeps them in their columns when
 * it can ({@link RulesState.putSnapshotRows}), and takes each as a record otherwise
 *
 * @param rowBlocks - The row blocks of the block, as `readStoreBlock` gives them
 */
export function putSnapshotBlock(
  state: RulesState,
  schema: Schema,
  block: SnapshotBlock,
  rowBlocks: readonly Page[],
): void {
  let attaches = ATTACHES.get(state);
  if (!attaches) {
    attaches = attachRunsOf(attachesOf(state));
    ATTACHES.set(state, attaches);
  }
  for (const rowBlock of rowBlocks) {
    putRows(state, new RowBlockRows(rowBlock, schema, block.kind, attaches));
  }
}

/** The attaches whose rows a snapshot shares, by the name of the block they are read from */
type SharedOf = ReadonlyMap<string, readonly SharedAttach[]>;

/** Those of each snapshot, made once: it may hold many attaches */
const SHARED = new WeakMap<Snapshot, SharedOf>();

function sharedOf(snapshot: Snapshot): SharedOf {
  const made = SHARED.get(snapshot);
  if (made) return made;
  const blocks = new Map<string, SharedAttach[]>();
  for (const a of sharedAttachesOf(snapshot)) {
    const list = blocks.get(a.attach.block);
    if (list) list.push(a);
    else blocks.set(a.attach.block, [a]);
  }
  SHARED.set(snapshot, blocks);
  return blocks;
}

/** The names of the blocks the shared rows of a snapshot are read from, each once */
export function sharedBlocksOf(snapshot: Snapshot): string[] {
  return snapshot.sharedRows.length === 0 ? [] : [...sharedOf(snapshot).keys()];
}

/**
 * Puts the rows a snapshot shares of one block of an import in a state of what its manifest holds
 * ({@link snapshotState}): those of every group of `sharedRows` whose attach names the block. Each
 * block is put once, in any order with those of the snapshot ({@link putSnapshotBlock}). The state
 * keeps the rows in their columns when it can ({@link RulesState.putSnapshotRows}), and takes each
 * as a record otherwise. {@link checkSharedRows} is called once every block was put
 *
 * The attaches are read from the `blockStates` of the snapshot, not from the state, which may be
 * one that holds none
 *
 * @param block - The name of the block, as `blockStates` gives it
 * @param pages - The pages of the block, as `readStoreBlock` gives them
 * @throws TsuzuriError when the schema does not take the kind of an attach whose rows are shared:
 *   `invalidSummary` when it is not bulk, `blockRow` when the schema does not hold it, or holds it
 *   without columns
 */
export function putSharedBlock(
  state: RulesState,
  schema: Schema,
  snapshot: Snapshot,
  block: string,
  pages: readonly Page[],
): void {
  const attaches = sharedOf(snapshot).get(block) ?? [];
  checkSharedKinds(schema, attaches);
  const read = new ImportPages(pages);
  for (const a of attaches) {
    putRows(state, new SharedAttachRows(schema, a, read.rowsOf(schema, a.attach.kind)));
  }
}

/**
 * Checks the rows of a snapshot once all its blocks and those of its shared rows were put in a
 * state ({@link putSnapshotBlock}, {@link putSharedBlock}): every row of each attach `sharedRows`
 * names is there once, shared, in a block of the snapshot, or in `inlineRecords` or
 * `inlineBulkRecords`. A snapshot that shares no row is not checked. A product calls it before it
 * gives up the document it shows, so that one with rows missing is never shown as if it were whole
 *
 * @param state - The very state the blocks were put in
 * @throws TsuzuriError (`invalidSummary`) when a row is missing or there twice
 */
export function checkSharedRows(state: RulesState, snapshot: Snapshot): void {
  if (snapshot.sharedRows.length === 0) return;
  const attaches = [...sharedOf(snapshot).values()].flat().map(({ attach }) => attach);
  checkEachRowOnce(attaches, idsOf(state, snapshot));
}

/** The ids of the rows of a snapshot put in a state, and of the records of its manifest */
function* idsOf(state: RulesState, snapshot: Snapshot): Iterable<RecordRun> {
  // A run of the number 0 is an opaque id, never one of a row of an attach
  for (const runs of PUT.get(state) ?? []) for (const run of runs) if (run.first > 0) yield run;
  for (const records of [snapshot.inlineRecords, snapshot.inlineBulkRecords]) {
    for (const { id } of records) {
      const p = parseRecordId(id);
      if (p) yield { writer: p.writer, first: p.number, count: 1 };
    }
  }
}

/** The options of {@link openSnapshot} */
export interface OpenSnapshotOptions {
  /** The schema of the document */
  readonly schema: Schema;
  /**
   * The file of a block of the snapshot, or of a block of an import whose rows it shares, by its
   * name, as the store of blocks gives it
   */
  getFile(name: string): Uint8Array | Promise<Uint8Array>;
}

/** What opening a snapshot gives: what its manifest holds, and its state */
export interface OpenedSnapshot {
  /** What the manifest holds */
  readonly snapshot: Snapshot;
  /** The state of the document */
  readonly state: MemoryRulesState;
}

/**
 * Opens a snapshot from the file of its manifest, one block at a time, each read from its file as
 * the store of blocks gives it. The replica opens with the state of the snapshot (`confirmed` of
 * `ReplicaOptions`, or `Replica.reset`)
 */
export async function openSnapshot(
  file: Uint8Array,
  options: OpenSnapshotOptions,
): Promise<OpenedSnapshot> {
  const snapshot = await readSnapshot(file);
  const state = snapshotState(snapshot, options.schema);
  for (const block of snapshot.blocks) {
    const { pages } = await readStoreBlock(await options.getFile(block.entry.digest));
    putSnapshotBlock(state, options.schema, block, pages);
  }
  for (const name of sharedBlocksOf(snapshot)) {
    const { pages } = await readStoreBlock(await options.getFile(name));
    putSharedBlock(state, options.schema, snapshot, name, pages);
  }
  checkSharedRows(state, snapshot);
  return { snapshot, state };
}

function digestOfBytes(bytes: Uint8Array): string {
  return toHex(sha256(bytes));
}

/**
 * The summary digest of a snapshot: the SHA-256 of the canonical bytes of what its manifest
 * holds, the summary digests of its blocks in their order (the protocol, section 13.1), in hex
 */
export function snapshotSummaryDigest(snapshot: Snapshot): string {
  const value = {
    serial: snapshot.serial,
    inlineRecords: snapshot.inlineRecords,
    inlineBulkRecords: snapshot.inlineBulkRecords,
    blockStates: snapshot.blockStates,
    ...(snapshot.sharedRows.length > 0 && { sharedRows: snapshot.sharedRows }),
    summaryDigests: snapshot.blocks.map((b) => b.summaryDigest),
  };
  return digestOfBytes(encodeCanonicalValue(value as unknown as ValueObject));
}

/**
 * The SHA-256, in hex, of the canonical bytes of a list of the canonical bytes of its items. The
 * bytes of a list are its head and the bytes of its items in order, and the bytes of a null are 1:
 * the head is what a list of as many nulls has before them
 */
function listDigest(items: readonly Uint8Array[]): string {
  const nulls = encodeCanonicalValue(new Array<Value>(items.length).fill(null));
  const head = nulls.length - items.length;
  let size = head;
  for (const b of items) size += b.length;
  const bytes = new Uint8Array(size);
  bytes.set(nulls.subarray(0, head));
  let at = head;
  for (const b of items) {
    bytes.set(b, at);
    at += b.length;
  }
  return digestOfBytes(bytes);
}

/**
 * The summary digest of a block of a snapshot: the SHA-256 of the canonical bytes of the list of
 * the summaries of the records of its rows, in their order (the protocol, section 13.1), in hex.
 * The state is at the serial of the snapshot, with the rows of its other blocks
 *
 * @param rowBlocks - The row blocks of the block, as `readStoreBlock` gives them
 */
export function blockSummaryDigest(state: RulesState, rowBlocks: readonly Page[]): string {
  const items: Uint8Array[] = [];
  for (const rowBlock of rowBlocks) {
    for (const [writer, first, count] of rowBlock.ids) {
      for (let k = 0; k < count; k++) {
        // A run of the number 0 is the text id of one row, an opaque id
        const id = first === 0 ? writer : recordId(writer, first + k);
        const summary = recordSummary(state, id);
        items.push(encodeCanonicalValue(summary as unknown as ValueObject));
      }
    }
  }
  return listDigest(items);
}
