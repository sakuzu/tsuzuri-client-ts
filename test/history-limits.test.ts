// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The limits of a history: the most steps on each side, the oldest let go of first, and one
 * budget of bytes for the previous values the replica keeps and what the steps keep to put
 * themselves back. Past the budget, the replica lets go of the oldest previous values first (a step
 * that names its batches gets them from a server), and the steps that keep their values themselves
 * are let go of from the oldest while they alone are past it, the last one kept
 */

import type { Value } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { Operation } from '../src/batch.js';
import { elementId, recordId } from '../src/ids.js';
import type { UndoHistoryOptions } from '../src/index.js';
import { MemoryClient, MemorySequencer, syncClients } from '../src/testing.js';
import { A, B, DRAWING, figure, L1, S, SETTINGS } from './scenarios/common.js';

const X = recordId(A, 1);
const v = (i: number) => elementId(A, 1, i);
const line = (): Value => ({
  type: 'LineString',
  coordinates: [
    [0, 0],
    [10, 0],
    [20, 0],
  ],
});
const color = (value: string): Operation => ({ type: 'set', id: X, field: 's.color', value });
const moveV = (i: number, at: number[]): Operation => ({
  type: 'vertexMove',
  id: X,
  field: 'geometry',
  element: v(i),
  at,
});

/** A and B over a sequencer, A having written a line X off its history */
function drawing(history: UndoHistoryOptions) {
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
  const a = new MemoryClient(hub, { schema: DRAWING, writer: A, history });
  const b = new MemoryClient(hub, { schema: DRAWING, writer: B });
  syncClients(a, b);
  a.history.write([figure(X, L1, 'V', { geometry: line() })], 'edit');
  syncClients(a, b);
  return { a, b };
}

describe('the most steps of a history', () => {
  it('lets go of the oldest step past them: an undo stops at the oldest kept', () => {
    const { a, b } = drawing({ maxSteps: 2 });
    a.edit([color('red')]);
    a.edit([color('green')]);
    a.edit([color('blue')]);
    syncClients(a, b);
    expect(a.history.undoStepCount).toBe(2);
    expect(typeof a.history.undo()).toBe('number');
    expect(typeof a.history.undo()).toBe('number');
    expect(a.history.undo()).toBeNull();
    syncClients(a, b);
    // The first step is no longer there to take back: its color stays
    expect(b.getShownValue(X, 's.color')).toBe('red');
    expect(a.history.redoStepCount).toBe(2);
    a.history.redo();
    syncClients(a, b);
    expect(b.getShownValue(X, 's.color')).toBe('green');
  });

  it('keeps as many on the side of the redo', () => {
    const { a, b } = drawing({ maxSteps: 2 });
    a.edit([color('red')]);
    a.edit([color('green')]);
    syncClients(a, b);
    a.history.undo();
    a.history.undo();
    expect([a.history.undoStepCount, a.history.redoStepCount]).toEqual([0, 2]);
    a.edit([color('blue')]);
    expect([a.history.undoStepCount, a.history.redoStepCount]).toEqual([1, 0]);
  });

  it('keeps every step when no limit is given', () => {
    const { a } = drawing({});
    for (let i = 0; i < 120; i++) a.edit([color(`c${i}`)]);
    expect(a.history.undoStepCount).toBe(120);
  });
});

describe('the budget of the bytes of a history', () => {
  it('lets go of the oldest steps that keep their values past it, the last one kept', () => {
    const { a, b } = drawing({ maxBytes: 100 });
    a.edit([moveV(1, [10, 5])]);
    syncClients(a, b);
    const one = a.history.bytes;
    expect(one).toBeGreaterThan(0);
    // A step of a move of a point keeps a few bytes: two fit, not three
    expect(one * 2).toBeLessThanOrEqual(100);
    expect(one * 3).toBeGreaterThan(100);
    a.edit([moveV(1, [10, 6])]);
    a.edit([moveV(1, [10, 7])]);
    a.edit([moveV(1, [10, 8])]);
    syncClients(a, b);
    expect(a.history.bytes).toBeLessThanOrEqual(100);
    const kept = a.history.undoStepCount;
    expect(kept).toBe(2);
    for (let i = 0; i < kept; i++) a.history.undo();
    syncClients(a, b);
    // Taken back to the oldest kept: the point is where the step before it left it
    expect((b.getShownValue(X, 'geometry') as { coordinates: Value[] }).coordinates[1]).toEqual([
      10,
      8 - kept,
    ]);
  });

  it('keeps the last step even when it alone is past the budget', () => {
    const { a, b } = drawing({ maxBytes: 1 });
    a.edit([moveV(1, [10, 5])]);
    a.edit([moveV(1, [10, 6])]);
    syncClients(a, b);
    expect(a.history.undoStepCount).toBe(1);
    a.history.undo();
    syncClients(a, b);
    expect((b.getShownValue(X, 'geometry') as { coordinates: Value[] }).coordinates[1]).toEqual([
      10, 5,
    ]);
  });
});
