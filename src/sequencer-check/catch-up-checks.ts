// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** The checks of the batches a replica gets when it connects, or asks for them */

import { MANY } from './batch-checks.js';
import { CheckFailure } from './check-run.js';
import { isObject, isSerial } from './raw-connection.js';
import { wordsOf } from './report-values.js';
import type { Check } from './run.js';

/** How far a serial that the document has not is above its own */
const AHEAD = 1000;

export const CATCH_UP_CHECKS: readonly Check[] = [
  {
    id: 'catchUp.seen',
    sections: ['12'],
    run: async (t) => {
      const c = await t.connect();
      const last = await t.writeMany(c, 5);
      const late = await t.connect('writer', { seen: last - 3 });
      await t.sees(late, last);
      t.inOrder(late, last);
    },
  },
  {
    id: 'catchUp.whileWritten',
    sections: ['11.1', '12'],
    run: async (t) => {
      const c = await t.connect();
      const writes = t.writeMany(c, MANY);
      // The connection is opened while the batches come; a failure of either ends the check
      const connects = (async () => {
        await t.until(
          () => (c.batches.length >= MANY / 5 ? true : undefined),
          `the first of ${MANY} batches accepted`,
        );
        return t.connect();
      })();
      const [last, late] = await Promise.all([writes, connects]);
      if (late.start < last) await t.sees(late, last);
      t.inOrder(late, last);
    },
  },
  {
    id: 'catchUp.asked',
    sections: ['11.4'],
    run: async (t) => {
      const c = await t.connect();
      const { serial } = await t.write(c);
      const last = await t.writeMany(c, 2);
      // From here on only what answers is looked at
      c.start = serial;
      c.batches.length = 0;
      c.send({ type: 'catchUp', serial });
      await t.sees(c, last);
      // A batch of the server itself may have been on its way when the answer was asked for
      const answer = c.batches.filter((b) => !(b.serial > last));
      t.inOrder(c, last, answer);
    },
  },
  {
    id: 'catchUp.ahead',
    sections: ['12'],
    run: async (t) => {
      const c = await t.connect();
      const last = await t.writeMany(c, 3);
      const ahead = await t.connect('writer', { seen: last + AHEAD });
      const expected = 'a reset, before any batches';
      const m = await t.take(ahead, (x) => x.type === 'reset' || x.type === 'batches', expected);
      if (m.type !== 'reset') throw new CheckFailure(expected, wordsOf(m));
      const { snapshot } = m;
      if (snapshot !== null && !(isObject(snapshot) && isSerial(snapshot.serial))) {
        throw new CheckFailure('a reset with a snapshot and its serial, or null', 'neither');
      }
      ahead.start = snapshot === null ? 0 : (snapshot.serial as number);
      const { serial } = await t.write(c);
      await t.sees(ahead, serial);
      t.inOrder(ahead, serial);
    },
  },
];
