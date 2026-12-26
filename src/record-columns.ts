// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Records kept as columns of bytes, not as objects: what a replica keeps of many records apart
 * from a table that holds them (what a row does not hold of its record, the records a table no
 * longer shows, the values of records before a batch), in a few typed arrays whatever their
 * number
 *
 * - A record is found by its id through pages of numbers by writer (an id of the current form,
 *   section 4.1 of the protocol), and a map for the ids of another form: no string is kept per
 *   record of the current form
 * - What is kept of a record is a run of bytes in one buffer: its writes by numbers of a table of
 *   the strings it names, the values of its fields as their canonical bytes, and the elements of
 *   its shapes by runs of the same last write. A record is made anew when it is read: an object
 *   read does not change when the columns do
 * - A record is kept whole, as a reference to the row of a block it is what the block made of
 *   (nothing written of it since), as the side of a row (what a row of a table does not hold of
 *   it, the points of its shapes but those of the elements deleted left to the row), or as values
 *   of fields by name
 *
 * The bytes of the records rewritten or taken away are given back once they are more than half
 * of the buffer: the size is the bytes of the records kept, not of the times they were written.
 */

import {
  decodeCanonicalValue,
  encodeCanonicalValue,
  type Value,
  type ValueObject,
} from '@sakuzu/tabane';
import type { Place } from './batch.js';
import {
  base32,
  elementId,
  parseBase32From,
  parseElementId,
  parseRecordId,
  recordId,
} from './ids.js';
import type { Revision, Shape, ShapeElement } from './shape.js';
import type { DocumentRecord } from './store.js';
import type { TextCharacter, TextTable } from './text.js';

/** What a row of a table does not hold of a record, kept beside the row */
export interface RecordSide {
  /** The write that made the record */
  readonly created: Revision;
  /** The write that replaced the document since (null for none) */
  readonly base: Revision | null;
  /** The last writes of what was written since */
  readonly writes: ReadonlyMap<string, Revision>;
  /** The name of the attach it is a row of (null for none) */
  readonly block: string | null;
  /**
   * The shapes kept beside the row (elements, ids, tombstones): each whole, or null for a shape
   * whose live points the row holds, read with {@link RecordColumns.sideShape}
   */
  readonly shapes: ReadonlyMap<string, Shape | null> | null;
  /** The writer and batch of the ids of a shape written whole, when not the default */
  readonly elements: {
    /** The writer id */
    readonly writer: string;
    /** The number of the batch */
    readonly batchNumber: number;
  } | null;
  /** The fields a row cannot hold as they are, with their values */
  readonly values: ReadonlyMap<string, Value> | null;
  /** The fields a row holds though the record has none */
  readonly absent: ReadonlySet<string> | null;
}

/** A row of an attach: the name of the attach and the number of the row in it */
export interface RecordBlockRow {
  /** The name of the attach */
  readonly block: string;
  /** The number of the row in the attach */
  readonly row: number;
}

/** How a record is kept */
export type RecordColumnsForm = 'record' | 'none' | 'blockRow' | 'side' | 'fields';

const KIND_NONE = 0;
const KIND_RECORD = 1;
const KIND_BLOCK_ROW = 2;
const KIND_SIDE = 3;
const KIND_FIELDS = 4;

const FORMS: readonly RecordColumnsForm[] = ['none', 'record', 'blockRow', 'side', 'fields'];

/** The ids of the elements of a shape: none, the default of the shape, another, or a string */
const ID_NULL = 0;
const ID_DEFAULT = 1;
const ID_PARSED = 2;
const ID_STRING = 3;

/** A value of a field that is not there (a field kept as `undefined`) */
const VALUE_UNDEFINED = 0;
const VALUE_NULL = 1;
const VALUE_FALSE = 2;
const VALUE_TRUE = 3;
const VALUE_INTEGER = 4;
const VALUE_NUMBER = 5;
const VALUE_STRING = 6;
const VALUE_ARRAY = 7;
const VALUE_OBJECT = 8;
/** A value of another kind (a date, a reference, bytes, ...): its canonical bytes */
const VALUE_CANONICAL = 9;

/** The first size of the buffer, and of the columns of the slots */
const FIRST_BYTES = 64;
const FIRST_SLOTS = 4;
/** The numbers a page of the numbers of a writer holds */
const PAGE = 64;
/** Below this, the bytes given back are not worth a copy of the buffer */
const LEAST_COMPACTION = 1 << 16;

const UTF8 = new TextEncoder();
const FROM_UTF8 = new TextDecoder();

/** Writes the bytes of a record */
class Writer {
  bytes = new Uint8Array(256);
  length = 0;
  readonly #view: { data: DataView } = { data: new DataView(this.bytes.buffer) };

  #room(n: number): void {
    if (this.length + n <= this.bytes.length) return;
    let size = this.bytes.length * 2;
    while (size < this.length + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.bytes.subarray(0, this.length));
    this.bytes = next;
    this.#view.data = new DataView(next.buffer);
  }

  reset(): void {
    this.length = 0;
  }

  byte(b: number): void {
    this.#room(1);
    this.bytes[this.length++] = b;
  }

  /** An unsigned integer, 7 bits a byte */
  uint(n: number): void {
    this.#room(8);
    let v = n;
    while (v >= 0x80) {
      this.bytes[this.length++] = (v % 0x80) | 0x80;
      v = Math.floor(v / 0x80);
    }
    this.bytes[this.length++] = v;
  }

  /** A signed integer (zigzag) */
  int(n: number): void {
    this.uint(n < 0 ? -n * 2 - 1 : n * 2);
  }

  float(x: number): void {
    this.#room(8);
    this.#view.data.setFloat64(this.length, x);
    this.length += 8;
  }

  raw(b: Uint8Array): void {
    this.uint(b.length);
    this.append(b);
  }

  /** Bytes as they are */
  append(b: Uint8Array): void {
    this.#room(b.length);
    this.bytes.set(b, this.length);
    this.length += b.length;
  }

  /** Whether the bytes written are those of another writer */
  same(other: Writer): boolean {
    if (other.length !== this.length) return false;
    for (let i = 0; i < this.length; i++) if (this.bytes[i] !== other.bytes[i]) return false;
    return true;
  }

  copyFrom(other: Writer): void {
    this.reset();
    this.append(other.bytes.subarray(0, other.length));
  }

  /** A string as its bytes of UTF-8: a string of ASCII is written a character a byte at once */
  string(s: string): void {
    const n = s.length;
    let ascii = true;
    for (let i = 0; i < n; i++) {
      if (s.charCodeAt(i) >= 0x80) {
        ascii = false;
        break;
      }
    }
    if (!ascii) {
      this.raw(UTF8.encode(s));
      return;
    }
    this.uint(n);
    this.#room(n);
    const bytes = this.bytes;
    let at = this.length;
    for (let i = 0; i < n; i++) bytes[at++] = s.charCodeAt(i);
    this.length = at;
  }
}

/** Reads the bytes of a record */
class Reader {
  at: number;
  readonly #bytes: Uint8Array;
  readonly #data: DataView;

  constructor(bytes: Uint8Array, at: number) {
    this.#bytes = bytes;
    this.#data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.at = at;
  }

  byte(): number {
    return this.#bytes[this.at++] as number;
  }

  uint(): number {
    let n = 0;
    let scale = 1;
    for (;;) {
      const b = this.#bytes[this.at++] as number;
      n += (b & 0x7f) * scale;
      if (b < 0x80) return n;
      scale *= 0x80;
    }
  }

  int(): number {
    const z = this.uint();
    return z % 2 === 1 ? -(z + 1) / 2 : z / 2;
  }

  float(): number {
    const x = this.#data.getFloat64(this.at);
    this.at += 8;
    return x;
  }

  raw(): Uint8Array {
    const n = this.uint();
    const out = this.#bytes.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }

  /** A string of its bytes of UTF-8 (a short one of ASCII read a byte a character) */
  string(): string {
    const bytes = this.raw();
    const n = bytes.length;
    if (n > 64) return FROM_UTF8.decode(bytes);
    let out = '';
    for (let i = 0; i < n; i++) {
      const b = bytes[i] as number;
      if (b >= 0x80) return FROM_UTF8.decode(bytes);
      out += String.fromCharCode(b);
    }
    return out;
  }
}

/** The writers of the bytes, shared: a record is written at once, without a call out between */
const WRITER = new Writer();
const ELEMENT = new Writer();
const META = new Writer();
const REST = new Writer();
const SHAPE = new Writer();

function isPlainObject(v: object): boolean {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function writeValue(w: Writer, v: Value | undefined): void {
  if (v === undefined) w.byte(VALUE_UNDEFINED);
  else if (v === null) w.byte(VALUE_NULL);
  else if (v === false) w.byte(VALUE_FALSE);
  else if (v === true) w.byte(VALUE_TRUE);
  else if (typeof v === 'number') {
    if (Number.isSafeInteger(v) && !Object.is(v, -0)) {
      w.byte(VALUE_INTEGER);
      w.int(v);
    } else {
      w.byte(VALUE_NUMBER);
      w.float(v);
    }
  } else if (typeof v === 'string') {
    w.byte(VALUE_STRING);
    w.string(v);
  } else if (Array.isArray(v)) {
    w.byte(VALUE_ARRAY);
    w.uint(v.length);
    for (const x of v) writeValue(w, x as Value);
  } else if (typeof v === 'object' && isPlainObject(v)) {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined);
    w.byte(VALUE_OBJECT);
    w.uint(entries.length);
    for (const [k, x] of entries) {
      w.string(k);
      writeValue(w, x as Value);
    }
  } else {
    w.byte(VALUE_CANONICAL);
    w.raw(encodeCanonicalValue(v));
  }
}

function readValue(r: Reader): Value | undefined {
  const kind = r.byte();
  switch (kind) {
    case VALUE_UNDEFINED:
      return undefined;
    case VALUE_NULL:
      return null;
    case VALUE_FALSE:
      return false;
    case VALUE_TRUE:
      return true;
    case VALUE_INTEGER:
      return r.int();
    case VALUE_NUMBER:
      return r.float();
    case VALUE_STRING:
      return r.string();
    case VALUE_ARRAY: {
      const n = r.uint();
      const out = new Array<Value>(n);
      for (let i = 0; i < n; i++) out[i] = readValue(r) as Value;
      return out;
    }
    case VALUE_OBJECT: {
      const out: Record<string, Value> = {};
      for (let n = r.uint(); n > 0; n--) {
        const k = r.string();
        out[k] = readValue(r) as Value;
      }
      return out as ValueObject;
    }
    default:
      return decodeCanonicalValue(r.raw());
  }
}

/** The strings the records name (writers, fields, kinds, parents, blocks), by number */
class Strings {
  readonly #numbers = new Map<string, number>();
  readonly #list: string[] = [];

  #bytes = 0;

  number(s: string): number {
    let n = this.#numbers.get(s);
    if (n === undefined) {
      n = this.#list.length;
      this.#list.push(s);
      this.#numbers.set(s, n);
      this.#bytes += s.length * 2 + 64;
    }
    return n;
  }

  of(n: number): string {
    return this.#list[n] as string;
  }

  /** An estimate of the bytes of the strings (two a character, and their entries) */
  bytes(): number {
    return this.#bytes;
  }
}

/** The pages of slots of the numbers of one writer */
interface WriterPages {
  readonly writer: number;
  readonly pages: (Int32Array | undefined)[];
}

/** Records kept as columns of bytes, by id */
export class RecordColumns {
  readonly #strings = new Strings();
  /** The canonical bytes of the rests of the shapes, as strings of one character a byte */
  readonly #rests = new Strings();
  readonly #writers = new Map<string, WriterPages>();
  /** The slots of the ids of another form */
  readonly #opaque = new Map<string, number>();
  /** By slot: the writer of its id (the number of its string, -1 for an id of another form) */
  #slotWriter = new Int32Array(FIRST_SLOTS);
  /** By slot: the number of its id */
  #slotNumber = new Float64Array(FIRST_SLOTS);
  /** By slot: a number its owner keeps with the record ({@link setTag}) */
  #slotTag = new Float64Array(FIRST_SLOTS);
  /** By slot: where its bytes begin, and how many they are (-1 for a slot free) */
  #slotAt = new Int32Array(FIRST_SLOTS);
  #slotLength = new Int32Array(FIRST_SLOTS).fill(-1);
  /** The ids of another form, by slot */
  readonly #opaqueIds = new Map<number, string>();
  #slots = 0;
  /** The pages of numbers made */
  #pages = 0;
  readonly #free: number[] = [];
  #size = 0;
  #buffer = new Uint8Array(FIRST_BYTES);
  #used = 0;
  #garbage = 0;
  readonly #writer = WRITER;
  /** What an element of a shape is, and the run of them being written */
  readonly #element = ELEMENT;
  readonly #meta = META;
  /** The number of records kept */
  get size(): number {
    return this.#size;
  }

  /** The bytes the columns take: their typed arrays and the strings they name */
  bytes(): number {
    const pages = this.#pages * PAGE * 4;
    return (
      this.#buffer.byteLength +
      this.#slotWriter.byteLength +
      this.#slotNumber.byteLength +
      this.#slotTag.byteLength +
      this.#slotAt.byteLength +
      this.#slotLength.byteLength +
      pages +
      this.#strings.bytes() +
      this.#rests.bytes() +
      this.#opaque.size * 96
    );
  }

  /** The bytes of the records kept alone: their bytes and their slots, not the room to grow */
  liveBytes(): number {
    return this.#used - this.#garbage + this.#size * 32 + this.#pages * PAGE * 4;
  }

  /** Whether it keeps a record of an id */
  has(id: string): boolean {
    return this.#slotOf(id, false) >= 0;
  }

  /** How a record is kept (undefined when it is not) */
  formOf(id: string): RecordColumnsForm | undefined {
    const slot = this.#slotOf(id, false);
    if (slot < 0) return undefined;
    return FORMS[this.#buffer[this.#slotAt[slot] as number] as number];
  }

  /** Keeps a number with a record kept (0 until it is set) */
  setTag(id: string, tag: number): void {
    const slot = this.#slotOf(id, false);
    if (slot >= 0) this.#slotTag[slot] = tag;
  }

  /** The number kept with a record (0 for none) */
  tagOf(id: string): number {
    const slot = this.#slotOf(id, false);
    return slot < 0 ? 0 : (this.#slotTag[slot] as number);
  }

  /** Takes a record away; false when none was kept */
  delete(id: string): boolean {
    const slot = this.#slotOf(id, false);
    if (slot < 0) return false;
    this.#garbage += this.#slotLength[slot] as number;
    this.#slotLength[slot] = -1;
    this.#unindex(id, slot);
    this.#free.push(slot);
    this.#size--;
    return true;
  }

  /** Lets go of every record */
  clear(): void {
    this.#writers.clear();
    this.#pages = 0;
    this.#opaque.clear();
    this.#opaqueIds.clear();
    this.#slotLength.fill(-1);
    this.#free.length = 0;
    this.#slots = 0;
    this.#size = 0;
    this.#used = 0;
    this.#garbage = 0;
  }

  /** The ids of the records kept, in no order */
  *ids(): IterableIterator<string> {
    for (let slot = 0; slot < this.#slots; slot++) {
      if ((this.#slotLength[slot] as number) < 0) continue;
      yield this.#idOf(slot);
    }
  }

  // === Writing ===

  /** Keeps a record whole, or that there is none (undefined) */
  putRecord(id: string, record: DocumentRecord | undefined): void {
    const w = this.#begin();
    if (!record) {
      w.byte(KIND_NONE);
    } else {
      w.byte(KIND_RECORD);
      this.#writeRecord(w, record);
    }
    this.#end(id);
  }

  /** Keeps a record as a reference to the row of a block (it is what the block made of it) */
  putBlockRow(id: string, block: string, row: number): void {
    const w = this.#begin();
    w.byte(KIND_BLOCK_ROW);
    w.uint(this.#strings.number(block));
    w.uint(row);
    this.#end(id);
  }

  /**
   * Keeps what a row does not hold of a record beside it
   *
   * @param side - What the row does not hold: a shape given null holds no point a row holds
   * @param rowPoints - The points of the live elements of a shape given whole, which the row
   *   holds: they are left out, and given back when the shape is read
   */
  putSide(id: string, side: RecordSide, rowPoints: ReadonlySet<string> = EMPTY): void {
    const w = this.#begin();
    w.byte(KIND_SIDE);
    this.#writeSide(w, side, rowPoints);
    this.#end(id);
  }

  /**
   * Keeps what a row does not hold of a record as it was, but its last writes and what made it
   * (its shapes, the ids of its elements, its values and its fields absent stay): the side of a
   * record whose attributes only were written since
   */
  putSideWrites(
    id: string,
    head: Pick<RecordSide, 'created' | 'base' | 'writes' | 'block'>,
    absent: ReadonlySet<string> | null,
  ): void {
    const old = this.#slotOf(id, false);
    if (old < 0 || this.#buffer[this.#slotAt[old] as number] !== KIND_SIDE) {
      throw new Error(`no side kept of ${id}`);
    }
    // The bytes after the head of the side are kept as they are
    const r = new Reader(this.#buffer, (this.#slotAt[old] as number) + 1);
    this.#skipSideHead(r);
    const tail = this.#buffer.slice(
      r.at,
      (this.#slotAt[old] as number) + (this.#slotLength[old] as number),
    );
    const w = this.#begin();
    w.byte(KIND_SIDE);
    this.#writeSideHead(w, { ...head, absent });
    this.#writeTail(w, tail);
    this.#end(id);
  }

  /** Keeps values of fields of a record by their names (a value undefined for a field not there) */
  putFields(id: string, fields: ReadonlyMap<string, unknown>): void {
    const w = this.#begin();
    w.byte(KIND_FIELDS);
    w.uint(fields.size);
    for (const [name, value] of fields) {
      w.uint(this.#strings.number(name));
      this.#writeValue(w, value as Value | undefined);
    }
    this.#end(id);
  }

  // === Reading ===

  /** A record kept whole (undefined when none is, or it is kept as none) */
  record(id: string): DocumentRecord | undefined {
    const r = this.#readerOf(id, KIND_RECORD);
    return r ? this.#readRecord(r, id) : undefined;
  }

  /** The row of a block a record is kept as */
  blockRow(id: string): RecordBlockRow | undefined {
    const r = this.#readerOf(id, KIND_BLOCK_ROW);
    if (!r) return undefined;
    const block = this.#strings.of(r.uint());
    return { block, row: r.uint() };
  }

  /** What a row does not hold of a record */
  side(id: string): RecordSide | undefined {
    const r = this.#readerOf(id, KIND_SIDE);
    return r ? this.#readSide(r, null) : undefined;
  }

  /**
   * A shape of a side whose live points a row holds, with them: `points` is the value of the
   * points as the row gives them (of the form of the shape)
   */
  sideShape(id: string, field: string, points: Value): Shape | undefined {
    const r = this.#readerOf(id, KIND_SIDE);
    if (!r) return undefined;
    const side = this.#readSide(r, { field, points });
    return side.shapes?.get(field) ?? undefined;
  }

  /** The values of fields kept by their names */
  fields(id: string): Map<string, unknown> | undefined {
    const r = this.#readerOf(id, KIND_FIELDS);
    if (!r) return undefined;
    const out = new Map<string, unknown>();
    for (let n = r.uint(); n > 0; n--) {
      const name = this.#strings.of(r.uint());
      out.set(name, this.#readValue(r));
    }
    return out;
  }

  // === The slots ===

  #begin(): Writer {
    this.#writer.reset();
    return this.#writer;
  }

  /** Puts the bytes written as those of a record */
  #end(id: string): void {
    const w = this.#writer;
    let slot = this.#slotOf(id, false);
    if (slot >= 0) {
      this.#garbage += this.#slotLength[slot] as number;
    } else {
      slot = this.#slotOf(id, true);
      this.#size++;
    }
    if (this.#used + w.length > this.#buffer.length) this.#grow(w.length);
    // A record of a few bytes is copied byte by byte: no view of the bytes is made for it
    const n = w.length;
    if (n <= 64) {
      const from = w.bytes;
      const to = this.#buffer;
      const at = this.#used;
      for (let i = 0; i < n; i++) to[at + i] = from[i] as number;
    } else {
      this.#buffer.set(w.bytes.subarray(0, n), this.#used);
    }
    this.#slotAt[slot] = this.#used;
    this.#slotLength[slot] = w.length;
    this.#used += w.length;
  }

  #grow(more: number): void {
    // The bytes given back go first, when they are worth it
    if (this.#garbage > LEAST_COMPACTION && this.#garbage * 2 > this.#used) {
      this.#compact();
      if (this.#used + more <= this.#buffer.length) return;
    }
    // Grown by half, so that what is not used of it stays small beside what it holds
    let size = Math.ceil(this.#buffer.length * 1.5);
    while (size < this.#used + more) size = Math.ceil(size * 1.5);
    const next = new Uint8Array(size);
    next.set(this.#buffer.subarray(0, this.#used));
    this.#buffer = next;
  }

  /** Copies the bytes of the records kept one after the other */
  #compact(): void {
    const next = new Uint8Array(this.#buffer.length);
    let at = 0;
    for (let slot = 0; slot < this.#slots; slot++) {
      const n = this.#slotLength[slot] as number;
      if (n < 0) continue;
      const from = this.#slotAt[slot] as number;
      next.set(this.#buffer.subarray(from, from + n), at);
      this.#slotAt[slot] = at;
      at += n;
    }
    this.#buffer = next;
    this.#used = at;
    this.#garbage = 0;
  }

  #readerOf(id: string, kind: number): Reader | undefined {
    const slot = this.#slotOf(id, false);
    if (slot < 0) return undefined;
    const at = this.#slotAt[slot] as number;
    if (this.#buffer[at] !== kind) return undefined;
    return new Reader(this.#buffer, at + 1);
  }

  /** The slot of an id: made when `make` and there is none, else -1 */
  #slotOf(id: string, make: boolean): number {
    if (!make && this.#size === 0) return -1;
    // An id of a writer named already, read without making a string of it
    if (id.length > 14 && id.charCodeAt(13) === 45) {
      for (const [writer, pages] of this.#writers) {
        if (!id.startsWith(writer)) continue;
        const number = parseBase32From(id, 14);
        if (number < 0) break;
        return this.#slotOfNumber(pages, number, make);
      }
    }
    const p = parseRecordId(id);
    if (!p || id.length !== 14 + base32Length(p.number)) {
      const slot = this.#opaque.get(id);
      if (slot !== undefined || !make) return slot ?? -1;
      const made = this.#newSlot(-1, 0);
      this.#opaque.set(id, made);
      this.#opaqueIds.set(made, id);
      return made;
    }
    let pages = this.#writers.get(p.writer);
    if (!pages) {
      if (!make) return -1;
      pages = { writer: this.#strings.number(p.writer), pages: [] };
      this.#writers.set(p.writer, pages);
    }
    return this.#slotOfNumber(pages, p.number, make);
  }

  #slotOfNumber(pages: WriterPages, number: number, make: boolean): number {
    const k = Math.floor(number / PAGE);
    let page = pages.pages[k];
    if (!page) {
      if (!make) return -1;
      page = new Int32Array(PAGE);
      pages.pages[k] = page;
      this.#pages++;
    }
    const at = number % PAGE;
    const slot = (page[at] as number) - 1;
    if (slot >= 0 || !make) return slot;
    const made = this.#newSlot(pages.writer, number);
    page[at] = made + 1;
    return made;
  }

  #newSlot(writer: number, number: number): number {
    let slot = this.#free.pop();
    if (slot === undefined) {
      slot = this.#slots++;
      if (slot >= this.#slotAt.length) this.#growSlots();
    }
    this.#slotWriter[slot] = writer;
    this.#slotNumber[slot] = number;
    this.#slotTag[slot] = 0;
    return slot;
  }

  #growSlots(): void {
    const n = Math.ceil(this.#slotAt.length * 1.5);
    const grow = <T extends Int32Array | Float64Array>(a: T, make: (n: number) => T): T => {
      const b = make(n);
      b.set(a);
      return b;
    };
    this.#slotWriter = grow(this.#slotWriter, (k) => new Int32Array(k));
    this.#slotNumber = grow(this.#slotNumber, (k) => new Float64Array(k));
    this.#slotTag = grow(this.#slotTag, (k) => new Float64Array(k));
    this.#slotAt = grow(this.#slotAt, (k) => new Int32Array(k));
    const length = new Int32Array(n).fill(-1);
    length.set(this.#slotLength);
    this.#slotLength = length;
  }

  #unindex(id: string, slot: number): void {
    const writer = this.#slotWriter[slot] as number;
    if (writer < 0) {
      this.#opaque.delete(id);
      this.#opaqueIds.delete(slot);
      return;
    }
    const pages = this.#writers.get(this.#strings.of(writer));
    const number = this.#slotNumber[slot] as number;
    const page = pages?.pages[Math.floor(number / PAGE)];
    if (page) page[number % PAGE] = 0;
  }

  #idOf(slot: number): string {
    const writer = this.#slotWriter[slot] as number;
    if (writer < 0) return this.#opaqueIds.get(slot) as string;
    return recordId(this.#strings.of(writer), this.#slotNumber[slot] as number);
  }

  // === The bytes of a record ===

  #writeWrite(w: Writer, x: Revision): void {
    w.int(x.serial);
    w.uint(this.#strings.number(x.writer));
    w.int(x.batchNumber);
  }

  #readWrite(r: Reader): Revision {
    const serial = r.int();
    const writer = this.#strings.of(r.uint());
    return { serial, writer, batchNumber: r.int() };
  }

  #writeOptionalWrite(w: Writer, x: Revision | null): void {
    if (!x) {
      w.byte(0);
      return;
    }
    w.byte(1);
    this.#writeWrite(w, x);
  }

  #readOptionalWrite(r: Reader): Revision | null {
    return r.byte() === 0 ? null : this.#readWrite(r);
  }

  #writeWrites(w: Writer, writes: ReadonlyMap<string, Revision>): void {
    w.uint(writes.size);
    for (const [name, x] of writes) {
      w.uint(this.#strings.number(name));
      this.#writeWrite(w, x);
    }
  }

  #readWrites(r: Reader): Map<string, Revision> {
    const out = new Map<string, Revision>();
    for (let n = r.uint(); n > 0; n--) {
      const name = this.#strings.of(r.uint());
      out.set(name, this.#readWrite(r));
    }
    return out;
  }

  /**
   * A value, as it is: the keys of an object in their order (its canonical bytes would order
   * them), a value of a kind of its own as its canonical bytes
   */
  #writeValue(w: Writer, v: Value | undefined): void {
    writeValue(w, v);
  }

  #readValue(r: Reader): Value | undefined {
    return readValue(r);
  }

  #writeOptionalString(w: Writer, s: string | null): void {
    if (s === null) {
      w.uint(0);
      return;
    }
    w.uint(this.#strings.number(s) + 1);
  }

  #readOptionalString(r: Reader): string | null {
    const n = r.uint();
    return n === 0 ? null : this.#strings.of(n - 1);
  }

  #writeRecord(w: Writer, record: DocumentRecord): void {
    w.uint(this.#strings.number(record.kind));
    w.byte(record.deleted ? 1 : 0);
    this.#writeWrite(w, record.created);
    this.#writeOptionalWrite(w, record.base);
    this.#writeOptionalString(w, record.block);
    const place = record.place;
    if (!place) w.byte(0);
    else {
      w.byte(1);
      this.#writeOptionalString(w, place.parent);
      w.string(place.key);
    }
    this.#writeWrites(w, record.writes);
    const fields = record.fields;
    w.uint(fields.size);
    for (const [name, value] of fields) {
      w.uint(this.#strings.number(name));
      this.#writeValue(w, value);
    }
    w.uint(record.shapes.size);
    for (const [name, shape] of record.shapes) {
      w.uint(this.#strings.number(name));
      this.#writeShape(w, shape, false);
    }
    const texts = record.texts;
    w.uint(texts?.size ?? 0);
    for (const [name, t] of texts ?? []) {
      w.uint(this.#strings.number(name));
      this.#writeText(w, t);
    }
  }

  /** A table of a text: each character, its id, its code point, its tombstone and its writes */
  #writeText(w: Writer, t: TextTable): void {
    w.uint(t.characters.length);
    for (const c of t.characters) {
      w.string(c.id);
      w.string(c.text);
      w.byte((c.deleted ? 1 : 0) | (c.created ? 2 : 0) | (c.revision ? 4 : 0));
      if (c.created) this.#writeWrite(w, c.created);
      if (c.revision) this.#writeWrite(w, c.revision);
    }
  }

  #readText(r: Reader): TextTable {
    const characters: TextCharacter[] = [];
    const index = new Map<string, TextCharacter>();
    for (let n = r.uint(); n > 0; n--) {
      const id = r.string();
      const text = r.string();
      const flags = r.byte();
      const created = (flags & 2) !== 0 ? this.#readWrite(r) : null;
      const revision = (flags & 4) !== 0 ? this.#readWrite(r) : null;
      const c: TextCharacter = { id, text, deleted: (flags & 1) !== 0, created, revision };
      characters.push(c);
      index.set(id, c);
    }
    return { characters, index };
  }

  #readRecord(r: Reader, id: string): DocumentRecord {
    const kind = this.#strings.of(r.uint());
    const deleted = r.byte() === 1;
    const created = this.#readWrite(r);
    const base = this.#readOptionalWrite(r);
    const block = this.#readOptionalString(r);
    let place: Place | null = null;
    if (r.byte() === 1) {
      const parent = this.#readOptionalString(r);
      place = { parent, key: r.string() };
    }
    const writes = this.#readWrites(r);
    const fields = new Map<string, Value>();
    for (let n = r.uint(); n > 0; n--) {
      const name = this.#strings.of(r.uint());
      fields.set(name, this.#readValue(r) as Value);
    }
    const shapes = new Map<string, Shape>();
    for (let n = r.uint(); n > 0; n--) {
      const name = this.#strings.of(r.uint());
      shapes.set(name, this.#readShape(r, null));
    }
    let texts: Map<string, TextTable> | null = null;
    for (let n = r.uint(); n > 0; n--) {
      const name = this.#strings.of(r.uint());
      if (!texts) texts = new Map();
      texts.set(name, this.#readText(r));
    }
    const out: DocumentRecord = {
      id,
      kind,
      fields,
      shapes,
      place,
      deleted,
      created,
      base,
      writes,
      block,
    };
    if (texts) out.texts = texts;
    return out;
  }

  #writeSideHead(
    w: Writer,
    side: Pick<RecordSide, 'created' | 'base' | 'writes' | 'block' | 'absent'>,
  ): void {
    this.#writeWrite(w, side.created);
    this.#writeOptionalWrite(w, side.base);
    this.#writeOptionalString(w, side.block);
    this.#writeWrites(w, side.writes);
    const absent = side.absent;
    w.uint(absent?.size ?? 0);
    for (const name of absent ?? []) w.uint(this.#strings.number(name));
  }

  #skipSideHead(r: Reader): void {
    this.#readWrite(r);
    this.#readOptionalWrite(r);
    this.#readOptionalString(r);
    this.#readWrites(r);
    for (let n = r.uint(); n > 0; n--) r.uint();
  }

  #writeTail(w: Writer, tail: Uint8Array): void {
    w.append(tail);
  }

  #writeSide(w: Writer, side: RecordSide, rowPoints: ReadonlySet<string>): void {
    this.#writeSideHead(w, side);
    const elements = side.elements;
    if (!elements) w.byte(0);
    else {
      w.byte(1);
      w.uint(this.#strings.number(elements.writer));
      w.int(elements.batchNumber);
    }
    const values = side.values;
    w.uint(values?.size ?? 0);
    for (const [name, value] of values ?? []) {
      w.uint(this.#strings.number(name));
      this.#writeValue(w, value);
    }
    const shapes = side.shapes;
    w.uint(shapes?.size ?? 0);
    for (const [name, shape] of shapes ?? []) {
      w.uint(this.#strings.number(name));
      if (!shape) throw new Error(`the shape ${name} of a side is to be given whole`);
      // Whether the row holds its live points first, and its bytes by their number, so that a
      // side is read without the shapes the row holds the points of
      const leftOut = rowPoints.has(name);
      w.byte(leftOut ? 1 : 0);
      const one = SHAPE;
      one.reset();
      this.#writeShape(one, shape, leftOut);
      w.raw(one.bytes.subarray(0, one.length));
    }
  }

  #readSide(
    r: Reader,
    points: { readonly field: string; readonly points: Value } | null,
  ): RecordSide {
    const created = this.#readWrite(r);
    const base = this.#readOptionalWrite(r);
    const block = this.#readOptionalString(r);
    const writes = this.#readWrites(r);
    let absent: Set<string> | null = null;
    for (let n = r.uint(); n > 0; n--) {
      absent ??= new Set();
      absent.add(this.#strings.of(r.uint()));
    }
    let elements: { writer: string; batchNumber: number } | null = null;
    if (r.byte() === 1) {
      const writer = this.#strings.of(r.uint());
      elements = { writer, batchNumber: r.int() };
    }
    let values: Map<string, Value> | null = null;
    for (let n = r.uint(); n > 0; n--) {
      values ??= new Map();
      const name = this.#strings.of(r.uint());
      values.set(name, this.#readValue(r) as Value);
    }
    let shapes: Map<string, Shape | null> | null = null;
    for (let n = r.uint(); n > 0; n--) {
      shapes ??= new Map();
      const name = this.#strings.of(r.uint());
      const leftOut = r.byte() === 1;
      const bytes = r.raw();
      const given = points && points.field === name ? points.points : null;
      if (leftOut && given === null) {
        shapes.set(name, null);
        continue;
      }
      shapes.set(name, this.#readShape(new Reader(bytes, 0), given));
    }
    return { created, base, writes, block, shapes, elements, values, absent };
  }

  // === The bytes of a shape ===

  /**
   * A shape: its rest and key, its revisions by names, the form of its tree (in the order of the walk, a
   * list before its elements), what each element is by runs of the same, and the points (those of
   * the live elements left out when `rowPoints`)
   */
  #writeShape(w: Writer, shape: Shape, rowPoints: boolean): void {
    // The rest of a shape is the same for many records (its type): kept once
    if (shape.rest === null) w.uint(0);
    else {
      const rest = REST;
      rest.reset();
      writeValue(rest, shape.rest);
      w.uint(this.#rests.number(latin1(rest.bytes.subarray(0, rest.length))) + 1);
    }
    this.#writeOptionalString(w, shape.key);
    const named = shape.named;
    if (!named) w.byte(0);
    else {
      w.byte(1);
      this.#writeWrites(w, named);
    }
    // The default ids: those of the first element with an id
    const nodes = walkShape(shape.root);
    let base: { writer: string; batchNumber: number } | null = null;
    for (const node of nodes) {
      if (node.id === null) continue;
      base = parseElementId(node.id);
      break;
    }
    if (!base) w.byte(0);
    else {
      w.byte(1);
      w.uint(this.#strings.number(base.writer));
      w.int(base.batchNumber);
    }
    w.uint(nodes.length);
    // The form: a point as 0, a list as its number of elements and 1, doubled
    for (const node of nodes) w.uint(node.children ? node.children.length * 2 + 1 : 0);
    // What each element is, by runs
    const one = this.#element;
    const meta = this.#meta;
    let n = 0;
    let run = 0;
    const flush = () => {
      if (run === 0) return;
      w.uint(run);
      w.append(meta.bytes.subarray(0, meta.length));
      run = 0;
    };
    // The ids of the default form start so: their number is read without making a string
    const prefix = base ? `${base.writer}-${base32(base.batchNumber)}-` : null;
    let prev: ShapeElement | null = null;
    let prevDefault = false;
    for (const node of nodes) {
      // An element of a default id like the one before it (the same writes, as objects) is of its
      // run without its bytes made again
      const isDefault =
        node.id !== null &&
        prefix !== null &&
        node.id.startsWith(prefix) &&
        parseBase32From(node.id, prefix.length) === n;
      if (
        isDefault &&
        prevDefault &&
        prev !== null &&
        run > 0 &&
        node.deleted === prev.deleted &&
        node.created === prev.created &&
        node.revision === prev.revision
      ) {
        n++;
        run++;
        prev = node;
        continue;
      }
      prev = node;
      prevDefault = isDefault;
      one.reset();
      if (node.id === null) one.byte(ID_NULL);
      else if (isDefault) {
        one.byte(ID_DEFAULT);
        n++;
      } else {
        const p = parseElementId(node.id);
        if (base && p && node.id === elementId(base.writer, base.batchNumber, n))
          one.byte(ID_DEFAULT);
        else if (p && elementId(p.writer, p.batchNumber, p.index) === node.id) {
          one.byte(ID_PARSED);
          one.uint(this.#strings.number(p.writer));
          one.int(p.batchNumber);
          one.uint(p.index);
        } else {
          one.byte(ID_STRING);
          one.string(node.id);
        }
        n++;
      }
      one.byte(node.deleted ? 1 : 0);
      this.#writeOptionalWrite(one, node.created);
      this.#writeOptionalWrite(one, node.revision);
      if (run > 0 && one.same(meta)) {
        run++;
        continue;
      }
      flush();
      meta.copyFrom(one);
      run = 1;
    }
    flush();
    w.uint(0);
    // The points
    w.byte(rowPoints ? 1 : 0);
    // A point is under a tombstone when it or a list it is in was deleted
    const under = rowPoints ? underTombstone(shape.root) : null;
    for (const node of nodes) {
      if (!node.point) continue;
      if (under && !under.has(node)) continue;
      const point = node.point;
      w.uint(point.length);
      let mask = 0;
      for (let i = 0; i < point.length; i++) if (point[i] === null) mask |= 1 << i;
      w.uint(mask);
      for (const x of point) if (x !== null) w.float(x);
    }
  }

  /**
   * A shape read: the points of its live elements from `points` (the value of the points as a row
   * gives them) when they were left out
   */
  #readShape(r: Reader, points: Value | null): Shape {
    const restNumber = r.uint();
    const rest =
      restNumber === 0
        ? null
        : (readValue(new Reader(fromLatin1(this.#rests.of(restNumber - 1)), 0)) as ValueObject);
    const key = this.#readOptionalString(r);
    const named = r.byte() === 1 ? this.#readWrites(r) : null;
    let base: { writer: string; batchNumber: number } | null = null;
    if (r.byte() === 1) {
      const writer = this.#strings.of(r.uint());
      base = { writer, batchNumber: r.int() };
    }
    const count = r.uint();
    const forms = new Array<number>(count);
    for (let i = 0; i < count; i++) forms[i] = r.uint();
    // What each element is
    const ids = new Array<string | null>(count);
    const deleted = new Array<boolean>(count);
    const created = new Array<Revision | null>(count);
    const last = new Array<Revision | null>(count);
    let i = 0;
    let n = 0;
    for (let run = r.uint(); run > 0; run = r.uint()) {
      const kind = r.byte();
      let id: string | null = null;
      let parsed: { writer: string; batchNumber: number; index: number } | null = null;
      if (kind === ID_PARSED) {
        const writer = this.#strings.of(r.uint());
        const batch = r.int();
        parsed = { writer, batchNumber: batch, index: r.uint() };
      } else if (kind === ID_STRING) id = r.string();
      const del = r.byte() === 1;
      const c = this.#readOptionalWrite(r);
      const l = this.#readOptionalWrite(r);
      for (let k = 0; k < run; k++, i++) {
        if (kind === ID_NULL) ids[i] = null;
        else {
          if (kind === ID_DEFAULT) {
            ids[i] = elementId(
              (base as { writer: string }).writer,
              (base as { batchNumber: number }).batchNumber,
              n,
            );
          } else if (parsed) ids[i] = elementId(parsed.writer, parsed.batchNumber, parsed.index);
          else ids[i] = id;
          n++;
        }
        deleted[i] = del;
        // The elements of a run share their writes, as the elements of one write do
        created[i] = c;
        last[i] = l;
      }
    }
    const rowPoints = r.byte() === 1;
    // The tree
    const index = new Map<string, ShapeElement>();
    const nodes = new Array<ShapeElement>(count);
    let at = 0;
    const build = (parent: ShapeElement | null): ShapeElement => {
      const k = at++;
      const form = forms[k] as number;
      const node: ShapeElement = {
        id: ids[k] as string | null,
        point: null,
        children: form === 0 ? null : [],
        deleted: deleted[k] as boolean,
        created: created[k] as Revision | null,
        revision: last[k] as Revision | null,
        parent,
      };
      nodes[k] = node;
      if (node.id !== null) index.set(node.id, node);
      if (form !== 0) {
        const children = node.children as ShapeElement[];
        for (let c = (form - 1) / 2; c > 0; c--) children.push(build(node));
      }
      return node;
    };
    const root = build(null);
    const under = rowPoints ? underTombstone(root) : null;
    for (let k = 0; k < count; k++) {
      const node = nodes[k] as ShapeElement;
      if (node.children) continue;
      if (under && !under.has(node)) continue;
      const length = r.uint();
      const mask = r.uint();
      const point = new Array<number | null>(length);
      for (let k = 0; k < length; k++) point[k] = (mask >> k) & 1 ? null : r.float();
      node.point = point;
    }
    if (rowPoints && points !== null) putLivePoints(root, points);
    return { rest, key, root, index, named };
  }
}

const EMPTY: ReadonlySet<string> = new Set();

/** The elements of a shape in the order of the walk (a list before its elements) */
function walkShape(root: ShapeElement): ShapeElement[] {
  const out: ShapeElement[] = [];
  const stack: ShapeElement[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as ShapeElement;
    out.push(node);
    const children = node.children;
    if (children)
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i] as ShapeElement);
  }
  return out;
}

function latin1(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i] as number);
  return s;
}

function fromLatin1(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * The number of the digits of a number of an id in its form (the base 32 of `base32`): an id of
 * the form of another length (with zeros before) is not of the current form
 */
function base32Length(n: number): number {
  let digits = 1;
  for (let rest = Math.floor(n / 32); rest > 0; rest = Math.floor(rest / 32)) digits++;
  return digits;
}

/** The points that are tombstones or in a list that is one */
function underTombstone(root: ShapeElement): Set<ShapeElement> {
  const out = new Set<ShapeElement>();
  const visit = (node: ShapeElement, gone: boolean) => {
    const g = gone || node.deleted;
    if (!node.children && g) out.add(node);
    for (const child of node.children ?? []) visit(child, g);
  };
  visit(root, false);
  return out;
}

/** Gives the live points of a shape the points of a value of its form (the live ones only) */
function putLivePoints(node: ShapeElement, value: Value): void {
  if (!node.children) {
    node.point = [...(value as (number | null)[])];
    return;
  }
  const items = value as readonly Value[];
  let at = 0;
  for (const child of node.children) {
    if (!child.deleted) putLivePoints(child, items[at++] as Value);
  }
}
