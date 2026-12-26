// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The general entries an extension is read through (the protocol, section 22), used by small
 * extensions of the tests: the example extension of the vectors (revisions by names of a shape)
 * and one that adds a member to a batch, a member a sequencer adds, an operation that holds ids,
 * the numbers of the compact form and a member of a schema
 */

import {
  encodeCanonicalValue,
  packFile,
  type Value,
  type ValueObject,
  valueToJSON,
  writeManifest,
} from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { applyBatch } from '../src/apply.js';
import { type Batch, batchDigest, type Operation } from '../src/batch.js';
import { compactMessage, readableMessage, WriterTable } from '../src/compact.js';
import { TsuzuriError } from '../src/errors.js';
import { type Extension, Extensions } from '../src/extension.js';
import { Replica } from '../src/replica.js';
import { checkExtensions, checkSchema, extensionsOf, type Schema } from '../src/schema.js';
import { namedKey, type Shape } from '../src/shape.js';
import { readSnapshot } from '../src/snapshot.js';
import type { DocumentRecord } from '../src/store.js';
import { loadSummary, summarize } from '../src/summary.js';
import { MemoryClient, MemorySequencer } from '../src/testing.js';
import { toHex } from '../src/util.js';
import { A, B, DRAWING, figure, L1, rid, S, SETTINGS, square } from './scenarios/common.js';
import { EXAMPLE_EXTENSION } from './support/example-extension.js';

/** An extension of the tests: a member of a batch, one a sequencer adds, an operation, a member of a schema */
const MARKS: Extension = {
  name: 'marks',
  major: 2,
  batchMembers: ['mark'],
  stampedMembers: ['stamp'],
  memberNumbers: { mark: 62, stamp: 69, marked: 70 },
  structures: ['marked'],
  operations: { tag: { ids: [['id', 'record']], selection: true } },
  schemaMembers: {
    marks: (v) => {
      if (!Array.isArray(v)) throw new Error('a list of marks');
    },
  },
};

const schemaWith = (extensions: readonly Extension[], members: Record<string, unknown> = {}) =>
  checkSchema({ ...DRAWING, ...members } as Schema, { extensions });

describe('extensions together', () => {
  it('give each number, name, member and operation once', () => {
    const all = new Extensions([MARKS, EXAMPLE_EXTENSION]);
    expect(all.get('marks')).toBe(MARKS);
    expect(all.batchMembers).toEqual(['mark']);
    expect(all.stampedMembers).toEqual(['stamp']);
    expect([...all.memberNumbers]).toEqual([
      ['mark', 62],
      ['stamp', 69],
      ['marked', 70],
    ]);
    expect(all.getCell('$example.a')?.name).toBe('a');
    expect(all.getCell('$other.a')).toBeUndefined();
    const refused = [
      [MARKS, MARKS],
      [MARKS, { name: 'other', major: 1, memberNumbers: { other: 62 } }],
      [{ name: 'other', major: 1, memberNumbers: { other: 63 } }],
      [{ name: 'other', major: 1, memberNumbers: { other: 79 } }],
      [MARKS, { name: 'other', major: 1, operations: { tag: {} } }],
      [EXAMPLE_EXTENSION, { ...EXAMPLE_EXTENSION, name: 'other' }],
      [{ name: '', major: 1 }],
      [{ name: 'other', major: -1 }],
    ] as Extension[][];
    for (const list of refused) expect(() => new Extensions(list)).toThrow(TsuzuriError);
  });
});

describe('the extensions of a schema', () => {
  it('are read with the schema they were checked with', () => {
    const s = schemaWith([MARKS]);
    expect(extensionsOf(s).get('marks')).toBe(MARKS);
    expect(extensionsOf(DRAWING).list).toEqual([]);
  });

  it('check the members they add to a schema', () => {
    expect(schemaWith([MARKS], { marks: ['a'] })).toBeTruthy();
    expect(() => schemaWith([MARKS], { marks: 'a' })).toThrow(TsuzuriError);
    // A member no extension given adds is not read
    expect(schemaWith([], { marks: 'a' })).toBeTruthy();
  });

  it('that a document needs, and this implementation does not have, keep it from opening', () => {
    const open = (extensions: readonly Extension[], named: Record<string, number>) =>
      new Replica({ schema: schemaWith(extensions, { extensions: named }), writer: B });
    expect(open([MARKS], { marks: 2 })).toBeInstanceOf(Replica);
    expect(open([MARKS], {})).toBeInstanceOf(Replica);
    for (const [given, named] of [
      [[], { marks: 2 }],
      [[MARKS], { marks: 1 }],
      [[MARKS], { other: 1 }],
    ] as [Extension[], Record<string, number>][]) {
      try {
        open(given, named);
        expect.unreachable();
      } catch (e) {
        expect((e as TsuzuriError).code).toBe('extensionMissing');
      }
    }
    expect(() => checkExtensions(schemaWith([MARKS], { extensions: { marks: 2 } }))).not.toThrow();
  });
});

describe('the members an extension adds to a batch', () => {
  const schema = schemaWith([MARKS]);
  const layer: Operation = {
    type: 'create',
    id: rid(A, 9),
    kind: 'layer',
    place: { parent: null, key: 'V' },
  };

  it('are taken by the digest of the batch, and the members the sequencer adds are not', () => {
    const b: Batch = { writer: A, batchNumber: 1, seen: 0, purpose: 'edit', operations: [] };
    const marked = { ...b, mark: 'm', stamp: 3, time: 5 } as Batch;
    expect(toHex(batchDigest(marked))).toBe(toHex(batchDigest(b)));
    expect(toHex(batchDigest(marked, ['mark']))).not.toBe(toHex(batchDigest(b, ['mark'])));
    expect(toHex(batchDigest({ ...b, stamp: 3 } as Batch, ['mark']))).toBe(
      toHex(batchDigest(b, ['mark'])),
    );
  });

  it('are written by a replica, only those an extension of the schema adds', () => {
    const replica = new Replica({ schema, writer: A });
    const b = replica.write([layer], 'edit', { members: { mark: 'm' } });
    expect((b as unknown as Record<string, Value>).mark).toBe('m');
    expect(() => replica.write([], 'edit', { members: { other: 1 } })).toThrow(TsuzuriError);
    expect(() =>
      new Replica({ schema: DRAWING, writer: A }).write([], 'edit', { members: { mark: 'm' } }),
    ).toThrow(TsuzuriError);
  });

  it('make a batch its own: one of the same number and another member is of another instance', () => {
    const hub = new MemorySequencer({ schema });
    const a = new MemoryClient(hub, { schema, writer: A });
    a.replica.write([layer], 'edit', { members: { mark: 'm' } });
    a.send();
    // Its acceptance holds what the sequencer added; the batch is applied with it
    const [sent] = hub.log;
    expect(a.replica.accept(1, 1, { stamp: 7 }).received?.own).toBe(true);
    expect(sent?.writer).toBe(A);
    const other = new Replica({ schema, writer: A });
    other.write([layer], 'edit', { members: { mark: 'n' } });
    const r = other.receive({ ...(sent as Batch), serial: 1 } as never);
    expect(r.own).toBe(false);
  });

  it('stay on a batch made again under a new writer id', () => {
    const replica = new Replica({ schema, writer: A });
    replica.write([layer], 'edit', { members: { mark: 'm' } });
    const change = replica.changeWriter('1DDDDDDDDDDDD');
    expect((change.batches[0] as unknown as Record<string, Value>).mark).toBe('m');
  });
});

describe('the compact form of what an extension adds', () => {
  const extensions = new Extensions([MARKS]);

  it('names its members by its numbers and writes the ids of its operations as numbers', () => {
    const message: ValueObject = {
      type: 'batch',
      writer: A,
      batchNumber: 2,
      seen: 1,
      purpose: 'edit',
      operations: [
        { type: 'tag', id: rid(B, 3), selection: { ids: [rid(A, 1)] }, marked: { field: 'f' } },
      ] as unknown as Value,
      mark: 'm',
    };
    const compact = compactMessage(message, new WriterTable(), extensions);
    expect(valueToJSON(compact)).toEqual({
      '0': 'batch',
      '10': 0,
      '11': 2,
      '12': 1,
      '13': 'edit',
      '14': [{ '0': 'tag', '1': [1, 3], '66': { '68': { $bytes: 'AAI=' } }, '70': { '2': 'f' } }],
      '28': [A, B],
      '62': 'm',
    });
    expect(readableMessage(compact, new WriterTable(), extensions)).toEqual(message);
    // Without the extension, its members keep their names, and its operations their ids as text:
    // the members the protocol names are named by their numbers still
    const plain = compactMessage(message, new WriterTable());
    expect(plain.mark).toBe('m');
    expect((plain['14'] as ValueObject[])[0]).toEqual({
      '0': 'tag',
      '1': rid(B, 3),
      '66': { '68': [rid(A, 1)] },
      marked: { field: 'f' },
    });
  });

  it('refuses a member of a number named by its name, as the protocol refuses its own', () => {
    expect(() =>
      readableMessage({ '0': 'batches', mark: 'm' } as ValueObject, new WriterTable(), extensions),
    ).toThrow(TsuzuriError);
  });
});

describe('the revisions by names an extension adds to a shape', () => {
  const schema = schemaWith([EXAMPLE_EXTENSION]);

  function stateWithRevisions() {
    const hub = new MemorySequencer();
    const a = new MemoryClient(hub, { schema, writer: A });
    hub.submit({
      writer: S,
      batchNumber: 1,
      seen: 0,
      purpose: 'setup',
      operations: [
        { type: 'create', id: SETTINGS, kind: 'settings' },
        { type: 'create', id: L1, kind: 'layer', place: { parent: null, key: 'V' } },
      ],
    });
    a.receive();
    a.replica.write([figure(rid(A, 1), L1, 'V', { geometry: square() })]);
    a.send();
    a.receive();
    const r = a.replica.confirmed.getRecord(rid(A, 1)) as DocumentRecord;
    (r.shapes.get('geometry') as Shape).named = new Map([
      [namedKey('example', 'a'), { serial: 2, writer: B, batchNumber: 4 }],
    ]);
    return a.replica.confirmed;
  }

  it('are in the summary of the shape under the member of the extension, and read back', () => {
    const summary = summarize(stateWithRevisions());
    const shape = summary.records.find((r) => r.id === rid(A, 1))?.shapes?.geometry;
    expect(shape?.example).toEqual({ a: [2, B, 4] });
    expect(summarize(loadSummary(summary, schema))).toEqual(summary);
  });

  it('of a member no extension of the schema adds are refused when a summary is read', () => {
    const summary = summarize(stateWithRevisions());
    expect(() => loadSummary(summary, DRAWING)).toThrow(TsuzuriError);
  });

  it('stay over a whole write of the field, and are taken away by a replace', () => {
    const state = stateWithRevisions();
    const snapshot = summarize(state);
    const example = () =>
      summarize(state).records.find((r) => r.id === rid(A, 1))?.shapes?.geometry?.example;
    const env = { schema, snapshots: { getSnapshot: () => snapshot } };
    const set: Operation = { type: 'set', id: rid(A, 1), field: 'geometry', value: square(5) };
    const written = applyBatch(
      state,
      { writer: A, batchNumber: 3, seen: 2, purpose: 'edit', operations: [set], serial: 3 },
      env,
    );
    expect(written.operations).toEqual([{ status: 'applied' }]);
    expect(example()).toEqual({ a: [2, B, 4] });
    applyBatch(
      state,
      {
        writer: S,
        batchNumber: 2,
        seen: 3,
        purpose: 'job',
        operations: [{ type: 'replace', snapshot: 'v' }],
        serial: 4,
      },
      env,
    );
    expect(example()).toBeUndefined();
  });
});

describe('the members an extension adds to the extra of a snapshot', () => {
  it('are kept by their names, those of the protocol left out', async () => {
    const manifest = packFile(
      writeManifest({
        coordinateSystem: { system: 'plane' },
        partition: { type: 'order' },
        blocks: [],
        extra: {
          serial: 1,
          inlineRecords: [],
          inlineBulkRecords: [],
          blockStates: [],
          blockKinds: [],
          summaryDigests: [],
          summaryDigest: 'd',
          added: { by: 'an extension' },
        },
      }),
    );
    const s = await readSnapshot(manifest);
    expect(s.extra).toEqual({ added: { by: 'an extension' } });
    expect(encodeCanonicalValue(s.extra as ValueObject).length).toBeGreaterThan(0);
  });
});
