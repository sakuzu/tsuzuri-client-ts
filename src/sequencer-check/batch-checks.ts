// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** The checks of taking a batch: its serial, a batch sent again, and what is refused */

import type { Value } from '@sakuzu/tabane';
import type { Batch, Operation } from '../batch.js';
import { generateClientWriterId } from '../ids.js';
import type { Message } from '../wire.js';
import { type BatchOptions, CheckFailure, type CheckRun, NotChecked } from './check-run.js';
import { digestOf, isObject, isSerial, type RawConnection } from './raw-connection.js';
import { wordsOf } from './report-values.js';
import type { Check } from './run.js';

/** The batches each connection writes when two write at once */
export const MANY = 100;

/** The most arrays and objects of an operation, one in the other, itself counted (section 6.1) */
const DEEPEST_OPERATION = 28;

/** The field a batch that is refused writes: the schema need not hold it */
const FIELD = 'check';

const setField = (value: Value) => (id: string) =>
  [{ type: 'set', id, field: FIELD, value }] as readonly Operation[];

/** The writer id of a server: that of a client with its top bit set */
const serverWriterId = () => `8${generateClientWriterId().slice(1)}`;

/** A log that no longer holds a batch cannot compare it: right, and it tells nothing here */
function refuseUnverifiable(m: Message): void {
  if (m.type === 'refused' && m.reason === 'unverifiable') {
    throw new NotChecked('inconclusive', 'the log no longer holds the batch to compare');
  }
}

/**
 * The answer of a batch sent again is the `accepted` before, and `other` has it once, which is
 * looked at when the next batch, of `next`, came to it
 */
async function answeredAsBefore(
  t: CheckRun,
  next: RawConnection,
  other: RawConnection,
  batch: Batch,
  serial: number,
  m: Message,
): Promise<void> {
  refuseUnverifiable(m);
  if (m.type === 'refused' && m.retryable === true) {
    throw new NotChecked('unavailable', `came ${wordsOf(m)}`);
  }
  if (m.type !== 'accepted' || m.serial !== serial) {
    throw new CheckFailure(
      `accepted of batch ${batch.batchNumber} with serial ${serial}`,
      wordsOf(m),
    );
  }
  const last = (await t.write(next)).serial;
  await t.sees(other, last);
  if (other.start >= serial) {
    throw new NotChecked('inconclusive', 'the sequencer sent a snapshot in place of the batch');
  }
  const digest = digestOf(batch);
  const times = other.batches.filter((b) => b.digest === digest).length;
  if (times !== 1) throw new CheckFailure('the batch handed on once', `${times} times`);
  t.inOrder(other, last);
}

/** A batch the sequencer refuses for good, and what goes on after it */
function refuses(
  id: string,
  sections: readonly string[],
  makeBatch: (t: CheckRun, c: RawConnection) => Promise<Batch> | Batch,
  reason?: string,
): Check {
  return {
    id,
    sections,
    run: async (t) => {
      const c = await t.connect();
      const other = await t.connect();
      const batch = await makeBatch(t, c);
      await t.refused(c, batch, reason);
      await t.goesOn([batch], c, other);
    },
  };
}

export const BATCH_CHECKS: readonly Check[] = [
  {
    id: 'batch.serials',
    sections: ['11.1', '11.5'],
    run: async (t) => {
      const both = [await t.connect(), await t.connect()] as const;
      const lasts = await Promise.all(both.map((c) => t.writeMany(c, MANY)));
      const last = Math.max(...lasts);
      for (const c of both) {
        await t.sees(c, last);
        t.inOrder(c, last);
      }
      const [a, b] = both.map((c) => new Map(c.batches.map((x) => [x.serial, x])));
      for (const x of a.values()) {
        const y = b.get(x.serial);
        // What came after the last, or was there before the check
        if (!y) continue;
        if (x.writer !== y.writer || x.batchNumber !== y.batchNumber || x.digest !== y.digest) {
          throw new CheckFailure(
            `the same batch with the serial ${x.serial} on both connections`,
            `batch ${x.batchNumber} of ${x.writer}, and batch ${y.batchNumber} of ${y.writer}`,
          );
        }
      }
    },
  },
  {
    id: 'batch.handedOn',
    sections: ['6.2', '11.4'],
    run: async (t) => {
      const c = await t.connect();
      const other = await t.connect();
      const { batch, serial } = await t.write(c);
      const came = await t.sees(other, serial);
      if (came.digest !== digestOf(batch)) {
        throw new CheckFailure(`the digest ${digestOf(batch)} of the batch`, came.digest);
      }
      const user = came.batch?.user;
      if (!isObject(user) || typeof user.id !== 'string' || user.id === '' || !user.verified) {
        throw new CheckFailure('a batch with `user`: {id, verified: true}', 'no such `user`');
      }
    },
  },
  {
    id: 'batch.sentAgain',
    sections: ['11.5'],
    run: async (t) => {
      const c = await t.connect();
      const other = await t.connect();
      const { batch, serial } = await t.write(c);
      t.send(c, batch);
      const m = await t.answer(c, batch, `accepted of batch 1 with serial ${serial}, again`);
      await answeredAsBefore(t, c, other, batch, serial, m);
    },
  },
  {
    id: 'batch.sentAgainAfterReconnect',
    sections: ['11.5'],
    run: async (t) => {
      const other = await t.connect();
      const before = await t.connect();
      const { writer } = before;
      const batch = t.batch(before);
      t.send(before, batch);
      const digest = digestOf(batch);
      const { serial } = await t.until(() => {
        if (other.start > t.base) {
          throw new NotChecked('inconclusive', 'the sequencer sent a snapshot, of the batch maybe');
        }
        return other.batches.find((b) => b.digest === digest);
      }, 'the batch, handed on');
      before.end();
      const m = await t.untilFree(async () => {
        const c = await t.connect('writer', { writer });
        t.send(c, batch);
        const m = await t.answer(c, batch, `accepted of batch 1 with serial ${serial}`);
        if (m.type !== 'refused' || m.reason !== 'writerInUse') return m;
        c.end();
        return undefined;
      }, `accepted of batch 1 with serial ${serial}`);
      // The new connection may not write a new batch, when it was taken in before the sequencer knew
      // that the one before ended
      await answeredAsBefore(t, await t.connect(), other, batch, serial, m);
    },
  },
  {
    id: 'batch.collision',
    sections: ['11.5'],
    run: async (t) => {
      const c = await t.connect();
      const other = await t.connect();
      const { batch } = await t.write(c);
      const collides = { ...batch, purpose: 'redo' };
      t.send(c, collides);
      const expected = 'refused of batch 1 (collision, retryable: false)';
      const m = await t.answer(c, collides, expected);
      refuseUnverifiable(m);
      if (m.type === 'refused' && m.retryable === true && m.reason !== 'collision') {
        throw new NotChecked('unavailable', `came ${wordsOf(m)}`);
      }
      if (m.type !== 'refused' || m.reason !== 'collision' || m.retryable !== false) {
        throw new CheckFailure(expected, wordsOf(m));
      }
      await t.goesOn([collides], c, other);
    },
  },
  {
    id: 'batch.numberGap',
    sections: ['3.4', '11.5'],
    run: async (t) => {
      const c = await t.connect();
      await t.write(c);
      await t.write(c, { batchNumber: 3 });
    },
  },
  refuses(
    'batch.unverifiable',
    ['11.5'],
    async (t, c) => {
      await t.write(c);
      await t.write(c, { batchNumber: 3 });
      return t.batch(c, { batchNumber: 2 });
    },
    'unverifiable',
  ),
  refuses('batch.unnamedWriter', ['11.5'], (t, c) =>
    t.batch(c, { writer: generateClientWriterId(), batchNumber: 1 }),
  ),
  {
    id: 'batch.serverWriter',
    sections: ['3.1'],
    run: async (t) => {
      const right = await t.connect();
      const other = await t.connect();
      const writers = [serverWriterId(), serverWriterId()];
      const refused: Batch[] = [];
      for (const [i, writer] of writers.entries()) {
        const c = await t.openSurely('writer');
        t.hello(c, i === 0 ? { writer } : { adopt: [writer] });
        const taken = await t.take(
          c,
          (m) => m.type === 'welcome' || m.type === 'closing',
          'closing, or a welcome and the batch refused',
        );
        if (taken.type === 'closing') {
          // Any reason will do but one of a sequencer that takes nobody now
          if (taken.retryable === true && taken.reason !== 'writerInUse') {
            throw new NotChecked('unavailable', `came ${wordsOf(taken)}`);
          }
          await t.ended(c, 'the end of the connection after its closing');
          continue;
        }
        const batch = t.batch(c, { writer, batchNumber: 1 });
        await t.refused(c, batch);
        refused.push(batch);
      }
      await t.goesOn(refused, right, other);
    },
  },
  {
    id: 'batch.form',
    sections: ['6.1', '11.6'],
    run: async (t) => {
      const c = await t.connect();
      const other = await t.connect();
      const wrong: readonly (readonly [BatchOptions, string | undefined])[] = [
        // The number 0 may be refused as one that is not above the highest, too
        [{ batchNumber: 0 }, undefined],
        [{ seen: -1 }, 'invalid'],
        [{ previousWriters: [c.writer] }, 'invalid'],
      ];
      for (const [options, reason] of wrong) {
        // Made only now, its number is above those taken: that is not wrong too
        const batch = t.batch(c, options);
        // The rules of a sequencer may skip a batch whose form is wrong
        await t.refused(c, batch, reason, ['rules']);
        await t.goesOn([batch], c, other);
      }
    },
  },
  {
    id: 'batch.depth',
    sections: ['6.1', '11.6'],
    run: async (t) => {
      const c = await t.connect();
      const other = await t.connect();
      let value: Value = [];
      // The operation itself is one, and the value is one deeper than may be
      for (let depth = 1; depth < DEEPEST_OPERATION; depth++) value = [value];
      const batch = t.batch(c, { more: setField(value) });
      await t.refused(c, batch, 'invalid', ['rules']);
      await t.goesOn([batch], c, other);
    },
  },
  {
    id: 'batch.limit',
    sections: ['11.7'],
    needs: ['batchBytes'],
    run: async (t) => {
      const c = await t.connect();
      const other = await t.connect();
      const { serial } = await t.write(c);
      const batch = t.batch(c, { more: setField('x'.repeat(t.session.limits.batchBytes + 1)) });
      t.send(c, batch);
      const expected = 'refused of batch 2 (limit)';
      const m = await t.answer(c, batch, expected);
      if (m.type !== 'refused') throw new CheckFailure(expected, wordsOf(m));
      if (m.reason === 'limit') {
        if (typeof m.limit !== 'string' || !isSerial(m.limitValue) || !isSerial(m.current)) {
          throw new CheckFailure(
            'refused (limit) with `limit`, `limitValue` and `current`',
            'one of them is missing',
          );
        }
      }
      if (m.retryable === true) {
        if (m.reason !== 'limit') throw new NotChecked('unavailable', `came ${wordsOf(m)}`);
        // Later batches are out of order now, so only the connection is looked at
        const from = c.received.length;
        c.send({ type: 'catchUp', serial: t.base });
        await t.until(
          // A reset to a later snapshot answers it, too
          () =>
            c.received
              .slice(from)
              .find((x) => x.type === 'batches' || (x.type === 'reset' && c.handled.has(x))),
          `the batches up to ${serial}, on the connection that goes on`,
        );
        return;
      }
      await t.goesOn([batch], c, other);
      if (m.reason !== 'limit') {
        throw new NotChecked('inconclusive', `the batch was refused for ${m.reason}, not its size`);
      }
    },
  },
  {
    id: 'batch.readOnly',
    sections: ['11.6'],
    users: ['reader'],
    run: async (t) => {
      const c = await t.connect();
      const reader = await t.connect('reader');
      if (reader.welcome?.readOnly !== true) {
        throw new CheckFailure('a welcome with readOnly: true for the reader', 'readOnly: false');
      }
      const batch = t.batch(reader);
      await t.refused(reader, batch, 'readOnly');
      await t.goesOn([batch], c, reader);
    },
  },
  {
    id: 'batch.durable',
    sections: ['11.3'],
    needs: ['restart', 'durable'],
    run: async (t) => {
      const before = await t.connect();
      const { batch, serial } = await t.write(before);
      t.releaseAll();
      await t.session.options.restart?.();
      const c = await t.connect('writer', { seen: serial - 1 });
      const came = await t.until(() => {
        if (c.start >= serial) {
          throw new NotChecked('inconclusive', 'the sequencer opens from a snapshot that holds it');
        }
        return c.batches[0];
      }, `the batch with the serial ${serial}, after the restart`);
      if (came.serial !== serial || came.digest !== digestOf(batch)) {
        throw new CheckFailure(
          `the batch ${digestOf(batch)} with the serial ${serial}`,
          `the batch ${came.digest} with the serial ${came.serial}`,
        );
      }
    },
  },
];
