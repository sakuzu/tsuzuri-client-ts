// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A connection that opens the document into a state the product makes (`openDocument`), run
 * through the combinations of the places of an opening and what happens there
 *
 * The places are the list of where an opening waits (`W`) and where it calls a function outside
 * the package (`C`), each of a sort ({@link PLACES}). What happens ({@link ACTIONS}) says the sorts
 * of places it can be done at: nothing else decides whether a combination happens. A run of each
 * combination of the setup (how the document is opened, the form of the product, the blocks of
 * the snapshot, how the store of blocks tells what fails) where nothing happens is the run to
 * compare with: every position it came to (each time it came to a place, and each microtask the
 * test counts in a wait) is armed with every action, in a run of its own (the first step). A
 * combination whose action came to a place it cannot be done at is run all the same, and is seen
 * to be the run to compare with. The second step arms, after an action that came in the first
 * step, the positions that came between it and the next opening, with every action: for each
 * place and action, the action before it and the time of the place are chosen with a seeded
 * random number.
 *
 * Every run looks at every property {@link run} names. The connection is the one of the package,
 * over a transport, a sequencer, a store of blocks, a presence and listeners of the test, each of
 * which comes to its place in the list. The files are files of Tabane as the store of blocks
 * gives them, with parts compressed with zstd: the connection reads each in a wait (the
 * microtasks after the take, counted as the other waits are), where what happens outside comes
 * too. zstd is loaded before the first run, so that every run takes the same turns.
 */

import { Zstd } from '@hpcc-js/wasm-zstd';
import {
  type Cache,
  type ColumnType,
  type Compressor,
  listFileParts,
  manifestEntryOf,
  packBlock,
  packFile,
  type Value,
  writeBlock,
  writeManifest,
} from '@sakuzu/tabane';
import { beforeAll, describe, expect, it } from 'vitest';
import { applyBatch } from '../../src/apply.js';
import { type AttachOperation, attachName, type SequencedBatch } from '../../src/batch.js';
import type { BlockStore } from '../../src/block-gate.js';
import { snapshotRow } from '../../src/block-rows.js';
import { Connection, type ErrorSource, type SnapshotReference } from '../../src/connection.js';
import type { DocumentOpening } from '../../src/document-opening.js';
import { writeImportBlocks } from '../../src/import-blocks.js';
import type { LocalBatchStore } from '../../src/local-batch-store.js';
import type { Presence } from '../../src/presence.js';
import { Replica } from '../../src/replica.js';
import type { Schema } from '../../src/schema.js';
import {
  checkSharedRows,
  putSharedBlock,
  putSnapshotBlock,
  type Snapshot,
  snapshotState,
} from '../../src/snapshot.js';
import {
  type BlockRows,
  type DocumentRecord,
  MemoryRulesState,
  type RulesState,
} from '../../src/store.js';
import { readStoreBlock } from '../../src/store-files.js';
import { recordSummary, summarize, summaryDigest } from '../../src/summary.js';
import type { Transport, TransportListener } from '../../src/transport.js';
import type { Message } from '../../src/wire.js';
import { A, B, DRAWING, figure, L1, rid, S, SETTINGS, square } from '../scenarios/common.js';

// === The list of the places, and what happens ===

export type Kind = 'welcome' | 'reset' | 'resetNone';
export type Form = 'none' | 'memory' | 'noAbandon';
export type Blocks =
  | 'none'
  | 'one'
  | 'three'
  | 'twice'
  | 'unnamed'
  /** One block of the snapshot, and two of imports whose rows it shares */
  | 'shared';
/** How the store of blocks tells that a file failed: its own read, or `take` throwing */
export type StoreWay = 'tellsAtOnce' | 'tellsNothing' | 'tellsAfterRest';

export const KINDS: readonly Kind[] = ['welcome', 'reset', 'resetNone'];
export const FORMS: readonly Form[] = ['none', 'memory', 'noAbandon'];
export const BLOCKS: readonly Blocks[] = ['none', 'one', 'three', 'twice', 'unnamed', 'shared'];
export const STORE_WAYS: readonly StoreWay[] = ['tellsAtOnce', 'tellsNothing', 'tellsAfterRest'];

/** The sorts of the places */
type Sort =
  /** The store is about to give the manifest */
  | 'manifestFile'
  /** The store is about to give a file of a block */
  | 'blockFile'
  /** A wait: what comes in a task of its own */
  | 'wait'
  /** The wait for the credential */
  | 'credential'
  /** The functions of the product: `openDocument`, `putBlock` (or `putSharedBlock`), `finish`, `abandon` */
  | 'opens'
  | 'puts'
  | 'finishes'
  | 'abandons'
  /** A function called in the try of what follows `finish` (its failure ends the connection) */
  | 'afterFinish'
  /** A listener, a presence, a transport: what it throws is not a property of an opening */
  | 'listener';

/** What a run needs for a place to come at all */
type Need = 'snapshot' | 'product' | 'abandon' | 'readOnly';

interface Place {
  readonly name: string;
  readonly sort: Sort;
  readonly needs: readonly Need[];
}

/** The list of the places of an opening (the shape, section 1) */
export const PLACES = {
  W1: { name: 'manifest', sort: 'manifestFile', needs: ['snapshot'] },
  W2: { name: 'manifestAgain', sort: 'wait', needs: ['snapshot'] },
  W3: { name: 'afterManifest', sort: 'wait', needs: ['snapshot'] },
  W4: { name: 'firstBlock', sort: 'blockFile', needs: ['snapshot'] },
  W5: { name: 'laterBlock', sort: 'blockFile', needs: ['snapshot'] },
  W6: { name: 'blocksAgain', sort: 'wait', needs: ['snapshot'] },
  W7: { name: 'beforeFinish', sort: 'wait', needs: ['snapshot'] },
  W8: { name: 'opened', sort: 'wait', needs: [] },
  W9: { name: 'reconnecting', sort: 'wait', needs: [] },
  W10: { name: 'credential', sort: 'credential', needs: [] },
  C1: { name: 'openDocument', sort: 'opens', needs: ['product'] },
  C2: { name: 'putBlock', sort: 'puts', needs: ['snapshot', 'product'] },
  C4: { name: 'finish', sort: 'finishes', needs: ['product'] },
  C5: { name: 'abandon', sort: 'abandons', needs: ['abandon'] },
  C6: { name: 'resetListener', sort: 'afterFinish', needs: [] },
  C7: { name: 'receivedListener', sort: 'listener', needs: [] },
  C8: { name: 'presenceConfirmed', sort: 'listener', needs: [] },
  C9: { name: 'presenceConnected', sort: 'listener', needs: [] },
  C10: { name: 'presenceDisconnected', sort: 'listener', needs: [] },
  C11: { name: 'readOnlyListener', sort: 'listener', needs: ['readOnly'] },
  C12: { name: 'statusCatchingUp', sort: 'listener', needs: [] },
  C13: { name: 'statusConnecting', sort: 'listener', needs: [] },
  C14: { name: 'statusClosed', sort: 'listener', needs: [] },
  C15: { name: 'statusOffline', sort: 'listener', needs: [] },
  C16: { name: 'statusOnline', sort: 'listener', needs: [] },
  C17: { name: 'errorProduct', sort: 'listener', needs: ['product'] },
  C18: { name: 'errorUnreadable', sort: 'listener', needs: ['snapshot'] },
  C19: { name: 'errorAbandon', sort: 'listener', needs: ['abandon'] },
  C20: { name: 'errorAfterFinish', sort: 'listener', needs: [] },
  C21: { name: 'errorCredential', sort: 'listener', needs: [] },
  C22: { name: 'transportClose', sort: 'listener', needs: [] },
} as const satisfies Readonly<Record<string, Place>>;

export type PlaceId = keyof typeof PLACES;
export const PLACE_IDS = Object.keys(PLACES) as PlaceId[];

const WAITS: readonly Sort[] = ['manifestFile', 'blockFile', 'wait', 'credential'];
const CALLS: readonly Sort[] = ['opens', 'puts', 'finishes', 'abandons', 'afterFinish', 'listener'];
const THROWERS: readonly Sort[] = ['opens', 'puts', 'finishes', 'abandons', 'afterFinish'];

/** What happens, and the sorts of places it can be done at (the shape, section 5.1) */
export const ACTIONS = {
  close: [...WAITS, ...CALLS],
  connect: [...WAITS, ...CALLS],
  sendWaiting: [...WAITS, ...CALLS],
  drop: WAITS,
  nextReset: WAITS,
  welcomeAgain: WAITS,
  fileFails: ['manifestFile', 'blockFile'],
  fileUnreadable: ['manifestFile', 'blockFile'],
  manifestOfOther: ['manifestFile'],
  credentialFails: ['credential'],
  throws: THROWERS,
  closeThenThrows: THROWERS,
  connectThenThrows: THROWERS,
  givesNonValue: ['opens', 'finishes'],
  givesOtherSerial: ['finishes'],
} as const satisfies Readonly<Record<string, readonly Sort[]>>;

export type Action = keyof typeof ACTIONS;
export const ACTION_NAMES = Object.keys(ACTIONS) as Action[];

/** Whether an action can be done at a place */
export function can(action: Action, place: PlaceId): boolean {
  return (ACTIONS[action] as readonly Sort[]).includes(PLACES[place].sort);
}

/**
 * The errors an action that came tells, by the sort of its place (an unreadable file is counted
 * where it is told: see {@link run})
 */
function errorsOf(action: Action, place: PlaceId): number {
  const sort = PLACES[place].sort;
  switch (action) {
    case 'givesNonValue':
    case 'givesOtherSerial':
      return 1;
    case 'throws':
    case 'connectThenThrows':
      return sort === 'afterFinish' ? 0 : 1;
    case 'closeThenThrows':
      // Of a function after `finish`, told by the run: one of a connection over is not
      return sort === 'afterFinish' ? 0 : 1;
    default:
      return 0;
  }
}

/** Whether a run comes to a place at all, by what the setup has */
function needsMet(place: PlaceId, kind: Kind, form: Form): boolean {
  return (PLACES[place].needs as readonly Need[]).every((need) => {
    switch (need) {
      case 'snapshot':
        return kind !== 'resetNone';
      case 'product':
        return form !== 'none';
      case 'abandon':
        return form === 'memory';
      case 'readOnly':
        // The sequencer of the test never changes the read-only
        return false;
      default:
        return true;
    }
  });
}

// === The snapshots ===

const MANIFEST = 'manifest';

/** A file that cannot be read: a copy of it whose part compressed with zstd is broken (its frame no longer begins as one) */
function unreadableOf(file: Uint8Array): Uint8Array {
  const copy = file.slice();
  const part = listFileParts(copy).find((p) => p.method === 'zstd');
  if (!part) throw new Error('the file has no part compressed with zstd');
  copy.fill(0, part.stored.byteOffset, part.stored.byteOffset + 4);
  return copy;
}

/** The compressor the files are written with: zstd, as the store of blocks keeps them */
async function compressor(): Promise<Compressor> {
  const zstd = await Zstd.load();
  return { compress: (raw) => zstd.compress(raw), decompress: (stored) => zstd.decompress(stored) };
}

interface Fixture {
  readonly reference: SnapshotReference;
  readonly manifest: Uint8Array;
  /** A manifest of another snapshot, under the same name */
  readonly otherManifest: Uint8Array;
  readonly names: readonly string[];
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly given: ReadonlyMap<string, readonly Cache[]>;
  readonly caches: ReadonlyMap<string, readonly Cache[]>;
  /** The batch the sequencer sends while the document opens, after the snapshot */
  readonly batch: SequencedBatch;
  /** The digest of the document once the batch is applied */
  readonly digest: string;
}

function snapshotColumns(schema: Schema, kind: string): Record<string, ColumnType> {
  const out: Record<string, ColumnType> = {
    $elementDetails: 'value',
    $otherFields: 'value',
  };
  for (const [name, c] of Object.entries(schema.kinds[kind]?.columns ?? {})) {
    out[name] = c.type;
    if (c.others !== undefined) out[c.others] = 'value';
  }
  return out;
}

const cache = (name: string, ...bytes: number[]): Cache => ({
  part: 1,
  name,
  content: new Uint8Array(bytes),
});

function cachesOf(form: 'store' | 'file' | 'both', k: number) {
  switch (form) {
    case 'store':
      return { inFile: [], given: [cache('store', k, 1)], all: [cache('store', k, 1)] };
    case 'file':
      return { inFile: [cache('file', k, 2)], given: [], all: [cache('file', k, 2)] };
    case 'both':
      return {
        inFile: [cache('file', k, 3), cache('shared', k, 4)],
        given: [cache('shared', k, 5), cache('store', k, 6)],
        all: [cache('file', k, 3), cache('shared', k, 5), cache('store', k, 6)],
      };
  }
}

/** The batch after a serial: a layer of another writer */
function batchAfter(serial: number): SequencedBatch {
  return {
    serial: serial + 1,
    writer: B,
    batchNumber: 1,
    seen: serial,
    purpose: 'edit',
    operations: [
      {
        type: 'create',
        id: rid(B, 1),
        kind: 'layer',
        place: { parent: null, key: 'W' },
        fields: { name: 'Layer 2' },
      },
    ],
  } as unknown as SequencedBatch;
}

/**
 * A snapshot of the document with two figures in each of `count` blocks (null: none), the last
 * `shared` of them blocks of imports whose rows it shares
 */
async function fixture(count: number | null, shared = 0): Promise<Fixture> {
  const ctx = { schema: DRAWING };
  const zstd = await compressor();
  const state = new MemoryRulesState();
  const names: string[] = [];
  const files = new Map<string, Uint8Array>();
  const given = new Map<string, readonly Cache[]>();
  const caches = new Map<string, readonly Cache[]>();
  let manifest: Uint8Array = new Uint8Array();
  let otherManifest: Uint8Array = new Uint8Array();
  let reference: SnapshotReference = { name: MANIFEST, serial: 0, summaryDigest: '' };
  if (count !== null) {
    applyBatch(
      state,
      {
        serial: 1,
        writer: S,
        batchNumber: 1,
        seen: 0,
        purpose: 'setup',
        operations: [
          { type: 'create', id: SETTINGS, kind: 'settings', fields: { background: 'white' } },
          {
            type: 'create',
            id: L1,
            kind: 'layer',
            place: { parent: null, key: 'V' },
            fields: { name: 'Layer 1' },
          },
        ],
      },
      ctx,
    );
    const figures = Array.from({ length: (count - shared) * 2 }, (_, i) => rid(A, i + 1));
    if (figures.length > 0) {
      applyBatch(
        state,
        {
          serial: 2,
          writer: A,
          batchNumber: 1,
          seen: 1,
          purpose: 'edit',
          operations: figures.map((id, i) =>
            figure(id, L1, `V000${i}1`, { geometry: square(i * 20), 's.color': `c${i}` }),
          ),
        },
        ctx,
      );
    }
    const forms = count === 1 ? (['both'] as const) : (['store', 'file', 'both'] as const);
    const entries: Awaited<ReturnType<typeof manifestEntryOf>>[] = [];
    const attaches: AttachOperation[] = [];
    const imports = new Map<string, BlockRows>();
    for (let k = count - shared; k < count; k++) {
      const records = [0, 1].map((i) => ({ geometry: square(k * 40 + i), 'p.n': k * 2 + i }));
      const [made] = writeImportBlocks(DRAWING, 'figure', records);
      if (!made) throw new Error('no block');
      const { name, block } = made;
      const form = cachesOf(forms[k] as 'store' | 'file' | 'both', k);
      names.push(name);
      files.set(name, packBlock(block, { compressor: zstd, caches: form.inFile }));
      given.set(name, form.given);
      caches.set(name, form.all);
      imports.set(name, { count: 2, getRow: (i) => records[i] as Record<string, Value> });
      attaches.push({
        type: 'attach',
        block: name,
        kind: 'figure',
        writer: A,
        first: 100 + k * 2,
        count: 2,
        parent: L1,
        key: `W${k}V`,
      });
    }
    if (shared > 0) {
      applyBatch(
        state,
        { serial: 3, writer: A, batchNumber: 2, seen: 2, purpose: 'import', operations: attaches },
        { ...ctx, blocks: { getRows: (name: string) => imports.get(name) } },
      );
    }
    for (let k = 0; k < count - shared; k++) {
      const rows = figures
        .slice(k * 2, k * 2 + 2)
        .map((id) => snapshotRow(DRAWING, state.getRecord(id) as DocumentRecord));
      const block = writeBlock({
        parent: L1,
        stem: '',
        columns: snapshotColumns(DRAWING, 'figure'),
        rows,
      });
      const entry = await manifestEntryOf(block);
      const form = cachesOf(forms[k] as 'store' | 'file' | 'both', k);
      names.push(entry.digest);
      files.set(entry.digest, packBlock(block, { compressor: zstd, caches: form.inFile }));
      given.set(entry.digest, form.given);
      caches.set(entry.digest, form.all);
      entries.push(entry);
    }
    const write = (summaryDigest: string) =>
      packFile(
        writeManifest({
          coordinateSystem: { system: 'plane' },
          partition: { type: 'order' },
          blocks: entries,
          extra: {
            serial: state.serial,
            inlineRecords: [
              recordSummary(state, SETTINGS),
              recordSummary(state, L1),
            ] as unknown as Value,
            inlineBulkRecords: [],
            blockStates: summarize(state).blocks as unknown as Value,
            ...(shared > 0 && {
              sharedRows: attaches.map((a) => ({
                attach: attachName(a),
                rows: [[0, 2]],
                created: [3, A, 2],
              })),
            }),
            blockKinds: entries.map(() => 'figure'),
            summaryDigests: entries.map((_, k) => `block-${k}`),
            summaryDigest,
          },
        }),
        { partEnds: [], compressor: zstd },
      );
    const summaryDigest = `snapshot-${count}-${shared}`;
    manifest = write(summaryDigest);
    otherManifest = write(`other-${count}`);
    reference = { name: MANIFEST, serial: state.serial, summaryDigest };
  }
  const batch = batchAfter(state.serial);
  applyBatch(state, batch, ctx);
  return {
    reference,
    manifest,
    otherManifest,
    names,
    files,
    given,
    caches,
    batch,
    digest: summaryDigest(summarize(state)),
  };
}

function sameCaches(a: readonly Cache[], b: readonly Cache[]): boolean {
  return (
    a.length === b.length &&
    a.every((x, i) => {
      const y = b[i] as Cache;
      return (
        x.part === y.part &&
        x.name === y.name &&
        x.content.length === y.content.length &&
        x.content.every((v, j) => v === y.content[j])
      );
    })
  );
}

// === A run ===

export interface Setup {
  readonly kind: Kind;
  readonly form: Form;
  readonly blocks: Blocks;
  readonly store: StoreWay;
}

/** An action armed at a position of a run (its index among the positions of the run) */
export interface Arm {
  readonly at: number;
  readonly action: Action;
  readonly place: PlaceId;
}

/** What a run did */
export interface Outcome {
  readonly wrong: string[];
  /** The place of each position it came to (null: a microtask of no place) */
  readonly trace: readonly (PlaceId | null)[];
  /** The arms that came, with the index of their position */
  readonly came: readonly Arm[];
  /** The arms whose position it came to, where they cannot be done */
  readonly cannot: readonly Arm[];
}

/** What the product saw of one opening */
interface Opened {
  readonly snapshot: Snapshot | null;
  readonly before: RulesState;
  ended: 'finish' | 'putBlock' | 'abandon' | 'notOpened' | null;
  /** Whether `openDocument` gave an opening */
  given: boolean;
  finished: RulesState | null;
  readonly put: Set<string>;
  abandons: number;
  abandonsAtError: number | null;
}

/** An error the test throws, with why */
class Thrown extends Error {
  readonly why: 'product' | 'unreadable' | 'abandon' | 'afterFinish';

  constructor(why: Thrown['why']) {
    super(`thrown in the test (${why})`);
    this.why = why;
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** The most microtasks the test counts in a wait */
const PROBE_STEPS = 64;

/** Runs a setup with the arms (in the order of their positions) */
export async function run(setup: Setup, fx: Fixture, arms: readonly Arm[] = []): Promise<Outcome> {
  const { kind, form, blocks, store } = setup;
  const count = kind === 'resetNone' || blocks === 'none' ? 0 : blocks === 'one' ? 1 : 3;
  const reference = kind === 'resetNone' ? null : fx.reference;
  const wrong: string[] = [];
  const trace: (PlaceId | null)[] = [];
  /** What the test saw happen, in order: the places, and the reads, opens and sends */
  const events: string[] = [];
  const came: Arm[] = [];
  const cannot: Arm[] = [];
  const timers: { readonly task: () => void; readonly retry: 'manifest' | 'blocks' | null }[] = [];
  /** The credentials asked: one of a connection that ended meanwhile is left, its failure too */
  const credentials: {
    readonly resolve: (c: string) => void;
    readonly reject: (e: unknown) => void;
    left: boolean;
  }[] = [];
  /** The failures of the credential told */
  let credentialWanted = 0;
  const errors: [unknown, ErrorSource][] = [];
  /** Why each error was told, by the listener of the errors */
  const reasons: Thrown['why'][] = [];
  /**
   * The errors of a function after `finish` that are told: those thrown while the transport that
   * told the document to open is still the one (its connection is not over)
   */
  let afterFinishWanted = 0;
  const openings: Opened[] = [];
  /**
   * The openings an action that leaves did not abandon at once, as a listener connected in its
   * call: each is abandoned before the next transport opens
   */
  const leftByConnect: Opened[] = [];
  let armed = 0;
  let hellos = 0;
  let resets = 0;
  /** Why the next error is told (the place of the listener of the errors) */
  let why: Thrown['why'] = 'product';
  /**
   * The errors of an unreadable file: told for one that came first (the opening lives then, and
   * the file is told in its take), and for one after another action, as many as were told in its
   * take (once at most: the action before may have left the opening)
   */
  let unreadableWanted = 0;
  /** Whether a failure of the store is followed by the gate's wait to read again */
  let rejecting: 'manifest' | 'blocks' | null = null;
  /** Whether the replica opens from the state `finish` gave (from it until the next place) */
  let inReset = false;

  const replica = new Replica({ schema: DRAWING, writer: A });

  /** Comes to a position: the action armed there, when it came */
  const position = (place: PlaceId | null): Action | null => {
    const index = trace.length;
    trace.push(place);
    if (place !== null) {
      events.push(place);
      inReset = false;
    }
    const arm = arms[armed];
    if (!arm || arm.at !== index) return null;
    armed++;
    if (place !== null && place !== arm.place) {
      wrong.push(`position ${index} is ${place}, not ${arm.place} as before`);
    }
    if (!can(arm.action, arm.place)) {
      cannot.push(arm);
      return null;
    }
    came.push(arm);
    return arm.action;
  };

  // The transport, and the sequencer at its other end
  let listener: TransportListener | null = null;
  /** The transport the last welcome or reset came on */
  let openedOn: TransportListener | null = null;
  const welcome = (): Message => ({
    type: 'welcome',
    protocol: 'tsuzuri/1.0',
    serial: fx.batch.serial,
    snapshot: (kind === 'welcome' ? fx.reference : null) as unknown as Value,
    capabilities: [],
    limits: {},
    durable: true,
    readOnly: false,
  });
  const resetMessage = (): Message => ({ type: 'reset', snapshot: reference as unknown as Value });
  const batches = (): Message => ({ type: 'batches', batches: [fx.batch] as unknown as Value });
  /** Gives the connection a message on the transport of now, and counts the microtasks after */
  const deliver = (l: TransportListener, m: Message): boolean => {
    if (listener !== l) return false;
    if (m.type === 'welcome' || m.type === 'reset') openedOn = l;
    // Its messages name no writer by a number
    l.onMessage(m, 0, []);
    probe(false);
    return true;
  };
  const transport: Transport = {
    open: (l) => {
      events.push('open');
      // A document left as the connection opens again is abandoned by then
      if (form === 'memory' && openings.some((o) => o.given && o.ended === null)) {
        wrong.push('a transport opened before the opening was abandoned');
      }
      if (leftByConnect.some((o) => o.ended === null)) {
        wrong.push('a transport opened before an opening left by a connect was abandoned');
      }
      leftByConnect.length = 0;
      listener = l;
      queueMicrotask(() => {
        if (listener === l) l.onOpen();
      });
    },
    send: (m) => {
      events.push('send');
      if (m.type !== 'hello') return;
      hellos++;
      const l = listener;
      queueMicrotask(() => {
        if (!l || !deliver(l, welcome())) return;
        if (kind !== 'welcome') {
          const before = resets;
          if (!deliver(l, resetMessage())) return;
          // A reset that names no snapshot opens as it is told (nothing came before)
          if (kind === 'resetNone' && came.length === 0 && resets === before) {
            wrong.push('the replica did not open as the reset was told');
          }
        }
        deliver(l, batches());
      });
    },
    close: () => {
      inCall('C22');
      const l = listener;
      listener = null;
      l?.onClose(1000, '');
    },
  };
  const drop = () => {
    const l = listener;
    listener = null;
    l?.onClose(1006, '');
  };

  /** Does what leaves an opening, and sees that what was open is abandoned at once */
  const leaving = (f: () => void) => {
    const open = form === 'memory' ? openings.filter((o) => o.given && o.ended === null) : [];
    const before = came.length;
    f();
    const living = open.filter((o) => o.ended === null);
    if (living.length === 0) return;
    // One connected in the call is abandoned as the connect tells: before the next transport opens
    if (
      came.slice(before).some((a) => a.action === 'connect' || a.action === 'connectThenThrows')
    ) {
      leftByConnect.push(...living);
      return;
    }
    wrong.push('an opening was not abandoned at once');
  };
  /** Does an action that comes in a task of its own */
  const outside = (action: Action) => {
    const l = listener;
    switch (action) {
      case 'close':
        leaving(() => connection.close());
        return;
      case 'connect':
        connection.connect();
        return;
      case 'sendWaiting':
        connection.sendWaiting();
        return;
      case 'drop':
        if (l) leaving(drop);
        return;
      // The sequencer sends the batch after the snapshot again after a reset and a welcome
      case 'nextReset':
        if (l) leaving(() => deliver(l, resetMessage()));
        if (l) deliver(l, batches());
        return;
      case 'welcomeAgain':
        // A welcome opens the document again only for a replica that holds nothing
        if (l && kind === 'welcome') leaving(() => deliver(l, welcome()));
        else if (l) deliver(l, welcome());
        if (l) deliver(l, batches());
        return;
      default:
        wrong.push(`${action} cannot come outside a call`);
    }
  };
  /**
   * Does an action in a call at a place: what the caller does then (throws, or gives another
   * value). A close in a function of the product leaves the opening at once; one in a listener
   * may come as the connection already leaves it (the abandon follows the listeners then)
   */
  const inside = (
    action: Action | null,
    place: PlaceId,
  ): 'throw' | 'givesNonValue' | 'givesOtherSerial' | null => {
    const close = () =>
      PLACES[place].sort === 'listener' ? connection.close() : leaving(() => connection.close());
    switch (action) {
      case null:
        return null;
      case 'close':
        close();
        return null;
      case 'connect':
        connection.connect();
        return null;
      case 'sendWaiting':
        connection.sendWaiting();
        return null;
      case 'closeThenThrows':
        close();
        return 'throw';
      case 'connectThenThrows':
        connection.connect();
        return 'throw';
      case 'throws':
        return 'throw';
      case 'givesNonValue':
      case 'givesOtherSerial':
        return action;
      default:
        wrong.push(`${action} cannot come in a call`);
        return null;
    }
  };
  /** Comes to a place in a call: what the caller does then */
  const inCall = (place: PlaceId) => inside(position(place), place);

  /**
   * Counts the microtasks after something was given to the connection, until it does the next
   * thing: those before `openDocument` (once the manifest came) are W3, those before `finish`
   * (the reset of the replica, when the product gives no opening) are W7
   */
  function probe(afterManifest: boolean): void {
    const start = events.length;
    const mine: number[] = [];
    let steps = 0;
    const step = () => {
      if (events.length > start) {
        const next = events[start];
        const place: PlaceId | null =
          next === 'C4' || next === 'C6' ? 'W7' : afterManifest ? 'W3' : null;
        for (const i of mine) trace[i] = place;
        return;
      }
      if (steps++ >= PROBE_STEPS) return;
      mine.push(trace.length);
      const action = position(null);
      if (action) outside(action);
      queueMicrotask(step);
    };
    queueMicrotask(step);
  }

  // The store of blocks
  const blockOrder = (names: readonly string[]): string[] => {
    const order = [...fx.names].reverse().filter((name) => names.includes(name));
    if (blocks === 'twice' && order.length > 1) order.splice(1, 0, order[1] as string);
    if (blocks === 'unnamed') order.splice(2, 0, 'unnamed');
    return order;
  };
  const blockStore: BlockStore = {
    getRows: () => undefined,
    readFiles: async (names, take) => {
      events.push('readFiles');
      const manifest = names.length === 1 && names[0] === MANIFEST;
      const order = manifest ? [MANIFEST] : blockOrder(names);
      const given = new Set<string>();
      let failed = false;
      const fail = () => {
        rejecting = manifest ? 'manifest' : 'blocks';
        throw new Error('the store failed');
      };
      for (let i = 0; i < order.length; i++) {
        const name = order[i] as string;
        const action = position(manifest ? 'W1' : i === 0 ? 'W4' : 'W5');
        /** Whether the action is the first that came in the run */
        const first = action !== null && came.length === 1;
        let content = manifest
          ? fx.manifest
          : (fx.files.get(name) ?? (fx.files.get(fx.names[0] as string) as Uint8Array));
        if (action === 'fileFails') {
          if (store === 'tellsAtOnce') fail();
          failed = true;
          continue;
        }
        if (action === 'fileUnreadable' || action === 'manifestOfOther') why = 'unreadable';
        if (action === 'fileUnreadable') content = unreadableOf(content);
        else if (action === 'manifestOfOther') content = fx.otherManifest;
        else if (action) outside(action);
        const unreadable = action === 'fileUnreadable' || action === 'manifestOfOther';
        const open = form === 'memory' ? openings.filter((o) => o.given && o.ended === null) : [];
        const before = errors.length;
        /** The actions that came before the file is read: one in the wait of the read may leave */
        const cameBefore = came.length;
        /** Whether an action in the wait of the read may have left the opening */
        const leftInWait = () => came.slice(cameBefore).some((a) => a.action !== 'sendWaiting');
        let threw = false;
        try {
          const taken = take(name, content, manifest ? [] : (fx.given.get(name) ?? []));
          probe(manifest);
          await taken;
          // What cannot be read is told in the take, once the file is read, and leaves the opening
          // there; an action in the wait of the read that left the opening tells nothing
          const told = reasons.slice(before).filter((r) => r === 'unreadable').length;
          if (unreadable && !given.has(name) && (manifest || fx.names.includes(name))) {
            if (told > 1) wrong.push('an unreadable file told more than once');
            if (!first || leftInWait()) unreadableWanted += Math.min(told, 1);
            else {
              unreadableWanted++;
              if (told !== 1) wrong.push('an unreadable file was not told in its take');
            }
            if (told > 0 && open.some((o) => o.ended === null)) {
              wrong.push('an unreadable file did not abandon the opening at once');
            }
          }
        } catch {
          threw = true;
        }
        given.add(name);
        if (threw) {
          wrong.push('the take of a file threw');
          if (store === 'tellsAtOnce') fail();
          failed = true;
        }
        await Promise.resolve();
      }
      if (failed && store === 'tellsAfterRest') fail();
    },
  };

  // The product
  const status = (what: string) => {
    if (connection.status === 'closed' || connection.status === 'offline') {
      wrong.push(`${what} called while the connection is ${connection.status}`);
    }
  };
  const productError = (o: Opened) => {
    o.abandonsAtError = o.abandons;
    why = 'product';
    const before = errors.length;
    queueMicrotask(() => {
      if (errors.length === before) wrong.push('an error of the product was not told at once');
    });
  };
  const openDocument = (snapshot: Snapshot | null): DocumentOpening => {
    status('openDocument');
    const last = openings.at(-1);
    if (last && replica.confirmed !== (last.finished ?? last.before)) {
      wrong.push('the confirmed state is not what the opening before left');
    }
    if (form === 'memory' && openings.some((o) => o.given && o.ended === null)) {
      wrong.push('an opening began before the one before it ended');
    }
    const o: Opened = {
      snapshot,
      before: replica.confirmed,
      ended: null,
      given: false,
      finished: null,
      put: new Set(),
      abandons: 0,
      abandonsAtError: null,
    };
    openings.push(o);
    if (snapshot?.serial !== reference?.serial) wrong.push('openDocument got another snapshot');
    const does = inCall('C1');
    probe(false);
    if (does === 'throw' || does === 'givesNonValue') {
      o.ended = 'notOpened';
      productError(o);
      if (does === 'throw') throw new Thrown('product');
      return { finish: 'no' } as unknown as DocumentOpening;
    }
    const state = snapshot ? snapshotState(snapshot, DRAWING) : new MemoryRulesState();
    const called = (what: string) => {
      if (o.ended !== null) wrong.push(`${what} called after the opening ended (${o.ended})`);
    };
    /** Comes to a put of a block, then puts it */
    const puts = (what: string, name: string, caches: readonly Cache[], put: () => void) => {
      called(what);
      status(what);
      if (o.put.has(name)) wrong.push(`${what} called twice for one block`);
      if (!fx.names.includes(name)) wrong.push(`${what} called for a block not named`);
      if (!sameCaches(caches, fx.caches.get(name) ?? [])) {
        wrong.push(`${what} got other caches than those of the file`);
      }
      o.put.add(name);
      if (inCall('C2') === 'throw') {
        // A close in it abandoned it first
        o.ended ??= 'putBlock';
        productError(o);
        throw new Thrown('product');
      }
      put();
    };
    const opening: DocumentOpening = {
      putBlock: (block, rowBlocks, caches) =>
        puts('putBlock', block.entry.digest, caches, () =>
          putSnapshotBlock(state, DRAWING, block, rowBlocks),
        ),
      ...(snapshot && {
        putSharedBlock: (name, pages, caches) =>
          puts('putSharedBlock', name, caches, () =>
            putSharedBlock(state, DRAWING, snapshot, name, pages),
          ),
      }),
      finish: () => {
        called('finish');
        status('finish');
        o.ended = 'finish';
        if (o.put.size !== count) wrong.push('finish called before every block was put');
        else if (snapshot) checkSharedRows(state, snapshot);
        const does = inCall('C4');
        if (does !== null) productError(o);
        if (does === 'throw') throw new Thrown('product');
        if (does === 'givesOtherSerial') {
          const other = new MemoryRulesState();
          other.serial = state.serial + 1;
          return other;
        }
        if (does === 'givesNonValue') return null as unknown as RulesState;
        const shown = watched(state);
        o.finished = shown;
        inReset = true;
        // The replica opens from it with no wait between
        const before = resets;
        queueMicrotask(() => {
          if (replica.confirmed !== shown || resets === before) {
            wrong.push('the replica did not open from the state of finish at once');
          }
        });
        return shown;
      },
    };
    o.given = true;
    if (form === 'noAbandon') return opening;
    return {
      ...opening,
      abandon: () => {
        called('abandon');
        o.ended = 'abandon';
        o.abandons++;
        if (inCall('C5') === 'throw') {
          why = 'abandon';
          throw new Thrown('abandon');
        }
      },
    };
  };
  /**
   * The state `finish` gives. The replica opens from it calling none of its functions (no batch
   * of the writer waits), so it is not a place: that none is called then is seen here
   */
  const watched = (state: MemoryRulesState): RulesState =>
    new Proxy(state, {
      get: (target, key) => {
        const value = Reflect.get(target, key, target) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (inReset) wrong.push(`the state of finish was called as the replica opened`);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
      set: (target, key, value) => Reflect.set(target, key, value, target),
    });

  const presence = {
    connect: () => inCall('C9'),
    disconnect: () => inCall('C10'),
    receive: () => undefined,
    confirm: () => inCall('C8'),
    resend: () => undefined,
  } as unknown as Presence;
  const localBatches = new Proxy(
    {},
    {
      get: () => () => {
        wrong.push('the local store was called');
        return Promise.resolve();
      },
    },
  ) as LocalBatchStore;

  const connection = new Connection({
    replica,
    transport,
    document: 'document',
    getCredential: () =>
      new Promise<string>((resolve, reject) => {
        credentials.push({ resolve, reject, left: false });
      }),
    blocks: blockStore,
    presence,
    localBatches,
    setTimer: (task, ms) => {
      // The gate waits a power of two of seconds to read again after a failure of the store
      const retry = rejecting !== null && Number.isInteger(Math.log2(ms / 1000)) ? rejecting : null;
      if (retry) rejecting = null;
      timers.push({ task, retry });
    },
    ...(form !== 'none' && { openDocument }),
  });
  const STATUS_PLACES: Readonly<Record<string, PlaceId>> = {
    catchingUp: 'C12',
    connecting: 'C13',
    closed: 'C14',
    offline: 'C15',
    online: 'C16',
  };
  connection.subscribeStatus((s) => {
    if (s === 'closed' || s === 'offline') for (const c of credentials) c.left = true;
    inCall(STATUS_PLACES[s] as PlaceId);
  });
  connection.subscribeReadOnly(() => inCall('C11'));
  connection.onReceived(() => inCall('C7'));
  connection.onError((error, source) => {
    errors.push([error, source]);
    const reason = error instanceof Thrown ? error.why : why;
    reasons.push(reason);
    const place: PlaceId =
      source === 'credential'
        ? 'C21'
        : reason === 'unreadable'
          ? 'C18'
          : reason === 'abandon'
            ? 'C19'
            : reason === 'afterFinish'
              ? 'C20'
              : 'C17';
    inCall(place);
  });
  connection.onReset(() => {
    resets++;
    if (inCall('C6') === 'throw') {
      if (listener !== null && listener === openedOn) afterFinishWanted++;
      why = 'afterFinish';
      throw new Thrown('afterFinish');
    }
  });

  const abandons = () => openings.reduce((n, o) => n + o.abandons, 0);
  /** What the product had seen when it was closed once opened, or in the wait */
  const seen = () => ({ openings: openings.length, abandons: abandons() });
  const quiet: { at: { readonly openings: number; readonly abandons: number } | null } = {
    at: null,
  };

  /** Runs the waits until none is left: the credentials asked, then the timers */
  const drive = async () => {
    for (let i = 0; i < 200; i++) {
      await flush();
      const credential = credentials.shift();
      if (credential) {
        const action = position('W10');
        if (action === 'credentialFails') {
          if (!credential.left) credentialWanted++;
          credential.reject(new Error('the credential failed'));
        } else {
          if (action) outside(action);
          credential.resolve('token');
        }
        continue;
      }
      const timer = timers.shift();
      if (timer) {
        const place: PlaceId | null = timer.retry
          ? timer.retry === 'manifest'
            ? 'W2'
            : 'W6'
          : connection.status === 'offline'
            ? 'W9'
            : null;
        const action = place ? position(place) : null;
        const last = action !== null && came.at(-1) === arms.at(-1);
        if (action) outside(action);
        if (action === 'close' && place === 'W9' && last) quiet.at = seen();
        timer.task();
        continue;
      }
      if (connection.status === 'online') {
        const action = position('W8');
        if (action) {
          const last = came.at(-1) === arms.at(-1);
          outside(action);
          if (action === 'close' && last) quiet.at = seen();
          continue;
        }
      }
      return;
    }
    wrong.push('the connection did not settle');
  };
  connection.connect();
  await drive();
  // A close once opened, or in the wait to connect again, calls nothing of the product
  if (quiet.at && (openings.length !== quiet.at.openings || abandons() !== quiet.at.abandons)) {
    wrong.push('the product was called after a close once opened or in the wait');
  }
  // Opened again once closed (an action may close it again as it opens: each comes once)
  for (let i = 0; i <= arms.length && connection.status === 'closed'; i++) {
    connection.connect();
    await drive();
  }
  if (connection.status !== 'online') wrong.push(`ends ${connection.status}`);
  if (summaryDigest(summarize(replica.confirmed)) !== fx.digest) wrong.push('another document');
  const last = openings.at(-1);
  if (last && replica.confirmed !== (last.finished ?? last.before)) {
    wrong.push('the confirmed state is not what the last opening left');
  }
  if (form !== 'none' && openings.length === 0) wrong.push('openDocument not called');
  if (form === 'memory' && openings.some((o) => o.ended === null)) {
    wrong.push('an opening did not end');
  }
  if (leftByConnect.some((o) => o.ended === null)) {
    wrong.push('an opening left by a connect was not abandoned');
  }
  for (const o of openings) {
    if (o.abandonsAtError !== null && o.abandons > o.abandonsAtError) {
      wrong.push('abandon called after an error of the product');
    }
  }

  // The errors told: each action that came tells its own, and an unreadable file where it is read
  const wanted =
    came.reduce((n, a) => n + errorsOf(a.action, a.place), 0) +
    unreadableWanted +
    credentialWanted +
    afterFinishWanted;
  if (errors.length !== wanted) wrong.push(`${errors.length} errors told, not ${wanted}`);
  if (errors.filter(([, source]) => source === 'credential').length !== credentialWanted) {
    wrong.push('the errors of the credential are not those that came');
  }
  if (errors.some(([, source]) => source !== 'snapshot' && source !== 'credential')) {
    wrong.push('an error not of a snapshot');
  }
  const productErrors = came.filter(
    (a) =>
      ['opens', 'puts', 'finishes'].includes(PLACES[a.place].sort) &&
      !['close', 'connect', 'sendWaiting'].includes(a.action),
  );
  if (productErrors.length > 0) {
    if (hellos < 2) wrong.push('not connected again after an error of the product');
    const failedAt = openings.findIndex((o) => o.abandonsAtError !== null);
    if (failedAt < 0 || failedAt === openings.length - 1) {
      wrong.push('no new openDocument after an error of the product');
    }
  }
  if (arms.length === 0 && form !== 'none') {
    if (openings.length !== 1 || last?.ended !== 'finish') wrong.push('not opened once');
  }
  // A reset that names no snapshot waits for nothing before finish
  if (kind === 'resetNone' && trace.includes('W7')) wrong.push('a wait before finish, no snapshot');
  return { wrong, trace, came, cannot };
}

// === The combinations ===

/** A seeded random number (mulberry32) */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedOf(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** What the runs of a setup came to, by place: the combinations whose action came, and not */
export interface Counts {
  readonly came: Map<PlaceId, number>;
  readonly notCame: Map<PlaceId, number>;
  readonly reached: Set<PlaceId>;
  /** The actions that came, by place (`place action`) */
  readonly done: Set<string>;
  runs: number;
  /** The runs of each step (0: the run to compare with) */
  readonly steps: number[];
}

/**
 * The most steps of the combinations: past it, a combination not armed yet is left, and the test
 * fails rather than stop there
 */
const MOST_STEPS = 8;

const add = (m: Map<PlaceId, number>, p: PlaceId) => m.set(p, (m.get(p) ?? 0) + 1);

const nameOf = (s: Setup, arms: readonly Arm[]) =>
  `${s.kind} ${s.form} ${s.blocks} ${s.store}: ${arms
    .map((a) => `${a.action} at ${a.place} (${a.at})`)
    .join(', then ')}`;

/** Runs every combination of a setup: what broke a property, as sentences, by kind of run */
async function runSetup(setup: Setup, fx: Fixture, counts: Counts): Promise<string[]> {
  /** Each property broken, by the arms (without their positions): the runs, and one of them */
  const failed = new Map<string, { runs: number; first: string }>();
  const fail = (arms: readonly Arm[], what: string) => {
    const key = `${arms.map((a) => `${a.action} at ${a.place}`).join(', then ')}: ${what}`;
    const f = failed.get(key);
    if (f) f.runs++;
    else failed.set(key, { runs: 1, first: nameOf(setup, arms) });
  };
  /** The (place, action) armed last in a run, in any step */
  const armed = new Set<string>();
  let step = 0;
  const note = (arms: readonly Arm[], o: Outcome) => {
    counts.runs++;
    counts.steps[step] = (counts.steps[step] ?? 0) + 1;
    for (const p of o.trace) if (p) counts.reached.add(p);
    for (const a of o.came) counts.done.add(`${a.place} ${a.action}`);
    for (const w of o.wrong) fail(arms, w);
    const arm = arms.at(-1);
    if (!arm) return;
    armed.add(`${arm.place} ${arm.action}`);
    if (o.came.includes(arm)) add(counts.came, arm.place);
    else add(counts.notCame, arm.place);
  };
  // The run to compare with
  const base = await run(setup, fx);
  note([], base);
  // The first step: every position of the run to compare with, and every action
  step = 1;
  let leads: { readonly arms: readonly Arm[]; readonly trace: readonly (PlaceId | null)[] }[] = [];
  for (let at = 0; at < base.trace.length; at++) {
    const place = base.trace[at];
    if (!place) continue;
    for (const action of ACTION_NAMES) {
      const arm: Arm = { at, action, place };
      const o = await run(setup, fx, [arm]);
      note([arm], o);
      if (!o.came.includes(arm)) {
        // Not done: the run is the one to compare with
        if (o.trace.length !== base.trace.length)
          fail([arm], 'another run than the one to compare');
        continue;
      }
      leads.push({ arms: [arm], trace: o.trace });
    }
  }
  // The next steps: the positions after the last action that came in a run of the step before, to
  // the next opening, those runs leading. The second step arms every place there with every
  // action, each step after it the (place, action) not armed yet, until none is left
  const next = random(seedOf(nameOf(setup, [])));
  for (step = 2; leads.length > 0; step++) {
    const windows = new Map<PlaceId, { readonly lead: readonly Arm[]; readonly at: number }[]>();
    for (const { arms, trace } of leads) {
      const after = (arms.at(-1) as Arm).at;
      for (let at = after + 1; at < trace.length; at++) {
        const place = trace[at];
        if (place === 'W1') break;
        if (!place) continue;
        const list = windows.get(place) ?? [];
        list.push({ lead: arms, at });
        windows.set(place, list);
      }
    }
    const wanted = [...windows].flatMap(([place, list]) =>
      ACTION_NAMES.filter((action) => step === 2 || !armed.has(`${place} ${action}`)).map(
        (action) => ({ place, action, list }),
      ),
    );
    if (wanted.length === 0) break;
    if (step > MOST_STEPS) {
      fail([], `combinations not armed after ${MOST_STEPS} steps: ${wanted.length}`);
      break;
    }
    const led: typeof leads = [];
    for (const { place, action, list } of wanted) {
      const pick = list[Math.floor(next() * list.length)] as (typeof list)[number];
      const arm: Arm = { at: pick.at, action, place };
      const arms = [...pick.lead, arm];
      const o = await run(setup, fx, arms);
      note(arms, o);
      if (o.came.includes(arm)) led.push({ arms, trace: o.trace });
    }
    leads = led;
  }
  return [...failed].map(([key, f]) => `${key} (${f.runs} runs, as ${f.first})`);
}

/** Runs every combination of an opening kind and a form of the product, in a test file */
export function describeOpenings(kind: Kind, form: Form): void {
  describe(`a connection that opens from ${kind}, with the form ${form}`, () => {
    const fixtures = new Map<Kind | Blocks, Fixture>();
    beforeAll(async () => {
      fixtures.set('resetNone', await fixture(null));
      // zstd is loaded before the first run: the first read alone waits for it
      for (const [blocks, n] of [
        ['none', 0],
        ['one', 1],
        ['three', 3],
      ] as const) {
        fixtures.set(blocks, await fixture(n));
      }
      fixtures.set('shared', await fixture(3, 2));
      const one = fixtures.get('one') as Fixture;
      await readStoreBlock(one.files.get(one.names[0] as string) as Uint8Array);
    });
    const fixtureOf = (blocks: Blocks): Fixture => {
      if (kind === 'resetNone') return fixtures.get('resetNone') as Fixture;
      return (fixtures.get(blocks) ?? fixtures.get('three')) as Fixture;
    };
    const counts: Counts = {
      came: new Map(),
      notCame: new Map(),
      reached: new Set(),
      done: new Set(),
      runs: 0,
      steps: [],
    };

    for (const blocks of BLOCKS) {
      for (const store of STORE_WAYS) {
        it(`with the blocks ${blocks}, a store that ${store}: every property holds`, async () => {
          const failed = await runSetup({ kind, form, blocks, store }, fixtureOf(blocks), counts);
          expect(failed).toEqual([]);
        }, 600_000);
      }
    }

    it('comes to the places the setup has, and to no other', () => {
      const wrong = PLACE_IDS.filter((p) => counts.reached.has(p) !== needsMet(p, kind, form)).map(
        (p) => `${p} ${counts.reached.has(p) ? 'came' : 'did not come'}`,
      );
      const lines = PLACE_IDS.map(
        (p) =>
          `${p} ${PLACES[p].name}: came ${counts.came.get(p) ?? 0}, not ${counts.notCame.get(p) ?? 0}`,
      );
      console.log(
        `${kind} ${form}: ${counts.runs} runs (by step: ${counts.steps.join(', ')})\n${lines.join('\n')}`,
      );
      expect(wrong).toEqual([]);
    });

    it('does each action that can come at a place the setup has, in some run', () => {
      const missing = PLACE_IDS.filter((p) => needsMet(p, kind, form)).flatMap((p) =>
        ACTION_NAMES.filter((a) => can(a, p) && !counts.done.has(`${p} ${a}`)).map(
          (a) => `${a} at ${p}`,
        ),
      );
      expect(missing).toEqual([]);
    });
  });
}
