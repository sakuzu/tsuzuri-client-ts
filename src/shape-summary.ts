// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The summary of a shape: its elements with their ids, tombstones and last writes as one value (the
 * protocol, section 8.11), as the summary of a state holds it (`summary.ts`) and a row of a snapshot
 * a shape its columns do not hold (`block-rows.ts`)
 */

import type { ValueObject } from '@sakuzu/tabane';
import { TsuzuriError } from './errors.js';
import { type Extensions, NO_EXTENSIONS } from './extension.js';
import {
  namedKey,
  namedOfKey,
  type Revision,
  type Shape,
  type ShapeElement,
  shapeRoot,
  walk,
} from './shape.js';
import { compareUtf8, getOwn, setOwn } from './util.js';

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

/** A revision as a summary writes it */
export function tuple(w: Revision): RevisionTuple {
  return [w.serial, w.writer, w.batchNumber];
}

/** The revision a summary writes */
export function write(t: RevisionTuple): Revision {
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
