// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The compact form: the cases of `vectors/compact.json` are made here and checked from the file,
 * as another implementation does. When the cases change, the file is changed by hand, in the
 * clone of `../tsuzuri`, to the JSON the failing test shows. The compact form, and the operations
 * of the forms refused, are in the file in the JSON form of values of Tabane (bytes as
 * `{"$bytes": base64}`)
 */

import { readFileSync } from 'node:fs';
import {
  Bytes,
  encodeCanonicalValue,
  type Value,
  type ValueObject,
  valueFromJSON,
  valueToJSON,
} from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { Operation } from '../src/batch.js';
import {
  compactMessage,
  compactOperations,
  readableMessage,
  readableOperations,
  WriterTable,
} from '../src/compact.js';
import { TsuzuriError } from '../src/errors.js';
import { parseRecordId } from '../src/ids.js';
import { toHex } from '../src/util.js';
import { type Message, MessageCodec } from '../src/wire.js';
import { prettyJson } from './pretty-json.js';
import { A, B, BASE_VECTORS, C, eid, L1, rid, S, square } from './scenarios/common.js';

const FILE = `${BASE_VECTORS}compact.json`;
const DOCUMENT = '6f1c2a3e-0000-4000-8000-000000000001';

/** Every operation, with ids of three writers */
const EVERY_OPERATION: Operation[] = [
  {
    type: 'create',
    id: rid(A, 1),
    kind: 'figure',
    place: { parent: L1, key: 'V' },
    fields: { geometry: square(), 'p.link': rid(B, 2), 'p.type': 'kept', '7': 'kept' },
  },
  {
    type: 'set',
    id: rid(B, 2),
    field: 'name',
    value: { type: 'kept', id: rid(B, 2) },
  },
  { type: 'place', id: rid(B, 2), parent: null, key: 'W' },
  { type: 'delete', id: 'item:0001' },
  { type: 'restore', id: rid(B, 3), condition: { revision: { writer: A, batchNumber: 2 } } },
  { type: 'max', id: '0000000000000-0', field: 'counter.figure', value: 4 },
  {
    type: 'attach',
    block: 'b1',
    kind: 'figure',
    writer: A,
    first: 10,
    count: 3,
    parent: L1,
    key: 'X',
  },
  {
    type: 'attach',
    block: 'b1',
    kind: 'figure',
    writer: A,
    first: 13,
    count: 2,
    row: 3,
    parent: rid(B, 2),
    key: 'X',
  },
  { type: 'detach', attach: rid(A, 10) },
  { type: 'vertexMove', id: rid(A, 1), field: 'geometry', element: eid(A, 3, 2), at: [1, 2] },
  {
    type: 'vertexInsert',
    id: rid(A, 1),
    field: 'geometry',
    in: eid(A, 3, 0),
    after: eid(B, 1, 1),
    element: eid(A, 3, 6),
    at: [3, 4],
  },
  {
    type: 'vertexInsert',
    id: rid(A, 1),
    field: 'geometry',
    in: eid(A, 3, 0),
    before: eid(B, 1, 1),
    element: eid(A, 3, 8),
    at: [5, 6],
  },
  {
    type: 'partInsert',
    id: rid(A, 1),
    field: 'geometry',
    before: eid(A, 3, 0),
    element: eid(A, 3, 7),
    value: [
      [0, 0],
      [1, 1],
    ],
  },
  { type: 'vertexDelete', id: rid(A, 1), field: 'geometry', element: eid(A, 3, 2) },
  {
    type: 'partRestore',
    id: rid(A, 1),
    field: 'geometry',
    element: eid(A, 3, 7),
    condition: { revision: { writer: A, batchNumber: 3 } },
  },
  // The operations of texts, which this implementation does not apply: their form is that of the
  // protocol all the same (section 11.8)
  {
    type: 'textInsert',
    id: rid(A, 1),
    field: 'name',
    after: eid(B, 1, 3),
    character: eid(A, 3, 9),
    text: 'ab',
  } as unknown as Operation,
  {
    type: 'textInsert',
    id: rid(A, 1),
    field: 'name',
    before: eid(A, 3, 9),
    character: eid(A, 3, 11),
    text: 'c',
  } as unknown as Operation,
  {
    type: 'textDelete',
    id: rid(A, 1),
    field: 'name',
    characters: [eid(A, 3, 9), eid(B, 1, 3)],
  } as unknown as Operation,
  {
    type: 'textRestore',
    id: rid(A, 1),
    field: 'name',
    characters: [eid(A, 3, 9)],
    condition: { revision: { writer: A, batchNumber: 3 } },
  } as unknown as Operation,
];

/** Cases: the messages one side sends in order, over the table of its writers, from empty */
const CASES: { name: string; messages: ValueObject[] }[] = [
  {
    name: 'a replica to a sequencer',
    messages: [
      {
        type: 'hello',
        protocol: 'tsuzuri/1.0',
        document: DOCUMENT,
        writer: A,
        adopt: [C],
        seen: 7,
        schema: { name: 'example.drawing', version: '1.0' },
        capabilities: ['presence', 'blocks'],
        credential: { token: 'abc', type: 'kept' },
      },
      {
        type: 'batch',
        writer: A,
        batchNumber: 3,
        seen: 7,
        purpose: 'edit',
        operations: EVERY_OPERATION as unknown as Value,
        time: 1760000000000,
      },
      {
        type: 'batch',
        writer: A,
        batchNumber: 4,
        seen: 8,
        purpose: 'undo',
        operations: [{ type: 'set', id: rid(A, 1), field: 'name', value: rid(S, 1) }],
      },
      {
        type: 'batch',
        writer: C,
        batchNumber: 1,
        seen: 8,
        purpose: 'edit',
        operations: [{ type: 'set', id: rid(C, 1), field: 'name', value: 'c' }],
        previousWriters: [A],
      },
      { type: 'catchUp', serial: 12 },
      {
        type: 'presence',
        state: { cursor: [1, 2], type: 'kept' },
        drags: {
          a: { id: rid(A, 1) },
          b: { id: rid(B, 2), field: 'geometry', elements: [eid(B, 1, 0)] },
        },
      },
      { type: 'snapshotPut', serial: 12, name: 'n1', summaryDigest: 'd1' },
    ],
  },
  {
    name: 'a sequencer to a replica',
    messages: [
      {
        type: 'welcome',
        protocol: 'tsuzuri/1.0',
        serial: 12,
        snapshot: { name: 'n1', serial: 10, summaryDigest: 'd1' },
        capabilities: ['presence', 'blocks', 'rules'],
        limits: { batchBytes: 1048576, recordBytes: 65536, records: 0, presenceBytes: 65536 },
        durable: true,
        readOnly: false,
      },
      { type: 'accepted', writer: A, batchNumber: 3, serial: 13 },
      {
        type: 'batches',
        batches: [
          {
            serial: 14,
            writer: B,
            batchNumber: 5,
            seen: 12,
            purpose: 'edit',
            operations: [
              { type: 'set', id: rid(A, 1), field: 'p.name', value: 'b' },
              {
                type: 'vertexMove',
                id: rid(A, 1),
                field: 'geometry',
                element: eid(A, 3, 1),
                at: [5, 5],
              },
            ],
            acceptedAt: 1760000000123,
            time: 1760000000100,
            user: { id: 'bob', verified: true },
            route: 'client',
            token: 't1',
            decision: 'edit',
          },
          {
            serial: 15,
            writer: S,
            batchNumber: 1,
            seen: 14,
            purpose: 'job',
            operations: [{ type: 'replace', snapshot: 'n2' }],
            acceptedAt: 1760000000200,
            user: { id: 'job', verified: true },
            route: 'job',
            decision: 'edit',
          },
        ],
      },
      {
        type: 'refused',
        writer: A,
        batchNumber: 6,
        retryable: false,
        reason: 'rules',
        skipped: { reason: 'parentMissing', operation: 0 },
      },
      {
        type: 'refused',
        writer: A,
        batchNumber: 7,
        retryable: false,
        reason: 'limit',
        limit: 'batchBytes',
        limitValue: 2000000,
        current: 1048576,
      },
      { type: 'reset', snapshot: null },
      {
        type: 'presence',
        writer: B,
        user: { id: 'bob', name: 'Bob' },
        state: { cursor: [3, 4] },
        drags: { a: { id: rid(A, 1), field: 'geometry', elements: [eid(A, 3, 1)] } },
        whole: true,
        follows: { writer: B, batchNumber: 2 },
        serial: 11,
      },
      // The name of the user may be left out for a receiver
      { type: 'presence', writer: C, user: { id: 'carol' }, state: { cursor: [5, 6] }, drags: {} },
      { type: 'notice', body: { text: 'maintenance at noon', type: 'kept' } },
      { type: 'permission', readOnly: true },
      { type: 'maintenance', on: true },
      { type: 'closing', reason: 'schema', retryable: false },
      { type: 'closing', reason: 'full', retryable: true, retryAfter: 7500 },
    ],
  },
  {
    name: 'a batch of a server, and what is not an id stays',
    messages: [
      {
        type: 'batch',
        writer: S,
        batchNumber: 1,
        seen: 0,
        purpose: 'setup',
        operations: [
          { type: 'create', id: '0000000000000-0', kind: 'settings' },
          { type: 'set', id: 5, field: 'name', value: 1 },
          { type: 'replace', snapshot: 'abc' },
          { type: 'textInsert', id: rid(A, 1), future: 1 },
          {
            type: 'create',
            id: '1AAAAAAAAAAAA-a',
            kind: 'layer',
            place: { parent: null, key: 'V' },
          },
        ],
      },
    ],
  },
  {
    name: 'operations of many records',
    messages: [
      {
        type: 'batch',
        writer: B,
        batchNumber: 2,
        seen: 9,
        purpose: 'edit',
        operations: [
          {
            type: 'setMany',
            selection: {
              rows: [
                [rid(A, 10), [0, [2, 3]]],
                [rid(C, 1), [[0, 100000]]],
              ],
              ids: [rid(A, 1), 'item:0001', rid(B, 2), rid(C, 4)],
            },
            field: 's.color',
            value: { ids: [rid(A, 1)], rows: 1 },
          },
          { type: 'setMany', selection: { ids: [rid(A, 2)] }, field: 's.color' },
          { type: 'setMany', selection: { rows: [[rid(A, 10), [1]]] }, field: 'p.n', value: 3 },
        ],
      },
      {
        type: 'batch',
        writer: B,
        batchNumber: 3,
        seen: 10,
        purpose: 'edit',
        operations: [{ type: 'setMany', selection: { ids: [rid(C, 4)] }, field: 'p.n', value: 4 }],
      },
      {
        type: 'batch',
        writer: B,
        batchNumber: 4,
        seen: 11,
        purpose: 'edit',
        operations: [
          { type: 'deleteMany', selection: { rows: [[rid(A, 10), [[0, 4]]]] } },
          {
            type: 'restoreMany',
            selection: { ids: [rid(A, 1), rid(A, 2)] },
            condition: { revision: { writer: B, batchNumber: 1 } },
          },
        ],
      },
    ],
  },
  {
    name: 'the lists of selections as bytes',
    messages: [
      {
        type: 'batch',
        writer: A,
        batchNumber: 1,
        seen: 0,
        purpose: 'edit',
        operations: [
          {
            type: 'setMany',
            selection: {
              rows: [
                [rid(A, 10), [0, [2, 3], 10, [4, 2], [20, 1]]],
                [rid(C, 1), [7, 3]],
              ],
            },
            field: 's.color',
            value: 'red',
          },
          {
            type: 'setMany',
            selection: { ids: [rid(A, 5), rid(A, 3), rid(B, 1000), rid(A, 4)] },
            field: 's.color',
            value: 'blue',
          },
          {
            type: 'setMany',
            selection: {
              rows: [[rid(B, 7), [[0, 100000]]]],
              ids: [rid(A, 1), 'item:0001', rid(B, 2)],
            },
            field: 'p.n',
            value: 1,
          },
          {
            type: 'setMany',
            selection: { rows: [[rid(B, 7), [63]]], ids: [] },
            field: 'p.n',
            value: 2,
          },
        ],
      },
    ],
  },
];

/** Bytes, as a value */
const bytes = (...b: number[]) => new Bytes(new Uint8Array(b));

/** Forms that are refused: the readable form has no compact form, or the compact form is not one */
const INVALID: {
  name: string;
  table: string[];
  form: 'readable' | 'compact';
  operations: Value;
}[] = [
  {
    name: 'an array as a record id of the readable form',
    table: [],
    form: 'readable',
    operations: [{ type: 'set', id: [0, 1] }],
  },
  {
    name: 'a number as a writer of the readable form',
    table: [],
    form: 'readable',
    operations: [{ type: 'attach', writer: 3 }],
  },
  {
    name: 'a member named by a number in the readable form',
    table: [],
    form: 'readable',
    operations: [{ type: 'set', '2': 'name' }],
  },
  {
    name: 'a record id as text in the compact form',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'set', '1': rid(A, 1) }],
  },
  {
    name: 'a writer as text in the compact form',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'attach', '10': A }],
  },
  {
    name: 'a writer not in the table',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'set', '1': [1, 1] }],
  },
  {
    name: 'an array of three numbers as a record id',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'set', '1': [0, 1, 2] }],
  },
  {
    name: 'a negative number in an id',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'set', '1': [0, -1] }],
  },
  {
    name: 'a member named by its name in the compact form',
    table: [A],
    form: 'compact',
    operations: [{ type: 'set', '1': [0, 1] }],
  },
  {
    name: 'an array in the ids of a selection of the readable form',
    table: [],
    form: 'readable',
    operations: [{ type: 'setMany', selection: { ids: [[0, 1]] }, field: 'name' }],
  },
  {
    name: 'a record id as text in the ids of a selection of the compact form',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'setMany', '2': 'name', '66': { '68': [rid(A, 1)] } }],
  },
  {
    name: 'a member of a selection named by its name in the compact form',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'setMany', '2': 'name', '66': { ids: [[0, 1]] } }],
  },
  {
    name: 'bytes as the rows of an attach of a selection of the readable form',
    table: [],
    form: 'readable',
    operations: [{ type: 'setMany', selection: { rows: [[rid(A, 10), bytes(0)]] }, field: 'name' }],
  },
  {
    name: 'bytes as the ids of a selection of the readable form',
    table: [],
    form: 'readable',
    operations: [{ type: 'setMany', selection: { ids: bytes(0, 2) }, field: 'name' }],
  },
  {
    name: 'rows of a selection whose bytes end inside a number',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'setMany', '2': 'name', '66': { '67': [[[0, 10], bytes(0x80)]] } }],
  },
  {
    name: 'a run of rows of a selection without its count',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'setMany', '2': 'name', '66': { '67': [[[0, 10], bytes(0x01)]] } }],
  },
  {
    name: 'ids of a selection whose bytes end inside an id',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'setMany', '2': 'name', '66': { '68': bytes(0x00) } }],
  },
  {
    name: 'a number of more than 10 bytes in a selection',
    table: [A],
    form: 'compact',
    operations: [
      {
        '0': 'setMany',
        '2': 'name',
        '66': {
          '67': [
            [[0, 10], bytes(0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00)],
          ],
        },
      },
    ],
  },
  {
    name: 'a number of a selection not in its shortest form',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'setMany', '2': 'name', '66': { '67': [[[0, 10], bytes(0x80, 0x00)]] } }],
  },
  {
    name: 'a run of 0 rows in a selection',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'setMany', '2': 'name', '66': { '67': [[[0, 10], bytes(0x01, 0x00)]] } }],
  },
  {
    name: 'a row before 0 in a selection',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'setMany', '2': 'name', '66': { '67': [[[0, 10], bytes(0x02)]] } }],
  },
  {
    name: 'a row over 2^53 - 1 in a selection',
    table: [A],
    form: 'compact',
    operations: [
      {
        '0': 'setMany',
        '2': 'name',
        '66': { '67': [[[0, 10], bytes(0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x40)]] },
      },
    ],
  },
  {
    name: 'a run of rows that ends over 2^53 - 1 in a selection',
    table: [A],
    form: 'compact',
    operations: [
      {
        '0': 'setMany',
        '2': 'name',
        '66': { '67': [[[0, 10], bytes(0xf9, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x3f, 0x02)]] },
      },
    ],
  },
  {
    name: 'a writer not in the table in the ids bytes of a selection',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'setMany', '2': 'name', '66': { '68': bytes(0x02, 0x02) } }],
  },
  {
    name: 'a record number before 0 in the ids bytes of a selection',
    table: [A],
    form: 'compact',
    operations: [{ '0': 'setMany', '2': 'name', '66': { '68': bytes(0x00, 0x01) } }],
  },
];

/** Unsigned LEB128 and zigzag, with big integers, as the protocol writes them (a reference) */
function leb(out: number[], v: bigint): void {
  do {
    let b = Number(v & 127n);
    v >>= 7n;
    if (v > 0n) b |= 128;
    out.push(b);
  } while (v > 0n);
}

const zigzag = (d: bigint) => (d >= 0n ? 2n * d : -2n * d - 1n);

/** The bytes of a list of rows of an attach, as the protocol writes them (a reference) */
function referenceRows(list: readonly (number | readonly [number, number])[]): Bytes {
  const out: number[] = [];
  let end = 0n;
  for (const x of list) {
    if (typeof x === 'number') {
      leb(out, zigzag(BigInt(x) - end) * 2n);
      end = BigInt(x) + 1n;
    } else {
      leb(out, zigzag(BigInt(x[0]) - end) * 2n + 1n);
      leb(out, BigInt(x[1]));
      end = BigInt(x[0]) + BigInt(x[1]);
    }
  }
  return new Bytes(new Uint8Array(out));
}

/** The bytes of the record ids `[w, n]` of a selection, as the protocol writes them (a reference) */
function referenceIds(ids: readonly (readonly [number, number])[]): Bytes {
  const out: number[] = [];
  let w = 0n;
  let n = 0n;
  for (const [a, b] of ids) {
    leb(out, zigzag(BigInt(a) - w));
    leb(out, zigzag(BigInt(b) - n));
    w = BigInt(a);
    n = BigInt(b);
  }
  return new Bytes(new Uint8Array(out));
}

function buildCases(list: typeof CASES) {
  return list.map((c) => {
    const table = new WriterTable();
    return {
      name: c.name,
      messages: c.messages.map((readable) => {
        const compact = compactMessage(readable, table);
        return {
          readable,
          compact: valueToJSON(compact),
          hex: toHex(encodeCanonicalValue(compact)),
        };
      }),
    };
  });
}

function build() {
  const invalid = INVALID.map((c) => ({ ...c, operations: valueToJSON(c.operations) }));
  return { protocol: 'tsuzuri/1.0', cases: buildCases(CASES), invalid };
}

describe('the compact form', () => {
  // The files are compared as JSON: how they are laid out is not of the protocol
  it('compact.json', () => {
    const text = `${prettyJson(build())}\n`;
    expect(JSON.parse(readFileSync(FILE, 'utf8'))).toEqual(JSON.parse(text));
  });

  // The cases are read from the files, as another implementation reads them
  const file = JSON.parse(readFileSync(FILE, 'utf8')) as ReturnType<typeof build>;
  for (const c of file.cases) {
    it(c.name, () => {
      const out = new WriterTable();
      const back = new WriterTable();
      for (const m of c.messages) {
        const compact = compactMessage(m.readable, out);
        expect(valueToJSON(compact)).toEqual(m.compact);
        expect(toHex(encodeCanonicalValue(compact))).toBe(m.hex);
        // The receiver adds the writers of the message, then reads the readable form back
        const sent = valueFromJSON(m.compact) as ValueObject;
        expect(readableMessage(sent, back)).toEqual(m.readable);
      }
    });
  }
  for (const c of file.invalid) {
    it(`refuses ${c.name}`, () => {
      const table = new WriterTable();
      table.add(c.table);
      const operations = valueFromJSON(c.operations);
      const f = () =>
        c.form === 'readable'
          ? compactOperations(operations, table)
          : readableOperations(operations, table);
      expect(f).toThrow(TsuzuriError);
    });
  }

  it('writes the lists of a selection in the form of fewer canonical bytes, and reads them back', () => {
    // Lists of rows and ids of every size, close in number and far apart, in and out of order
    let seed = 7;
    const next = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed % n;
    };
    const spans = [4, 64, 200, 9000, 2 ** 20, 2 ** 40, 2 ** 52];
    const writers = [A, B, C];
    for (let k = 0; k < 400; k++) {
      const span = spans[k % spans.length] as number;
      const list: (number | [number, number])[] = [];
      for (let i = next(6); i > 0; i--) {
        const first = next(span);
        list.push(next(3) === 0 ? [first, 1 + next(span)] : first);
      }
      const ids = Array.from({ length: next(5) }, () =>
        rid(writers[next(3)] as string, next(span)),
      );
      const op = {
        type: 'setMany',
        selection: { rows: [[rid(A, 10), list]], ids },
        field: 'name',
      } as unknown as Value;
      const table = new WriterTable();
      const [compact] = compactOperations([op], table) as ValueObject[];
      const selection = (compact as ValueObject)['66'] as ValueObject;
      const rows = ((selection['67'] as Value[])[0] as Value[])[1] as Value;
      const idsForm = selection['68'] as Value;
      // The form written is the one of fewer canonical bytes, the list when they are the same
      const idsList = ids.map((id) => {
        const p = parseRecordId(id) as { writer: string; number: number };
        return [table.ids.indexOf(p.writer), p.number];
      });
      const size = (v: Value) => encodeCanonicalValue(v).length;
      const rowsRef = referenceRows(list);
      const idsRef = referenceIds(idsList as [number, number][]);
      if (rows instanceof Bytes) {
        expect(rows.toString()).toBe(rowsRef.toString());
        expect(size(rows)).toBeLessThan(size(list));
      } else {
        expect(rows).toEqual(list);
        expect(size(list)).toBeLessThanOrEqual(size(rowsRef));
      }
      if (idsForm instanceof Bytes) {
        expect(idsForm.toString()).toBe(idsRef.toString());
        expect(size(idsForm)).toBeLessThan(size(idsList));
      } else {
        expect(idsForm).toEqual(idsList);
        expect(size(idsList)).toBeLessThanOrEqual(size(idsRef));
      }
      expect(readableOperations([compact as Value], table)).toEqual([op]);
    }
  });

  it('reads back the lists of a selection at the ends of the range of the numbers', () => {
    const max = Number.MAX_SAFE_INTEGER;
    const list: (number | [number, number])[] = [max, 0, [0, max], [max - 1, 1], max, 0];
    const ids = [rid(A, max), rid(A, 0), rid(B, max), rid(A, max)];
    const op = { type: 'setMany', selection: { rows: [[rid(A, 10), list]], ids }, field: 'name' };
    const table = new WriterTable();
    const compact = compactOperations([op] as unknown as Value, table) as ValueObject[];
    const selection = (compact[0] as ValueObject)['66'] as ValueObject;
    expect(((selection['67'] as Value[])[0] as Value[])[1]).toBeInstanceOf(Bytes);
    expect(selection['68']).toBeInstanceOf(Bytes);
    expect((((selection['67'] as Value[])[0] as Value[])[1] as Bytes).toString()).toBe(
      referenceRows(list).toString(),
    );
    expect(readableOperations(compact, table)).toEqual([op]);
  });

  it('carries the deepest value of a field in every message that holds batches', () => {
    let deep: Value = 1;
    for (let i = 0; i < 24; i++) deep = [deep];
    const batch = {
      writer: '1AAAAAAAAAAAA',
      batchNumber: 1,
      seen: 0,
      purpose: 'edit',
      operations: [
        { type: 'create', id: '1AAAAAAAAAAAA-1', kind: 'sticker', fields: { deep } },
        { type: 'set', id: '1AAAAAAAAAAAA-1', field: 'deep', value: deep },
      ] as Value,
    };
    const messages: Message[] = [
      { type: 'batch', ...batch },
      { type: 'batches', batches: [{ ...batch, serial: 1 }] },
    ];
    for (const message of messages) {
      const read = new MessageCodec().decode(new MessageCodec().encode(message));
      expect(read).toEqual(message);
    }
  });

  it('reads operations back from the compact form of a log', () => {
    const table = new WriterTable();
    const compact = compactOperations(EVERY_OPERATION as unknown as Value, table);
    expect(readableOperations(compact, table)).toEqual(EVERY_OPERATION);
  });
});
