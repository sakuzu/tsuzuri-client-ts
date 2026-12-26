// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The summary of a state: every record, attach and last write as one value (the protocol,
 * section 8.11)
 *
 * Two replicas hold the same state exactly when their summaries are the same value, so the
 * test vectors compare summaries, and a replica compares the digest of its summary with the one
 * a snapshot carries to find two implementations of the rules that drifted apart. A snapshot of
 * a document is its summary too (a later version may write it in columns instead).
 */

import { encodeCanonicalValue, type Value, type ValueObject } from '@sakuzu/tabane';
import type { Place } from './batch.js';
import { TsuzuriError } from './errors.js';
import { type Extensions, NO_EXTENSIONS } from './extension.js';
import { extensionsOf, fieldSchemaOf, type Schema } from './schema.js';
import { sha256 } from './sha256.js';
import {
  namedKey,
  namedOfKey,
  type Revision,
  type Shape,
  type ShapeElement,
  shapeRoot,
  shapeValue,
  walk,
} from './shape.js';
import {
  type BlockState,
  type DocumentRecord,
  isLive,
  MemoryRulesState,
  orderedChildren,
  type RulesState,
} from './store.js';
import type { TextCharacter, TextTable } from './text.js';
import { compareUtf8, getOwn, setOwn, toHex } from './util.js';

/**
 * A revision as `[serial, writer, batchNumber]` (in a summary, and in the revisions of a row of a
 * block)
 */
export type RevisionTuple = readonly [serial: number, writer: string, batchNumber: number];

/** An element of a shape in a summary */
export interface ElementSummary {
  /** The id of the element */
  readonly id: string;
  /** The list it is in (null for the root) */
  readonly in: string | null;
  /** The numbers of a point, null where it has no value of an axis */
  readonly point?: readonly (number | null)[];
  /** Whether it was deleted (absent when not) */
  readonly deleted?: true;
  /** The write that added it (absent for an element of the whole write) */
  readonly created?: RevisionTuple;
  /** The last write of it after it was made (absent when none) */
  readonly revision?: RevisionTuple;
}

/** A shape field in a summary */
export interface ShapeSummary {
  /** Whether the root is a list or a single point */
  readonly root: 'list' | 'point';
  /** Every element below the root list (or the root point), a list before its elements */
  readonly elements: readonly ElementSummary[];
  /**
   * The revisions by names extensions add to the shape, each member of an extension holding them
   * by their names (the protocol, section 22; absent when it has none)
   */
  readonly [member: string]: unknown;
}

/** A character of a text in a summary */
export interface CharacterSummary {
  /** The id of the character */
  readonly id: string;
  /** The code point, as a string of one character */
  readonly text: string;
  /** Whether it was deleted (absent when not) */
  readonly deleted?: true;
  /** The write that added it (absent for a character of the whole write of the field) */
  readonly created?: RevisionTuple;
  /** The last write of it after it was made (absent when none) */
  readonly revision?: RevisionTuple;
}

/**
 * A text field that keeps the table of its characters in a summary (the protocol, section 8.11):
 * one written character by character since it was written whole
 */
export interface TextSummary {
  /** Every character in its order, tombstones included */
  readonly characters: readonly CharacterSummary[];
}

/** A record in a summary */
export interface RecordSummary {
  /** The id of the record */
  readonly id: string;
  /** Its kind */
  readonly kind: string;
  /** Where it is (absent for a kind that is not placed) */
  readonly place?: Place;
  /** Whether it was deleted (absent when not) */
  readonly deleted?: true;
  /** Whether it is live (derived: neither it nor a record it is under is deleted) */
  readonly live: boolean;
  /** Every field as readers see it */
  readonly fields: Readonly<Record<string, Value>>;
  /** The write that made it */
  readonly created: RevisionTuple;
  /** The write that replaced the document since (absent when none) */
  readonly base?: RevisionTuple;
  /** The last writes of what was written after it was made, by field name, `$place` or `$deleted` */
  readonly writes?: Readonly<Record<string, RevisionTuple>>;
  /** The name of the attach it is a row of */
  readonly block?: string;
  /** The fields that are shapes */
  readonly shapes?: Readonly<Record<string, ShapeSummary>>;
  /** The text fields that keep the table of their characters */
  readonly texts?: Readonly<Record<string, TextSummary>>;
}

/** An attach in a summary */
export interface BlockSummary {
  /** The name of the attach: the id of its first record */
  readonly name: string;
  /** The name of the block whose rows it adds */
  readonly block: string;
  /** The kind of its records */
  readonly kind: string;
  /** The writer of the ids of its records */
  readonly writer: string;
  /** The number of its first record */
  readonly first: number;
  /** The number of its records */
  readonly count: number;
  /** The row of the block the first of its rows is (absent for 0) */
  readonly row?: number;
  /** The parent of its records (null for the root) */
  readonly parent: string | null;
  /** The key its records follow */
  readonly key: string;
  /** Whether it is attached (false once detached) */
  readonly attached: boolean;
  /** The last attach or detach */
  readonly revision: RevisionTuple;
}

/** The summary of a state */
export interface Summary {
  /** The serial of the state */
  readonly serial: number;
  /** The records in the order of the UTF-8 bytes of their ids */
  readonly records: readonly RecordSummary[];
  /** The attaches in the order of the UTF-8 bytes of their names */
  readonly blocks: readonly BlockSummary[];
  /** The children of every parent in their order (derived), the root as `$root` */
  readonly order: Readonly<Record<string, readonly string[]>>;
}

function tuple(w: Revision): RevisionTuple {
  return [w.serial, w.writer, w.batchNumber];
}

function write(t: RevisionTuple): Revision {
  return { serial: t[0], writer: t[1], batchNumber: t[2] };
}

/** The summary of a shape */
export function shapeSummary(s: Shape): ShapeSummary {
  const elements: ElementSummary[] = [];
  for (const n of walk(s)) {
    if (n.id === null) continue;
    const node: {
      id: string;
      in: string | null;
      point?: (number | null)[];
      deleted?: true;
      created?: RevisionTuple;
      revision?: RevisionTuple;
    } = { id: n.id, in: n.parent?.id ?? null };
    if (n.point) node.point = [...n.point];
    if (n.deleted) node.deleted = true;
    if (n.created) node.created = tuple(n.created);
    if (n.revision) node.revision = tuple(n.revision);
    elements.push(node);
  }
  const root = s.root.point ? 'point' : 'list';
  if (!s.named || s.named.size === 0) return { root, elements };
  const out: Record<string, unknown> = { root, elements };
  const keys = [...s.named.keys()].sort(compareUtf8);
  for (const k of keys) {
    const { member, name } = namedOfKey(k);
    let names = getOwn(out, member) as Record<string, RevisionTuple> | undefined;
    if (!names) {
      names = {};
      setOwn(out, member, names);
    }
    setOwn(names, name, tuple(s.named.get(k) as Revision));
  }
  return out as unknown as ShapeSummary;
}

/** The summary of the table of a text */
export function textSummary(t: TextTable): TextSummary {
  const characters: CharacterSummary[] = [];
  for (const c of t.characters) {
    const out: {
      id: string;
      text: string;
      deleted?: true;
      created?: RevisionTuple;
      revision?: RevisionTuple;
    } = { id: c.id, text: c.text };
    if (c.deleted) out.deleted = true;
    if (c.created) out.created = tuple(c.created);
    if (c.revision) out.revision = tuple(c.revision);
    characters.push(out);
  }
  return { characters };
}

/** The table of a text a summary of it describes */
export function loadText(s: TextSummary): TextTable {
  if (!Array.isArray(s?.characters)) throw new TsuzuriError('invalidSummary', 'a bad text');
  const characters: TextCharacter[] = [];
  const index = new Map<string, TextCharacter>();
  for (const c of s.characters) {
    if (typeof c?.id !== 'string' || typeof c.text !== 'string' || index.has(c.id)) {
      throw new TsuzuriError('invalidSummary', 'a bad character');
    }
    const ch: TextCharacter = {
      id: c.id,
      text: c.text,
      deleted: c.deleted === true,
      created: c.created ? write(c.created) : null,
      revision: c.revision ? write(c.revision) : null,
    };
    characters.push(ch);
    index.set(ch.id, ch);
  }
  return { characters, index };
}

/** The entry of a record in the summary of a state */
export function recordSummary(state: RulesState, id: string): RecordSummary {
  const r = state.getRecord(id) as DocumentRecord;
  const fields: Record<string, Value> = {};
  const names = [...r.fields.keys(), ...r.shapes.keys()].sort(compareUtf8);
  for (const k of names) {
    const s = r.shapes.get(k);
    setOwn(fields, k, s ? shapeValue(s) : (r.fields.get(k) as Value));
  }
  const out: Record<string, unknown> = { id, kind: r.kind };
  if (r.place) out.place = { parent: r.place.parent, key: r.place.key };
  if (r.deleted) out.deleted = true;
  out.live = isLive(state, id);
  out.fields = fields;
  out.created = tuple(r.created);
  if (r.base) out.base = tuple(r.base);
  if (r.writes.size > 0) {
    const w: Record<string, RevisionTuple> = {};
    for (const k of [...r.writes.keys()].sort(compareUtf8))
      setOwn(w, k, tuple(r.writes.get(k) as Revision));
    out.writes = w;
  }
  if (r.block !== null) out.block = r.block;
  if (r.shapes.size > 0) {
    const sh: Record<string, ShapeSummary> = {};
    for (const k of [...r.shapes.keys()].sort(compareUtf8)) {
      setOwn(sh, k, shapeSummary(r.shapes.get(k) as Shape));
    }
    out.shapes = sh;
  }
  if (r.texts && r.texts.size > 0) {
    const tx: Record<string, TextSummary> = {};
    for (const k of [...r.texts.keys()].sort(compareUtf8)) {
      setOwn(tx, k, textSummary(r.texts.get(k) as TextTable));
    }
    out.texts = tx;
  }
  return out as unknown as RecordSummary;
}

/** The summary of a state */
export function summarize(state: RulesState): Summary {
  const ids = [...state.listRecordIds()].sort(compareUtf8);
  const records: RecordSummary[] = [];
  const parents = new Set<string | null>();
  for (const id of ids) {
    const r = recordSummary(state, id);
    if (r.place) parents.add(r.place.parent);
    records.push(r);
  }
  const blocks: BlockSummary[] = [];
  for (const name of [...state.listBlockNames()].sort(compareUtf8)) {
    const b = state.getBlock(name) as BlockState;
    blocks.push({
      name,
      block: b.block,
      kind: b.kind,
      writer: b.writer,
      first: b.first,
      count: b.count,
      ...(b.row > 0 && { row: b.row }),
      parent: b.parent,
      key: b.key,
      attached: b.attached,
      revision: tuple(b.revision),
    });
  }
  const order: Record<string, string[]> = {};
  const keys = [...parents].map((p) => p ?? '$root').sort(compareUtf8);
  for (const k of keys) setOwn(order, k, orderedChildren(state, k === '$root' ? null : k));
  return { serial: state.serial, records, blocks, order };
}

/** The digest of a summary: the SHA-256 of its canonical bytes, in hex */
export function summaryDigest(summary: Summary): string {
  return toHex(sha256(encodeCanonicalValue(summary as unknown as ValueObject)));
}

/** The members of the summary of a shape the protocol names */
const SHAPE_MEMBERS: ReadonlySet<string> = new Set(['root', 'elements']);

/**
 * The revisions by names of a shape in a summary (null when it has none): every other member than
 * those the protocol names is a member of an extension that holds them
 */
function loadNamed(s: ShapeSummary, extensions: Extensions): Map<string, Revision> | null {
  let named: Map<string, Revision> | null = null;
  for (const member of Object.keys(s)) {
    if (SHAPE_MEMBERS.has(member)) continue;
    const names = s[member];
    if (!extensions.shapeRevisions.has(member) || names === null || typeof names !== 'object') {
      throw new TsuzuriError('invalidSummary', `a member of a shape no extension adds: ${member}`);
    }
    for (const [name, t] of Object.entries(names as Record<string, RevisionTuple>)) {
      named ??= new Map();
      named.set(namedKey(member, name), write(t));
    }
  }
  return named;
}

/**
 * The shape a summary of a shape describes
 *
 * @param extensions - The extensions whose revisions by names the summary may hold
 */
export function loadShape(
  s: ShapeSummary,
  rest: ValueObject | null,
  key: string | null,
  extensions: Extensions = NO_EXTENSIONS,
): Shape {
  const index = new Map<string, ShapeElement>();
  const node = (n: ElementSummary, parent: ShapeElement): ShapeElement => ({
    id: n.id,
    point: n.point ? [...n.point] : null,
    children: n.point ? null : [],
    deleted: n.deleted === true,
    created: n.created ? write(n.created) : null,
    revision: n.revision ? write(n.revision) : null,
    parent,
  });
  let root: ShapeElement;
  if (s.root === 'point') {
    const first = s.elements[0];
    if (!first?.point || s.elements.length !== 1)
      throw new TsuzuriError('invalidSummary', 'a bad point shape');
    root = shapeRoot(first.point, first.id, index);
    root.deleted = first.deleted === true;
    root.created = first.created ? write(first.created) : null;
    root.revision = first.revision ? write(first.revision) : null;
  } else {
    root = shapeRoot(null, null, index);
    for (const n of s.elements) {
      const parent = n.in === null ? root : index.get(n.in);
      if (!parent?.children) throw new TsuzuriError('invalidSummary', `a bad element ${n.id}`);
      const c = node(n, parent);
      parent.children.push(c);
      index.set(n.id, c);
    }
  }
  return { rest, key, root, index, named: loadNamed(s, extensions) };
}

/** The state a summary describes (a snapshot, for instance), in memory */
export function loadSummary(summary: Summary, schema: Schema): MemoryRulesState {
  const store = new MemoryRulesState();
  store.serial = summary.serial;
  for (const rs of summary.records) {
    const r: DocumentRecord = {
      id: rs.id,
      kind: rs.kind,
      fields: new Map(),
      shapes: new Map(),
      place: rs.place ? { parent: rs.place.parent, key: rs.place.key } : null,
      deleted: rs.deleted === true,
      created: write(rs.created),
      base: rs.base ? write(rs.base) : null,
      writes: new Map(Object.entries(rs.writes ?? {}).map(([k, t]) => [k, write(t)])),
      block: rs.block ?? null,
    };
    for (const [k, v] of Object.entries(rs.fields)) {
      const sh = getOwn(rs.shapes, k);
      if (!sh) {
        r.fields.set(k, v);
        continue;
      }
      const key = fieldSchemaOf(schema, rs.kind, k).points ?? null;
      let rest: ValueObject | null = null;
      if (key !== null) {
        const others: Record<string, Value> = { ...(v as ValueObject) };
        delete others[key];
        rest = others;
      }
      r.shapes.set(k, loadShape(sh, rest, key, extensionsOf(schema)));
    }
    if (rs.texts) {
      const texts = new Map<string, TextTable>();
      for (const [k, t] of Object.entries(rs.texts)) texts.set(k, loadText(t));
      if (texts.size > 0) r.texts = texts;
    }
    store.putRecord(rs.id, r);
  }
  for (const b of summary.blocks) {
    store.putBlock(b.name, {
      name: b.name,
      block: b.block,
      kind: b.kind,
      writer: b.writer,
      first: b.first,
      count: b.count,
      row: b.row ?? 0,
      parent: b.parent,
      key: b.key,
      attached: b.attached,
      revision: write(b.revision),
    });
  }
  return store;
}
