// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Records kept as columns of bytes: what is read is what was kept, bit by bit; a slot taken away
 * and given again shows nothing of the record before; the bytes do not grow with the times a
 * record is written
 */

import { encodeCanonicalValue, type Value } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { elementId, recordId } from '../src/ids.js';
import { RecordColumns, type RecordSide } from '../src/record-columns.js';
import type { Revision, Shape, ShapeElement } from '../src/shape.js';
import { namedKey, shapeFromValue, shapeValue } from '../src/shape.js';
import type { DocumentRecord } from '../src/store.js';

const A = '1AAAAAAAAAAAA';
const B = '1BBBBBBBBBBBB';

/** A small generator of numbers, the same for a seed */
function random(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}

function write(r: () => number): Revision {
  return {
    serial: Math.floor(r() * 1e6),
    writer: r() < 0.5 ? A : B,
    batchNumber: Math.floor(r() * 1000),
  };
}

function maybe<T>(r: () => number, make: () => T): T | null {
  return r() < 0.5 ? make() : null;
}

function coordinate(r: () => number): number {
  const k = r();
  if (k < 0.05) return -0;
  if (k < 0.1) return 0;
  return (r() - 0.5) * 360;
}

/** A shape of a polygon, its elements changed at random: tombstones, writes, other ids */
function shape(r: () => number, dims = 2): Shape {
  const rings = 1 + Math.floor(r() * 2);
  const value: Value[] = [];
  for (let k = 0; k < rings; k++) {
    const ring: Value[] = [];
    const n = 3 + Math.floor(r() * 6);
    for (let i = 0; i < n; i++) {
      const p: (number | null)[] = [];
      for (let d = 0; d < dims; d++) p.push(d === 2 && r() < 0.3 ? null : coordinate(r));
      ring.push(p);
    }
    value.push(ring);
  }
  const s = shapeFromValue({ type: 'Polygon', coordinates: value }, 'coordinates', A, 7) as Shape;
  const last = write(r);
  let i = 0;
  const visit = (node: ShapeElement) => {
    i++;
    const k = r();
    if (node.parent && k < 0.1) node.deleted = true;
    else if (k < 0.5) node.revision = last;
    else if (k < 0.55) node.revision = write(r);
    if (node.parent && r() < 0.05) {
      if (node.id) s.index.delete(node.id);
      node.id = elementId(B, 3, 100 + i);
      node.created = write(r);
      s.index.set(node.id, node);
    }
    for (const c of node.children ?? []) visit(c);
  };
  visit(s.root);
  if (r() < 0.3) s.named = new Map([[namedKey('example', 'a'), write(r)]]);
  return s;
}

function record(r: () => number, id: string): DocumentRecord {
  const fields = new Map<string, Value>([
    ['type', 'Polygon'],
    ['properties.name', `n${Math.floor(r() * 100)}`],
    ['style.color', { r: r(), g: 1, nested: [1, null, 'x'] }],
  ]);
  if (r() < 0.5) fields.set('visible', r() < 0.5);
  const writes = new Map<string, Revision>();
  if (r() < 0.7) writes.set('properties.name', write(r));
  if (r() < 0.3) writes.set('$place', write(r));
  return {
    id,
    kind: 'feature',
    fields,
    shapes: new Map([['geometry', shape(r, r() < 0.3 ? 3 : 2)]]),
    place: r() < 0.9 ? { parent: r() < 0.9 ? 'layer-1' : null, key: `a${r()}` } : null,
    deleted: r() < 0.1,
    created: write(r),
    base: maybe(r, () => write(r)),
    writes,
    block: r() < 0.5 ? 'block-1' : null,
  };
}

/** A shape as plain values, every element in the order of the walk */
function plainShape(s: Shape): unknown {
  const nodes: unknown[] = [];
  const visit = (n: ShapeElement) => {
    nodes.push({
      id: n.id,
      point: n.point?.map((x) => (x === null ? null : Object.is(x, -0) ? '-0' : x)) ?? null,
      deleted: n.deleted,
      created: n.created,
      last: n.revision,
      parent: n.parent ? (n.parent.id ?? 'root') : null,
      children: n.children?.length ?? null,
    });
    for (const c of n.children ?? []) visit(c);
  };
  visit(s.root);
  return {
    rest: s.rest === null ? null : [...encodeCanonicalValue(s.rest)],
    key: s.key,
    named: s.named ? [...s.named] : null,
    nodes,
    index: [...s.index.keys()].sort(),
  };
}

function plain(rec: DocumentRecord): unknown {
  return {
    id: rec.id,
    kind: rec.kind,
    fields: [...rec.fields].map(([k, v]) => [k, [...encodeCanonicalValue(v)]]),
    shapes: [...rec.shapes].map(([k, s]) => [k, plainShape(s)]),
    place: rec.place,
    deleted: rec.deleted,
    created: rec.created,
    base: rec.base,
    writes: [...rec.writes],
    block: rec.block,
  };
}

describe('records kept as columns', () => {
  it('reads every record as it was kept, bit by bit', () => {
    const r = random(1);
    const columns = new RecordColumns();
    const kept = new Map<string, DocumentRecord>();
    for (let i = 0; i < 400; i++) {
      const id = i % 7 === 0 ? `other-${i}` : recordId(i % 3 === 0 ? A : B, i * 37);
      const rec = record(r, id);
      kept.set(id, rec);
      columns.putRecord(id, rec);
    }
    expect(columns.size).toBe(kept.size);
    for (const [id, rec] of kept) {
      expect(columns.formOf(id)).toBe('record');
      expect(plain(columns.record(id) as DocumentRecord)).toEqual(plain(rec));
    }
    expect(new Set(columns.ids())).toEqual(new Set(kept.keys()));
  });

  it('keeps that there is no record, and the rows of blocks', () => {
    const columns = new RecordColumns();
    columns.putRecord(recordId(A, 1), undefined);
    columns.putBlockRow(recordId(A, 2), 'block-1', 12);
    expect(columns.formOf(recordId(A, 1))).toBe('none');
    expect(columns.record(recordId(A, 1))).toBeUndefined();
    expect(columns.has(recordId(A, 1))).toBe(true);
    expect(columns.blockRow(recordId(A, 2))).toEqual({ block: 'block-1', row: 12 });
    expect(columns.record(recordId(A, 2))).toBeUndefined();
  });

  it('reads a side with the points the row holds given back', () => {
    const r = random(2);
    const columns = new RecordColumns();
    for (let i = 0; i < 200; i++) {
      const id = recordId(A, i);
      const rec = record(r, id);
      const s = rec.shapes.get('geometry') as Shape;
      const side: RecordSide = {
        created: rec.created,
        base: rec.base,
        writes: rec.writes,
        block: rec.block,
        shapes: new Map([['geometry', s]]),
        elements: r() < 0.5 ? { writer: B, batchNumber: 4 } : null,
        values: r() < 0.5 ? new Map([['properties.x', [1, { a: 2 }]]]) : null,
        absent: r() < 0.5 ? new Set(['locked']) : null,
      };
      const rowPoints = i % 2 === 0;
      columns.putSide(id, side, rowPoints ? new Set(['geometry']) : undefined);
      const read = columns.side(id) as RecordSide;
      expect(read.created).toEqual(side.created);
      expect(read.writes).toEqual(side.writes);
      expect(read.elements).toEqual(side.elements);
      expect(read.absent).toEqual(side.absent);
      expect(read.values ? [...read.values] : null).toEqual(side.values ? [...side.values] : null);
      // The live points as the row gives them: the value of the shape without its tombstones
      const value = shapeValue(s) as { coordinates: Value };
      // A shape whose points the row holds is not read with the side
      expect(read.shapes?.get('geometry') === null).toBe(rowPoints);
      const got = rowPoints
        ? columns.sideShape(id, 'geometry', value.coordinates)
        : read.shapes?.get('geometry');
      expect(plainShape(got as Shape)).toEqual(plainShape(s));
    }
  });

  it('writes the head of a side again and keeps the rest', () => {
    const r = random(3);
    const columns = new RecordColumns();
    const id = recordId(A, 5);
    const rec = record(r, id);
    const s = rec.shapes.get('geometry') as Shape;
    columns.putSide(id, {
      created: rec.created,
      base: null,
      writes: new Map(),
      block: 'b',
      shapes: new Map([['geometry', s]]),
      elements: null,
      values: new Map([['properties.y', 3]]),
      absent: null,
    });
    const w = write(r);
    columns.putSideWrites(
      id,
      { created: rec.created, base: w, writes: new Map([['properties.n', w]]), block: 'b' },
      new Set(['type']),
    );
    const read = columns.side(id) as RecordSide;
    expect(read.base).toEqual(w);
    expect(read.shapes?.get('geometry')).not.toBeNull();
    expect([...read.writes]).toEqual([['properties.n', w]]);
    expect(read.absent).toEqual(new Set(['type']));
    expect([...(read.values ?? [])]).toEqual([['properties.y', 3]]);
    expect(plainShape(read.shapes?.get('geometry') as Shape)).toEqual(plainShape(s));
  });

  it('shows nothing of a record taken away in the slot given again', () => {
    const r = random(4);
    const columns = new RecordColumns();
    columns.putRecord(recordId(A, 1), record(r, recordId(A, 1)));
    expect(columns.delete(recordId(A, 1))).toBe(true);
    expect(columns.has(recordId(A, 1))).toBe(false);
    expect(columns.size).toBe(0);
    const rec = record(r, recordId(B, 2));
    columns.putRecord(recordId(B, 2), rec);
    expect(columns.has(recordId(A, 1))).toBe(false);
    expect([...columns.ids()]).toEqual([recordId(B, 2)]);
    expect(plain(columns.record(recordId(B, 2)) as DocumentRecord)).toEqual(plain(rec));
  });

  it('keeps fields by name, a field not there among them', () => {
    const columns = new RecordColumns();
    const fields = new Map<string, unknown>([
      ['geometry', { type: 'Point', coordinates: [1, -0] }],
      ['properties:x', undefined],
      ['style', { color: 'red' }],
    ]);
    columns.putFields('x', fields);
    const read = columns.fields('x') as Map<string, unknown>;
    expect([...read.keys()]).toEqual([...fields.keys()]);
    expect(read.has('properties:x')).toBe(true);
    expect(read.get('properties:x')).toBeUndefined();
    expect(Object.is((read.get('geometry') as { coordinates: number[] }).coordinates[1], -0)).toBe(
      true,
    );
  });

  it('does not grow with the times a record is written', () => {
    const r = random(5);
    const columns = new RecordColumns();
    for (let i = 0; i < 100; i++) columns.putRecord(recordId(A, i), record(r, recordId(A, i)));
    for (let k = 0; k < 200; k++) {
      for (let i = 0; i < 100; i++) columns.putRecord(recordId(A, i), record(r, recordId(A, i)));
    }
    const once = columns.bytes();
    for (let k = 0; k < 400; k++) {
      for (let i = 0; i < 100; i++) columns.putRecord(recordId(A, i), record(r, recordId(A, i)));
    }
    expect(columns.bytes()).toBeLessThanOrEqual(once * 2);
  });

  it('keeps the moves of every element of a shape as runs', () => {
    const columns = new RecordColumns();
    const last: Revision = { serial: 9, writer: B, batchNumber: 2 };
    const put = (i: number) => {
      const s = shapeFromValue(
        {
          type: 'Polygon',
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        },
        'coordinates',
        A,
        0,
      ) as Shape;
      for (const node of s.index.values()) node.revision = last;
      columns.putSide(
        recordId(A, i),
        {
          created: { serial: 1, writer: A, batchNumber: 0 },
          base: null,
          writes: new Map(),
          block: 'b',
          shapes: new Map([['geometry', s]]),
          elements: null,
          values: null,
          absent: null,
        },
        new Set(['geometry']),
      );
    };
    for (let i = 0; i < 20000; i++) put(i);
    // A slot (32 bytes), the head and one run: below a hundred bytes a record
    expect(columns.liveBytes() / 20000).toBeLessThan(90);
    // The room the buffers grow by is less than what they hold
    expect(columns.bytes()).toBeLessThan(columns.liveBytes() * 2);
  });
});
