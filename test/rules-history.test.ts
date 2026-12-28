// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A history given how an extension takes a step back by naming it ({@link useStepNaming}): with a
 * small extension of the tests whose operation `rename` is taken back by one operation that names
 * its step, an undo writes that operation (not the values before), a redo the one that brings back
 * what it took, and the other operations of the step are taken back as the protocol says. A
 * naming not in use leaves the history as it is without one
 */

import type { Value } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { Operation } from '../src/batch.js';
import { UndoHistory } from '../src/history.js';
import { recordId } from '../src/ids.js';
import { Replica, type ReplicaOptions } from '../src/replica.js';
import {
  type AddedOperation,
  type BatchRules,
  type OperationContext,
  remapOperation,
  type StepNaming,
  useReplicaRules,
  useStepNaming,
} from '../src/rules.js';
import { MemoryClient, MemorySequencer, syncClients } from '../src/testing.js';
import { A, B, DRAWING, L1, S, SETTINGS } from './scenarios/common.js';
import { protocolRules } from './support/replica-rules.js';

/** How often each part of the naming was called */
const calls = new Map<keyof StepNaming, number>();
const count = (name: keyof StepNaming) => calls.set(name, (calls.get(name) ?? 0) + 1);

/** A naming whose parts count their calls */
function counted(naming: StepNaming): StepNaming {
  const out: Record<string, unknown> = {};
  for (const [name, f] of Object.entries(naming)) {
    out[name] = (...args: unknown[]) => {
      count(name as keyof StepNaming);
      return (f as (...a: unknown[]) => unknown)(...args);
    };
  }
  return out as unknown as StepNaming;
}

/**
 * The small extension: `rename` sets the name of a record; `takeBack` sets the names the renames
 * of batches of a writer wrote back to what they were before them, and `bringBack` writes again
 * what a `takeBack` took. It keeps what it needs as it applies them, apart for the states ahead
 * of their serials and the confirmed one
 */
function extension() {
  /** The names before each batch of renames, by `ahead/writer/number` */
  const before = new Map<string, Map<string, Value | undefined>>();
  /** The names a takeBack took, by `ahead/writer/number` of its batch */
  const taken = new Map<string, Map<string, Value | undefined>>();
  /** The records the renames of each batch at a serial wrote */
  const renamedAt = new Map<number, string[]>();
  const key = (c: OperationContext, writer: string, n: number) => `${c.ahead}/${writer}/${n}`;
  const nameOf = (c: OperationContext, id: string) => c.state.getRecord(id)?.fields.get('name');
  const rename: AddedOperation = {
    apply(op, c) {
      const id = op.id as string;
      if (!c.state.getRecord(id)) return { alone: 'missing' };
      const k = key(c, c.batch.writer, c.batch.batchNumber);
      const was = before.get(k) ?? new Map<string, Value | undefined>();
      before.set(k, was);
      if (!was.has(id)) was.set(id, nameOf(c, id));
      if (!c.ahead) renamedAt.set(c.batch.serial, [...(renamedAt.get(c.batch.serial) ?? []), id]);
      c.writeWhole(id).fields.set('name', op.to as Value);
      return { status: 'applied' };
    },
  };
  /** Writes names back, in the scope the batch is applied again to */
  const write = (c: OperationContext, names: ReadonlyMap<string, Value | undefined>) => {
    const was = new Map<string, Value | undefined>();
    for (const [id, v] of names) {
      if (c.scope && !c.scope.has(id)) continue;
      if (!c.state.getRecord(id)) continue;
      was.set(id, nameOf(c, id));
      const r = c.writeWhole(id);
      if (v === undefined) r.fields.delete('name');
      else r.fields.set('name', v);
    }
    return was;
  };
  const takeBack: AddedOperation = {
    selects: true,
    apply(op, c) {
      const names = new Map<string, Value | undefined>();
      for (const n of [...(op.batches as number[])].reverse()) {
        for (const [id, v] of before.get(key(c, op.writer as string, n)) ?? []) names.set(id, v);
      }
      taken.set(key(c, c.batch.writer, c.batch.batchNumber), write(c, names));
      return { status: names.size > 0 ? 'applied' : 'unchanged' };
    },
  };
  const bringBack: AddedOperation = {
    selects: true,
    apply(op, c) {
      const names = taken.get(key(c, op.writer as string, op.batch as number));
      if (!names) return { alone: 'missing' };
      write(c, names);
      return { status: 'applied' };
    },
  };
  const rules: BatchRules = {
    operations: new Map([
      ['rename', rename],
      ['takeBack', takeBack],
      ['bringBack', bringBack],
    ]),
  };
  const naming = (inUse: boolean): StepNaming =>
    counted({
      inUse: () => inUse,
      before: () => undefined,
      leftBytes: () => {},
      names: (op) => op.type === ('rename' as string),
      targetsOf: (op) => [(op as unknown as { id: string }).id],
      takenBack: (serial) => renamedAt.get(serial) ?? [],
      live: (k, state) => state.getRecord(k)?.deleted === false,
      undoOf: (writer, batches) =>
        ({ type: 'takeBack', writer, batches: [...batches] }) as unknown as Operation,
      redoOf: (writer, batch) => ({ type: 'bringBack', writer, batch }) as unknown as Operation,
      decided: () => undefined,
      notTaken: () => undefined,
      putBack: () => undefined,
      remap: (op, map) => {
        if ((op.type as string) !== 'rename') return remapOperation(op, map);
        const o = op as unknown as { id: string };
        return { ...op, id: map.records.get(o.id) ?? o.id } as Operation;
      },
      remapKey: (k, recordIds) => [recordIds.get(k) ?? k],
      kindOf: () => 'other',
      wholeKey: (id, field) => `${id}\u0000${field}`,
      wholeOf: () => null,
      recordOf: (k) => k,
      disjoint: (keys) => keys,
      pieces: () => undefined,
    });
  return { rules, naming };
}

/** A sequencer with the settings and a layer, and two clients of the extension of a seed */
function setup(options: { readonly named?: boolean; readonly inUse?: boolean } = {}) {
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
  const client = (writer: string) => {
    const ext = extension();
    return new MemoryClient(hub, {
      schema: DRAWING,
      writer,
      createReplica: (o: ReplicaOptions) => {
        const r = new Replica(o);
        useReplicaRules(r, protocolRules(o, { follows: false, rules: ext.rules }));
        return r;
      },
      createHistory: (replica, limits) => {
        const h = new UndoHistory(replica, limits);
        if (options.named !== false) useStepNaming(h, ext.naming(options.inUse !== false));
        return h;
      },
    });
  };
  const a = client(A);
  const b = client(B);
  syncClients(a, b);
  return { hub, a, b };
}

const X = recordId(A, 1);
const Y = recordId(A, 2);
const figure = (id: string, key: string, name: string): Operation => ({
  type: 'create',
  id,
  kind: 'figure',
  place: { parent: L1, key },
  fields: { name },
});
const rename = (id: string, to: string) => ({ type: 'rename', id, to }) as unknown as Operation;
const nameOf = (c: MemoryClient, id: string) => c.getShownValue(id, 'name');
const lastOps = (c: MemoryClient) => c.replica.waiting.at(-1)?.operations;

describe('a history that takes a step back by naming it', () => {
  it('writes the operation that names the step for an undo, and the one that brings it back', () => {
    const { a, b } = setup();
    a.edit([figure(X, 'V', 'x')]);
    const n = a.edit([rename(X, 'y')]);
    syncClients(a, b);
    expect(a.history.undo()).not.toBe(null);
    expect(lastOps(a)).toEqual([{ type: 'takeBack', writer: A, batches: [n] }]);
    expect(nameOf(a, X)).toBe('x');
    syncClients(a, b);
    expect(nameOf(b, X)).toBe('x');
    const undo = a.replica.nextBatchNumber - 1;
    expect(a.history.redo()).not.toBe(null);
    expect(lastOps(a)).toEqual([{ type: 'bringBack', writer: A, batch: undo }]);
    syncClients(a, b);
    expect(nameOf(a, X)).toBe('y');
    expect(nameOf(b, X)).toBe('y');
    // Again: the step goes back and forth
    a.history.undo();
    syncClients(a, b);
    expect(nameOf(b, X)).toBe('x');
  });

  it('takes the other operations of the step back as the protocol says, after the named', () => {
    const { a, b } = setup();
    a.edit([figure(X, 'V', 'x'), figure(Y, 'W', 'w')]);
    syncClients(a, b);
    const n = a.edit([
      rename(X, 'y'),
      { type: 'set', id: Y, field: 'name', value: 'v' },
      rename(Y, 'u'),
    ]);
    syncClients(a, b);
    a.history.undo();
    const ops = lastOps(a) ?? [];
    expect(ops).toContainEqual({ type: 'takeBack', writer: A, batches: [n] });
    expect(ops.filter((o) => o.type === ('takeBack' as string))).toHaveLength(1);
    expect(ops).toContainEqual({ type: 'set', id: Y, field: 'name', value: 'w' });
    syncClients(a, b);
    expect([nameOf(b, X), nameOf(b, Y)]).toEqual(['x', 'w']);
    a.history.redo();
    syncClients(a, b);
    expect([nameOf(b, X), nameOf(b, Y)]).toEqual(['y', 'u']);
  });

  it('takes back a step not sent yet as it does one sent', () => {
    const { a, b } = setup();
    a.edit([figure(X, 'V', 'x')]);
    syncClients(a, b);
    a.goOffline();
    const n = a.edit([rename(X, 'y')]);
    a.send();
    a.goOnline();
    a.history.undo();
    expect(lastOps(a)).toEqual([{ type: 'takeBack', writer: A, batches: [n] }]);
    syncClients(a, b);
    expect(nameOf(b, X)).toBe('x');
  });

  it('makes its operations and keys again under a new writer id', () => {
    const { a, b } = setup();
    a.goOffline();
    a.edit([figure(X, 'V', 'x')]);
    a.edit([rename(X, 'y')]);
    const D = '1DDDDDDDDDDDD';
    const change = a.replica.changeWriter(D);
    a.history.changeWriter(change);
    a.goOnline();
    syncClients(a, b);
    const made = recordId(D, 1);
    expect(nameOf(b, made)).toBe('y');
    a.history.undo();
    syncClients(a, b);
    expect(nameOf(b, made)).toBe('x');
  });

  it('takes a step back by naming it after the history was emptied, as before', () => {
    const { a, b } = setup();
    a.edit([figure(X, 'V', 'x')]);
    a.edit([rename(X, 'y')]);
    syncClients(a, b);
    a.history.clear();
    const n = a.edit([rename(X, 'z')]);
    syncClients(a, b);
    expect(a.history.undo()).not.toBe(null);
    expect(lastOps(a)).toEqual([{ type: 'takeBack', writer: A, batches: [n] }]);
    syncClients(a, b);
    expect(nameOf(b, X)).toBe('y');
  });

  it('called the parts of the naming on the way', () => {
    for (const p of [
      'inUse',
      'before',
      'names',
      'targetsOf',
      'takenBack',
      'live',
      'undoOf',
      'redoOf',
      'decided',
      'remap',
      'remapKey',
    ] as const) {
      expect(calls.get(p) ?? 0, p).toBeGreaterThan(0);
    }
  });
});

describe('a history with a naming not in use', () => {
  it('writes what a history without one writes', () => {
    const play = (named: boolean) => {
      const { a, b } = setup({ named, inUse: false });
      const out: unknown[] = [];
      a.edit([figure(X, 'V', 'x'), figure(Y, 'W', 'w')]);
      a.edit([{ type: 'set', id: X, field: 'name', value: 'y' }]);
      syncClients(a, b);
      b.edit([{ type: 'set', id: Y, field: 'name', value: 'by b' }]);
      a.edit([{ type: 'delete', id: Y }]);
      for (const f of [
        () => a.history.undo(),
        () => a.history.undo(),
        () => a.history.redo(),
        () => syncClients(a, b),
        () => a.history.undo(),
        () => a.history.undo(),
      ]) {
        out.push(f() ?? null, a.replica.waiting, a.getShownSummary());
      }
      syncClients(a, b);
      out.push(a.getConfirmedSummary(), b.getConfirmedSummary());
      return JSON.parse(JSON.stringify(out));
    };
    expect(play(true)).toEqual(play(false));
  });
});
