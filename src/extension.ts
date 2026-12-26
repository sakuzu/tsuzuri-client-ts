// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * What an extension adds to the protocol (the protocol, section 22), as this client reads it
 *
 * The protocol names no extension, and neither does this client: an extension is described to it
 * by an {@link Extension}, given to `checkSchema` with the schema of a document that names it
 * in its `extensions`, and to the compact form. The client then reads and writes what the
 * extension adds:
 *
 * - the members it adds to a batch, which the digest of the batch takes, and the members a
 *   sequencer adds to a batch when it takes it
 * - the numbers of the compact form of the members it adds, and the members of its operations
 *   that hold ids
 * - the members it adds to a schema, with their check
 * - revisions by names it adds to a shape: a member of the summary of the shape, and a cell of a
 *   row of a snapshot for each name
 * - a capability that names it (its name)
 */

import { TsuzuriError } from './errors.js';

/** What an id of a member of an operation is */
export type IdKind = 'record' | 'element' | 'writer';

/** What the compact form reads of an operation an extension adds */
export interface ExtensionOperation {
  /** The members that hold ids, each with the kind of the id it holds */
  readonly ids?: readonly (readonly [member: string, kind: IdKind])[];
  /** Whether its member `selection` is a selection (the protocol, section 7.6) */
  readonly selection?: boolean;
  /**
   * The members that hold a list of objects, each of which has a member `selection` that is a
   * selection
   */
  readonly selectionLists?: readonly string[];
}

/**
 * Revisions by names an extension adds to a shape (the protocol, section 22): the summary of the
 * shape holds them in one member, by their names, and a row of a snapshot holds each in a cell of
 * its own. A whole write of the field keeps them, and a replace is the last write of each
 */
export interface ShapeRevisions {
  /** The member of the summary of a shape that holds them (a name the protocol does not use) */
  readonly member: string;
  /** The cell of a row of a snapshot that holds the revision of a name (a name of `$`) */
  cellOf(name: string): string;
  /** The name a cell holds the revision of (undefined for a cell that is not one of them) */
  nameOf(cell: string): string | undefined;
}

/** An extension, as this client reads what it adds */
export interface Extension {
  /** Its name: the capability a sequencer names, and the name a schema names in `extensions` */
  readonly name: string;
  /** The major version of it this description is of */
  readonly major: number;
  /** The members it adds to a batch, which the digest of the batch takes */
  readonly batchMembers?: readonly string[];
  /** The members a sequencer adds to a batch when it takes it */
  readonly stampedMembers?: readonly string[];
  /**
   * The numbers of the compact form of the members it adds (the protocol, section 11.8: 62 and 69
   * to 78)
   */
  readonly memberNumbers?: Readonly<Record<string, number>>;
  /** Of the members it adds, those whose values hold members named by numbers */
  readonly structures?: readonly string[];
  /** The operations it adds, by their type */
  readonly operations?: Readonly<Record<string, ExtensionOperation>>;
  /**
   * The members it adds to a schema, each with its check: the check throws when the value of the
   * member is not of its form
   */
  readonly schemaMembers?: Readonly<Record<string, (value: unknown) => void>>;
  /** The revisions by names it adds to a shape */
  readonly shapeRevisions?: ShapeRevisions;
}

/** The numbers the compact form leaves to extensions (the protocol, section 11.8) */
export const EXTENSION_NUMBERS: readonly number[] = Object.freeze([
  62, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78,
]);

function invalid(message: string): TsuzuriError {
  return new TsuzuriError('invalidInput', message);
}

/**
 * Extensions together: what each adds, checked so that two of them do not give one name or one
 * number
 */
export class Extensions {
  /** The extensions */
  readonly list: readonly Extension[];
  /** The members of a batch the digest takes */
  readonly batchMembers: readonly string[];
  /** The members a sequencer adds to a batch */
  readonly stampedMembers: readonly string[];
  /** The numbers of the members the extensions add */
  readonly memberNumbers: ReadonlyMap<string, number>;
  /** The members whose values hold members named by numbers */
  readonly structures: ReadonlySet<string>;
  /** The operations the extensions add, by their type */
  readonly operations: ReadonlyMap<string, ExtensionOperation>;
  /** The revisions by names the extensions add to a shape, by their member */
  readonly shapeRevisions: ReadonlyMap<string, ShapeRevisions>;

  /**
   * @throws TsuzuriError (`invalidInput`) when two extensions have one name, give one number or
   *   add one member, operation or member of a shape, or when a number is not one the compact form
   *   leaves to extensions
   */
  constructor(list: readonly Extension[]) {
    const names = new Set<string>();
    const batch: string[] = [];
    const stamped: string[] = [];
    const numbers = new Map<string, number>();
    const taken = new Set<number>();
    const structures = new Set<string>();
    const operations = new Map<string, ExtensionOperation>();
    const shapes = new Map<string, ShapeRevisions>();
    for (const e of list) {
      if (typeof e.name !== 'string' || e.name.length === 0 || names.has(e.name)) {
        throw invalid(`an extension without a name of its own: ${e.name}`);
      }
      if (!Number.isSafeInteger(e.major) || e.major < 0) {
        throw invalid(`the extension ${e.name} has no major version`);
      }
      names.add(e.name);
      for (const m of e.batchMembers ?? []) batch.push(m);
      for (const m of e.stampedMembers ?? []) stamped.push(m);
      for (const [m, n] of Object.entries(e.memberNumbers ?? {})) {
        if (!EXTENSION_NUMBERS.includes(n) || taken.has(n) || numbers.has(m)) {
          throw invalid(`the extension ${e.name} gives the member ${m} the number ${n}`);
        }
        taken.add(n);
        numbers.set(m, n);
      }
      for (const m of e.structures ?? []) structures.add(m);
      for (const [type, op] of Object.entries(e.operations ?? {})) {
        if (operations.has(type)) throw invalid(`two extensions add the operation ${type}`);
        operations.set(type, op);
      }
      const s = e.shapeRevisions;
      if (s) {
        if (shapes.has(s.member)) throw invalid(`two extensions add ${s.member} to a shape`);
        shapes.set(s.member, s);
      }
    }
    if (new Set(batch).size !== batch.length || new Set(stamped).size !== stamped.length) {
      throw invalid('two extensions add one member to a batch');
    }
    this.list = Object.freeze([...list]);
    this.batchMembers = Object.freeze(batch);
    this.stampedMembers = Object.freeze(stamped);
    this.memberNumbers = numbers;
    this.structures = structures;
    this.operations = operations;
    this.shapeRevisions = shapes;
  }

  /** The extension of a name (undefined when there is none) */
  get(name: string): Extension | undefined {
    return this.list.find((e) => e.name === name);
  }

  /** The revisions by names of a cell of a row of a snapshot, and its name (undefined: none) */
  getCell(cell: string):
    | {
        /** The revisions it is of */
        readonly revisions: ShapeRevisions;
        /** The name of the revision */
        readonly name: string;
      }
    | undefined {
    for (const revisions of this.shapeRevisions.values()) {
      const name = revisions.nameOf(cell);
      if (name !== undefined) return { revisions, name };
    }
    return undefined;
  }
}

/** No extension */
export const NO_EXTENSIONS: Extensions = new Extensions([]);
