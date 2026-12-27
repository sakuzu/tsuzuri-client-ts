// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The steps of a history named by tags ({@link useStepTags}), for an extension that keeps steps of
 * its own over them: a tag names one step while it is in the history, across a new writer id and a
 * redo of a step dropped before it was sent; the history tells the steps it cuts and lets go of by
 * itself; an undo and a redo of a step named write it wherever it is, and keep the direction they
 * are asked for; steps are joined after they were made; and steps let go of by the one that names
 * them leave the history and its bytes
 */

import { describe, expect, it, vi } from 'vitest';
import type { Batch, Operation } from '../src/batch.js';
import { TsuzuriError } from '../src/errors.js';
import { elementId, recordId } from '../src/ids.js';
import { keyBetween } from '../src/order-key.js';
import { type StepTag, type StepTags, useStepTags } from '../src/rules.js';
import { MemoryClient, MemorySequencer, syncClients } from '../src/testing.js';
import { A, B, DRAWING, figure, L1, S, SETTINGS } from './scenarios/common.js';

function setup(...writers: string[]) {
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
  const clients = writers.map((w) => new MemoryClient(hub, { schema: DRAWING, writer: w }));
  syncClients(...clients);
  return { hub, clients: clients as [MemoryClient, MemoryClient, ...MemoryClient[]] };
}

/** The steps of a client named by tags, and what the history told of them */
function tagged(c: MemoryClient): {
  tags: StepTags;
  split: [StepTag, StepTag][];
  removed: StepTag[][];
} {
  const split: [StepTag, StepTag][] = [];
  const removed: StepTag[][] = [];
  const tags = useStepTags(c.history, {
    split: (from, tag) => split.push([from, tag]),
    removed: (list) => removed.push([...list]),
  });
  return { tags, split, removed };
}

const X = recordId(A, 1);
const Y = recordId(A, 2);
const D = '1DDDDDDDDDDDD';
const color = (id: string, value: string): Operation => ({
  type: 'set',
  id,
  field: 's.color',
  value,
});
const colorOf = (c: MemoryClient, id: string) => c.getShownValue(id, 's.color');
const live = (c: MemoryClient, id: string) =>
  c.getShownSummary().records.find((r) => r.id === id)?.live === true;
const nameOf = (c: MemoryClient) => c.getShownValue(L1, 'name');
const lastOps = (c: MemoryClient) => c.replica.waiting.at(-1)?.operations;

/** A makes X and Y, each its own step, and both are seen */
function made() {
  const { hub, clients } = setup(A, B);
  const [a, b] = clients;
  const t = tagged(a);
  a.edit([figure(X, L1, 'V', { 's.color': 'red' })]);
  const x = t.tags.lastEdit as StepTag;
  a.edit([figure(Y, L1, 'W', { 's.color': 'blue' })]);
  const y = t.tags.lastEdit as StepTag;
  syncClients(a, b);
  return { hub, a, b, ...t, x, y };
}

describe('the tag of the last edit', () => {
  it('names the step the last edit made, and the step it joined', () => {
    const { a, tags, x, y } = made();
    expect(x).not.toBe(y);
    expect([tags.has(x), tags.has(y)]).toEqual([true, true]);
    a.history.edit([color(Y, 'green')], 'edit', { join: true });
    expect(tags.lastEdit).toBe(y);
    a.history.take(a.history.write([figure(recordId(A, 3), L1, 'X')], 'edit'));
    expect(tags.lastEdit).not.toBe(y);
  });

  it('is null after a take that put nothing, and once its step left the history', () => {
    const { a, tags, y } = made();
    expect(tags.lastEdit).toBe(y);
    // A batch that does more than make records is not taken
    expect(a.history.take(a.history.write([color(X, 'pink')], 'edit'))).toBe(false);
    expect(tags.lastEdit).toBeNull();
    a.edit([color(Y, 'green')]);
    const step = tags.lastEdit as StepTag;
    tags.release(step);
    expect(tags.lastEdit).toBeNull();
    a.edit([color(Y, 'pink')]);
    expect(tags.lastEdit).not.toBeNull();
    a.history.forgetBatch(a.replica.nextBatchNumber - 1);
    expect(tags.lastEdit).toBeNull();
    a.edit([color(Y, 'gray')]);
    a.history.clear();
    expect(tags.lastEdit).toBeNull();
  });

  it('is null when the edit made no batch, and names the batches made when a later one is skipped', () => {
    const { a, tags } = made();
    // A figure under a parent that is not there is skipped whole: nothing is made
    expect(() => a.edit([figure(recordId(A, 9), recordId(A, 99), 'V')])).toThrow(TsuzuriError);
    expect(tags.lastEdit).toBeNull();
    // Made as batches within a limit, the last skipped whole: the batches before it are a step
    a.replica.batchBytes = 4096;
    let key: string | null = null;
    const ops: Operation[] = Array.from({ length: 40 }, (_, i) => {
      key = keyBetween(key, null);
      return figure(recordId(A, 10 + i), L1, key, { 'p.text': 'x'.repeat(200) });
    });
    ops.push(figure(recordId(A, 9), recordId(A, 99), 'V'));
    const before = a.replica.waiting.length;
    expect(() => a.edit(ops)).toThrow(TsuzuriError);
    const madeBatches = a.replica.waiting.slice(before).map((w) => w.batchNumber);
    expect(madeBatches.length).toBeGreaterThan(1);
    const step = tags.lastEdit as StepTag;
    expect(step).not.toBeNull();
    // One undo of the step takes back every batch made
    const undo = tags.undo(step);
    expect(undo?.complete).toBe(true);
    expect(live(a, recordId(A, 10))).toBe(false);
    expect(live(a, recordId(A, 49))).toBe(false);
  });
});

describe('a tag across the changes of its step', () => {
  it('names the step made again under a new writer id', () => {
    const { a, b, tags } = made();
    a.goOffline();
    a.edit([color(X, 'green')]);
    const step = tags.lastEdit as StepTag;
    const change = a.replica.changeWriter(D, { reason: 'writerInUse' });
    a.history.changeWriter(change);
    expect(tags.has(step)).toBe(true);
    a.goOnline();
    syncClients(a, b);
    const undo = tags.undo(step);
    expect(undo?.result).toBeTypeOf('number');
    syncClients(a, b);
    expect(colorOf(b, X)).toBe('red');
  });

  it('names a step dropped before it was sent and made again by a redo', () => {
    const { a, b, tags } = made();
    a.goOffline();
    a.edit([color(X, 'green')]);
    const step = tags.lastEdit as StepTag;
    expect(tags.undo(step)).toEqual({ result: 'dropped', batches: [], complete: true });
    expect(a.replica.waiting).toEqual([]);
    const redo = tags.redo(step);
    expect(redo?.result).toBeTypeOf('number');
    expect(redo?.batches).toEqual([redo?.result]);
    expect(tags.has(step)).toBe(true);
    a.goOnline();
    syncClients(a, b);
    expect(colorOf(b, X)).toBe('green');
    tags.undo(step);
    syncClients(a, b);
    expect(colorOf(b, X)).toBe('red');
  });

  it('names the part made before when its step is cut by a new writer id, and tells the tag of the rest', () => {
    const { a, b, tags, split } = made();
    a.edit([color(X, 'green')]);
    const step = tags.lastEdit as StepTag;
    syncClients(a, b);
    a.goOffline();
    a.history.edit([color(Y, 'green')], 'edit', { join: true });
    expect(tags.lastEdit).toBe(step);
    const change = a.replica.changeWriter(D, { reason: 'writerInUse' });
    a.history.changeWriter(change);
    expect(split).toHaveLength(1);
    const [from, tail] = split[0] as [StepTag, StepTag];
    expect(from).toBe(step);
    expect(tags.has(tail)).toBe(true);
    expect(tags.compare(step, tail)).toBeLessThan(0);
    a.goOnline();
    syncClients(a, b);
    // Each part is a step of its own: the newer first
    tags.undo(tail);
    tags.undo(step);
    syncClients(a, b);
    expect([colorOf(b, X), colorOf(b, Y)]).toEqual(['red', 'blue']);
    tags.redo(step);
    tags.redo(tail);
    syncClients(a, b);
    expect([colorOf(b, X), colorOf(b, Y)]).toEqual(['green', 'green']);
  });

  it('brings back one part only of a step cut in two, its undo not sent', () => {
    const { a, b, tags, split } = made();
    a.edit([color(X, 'green')]);
    const step = tags.lastEdit as StepTag;
    syncClients(a, b);
    a.goOffline();
    a.history.edit([color(Y, 'green')], 'edit', { join: true });
    a.replica.takeOutgoing();
    expect(tags.undo(step)?.complete).toBe(true);
    a.history.changeWriter(a.replica.changeWriter(D, { reason: 'writerInUse' }));
    expect(split).toHaveLength(1);
    // The undo that waits took back both parts: it is not dropped to bring back one
    tags.redo(step);
    expect([colorOf(a, X), colorOf(a, Y)]).toEqual(['green', 'blue']);
  });
});

describe('the steps the history lets go of by itself', () => {
  it('tells a step of a batch forgotten', () => {
    const { a, tags, removed, y } = made();
    a.edit([color(Y, 'green')]);
    const step = tags.lastEdit as StepTag;
    a.history.forgetBatch(a.replica.nextBatchNumber - 1);
    expect(removed).toEqual([[step]]);
    expect(tags.has(step)).toBe(false);
    expect(tags.has(y)).toBe(true);
  });

  it('tells a step of a batch not made again under a new writer id', () => {
    const { a, b, tags, removed } = made();
    const [g1, g2] = [recordId(B, 1), recordId(B, 2)];
    const group = (id: string, key: string): Operation => ({
      type: 'create',
      id,
      kind: 'group',
      place: { parent: L1, key },
    });
    b.edit([group(g1, 'G'), group(g2, 'H')]);
    syncClients(a, b);
    a.goOffline();
    a.edit([{ type: 'place', id: g1, parent: g2, key: 'V' }]);
    const step = tags.lastEdit as StepTag;
    // B puts the second group in the first: the move of A, made again, is a cycle
    b.edit([{ type: 'place', id: g2, parent: g1, key: 'V' }]);
    b.send();
    a.online = true;
    a.receive();
    const change = a.replica.changeWriter(D, { reason: 'writerInUse' });
    expect(change.failed).toHaveLength(1);
    a.history.changeWriter(change);
    expect(removed).toEqual([[step]]);
    expect(tags.has(step)).toBe(false);
  });

  it('tells a step dropped before it was sent that no redo can make again under a new writer id', () => {
    const { a, tags, removed } = made();
    a.goOffline();
    a.edit([figure(recordId(A, 3), L1, 'X')]);
    const step = tags.lastEdit as StepTag;
    expect(a.history.undo()).toBe('dropped');
    a.history.changeWriter(a.replica.changeWriter(D, { reason: 'writerInUse' }));
    expect(removed).toEqual([[step]]);
    expect(tags.has(step)).toBe(false);
  });

  it('tells a step dropped before it was sent that a redo cannot make again', () => {
    const { a, tags, removed } = made();
    const id = recordId(A, 3);
    a.edit([figure(id, L1, 'X')]);
    a.replica.takeOutgoing();
    const { batchNumber } = a.replica.waiting[0] as Batch;
    a.edit([color(id, 'green')]);
    const step = tags.lastEdit as StepTag;
    expect(a.history.undo()).toBe('dropped');
    a.replica.refuse(batchNumber, false, 'limit');
    a.history.forgetBatch(batchNumber);
    removed.length = 0;
    // Named by its tag, or kept by the one that names it, it stays: what it wrote may come back
    expect(() => tags.redo(step)).toThrow(TsuzuriError);
    tags.keepSteps = true;
    expect(() => a.history.redo()).toThrow(TsuzuriError);
    expect([removed, tags.has(step)]).toEqual([[], true]);
    tags.keepSteps = false;
    expect(a.history.redo()).toBe('unchanged');
    expect(removed).toEqual([[step]]);
    expect(tags.has(step)).toBe(false);
  });

  it('tells every step when it is emptied', () => {
    const { a, tags, removed, x, y } = made();
    tags.undo(y);
    a.history.clear();
    expect(removed).toHaveLength(1);
    expect(new Set(removed[0])).toEqual(new Set([x, y]));
    expect([tags.has(x), tags.has(y)]).toEqual([false, false]);
  });

  it('tells the steps to redo a new edit lets go of, and those past the limits, but with keepSteps', () => {
    const { hub } = setup();
    const a = new MemoryClient(hub, { schema: DRAWING, writer: A, history: { maxSteps: 2 } });
    a.receive();
    const { tags, removed } = tagged(a);
    const steps: StepTag[] = [];
    let key: string | null = null;
    for (let i = 0; i < 3; i++) {
      key = keyBetween(key, null);
      a.edit([figure(recordId(A, i + 1), L1, key)]);
      steps.push(tags.lastEdit as StepTag);
    }
    expect(removed).toEqual([[steps[0]]]);
    tags.undo(steps[2] as StepTag);
    a.edit([color(recordId(A, 1), 'red')]);
    expect(removed.at(-1)).toEqual([steps[2]]);
    tags.keepSteps = true;
    removed.length = 0;
    const kept: StepTag[] = [];
    for (let i = 0; i < 3; i++) {
      a.edit([color(recordId(A, 2), `c${i}`)]);
      kept.push(tags.lastEdit as StepTag);
    }
    tags.undo(kept[2] as StepTag);
    a.edit([color(recordId(A, 2), 'last')]);
    expect(removed).toEqual([]);
    expect(kept.every((t) => tags.has(t))).toBe(true);
    expect(a.history.undoStepCount + a.history.redoStepCount).toBe(6);
  });
});

describe('a tag that names no step', () => {
  it('lets go of nothing, and takes back and makes again nothing', () => {
    const { a, tags, x, y } = made();
    tags.release(y);
    expect(tags.has(y)).toBe(false);
    const steps = a.history.undoStepCount;
    tags.release(y);
    expect(a.history.undoStepCount).toBe(steps);
    expect(tags.undo(y)).toBeNull();
    expect(tags.redo(y)).toBeNull();
    expect(tags.stateOf(y, 'undo')).toBeNull();
    expect(tags.canJoin(x, y)).toBe(false);
    expect(() => tags.compare(x, y)).toThrow(TsuzuriError);
    expect(live(a, Y)).toBe(true);
  });
});

describe('an undo and a redo of a step named', () => {
  it('take back a step that is not the last, and keep the direction asked for', () => {
    const { a, b, tags, x, y } = made();
    const undo = tags.undo(x);
    expect(undo?.result).toBeTypeOf('number');
    expect(undo?.batches).toEqual([undo?.result]);
    expect(undo?.complete).toBe(true);
    syncClients(a, b);
    expect([live(b, X), live(b, Y)]).toEqual([false, true]);
    // Nothing is in effect any more: another undo writes nothing and does not make it again
    expect(tags.undo(x)).toBeNull();
    expect(live(a, X)).toBe(false);
    // A redo of the step not taken back has nothing to make again
    expect(tags.redo(y)).toBeNull();
    expect(tags.redo(x)?.result).toBeTypeOf('number');
    expect(tags.redo(x)).toBeNull();
    syncClients(a, b);
    expect([live(b, X), live(b, Y)]).toEqual([true, true]);
  });

  it('take back the targets an undo that stopped left, and tell the batches it made', () => {
    const { a, b, tags } = made();
    a.replica.batchBytes = 4096;
    const records = Array.from({ length: 30 }, (_, i) => recordId(A, 10 + i));
    let key: string | null = null;
    a.edit(
      records.map((id) => {
        key = keyBetween(key, null);
        return figure(id, L1, key, { 'p.text': 'x'.repeat(300) });
      }),
    );
    syncClients(a, b);
    a.edit(records.map((id) => ({ type: 'set', id, field: 'p.text', value: 'y'.repeat(300) })));
    const step = tags.lastEdit as StepTag;
    syncClients(a, b);
    // The second batch of the undo throws: the first stays, and the undo stopped
    const write = a.replica.write.bind(a.replica);
    let calls = 0;
    const spy = vi.spyOn(a.replica, 'write').mockImplementation((...args) => {
      if (++calls === 2) throw new Error('the instance went away');
      return write(...args);
    });
    const first = tags.undo(step);
    spy.mockRestore();
    expect(first?.complete).toBe(false);
    expect(first?.batches).toHaveLength(1);
    expect(first?.result).toBe(first?.batches[0]);
    const text = (id: string) => a.getShownValue(id, 'p.text');
    const back = records.filter((id) => text(id) === 'x'.repeat(300));
    expect(back.length).toBeGreaterThan(0);
    expect(back.length).toBeLessThan(records.length);
    // The next undo of the step takes back the rest, in batches within the limit
    const rest = tags.undo(step);
    expect(rest?.complete).toBe(true);
    expect(rest?.batches.length).toBeGreaterThan(0);
    expect(rest?.result).toBe(rest?.batches[0]);
    syncClients(a, b);
    expect(records.every((id) => b.getShownValue(id, 'p.text') === 'x'.repeat(300))).toBe(true);
    expect(tags.undo(step)).toBeNull();
    // One redo makes the whole step again: a redo-able target of each undo
    const redo = tags.redo(step);
    expect(redo?.complete).toBe(true);
    syncClients(a, b);
    expect(records.every((id) => b.getShownValue(id, 'p.text') === 'y'.repeat(300))).toBe(true);
  });

  it('throws what the undo threw before its first batch, and leaves the step where it was', () => {
    const { a, tags, y } = made();
    const spy = vi.spyOn(a.replica, 'write').mockImplementation(() => {
      throw new Error('the instance went away');
    });
    expect(() => tags.undo(y)).toThrow('the instance went away');
    spy.mockRestore();
    expect(a.history.undoStepCount).toBe(2);
    expect(tags.undo(y)?.result).toBeTypeOf('number');
  });

  it('read what the undo would write before it', () => {
    const { tags, x } = made();
    expect(tags.stateOf(x, 'undo')).toEqual({ dropped: false, serials: [2], names: false });
  });
});

describe('steps joined after they were made', () => {
  it('are taken back by one undo', () => {
    const { a, b, tags, y } = made();
    a.edit([color(Y, 'green')]);
    const later = tags.lastEdit as StepTag;
    expect(tags.canJoin(y, later)).toBe(true);
    tags.join(y, later);
    expect(tags.has(later)).toBe(false);
    expect(tags.lastEdit).toBe(y);
    syncClients(a, b);
    const undo = tags.undo(y);
    expect(undo?.batches).toHaveLength(1);
    syncClients(a, b);
    expect(live(b, Y)).toBe(false);
    // The tag of the step joined names nothing: letting it go does nothing
    tags.release(later);
    tags.redo(y);
    syncClients(a, b);
    expect(colorOf(b, Y)).toBe('green');
  });

  it('are taken back by one undo with a step between them', () => {
    const { a, b, tags, x, y } = made();
    a.edit([color(Y, 'green')]);
    const later = tags.lastEdit as StepTag;
    expect(tags.canJoin(x, later)).toBe(true);
    tags.join(x, later);
    syncClients(a, b);
    tags.undo(x);
    syncClients(a, b);
    expect([live(b, X), colorOf(b, Y)]).toEqual([false, 'blue']);
    expect(tags.has(y)).toBe(true);
    tags.undo(y);
    syncClients(a, b);
    expect(live(b, Y)).toBe(false);
  });

  it('list their batches in their order when one joins a later step first', () => {
    const { a, b, tags, x, y } = made();
    a.edit([color(X, 'green')]);
    const z = tags.lastEdit as StepTag;
    tags.join(x, z);
    tags.join(x, y);
    syncClients(a, b);
    tags.undo(x);
    syncClients(a, b);
    expect([live(b, X), live(b, Y)]).toEqual([false, false]);
    tags.redo(x);
    syncClients(a, b);
    expect([colorOf(b, X), colorOf(b, Y)]).toEqual(['green', 'blue']);
  });

  it('put a whole write of a text field joined after inserts back to the value before it', () => {
    const { clients } = setup(A, B);
    const [a, b] = clients;
    const { tags } = tagged(a);
    const n = a.replica.nextBatchNumber;
    a.edit([
      {
        type: 'textInsert',
        id: L1,
        field: 'name',
        after: elementId(S, 1, 6),
        character: elementId(A, n, 0),
        text: '!',
      },
    ]);
    const inserts = tags.lastEdit as StepTag;
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'Roads' }]);
    const whole = tags.lastEdit as StepTag;
    // Without a naming in use, the whole write holds the value after the inserts: not joined
    expect(tags.canJoin(inserts, whole)).toBe(false);
    expect(() => tags.join(inserts, whole)).toThrow(TsuzuriError);
    // The other way round, the whole write holds the value before both
    a.edit([{ type: 'set', id: L1, field: 'name', value: 'Lane' }]);
    const first = tags.lastEdit as StepTag;
    const m = a.replica.nextBatchNumber;
    a.edit([
      {
        type: 'textInsert',
        id: L1,
        field: 'name',
        after: elementId(A, m - 1, 3),
        character: elementId(A, m, 0),
        text: '!',
      },
    ]);
    const then = tags.lastEdit as StepTag;
    syncClients(a, b);
    expect(nameOf(b)).toBe('Lane!');
    expect(tags.canJoin(first, then)).toBe(true);
    tags.join(first, then);
    tags.undo(first);
    expect(lastOps(a)).toEqual([{ type: 'set', id: L1, field: 'name', value: 'Roads' }]);
    syncClients(a, b);
    expect(nameOf(b)).toBe('Roads');
  });

  it('are not joined when one was taken back, is of another writer id, or comes first', () => {
    const { a, b, tags, x, y } = made();
    expect(tags.canJoin(y, x)).toBe(false);
    expect(tags.canJoin(x, x)).toBe(false);
    expect(() => tags.join(y, x)).toThrow(TsuzuriError);
    tags.undo(y);
    expect(tags.canJoin(x, y)).toBe(false);
    tags.redo(y);
    // Taken back once, it is not joined again
    expect(tags.canJoin(x, y)).toBe(false);
    a.edit([color(X, 'green')]);
    const z = tags.lastEdit as StepTag;
    syncClients(a, b);
    const change = a.replica.changeWriter(D, { reason: 'writerInUse' });
    a.history.changeWriter(change);
    a.edit([color(X, 'pink')]);
    const w = tags.lastEdit as StepTag;
    expect(tags.canJoin(z, w)).toBe(false);
  });
});

describe('a step let go of', () => {
  it('leaves the history and the bytes it counts', () => {
    const { a, tags, x, y } = made();
    a.edit([color(Y, 'x'.repeat(1000))]);
    const z = tags.lastEdit as StepTag;
    const before = a.history.bytes;
    tags.release(z);
    expect(a.history.bytes).toBeLessThan(before);
    expect(a.history.undoStepCount).toBe(2);
    expect([tags.has(x), tags.has(y), tags.has(z)]).toEqual([true, true, false]);
    // The last undo takes back the step before it
    a.history.undo();
    expect(live(a, Y)).toBe(false);
  });
});
