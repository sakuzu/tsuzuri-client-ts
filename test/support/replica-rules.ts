// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** Rules of a replica of the tests ({@link ReplicaRules}) */

import type { Value } from '@sakuzu/tabane';
import {
  type Applied,
  type ApplyEnvironment,
  applyBatch as applyProtocol,
} from '../../src/apply.js';
import type { Batch, Operation, SequencedBatch } from '../../src/batch.js';
import { type ReplicaOptions, ShownRulesState } from '../../src/replica.js';
import {
  applyBatchWithRules,
  type BatchRules,
  type IdMap,
  type MembersOfWrite,
  RecordingState,
  type ReplicaRules,
  remapOperation,
  WAITING_SERIAL,
} from '../../src/rules.js';
import type { RulesState } from '../../src/store.js';

/**
 * Rules that apply batches as the protocol does: the batches that wait are applied in their order
 * over the shown state, as a session. `follows` says whether the session follows a change of them
 * itself (it applies them again) or lets the replica do it. With `rules`, the batches are applied
 * with them
 */
export function protocolRules(
  options: ReplicaOptions,
  how: {
    readonly follows: boolean;
    readonly count?: (part: keyof ReplicaRules) => void;
    readonly rules?: BatchRules;
    readonly remap?: (op: Operation, map: IdMap) => Operation;
    /** The members every batch written gets (none when omitted) */
    readonly members?: Readonly<Record<string, Value>>;
    /** Hears what the members of a batch, or of a split, are asked for */
    readonly written?: (write: MembersOfWrite) => void;
    /** Hears what the members of a batch made again are asked for */
    readonly remade?: (batches: IdMap['batches'], writers: readonly string[]) => void;
  },
) {
  const { follows, rules } = how;
  const count = how.count ?? (() => {});
  const env = { schema: options.schema, blocks: options.blocks, snapshots: options.snapshots };
  const ahead = { ...env, ahead: true };
  const applyBatch = (state: RulesState, b: SequencedBatch, e: ApplyEnvironment): Applied =>
    rules ? applyBatchWithRules(state, b, e, rules) : applyProtocol(state, b, e);
  const wait = (b: Batch): SequencedBatch => ({ ...b, serial: WAITING_SERIAL });
  return (confirmed: RulesState): ReplicaRules => {
    let session: { shown: ShownRulesState; held: Batch[] } | undefined;
    const previous = new Map<number, NonNullable<ReturnType<ReplicaRules['previousOf']>>>();
    const again = () => {
      const s = session as { shown: ShownRulesState; held: Batch[] };
      s.shown.clear();
      for (const b of s.held) applyBatch(s.shown, wait(b), ahead);
    };
    return {
      shownOver(c) {
        count('shownOver');
        return new ShownRulesState(c, { rowsApart: false });
      },
      confirm(b) {
        count('confirm');
        const rec = new RecordingState(confirmed);
        const applied = applyBatch(rec, b, env);
        if (!applied.skipped) {
          previous.set(b.serial, { records: rec.before, blocks: rec.blocksBefore });
        }
        return applied;
      },
      previousOf(serial) {
        count('previousOf');
        const p = previous.get(serial);
        previous.delete(serial);
        return p;
      },
      holds(shown, waiting) {
        count('holds');
        return (
          session?.shown === shown &&
          session.held.length === waiting.length &&
          session.held.every((b, i) => b === waiting[i])
        );
      },
      start(shown) {
        count('start');
        session = { shown, held: [] };
      },
      add(batch) {
        count('add');
        const s = session as { shown: ShownRulesState; held: Batch[] };
        const applied = applyBatch(s.shown, wait(batch), ahead);
        if (!applied.skipped) s.held.push(batch);
        return applied;
      },
      remove(index) {
        count('remove');
        if (!follows) return false;
        session?.held.splice(index, 1);
        again();
        return true;
      },
      follow(_b, applied) {
        count('follow');
        if (!follows) return false;
        // As rules that read what the batch changed do: nothing is made again for one of nothing
        if (applied.touched.size + applied.blocks.size === 0 && !applied.rows) return true;
        again();
        return true;
      },
      over(scratch, batches) {
        count('over');
        return batches.map((b) => applyBatch(scratch, wait(b), ahead));
      },
      made() {
        count('made');
      },
      heldBack() {
        count('heldBack');
        return undefined;
      },
      view() {
        count('view');
        return { waiting: [...(session?.held ?? [])] };
      },
      members(write) {
        count('members');
        how.written?.(write);
        return how.members ?? {};
      },
      remapMembers(members, batches, writers) {
        count('remapMembers');
        how.remade?.(batches, writers);
        return members;
      },
      keepsForWriter() {
        count('keepsForWriter');
        return false;
      },
      remap(op, map) {
        count('remap');
        return how.remap ? how.remap(op, map) : remapOperation(op, map);
      },
    };
  };
}
