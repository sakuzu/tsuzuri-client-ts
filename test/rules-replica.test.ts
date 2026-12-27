// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A replica given rules of an extension that apply batches as the protocol does
 * ({@link useReplicaRules}) shows and confirms what a replica without them does, in lists of edits
 * of two writers sent, received, taken back, dropped, refused, kept offline and made again under
 * another writer id; and the replica calls every part of the rules on the way
 */

import type { Value } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { Batch, Operation } from '../src/batch.js';
import { recordId } from '../src/ids.js';
import { Replica, type ReplicaOptions } from '../src/replica.js';
import {
  type MembersOfWrite,
  type ReplicaRules,
  showWaitingAgain,
  useReplicaRules,
} from '../src/rules.js';
import type { Summary } from '../src/summary.js';
import { MemoryClient, MemorySequencer, syncClients } from '../src/testing.js';
import { A, B, DRAWING, L1, S, SETTINGS } from './scenarios/common.js';
import { blockRowsOf } from './support/block-rows.js';
import { protocolRules as rulesOf } from './support/replica-rules.js';

const ROWS: Record<string, Record<string, Value>[]> = {
  imp: Array.from({ length: 4 }, (_, i) => ({
    geometry: { type: 'Point', coordinates: [i, i] },
    'p.n': i,
  })),
};
const SNAPSHOTS: Record<string, Summary> = {};

/** How often each part of the rules was called, over every list */
const calls = new Map<keyof ReplicaRules, number>();
const count = (name: keyof ReplicaRules) => calls.set(name, (calls.get(name) ?? 0) + 1);
const protocolRules = (o: ReplicaOptions, follows: boolean) => rulesOf(o, { follows, count });

/** A random number generator of a seed (mulberry32) */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A sequencer with the settings and a layer, and two clients of it */
function world(withRules: boolean) {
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
  const blocks = { getRows: (name: string) => blockRowsOf(ROWS[name]) };
  const snapshots = { getSnapshot: (name: string) => SNAPSHOTS[name] };
  const client = (writer: string, follows: boolean) =>
    new MemoryClient(hub, {
      schema: DRAWING,
      writer,
      blocks,
      snapshots,
      ...(withRules && {
        createReplica: (o: ReplicaOptions) => {
          const r = new Replica(o);
          expect(useReplicaRules(r, protocolRules(o, follows))).toBe(true);
          return r;
        },
      }),
    });
  const clients = [client(A, true), client(B, false)];
  syncClients(...clients);
  return { hub, clients };
}

/** What a client holds, compared */
function heldBy(c: MemoryClient) {
  return {
    serial: c.replica.confirmed.serial,
    confirmed: c.getConfirmedSummary(),
    shown: c.getShownSummary(),
    waiting: c.replica.waiting,
    failed: c.replica.failed,
    unapplied: c.replica.unapplied,
    received: c.received.map((r) => ({
      own: r.own,
      skipped: r.applied.skipped,
      operations: r.applied.operations,
      previous: r.previous && {
        records: [...r.previous.records.keys()].sort(),
        blocks: [...r.previous.blocks.keys()].sort(),
      },
    })),
  };
}

/** What a step did: what it returned, or the error it threw */
function outcome(f: () => unknown): unknown {
  try {
    const v = f();
    return { value: v === undefined ? null : JSON.parse(JSON.stringify(v)) };
  } catch (e) {
    return { thrown: (e as { code?: string }).code ?? String(e) };
  }
}

/** What a step of a list does to a client of a world: what it returned, or what it threw */
function act(w: { clients: MemoryClient[] }, i: number, choice: number, k: number, made: string[]) {
  const c = w.clients[i] as MemoryClient;
  const writer = i === 0 ? A : B;
  const id = made.length > 0 ? (made[k % made.length] as string) : L1;
  switch (choice) {
    case 0:
    case 1:
    case 2:
      return outcome(() => c.edit([{ type: 'set', id, field: 'name', value: `n${k}` }]));
    case 3:
    case 4:
      return outcome(() =>
        c.edit([
          {
            type: 'create',
            id: recordId(writer, 100 + k),
            kind: 'figure',
            place: { parent: L1, key: `K${k}V` },
            fields: { name: `f${k}`, geometry: { type: 'Point', coordinates: [k, i] } },
          } as Operation,
        ]),
      );
    case 5:
      // The layer is not deleted: when a batch that waits is dropped, a replica without rules
      // shows a block a batch attached under a deleted layer, which the batches that wait applied
      // again in their order do not show (a matter of the replica without rules)
      return outcome(() =>
        c.edit([
          made.length > 0 ? { type: 'delete', id } : { type: 'set', id, field: 'name', value: 'd' },
        ]),
      );
    case 6:
      return outcome(() =>
        c.edit([
          {
            type: 'setMany',
            selection: { ids: made.length > 0 ? made.slice(0, 1 + (k % 3)) : [L1] },
            field: 'name',
            value: `m${k}`,
          } as unknown as Operation,
        ]),
      );
    case 7:
      return outcome(() => c.history.undo());
    case 8:
      return outcome(() => c.history.redo());
    case 9:
      return outcome(() => c.send());
    case 10:
      return outcome(() => c.receive(c.replica.confirmed.serial + 1 + (k % 4)));
    case 11:
      return outcome(() => (c.online ? c.goOffline() : c.goOnline()));
    case 12:
      return outcome(() => {
        const last = c.replica.waiting.at(-1);
        return last ? c.replica.dropUnsent(last.batchNumber) : false;
      });
    case 13:
      return outcome(() =>
        c.edit([
          {
            type: 'attach',
            block: 'imp',
            kind: 'figure',
            writer,
            first: 500 + k * 4,
            count: 4,
            parent: L1,
            key: `R${k}`,
          } as unknown as Operation,
        ]),
      );
    case 14:
      return outcome(() => showWaitingAgain(c.replica));
    default:
      return outcome(() => syncClients(...w.clients.filter((x) => x.online)));
  }
}

/** Plays a list of a seed on both worlds, step by step, and compares them after each step */
function play(seed: number, steps: number): void {
  const r = random(seed);
  const int = (n: number) => Math.floor(r() * n);
  const plain = world(false);
  const ruled = world(true);
  const made: string[] = [];
  for (let k = 0; k < steps; k++) {
    const i = int(2);
    const choice = int(16);
    const at = `seed ${seed} step ${k} (${choice} by ${i})`;
    expect(act(ruled, i, choice, k, made), at).toEqual(act(plain, i, choice, k, made));
    if (choice === 3 || choice === 4) made.push(recordId(i === 0 ? A : B, 100 + k));
    for (const [j, c] of plain.clients.entries()) {
      expect(heldBy(ruled.clients[j] as MemoryClient), `${at}: client ${j}`).toEqual(heldBy(c));
    }
  }
  // Both come back online and meet
  for (const w of [plain, ruled]) {
    for (const c of w.clients) if (!c.online) c.goOnline();
    syncClients(...w.clients);
  }
  for (const [j, c] of plain.clients.entries()) {
    expect(
      heldBy(ruled.clients[j] as MemoryClient),
      `seed ${seed} at the end: client ${j}`,
    ).toEqual(heldBy(c));
  }
}

/** A replica of each world made again under another writer id, with a batch that waits */
function changedWriter(seed: number): void {
  const r = random(seed);
  const plain = world(false);
  const ruled = world(true);
  const writer = '1DDDDDDDDDDDD';
  const value = `x${Math.floor(r() * 9)}`;
  for (const w of [plain, ruled]) {
    const c = w.clients[0] as MemoryClient;
    c.edit([
      {
        type: 'create',
        id: recordId(A, 7),
        kind: 'figure',
        place: { parent: L1, key: 'W' },
        fields: { name: 'w' },
      } as Operation,
    ]);
    c.goOffline();
    c.edit([{ type: 'set', id: recordId(A, 7), field: 'name', value }]);
    c.edit([{ type: 'set', id: L1, field: 'name', value: 'renamed' }]);
  }
  const x = outcome(() => (plain.clients[0] as MemoryClient).replica.changeWriter(writer));
  const y = outcome(() => (ruled.clients[0] as MemoryClient).replica.changeWriter(writer));
  expect(y).toEqual(x);
  for (const w of [plain, ruled]) {
    (w.clients[0] as MemoryClient).goOnline();
    syncClients(...w.clients);
  }
  for (const [j, c] of plain.clients.entries()) {
    expect(heldBy(ruled.clients[j] as MemoryClient), `client ${j}`).toEqual(heldBy(c));
  }
}

describe('a replica with rules that apply batches as the protocol does', () => {
  it('shows and confirms what a replica without them does, in lists at random', () => {
    for (let seed = 1; seed <= 60; seed++) play(seed, 50);
  });

  it('makes its batches again under another writer id as a replica without them does', () => {
    for (let seed = 1; seed <= 5; seed++) changedWriter(seed);
  });

  it('calls every part of the rules', () => {
    const parts: (keyof ReplicaRules)[] = [
      'shownOver',
      'confirm',
      'previousOf',
      'holds',
      'start',
      'add',
      'remove',
      'follow',
      'over',
      'made',
      'heldBack',
      'view',
      'members',
      'remapMembers',
      'keepsForWriter',
      'remap',
    ];
    for (const p of parts) expect(calls.get(p) ?? 0, p).toBeGreaterThan(0);
  });

  it('tells its rules the place of the waiting batch that came, though one waits before it', () => {
    const places: number[] = [];
    const o: ReplicaOptions = { schema: DRAWING, writer: A };
    const replica = new Replica(o);
    const make = protocolRules(o, true);
    useReplicaRules(replica, (confirmed) => {
      const rules = make(confirmed);
      const remove = rules.remove.bind(rules);
      rules.remove = (at, applied) => {
        places.push(at);
        return remove(at, applied);
      };
      return rules;
    });
    const layer = (n: number): Operation => ({
      type: 'create',
      id: recordId(A, n),
      kind: 'layer',
      place: { parent: null, key: `V${n}` },
    });
    replica.write([layer(1)]);
    const second = replica.write([layer(2)]);
    expect(replica.receive({ ...second, serial: 1 }).own).toBe(true);
    expect(places).toEqual([1]);
    expect(replica.shown.getRecord(recordId(A, 1))).toBeDefined();
  });

  it('gives its rules back what they kept of what the writer saw, and what became of it', () => {
    const o: ReplicaOptions = { schema: DRAWING, writer: A };
    const replica = new Replica(o);
    const writes: MembersOfWrite[] = [];
    const remade: (readonly string[])[] = [];
    useReplicaRules(
      replica,
      rulesOf(o, {
        follows: true,
        written: (w) => writes.push(w),
        remade: (_, writers) => remade.push(writers),
      }),
    );
    const layer = (writer: string, n: number): Operation => ({
      type: 'create',
      id: recordId(writer, n),
      kind: 'layer',
      place: { parent: null, key: `V${n}` },
    });
    const waitingOf = (w: MembersOfWrite) => (w.view as { waiting: Batch[] }).waiting;
    const first = replica.write([layer(A, 1)]);
    const view = replica.viewNow();
    replica.write([layer(A, 2)]);

    // What it began from, and not what waits when it is written; the same of the split
    expect(replica.split([layer(A, 3)], 'edit', { view })).toHaveLength(1);
    replica.write([layer(A, 3)], 'edit', { view });
    expect(writes.slice(-2).map((w) => w.largest)).toEqual([true, false]);
    for (const w of writes.slice(-2)) expect(waitingOf(w)).toEqual([first]);
    // What it sees now when none is given, and nothing with a serial alone
    replica.write([layer(A, 4)]);
    expect(waitingOf(writes.at(-1) as MembersOfWrite)).toHaveLength(3);
    replica.write([layer(A, 5)], 'edit', { seen: 0 });
    expect(writes.at(-1)?.view).toBeUndefined();

    const third = '1DDDDDDDDDDDD';
    // Made again under two writer ids since: the batch of now, and the ids of each change
    replica.changeWriter(B);
    replica.changeWriter(third);
    expect(remade).toHaveLength(10);
    expect(remade[0]?.[0]).toBe(B);
    expect(remade.at(-1)?.[0]).toBe(third);
    replica.write([layer(third, 9)], 'edit', { view });
    const last = writes.at(-1) as MembersOfWrite;
    const now = last.latest(first);
    expect(last.writers[0]).toBe(third);
    expect(now?.batch).toBe(replica.waiting[0]);
    expect(now?.maps).toHaveLength(2);
  });

  it('takes a view of its own only, and not with a seen serial', () => {
    const replica = new Replica({ schema: DRAWING, writer: A });
    const other = new Replica({ schema: DRAWING, writer: B });
    const ops: Operation[] = [
      { type: 'create', id: recordId(A, 1), kind: 'layer', place: { parent: null, key: 'V' } },
    ];
    const refused = expect.objectContaining({ code: 'invalidInput' });
    expect(() => replica.write(ops, 'edit', { view: other.viewNow() })).toThrow(refused);
    expect(() => replica.write(ops, 'edit', { view: { seen: 0 } })).toThrow(refused);
    expect(() => replica.write(ops, 'edit', { view: replica.viewNow(), seen: 0 })).toThrow(refused);
    expect(() => replica.split(ops, 'edit', { view: other.viewNow() })).toThrow(refused);
    expect(replica.waiting).toEqual([]);
    expect(replica.write(ops, 'edit', { view: replica.viewNow() }).seen).toBe(0);
  });

  it('is taken by a replica that applied no batch only', () => {
    const plain = world(false);
    const c = plain.clients[0] as MemoryClient;
    const o = { schema: DRAWING, writer: A } as ReplicaOptions;
    expect(useReplicaRules(c.replica, protocolRules(o, true))).toBe(false);
    const fresh = new Replica(o);
    expect(useReplicaRules(fresh, protocolRules(o, true))).toBe(true);
    // Given again, the rules it has stay
    expect(useReplicaRules(fresh, protocolRules(o, false))).toBe(true);
  });
});
