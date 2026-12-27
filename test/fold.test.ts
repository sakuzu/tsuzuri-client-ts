// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Folding the records of a state into columns: the document stays what it is, whatever is written
 * between two folds, and the pages do not grow with what was written over
 */

import { readFileSync } from 'node:fs';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { readPage, type Value, valueFromJSON, writePage } from '@sakuzu/tabane';
import { describe, expect, it, vi } from 'vitest';
import { applyBatch } from '../src/apply.js';
import type { Operation } from '../src/batch.js';
import { elementId, parseElementId, recordId } from '../src/ids.js';
import { RowBlockReader } from '../src/row-block-reader.js';
import { RowBlockRows } from '../src/row-block-rows.js';
import { checkSchema, ROOT as DOCUMENT_ROOT, type Schema } from '../src/schema.js';
import { shapeValue } from '../src/shape.js';
import { SnapshotRowsIndex } from '../src/snapshot-rows-index.js';
import {
  type DocumentRecord,
  MemoryRulesState,
  orderedChildren,
  valueOfField,
} from '../src/store.js';
import { summarize, summaryDigest } from '../src/summary.js';
import { A, B, ruleVectorFiles, S, vectorSchema } from './scenarios/common.js';
import { blockRowsOf } from './support/block-rows.js';
import { resultJson, type Vector } from './vector-runner.js';

/** The rows no page can be written of, by their ids */
const refused = vi.hoisted(() => new Set<string>());
vi.mock('@sakuzu/tabane', async (original) => {
  const actual = await original<typeof import('@sakuzu/tabane')>();
  const write: typeof actual.writePage = (options) => {
    if (options.rows.some((r) => refused.has(r.id))) throw new Error('no page');
    return actual.writePage(options);
  };
  return { ...actual, writePage: write };
});

/** Collects the garbage */
async function collect(): Promise<void> {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  // What a task read of a weak reference is held until the task ends
  await new Promise((resolve) => setTimeout(resolve, 0));
  gc();
}

/** A random number generator of a seed (mulberry32) */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A document of layers, and of figures with a column of every type */
const SCHEMA: Schema = checkSchema({
  name: 'example.fold',
  version: '1.0',
  kinds: {
    layer: { parents: [DOCUMENT_ROOT], fields: { name: { type: 'string' } } },
    figure: {
      parents: ['layer', 'figure'],
      bulk: true,
      fields: {
        geometry: {
          type: 'object',
          merge: 'shape',
          points: 'coordinates',
          axes: 'axes',
        },
        locked: { type: 'boolean' },
        note: { type: 'string', merge: 'text' },
        count: { type: 'number', merge: 'max' },
      },
      prefixes: { 'p.': {}, 's.': {} },
      columns: {
        geometry: {
          type: 'shape',
          field: 'geometry',
          name: 'type',
          others: 'geometryKeys',
          closedDepth: { Polygon: 1 },
        },
        locked: { type: 'flag', field: 'locked' },
        style: { type: 'value', prefix: 's.' },
        properties: { type: 'struct', prefix: 'p.' },
      },
    },
  },
} as Schema);

const LAYERS = [recordId(S, 1), recordId(S, 2)];

/** Folds until nothing is left to fold */
function foldAll(state: MemoryRulesState, schema: Schema): void {
  for (let n = 0; state.foldRecords(schema); n++) {
    if (n > 10_000) throw new Error('the folding does not end');
  }
  expect(state.foldRecords(schema)).toBe(false);
}

/** A shape at random, of points of any number of axes */
function geometry(r: () => number): Value {
  const axes: Record<string, Value> | undefined = (
    [undefined, { z: 'height' }, { m: 'time' }, { z: 'height', m: 'time' }] as const
  )[Math.floor(r() * 4)];
  const more = axes ? Object.keys(axes).length : 0;
  const point = () => [
    Math.round(r() * 1e6) / 1e4,
    r(),
    ...Array.from({ length: more }, () => (r() < 0.2 ? null : Math.floor(r() * 9))),
  ];
  const points = (n: number) => Array.from({ length: n }, point);
  const rest: Record<string, Value> = {
    ...(axes && { axes }),
    ...(r() < 0.1 && { bbox: [1, 2] }),
  };
  const kind = r();
  if (kind < 0.3) return { type: 'Point', coordinates: point(), ...rest };
  if (kind < 0.6)
    return { type: 'LineString', coordinates: points(1 + Math.floor(r() * 4)), ...rest };
  if (kind < 0.7) return null;
  const ring = points(3);
  return { type: 'Polygon', coordinates: [[...ring, ring[0] as Value]], ...rest } as Value;
}

/** Operations at random on the figures of a state, by a writer */
class Writer {
  #next = 1;
  #batch = 0;

  constructor(
    readonly id: string,
    readonly r: () => number,
  ) {}

  pick<T>(of: readonly T[]): T {
    return of[Math.floor(this.r() * of.length)] as T;
  }

  batch(state: MemoryRulesState) {
    const figures = [...state.listRecordIds()].filter((id) => !LAYERS.includes(id)).sort();
    this.#batch++;
    const operations: Operation[] = [];
    for (let n = 1 + Math.floor(this.r() * 12); n > 0; n--) {
      operations.push(this.#operation(state, figures));
    }
    return {
      writer: this.id,
      batchNumber: this.#batch,
      seen: 0,
      purpose: 'edit',
      operations,
      serial: state.serial + 1,
    };
  }

  #value(): [string, Value | undefined] {
    const r = this.r();
    if (r < 0.35) return ['geometry', geometry(this.r)];
    if (r < 0.45) return ['locked', this.r() < 0.5 ? this.r() < 0.5 : undefined];
    if (r < 0.55) return ['note', 'a note'];
    if (r < 0.7) return ['s.color', this.r() < 0.3 ? undefined : ['red', { a: 1 }]];
    if (r < 0.8) return ['p.n', this.r() < 0.3 ? undefined : Math.floor(this.r() * 9)];
    return [this.pick(['p.name', 'p.long', 'other']), `v${Math.floor(this.r() * 5)}`];
  }

  #operation(state: MemoryRulesState, figures: readonly string[]): Operation {
    const what = this.r();
    const parent = () => (this.r() < 0.1 ? this.pick(figures) : this.pick(LAYERS));
    const key = () => `V${1 + Math.floor(this.r() * 30)}1`;
    if (figures.length < 40 || what < 0.15) {
      const id = recordId(this.id, this.#next++);
      const fields: Record<string, Value> = { geometry: geometry(this.r) };
      for (let n = Math.floor(this.r() * 4); n > 0; n--) {
        const [k, v] = this.#value();
        if (v !== undefined) fields[k] = v;
      }
      return {
        type: 'create',
        id,
        kind: 'figure',
        place: { parent: this.pick(LAYERS), key: key() },
        fields,
      };
    }
    if (what < 0.18) {
      const first = this.#next;
      this.#next += 7;
      return {
        type: 'attach',
        block: 'rows',
        kind: 'figure',
        writer: this.id,
        first,
        count: 7,
        parent: this.pick(LAYERS),
        key: key(),
      };
    }
    const id = this.pick(figures);
    const record = state.getRecord(id);
    if (what < 0.25) return { type: 'delete', id };
    if (what < 0.32) {
      const last = record?.writes.get('$deleted');
      if (!record?.deleted || !last) return { type: 'delete', id };
      const { writer, batchNumber } = last;
      return { type: 'restore', id, condition: { revision: { writer, batchNumber } } };
    }
    if (what < 0.38) return { type: 'place', id, parent: parent(), key: key() };
    if (what < 0.42) return { type: 'max', id, field: 'count', value: Math.floor(this.r() * 100) };
    if (what < 0.46) {
      return {
        type: 'setMany',
        selection: { ids: [id, this.pick(figures), this.pick(figures)] },
        field: 'p.n',
        value: Math.floor(this.r() * 5),
      };
    }
    if (what < 0.7) return this.#ofElement(id, record);
    if (what < 0.72 && typeof record?.fields.get('note') === 'string') {
      return {
        type: 'textInsert',
        id,
        field: 'note',
        character: elementId(this.id, this.#batch, 1000 + Math.floor(this.r() * 1000)),
        text: 'x',
      };
    }
    const [field, value] = this.#value();
    return { type: 'set', id, field, ...(value !== undefined && { value }) };
  }

  /** A write of an element of the shape of a figure */
  #ofElement(id: string, record: DocumentRecord | undefined): Operation {
    const shape = record?.shapes.get('geometry');
    const points = [...(shape?.index.values() ?? [])].filter((n) => n.point);
    if (!shape || points.length === 0) {
      return { type: 'set', id, field: 'geometry', value: geometry(this.r) };
    }
    const n = this.pick(points);
    const element = n.id as string;
    const at = (n.point as (number | null)[]).map((x) => (x === null ? null : x + 1));
    const what = this.r();
    if (what < 0.5) return { type: 'vertexMove', id, field: 'geometry', element, at };
    if (what < 0.65 && n.parent) return { type: 'vertexDelete', id, field: 'geometry', element };
    const parent = n.parent;
    if (!parent) return { type: 'vertexMove', id, field: 'geometry', element, at };
    return {
      type: 'vertexInsert',
      id,
      field: 'geometry',
      ...(parent.id !== null && { in: parent.id }),
      after: element,
      element: elementId(this.id, this.#batch, Math.floor(this.r() * 1000)),
      at,
    };
  }
}

const ROWS = Array.from({ length: 7 }, (_, i) => ({
  geometry: { type: 'Point', coordinates: [i, i] },
  locked: i % 2 === 0,
  'p.n': i,
}));

const ENVIRONMENT = {
  schema: SCHEMA,
  blocks: { getRows: (name: string) => (name === 'rows' ? blockRowsOf(ROWS) : undefined) },
};

/** A state of two layers */
function document(): MemoryRulesState {
  const state = new MemoryRulesState();
  const operations = LAYERS.map(
    (id, i): Operation => ({
      type: 'create',
      id,
      kind: 'layer',
      place: { parent: null, key: `V${i + 1}` },
      fields: { name: `Layer ${i}` },
    }),
  );
  applyBatch(
    state,
    { writer: S, batchNumber: 1, seen: 0, purpose: 'setup', operations, serial: 1 },
    ENVIRONMENT,
  );
  return state;
}

const digestOf = (state: MemoryRulesState) => summaryDigest(summarize(state));

describe('the folding of records', () => {
  it('leaves every state of the vectors of the rules what it is', () => {
    let folded = 0;
    for (const file of ruleVectorFiles()) {
      const v = valueFromJSON(JSON.parse(readFileSync(file, 'utf8'))) as unknown as Vector;
      const schema = vectorSchema(v.schema);
      const state = new MemoryRulesState();
      const env = {
        schema,
        blocks: { getRows: (name: string) => blockRowsOf(v.blocks?.[name]) },
        snapshots: { getSnapshot: (name: string) => v.snapshots?.[name] },
      };
      const results = v.batches.map((b) => {
        const result = resultJson(applyBatch(state, b, env));
        foldAll(state, schema);
        return result;
      });
      expect(results, v.name).toEqual(v.results);
      expect(digestOf(state), v.name).toBe(v.digest);
      folded += state.columnRowCount;
    }
    expect(folded).toBeGreaterThan(20);
  });

  it.each([1, 2, 3])('leaves the document what it is, over batches at random (%i)', (seed) => {
    const r = random(seed);
    const plain = document();
    const folded = document();
    const writers = [new Writer(A, random(seed * 100)), new Writer(B, random(seed * 100 + 1))];
    let skipped = 0;
    let most = 0;
    for (let k = 0; k < 120; k++) {
      const batch = (writers[k % 2] as Writer).batch(plain);
      const result = applyBatch(plain, batch, ENVIRONMENT);
      expect(resultJson(applyBatch(folded, batch, ENVIRONMENT))).toEqual(resultJson(result));
      if (result.skipped) skipped++;
      const what = r();
      if (what < 0.3) folded.foldRecords(SCHEMA);
      else if (what < 0.5) foldAll(folded, SCHEMA);
      most = Math.max(most, folded.columnRowCount);
      expect(digestOf(folded)).toBe(digestOf(plain));
    }
    expect(skipped).toBeLessThan(60);
    expect(most).toBeGreaterThan(30);
    foldAll(folded, SCHEMA);
    expect(folded.unfoldedCount).toBe(0);
    expect(digestOf(folded)).toBe(digestOf(plain));
    expect([...folded.listRecordIds()].sort()).toEqual([...plain.listRecordIds()].sort());
    for (const id of [null, ...LAYERS]) {
      expect(orderedChildren(folded, id)).toEqual(orderedChildren(plain, id));
    }
  });

  /** Puts `count` figures in the first layer of a state, as one batch */
  function fill(state: MemoryRulesState, count: number): string[] {
    const ids = Array.from({ length: count }, (_, i) => recordId(A, i + 1));
    write(
      state,
      ids.map((id, i) => ({
        type: 'create',
        id,
        kind: 'figure',
        place: { parent: LAYERS[0] as string, key: `V${String(i).padStart(6, '0')}1` },
        fields: {
          geometry: {
            type: 'LineString',
            coordinates: [
              [i, i],
              [i + 1, i],
            ],
          },
          locked: false,
          's.color': 'red',
          'p.n': i,
        },
      })),
    );
    return ids;
  }

  let batchNumber = 0;
  function write(state: MemoryRulesState, operations: Operation[]): void {
    batchNumber++;
    const batch = { writer: A, batchNumber, seen: 0, purpose: 'edit', operations };
    const result = applyBatch(state, { ...batch, serial: state.serial + 1 }, ENVIRONMENT);
    expect(result.skipped).toBeUndefined();
  }

  it('folds a page of 512 rows at a time, and counts what waits', () => {
    const state = document();
    fill(state, 1200);
    expect(state.unfoldedCount).toBeGreaterThanOrEqual(1200);
    expect(state.foldRecords(SCHEMA)).toBe(true);
    // The layers are never rows: they are not counted
    expect(state.unfoldedCount).toBe(1200 - 512);
    expect(state.columnRowCount).toBe(512);
    expect(state.foldRecords(SCHEMA)).toBe(true);
    expect(state.foldRecords(SCHEMA)).toBe(false);
    expect(state.unfoldedCount).toBe(0);
    expect(state.columnRowCount).toBe(1200);
  });

  it('lets go of the pages of rows written over, ten times each', () => {
    const state = document();
    const ids = fill(state, 3000);
    const r = random(7);
    for (let round = 0; round < 10; round++) {
      const order = ids
        .map((id) => ({ id, at: r() }))
        .sort((a, b) => a.at - b.at)
        .map(({ id }) => id);
      for (let i = 0; i < order.length; i += 250) {
        write(
          state,
          order
            .slice(i, i + 250)
            .map((id) => ({ type: 'set', id, field: 'p.n', value: round * 1e4 + i })),
        );
        state.foldRecords(SCHEMA);
      }
    }
    foldAll(state, SCHEMA);
    expect(state.columnRowCount).toBeLessThanOrEqual(3000 * 2 + 512);
    expect([...state.listRecordIds()].length).toBe(3002);
  });

  it('puts rows written one at a time together, rather than in a page each', () => {
    const state = document();
    const ids = fill(state, 600);
    foldAll(state, SCHEMA);
    const put = vi.spyOn(SnapshotRowsIndex.prototype, 'putFolded');
    for (let i = 0; i < 100; i++) {
      write(state, [{ type: 'set', id: ids[i] as string, field: 'p.n', value: -1 }]);
      foldAll(state, SCHEMA);
    }
    // The hundred rows end in one page
    expect(put.mock.calls.at(-1)?.[0].count).toBeGreaterThanOrEqual(100);
    put.mockRestore();
    expect(state.columnRowCount).toBeLessThanOrEqual(600 + 512);
  });

  it('keeps a record that cannot be a row as an object, and does not count it', () => {
    const state = document();
    const ids = fill(state, 3);
    write(state, [
      { type: 'set', id: ids[0] as string, field: 'note', value: 'ab' },
      {
        type: 'textInsert',
        id: ids[0] as string,
        field: 'note',
        character: elementId(A, batchNumber + 1, 1000),
        text: 'c',
      },
    ]);
    const before = digestOf(state);
    foldAll(state, SCHEMA);
    expect(state.unfoldedCount).toBe(0);
    expect(state.columnRowCount).toBe(2);
    expect(state.getRecord(ids[0] as string)?.texts?.size).toBe(1);
    expect(digestOf(state)).toBe(before);
  });

  it('reads the column of a field written, and no other', () => {
    const state = document();
    const [id] = fill(state, 10) as [string];
    foldAll(state, SCHEMA);
    const values = vi.spyOn(RowBlockReader.prototype, 'values');
    const columnsRead = () => {
      const names = values.mock.calls.flatMap(([, selection]) => [...selection.keys()]);
      values.mockClear();
      return new Set(names.filter((name) => !name.startsWith('$')));
    };
    write(state, [{ type: 'set', id, field: 'p.n', value: 100 }]);
    expect(columnsRead()).toEqual(new Set(['properties']));
    const other = recordId(A, 2);
    write(state, [
      {
        type: 'set',
        id: other,
        field: 'geometry',
        value: { type: 'Point', coordinates: [1, 2] },
      },
    ]);
    // The shape before is read once, to be compared, and no element of it is made
    expect(values.mock.calls.length).toBe(1);
    expect(columnsRead()).toEqual(new Set(['geometry', 'geometryKeys']));
    write(state, [{ type: 'delete', id: recordId(A, 3) }]);
    expect(columnsRead()).toEqual(new Set());
    values.mockRestore();
    expect(state.getRecord(id)?.fields.get('p.n')).toBe(100);
    expect(state.getRecord(id)?.fields.get('s.color')).toBe('red');
    const shape = state.getRecord(id)?.shapes.get('geometry');
    expect(shape && shapeValue(shape)).toEqual({
      type: 'LineString',
      coordinates: [
        [0, 0],
        [1, 0],
      ],
    });
  });

  it('gives each writer elements of its own of a shape read twice', () => {
    const state = document();
    const [id] = fill(state, 5) as [string];
    foldAll(state, SCHEMA);
    const before = state.getRecord(id) as DocumentRecord;
    const shape = before.shapes.get('geometry');
    const element = [...(shape?.index.keys() ?? [])][0] as string;
    expect(parseElementId(element)).toBeDefined();
    write(state, [{ type: 'vertexMove', id, field: 'geometry', element, at: [50, 50] }]);
    expect(shape?.index.get(element)?.point).toEqual([0, 0]);
    expect(before.shapes.get('geometry')).toBe(shape);
    expect(state.getRecord(id)?.shapes.get('geometry')?.index.get(element)?.point).toEqual([
      50, 50,
    ]);
  });

  it('reads a field of a row whose shapes, or whose fields, were listed', () => {
    const state = document();
    const [id, other] = fill(state, 5) as [string, string];
    foldAll(state, SCHEMA);
    const record = state.getRecord(id) as DocumentRecord;
    expect(record.shapes.size).toBe(1);
    expect(record.fields.get('s.color')).toBe('red');
    expect(record.fields.get('none')).toBeUndefined();
    expect(record.getValue?.('p.n')).toBe(0);
    // Who writes it is given the record that was read
    write(state, [{ type: 'set', id, field: 's.color', value: 'blue' }]);
    expect(state.getRecord(id)?.fields.get('s.color')).toBe('blue');
    const listed = state.getRecord(other) as DocumentRecord;
    expect([...listed.fields.keys()].sort()).toEqual(['locked', 'p.n', 's.color']);
    expect(listed.getValue?.('geometry')).toMatchObject({ type: 'LineString' });
    expect(listed.shapes.has('s.color')).toBe(false);
    // The shapes it gives up are no longer its own
    const shape = listed.shapes.get('geometry');
    expect(listed.takeShapes?.()?.get('geometry')).not.toBe(shape);
    expect(listed.takeShape?.('geometry')).not.toBe(shape);
  });

  it('moves the rows of a page of which most were written over, and lets go of the page', async () => {
    const pages: WeakRef<object>[] = [];
    const putFolded = SnapshotRowsIndex.prototype.putFolded;
    const put = vi.spyOn(SnapshotRowsIndex.prototype, 'putFolded').mockImplementation(function (
      this: SnapshotRowsIndex,
      rows,
      small,
    ) {
      pages.push(new WeakRef(rows));
      putFolded.call(this, rows, small);
    });
    const state = document();
    const ids = fill(state, 2048);
    foldAll(state, SCHEMA);
    expect(pages).toHaveLength(4);
    const written = ids.filter((_, i) => i % 10 < 6);
    write(
      state,
      written.map((id) => ({ type: 'set', id, field: 'p.n', value: -1 })),
    );
    const before = digestOf(state);
    foldAll(state, SCHEMA);
    expect(state.columnRowCount).toBe(2048);
    // Then one row of each page is written as a text is, which no row can hold, and the others over
    for (let round = 0; round < 3; round++) {
      write(
        state,
        ids
          .filter((_, i) => i % 512 === round)
          .map((id, k) => ({
            type: 'textInsert',
            id,
            field: 'note',
            character: elementId(A, batchNumber + 1, k),
            text: 'x',
          })),
      );
      write(
        state,
        ids.map((id) => ({ type: 'set', id, field: 'p.n', value: round })),
      );
      foldAll(state, SCHEMA);
      expect(state.unfoldedCount).toBe(0);
    }
    put.mockRestore();
    await collect();
    const held = pages.filter((page) => page.deref() !== undefined);
    expect(held.length).toBeLessThanOrEqual(4);
    expect(state.columnRowCount).toBe(2048 - 12);
    expect(state.getRecord(ids[0] as string)?.fields.get('note')).toBe('x');
    expect(state.getRecord(ids[0] as string)?.fields.get('p.n')).toBe(2);
    expect(state.getRecord(ids[0] as string)?.shapes.size).toBe(1);
    expect(digestOf(state)).not.toBe(before);
  });

  it('writes the records of each kind in pages of their own', () => {
    const figure = SCHEMA.kinds.figure as Schema['kinds'][string];
    const schema = checkSchema({ ...SCHEMA, kinds: { ...SCHEMA.kinds, note: figure } } as Schema);
    const state = document();
    const operations = Array.from(
      { length: 60 },
      (_, i): Operation => ({
        type: 'create',
        id: recordId(A, i + 1),
        kind: i % 3 === 0 ? 'note' : 'figure',
        place: { parent: LAYERS[0] as string, key: `V${i + 1}1` },
        fields: { 'p.n': i },
      }),
    );
    applyBatch(
      state,
      { writer: A, batchNumber: 1, seen: 0, purpose: 'edit', operations, serial: 2 },
      { schema },
    );
    foldAll(state, schema);
    expect(state.columnRowCount).toBe(60);
    for (let i = 0; i < 60; i++) {
      const record = state.getRecord(recordId(A, i + 1));
      expect([record?.kind, record?.fields.get('p.n')]).toEqual([
        i % 3 === 0 ? 'note' : 'figure',
        i,
      ]);
    }
  });

  it('gives nothing of a record taken away, read before or sorted already', () => {
    const state = document();
    const ids = fill(state, 1000);
    expect(state.foldRecords(SCHEMA)).toBe(true);
    // In a page, and the last read
    const [folded, waits] = [ids[0] as string, ids[900] as string];
    expect(state.getRecord(folded)).toBeDefined();
    state.putRecord(folded, undefined);
    expect(state.getRecord(folded)).toBeUndefined();
    // Sorted, for the page that comes next
    state.putRecord(waits, undefined);
    foldAll(state, SCHEMA);
    expect(state.getRecord(waits)).toBeUndefined();
    expect([...state.listRecordIds()]).toHaveLength(2 + 998);
    expect(state.columnRowCount).toBe(512 + 487);
  });

  it('leaves a record whose attach is not that of its id an object', () => {
    const state = document();
    const [id] = fill(state, 3) as [string];
    const record = state.getRecord(id) as DocumentRecord;
    state.putRecord(id, { ...record, fields: record.fields, block: 'rows' } as DocumentRecord);
    const given = state.getRecord(id);
    foldAll(state, SCHEMA);
    expect(state.columnRowCount).toBe(2);
    expect(state.getRecord(id)).toBe(given);
  });

  it('leaves the row no page can be written of, and folds those around it', () => {
    const state = document();
    const ids = fill(state, 300);
    const before = digestOf(state);
    refused.add(ids[123] as string);
    try {
      foldAll(state, SCHEMA);
    } finally {
      refused.clear();
    }
    expect(state.columnRowCount).toBe(299);
    expect(state.unfoldedCount).toBe(0);
    expect(digestOf(state)).toBe(before);
  });

  it('puts no more than 40,000 points in a page', () => {
    const state = document();
    const coordinates = Array.from({ length: 3000 }, (_, i) => [i, i]);
    write(
      state,
      Array.from({ length: 30 }, (_, i) => ({
        type: 'create',
        id: recordId(A, i + 1),
        kind: 'figure',
        place: { parent: LAYERS[0] as string, key: `V${i + 10}1` },
        fields: { geometry: { type: 'LineString', coordinates } },
      })),
    );
    expect(state.foldRecords(SCHEMA)).toBe(true);
    expect(state.columnRowCount).toBe(13);
    foldAll(state, SCHEMA);
    expect(state.columnRowCount).toBe(30);
  });

  /** Writes a text of records character by character, as no row can hold */
  function type(state: MemoryRulesState, ids: readonly string[]): void {
    write(
      state,
      ids.map((id, k) => ({
        type: 'textInsert',
        id,
        field: 'note',
        character: elementId(A, batchNumber + 1, k),
        text: 'x',
      })),
    );
  }

  it('looks at no more records at a time than a page has rows, those that are no rows included', () => {
    const state = document();
    const ids = fill(state, 2000);
    foldAll(state, SCHEMA);
    type(state, ids);
    const before = digestOf(state);
    let calls = 0;
    for (let more = true; more; calls++) {
      const waiting = state.unfoldedCount;
      more = state.foldRecords(SCHEMA);
      expect(waiting - state.unfoldedCount).toBeLessThanOrEqual(512);
    }
    expect(calls).toBeGreaterThanOrEqual(4);
    expect(state.unfoldedCount).toBe(0);
    expect(state.columnRowCount).toBe(0);
    expect(digestOf(state)).toBe(before);
  });

  it('copies no more points at a time than a page has, of the records that are no rows', () => {
    const state = document();
    const ids = Array.from({ length: 30 }, (_, i) => recordId(A, i + 1));
    write(
      state,
      ids.map((id, i) => ({
        type: 'create',
        id,
        kind: 'figure',
        place: { parent: LAYERS[0] as string, key: `V${i + 10}1` },
        fields: {
          geometry: {
            type: 'LineString',
            coordinates: Array.from({ length: 3000 }, (_, k) => [k, k]),
          },
        },
      })),
    );
    foldAll(state, SCHEMA);
    type(state, ids);
    expect(state.foldRecords(SCHEMA)).toBe(true);
    // The last of them reaches the limit
    expect(state.unfoldedCount).toBe(30 - 14);
    foldAll(state, SCHEMA);
    expect(state.unfoldedCount).toBe(0);
  });

  it('copies no more characters at a time than a page has points', () => {
    const state = document();
    const ids = fill(state, 30);
    write(
      state,
      ids.map((id) => ({ type: 'set', id, field: 'note', value: 'x'.repeat(5000) })),
    );
    type(state, ids);
    // The last of them reaches the limit
    expect(state.foldRecords(SCHEMA)).toBe(true);
    expect(state.unfoldedCount).toBe(30 - 8);
    foldAll(state, SCHEMA);
    expect(state.unfoldedCount).toBe(0);
  });

  it('keeps a row of an opaque id among the children of its parent as it leaves its page', () => {
    const state = document();
    const parent = LAYERS[0] as string;
    const ids = ['settings', recordId(B, 1), recordId(B, 2)];
    const page = readPage(
      writePage({
        place: { parent, stem: 'V', first: 1 },
        columns: { properties: 'struct' },
        rows: ids.map((id, i) => ({ id, values: { properties: { n: i } } })),
      }),
    );
    state.putSnapshotRows(new RowBlockRows(page, SCHEMA, 'figure', new Map()));
    expect([...state.listChildIds(parent)].sort()).toEqual([...ids].sort());
    // Most of its rows are written over: the row left is to be moved, and can be in no page
    write(
      state,
      ids.slice(1).map((id) => ({ type: 'set', id, field: 'p.n', value: 9 })),
    );
    const before = digestOf(state);
    foldAll(state, SCHEMA);
    expect(state.columnRowCount).toBeLessThan(3);
    expect([...state.listChildIds(parent)].sort()).toEqual([...ids].sort());
    expect(state.getRecord('settings')?.fields.get('p.n')).toBe(0);
    expect(digestOf(state)).toBe(before);
  });

  it('tells a shape its column cannot hold in the head of a row', () => {
    const state = document();
    const [id, other] = fill(state, 5) as [string, string];
    const mixed = { type: 'Mixed', coordinates: [[0, 0], [[1, 1]]] } as Value;
    write(state, [
      { type: 'set', id, field: 'geometry', value: mixed },
      { type: 'set', id: other, field: 'geometry' },
    ]);
    foldAll(state, SCHEMA);
    expect(state.columnRowCount).toBe(5);
    expect(state.getRecordHead(id)?.hasShape('geometry')).toBe(true);
    expect(state.getRecordHead(id)?.hasShape('p.n')).toBe(false);
    expect(state.getRecordHead(other)?.hasShape('geometry')).toBe(false);
    expect(valueOfField(state.getRecord(id) as DocumentRecord, 'geometry')).toEqual(mixed);
  });
});

describe('the rows of a page', () => {
  /** The rows of a page of one row, of the columns given */
  function rowsOf(columns: Record<string, 'value' | 'struct'>, values: Record<string, Value>) {
    const page = readPage(
      writePage({
        place: { parent: LAYERS[0] as string, stem: 'V', first: 1 },
        columns,
        rows: [{ id: recordId(A, 1), values }],
      }),
    );
    return new RowBlockRows(page, SCHEMA, 'figure', new Map());
  }

  it('refuse a value of a column the kind does not have, at each read', () => {
    const rows = rowsOf({ extra: 'value' }, { extra: 1 });
    for (let n = 0; n < 2; n++) expect(() => rows.getRecord(0)).toThrow('no column extra');
  });

  it('refuse a value that is not one of its column, at each read of the record', () => {
    // An object of the names of the fields is what a column of a prefix holds
    const state = document();
    state.putSnapshotRows(rowsOf({ style: 'value' }, { style: [1] }));
    const id = recordId(A, 1);
    for (let n = 0; n < 3; n++) {
      expect(() => [...(state.getRecord(id) as DocumentRecord).fields]).toThrow('style');
      expect(() => state.getRecord(id)?.fields.get('s.color')).toThrow('style');
    }
  });
});
