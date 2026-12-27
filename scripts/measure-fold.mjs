// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Measures the folding of the records of a replica into columns: the memory of a document of many
 * figures received in batches, a third of them points, a third lines of 5 points and a third
 * polygons of 4, and again once every shape was written; and the time each write and each fold takes
 *
 * Run after the build: `node --expose-gc scripts/measure-fold.mjs [figures] [figures of a batch]`.
 * With `--no-fold`, the records stay objects, to compare with
 */

import { performance } from 'node:perf_hooks';
import {
  checkSchema,
  generateClientWriterId,
  keyBetween,
  Replica,
  ROOT,
  recordId,
  valueOfField,
} from '../dist/index.js';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const folds = !process.argv.includes('--no-fold');
const count = Number(args[0] ?? 100_000);
const batchSize = Number(args[1] ?? 1000);
/** The records a connection keeps as objects before it folds, whatever batches wait */
const MOST_UNFOLDED = 8192;

if (typeof globalThis.gc !== 'function') throw new Error('run it with node --expose-gc');

const schema = checkSchema({
  name: 'example.measure',
  version: '1.0',
  kinds: {
    layer: { parents: [ROOT], fields: { name: { type: 'string' } } },
    feature: {
      parents: ['layer'],
      bulk: true,
      fields: {
        type: { type: 'string' },
        geometry: { type: 'object', merge: 'shape', points: 'coordinates' },
      },
      prefixes: { 'p.': {}, 's.': {} },
      columns: {
        type: { type: 'value', field: 'type' },
        geometry: {
          type: 'shape',
          field: 'geometry',
          name: 'type',
          others: 'geometryKeys',
          closedDepth: { Polygon: 1, MultiPolygon: 1 },
        },
        style: { type: 'value', prefix: 's.' },
        properties: { type: 'struct', prefix: 'p.' },
      },
    },
  },
});

/** The bytes in use, in MB */
function memory() {
  globalThis.gc();
  globalThis.gc();
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return (heapUsed + arrayBuffers) / 1e6;
}

/** The times of many calls: how many, their mean, the longest and the sum, in ms */
class Times {
  #list = [];

  measure(call) {
    const from = performance.now();
    const out = call();
    this.#list.push(performance.now() - from);
    return out;
  }

  toString() {
    const sum = this.#list.reduce((a, b) => a + b, 0);
    const most = this.#list.reduce((a, b) => Math.max(a, b), 0);
    const mean = this.#list.length > 0 ? sum / this.#list.length : 0;
    return `${this.#list.length} times, mean ${mean.toFixed(1)}, longest ${most.toFixed(1)}, sum ${sum.toFixed(0)}`;
  }
}

const writer = '1000000000ABC';
const layer = recordId(writer, 1);
const replica = new Replica({ schema, writer: generateClientWriterId() });
const before = memory();
let serial = 0;
let applies = new Times();
let folding = new Times();

function receive(operations) {
  serial++;
  const batch = { writer, batchNumber: serial, seen: 0, purpose: 'edit', operations, serial };
  const { applied } = applies.measure(() => replica.receive(batch));
  if (applied.skipped) throw new Error(JSON.stringify(applied.skipped));
  if (!folds) return;
  while (replica.confirmed.unfoldedCount > MOST_UNFOLDED) foldOne();
}

const foldOne = () => folding.measure(() => replica.confirmed.foldRecords(schema));

/** Folds what is left, and prints what was measured since the last time */
function report(what) {
  while (folds && foldOne());
  console.log(`${what}: ${(memory() - before).toFixed(1)} MB`);
  console.log(`  a batch applied (ms): ${applies}`);
  if (folds) console.log(`  a page folded (ms): ${folding}`);
  applies = new Times();
  folding = new Times();
}

function shapeOf(i) {
  const x = 139 + (i % 1000) * 1e-3;
  const y = 35 + (i / 1000) * 1e-3;
  if (i % 3 === 0) return { type: 'Point', coordinates: [x, y] };
  if (i % 3 === 1) {
    return {
      type: 'LineString',
      coordinates: Array.from({ length: 5 }, (_, j) => [x + j * 1e-4, y]),
    };
  }
  const ring = [
    [x, y],
    [x + 1e-4, y],
    [x + 1e-4, y + 1e-4],
    [x, y + 1e-4],
    [x, y],
  ];
  return { type: 'Polygon', coordinates: [ring] };
}

receive([
  { type: 'create', id: layer, kind: 'layer', place: { parent: null, key: 'V' }, fields: {} },
]);
let key = null;
for (let i = 0; i < count; i += batchSize) {
  const operations = [];
  for (let j = i; j < Math.min(count, i + batchSize); j++) {
    key = keyBetween(key, null);
    const geometry = shapeOf(j);
    operations.push({
      type: 'create',
      id: recordId(writer, j + 2),
      kind: 'feature',
      place: { parent: layer, key },
      fields: { type: geometry.type, geometry, 'p.name': `n${j}`, 'p.v': j },
    });
  }
  receive(operations);
}
report(`${count} figures received, ${batchSize} in a batch`);

const moved = (c) => (typeof c[0] === 'number' ? [c[0] + 1, c[1]] : c.map(moved));
for (let i = 0; i < count; i += batchSize) {
  const operations = [];
  for (let j = i; j < Math.min(count, i + batchSize); j++) {
    const id = recordId(writer, j + 2);
    const geometry = valueOfField(replica.confirmed.getRecord(id), 'geometry');
    const value = { ...geometry, coordinates: moved(geometry.coordinates) };
    operations.push({ type: 'set', id, field: 'geometry', value });
  }
  receive(operations);
}
report('every shape written');
