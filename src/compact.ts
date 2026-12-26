// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The compact form, on a connection and in the log (the protocol, section 11.8)
 *
 * The readable form names the members of messages, batches, operations and conditions by their
 * names, and writes ids as text (`1AAAAAAAAAAAA-1A`): it is the form of the API, the tools and
 * JSON. The compact form names the members by small numbers and writes ids as numbers over a
 * table of writers:
 *
 * - every member the protocol names has a number ({@link MEMBER_NUMBERS}), written in place of
 *   its name in decimal, and so has every member an extension adds, by the number it gives. The
 *   members of the values a product gives (the fields of a record, a value, the members of a
 *   presence and their values, a credential, the body of a notice) are never renamed. A member of a
 *   number this implementation does not know is kept under its number
 * - a writer is its number in the table; a record id of the current form is `[w, n]` (the number
 *   of its writer and its number); an element id is `[w, b, i]` (the number of its writer, its
 *   batch and its index). Only the members that hold ids are written so: the `writer` of a batch
 *   and of `accepted`, and in the operations `id`, `parent`, `place.parent`, the `writer` of an
 *   attach, the `attach` of a detach, `condition.revision.writer`, `element`, `in`, `after`,
 *   `before`, `character` and `characters` of a text operation, the `ids` of a selection (of a
 *   `setMany`, a `deleteMany` and a `restoreMany`) and the names of the attaches of its `rows`
 *   (record ids), and the members of the operations of an extension that it says hold ids
 *   ({@link Extensions}). An opaque id, null and any value that is not an id of its member stay
 *   as they are
 * - the list of each attach of the rows of a selection, and its ids when each is a record id of
 *   the current form, are written as bytes of numbers of variable length when that is fewer
 *   canonical bytes; a reader reads the bytes and the lists
 *
 * Each form has one encoding: in the compact form a member named by a name that has a number, a
 * string that is an id of its member, a writer not in the table, and bytes of a selection that are
 * not those of a list are refused; in the readable form a member named by a number, an array in a
 * member of an id, and bytes in place of a list of a selection are refused.
 */

import { Bytes, type Value, type ValueObject } from '@sakuzu/tabane';
import { TsuzuriError } from './errors.js';
import { type Extensions, type IdKind, NO_EXTENSIONS } from './extension.js';
import { elementId, isWriterId, parseElementId, parseRecordId, recordId } from './ids.js';
import { setOwn } from './util.js';

function invalid(message: string): TsuzuriError {
  return new TsuzuriError('invalidCompactForm', message);
}

/**
 * The numbers of the members in the compact form (the protocol, section 11.8). The members
 * an operation writes most often have the numbers of one digit
 */
export const MEMBER_NUMBERS: Readonly<Record<string, number>> = Object.freeze({
  type: 0,
  id: 1,
  field: 2,
  value: 3,
  element: 4,
  at: 5,
  parent: 6,
  key: 7,
  place: 8,
  condition: 9,
  writer: 10,
  batchNumber: 11,
  seen: 12,
  purpose: 13,
  operations: 14,
  serial: 15,
  kind: 16,
  fields: 17,
  revision: 18,
  block: 20,
  first: 21,
  count: 22,
  in: 23,
  after: 24,
  snapshot: 26,
  time: 27,
  writers: 28,
  user: 29,
  verified: 30,
  route: 31,
  token: 32,
  decision: 33,
  batches: 34,
  protocol: 35,
  document: 36,
  adopt: 37,
  schema: 38,
  name: 39,
  version: 40,
  capabilities: 41,
  credential: 42,
  summaryDigest: 43,
  limits: 44,
  batchBytes: 45,
  recordBytes: 46,
  records: 47,
  durable: 48,
  readOnly: 49,
  retryable: 50,
  reason: 51,
  limit: 52,
  current: 53,
  skipped: 54,
  operation: 55,
  state: 56,
  drags: 57,
  body: 59,
  on: 60,
  previousWriters: 61,
  text: 64,
  before: 65,
  selection: 66,
  rows: 67,
  ids: 68,
  character: 79,
  characters: 80,
  acceptedAt: 81,
  retryAfter: 82,
  limitValue: 83,
  presenceBytes: 84,
  whole: 85,
  follows: 86,
  attach: 87,
  row: 88,
});

/**
 * The members whose values hold members the protocol names: an object, or an array of objects.
 * The members of every other value are the product's and are never renamed
 */
const STRUCTURES: readonly string[] = [
  'operations',
  'place',
  'condition',
  'revision',
  'selection',
  'batches',
  'user',
  'snapshot',
  'schema',
  'limits',
  'skipped',
  'follows',
];

/** The names of the compact form: those of the protocol and of some extensions */
interface Names {
  readonly numbers: ReadonlyMap<string, number>;
  readonly names: ReadonlyMap<number, string>;
  readonly structures: ReadonlySet<string>;
  /** The members of the operations that hold ids, by the type of the operation */
  readonly ids: ReadonlyMap<string, readonly (readonly [string, IdKind])[]>;
  /** The operations whose member `selection` is a selection */
  readonly selections: ReadonlySet<string>;
  /** The members of operations that hold lists of objects with a selection, by type */
  readonly selectionLists: ReadonlyMap<string, readonly string[]>;
}

const NAMES_OF = new WeakMap<Extensions, Names>();

/** The names of the compact form with what some extensions add */
function namesOf(extensions: Extensions): Names {
  let n = NAMES_OF.get(extensions);
  if (n) return n;
  const numbers = new Map<string, number>(Object.entries(MEMBER_NUMBERS));
  for (const [m, k] of extensions.memberNumbers) {
    if (numbers.has(m)) throw invalid(`an extension gives a number to ${m}, which has one`);
    numbers.set(m, k);
  }
  const ids = new Map<string, readonly (readonly [string, IdKind])[]>(Object.entries(ID_MEMBERS));
  const selections = new Set(SELECTIONS);
  const selectionLists = new Map<string, readonly string[]>();
  for (const [type, op] of extensions.operations) {
    if (ids.has(type)) throw invalid(`an extension adds the operation ${type}, which is there`);
    ids.set(type, op.ids ?? []);
    if (op.selection) selections.add(type);
    if (op.selectionLists && op.selectionLists.length > 0) {
      selectionLists.set(type, op.selectionLists);
    }
  }
  n = {
    numbers,
    names: new Map([...numbers].map(([k, v]) => [v, k])),
    structures: new Set([...STRUCTURES, ...extensions.structures]),
    ids,
    selections,
    selectionLists,
  };
  NAMES_OF.set(extensions, n);
  return n;
}

/** A number written as a member: decimal digits without a leading zero */
const NUMBER = /^(0|[1-9][0-9]{0,8})$/;

/** Whether a value is an object value (not an array, a date or a date-time) */
function isObject(v: Value | undefined): v is ValueObject {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Renames the members of an object, and of the structures it holds */
function renameMembers(v: Value, rename: (name: string) => string, names: Names): Value {
  if (Array.isArray(v)) return (v as readonly Value[]).map((x) => renameMembers(x, rename, names));
  if (!isObject(v)) return v;
  const out: Record<string, Value> = {};
  for (const k of Object.keys(v)) {
    const name = rename(k);
    const x = v[k];
    // A structure is named by its readable name, whichever form the key was in
    const readable = names.names.get(NUMBER.test(k) ? Number(k) : -1) ?? k;
    setOwn(out, name, names.structures.has(readable) ? renameMembers(x, rename, names) : x);
  }
  return out;
}

/** The members of a value of the readable form named by their numbers */
function compactNames(v: Value, names: Names): Value {
  const toNumber = (name: string): string => {
    if (NUMBER.test(name)) {
      throw invalid(`a member named by a number in the readable form: ${name}`);
    }
    const n = names.numbers.get(name);
    return n === undefined ? name : String(n);
  };
  return renameMembers(v, toNumber, names);
}

/** The members of a value of the compact form named by their names */
function readableNames(v: Value, names: Names): Value {
  const toName = (key: string): string => {
    if (!NUMBER.test(key)) {
      if (names.numbers.has(key)) {
        throw invalid(`a member named by its name in the compact form: ${key}`);
      }
      return key;
    }
    return names.names.get(Number(key)) ?? key;
  };
  return renameMembers(v, toName, names);
}

/** A table of writers: numbers from 0 in the order the writers were added */
export class WriterTable {
  readonly #ids: string[] = [];
  readonly #numbers = new Map<string, number>();

  /** The writers, in the order of their numbers */
  get ids(): readonly string[] {
    return this.#ids;
  }

  /** The number of a writer, added at the end when it is new (and to `added`) */
  assignNumber(writer: string, added?: string[]): number {
    let n = this.#numbers.get(writer);
    if (n === undefined) {
      n = this.#ids.length;
      this.#ids.push(writer);
      this.#numbers.set(writer, n);
      added?.push(writer);
    }
    return n;
  }

  /** The number of a writer when the table has it (undefined when not), not adding it */
  getNumber(writer: string): number | undefined {
    return this.#numbers.get(writer);
  }

  /** Adds writers at the end, as a message adds them */
  add(writers: readonly string[]): void {
    for (const w of writers) {
      if (!isWriterId(w) || this.#numbers.has(w)) throw invalid(`a bad writer to add: ${w}`);
      this.assignNumber(w);
    }
  }

  /** The writer of a number */
  getWriter(n: number): string {
    const w = this.#ids[n];
    if (w === undefined) throw invalid(`no writer ${n}`);
    return w;
  }
}

/** The members of the operations that hold ids, by the type of the operation */
const ID_MEMBERS: Readonly<Record<string, readonly (readonly [string, IdKind])[]>> = {
  create: [['id', 'record']],
  set: [['id', 'record']],
  place: [
    ['id', 'record'],
    ['parent', 'record'],
  ],
  delete: [['id', 'record']],
  restore: [['id', 'record']],
  max: [['id', 'record']],
  attach: [
    ['parent', 'record'],
    ['writer', 'writer'],
  ],
  detach: [['attach', 'record']],
  vertexMove: [
    ['id', 'record'],
    ['element', 'element'],
  ],
  vertexInsert: [
    ['id', 'record'],
    ['in', 'element'],
    ['after', 'element'],
    ['before', 'element'],
    ['element', 'element'],
  ],
  vertexDelete: [
    ['id', 'record'],
    ['element', 'element'],
  ],
  partInsert: [
    ['id', 'record'],
    ['in', 'element'],
    ['after', 'element'],
    ['before', 'element'],
    ['element', 'element'],
  ],
  partDelete: [
    ['id', 'record'],
    ['element', 'element'],
  ],
  vertexRestore: [
    ['id', 'record'],
    ['element', 'element'],
  ],
  partRestore: [
    ['id', 'record'],
    ['element', 'element'],
  ],
  setMany: [],
  deleteMany: [],
  restoreMany: [],
  textInsert: [
    ['id', 'record'],
    ['after', 'element'],
    ['before', 'element'],
    ['character', 'element'],
  ],
  textDelete: [['id', 'record']],
  textRestore: [['id', 'record']],
  replace: [],
  migrate: [],
};

/** The operations whose member `selection` names records by their ids (the protocol, section 7.6) */
const SELECTIONS: readonly string[] = ['setMany', 'deleteMany', 'restoreMany'];

function isNatural(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0);
}

function compactId(v: Value, kind: IdKind, table: WriterTable, added: string[]): Value {
  if (Array.isArray(v)) throw invalid('an array where the readable form has an id');
  if (typeof v !== 'string') {
    if (kind === 'writer' && typeof v === 'number') {
      throw invalid('a number where the readable form has a writer');
    }
    return v;
  }
  if (kind === 'writer') return isWriterId(v) ? table.assignNumber(v, added) : v;
  if (kind === 'record') {
    const p = parseRecordId(v);
    return p ? [table.assignNumber(p.writer, added), p.number] : v;
  }
  const e = parseElementId(v);
  return e ? [table.assignNumber(e.writer, added), e.batchNumber, e.index] : v;
}

function readableId(v: Value, kind: IdKind, table: WriterTable): Value {
  if (typeof v === 'string') {
    const isId =
      kind === 'writer'
        ? isWriterId(v)
        : kind === 'record'
          ? parseRecordId(v) !== null
          : parseElementId(v) !== null;
    if (isId) throw invalid(`an id as text in the compact form: ${v}`);
    return v;
  }
  if (kind === 'writer') return typeof v === 'number' ? table.getWriter(v) : v;
  if (!Array.isArray(v)) return v;
  const a = v as readonly Value[];
  if (kind === 'record' && a.length === 2 && a.every(isNatural)) {
    return recordId(table.getWriter(a[0] as number), a[1] as number);
  }
  if (kind === 'element' && a.length === 3 && a.every(isNatural)) {
    return elementId(table.getWriter(a[0] as number), a[1] as number, a[2] as number);
  }
  throw invalid('an array that is not an id of the compact form');
}

/*
 * The lists of a selection as bytes (the protocol, section 11.8): numbers of variable length,
 * each the unsigned LEB128 of its value (7 bits a byte, the lowest first, the high bit set on
 * every byte but the last, in its shortest form), a signed number d made unsigned by zigzag
 * (2d when d is 0 or more, -2d - 1 otherwise). A list is written so only when its bytes are fewer
 * canonical bytes than the list; a reader reads both
 *
 * - The list of an attach of `rows`: each item in order, with d its start less the end of the item
 *   before (0 before the first; a row ends at its number + 1, a run `[first, count]` at
 *   `first + count`): a row is `zigzag(d) * 2`, a run `zigzag(d) * 2 + 1` then its count
 * - `ids`, when each is a record id `[w, n]`: each id in order, `zigzag(w - w')` then
 *   `zigzag(n - n')`, with `w'` and `n'` those of the id before (0 and 0 before the first)
 *
 * The numbers are at most 2^53 - 1, and so are the values the protocol gives them, but a value
 * written may be up to 2^55: a number is kept as `m * 2^bits + r` (`r` below `2^bits`), `m` at
 * most 2^53 - 1, so that no step of it is out of the range of a double
 */

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/** The bytes of numbers of variable length, as they are written */
class VarintWriter {
  #bytes = new Uint8Array(64);
  #length = 0;

  /** The bytes written */
  get length(): number {
    return this.#length;
  }

  #push(b: number): void {
    if (this.#length === this.#bytes.length) {
      const grown = new Uint8Array(this.#bytes.length * 2);
      grown.set(this.#bytes);
      this.#bytes = grown;
    }
    this.#bytes[this.#length++] = b;
  }

  /** Writes `m * 2^bits + r` (`m` at most 2^53 - 1, `r` below `2^bits`, `bits` at most 2) */
  write(m: number, bits: number, r: number): void {
    const span = 2 ** (7 - bits);
    let low = ((m % span) << bits) | r;
    let rest = Math.floor(m / span);
    while (rest > 0) {
      this.#push(low | 0x80);
      low = rest % 128;
      rest = Math.floor(rest / 128);
    }
    this.#push(low);
  }

  /** Writes a signed number `d` (-2^53 to 2^53 - 1) by zigzag, with `flags` below it */
  writeSigned(d: number, flagBits: number, flags: number): void {
    // zigzag(d) * 2^flagBits + flags = m * 2^(flagBits + 1) + (sign * 2^flagBits + flags)
    if (d >= 0) this.write(d, flagBits + 1, flags);
    else this.write(-d - 1, flagBits + 1, (1 << flagBits) | flags);
  }

  /** The bytes written, as a value */
  bytes(): Bytes {
    return new Bytes(this.#bytes.subarray(0, this.#length));
  }
}

/** Numbers of variable length read from bytes */
class VarintReader {
  readonly #bytes: Uint8Array;
  #at = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  /** Whether every byte has been read */
  get done(): boolean {
    return this.#at >= this.#bytes.length;
  }

  /** The low bits of the number read last: `r` of {@link read}, the flags of {@link readSigned} */
  low = 0;

  /**
   * Reads `m * 2^bits + r`: `m`, and `r` as {@link low}
   *
   * @throws TsuzuriError (`invalidCompactForm`) when the bytes end inside it, it has more than
   *   10 bytes or is not in its shortest form, or `m` is over 2^53 - 1
   */
  read(bits: number): number {
    let b = this.#byte();
    this.low = b & ((1 << bits) - 1);
    let m = (b & 0x7f) >> bits;
    if (b < 0x80) return m;
    let scale = 2 ** (7 - bits);
    let length = 1;
    while (b & 0x80) {
      if (length === 10) throw invalid('a number of more than 10 bytes in a selection');
      b = this.#byte();
      length++;
      m += (b & 0x7f) * scale;
      scale *= 128;
      if (m > MAX_SAFE) throw invalid('a number over 2^53 - 1 in a selection');
    }
    if (b === 0) throw invalid('a number not in its shortest form in a selection');
    return m;
  }

  /** Reads a signed number by zigzag with `flagBits` of flags below it: `d`, and the flags as {@link low} */
  readSigned(flagBits: number): number {
    const m = this.read(flagBits + 1);
    const negative = this.low >> flagBits;
    this.low &= (1 << flagBits) - 1;
    return negative ? -m - 1 : m;
  }

  #byte(): number {
    const b = this.#bytes[this.#at++];
    if (b === undefined) throw invalid('bytes of a selection that end inside a number');
    return b;
  }
}

/** The canonical bytes of an integer of 0 or more (its kind, then the signed varint of Tabane) */
function integerSize(n: number): number {
  let size = 2;
  for (let rest = Math.floor(n / 64); rest > 0; rest = Math.floor(rest / 128)) size++;
  return size;
}

/** The bytes of an unsigned varint of Tabane */
function uvarintSize(n: number): number {
  let size = 1;
  for (let rest = Math.floor(n / 128); rest > 0; rest = Math.floor(rest / 128)) size++;
  return size;
}

/** The canonical bytes of an array, from the bytes of its items */
function arraySize(count: number, items: number): number {
  return 1 + uvarintSize(count) + items;
}

/** The canonical bytes of bytes of a length */
function bytesSize(length: number): number {
  return 1 + uvarintSize(length) + length;
}

/**
 * The bytes of the list of an attach of the rows of a selection, or the list as it is when it is
 * not a list of rows and runs of rows, or when the bytes are not fewer canonical bytes
 */
function compactRows(list: Value): Value {
  if (list instanceof Bytes) throw invalid('bytes as the rows of a selection of the readable form');
  if (!Array.isArray(list)) return list;
  const items = list as readonly Value[];
  const out = new VarintWriter();
  let listItems = 0;
  let end = 0;
  for (const x of items) {
    if (isNatural(x)) {
      out.writeSigned(x - end, 1, 0);
      end = x + 1;
      listItems += integerSize(x);
      continue;
    }
    if (!Array.isArray(x) || x.length !== 2) return list;
    const [first, count] = x as readonly Value[];
    if (!isNatural(first) || !isNatural(count) || count < 1 || first + count > MAX_SAFE) {
      return list;
    }
    out.writeSigned(first - end, 1, 1);
    out.write(count, 0, 0);
    end = first + count;
    listItems += 2 + integerSize(first) + integerSize(count);
  }
  return bytesSize(out.length) < arraySize(items.length, listItems) ? out.bytes() : list;
}

/**
 * The list of an attach of the rows of a selection read from its bytes; a list as it is
 *
 * @throws TsuzuriError (`invalidCompactForm`) when the bytes are not those of a list
 */
function readableRows(list: Value): Value {
  if (!(list instanceof Bytes)) return list;
  const reader = new VarintReader(list.toUint8Array());
  const out: Value[] = [];
  let end = 0;
  while (!reader.done) {
    const d = reader.readSigned(1);
    const run = reader.low;
    const start = end + d;
    if (start < 0) throw invalid('a row before 0 in a selection');
    if (start > MAX_SAFE) throw invalid('a row over 2^53 - 1 in a selection');
    if (run === 0) {
      out.push(start);
      end = start + 1;
      continue;
    }
    const count = reader.read(0);
    if (count === 0) throw invalid('a run of 0 rows in a selection');
    end = start + count;
    if (end > MAX_SAFE) throw invalid('a run of rows that ends over 2^53 - 1 in a selection');
    out.push([start, count]);
  }
  return out;
}

/**
 * The ids of a selection of the compact form (record ids `[w, n]`) as bytes, or as they are when
 * one is not a record id of the current form, or when the bytes are not fewer canonical bytes
 */
function idsBytes(ids: readonly Value[]): Value {
  const out = new VarintWriter();
  let listItems = 0;
  let w0 = 0;
  let n0 = 0;
  for (const id of ids) {
    if (!Array.isArray(id) || id.length !== 2) return ids;
    const [w, n] = id as readonly number[];
    out.writeSigned(w - w0, 0, 0);
    out.writeSigned(n - n0, 0, 0);
    w0 = w;
    n0 = n;
    listItems += 2 + integerSize(w) + integerSize(n);
  }
  return bytesSize(out.length) < arraySize(ids.length, listItems) ? out.bytes() : ids;
}

/**
 * The ids of a selection read from their bytes, as record ids `[w, n]` of the compact form; a
 * list as it is
 *
 * @throws TsuzuriError (`invalidCompactForm`) when the bytes are not those of ids
 */
function readableIdsBytes(ids: Value): Value {
  if (!(ids instanceof Bytes)) return ids;
  const reader = new VarintReader(ids.toUint8Array());
  const out: Value[] = [];
  let w = 0;
  let n = 0;
  while (!reader.done) {
    const dw = reader.readSigned(0);
    const dn = reader.readSigned(0);
    w += dw;
    n += dn;
    if (w < 0 || n < 0) throw invalid('a number before 0 in the ids of a selection');
    if (w > MAX_SAFE || n > MAX_SAFE)
      throw invalid('a number over 2^53 - 1 in the ids of a selection');
    out.push([w, n]);
  }
  return out;
}

/** The compact form of the lists of a selection of the readable form, its ids by `f` */
function compactSelection(selection: ValueObject, f: (v: Value, kind: IdKind) => Value): Value {
  const out: Record<string, Value> = { ...selection };
  const { rows, ids } = selection;
  if (Array.isArray(rows)) {
    out.rows = (rows as readonly Value[]).map((item) =>
      Array.isArray(item) && item.length === 2
        ? [
            f((item as readonly Value[])[0] as Value, 'record'),
            compactRows((item as readonly Value[])[1] as Value),
          ]
        : item,
    );
  }
  if (ids instanceof Bytes) throw invalid('bytes as the ids of a selection of the readable form');
  if (Array.isArray(ids))
    out.ids = idsBytes((ids as readonly Value[]).map((id) => f(id, 'record')));
  return out;
}

/** The readable form of the lists of a selection of the compact form, its ids by `f` */
function readableSelection(selection: ValueObject, f: (v: Value, kind: IdKind) => Value): Value {
  const out: Record<string, Value> = { ...selection };
  const { rows } = selection;
  if (Array.isArray(rows)) {
    out.rows = (rows as readonly Value[]).map((item) =>
      Array.isArray(item) && item.length === 2
        ? [
            f((item as readonly Value[])[0] as Value, 'record'),
            readableRows((item as readonly Value[])[1] as Value),
          ]
        : item,
    );
  }
  const ids = readableIdsBytes(selection.ids);
  if (Array.isArray(ids)) out.ids = (ids as readonly Value[]).map((id) => f(id, 'record'));
  return out;
}

/** Converts the ids of an operation of the readable names */
function convertOperation(
  op: Value,
  f: (v: Value, kind: IdKind) => Value,
  selectionOf: (selection: ValueObject, f: (v: Value, kind: IdKind) => Value) => Value,
  names: Names,
): Value {
  if (!isObject(op)) return op;
  const type = op.type;
  const idMembers = typeof type === 'string' ? names.ids.get(type) : undefined;
  if (typeof type !== 'string' || !idMembers) return op;
  const out: Record<string, Value> = { ...op };
  for (const [key, kind] of idMembers) {
    if (Object.hasOwn(op, key)) out[key] = f(op[key], kind);
  }
  const place = op.place;
  if (type === 'create' && isObject(place) && Object.hasOwn(place, 'parent')) {
    out.place = { ...place, parent: f(place.parent, 'record') };
  }
  const selection = op.selection;
  if (names.selections.has(type) && isObject(selection)) {
    out.selection = selectionOf(selection, f);
  }
  // The lists of objects with a selection an extension names: each selection written as one
  for (const member of names.selectionLists.get(type) ?? []) {
    const list = op[member];
    if (!Array.isArray(list)) continue;
    out[member] = (list as readonly Value[]).map((item) =>
      isObject(item) && isObject(item.selection)
        ? { ...item, selection: selectionOf(item.selection, f) }
        : item,
    );
  }
  // The characters of a text operation are ids of characters, as those of elements
  const characters = op.characters;
  if ((type === 'textDelete' || type === 'textRestore') && Array.isArray(characters)) {
    out.characters = (characters as readonly Value[]).map((c) => f(c, 'element'));
  }
  const condition = op.condition;
  if (isObject(condition) && Object.hasOwn(condition, 'revision')) {
    const revision = condition.revision;
    if (isObject(revision) && Object.hasOwn(revision, 'writer')) {
      out.condition = {
        ...condition,
        revision: { ...revision, writer: f(revision.writer, 'writer') },
      };
    }
  }
  return out;
}

function convertOperations(
  operations: Value,
  f: (v: Value, kind: IdKind) => Value,
  selectionOf: (selection: ValueObject, f: (v: Value, kind: IdKind) => Value) => Value,
  names: Names,
): Value {
  if (!Array.isArray(operations)) return operations;
  return (operations as readonly Value[]).map((op) => convertOperation(op, f, selectionOf, names));
}

/**
 * The compact form of operations of the readable form: their members named by numbers and their
 * ids written as numbers over a table. The writers new to the table are added to it and to
 * `added`
 *
 * @param extensions - The extensions whose operations and members the operations may hold
 * @throws TsuzuriError (`invalidCompactForm`) when the operations have no compact form
 */
export function compactOperations(
  operations: Value,
  table: WriterTable,
  added: string[] = [],
  extensions: Extensions = NO_EXTENSIONS,
): Value {
  const names = namesOf(extensions);
  const ids = convertOperations(
    operations,
    (v, k) => compactId(v, k, table, added),
    compactSelection,
    names,
  );
  return Array.isArray(ids) ? compactNames(ids, names) : ids;
}

/**
 * The readable form of operations of the compact form, over a table of writers
 *
 * @param extensions - The extensions whose operations and members the operations may hold
 * @throws TsuzuriError (`invalidCompactForm`) when the operations are not of the compact form
 */
export function readableOperations(
  operations: Value,
  table: WriterTable,
  extensions: Extensions = NO_EXTENSIONS,
): Value {
  if (!Array.isArray(operations)) return operations;
  const names = namesOf(extensions);
  return convertOperations(
    readableNames(operations, names),
    (v, k) => readableId(v, k, table),
    readableSelection,
    names,
  );
}

/** The operations of a batch made readable between two parts */
const OPERATIONS_OF_PART = 1024;

/**
 * {@link readableMessage} in parts: a task that takes them as long as it has time for them lets
 * the page go on between them. It gives way in the operations of the batches of a message
 *
 * @param extensions - The extensions whose operations and members the message may hold
 * @throws TsuzuriError (`invalidCompactForm`) when the message is not of the compact form
 */
export function* readableMessageInParts(
  message: ValueObject,
  table: WriterTable,
  extensions: Extensions = NO_EXTENSIONS,
): Generator<void, ValueObject, void> {
  const batchesKey = String(MEMBER_NUMBERS.batches);
  const operationsKey = String(MEMBER_NUMBERS.operations);
  const batches = message[batchesKey];
  if (!Array.isArray(batches)) return readableMessage(message, table, extensions);
  // The batches without their operations, which are made readable apart
  const operations: Value[] = [];
  const light = (batches as readonly Value[]).map((b) => {
    const ops = isObject(b) ? b[operationsKey] : undefined;
    operations.push(ops as Value);
    return Array.isArray(ops) ? { ...(b as ValueObject), [operationsKey]: [] } : b;
  });
  const out = readableMessage({ ...message, [batchesKey]: light }, table, extensions);
  const read = out.batches;
  if (!Array.isArray(read)) return out;
  for (let i = 0; i < read.length; i++) {
    const ops = operations[i];
    if (!Array.isArray(ops)) continue;
    const all: Value[] = [];
    for (let at = 0; at < ops.length; at += OPERATIONS_OF_PART) {
      const part = ops.slice(at, at + OPERATIONS_OF_PART);
      for (const op of readableOperations(part, table, extensions) as Value[]) all.push(op);
      yield;
    }
    (read[i] as Record<string, Value>).operations = all;
  }
  return out;
}

/** The members of a message that are batches, by the type of the message */
function convertIds(
  message: ValueObject,
  writer: (v: Value) => Value,
  operations: (v: Value) => Value,
): ValueObject {
  const out: Record<string, Value> = { ...message };
  const batch = (b: ValueObject): ValueObject => {
    const x: Record<string, Value> = { ...b };
    if (Object.hasOwn(b, 'writer')) x.writer = writer(b.writer);
    if (Object.hasOwn(b, 'operations')) x.operations = operations(b.operations);
    return x;
  };
  switch (message.type) {
    case 'batch':
      return batch(message);
    case 'accepted':
      if (Object.hasOwn(message, 'writer')) out.writer = writer(message.writer);
      return out;
    case 'batches':
      if (Array.isArray(message.batches)) {
        out.batches = (message.batches as readonly Value[]).map((b) =>
          isObject(b) ? batch(b) : b,
        );
      }
      return out;
    default:
      return out;
  }
}

/**
 * The compact form of a message of the readable form, as it goes on a connection: its members
 * named by numbers, and the ids of a batch (in `batch` and `batches`) and of `accepted` written as
 * numbers over the table of the sender. When the message names writers new to the table, it gets
 * the member `writers` that adds them
 *
 * @param extensions - The extensions whose operations and members the message may hold
 * @throws TsuzuriError (`invalidCompactForm`) when the message has no compact form
 */
export function compactMessage(
  message: ValueObject,
  table: WriterTable,
  extensions: Extensions = NO_EXTENSIONS,
): ValueObject {
  const names = namesOf(extensions);
  const added: string[] = [];
  const ids = convertIds(
    message,
    (w) => compactId(w, 'writer', table, added),
    (ops) =>
      convertOperations(ops, (v, k) => compactId(v, k, table, added), compactSelection, names),
  );
  const out: Record<string, Value> = { ...ids };
  delete out.writers;
  if (added.length > 0) out.writers = added;
  return compactNames(out, names) as ValueObject;
}

/**
 * The readable form of a message of the compact form, as it comes on a connection: the writers
 * it adds (`writers`) are added to the table of the sender first, then its members are named by
 * their names and its ids written as text. The readable form has no `writers`
 *
 * @param extensions - The extensions whose operations and members the message may hold
 * @throws TsuzuriError (`invalidCompactForm`) when the message is not of the compact form
 */
export function readableMessage(
  message: ValueObject,
  table: WriterTable,
  extensions: Extensions = NO_EXTENSIONS,
): ValueObject {
  const names = namesOf(extensions);
  const named = readableNames(message, names) as ValueObject;
  const writers = named.writers;
  if (writers !== undefined) {
    if (!Array.isArray(writers) || !writers.every((w) => typeof w === 'string')) {
      throw invalid('writers that are not a list of writers');
    }
    table.add(writers as string[]);
  }
  const out: Record<string, Value> = {
    ...convertIds(
      named,
      (w) => readableId(w, 'writer', table),
      (ops) => convertOperations(ops, (v, k) => readableId(v, k, table), readableSelection, names),
    ),
  };
  delete out.writers;
  return out;
}
