// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The operations of a writer that were not applied, kept for it: those of a batch written offline
 * that are skipped as `missing` or `notLive`, and those that write an element a whole write of the
 * writer that took no effect made; not those of a batch written online
 */

import type { Value } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { Operation } from '../src/batch.js';
import { elementId, recordId } from '../src/ids.js';
import { MemoryClient, MemorySequencer, syncClients } from '../src/testing.js';
import { A, B, DRAWING, figure, L1, S, SETTINGS } from './scenarios/common.js';

function setup() {
  const hub = new MemorySequencer();
  hub.submit({
    writer: S,
    batchNumber: 1,
    seen: 0,
    purpose: 'setup',
    operations: [
      { type: 'create', id: SETTINGS, kind: 'settings', fields: { background: 'white' } },
      {
        type: 'create',
        id: L1,
        kind: 'layer',
        place: { parent: null, key: 'V' },
        fields: { name: 'Layer 1' },
      },
    ],
  });
  const a = new MemoryClient(hub, { schema: DRAWING, writer: A });
  const b = new MemoryClient(hub, { schema: DRAWING, writer: B });
  syncClients(a, b);
  return { hub, a, b };
}

const X = recordId(A, 1);
const line = (coordinates: number[][]): Value => ({ type: 'LineString', coordinates });
const moveOf = (element: string, at: number[]): Operation => ({
  type: 'vertexMove',
  id: X,
  field: 'geometry',
  element,
  at,
});

function withLine() {
  const t = setup();
  t.a.history.write(
    [
      figure(X, L1, 'V', {
        geometry: line([
          [0, 0],
          [10, 0],
        ]),
      }),
    ],
    'edit',
  );
  syncClients(t.a, t.b);
  return t;
}

describe('the operations kept for their writer', () => {
  it('a move of a point written offline that a whole write of another writer took away', () => {
    const { a, b } = withLine();
    a.goOffline();
    a.edit([moveOf(elementId(A, 1, 1), [10, 5])]);
    expect(a.replica.listMarks(a.replica.waiting[0]?.batchNumber as number)).toEqual(['offline']);
    b.edit([
      {
        type: 'set',
        id: X,
        field: 'geometry',
        value: line([
          [1, 1],
          [2, 2],
        ]),
      },
    ]);
    syncClients(b);
    a.goOnline();
    syncClients(a, b);
    expect(a.replica.unapplied.map((u) => [u.marks, u.operations.map((o) => o.status)])).toEqual([
      [['offline'], ['missing']],
    ]);
  });

  it('not one written online', () => {
    const { a, b } = withLine();
    a.edit([moveOf(elementId(A, 1, 1), [10, 5])]);
    b.edit([
      {
        type: 'set',
        id: X,
        field: 'geometry',
        value: line([
          [1, 1],
          [2, 2],
        ]),
      },
    ]);
    b.send();
    syncClients(a, b);
    expect(a.received.at(-1)?.applied.operations.map((o) => o.status)).toEqual(['missing']);
    expect(a.replica.unapplied).toEqual([]);
  });

  it('a move written offline into a layer another writer deleted', () => {
    const { a, b } = withLine();
    const l2 = recordId(B, 1);
    b.edit([{ type: 'create', id: l2, kind: 'layer', place: { parent: null, key: 'W' } }]);
    syncClients(a, b);
    a.goOffline();
    a.edit([{ type: 'place', id: X, parent: l2, key: 'V' }]);
    b.edit([{ type: 'delete', id: l2 }]);
    syncClients(b);
    a.goOnline();
    syncClients(a, b);
    expect(a.replica.unapplied.map((u) => u.operations.map((o) => o.status))).toEqual([
      ['notLive'],
    ]);
  });

  it('a move of a point of a whole write of the writer that took no effect, written online', () => {
    const { a, b } = withLine();
    const same = line([
      [1, 1],
      [2, 2],
    ]);
    // B writes the same value first: the whole write of A changes nothing, and makes no element
    b.edit([{ type: 'set', id: X, field: 'geometry', value: same }]);
    b.send();
    const whole = a.edit([{ type: 'set', id: X, field: 'geometry', value: same }]);
    a.edit([moveOf(elementId(A, whole, 1), [2, 5])]);
    syncClients(a, b);
    expect(a.replica.unapplied.map((u) => [u.marks, u.operations.map((o) => o.status)])).toEqual([
      [[], ['missing']],
    ]);
  });
});
