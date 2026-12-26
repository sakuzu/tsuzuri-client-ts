// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The axes of a shape: which of z and m each of its points has beside x and y (the schema, section
 * 1.6), and where they are in a point of a row of a block (section 1.5)
 */

import type { CoordinateDimensions, Value, ValueObject } from '@sakuzu/tabane';
import type { FieldSchema } from './schema.js';
import { isFinitePoint, isPoint } from './shape.js';

function isObject(v: unknown): v is ValueObject {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * What the points of a value of a shape field must be (the schema, section 1.6): null for a
 * field without axes (any number of finite numbers), else the number of axes beyond x and y the
 * value names, -1 when the key of its axes is malformed
 *
 * @param rest - The value, or the object of a value without its points (the key of the axes is
 *   one of its other keys)
 */
export function axesCount(f: FieldSchema, rest: Value | null): number | null {
  if (f.axes === undefined) return null;
  if (!isObject(rest)) return -1;
  if (!Object.hasOwn(rest, f.axes)) return 0;
  const axes = rest[f.axes];
  if (!isObject(axes)) return -1;
  const keys = Object.keys(axes);
  if (keys.length === 0) return -1;
  for (const k of keys) {
    const name = axes[k];
    if ((k !== 'z' && k !== 'm') || typeof name !== 'string' || name.length === 0) return -1;
  }
  return keys.length;
}

/** Whether a point fits the axes of its shape ({@link axesCount}) */
export function pointFits(point: readonly (number | null)[], count: number | null): boolean {
  if (count === null) return isFinitePoint(point as Value);
  if (count < 0 || point.length !== 2 + count) return false;
  return point.every((x, i) => (x === null ? i >= 2 : Number.isFinite(x)));
}

/**
 * Whether every point of nested lists of points fits the axes of its shape ({@link axesCount}). No
 * points fit a malformed key, not even none
 */
export function pointsFit(points: Value, count: number | null): boolean {
  if (count === -1) return false;
  if (isPoint(points)) return pointFits(points, count);
  return (points as readonly Value[]).every((x) => pointsFit(x, count));
}

/** The axes of a shape as its value holds them (undefined when the field or the value has none) */
export function axesValueOf(f: FieldSchema, rest: ValueObject | null): Value | undefined {
  if (f.axes === undefined || rest === null || !Object.hasOwn(rest, f.axes)) return undefined;
  return rest[f.axes];
}

/**
 * The dimensions of the points of a value of a field of axes: x and y, then z and m when the key of
 * its axes names them. The key is one {@link axesCount} takes
 *
 * @param axes - The value of the key (undefined for a value without it)
 */
export function dimensionsOfAxes(axes: Value | undefined): CoordinateDimensions {
  if (axes === undefined) return 'xy';
  const z = Object.hasOwn(axes as ValueObject, 'z');
  const m = Object.hasOwn(axes as ValueObject, 'm');
  return z ? (m ? 'xyzm' : 'xyz') : m ? 'xym' : 'xy';
}
