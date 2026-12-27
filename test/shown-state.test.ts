// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The shown state is the confirmed state with the waiting batches applied over it, in their order
 * (the protocol, section 9), whatever the batches of others do to the containers of what they move
 */

import { describe, expect, it } from 'vitest';
import { applyBatch, WAITING_SERIAL } from '../src/apply.js';
import type { Batch, Operation } from '../src/batch.js';
import { TsuzuriError } from '../src/errors.js';
import { UndoHistory } from '../src/history.js';
import { recordId } from '../src/ids.js';
import { type ReceivedBatch, Replica, type Reshown } from '../src/replica.js';
import { checkSchema } from '../src/schema.js';
import { loadSummary, summarize } from '../src/summary.js';

const SCHEMA = checkSchema({
  name: 'test.tree',
  version: '1.0',
  kinds: {
    group: { parents: ['$root', 'group'], fields: { n: { type: 'number' } } },
    item: { parents: ['group'], fields: { n: { type: 'number' } } },
  },
});
/** A block of ten rows, whose rows the attaches take */
const ROWS = Array.from({ length: 10 }, (_, i) => ({ n: i }));
const BLOCKS = { getRows: () => ({ count: ROWS.length, getRow: (i: number) => ROWS[i] ?? {} }) };
const WRITERS = ['1AAAAAAAAAAAA', '1BBBBBBBBBBBB', '1CCCCCCCCCCCC'];
const [A, B] = WRITERS as [string, string];

/** The shown state by its definition */
function definitionOf(r: Replica) {
  const state = loadSummary(summarize(r.confirmed), SCHEMA);
  for (const b of r.waiting) {
    applyBatch(
      state,
      { ...b, serial: WAITING_SERIAL },
      { schema: SCHEMA, blocks: BLOCKS, ahead: true },
    );
  }
  return { ...summarize(state), serial: 0 };
}
const shownOf = (r: Replica) => ({ ...summarize(r.shown), serial: 0 });
const place = (id: string, parent: string | null, key = 'V'): Operation => ({
  type: 'place',
  id,
  parent,
  key,
});
const group = (id: string, parent: string | null = null): Operation => ({
  type: 'create',
  id,
  kind: 'group',
  place: { parent, key: 'V' },
});

const attach = (writer: string, first: number, count: number): Operation => ({
  type: 'attach',
  block: 'b',
  kind: 'group',
  writer,
  first,
  count,
  row: 1,
  parent: null,
  key: 'V',
});

/** Two replicas of a document of groups at the root */
function two(groups: number) {
  const a = new Replica({ schema: SCHEMA, writer: A, blocks: BLOCKS });
  const b = new Replica({ schema: SCHEMA, writer: B, blocks: BLOCKS });
  let serial = 0;
  const ship = (batch: Batch) => {
    serial++;
    return [a, b].map((r) => r.receive({ ...batch, serial }));
  };
  const ids = Array.from({ length: groups }, (_, i) => recordId(B, i + 1));
  ship(b.write(ids.map((id) => group(id))));
  const parentOf = (id: string) => a.shown.getRecord(id)?.place?.parent;
  return { a, b, ship, ids, parentOf };
}

describe('a move that waits while others change its containers', () => {
  it('is not shown while it would make a cycle, and the writer goes on writing', () => {
    const { a, b, ship, ids, parentOf } = two(2);
    const [p, q] = ids as [string, string];
    const mine = a.write([place(p, q)]);
    const [received] = ship(b.write([place(q, p)]));
    expect(parentOf(p)).toBeNull();
    expect(parentOf(q)).toBe(p);
    expect(received?.reshown?.records.has(p)).toBe(true);
    a.write([{ type: 'set', id: p, field: 'n', value: 1 }]);
    ship(mine);
    expect(a.failed.map((f) => f.reason)).toEqual(['cycle']);
    expect(shownOf(a)).toEqual(definitionOf(a));
  });

  it('is not shown under a container another writer deleted', () => {
    const { a, b, ship, ids, parentOf } = two(3);
    const [p, q, over] = ids as [string, string, string];
    ship(b.write([place(q, over)]));
    a.write([place(p, q)]);
    expect(parentOf(p)).toBe(q);
    const [received] = ship(b.write([{ type: 'delete', id: over }]));
    expect(parentOf(p)).toBeNull();
    expect(received?.applied.touched.has(p)).toBe(false);
    expect(received?.reshown?.records.has(p)).toBe(true);
  });

  it('is not shown under a container a later batch of its writer deleted, taken before it', () => {
    const { a, ship, ids, parentOf } = two(2);
    const [p, q] = ids as [string, string];
    a.write([place(p, q)]);
    const second = a.write([{ type: 'delete', id: q }]);
    expect(parentOf(p)).toBe(q);
    const [received] = ship(second);
    expect(received?.own).toBe(true);
    expect(parentOf(p)).toBeNull();
    expect(received?.reshown?.records.has(p)).toBe(true);
    expect(shownOf(a)).toEqual(definitionOf(a));
  });

  it('is judged by the containers as they were at its turn', () => {
    const { a, b, ship, ids, parentOf } = two(2);
    const [p, q] = ids as [string, string];
    a.write([place(p, q)]);
    a.write([{ type: 'delete', id: q }]);
    ship(b.write([{ type: 'set', id: p, field: 'n', value: 1 }]));
    expect(parentOf(p)).toBe(q);
    expect(shownOf(a)).toEqual(definitionOf(a));
  });

  it('leaves the screen with the container a refused batch made, and the refusal tells it', () => {
    const { a } = two(0);
    const [g, i] = [recordId(A, 1), recordId(A, 2)];
    const first = a.write([group(g)]);
    a.write([group(i, g)]);
    const reshown = a.refuse(first.batchNumber, false, 'limit');
    expect(a.shown.getRecord(i)).toBeUndefined();
    expect([...(reshown?.records ?? [])].sort()).toEqual([g, i]);
  });

  it('shows a waiting write of the value there was, once another writer writes another', () => {
    const { a, b, ship, ids } = two(1);
    const [p] = ids as [string];
    ship(b.write([{ type: 'set', id: p, field: 'n', value: 1 }]));
    a.write([{ type: 'set', id: p, field: 'n', value: 1 }]);
    ship(b.write([{ type: 'set', id: p, field: 'n', value: 2 }]));
    expect(a.shown.getRecord(p)?.fields.get('n')).toBe(1);
  });
});

describe('an answer after a change of the writer id', () => {
  it('is of the batch of the new writer, not of one of the same number accepted before', () => {
    const { a, b, ship } = two(0);
    const first = a.write([group(recordId(A, 1))]);
    a.accept(first.batchNumber, 3);
    a.write([group(recordId(A, 2))]);
    const [second] = a.changeWriter('1DDDDDDDDDDDD').batches as [Batch];
    expect(second.batchNumber).toBe(first.batchNumber);
    a.accept(second.batchNumber, 4);
    ship(b.write([group(recordId(B, 1))]));
    ship(first);
    ship(second);
    expect(a.waiting).toEqual([]);
  });

  it('is of the batch of its writer id and number, though an earlier one waits', () => {
    const { a } = two(0);
    const first = a.write([group(recordId(A, 1))]);
    a.accept(first.batchNumber, 5);
    a.write([group(recordId(A, 2))]);
    const [second] = a.changeWriter('1DDDDDDDDDDDD').batches as [Batch];
    expect(a.receive({ ...second, serial: 2 }).own).toBe(true);
    expect(a.waiting).toEqual([first]);
  });

  it('and what a history takes in', () => {
    const { a } = two(0);
    const history = new UndoHistory(a);
    a.accept(a.write([group(recordId(A, 1))]).batchNumber, 5);
    history.changeWriter(a.changeWriter('1DDDDDDDDDDDD'));
    const made = history.write([group(recordId('1DDDDDDDDDDDD', 1))], 'setup');
    expect(history.take(made)).toBe(true);
  });

  it('and a refusal too', () => {
    const { a } = two(0);
    const first = a.write([group(recordId(A, 1))]);
    a.accept(first.batchNumber, 3);
    a.write([group(recordId(A, 2))]);
    const [second] = a.changeWriter('1DDDDDDDDDDDD').batches as [Batch];
    a.takeOutgoing();
    a.refuse(second.batchNumber, true, 'busy');
    expect(a.takeOutgoing()).toEqual([second]);
    a.refuse(second.batchNumber, false, 'limit');
    expect(a.failed.map((f) => f.batch)).toEqual([second]);
    expect(a.waiting).toEqual([first]);
  });
});

describe('a waiting batch the snapshot the replica opened from holds', () => {
  /** A write of A and one of B after it, both in the snapshot A opens again from */
  function passed() {
    const { a, b, ids } = two(1);
    const [p] = ids as [string];
    const mine = a.write([{ type: 'set', id: p, field: 'n', value: 1 }]);
    b.receive({ ...mine, serial: 2 });
    b.receive({ ...b.write([{ type: 'set', id: p, field: 'n', value: 2 }]), serial: 3 });
    a.reset(loadSummary(summarize(b.confirmed), SCHEMA));
    return { a, p, mine };
  }

  it('leaves at its acceptance, which tells what shows otherwise', () => {
    const { a, p, mine } = passed();
    expect(a.shown.getRecord(p)?.fields.get('n')).toBe(1);
    const { received, alreadyConfirmed } = a.accept(mine.batchNumber, 2);
    expect(received).toBeUndefined();
    expect(alreadyConfirmed?.batch).toBe(mine);
    expect([...(alreadyConfirmed?.reshown?.records ?? [])]).toEqual([p]);
    expect(a.shown.getRecord(p)?.fields.get('n')).toBe(2);
    expect(shownOf(a)).toEqual(definitionOf(a));
    expect(a.accept(mine.batchNumber, 2)).toEqual({});
  });

  it('leaves an undo of the batch after it the value the others wrote before the snapshot', () => {
    const { a, b, ids } = two(1);
    const [p] = ids as [string];
    const history = new UndoHistory(a);
    history.edit([{ type: 'set', id: p, field: 'n', value: 1 }]);
    history.edit([{ type: 'set', id: p, field: 'n', value: 9 }]);
    const [first, second] = a.takeOutgoing() as [Batch, Batch];
    b.receive({ ...first, serial: 2 });
    b.receive({ ...b.write([{ type: 'set', id: p, field: 'n', value: 5 }]), serial: 3 });
    a.reset(loadSummary(summarize(b.confirmed), SCHEMA));
    a.accept(first.batchNumber, 2);
    history.receive(a.accept(second.batchNumber, 4).received as ReceivedBatch);
    history.undo();
    expect(a.shown.getRecord(p)?.fields.get('n')).toBe(5);
  });

  it('has its writer id named by the batches made again under a new one', () => {
    const { a, p, mine } = passed();
    a.accept(mine.batchNumber, 2);
    a.write([{ type: 'set', id: p, field: 'n', value: 3 }]);
    const [again] = a.changeWriter('1DDDDDDDDDDDD', { reason: 'writerInUse' }).batches;
    expect(again?.previousWriters).toEqual([A]);
  });

  it('is named too when it was kept as accepted before the snapshot', () => {
    const { a, p, mine } = passed();
    const kept = a.write([{ type: 'set', id: p, field: 'n', value: 3 }]);
    a.accept(mine.batchNumber, 2);
    a.accept(kept.batchNumber, 9);
    a.write([{ type: 'set', id: p, field: 'n', value: 4 }]);
    const [again] = a.changeWriter('1DDDDDDDDDDDD', { reason: 'writerInUse' }).batches;
    expect(again?.previousWriters).toEqual([A]);
  });

  it('keeps the name of its attach for a redo made again under a new writer id', () => {
    const { a, b } = two(0);
    const made = a.write([attach(A, 1, 2)]);
    b.receive({ ...made, serial: 2 });
    a.reset(loadSummary(summarize(b.confirmed), SCHEMA));
    a.accept(made.batchNumber, 2);
    a.write([{ type: 'detach', attach: recordId(A, 1) }]);
    a.write([attach(A, 1, 2)]);
    const change = a.changeWriter('1DDDDDDDDDDDD', { reason: 'writerInUse' });
    expect(change.recordIds.size).toBe(0);
    expect(change.failed).toEqual([]);
  });
});

describe('the waiting batches that attach rows', () => {
  it('show what a batch writes to many of the rows it attaches', () => {
    const { a } = two(0);
    const rows = [[recordId(A, 1), [[0, 2]]]] as [string, [number, number][]][];
    a.write([attach(A, 1, 2), { type: 'setMany', selection: { rows }, field: 'n', value: 7 }]);
    expect(a.shown.getRecord(recordId(A, 1))?.fields.get('n')).toBe(7);
    expect(a.shown.getRecord(recordId(A, 2))?.fields.get('n')).toBe(7);
  });

  it('keep the rows when a batch that detaches and attaches them again is refused', () => {
    const { a, ship } = two(0);
    const name = recordId(A, 1);
    ship(a.write([attach(A, 1, 2)]));
    const again = a.write([{ type: 'detach', attach: name }, attach(A, 1, 2)]);
    a.refuse(again.batchNumber, false, 'limit');
    expect(a.shown.getBlock(name)?.attached).toBe(true);
    expect(a.shown.getRecord(name)?.deleted).toBe(false);
  });

  it('tell the rows of a refused attach by their run', () => {
    const { a, b, ship, ids } = two(1);
    const [p] = ids as [string];
    const made = a.write([attach(A, 1, 2)]);
    a.write([place(p, recordId(A, 1))]);
    const reshown = a.refuse(made.batchNumber, false, 'limit');
    expect(a.shown.getRecord(p)?.place?.parent).toBeNull();
    expect(reshown?.records.has(p)).toBe(true);
    expect(reshown?.rows).toEqual([{ writer: A, first: 1, count: 2 }]);
    ship(b.write([{ type: 'set', id: p, field: 'n', value: 1 }]));
    expect(shownOf(a)).toEqual(definitionOf(a));
  });
});

describe('the shown state over random edits of a tree', () => {
  it('is what its definition gives, and what changed of it is told', () => {
    let waited = 0;
    let retold = 0;
    for (let seed = 1; seed <= 150; seed++) {
      let state = seed * 7919;
      const random = () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const pick = <T>(of: readonly T[]) => of[Math.floor(random() * of.length)] as T;
      const clients = WRITERS.map((writer) => ({
        r: new Replica({ schema: SCHEMA, writer, blocks: BLOCKS }),
        out: [] as Batch[],
        unheard: [] as Batch[],
        next: 1,
        screen: new Map<string, string>(),
      }));
      type Client = (typeof clients)[number];
      const ids: string[] = [];
      const attaches: { op: Operation; name: string; count: number }[] = [];
      const deleted: { id: string; writer: string; batchNumber: number }[] = [];
      let serial = 0;
      const look = (c: Client, id: string) => {
        const r = c.r.shown.getRecord(id);
        if (!r) return 'null';
        const attached = r.block === null || c.r.shown.getBlock(r.block)?.attached;
        return JSON.stringify([r.deleted, r.place, [...r.fields], attached]);
      };
      const draw = (c: Client, of: Iterable<string>) => {
        for (const id of of) c.screen.set(id, look(c, id));
      };
      const drawRows = (c: Client, rows: Reshown['rows'] | undefined) => {
        for (const { writer, first, count } of rows ?? []) {
          draw(
            c,
            Array.from({ length: count }, (_, i) => recordId(writer, first + i)),
          );
        }
      };
      const drawAgain = (c: Client, reshown: Reshown | null | undefined) => {
        draw(c, reshown?.records ?? []);
        drawRows(c, reshown?.rows);
      };
      const check = (c: Client, what: string) => {
        expect(shownOf(c.r), what).toEqual(definitionOf(c.r));
        for (const id of ids) expect(c.screen.get(id) ?? 'null', what).toBe(look(c, id));
      };
      const operationOf = (c: Client): Operation => {
        const what = random();
        const id = pick(ids);
        const key = `V${1 + Math.floor(random() * 5)}`;
        if (ids.length < 4 || what < 0.15) {
          const made = recordId(c.r.writer, c.next++);
          const parent = ids.length > 0 && random() < 0.7 ? pick(ids) : null;
          const kind = parent && random() < 0.3 ? 'item' : 'group';
          ids.push(made);
          return { type: 'create', id: made, kind, place: { parent, key } };
        }
        if (what < 0.21) {
          const count = 1 + Math.floor(random() * 3);
          const op = attach(c.r.writer, c.next, count);
          const name = recordId(c.r.writer, c.next);
          for (let i = 0; i < count; i++) ids.push(recordId(c.r.writer, c.next++));
          attaches.push({ op, name, count });
          return op;
        }
        if (what < 0.3 && attaches.length > 0) {
          const { op, name } = pick(attaches);
          // An attach is made again by its writer only
          const again = 'writer' in op && op.writer === c.r.writer && random() < 0.5;
          return again ? op : { type: 'detach', attach: name };
        }
        if (what < 0.42) {
          const at = attaches.length > 0 && random() < 0.5 ? pick(attaches) : null;
          const selection = at
            ? { rows: [[at.name, [[0, at.count]]]] as [string, [number, number][]][] }
            : { ids: [...new Set([pick(ids), pick(ids)])] };
          if (what < 0.34) return { type: 'setMany', selection, field: 'n', value: 5 };
          if (what < 0.38 || deleted.length === 0) return { type: 'deleteMany', selection };
          const { writer, batchNumber } = pick(deleted);
          return {
            type: 'restoreMany',
            selection,
            condition: { revision: { writer, batchNumber } },
          };
        }
        if (what < 0.65) return place(id, random() < 0.2 ? null : pick(ids), key);
        if (what < 0.72) return { type: 'delete', id };
        if (what < 0.8 && deleted.length > 0) {
          const d = pick(deleted);
          const revision = { writer: d.writer, batchNumber: d.batchNumber };
          return { type: 'restore', id: d.id, condition: { revision } };
        }
        return { type: 'set', id, field: 'n', value: Math.floor(random() * 3) };
      };
      for (let k = 0; k < 70; k++) {
        const c = pick(clients);
        const what = random();
        const at = `seed ${seed}, step ${k}`;
        if (what < 0.5) {
          const operations = Array.from({ length: 1 + Math.floor(random() * 2) }, () =>
            operationOf(c),
          );
          try {
            const b = c.r.write(operations);
            for (const op of operations) {
              if (op.type !== 'delete' && op.type !== 'deleteMany') continue;
              const id = op.type === 'delete' ? op.id : pick(ids);
              deleted.push({ id, writer: b.writer, batchNumber: b.batchNumber });
            }
            draw(c, ids);
          } catch (e) {
            if (!(e instanceof TsuzuriError) || e.code !== 'skipped') throw e;
          }
          check(c, at);
        } else if (what < 0.53 && c.unheard.length > 0) {
          const { batchNumber } = c.unheard.shift() as Batch;
          drawAgain(c, c.r.refuse(batchNumber, false, 'limit'));
          check(c, at);
        } else if (what < 0.55) {
          const unsent = c.r.waiting.filter((b) => c.r.isUnsent(b.batchNumber));
          if (unsent.length === 0) continue;
          const last = unsent.at(-1) as Batch;
          if (random() < 0.3) {
            c.r.dropUnsent(last.batchNumber);
            draw(c, ids);
          } else drawAgain(c, c.r.refuse(pick(unsent).batchNumber, false, 'limit'));
          check(c, at);
        } else {
          c.out.push(...c.r.takeOutgoing());
          // One refused whose refusal is not heard yet waits still while a later one is taken
          if (c.out.length > 1 && random() < 0.2) c.unheard.push(c.out.shift() as Batch);
          const batch = c.out.shift();
          if (!batch) continue;
          serial++;
          for (const x of clients) {
            waited += x.r.waiting.length > 0 ? 1 : 0;
            const got = x.r.receive({ ...batch, serial });
            const touched = got.applied.touched;
            draw(x, touched);
            drawRows(x, got.applied.rows);
            for (const id of got.reshown?.records ?? []) if (!touched.has(id)) retold++;
            drawAgain(x, got.reshown);
            check(x, at);
          }
        }
      }
    }
    expect(waited).toBeGreaterThan(1000);
    expect(retold).toBeGreaterThan(100);
  }, 60_000);
});
