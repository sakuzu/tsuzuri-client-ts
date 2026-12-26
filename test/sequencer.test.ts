// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Replicas of TypeScript against a sequencer that listens at TSUZURI_SEQUENCER_URL (the Go
 * sequencer starts one in its tests and runs this file). Skipped without it.
 *
 * The replicas edit one polygon at once, write one field at once, and one goes offline and
 * comes back. Every replica ends with the same state, and the digests are written to
 * TSUZURI_DIGEST_FILE for the sequencer to compare with the state it applied itself.
 */

import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { summarize } from '../src/summary.js';
import { A, B, DRAWING, eid, L1, rid, S, SETTINGS, square } from './scenarios/common.js';
import { until, WsReplica } from './support/ws-replica.js';

const URL = process.env.TSUZURI_SEQUENCER_URL;
const OUT = process.env.TSUZURI_DIGEST_FILE;
const DOC = process.env.TSUZURI_DOCUMENT ?? '6f1c2a3e-0000-4000-8000-0000000000ts';

describe.skipIf(!URL)('replicas of TypeScript and a sequencer over a WebSocket', () => {
  it('end with the same state as the sequencer', async () => {
    const url = URL as string;
    const s = new WsReplica(url, DOC, DRAWING, S, 'ops:server');
    const a = new WsReplica(url, DOC, DRAWING, A, 'alice');
    const b = new WsReplica(url, DOC, DRAWING, B, 'bob');
    for (const r of [s, a, b]) await r.connect();
    const settled = (...rs: WsReplica[]) =>
      until(
        () =>
          rs.every(
            (r) =>
              r.replica.waiting.length === 0 &&
              r.replica.confirmed.serial === rs[0].replica.confirmed.serial,
          ),
        'the replicas to settle',
      );

    s.write(
      [
        { type: 'create', id: SETTINGS, kind: 'settings', fields: { background: 'white' } },
        {
          type: 'create',
          id: L1,
          kind: 'layer',
          place: { parent: null, key: 'V' },
          fields: { name: 'Layer 1' },
        },
      ],
      'setup',
    );
    await settled(s, a, b);
    const p = rid(A, 1);
    a.write([
      {
        type: 'create',
        id: p,
        kind: 'figure',
        place: { parent: L1, key: 'V' },
        fields: { geometry: square() },
      },
    ]);
    await settled(s, a, b);

    // One polygon at once: different points both stay; of the same field, the later stays
    a.write([{ type: 'vertexMove', id: p, field: 'geometry', element: eid(A, 1, 2), at: [11, 1] }]);
    b.write([{ type: 'vertexMove', id: p, field: 'geometry', element: eid(A, 1, 4), at: [9, 12] }]);
    a.write([{ type: 'set', id: p, field: 'name', value: 'by a' }]);
    b.write([{ type: 'set', id: p, field: 'name', value: 'by b' }]);
    await settled(s, a, b);

    // B goes offline and writes; A writes meanwhile; B comes back
    b.disconnect();
    a.write([{ type: 'set', id: L1, field: 'name', value: 'renamed by a' }]);
    const q = rid(B, 1);
    b.write([
      {
        type: 'create',
        id: q,
        kind: 'figure',
        place: { parent: L1, key: 'W' },
        fields: { 'p.n': 1 },
      },
    ]);
    b.write([{ type: 'set', id: L1, field: 'name', value: 'renamed offline' }]);
    b.write([
      {
        type: 'vertexInsert',
        id: p,
        field: 'geometry',
        in: eid(A, 1, 0),
        after: eid(A, 1, 1),
        element: eid(B, b.replica.nextBatchNumber, 0),
        at: [5, -1],
      },
    ]);
    await until(() => a.replica.waiting.length === 0, 'A');
    await b.connect();
    await settled(s, a, b);

    // One value to a field of many records at once, and a set of one of them by another writer
    a.write([{ type: 'setMany', selection: { ids: [p, q] }, field: 's.color', value: 'red' }]);
    b.write([{ type: 'set', id: q, field: 's.width', value: 2 }]);
    await settled(s, a, b);

    for (const r of [s, a, b]) {
      expect(summarize(r.replica.shown)).toEqual(summarize(r.replica.confirmed));
      expect(r.replica.failed).toEqual([]);
    }
    const state = summarize(a.replica.confirmed);
    const shape = state.records.find((r) => r.id === p);
    // Both moves and the point added offline stay
    expect(shape?.fields.geometry).toEqual({
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [5, -1],
          [11, 1],
          [10, 10],
          [9, 12],
          [0, 0],
        ],
      ],
    });
    // B renamed the layer offline without seeing the name A wrote meanwhile: its rename comes
    // later, and stays
    expect(state.records.find((r) => r.id === L1)?.fields.name).toBe('renamed offline');
    expect([p, q].map((id) => state.records.find((r) => r.id === id)?.fields['s.color'])).toEqual([
      'red',
      'red',
    ]);
    const digests = {
      s: s.digest(),
      a: a.digest(),
      b: b.digest(),
      serial: a.replica.confirmed.serial,
    };
    expect(new Set([digests.s, digests.a, digests.b]).size).toBe(1);
    if (OUT) writeFileSync(OUT, JSON.stringify(digests));
    for (const r of [s, a, b]) r.disconnect();
  });
});
