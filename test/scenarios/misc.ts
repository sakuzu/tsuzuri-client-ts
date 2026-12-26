// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** Max, replace and the order of the root */

import {
  BigInteger,
  Bytes,
  CalendarDate,
  DateTime,
  Decimal,
  Duration,
  Reference,
  TimeOfDay,
  type Value,
  valueToJSON,
} from '@sakuzu/tabane';
import type { Operation } from '../../src/batch.js';
import { summaryDigest } from '../../src/summary.js';
import { runBatches } from '../vector-runner.js';
import { A, B, DRAWING, eq, L1, rec, rid, S, type Scenario, SETTINGS, Seq } from './common.js';

function maxGrows(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'max', id: SETTINGS, field: 'counter.figure', value: 3 }]);
  q.add(B, 1, [{ type: 'max', id: SETTINGS, field: 'counter.figure', value: 2 }]);
  q.add(B, 1, [{ type: 'max', id: SETTINGS, field: 'counter.figure', value: 5 }]);
  q.add(A, 1, [{ type: 'max', id: L1, field: 'name', value: 5 }]);
  return {
    name: 'max-grows',
    description:
      'A number written by max only grows, whoever writes it and whatever they had seen: a smaller value changes nothing. Max of a field that is not a number is malformed.',
    batches: q.batches,
    expect: ['ok', 'ok', ['unchanged'], 'ok', { skip: 'invalid', op: 0 }],
    check: (s) => eq(rec(s, SETTINGS).fields['counter.figure'], 5, 'counter'),
  };
}

function replaceByClient(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'replace', snapshot: 'v1' }]);
  return {
    name: 'replace-by-client',
    description: 'Only a writer of a server replaces a document.',
    batches: q.batches,
    expect: ['ok', { skip: 'invalid', op: 0 }],
  };
}

function rootOrder(): Scenario {
  const q = new Seq().setup();
  const l2 = rid(A, 1);
  const l3 = rid(B, 1);
  q.add(A, 1, [{ type: 'create', id: l2, kind: 'layer', place: { parent: null, key: 'k' } }]);
  q.add(B, 1, [{ type: 'create', id: l3, kind: 'layer', place: { parent: null, key: 'F' } }]);
  q.add(S, 3, [
    { type: 'create', id: 'legacy-a', kind: 'layer', place: { parent: null, key: 'k' } },
  ]);
  return {
    name: 'order-root',
    description:
      'The records at the root are in the order of their keys, then of the UTF-8 bytes of their ids, opaque ids included.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => eq(s.order.$root, [l3, L1, l2, 'legacy-a'], 'order'),
  };
}

function noRoot(): Scenario {
  const q = new Seq();
  q.add(S, 0, [
    { type: 'create', id: '0000000000000-0', kind: 'settings', fields: { background: 'white' } },
  ]);
  return {
    name: 'order-none',
    description:
      'The order of the children has a member for each parent a record is placed under only: a document whose records have no place has none, not even for the root.',
    batches: q.batches,
    expect: ['ok'],
    check: (s) => eq(s.order, {}, 'order'),
  };
}

function deletedOnly(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'delete', id: L1 }]);
  return {
    name: 'order-deleted',
    description: 'A record that is deleted keeps its place, and the order of the children has it.',
    batches: q.batches,
    expect: ['ok', 'ok'],
    check: (s) => eq(s.order, { $root: [L1] }, 'order'),
  };
}

function dates(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  const born = CalendarDate.parse('1868-10-23');
  q.add(A, 1, [
    {
      type: 'create',
      id: x,
      kind: 'figure',
      place: { parent: L1, key: 'V' },
      fields: {
        'p.born': born,
        'p.at': DateTime.parse('2026-10-16T00:30:00Z'),
        'p.text': '1868-10-23',
      },
    },
  ]);
  q.add(B, 2, [{ type: 'set', id: x, field: 'p.born', value: CalendarDate.parse('1868-10-23') }]);
  q.add(B, 2, [
    { type: 'set', id: x, field: 'p.at', value: DateTime.parse('2026-10-16T09:30:00+09:00') },
  ]);
  q.add(B, 2, [{ type: 'set', id: x, field: 'p.text', value: born }]);
  return {
    name: 'values-dates',
    description:
      'A date and a date-time are values of their own: the same date written again changes nothing; the same instant with an offset is another value than without one; a date is not the string of its text.',
    batches: q.batches,
    expect: ['ok', 'ok', ['unchanged'], 'ok', 'ok'],
    check: (s) =>
      eq(
        rec(s, x).fields,
        {
          'p.at': { $datetime: '2026-10-16T09:30:00+09:00' },
          'p.born': { $date: '1868-10-23' },
          'p.text': { $date: '1868-10-23' },
        },
        'fields',
      ),
  };
}

function kinds(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [
    {
      type: 'create',
      id: x,
      kind: 'figure',
      place: { parent: L1, key: 'V' },
      fields: {
        'p.osm': new BigInteger(2n ** 60n),
        'p.area': Decimal.parse('1.10'),
        'p.raw': new Bytes(new Uint8Array([1, 2])),
        'p.opens': TimeOfDay.parse('09:30:00'),
        'p.at': DateTime.parse('2026-10-16T09:30:00'),
        'p.span': Duration.parse('P1D'),
        'p.target': new Reference(L1),
      },
    },
  ]);
  q.add(B, 2, [{ type: 'set', id: x, field: 'p.area', value: Decimal.parse('1.10') }]);
  q.add(B, 2, [{ type: 'set', id: x, field: 'p.area', value: Decimal.parse('1.1') }]);
  q.add(B, 2, [{ type: 'set', id: x, field: 'p.target', value: new Reference(L1) }]);
  q.add(B, 2, [
    { type: 'set', id: x, field: 'p.at', value: DateTime.parse('2026-10-16T09:30:00Z') },
  ]);
  q.add(B, 2, [{ type: 'set', id: x, field: 'p.osm', value: 2 ** 60 }]);
  return {
    name: 'values-kinds',
    description:
      'Big integers, decimals, bytes, times, local date-times, durations and references are values of their own: the same decimal written again changes nothing, but another scale is another value; a reference to the same record changes nothing; a local date-time is another value than the UTC one of the same clock; a big integer is not the float64 of the same integer.',
    batches: q.batches,
    expect: ['ok', 'ok', ['unchanged'], 'ok', ['unchanged'], 'ok', 'ok'],
    check: (s) =>
      eq(
        valueToJSON(rec(s, x).fields),
        {
          'p.area': { $decimal: '1.1' },
          'p.at': { $datetime: '2026-10-16T09:30:00Z' },
          'p.opens': { $time: '09:30:00' },
          'p.osm': { $number: '1152921504606847000' },
          'p.raw': { $bytes: 'AQI=' },
          'p.span': { $duration: 'P1D' },
          'p.target': { $reference: L1 },
        },
        'fields',
      ),
  };
}

function notFinite(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [
    {
      type: 'create',
      id: x,
      kind: 'figure',
      place: { parent: L1, key: 'V' },
      fields: {
        'p.ratio': Number.NaN,
        'p.upper': Number.POSITIVE_INFINITY,
        'p.lower': Number.NEGATIVE_INFINITY,
      },
    },
  ]);
  q.add(B, 2, [{ type: 'set', id: x, field: 'p.ratio', value: Number.NaN }]);
  q.add(B, 2, [{ type: 'set', id: x, field: 'p.upper', value: Number.NEGATIVE_INFINITY }]);
  q.add(B, 2, [
    { type: 'max', id: SETTINGS, field: 'counter.figure', value: Number.POSITIVE_INFINITY },
  ]);
  q.add(B, 2, [{ type: 'set', id: SETTINGS, field: 'counter.figure', value: Number.NaN }]);
  return {
    name: 'values-not-finite',
    description:
      'NaN and the infinities are values, so no number a source holds is lost: NaN written again changes nothing (there is one NaN), an infinity is another value than the other. A field merged as max holds a finite number only, and max takes one.',
    batches: q.batches,
    expect: [
      'ok',
      'ok',
      ['unchanged'],
      'ok',
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
    ],
    check: (s) =>
      eq(
        valueToJSON(rec(s, x).fields),
        {
          'p.lower': { $number: '-Infinity' },
          'p.ratio': { $number: 'NaN' },
          'p.upper': { $number: '-Infinity' },
        },
        'fields',
      ),
  };
}

function minorVersion(): Scenario {
  const q = new Seq().setup();
  const n = rid(A, 1);
  q.add(A, 1, [
    {
      type: 'create',
      id: n,
      kind: 'note',
      place: { parent: L1, key: 'V' },
      fields: { text: 'hi' },
    },
  ]);
  q.add(B, 1, [{ type: 'create', id: rid(B, 1), kind: 'note', place: { parent: null, key: 'k' } }]);
  q.add(B, 2, [{ type: 'set', id: L1, field: 'label', value: 5 }]);
  return {
    name: 'schema-minor-version',
    schema: 'drawing-1.1',
    description:
      'A minor version of the schema adds a kind (note, under layers) and a field (label, a string). The rules take what a minor version added as what no schema names, so a replica of 1.0 and one of 1.1 decide every batch the same way: a note at the root and a label that is a number are applied by both (a writer of 1.1 checks them before it writes).',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(
        summaryDigest(s),
        summaryDigest(runBatches(DRAWING, q.batches).state),
        'the digest under 1.0',
      );
    },
  };
}

function namesLikeMembers(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  const y = rid(A, 2);
  // Parsed from JSON: a literal `__proto__` key would set the prototype instead of a field
  const fields = JSON.parse('{"__proto__":{"a":1},"constructor":[1],"toString":"t"}') as Record<
    string,
    Value
  >;
  const setProto = (id: string, value: number) =>
    JSON.parse(JSON.stringify({ type: 'set', id, field: '__proto__', value })) as Operation;
  q.add(A, 1, [
    { type: 'create', id: x, kind: 'constructor', place: { parent: L1, key: 'V' }, fields },
    { type: 'create', id: y, kind: '__proto__', place: { parent: x, key: 'V' } },
    setProto(L1, 2),
    { type: 'max', id: SETTINGS, field: 'toString', value: 3 },
  ]);
  q.add(B, 1, [setProto(x, 3)]);
  return {
    name: 'names-like-members',
    description:
      'Kinds and fields named like the members every object of JavaScript has (__proto__, constructor, toString) are kinds and fields like any other: the schema does not name them, so they are open.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok'],
    check: (s) => {
      eq(Object.keys(rec(s, x).fields).sort(), ['__proto__', 'constructor', 'toString'], 'fields');
      eq(Object.getOwnPropertyDescriptor(rec(s, x).fields, '__proto__')?.value, 3, 'x');
      eq(rec(s, y).live, true, 'y');
      eq(Object.keys(rec(s, L1).fields).sort(), ['__proto__', 'name'], 'layer');
    },
  };
}

/** The protocol, section 7.4: every target keeps the last write the snapshot of a migrate holds */
function migrateKeepsLastWrites(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'delete', id: L1 }]);
  const m2 = runBatches(DRAWING, q.batches).state;
  q.add(
    S,
    2,
    [{ type: 'migrate', snapshot: 'm2', schema: { name: 'example.drawing', version: '2.0' } }],
    'job',
  );
  q.add(
    A,
    3,
    [{ type: 'restore', id: L1, condition: { revision: { writer: A, batchNumber: 1 } } }],
    'undo',
  );
  q.add(B, 4, [{ type: 'set', id: L1, field: 'name', value: 'Layer 2' }]);
  return {
    name: 'migrate-keeps-last-writes',
    description:
      'A deletes a layer; a server migrates the document to a new major version of its schema, with a snapshot of the state; A, who saw the migrate, restores the layer under the condition that its delete is the revision. The migrate is the revision of nothing, so the condition holds and the layer is restored. B then renames it: the batches after the migrate are read with the schema the vector names, of which the new major version changes no kind and no field.',
    snapshots: { m2 },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(rec(s, L1).live, true, 'live');
      eq(rec(s, L1).fields.name, 'Layer 2', 'name');
    },
  };
}

export const scenarios: Scenario[] = [
  maxGrows(),
  replaceByClient(),
  rootOrder(),
  noRoot(),
  deletedOnly(),
  dates(),
  kinds(),
  notFinite(),
  minorVersion(),
  namesLikeMembers(),
  migrateKeepsLastWrites(),
];
