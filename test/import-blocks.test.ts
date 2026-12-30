// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The blocks of an import (the protocol, section 13.2): the records of one kind written into
 * blocks of the Tabane format with the neutral values of a block of an import, so that the same
 * records and the same sizes give the same blocks and the same names wherever they are written,
 * and one block may be attached anywhere. The names the vectors give are in `block-rows.json`
 * (`importBlocks`, checked in `block-rows.test.ts`)
 */

import { readBlock, readRows, type Value } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { applyBatch } from '../src/apply.js';
import type { Operation } from '../src/batch.js';
import { blockRowFields } from '../src/block-rows.js';
import { TsuzuriError } from '../src/errors.js';
import {
  createImportBlockWriter,
  type ImportBlock,
  importBlockRow,
  writeImportBlockRows,
  writeImportBlocks,
} from '../src/import-blocks.js';
import { sha256 } from '../src/sha256.js';
import { MemoryRulesState } from '../src/store.js';
import { summarize } from '../src/summary.js';
import { toHex } from '../src/util.js';
import { A, B, rid, vectorSchema } from './scenarios/common.js';
import { blockRowsOf } from './support/block-rows.js';

const FEATURES = vectorSchema('features');

/** Records of features: points, a line of a point of z, and one without a shape */
const records = (n: number): Record<string, Value>[] =>
  Array.from(
    { length: n },
    (_, i): Record<string, Value> =>
      i % 5 === 3
        ? { type: 'Marker', sourceKey: `k-${i}`, 'p.n': i }
        : i % 5 === 4
          ? {
              type: 'LineString',
              geometry: {
                type: 'LineString',
                coordinates: [
                  [i, 0, 1],
                  [i, 1],
                ],
              },
              sourceKey: `k-${i}`,
            }
          : {
              type: 'Point',
              geometry: { type: 'Point', coordinates: [i, -i] },
              sourceKey: `k-${i}`,
              's.color': '#123456',
            },
  );

/** The fields of the rows of a block, as the rules read them */
function fieldsOf(block: ImportBlock): Record<string, Value>[] {
  return readBlock(block.block.content).flatMap((page) =>
    readRows(page).map((row) => blockRowFields(FEATURES, 'feature', row)),
  );
}

describe('the blocks of an import', () => {
  it('are the same blocks, of the same names, for the same records and sizes', () => {
    const sizes = { targetRows: 3, targetBytes: 400 };
    const one = writeImportBlocks(FEATURES, 'feature', records(20), sizes);
    const two = writeImportBlocks(FEATURES, 'feature', records(20), sizes);
    expect(one.length).toBeGreaterThan(2);
    expect(two.map((b) => b.name)).toEqual(one.map((b) => b.name));
    for (const b of one) expect(b.name).toBe(toHex(sha256(b.block.content)));
    // The blocks follow each other: each holds the rows after those of the one before it
    expect(one.map((b) => b.first)).toEqual(
      one.map((_, j) => one.slice(0, j).reduce((n, x) => n + x.count, 0)),
    );
    expect(one.reduce((n, b) => n + b.count, 0)).toBe(20);
    // Other sizes cut them otherwise
    const other = writeImportBlocks(FEATURES, 'feature', records(20), { targetRows: 4 });
    expect(other.map((b) => b.name)).not.toEqual(one.map((b) => b.name));
    expect(other).toHaveLength(1);
  });

  it('hold the neutral values of a block of an import and the values of the records only', () => {
    const given = records(10);
    const blocks = writeImportBlocks(FEATURES, 'feature', given, { targetRows: 2, targetBytes: 1 });
    expect(blocks).toHaveLength(5);
    for (const b of blocks) {
      let at = 0;
      for (const page of readBlock(b.block.content)) {
        // Ids of the writer FZZZZZZZZZZZZ numbered from 1 in each block, no parent, the stem V
        expect(page.ids).toEqual([['FZZZZZZZZZZZZ', at + 1, page.length]]);
        expect(page.places).toEqual([
          { rows: page.length, parent: '', stem: 'V', first: at, keys: null },
        ]);
        expect([page.created, page.deleted, page.revisions.names]).toEqual([null, null, []]);
        at += page.length;
      }
      expect(at).toBe(b.count);
    }
    // The rows read back as the records: a point of fewer dimensions than its row loses its NaN,
    // and a record without the shape is a row of no shape
    expect(blocks.flatMap(fieldsOf)).toEqual(
      given.map((r) => {
        const { geometry, ...rest } = r;
        return geometry === undefined ? rest : { ...rest, geometry };
      }),
    );
  });

  it('may be attached anywhere, in documents and places of their own, under names of their own', () => {
    const [block] = writeImportBlocks(FEATURES, 'feature', records(4));
    if (!block) throw new Error('no block');
    const rows = blockRowsOf(fieldsOf(block));
    const ctx = {
      schema: FEATURES,
      blocks: { getRows: (name: string) => (name === block.name ? rows : undefined) },
    };
    const attachIn = (writer: string, layer: string, first: number, key: string) => {
      const state = new MemoryRulesState();
      const ops: Operation[] = [
        { type: 'create', id: layer, kind: 'layer', place: { parent: null, key: 'V' } },
        {
          type: 'attach',
          block: block.name,
          kind: 'feature',
          writer,
          first,
          count: block.count,
          parent: layer,
          key,
        },
      ];
      const applied = applyBatch(
        state,
        { serial: 1, writer, batchNumber: 1, seen: 0, purpose: 'import', operations: ops },
        ctx,
      );
      expect(applied.skipped).toBeUndefined();
      return summarize(state);
    };
    const here = attachIn(A, rid(A, 100), 1, 'W');
    const there = attachIn(B, rid(B, 1), 20, 'K');
    expect(here.blocks.map((s) => [s.name, s.block])).toEqual([[rid(A, 1), block.name]]);
    expect(there.blocks.map((s) => [s.name, s.block])).toEqual([[rid(B, 20), block.name]]);
    // The attach gives the records their ids and their place, whatever the block holds
    const ids = (s: typeof here) => s.records.filter((r) => r.kind === 'feature').map((r) => r.id);
    expect(ids(here)).toEqual([rid(A, 1), rid(A, 2), rid(A, 3), rid(A, 4)]);
    expect(ids(there)).toEqual([rid(B, 20), rid(B, 21), rid(B, 22), rid(B, 23)]);
    const fields = (s: typeof here) =>
      s.records.filter((r) => r.kind === 'feature').map((r) => r.fields);
    expect(fields(there)).toEqual(fields(here));
    expect(here.records.find((r) => r.id === rid(A, 1))?.place?.parent).toBe(rid(A, 100));
  });

  it('refuse a record that cannot be a row, with its index', () => {
    const given = [...records(3), { type: 'Point', name: 'not a column' }];
    try {
      writeImportBlocks(FEATURES, 'feature', given);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(TsuzuriError);
      expect((e as TsuzuriError).code).toBe('blockRow');
      expect((e as TsuzuriError).details).toMatchObject({
        reason: 'fieldOutsideColumns',
        record: 3,
      });
    }
    const shapeNull = [{ type: 'Point', geometry: null }];
    expect(() => writeImportBlocks(FEATURES, 'feature', shapeNull)).toThrow(TsuzuriError);
  });

  it('are the same when each record is made a row first', () => {
    for (const sizes of [undefined, { targetRows: 3, targetBytes: 400 }]) {
      const rows = records(20).map((r) => importBlockRow(FEATURES, 'feature', r));
      const made = writeImportBlockRows(FEATURES, 'feature', rows, sizes);
      const whole = writeImportBlocks(FEATURES, 'feature', records(20), sizes);
      expect(made.map((b) => b.name)).toEqual(whole.map((b) => b.name));
      expect(made).toEqual(whole);
    }
    // A row holds the values of its columns, and the axes of its shape when it has one
    const made = records(5).map((r) => importBlockRow(FEATURES, 'feature', r));
    const [point, , , none, line] = made;
    expect(point?.dimensions).toBe('xy');
    expect(line?.dimensions).toBe('xyz');
    expect(line?.values.geometry).toMatchObject({
      points: [expect.anything(), [4, 1, Number.NaN]],
    });
    expect(none).not.toHaveProperty('dimensions');
    expect(none?.values).not.toHaveProperty('geometry');
  });

  it('are the same however the rows are parted between the calls of a writer', () => {
    const rows = records(60).map((r) => importBlockRow(FEATURES, 'feature', r));
    for (const sizes of [
      undefined,
      { targetRows: 3, targetBytes: 400 },
      { targetRows: 7, targetVertices: 5, targetBytes: 900 },
      { targetRows: 4, targetBytes: 1 },
    ]) {
      const whole = writeImportBlockRows(FEATURES, 'feature', rows, sizes);
      expect(whole.map(({ count }) => count).reduce((a, b) => a + b)).toBe(60);
      for (const step of [1, 2, 7, 13, 59]) {
        const writer = createImportBlockWriter(FEATURES, 'feature', sizes);
        const parts = [writer.add([])];
        for (let at = 0; at < rows.length; at += step) {
          parts.push(writer.add(rows.slice(at, at + step)));
        }
        const last = writer.finish();
        expect([...parts.flat(), ...last]).toEqual(whole);
        // Most are given as soon as they are whole
        if (whole.length > 3) expect(last.length).toBeLessThan(3);
      }
    }
    expect(createImportBlockWriter(FEATURES, 'feature').finish()).toEqual([]);
  });

  it('refuse a value too deep to read back, and write the deepest one that does', () => {
    const nested = (depth: number): Value => {
      let v: Value = 1;
      for (let i = 0; i < depth; i++) v = [v];
      return v;
    };
    const point = (more: number) => ({
      type: 'Point',
      geometry: { type: 'Point', coordinates: [1, 2], more: nested(more) },
    });
    const write = (fields: Record<string, Value>) =>
      writeImportBlocks(FEATURES, 'feature', [{ type: 'Marker' }, fields]);
    const tooDeep: Record<string, Value>[] = [
      { type: 'Marker', 'p.x': nested(25) },
      { type: 'Marker', 's.x': nested(25) },
      point(24),
    ];
    for (const fields of tooDeep) {
      expect(() => write(fields)).toThrow(
        expect.objectContaining({
          code: 'blockRow',
          details: expect.objectContaining({ reason: 'valueUnsupported', record: 1 }),
        }),
      );
    }
    const deepest: Record<string, Value>[] = [
      { type: 'Marker', 'p.x': nested(24), 's.x': nested(24) },
      point(23),
    ];
    for (const fields of deepest) {
      const [block] = write(fields) as [ImportBlock];
      expect(fieldsOf(block)[1]).toEqual(fields);
    }
  });

  it('refuse a record made a row alone, without an index', () => {
    const refused = (): unknown =>
      importBlockRow(FEATURES, 'feature', { type: 'Point', name: 'not a column' });
    expect(refused).toThrow(
      expect.objectContaining({
        code: 'blockRow',
        details: expect.not.objectContaining({ record: expect.anything() }),
      }),
    );
  });

  it('refuse a size that is not a number of 1 or more, and are none for no record', () => {
    for (const sizes of [
      { targetRows: 0 },
      { targetRows: 2 ** 20 + 1 },
      { targetVertices: 1.5 },
      { targetBytes: -1 },
    ]) {
      expect(() => writeImportBlocks(FEATURES, 'feature', records(1), sizes)).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
      expect(() => writeImportBlockRows(FEATURES, 'feature', [], sizes)).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
    }
    expect(writeImportBlocks(FEATURES, 'feature', [])).toEqual([]);
    expect(writeImportBlockRows(FEATURES, 'feature', [])).toEqual([]);
  });
});
