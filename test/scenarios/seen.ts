// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Writes of one target: the batches are applied in the order of their serials, so of two writes
 * of one target the later serial stays, whoever wrote them and whatever each had seen (the
 * protocol, section 8.3). Writes of different targets all stay
 */

import { A, B, C, eq, figure, L1, rec, rid, type Scenario, Seq } from './common.js';

function laterStays(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'set', id: L1, field: 'name', value: 'A' }]);
  q.add(B, 1, [{ type: 'set', id: L1, field: 'name', value: 'B' }]);
  return {
    name: 'seen-later-stays',
    description:
      'Two writers write one field without seeing each other: the write the sequencer took later stays, whatever each writer had seen.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok'],
    check: (s) => {
      eq(rec(s, L1).fields.name, 'B', 'name');
      eq(rec(s, L1).writes?.name, [3, B, 1], 'last write of name');
    },
  };
}

function afterSeeing(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'set', id: L1, field: 'name', value: 'A' }]);
  q.add(B, 2, [{ type: 'set', id: L1, field: 'name', value: 'B' }]);
  return {
    name: 'seen-after-seeing',
    description: 'A writer that had seen the write of another writes over it.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok'],
    check: (s) => eq(rec(s, L1).fields.name, 'B', 'name'),
  };
}

function ownWritesInARow(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'set', id: L1, field: 'name', value: 'A1' }]);
  q.add(B, 1, [{ type: 'set', id: L1, field: 'opacity', value: 0.5 }]);
  q.add(A, 1, [{ type: 'set', id: L1, field: 'name', value: 'A2' }]);
  q.add(B, 1, [{ type: 'set', id: L1, field: 'name', value: 'B' }]);
  return {
    name: 'seen-own-writes-in-a-row',
    description:
      'A writer writes a field twice without waiting for the serial of the first, and another writer that had seen neither writes it after: the latest serial stays. The write of another field stays.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(rec(s, L1).fields.name, 'B', 'name');
      eq(rec(s, L1).fields.opacity, 0.5, 'opacity');
    },
  };
}

function sameValue(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'set', id: L1, field: 'name', value: 'X' }]);
  q.add(B, 1, [{ type: 'set', id: L1, field: 'name', value: 'X' }]);
  return {
    name: 'seen-same-value',
    description:
      'A write of the value the field holds changes nothing: it is unchanged, and the revision stays the first one.',
    batches: q.batches,
    expect: ['ok', 'ok', ['unchanged']],
    check: (s) => eq(rec(s, L1).writes?.name, [2, A, 1], 'last write of name'),
  };
}

function fieldsAndKeys(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  q.add(A, 1, [figure(x, L1, 'V', { 'p.height': 3, 'p.width': 4, 's.color': 'red' })]);
  q.add(A, 2, [{ type: 'set', id: x, field: 'p.height', value: 5 }]);
  q.add(B, 2, [{ type: 'set', id: x, field: 'p.width' }]);
  q.add(C, 2, [{ type: 'set', id: x, field: 's.color', value: null }]);
  q.add(B, 2, [{ type: 'set', id: x, field: 'p.height', value: 9 }]);
  return {
    name: 'seen-fields-and-keys',
    description:
      'Every attribute and style key is a field of its own: writers of different keys all stay, and of two writes of one key the later stays. A write without a value takes the field away, which is not the same as the value null.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(rec(s, x).fields, { 'p.height': 9, 's.color': null }, 'fields');
    },
  };
}

function partialBatch(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'set', id: L1, field: 'name', value: 'A' }]);
  q.add(B, 1, [
    { type: 'set', id: L1, field: 'name', value: 'B' },
    { type: 'set', id: L1, field: 'opacity', value: 0.3 },
  ]);
  return {
    name: 'seen-partial-batch',
    description:
      'A batch of two writes, one of a field another writer wrote before it without being seen: both writes are applied, the later serial staying.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok'],
    check: (s) => eq([rec(s, L1).fields.name, rec(s, L1).fields.opacity], ['B', 0.3], 'fields'),
  };
}

function placeSameRecord(): Scenario {
  const q = new Seq().setup();
  const g = rid(A, 1);
  const x = rid(A, 2);
  q.add(A, 1, [
    { type: 'create', id: g, kind: 'group', place: { parent: L1, key: 'V' }, fields: {} },
    figure(x, L1, 'k'),
  ]);
  q.add(A, 2, [{ type: 'place', id: x, parent: g, key: 'V' }]);
  q.add(B, 2, [{ type: 'place', id: x, parent: L1, key: 'a' }]);
  return {
    name: 'seen-place-same-record',
    description:
      'Two writers move one record without seeing each other: the place is one target, so the later move stays and the record is in one place only.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(rec(s, x).place, { parent: L1, key: 'a' }, 'place');
      eq(s.order[L1], [g, x], 'children of the layer');
      eq(s.order[g], undefined, 'children of the group');
    },
  };
}

function placeSameKey(): Scenario {
  const q = new Seq().setup();
  const x = rid(A, 1);
  const y = rid(A, 2);
  q.add(A, 1, [figure(x, L1, 'V'), figure(y, L1, 'k')]);
  q.add(A, 2, [{ type: 'place', id: y, parent: L1, key: 'z' }]);
  q.add(B, 2, [{ type: 'place', id: x, parent: L1, key: 'z' }]);
  return {
    name: 'seen-place-same-key',
    description:
      'Two writers move two records to the same key: both moves stay, and the records with the same key are in the order of their ids.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => eq(s.order[L1], [x, y], 'order'),
  };
}

export const scenarios: Scenario[] = [
  laterStays(),
  afterSeeing(),
  ownWritesInARow(),
  sameValue(),
  fieldsAndKeys(),
  partialBatch(),
  placeSameRecord(),
  placeSameKey(),
];
