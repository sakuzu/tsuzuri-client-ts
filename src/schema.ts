// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The schema a product gives the core: the kinds of its records, the kinds of parents each may
 * be placed under, and the type, the merge and the writers of its fields (the schema)
 *
 * The rules of the core read the schema and nothing else of the product, so two products with
 * different schemas share one implementation of the rules.
 */

import {
  BigInteger,
  Bytes,
  CalendarDate,
  DateTime,
  Decimal,
  Duration,
  isValue,
  Reference,
  TimeOfDay,
  type Value,
} from '@sakuzu/tabane';
import { TsuzuriError } from './errors.js';
import { type Extension, Extensions, NO_EXTENSIONS } from './extension.js';
import { isNameLength } from './ids.js';
import { getOwn, setOwn } from './util.js';

/** The name of the root in {@link KindSchema.parents} */
export const ROOT = '$root';

/** The type a field's values must have: any value, or the kind of its values */
export type FieldType =
  | 'any'
  | 'string'
  | 'number'
  | 'bigint'
  | 'decimal'
  | 'boolean'
  | 'bytes'
  | 'date'
  | 'time'
  | 'datetime'
  | 'duration'
  | 'reference'
  | 'object'
  | 'array';

/**
 * How concurrent writes of a field merge
 *
 * - `register`: one value; of two writes, the one the sequencer took later stays, whoever wrote
 *   them (the protocol, section 8.3)
 * - `max`: a number that only grows, written by the `max` operation
 * - `shape`: points in nested lists, merged point by point and part by part (the protocol,
 *   section 8.8)
 * - `text`: reserved for strings merged character by character; in 1.0 it behaves as `register`
 */
export type FieldMerge = 'register' | 'max' | 'shape' | 'text';

/** A field of a kind */
export interface FieldSchema {
  /** The type of its values (`any` when omitted) */
  readonly type?: FieldType;
  /** Whether null is allowed besides the type (true when omitted) */
  readonly nullable?: boolean;
  /** How concurrent writes merge (`register` when omitted) */
  readonly merge?: FieldMerge;
  /** Whether only the writers of servers may write it */
  readonly serverOnly?: boolean;
  /**
   * For a `shape` field whose values are objects: the key of the object that holds the nested
   * lists of points. When omitted, the value itself is the nested lists
   */
  readonly points?: string;
  /**
   * For a `shape` field of {@link points}: the key of the object, other than that of the points,
   * that says which values its points have beyond x and y (`z`, `m` or both) and what each is
   * measured from (the schema, section 1.6). A point of a value with the key is x, y, then one
   * number or null per axis; a value without it has x and y only. When omitted, a point is any
   * number of finite numbers
   */
  readonly axes?: string;
  /**
   * The minor version that added the field (absent for the fields of the major version). The
   * rules take a field added by a minor version as a field no schema names, until a major version
   */
  readonly addedIn?: number;
}

/**
 * The kind of a column of the rows of a block (Tabane, section 4.1): `shape` (points nested 0 to 3
 * deep, with a name), `flag` (a flag a row has or not), `value` (one value per row) or `struct` (an
 * object per row, written as a column per key)
 */
export type BlockColumnType = 'shape' | 'flag' | 'value' | 'struct';

/**
 * A column of the rows of a block, and the fields of a record it holds (the schema, section 1.5)
 */
export interface BlockColumn {
  /** The type of the column */
  readonly type: BlockColumnType;
  /** For a `shape`, a `flag` or a `value` column: the field it holds */
  readonly field?: string;
  /**
   * For a `struct` column, and for a `value` column in place of {@link field}: the start of the
   * names of the fields it holds as the keys of an object (`p.`: the key `name` is the field
   * `p.name`)
   */
  readonly prefix?: string;
  /**
   * For a `shape` column of a field whose values are objects: the key of the object that holds the
   * name of the shape (a shape has no name when omitted)
   */
  readonly name?: string;
  /**
   * For a `shape` column of a field whose values are objects: the name of a `value` column that
   * holds the other keys of the object, as an object (the object has no other key when omitted)
   */
  readonly others?: string;
  /**
   * For a `shape` column: the lists a row holds closed and a record open, by the name of their
   * shape: the depth of the lists, a list of points being of depth 1
   */
  readonly closedDepth?: Readonly<Record<string, number>>;
  /** For a `flag` column: whether a row has the flag where the field is false */
  readonly inverted?: boolean;
}

/**
 * The columns of the rows of a block by name (the schema, section 1.5). The id, the place, what
 * made a row, whether it is deleted and the revisions of its cells are the same for every kind
 */
export type BlockColumns = Readonly<Record<string, BlockColumn>>;

/** A kind of record */
export interface KindSchema {
  /**
   * The kinds of the records it may be placed under, and {@link ROOT} for the root. Empty when
   * the records of the kind are not placed (a record of settings, for instance)
   */
  readonly parents: readonly string[];
  /** Its fields by name */
  readonly fields?: Readonly<Record<string, FieldSchema>>;
  /** Fields by the start of their names (`p.` for every attribute, for instance) */
  readonly prefixes?: Readonly<Record<string, FieldSchema>>;
  /**
   * Whether the records of the kind are many (the rows of a large table, the rows of imports). The
   * rules do not read it: a sequencer that checks the small records holds the records of the
   * other kinds only (the protocol, section 19)
   */
  readonly bulk?: boolean;
  /**
   * The columns of the rows of a block, for a kind whose records are rows of blocks. The rules do
   * not read it
   */
  readonly columns?: BlockColumns;
  /**
   * The minor version that added the kind (absent for the kinds of the major version). The rules
   * take a kind added by a minor version as a kind no schema names, until a major version
   */
  readonly addedIn?: number;
}

/** The schema of a product */
export interface Schema {
  /** The name of the schema (`example.drawing`) */
  readonly name: string;
  /**
   * Its version, `MAJOR.MINOR`. A minor version only adds kinds and fields, each marked with the
   * minor that added it ({@link KindSchema.addedIn}, {@link FieldSchema.addedIn}); replicas of one
   * major version work on one document together
   */
  readonly version: string;
  /**
   * The name of the system of the coordinates of the points of its shapes (`OGC:CRS84`, `plane`).
   * The rules do not read it
   */
  readonly coordinateSystem?: string;
  /** The kinds by name */
  readonly kinds: Readonly<Record<string, KindSchema>>;
  /**
   * The extensions the document needs, by the name of their capability, each with its major
   * version. A replica that does not have one of them at that major version does not open the
   * document (the protocol, section 22)
   */
  readonly extensions?: Readonly<Record<string, number>>;
}

/** The extensions given with each schema checked ({@link checkSchema}) */
const BOUND = new WeakMap<Schema, Extensions>();

/**
 * The extensions a schema was checked with ({@link checkSchema}): none for a schema checked
 * without them
 */
export function extensionsOf(schema: Schema): Extensions {
  return BOUND.get(schema) ?? NO_EXTENSIONS;
}

/**
 * Checks that every extension a schema needs was given with it to {@link checkSchema}, at the
 * major version it names (the protocol, section 22)
 *
 * @throws TsuzuriError (`extensionMissing`) otherwise
 */
export function checkExtensions(schema: Schema): void {
  const given = extensionsOf(schema);
  for (const [name, major] of Object.entries(schema.extensions ?? {})) {
    if (given.get(name)?.major !== major) {
      throw new TsuzuriError(
        'extensionMissing',
        `the schema ${schema.name} needs the extension ${name} ${major}, which is not here`,
      );
    }
  }
}

/** The field of a kind no schema names: any value, merged as a register, written by anyone */
const OPEN_FIELD: FieldSchema = {};

const VIEWS = new WeakMap<Schema, Schema>();

/** The schemas of the fields read, by schema, kind and field: every write of a field reads them */
const FIELD_SCHEMAS = new WeakMap<Schema, Map<string, Map<string, FieldSchema>>>();

/**
 * The schema as the rules read it: without the kinds and fields a minor version added, so that
 * every replica of one major version applies the same rules whatever its minor version
 */
export function rulesView(schema: Schema): Schema {
  let view = VIEWS.get(schema);
  if (view) return view;
  const kinds: Record<string, KindSchema> = {};
  const keep = (fields: Readonly<Record<string, FieldSchema>> | undefined) =>
    fields && Object.fromEntries(Object.entries(fields).filter(([, f]) => f.addedIn === undefined));
  for (const [name, k] of Object.entries(schema.kinds)) {
    if (k.addedIn !== undefined) continue;
    setOwn(kinds, name, {
      parents: k.parents.filter(
        (p) => p === ROOT || getOwn(schema.kinds, p)?.addedIn === undefined,
      ),
      fields: keep(k.fields),
      prefixes: keep(k.prefixes),
      bulk: k.bulk === true,
    });
  }
  view = { name: schema.name, version: schema.version, kinds };
  VIEWS.set(schema, view);
  const bound = BOUND.get(schema);
  if (bound) BOUND.set(view, bound);
  return view;
}

/** The major and minor of a version `MAJOR.MINOR` */
export function parseVersion(version: string): {
  /** The major version */
  major: number;
  /** The minor version */
  minor: number;
} | null {
  const m = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.exec(version);
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

/**
 * Whether a replica of the schema `replica` may work on a document of the schema `doc`: the same
 * name and the same major version (the minor versions may differ)
 */
export function isSameMajor(
  doc: { name: string; version: string },
  replica: { name: string; version: string },
): boolean {
  const a = parseVersion(doc.version);
  const b = parseVersion(replica.version);
  return doc.name === replica.name && a !== null && b !== null && a.major === b.major;
}

/** The schema of a field of a kind (an open field when the kind or the field is unknown) */
export function fieldSchemaOf(schema: Schema, kind: string, field: string): FieldSchema {
  let kinds = FIELD_SCHEMAS.get(schema);
  if (!kinds) {
    kinds = new Map();
    FIELD_SCHEMAS.set(schema, kinds);
  }
  let fields = kinds.get(kind);
  if (!fields) {
    fields = new Map();
    kinds.set(kind, fields);
  }
  let found = fields.get(field);
  if (!found) {
    found = readFieldSchema(schema, kind, field);
    fields.set(field, found);
  }
  return found;
}

/** The schema of a field, read from the schema of its kind */
function readFieldSchema(schema: Schema, kind: string, field: string): FieldSchema {
  const k = getOwn(rulesView(schema).kinds, kind);
  if (!k) return OPEN_FIELD;
  const exact = getOwn(k.fields, field);
  if (exact) return exact;
  let best: FieldSchema | undefined;
  let bestLength = -1;
  for (const [prefix, f] of Object.entries(k.prefixes ?? {})) {
    if (field.startsWith(prefix) && prefix.length > bestLength) {
      best = f;
      bestLength = prefix.length;
    }
  }
  return best ?? OPEN_FIELD;
}

/**
 * Whether the records of a kind are bulk: many records a sequencer that checks the small records
 * does not hold. A kind the schema does not name is bulk
 */
export function isBulkKind(schema: Schema, kind: string): boolean {
  const k = getOwn(rulesView(schema).kinds, kind);
  return !k || k.bulk === true;
}

/** The merge of a field */
export function mergeOf(schema: Schema, kind: string, field: string): FieldMerge {
  return fieldSchemaOf(schema, kind, field).merge ?? 'register';
}

/** Whether a kind is placed (a kind no schema names may be placed anywhere) */
export function isPlacedKind(schema: Schema, kind: string): boolean {
  const k = getOwn(rulesView(schema).kinds, kind);
  return !k || k.parents.length > 0;
}

/**
 * Whether a record of `kind` may be placed under a parent of `parentKind` (null for the root).
 * A kind no schema names may be placed under any parent, and any kind may be placed under one
 */
export function canPlace(schema: Schema, kind: string, parentKind: string | null): boolean {
  const view = rulesView(schema);
  const k = getOwn(view.kinds, kind);
  if (!k) return true;
  const name = parentKind ?? ROOT;
  if (parentKind !== null && !getOwn(view.kinds, parentKind)) return k.parents.length > 0;
  return k.parents.includes(name);
}

/** Whether a field name may be written (the names starting with `$` belong to the protocol) */
export function isFieldName(name: string): boolean {
  return isNameLength(name) && !name.startsWith('$');
}

/**
 * The most arrays and objects the value of a field, or of a member of a presence, nests (the
 * protocol, section 4): fewer than a value of Tabane may, since a message holds the value within
 * arrays and objects of its own
 */
export const MAX_FIELD_DEPTH = 24;

/** Whether the arrays and objects of a value nest at most `most` deep, the outermost counting 1 */
export function nestsWithin(v: Value, most: number): boolean {
  if (v === null || typeof v !== 'object') return true;
  if (Array.isArray(v)) {
    if (most <= 0) return false;
    // Without a function call for each number of the points of a shape
    for (const x of v as readonly Value[]) {
      if (typeof x === 'object' && x !== null && !nestsWithin(x, most - 1)) return false;
    }
    return true;
  }
  // A value of a kind of its own (a date, a reference, ...) holds no other
  const prototype = Object.getPrototypeOf(v);
  if (prototype !== Object.prototype && prototype !== null) return true;
  if (most <= 0) return false;
  for (const x of Object.values(v)) if (!nestsWithin(x as Value, most - 1)) return false;
  return true;
}

/** Whether a value has the type of a field, and nests no deeper than the value of a field may */
export function isValidFieldValue(f: FieldSchema, v: Value): boolean {
  if (!isValue(v) || !nestsWithin(v, MAX_FIELD_DEPTH)) return false;
  if (v === null) return f.nullable !== false;
  switch (f.type ?? 'any') {
    case 'any':
      return true;
    case 'string':
      return typeof v === 'string';
    case 'number':
      return typeof v === 'number';
    case 'boolean':
      return typeof v === 'boolean';
    case 'bigint':
      return v instanceof BigInteger;
    case 'decimal':
      return v instanceof Decimal;
    case 'bytes':
      return v instanceof Bytes;
    case 'date':
      return v instanceof CalendarDate;
    case 'time':
      return v instanceof TimeOfDay;
    case 'datetime':
      return v instanceof DateTime;
    case 'duration':
      return v instanceof Duration;
    case 'reference':
      return v instanceof Reference;
    case 'array':
      return Array.isArray(v);
    case 'object':
      if (typeof v !== 'object' || Array.isArray(v)) return false;
      // A plain object, not a value of a kind of its own (a date, a reference, ...)
      return Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null;
  }
}

/** The options of {@link checkSchema} */
export interface CheckSchemaOptions {
  /**
   * The extensions this implementation has: what they add is read with the schema from then on
   * ({@link extensionsOf}), and the members they add to a schema are checked. Those the schema
   * names in its `extensions` are needed to open the document
   */
  readonly extensions?: readonly Extension[];
}

/**
 * Binds to a schema the extensions given, and checks the members they add to it
 *
 * @throws TsuzuriError (`invalidSchema`) when a member an extension adds is not of its form
 */
function bindExtensions(schema: Schema, given: readonly Extension[]): void {
  if (given.length === 0) {
    BOUND.delete(schema);
    return;
  }
  const all = new Extensions(given);
  const members = schema as unknown as Readonly<Record<string, unknown>>;
  for (const e of all.list) {
    for (const [member, check] of Object.entries(e.schemaMembers ?? {})) {
      if (!Object.hasOwn(members, member)) continue;
      try {
        check(members[member]);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        throw new TsuzuriError('invalidSchema', `the member ${member} of a schema: ${why}`);
      }
    }
  }
  BOUND.set(schema, all);
}

/** Checks that a schema is well formed, and returns it */
export function checkSchema(schema: Schema, options: CheckSchemaOptions = {}): Schema {
  if (typeof schema.name !== 'string' || schema.name.length === 0) {
    throw new TsuzuriError('invalidSchema', 'a schema has a name');
  }
  const version = typeof schema.version === 'string' ? parseVersion(schema.version) : null;
  if (!version) throw new TsuzuriError('invalidSchema', 'a schema has a version MAJOR.MINOR');
  if (
    schema.coordinateSystem !== undefined &&
    (typeof schema.coordinateSystem !== 'string' || schema.coordinateSystem.length === 0)
  ) {
    throw new TsuzuriError('invalidSchema', 'the coordinate system of a schema is a name');
  }
  const ext = schema.extensions;
  if (ext !== undefined) {
    if (ext === null || typeof ext !== 'object' || Array.isArray(ext)) {
      throw new TsuzuriError('invalidSchema', 'the extensions of a schema are an object');
    }
    for (const [name, major] of Object.entries(ext)) {
      if (name.length === 0 || !Number.isSafeInteger(major) || major < 0) {
        throw new TsuzuriError(
          'invalidSchema',
          `the extension ${name} of a schema is a name with its major version as a number`,
        );
      }
    }
  }
  const since = (n: number | undefined, what: string) => {
    if (n !== undefined && (!Number.isInteger(n) || n < 1 || n > version.minor)) {
      throw new TsuzuriError(
        'invalidSchema',
        `${what}: since ${n} is not a minor version up to ${version.minor}`,
      );
    }
  };
  for (const [name, kind] of Object.entries(schema.kinds)) {
    since(kind.addedIn, name);
    for (const [f, fs] of [
      ...Object.entries(kind.fields ?? {}),
      ...Object.entries(kind.prefixes ?? {}),
    ]) {
      since(fs.addedIn, `${name}.${f}`);
    }
    if (name.length === 0 || name.startsWith('$'))
      throw new TsuzuriError('invalidSchema', `a bad kind name ${name}`);
    for (const p of kind.parents) {
      if (p !== ROOT && !getOwn(schema.kinds, p))
        throw new TsuzuriError('invalidSchema', `${name}: no kind ${p}`);
    }
    const all = [...Object.entries(kind.fields ?? {}), ...Object.entries(kind.prefixes ?? {})];
    for (const [field, f] of all) {
      if (field.length === 0 || field.startsWith('$')) {
        throw new TsuzuriError('invalidSchema', `${name}: a bad field name ${field}`);
      }
      if (f.points !== undefined && f.merge !== 'shape') {
        throw new TsuzuriError(
          'invalidSchema',
          `${name}.${field}: points belongs to a shape field`,
        );
      }
      if (f.axes !== undefined) {
        if (f.points === undefined) {
          throw new TsuzuriError(
            'invalidSchema',
            `${name}.${field}: axes belongs to a shape field of points`,
          );
        }
        if (typeof f.axes !== 'string' || f.axes.length === 0 || f.axes === f.points) {
          throw new TsuzuriError(
            'invalidSchema',
            `${name}.${field}: axes is a key other than that of the points`,
          );
        }
      }
    }
    if (kind.columns !== undefined) checkBlockColumns(name, kind);
  }
  bindExtensions(schema, options.extensions ?? []);
  return schema;
}

/** Checks the columns of a block of a kind */
function checkBlockColumns(name: string, kind: KindSchema): void {
  const bad = (what: string): never => {
    throw new TsuzuriError('invalidSchema', `${name}.columns${what}`);
  };
  const columns = kind.columns as BlockColumns;
  if (columns === null || typeof columns !== 'object' || Array.isArray(columns)) {
    bad(': not an object');
  }
  const isName = (v: unknown) => typeof v === 'string' && v.length > 0 && !v.startsWith('$');
  const fields: string[] = [];
  const prefixes: string[] = [];
  let shapes = 0;
  for (const [column, c] of Object.entries(columns)) {
    const at = `.${column}`;
    if (column.length === 0) bad(': a column of no name');
    if (c === null || typeof c !== 'object' || Array.isArray(c)) bad(`${at}: not an object`);
    const allowed: Record<BlockColumnType, readonly string[]> = {
      shape: ['type', 'field', 'name', 'others', 'closedDepth'],
      flag: ['type', 'field', 'inverted'],
      value: ['type', 'field', 'prefix'],
      struct: ['type', 'prefix'],
    };
    const members = getOwn(allowed, c.type);
    if (!members) bad(`${at}: not a type of column`);
    for (const m of Object.keys(c)) {
      if (!members?.includes(m)) bad(`${at}.${m}: not a member of a ${c.type} column`);
    }
    const byPrefix = c.type === 'struct' || (c.type === 'value' && c.prefix !== undefined);
    if (byPrefix) {
      if (!isName(c.prefix)) bad(`${at}.prefix: not a name`);
      if (c.field !== undefined) bad(`${at}: a field and a prefix`);
      prefixes.push(c.prefix as string);
      continue;
    }
    if (!isName(c.field)) bad(`${at}.field: not a name`);
    const field = c.field as string;
    fields.push(field);
    const f = getOwn(kind.fields, field);
    // A field merged as text is in a value or a struct column, as its string written whole
    if (f?.merge === 'text' && c.type !== 'value') {
      bad(`${at}.field: a field merged as text in a ${c.type} column`);
    }
    if (c.type === 'flag') {
      if (f?.type !== 'boolean') bad(`${at}.field: not a boolean field`);
      if (c.inverted !== undefined && typeof c.inverted !== 'boolean') {
        bad(`${at}.inverted: not a boolean`);
      }
    }
    if (c.type === 'shape') {
      shapes++;
      if (f?.merge !== 'shape') bad(`${at}.field: not a shape field`);
      for (const m of ['name', 'others'] as const) {
        if (c[m] === undefined) continue;
        if (f?.points === undefined) bad(`${at}.${m}: a field whose values are not objects`);
        if (typeof c[m] !== 'string' || (c[m] as string).length === 0)
          bad(`${at}.${m}: not a name`);
      }
      if (c.name !== undefined && c.name === f?.points) bad(`${at}.name: the key of the points`);
      if (c.others !== undefined && getOwn(columns, c.others)) {
        bad(`${at}.others: a column of the block`);
      }
      const closed = c.closedDepth;
      if (closed !== undefined) {
        if (closed === null || typeof closed !== 'object' || Array.isArray(closed)) {
          bad(`${at}.closedDepth: not an object`);
        }
        for (const [shape, depth] of Object.entries(closed)) {
          if (!Number.isInteger(depth) || depth < 1 || depth > 3) {
            bad(`${at}.closedDepth.${shape}: not a depth of 1 to 3`);
          }
        }
      }
    }
  }
  if (shapes > 1) bad(': two shape columns');
  if (new Set(fields).size !== fields.length) bad(': a field is two columns');
  for (const p of prefixes) {
    for (const q of prefixes) {
      if (p !== q && p.startsWith(q)) bad(`: the prefix ${q} starts the prefix ${p}`);
    }
    if (prefixes.indexOf(p) !== prefixes.lastIndexOf(p)) bad(`: the prefix ${p} is two columns`);
    for (const f of fields) {
      if (f.startsWith(p)) bad(`: the field ${f} starts with the prefix ${p}`);
    }
  }
}
