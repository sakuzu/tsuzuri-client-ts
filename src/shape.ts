// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Shapes: the value of a field merged point by point (the protocol, section 5.4)
 *
 * A shape is nested lists whose leaves are points. A point is a non-empty array of numbers and
 * nulls (a null where the point has no value of an axis: the schema, section 1.6); whether a point
 * fits the axes of its shape is a check of the rules (`apply.ts`). A list is an array of points or
 * of lists. Every element (a point, or a list below the root) has an id, so that two writers can
 * move, add and delete different points of one shape and both keep what they did.
 *
 * - The root is a list without an id, or a single point (a shape of one point), which is
 *   element 0. Every root is made by {@link shapeRoot}
 * - The elements a whole write of the field made are numbered in the order of a walk that
 *   visits a list before its elements: the ids `(writer, batch, i)` of that write. The elements
 *   of a row of a block have the batch number 0. No id is stored for them
 * - An element added later has the id its operation gives it
 * - A deleted element stays as a tombstone, so that an element added after or before it keeps
 *   its place. A whole write of the field keeps none of the elements before it
 */

import type { Value, ValueObject } from '@sakuzu/tabane';
import { elementId } from './ids.js';

/**
 * The revision of a target (the protocol, section 5.5): the serial, the writer and the batch
 * number of the write that last changed it
 */
export interface Revision {
  /** The serial of the batch */
  readonly serial: number;
  /** Its writer */
  readonly writer: string;
  /** Its number */
  readonly batchNumber: number;
}

/** An element of a shape */
export interface ShapeElement {
  /** The id (null for the root list) */
  id: string | null;
  /** The numbers of a point, null where it has no value of an axis (null for a list) */
  point: (number | null)[] | null;
  /** The elements of a list (null for a point) */
  children: ShapeElement[] | null;
  /** Whether it was deleted (a tombstone) */
  deleted: boolean;
  /** The write that added it (null for an element of the whole write) */
  created: Revision | null;
  /** The last write of it after it was made (null when none) */
  revision: Revision | null;
  /** The list it is in (null for the root) */
  parent: ShapeElement | null;
}

/** The merged state of a shape field */
export interface Shape {
  /**
   * The rest of the value: the object whose `points` key holds the points, with that key left
   * out, or null when the value is the points itself
   */
  rest: ValueObject | null;
  /** The key of the object that holds the points (null when the value is the points) */
  key: string | null;
  /** The root: a list, or a single point */
  root: ShapeElement;
  /** The elements by id */
  index: Map<string, ShapeElement>;
  /**
   * The revisions by names extensions add to the shape (the protocol, section 22), each by the
   * member of the summary of the shape that holds it and its name ({@link namedKey}); null when
   * there is none. They are of the field, not of its value: a whole write leaves them
   */
  named: Map<string, Revision> | null;
}

/** The key of a revision by name of a shape ({@link Shape.named}): its member, then its name */
export function namedKey(member: string, name: string): string {
  return `${member}\u0000${name}`;
}

/** The member and the name of a key of a revision by name of a shape */
export function namedOfKey(key: string): {
  /** The member */
  readonly member: string;
  /** The name */
  readonly name: string;
} {
  const at = key.indexOf('\u0000');
  return { member: key.slice(0, at), name: key.slice(at + 1) };
}

/**
 * Whether a value has the form of a point: a non-empty array of finite numbers and nulls (the
 * protocol, section 8.2). Whether it fits the axes of its shape is checked apart
 */
export function isPoint(v: Value): v is readonly (number | null)[] {
  if (!Array.isArray(v)) return false;
  const a = v as readonly Value[];
  return a.length > 0 && a.every((x) => x === null || Number.isFinite(x));
}

/** Whether a value is a point of finite numbers only, of no null */
export function isFinitePoint(v: Value): v is readonly number[] {
  if (!Array.isArray(v)) return false;
  const a = v as readonly Value[];
  return a.length > 0 && a.every((x) => typeof x === 'number' && Number.isFinite(x));
}

/** Whether a value is nested lists of points (or a single point) */
export function isPoints(v: Value): boolean {
  if (!Array.isArray(v)) return false;
  if (isPoint(v)) return true;
  return (v as readonly Value[]).every((x) => Array.isArray(x) && isPoints(x));
}

/** Whether a value is a list (not a point) of nested lists of points */
export function isPointList(v: Value): boolean {
  return Array.isArray(v) && !isPoint(v) && isPoints(v);
}

/** The points of a value of a shape field (undefined when the value is not a shape) */
export function pointsOf(v: Value, key: string | null): Value | undefined {
  if (key === null) return isPoints(v) ? v : undefined;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as ValueObject;
  if (!Object.hasOwn(o, key) || !isPoints(o[key])) return undefined;
  return o[key];
}

/**
 * Builds the elements of nested lists of points, numbering the elements from `next` with the ids
 * `id(n)`; returns the node and the next number
 */
export function buildElements(
  v: Value,
  parent: ShapeElement | null,
  id: ((n: number) => string) | null,
  next: number,
  created: Revision | null,
  index: Map<string, ShapeElement>,
): { node: ShapeElement; next: number } {
  let n = next;
  const nodeId = id ? id(n++) : null;
  const node: ShapeElement = {
    id: nodeId,
    point: null,
    children: null,
    deleted: false,
    created,
    revision: null,
    parent,
  };
  if (nodeId !== null) index.set(nodeId, node);
  if (isPoint(v)) {
    node.point = [...(v as readonly (number | null)[])];
    return { node, next: n };
  }
  // Made of its size: a shape is kept as long as its record
  const list = v as readonly Value[];
  const children = new Array<ShapeElement>(list.length);
  for (let i = 0; i < list.length; i++) {
    const built = buildElements(list[i] as Value, node, id ?? null, n, created, index);
    children[i] = built.node;
    n = built.next;
  }
  node.children = children;
  return { node, next: n };
}

/**
 * The root of a shape: a list without an id, or a single point that is element 0 of the write
 * that made the field whole (the protocol, sections 3.3 and 5.4). Every root of a shape is made
 * here, from a whole write ({@link shapeFromValue}) and from a summary (`summary.ts`). A root list
 * has no id: an insert names the elements of the list, and an insert at the root that names none
 * is applied only when the root holds no element (the protocol, section 8.8)
 *
 * @param point - The numbers of a root point, or null for a root list
 * @param id - The element id of a root point (ignored for a root list)
 */
export function shapeRoot(
  point: readonly (number | null)[] | null,
  id: string | null,
  index: Map<string, ShapeElement>,
): ShapeElement {
  const root: ShapeElement = {
    id: point === null ? null : id,
    point: point === null ? null : [...point],
    children: point === null ? [] : null,
    deleted: false,
    created: null,
    revision: null,
    parent: null,
  };
  if (root.id !== null) index.set(root.id, root);
  return root;
}

/** The shape of a whole value written by `writer` in its batch `batch` */
export function shapeFromValue(
  v: Value,
  key: string | null,
  writer: string,
  batchNumber: number,
): Shape | null {
  const points = pointsOf(v, key);
  if (points === undefined) return null;
  const index = new Map<string, ShapeElement>();
  const id = (n: number) => elementId(writer, batchNumber, n);
  let root: ShapeElement;
  if (isPoint(points)) {
    root = shapeRoot(points, id(0), index);
  } else {
    root = shapeRoot(null, null, index);
    let n = 0;
    const list = points as readonly Value[];
    const children = new Array<ShapeElement>(list.length);
    for (let i = 0; i < list.length; i++) {
      const built = buildElements(list[i] as Value, root, id, n, null, index);
      children[i] = built.node;
      n = built.next;
    }
    root.children = children;
  }
  let rest: ValueObject | null = null;
  if (key !== null) {
    const others: Record<string, Value> = { ...(v as ValueObject) };
    delete others[key];
    rest = others;
  }
  return { rest, key, root, index, named: null };
}

/** The live points of a node as nested arrays */
function nodeValue(node: ShapeElement): Value {
  if (node.point) return [...node.point];
  const out: Value[] = [];
  for (const c of node.children ?? []) if (!c.deleted) out.push(nodeValue(c));
  return out;
}

/** The value of a shape field as readers see it */
export function shapeValue(shape: Shape): Value {
  const points = nodeValue(shape.root);
  if (shape.key === null) return points;
  return { ...(shape.rest ?? {}), [shape.key]: points };
}

/** Whether a node or a list it is in was deleted; returns the deleted one (null when live) */
export function deletedAncestor(node: ShapeElement): ShapeElement | null {
  for (let n: ShapeElement | null = node; n; n = n.parent) if (n.deleted) return n;
  return null;
}

/** The elements of a shape in the order of the walk (a list before its elements), root first */
export function walk(shape: Shape): ShapeElement[] {
  const out: ShapeElement[] = [];
  const visit = (n: ShapeElement) => {
    out.push(n);
    for (const c of n.children ?? []) visit(c);
  };
  visit(shape.root);
  return out;
}

/** A deep copy of a shape */
export function cloneShape(shape: Shape): Shape {
  const index = new Map<string, ShapeElement>();
  const copy = (n: ShapeElement, parent: ShapeElement | null): ShapeElement => {
    const c: ShapeElement = {
      id: n.id,
      point: n.point ? [...n.point] : null,
      children: null,
      deleted: n.deleted,
      created: n.created,
      revision: n.revision,
      parent,
    };
    if (n.id !== null) index.set(n.id, c);
    if (n.children) c.children = n.children.map((x) => copy(x, c));
    return c;
  };
  return {
    rest: shape.rest,
    key: shape.key,
    root: copy(shape.root, null),
    index,
    named: shape.named && new Map(shape.named),
  };
}

/** The number of ids a value takes when it is added as one element (itself and every element in it) */
export function elementCount(v: Value): number {
  if (isPoint(v)) return 1;
  let n = 1;
  for (const c of v as readonly Value[]) n += elementCount(c);
  return n;
}
