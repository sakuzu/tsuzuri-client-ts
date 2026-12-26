// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Batches and their operations (the protocol, sections 6 and 7)
 */

import { encodeCanonicalValue, type Value } from '@sakuzu/tabane';
import { recordId } from './ids.js';
import { sha256 } from './sha256.js';

/** Where a record is: its parent (null for the root) and its key among the children */
export interface Place {
  /** The parent (null for the root) */
  readonly parent: string | null;
  /** The key among the children of the parent */
  readonly key: string;
}

/**
 * The condition of a restore (the protocol, section 8.4): the last write of the tombstone is the
 * write of that batch of that writer, the delete the restore takes back. A restore must carry
 * one, and no other operation may
 */
export interface Condition {
  /** The batch of the delete */
  readonly revision: {
    /** Its writer */
    readonly writer: string;
    /** Its number */
    readonly batchNumber: number;
  };
}

/** Makes a record */
export interface CreateOperation {
  /** The type of the operation */
  readonly type: 'create';
  /** The id of the record */
  readonly id: string;
  /** The kind of the record */
  readonly kind: string;
  /** Where it is placed (none for a kind that is not placed) */
  readonly place?: Place;
  /** Its fields by name */
  readonly fields?: Readonly<Record<string, Value>>;
}

/** Writes a field, or takes it away when there is no `value` */
export interface SetOperation {
  /** The type of the operation */
  readonly type: 'set';
  /** The id of the record */
  readonly id: string;
  /** The name of the field */
  readonly field: string;
  /** The value (the field is taken away when omitted) */
  readonly value?: Value;
}

/** Writes the place of a record */
export interface PlaceOperation {
  /** The type of the operation */
  readonly type: 'place';
  /** The id of the record */
  readonly id: string;
  /** The parent (null for the root) */
  readonly parent: string | null;
  /** The key among the children of the parent */
  readonly key: string;
}

/** Deletes a record (it becomes a tombstone that keeps its fields) */
export interface DeleteOperation {
  /** The type of the operation */
  readonly type: 'delete';
  /** The id of the record */
  readonly id: string;
}

/** Brings a deleted record back; always with a condition */
export interface RestoreOperation {
  /** The type of the operation */
  readonly type: 'restore';
  /** The id of the record */
  readonly id: string;
  /** The delete it takes back */
  readonly condition: Condition;
}

/** Makes a number field the larger of its value and this one */
export interface MaxOperation {
  /** The type of the operation */
  readonly type: 'max';
  /** The id of the record */
  readonly id: string;
  /** The name of the field */
  readonly field: string;
  /** The number: the field keeps the larger of it and its own */
  readonly value: number;
}

/**
 * Adds the rows of a block as records: an attach, named by the id of its first record (`writer`
 * and `first`, {@link attachName}). The same block may be attached under many names, and many
 * attaches may take the rows of one block, each a run of them
 */
export interface AttachOperation {
  /** The type of the operation */
  readonly type: 'attach';
  /** The name of the block (the SHA-256 of its bytes, in hex), whose rows give the values */
  readonly block: string;
  /** The kind of every row */
  readonly kind: string;
  /** The writer of the ids of the rows (the writer of the attach) */
  readonly writer: string;
  /** The serial of the id of the first row; row `i` has the serial `first + i` */
  readonly first: number;
  /** The number of rows */
  readonly count: number;
  /**
   * The number of the row of the block the first row is: row `i` holds the values of row `row + i`
   * of the block (0 when it is absent, which a writer does not write). The ids, the keys and the
   * name of the attach do not depend on it
   */
  readonly row?: number;
  /** The parent (null for the root) */
  readonly parent: string | null;
  /** The key of the attach; row `i` has the key `key + rowSuffix(i)` */
  readonly key: string;
}

/**
 * The name of an attach: the id of its first record, `writer`, `-` and `first` in base 32 (the
 * protocol, section 7.2)
 *
 * @throws TsuzuriError (`invalidInput`) when `writer` is not a writer id
 */
export function attachName(op: { readonly writer: string; readonly first: number }): string {
  return recordId(op.writer, op.first);
}

/**
 * Detaches an attach: its rows stay records, with what any writer wrote in them, and are no longer
 * live until an attach of the same name attaches them again
 */
export interface DetachOperation {
  /** The type of the operation */
  readonly type: 'detach';
  /** The name of the attach: the id of its first record */
  readonly attach: string;
}

/** Moves a point of a shape to a position */
export interface VertexMoveOperation {
  /** The type of the operation */
  readonly type: 'vertexMove';
  /** The id of the record */
  readonly id: string;
  /** The name of the field */
  readonly field: string;
  /** The id of the element */
  readonly element: string;
  /** The new point: x, y and a value or null per axis of the shape (the schema, section 1.6) */
  readonly at: readonly (number | null)[];
}

/**
 * Adds a point to a list of a shape, right after an element or right before one. An insert at the
 * root that names neither is applied only when the root holds no element, and is `missing`
 * otherwise (the protocol, section 8.8)
 */
export interface VertexInsertOperation {
  /** The type of the operation */
  readonly type: 'vertexInsert';
  /** The id of the record */
  readonly id: string;
  /** The name of the field */
  readonly field: string;
  /** The list (the root when omitted) */
  readonly in?: string;
  /** The element it goes right after (not with `before`) */
  readonly after?: string;
  /** The element it goes right before (not with `after`) */
  readonly before?: string;
  /** The id of the new point */
  readonly element: string;
  /** The numbers of the point */
  readonly at: readonly (number | null)[];
}

/** Deletes a point of a shape */
export interface VertexDeleteOperation {
  /** The type of the operation */
  readonly type: 'vertexDelete';
  /** The id of the record */
  readonly id: string;
  /** The name of the field */
  readonly field: string;
  /** The id of the element */
  readonly element: string;
}

/**
 * Adds a list (a ring, a part) to a list of a shape, right after an element or right before one,
 * as {@link VertexInsertOperation} adds a point
 */
export interface PartInsertOperation {
  /** The type of the operation */
  readonly type: 'partInsert';
  /** The id of the record */
  readonly id: string;
  /** The name of the field */
  readonly field: string;
  /** The id of the list it is put in (the root when omitted) */
  readonly in?: string;
  /** The id of the one it is put after */
  readonly after?: string;
  /** The id of the one it is put before */
  readonly before?: string;
  /** The id of the new list; the elements in it take the next numbers of the batch */
  readonly element: string;
  /** Its points: a list of points or of lists */
  readonly value: Value;
}

/** Deletes a list (a ring, a part) of a shape, and so every element in it */
export interface PartDeleteOperation {
  /** The type of the operation */
  readonly type: 'partDelete';
  /** The id of the record */
  readonly id: string;
  /** The name of the field */
  readonly field: string;
  /** The id of the element */
  readonly element: string;
}

/** Brings a deleted point back where it was; always with a condition */
export interface VertexRestoreOperation {
  /** The type of the operation */
  readonly type: 'vertexRestore';
  /** The id of the record */
  readonly id: string;
  /** The name of the field */
  readonly field: string;
  /** The id of the element */
  readonly element: string;
  /** The delete it takes back */
  readonly condition: Condition;
}

/** Brings a deleted list back where it was, with what was in it; always with a condition */
export interface PartRestoreOperation {
  /** The type of the operation */
  readonly type: 'partRestore';
  /** The id of the record */
  readonly id: string;
  /** The name of the field */
  readonly field: string;
  /** The id of the element */
  readonly element: string;
  /** The delete it takes back */
  readonly condition: Condition;
}

/**
 * Adds characters to a text field (the protocol, section 7.5): right after the character `after`,
 * right before the character `before`, or at the start of the text with neither. The new
 * characters are the code points of `text`; the first has the id `character`, of the writer and
 * the batch of the operation, and the others the numbers that follow
 */
export interface TextInsertOperation {
  /** The type of the operation */
  readonly type: 'textInsert';
  /** The id of the record */
  readonly id: string;
  /** The name of the field */
  readonly field: string;
  /** The id of the one it is put after */
  readonly after?: string;
  /** The id of the one it is put before */
  readonly before?: string;
  /** The id of the first new character */
  readonly character: string;
  /** The characters to add: a non-empty string */
  readonly text: string;
}

/** Deletes characters of a text field (the protocol, section 7.5): each becomes a tombstone */
export interface TextDeleteOperation {
  /** The type of the operation */
  readonly type: 'textDelete';
  /** The id of the record */
  readonly id: string;
  /** The name of the field */
  readonly field: string;
  /** The ids of the characters */
  readonly characters: readonly string[];
}

/**
 * Brings back characters of a text field from their tombstones (the protocol, section 7.5): each
 * whose revision is the delete its condition names
 */
export interface TextRestoreOperation {
  /** The type of the operation */
  readonly type: 'textRestore';
  /** The id of the record */
  readonly id: string;
  /** The name of the field */
  readonly field: string;
  /** The ids of the characters */
  readonly characters: readonly string[];
  /** The delete it takes back */
  readonly condition: Condition;
}

/**
 * The records an operation of many records names (the protocol, section 7.6): rows of attaches and
 * other records
 */
export interface Selection {
  /**
   * The rows of attaches: the name of an attach (the id of its first record) and its rows, each a
   * row number or a run of rows `[first, count]`
   */
  readonly rows?: readonly (readonly [string, readonly (number | readonly [number, number])[]])[];
  /** The other records, by id */
  readonly ids?: readonly string[];
}

/**
 * Writes one value to a field of every record of its selection, as a `set` of each, or takes the
 * field away from each when there is no `value` (the protocol, section 7.6)
 */
export interface SetManyOperation {
  /** The type of the operation */
  readonly type: 'setMany';
  /** The records it names */
  readonly selection: Selection;
  /** The name of the field */
  readonly field: string;
  /** The value (the field is taken away when omitted) */
  readonly value?: Value;
}

/**
 * Deletes every record of its selection, as a `delete` of each (the protocol, section 7.6): a
 * writer deletes many records in one operation whatever their number
 */
export interface DeleteManyOperation {
  /** The type of the operation */
  readonly type: 'deleteMany';
  /** The records it names */
  readonly selection: Selection;
}

/**
 * Brings back every record of its selection whose tombstone has as its revision the delete its
 * condition names, as a `restore` of each with that condition (the protocol, section 7.6); always
 * with a condition
 */
export interface RestoreManyOperation {
  /** The type of the operation */
  readonly type: 'restoreMany';
  /** The records it names */
  readonly selection: Selection;
  /** The delete it takes back */
  readonly condition: Condition;
}

/** Replaces the whole document with a snapshot (a server's writer only) */
export interface ReplaceOperation {
  /** The type of the operation */
  readonly type: 'replace';
  /** The name of the snapshot */
  readonly snapshot: string;
}

/**
 * Moves the document to a new major version of its schema under the same document id (a server's
 * writer only; the protocol, section 7.4): the state becomes that of the snapshot, changed to the
 * new major version, and every target keeps the last write the snapshot holds
 */
export interface MigrateOperation {
  /** The type of the operation */
  readonly type: 'migrate';
  /** The name of the snapshot */
  readonly snapshot: string;
  /** The name of the schema of the document and its new major version, `MAJOR.MINOR` */
  readonly schema: {
    /** The name of the schema */
    readonly name: string;
    /** The new version */
    readonly version: string;
  };
}

/** An operation */
export type Operation =
  | CreateOperation
  | SetOperation
  | PlaceOperation
  | DeleteOperation
  | RestoreOperation
  | MaxOperation
  | AttachOperation
  | DetachOperation
  | VertexMoveOperation
  | VertexInsertOperation
  | VertexDeleteOperation
  | PartInsertOperation
  | PartDeleteOperation
  | VertexRestoreOperation
  | PartRestoreOperation
  | TextInsertOperation
  | TextDeleteOperation
  | TextRestoreOperation
  | SetManyOperation
  | DeleteManyOperation
  | RestoreManyOperation
  | ReplaceOperation
  | MigrateOperation;

/**
 * What a batch is for, among those the protocol names (a product may use others). The purpose
 * does not change how a batch is applied
 */
export type BatchPurpose = 'edit' | 'undo' | 'redo' | 'import' | 'setup' | 'job' | (string & {});

/** A batch as its writer sends it */
export interface Batch {
  /** The writer */
  readonly writer: string;
  /** The batch number: its number among the batches of the writer, from 1 */
  readonly batchNumber: number;
  /** The last serial the writer had applied when it made the batch */
  readonly seen: number;
  /** What the batch is for */
  readonly purpose: BatchPurpose;
  /** The operations, applied in their order */
  readonly operations: readonly Operation[];
  /**
   * The writer ids the instance of the writer had before this one, when it made the batch again
   * under a new writer id (the protocol, section 11.5). The rules of the protocol read their form
   * only. Absent for none
   */
  readonly previousWriters?: readonly string[];
}

/** A batch with the serial the sequencer gave it */
export interface SequencedBatch extends Batch {
  /** The serial the sequencer gave it */
  readonly serial: number;
}

/**
 * The digest of a batch (the protocol, section 6.1): the SHA-256 of the canonical bytes of the
 * object of its members `writer`, `batchNumber`, `seen`, `purpose`, `operations`, and of
 * `previousWriters` and the members an extension adds to a batch when it has them, in the readable
 * form. `time` and what the sequencer adds are not taken
 *
 * @param members - The names of the members the extensions add to a batch (none when omitted)
 */
export function batchDigest(b: Batch, members: Iterable<string> = []): Uint8Array {
  const body: Record<string, Value> = {
    writer: b.writer,
    batchNumber: b.batchNumber,
    seen: b.seen,
    purpose: b.purpose,
    operations: b.operations as unknown as Value,
  };
  if (b.previousWriters !== undefined) body.previousWriters = [...b.previousWriters];
  const all = b as unknown as Readonly<Record<string, Value | undefined>>;
  for (const m of members) {
    const v = all[m];
    if (v !== undefined && !Object.hasOwn(body, m)) body[m] = v;
  }
  return sha256(encodeCanonicalValue(body));
}
