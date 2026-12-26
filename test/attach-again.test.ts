// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rows of an attach whose ids another attach had before (one a `migrate` took away): what a
 * state tells of the rows of a block at once ({@link liveRunsOf}) is what its records tell one by one
 */

import { describe, expect, it } from 'vitest';
import { applyBatch } from '../src/apply.js';
import type { Operation, SequencedBatch } from '../src/batch.js';
import { recordId } from '../src/ids.js';
import {
  AttachedRows,
  type BlockState,
  isLive,
  liveRunsOf,
  MemoryRulesState,
  OverlayRulesState,
  type RulesState,
} from '../src/store.js';
import { summarize } from '../src/summary.js';
import { A, DRAWING, L1, rid, S } from './scenarios/common.js';

const attach = (first: number, count: number): Operation =>
  ({
    type: 'attach',
    block: `b${count}`,
    kind: 'figure',
    writer: A,
    first,
    count,
    parent: L1,
    key: 'V',
  }) as Operation;
const remove = (n: number): Operation => ({ type: 'delete', id: rid(A, n) }) as Operation;
const removeAll = (first: number, count: number) =>
  Array.from({ length: count }, (_, i) => remove(first + i));
const migrate = (snapshot: string): Operation =>
  ({
    type: 'migrate',
    snapshot,
    schema: { name: DRAWING.name, version: '2.0' },
  }) as Operation;

/** The numbers of the live rows of a run, as told at once */
const told = (state: RulesState, first: number, count: number): number[] =>
  liveRunsOf(state, { writer: A, first, count }).flatMap((run) =>
    Array.from({ length: run.count }, (_, i) => run.first + i),
  );
/** The numbers of the live rows of a run, each record asked for */
const oneByOne = (state: RulesState, first: number, count: number): number[] =>
  Array.from({ length: count }, (_, i) => first + i).filter((n) => isLive(state, rid(A, n)));

/** A document of one layer, the snapshots kept of it, and the batches written to its states */
function setup() {
  const memory = new MemoryRulesState();
  const snapshots = new Map<string, ReturnType<typeof summarize>>();
  const environment = {
    schema: DRAWING,
    blocks: {
      getRows: (block: string) => ({ count: Number(block.slice(1)), getRow: () => ({}) }),
    },
    snapshots: { getSnapshot: (name: string) => snapshots.get(name) },
  };
  const write = (state: RulesState, operations: readonly Operation[]): boolean => {
    const serial = state.serial + 1;
    const batch = { serial, writer: S, batchNumber: serial, seen: 0, purpose: 'x', operations };
    return !applyBatch(state, batch as unknown as SequencedBatch, environment).skipped;
  };
  const keep = (name: string) => snapshots.set(name, summarize(memory));
  write(memory, [
    { type: 'create', id: L1, kind: 'layer', place: { parent: null, key: 'V' }, fields: {} },
  ]);
  keep('empty');
  return { memory, snapshots, write, keep };
}

describe('an attach of ids of an attach a migrate took away', () => {
  it('of another first number', () => {
    const { memory, write } = setup();
    for (const batch of [[attach(50, 11)], [migrate('empty')], [attach(10, 100)], [remove(70)]]) {
      expect(write(memory, batch)).toBe(true);
    }
    expect(told(memory, 10, 100)).toEqual(oneByOne(memory, 10, 100));
    expect(told(memory, 10, 100)).toHaveLength(99);
  });

  it('of the same first number, every row of it deleted by the batch that attached it', () => {
    const { memory, write } = setup();
    for (const batch of [
      [attach(10, 2)],
      [migrate('empty')],
      [attach(10, 3), ...removeAll(10, 3)],
    ]) {
      expect(write(memory, batch)).toBe(true);
    }
    expect(told(memory, 10, 3)).toEqual([]);
  });

  it('of fewer rows, put again by a detach, beside the rows of another', () => {
    const { memory, write } = setup();
    for (const batch of [
      [attach(10, 50)],
      [migrate('empty')],
      [attach(10, 3), ...removeAll(10, 3)],
      [attach(13, 20)],
      [{ type: 'detach', attach: rid(A, 10) } as Operation],
      [remove(20)],
    ]) {
      expect(write(memory, batch)).toBe(true);
    }
    expect(told(memory, 13, 20)).toEqual(oneByOne(memory, 13, 20));
    expect(told(memory, 13, 20)).toHaveLength(19);
  });
});

describe('an attach an overlay dropped', () => {
  for (const serial of [undefined, 1]) {
    for (const [first, count] of [
      [10, 100],
      [50, 11],
    ] as const) {
      it(`hides nothing of the attach of ${first} underneath (serial ${serial})`, () => {
        const { memory, write } = setup();
        const overlay = new OverlayRulesState(memory, serial === undefined ? {} : { serial });
        const block: BlockState = {
          name: recordId(A, 50),
          block: 'b11',
          kind: 'figure',
          writer: A,
          first: 50,
          count: 11,
          row: 0,
          parent: L1,
          key: 'V',
          attached: true,
          revision: { serial: 1, writer: A, batchNumber: 1 },
        };
        const rows = new AttachedRows(DRAWING, block, { count: 11, getRow: () => ({}) });
        overlay.putAttachedRows(rows, new Uint8Array(2).fill(255));
        overlay.putBlock(block.name, block);
        for (let i = 0; i < 11; i++) overlay.drop(rid(A, 50 + i));
        overlay.dropBlock(block.name);
        expect(write(memory, [attach(first, count)])).toBe(true);
        // Deleted in the overlay when the attach is another, in the state underneath when the same
        expect(write(first === 10 ? overlay : memory, [remove(55)])).toBe(true);
        expect(told(overlay, first, count)).toEqual(oneByOne(overlay, first, count));
        expect(told(overlay, first, count)).toHaveLength(count - 1);
      });
    }
  }
});

describe('an overlay whose attach is shorter than that of the same name underneath', () => {
  for (const serial of [undefined, 1]) {
    const build = () => {
      const { memory, write, keep } = setup();
      expect(write(memory, [attach(10, 100)])).toBe(true);
      keep('whole');
      expect(write(memory, [remove(55)])).toBe(true);
      keep('one deleted');
      expect(write(memory, [migrate('whole')])).toBe(true);
      const overlay = new OverlayRulesState(memory, serial === undefined ? {} : { serial });
      expect(write(overlay, [migrate('empty')])).toBe(true);
      expect(write(overlay, [attach(10, 3)])).toBe(true);
      return { overlay, write };
    };

    it(`tells the rows after its own when the longer one is back (serial ${serial})`, () => {
      const { overlay, write } = build();
      expect(write(overlay, [migrate('one deleted')])).toBe(true);
      expect(told(overlay, 10, 100)).toEqual(oneByOne(overlay, 10, 100));
      expect(told(overlay, 10, 100)).toHaveLength(99);
    });

    it(`tells the records it holds once the block is dropped (serial ${serial})`, () => {
      const { overlay } = build();
      overlay.dropBlock(rid(A, 10));
      expect(told(overlay, 10, 100)).toEqual(oneByOne(overlay, 10, 100));
    });
  }
});

describe('attaches, deletes and migrates in any order', () => {
  it('are told at once as they are one by one, in memory and in overlays', () => {
    let migrated = 0;
    for (let seed = 1; seed <= 300; seed++) {
      let x = seed * 7919;
      const below = (n: number) => {
        x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff;
        return (x >> 8) % n;
      };
      const { memory, snapshots, write, keep } = setup();
      const overlays = [
        new OverlayRulesState(memory),
        new OverlayRulesState(memory, { serial: memory.serial }),
      ];
      const states = [memory, ...overlays];
      for (let step = 0; step < 50; step++) {
        const state = states[below(3)] as RulesState;
        // A replica clears what it shows when the state underneath moves
        if (state === memory) for (const overlay of overlays) overlay.clear();
        const names = [...state.listBlockNames()];
        const some = names[below(Math.max(1, names.length))];
        const [first, count] = [1 + below(30), 1 + below(12)];
        const kind = below(10);
        if (kind < 3) write(state, [attach(first, count)]);
        else if (kind === 3) {
          const deletes = below(2) === 0 ? count : below(count);
          write(state, [attach(first, count), ...removeAll(first, count).slice(0, deletes)]);
        } else if (kind === 4 && some) {
          write(state, [{ type: 'detach', attach: some } as Operation]);
        } else if (kind === 5 && some) {
          const b = state.getBlock(some) as BlockState;
          write(state, [attach(b.first, b.count)]);
        } else if (kind < 8) write(state, [remove(1 + below(40))]);
        else if (kind === 8) keep(`s${step}`);
        else {
          const kept = [...snapshots.keys()];
          if (write(state, [migrate(kept[below(kept.length)] as string)])) migrated++;
        }
        for (const s of states) {
          for (const name of s.listBlockNames()) {
            const b = s.getBlock(name) as BlockState;
            expect(told(s, b.first, b.count), `seed ${seed}, step ${step}, ${name}`).toEqual(
              oneByOne(s, b.first, b.count),
            );
          }
        }
      }
    }
    expect(migrated).toBeGreaterThan(100);
  });
});
