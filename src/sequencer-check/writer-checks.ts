// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** The checks of whom a writer id belongs to, and of the one connection that writes as it */

import { generateClientWriterId } from '../ids.js';
import { CheckFailure, type CheckRun, NotChecked } from './check-run.js';
import type { RawConnection } from './raw-connection.js';
import { wordsOf } from './report-values.js';
import type { Check } from './run.js';

const SECTIONS = ['11.5'] as const;

/** A writer that another user wrote a batch as, on a connection that ended */
async function writerOfAnother(t: CheckRun): Promise<string> {
  const c = await t.connect('otherWriter');
  await t.write(c);
  c.end();
  return c.writer;
}

/** Connects with a writer of another user in `adopt`, once the sequencer knows that it left */
function adoptOfAnother(t: CheckRun, writer: string): Promise<RawConnection> {
  const expected = 'a welcome, with a writer of another user in `adopt`';
  return t.untilFree(async () => {
    const c = await t.openSurely('writer');
    t.hello(c, { adopt: [writer] });
    const m = await t.until(
      () => c.received.find((x) => x.type === 'welcome' || x.type === 'closing'),
      expected,
    );
    if (m.type === 'welcome') {
      await t.welcomed(c);
      return c;
    }
    c.end();
    if (m.reason === 'writerInUse') return undefined;
    if (m.retryable === true) throw new NotChecked('unavailable', `came ${wordsOf(m)}`);
    throw new CheckFailure(expected, wordsOf(m));
  }, expected);
}

export const WRITER_CHECKS: readonly Check[] = [
  {
    id: 'writer.takenOver',
    sections: SECTIONS,
    run: async (t) => {
      const other = await t.connect();
      const before = await t.connect();
      const { writer } = before;
      await t.write(before);
      // It is told before the new connection is welcomed, or after
      before.mayClose = true;
      before.mayEnd = true;
      const c = await t.connect('writer', { writer });
      await t.closing(before, 'writerInUse', true);
      const batch = t.batch(c, { batchNumber: 2 });
      await t.refused(c, batch, 'writerInUse');
      await t.goesOn([batch], await t.connect(), other);
    },
  },
  {
    id: 'writer.adopt',
    sections: SECTIONS,
    run: async (t) => {
      const other = await t.connect();
      const writer = generateClientWriterId();
      const c = await t.connect('writer', { adopt: [writer] });
      const { serial } = await t.write(c, { writer, batchNumber: 1 });
      const came = await t.sees(other, serial);
      if (came.writer !== writer) {
        throw new CheckFailure(`a batch of the writer ${writer}`, `one of ${came.writer}`);
      }
    },
  },
  {
    id: 'writer.previousWriters',
    sections: SECTIONS,
    run: async (t) => {
      const other = await t.connect();
      const before = await t.connect();
      await t.write(before);
      const c = await t.connect();
      const previousWriters = [before.writer];
      const { serial } = await t.write(c, { previousWriters });
      const came = (await t.sees(other, serial)).batch?.previousWriters;
      if (!Array.isArray(came) || came.length !== 1 || came[0] !== before.writer) {
        throw new CheckFailure(`previousWriters [${previousWriters}]`, `[${came ?? ''}]`);
      }
    },
  },
  {
    id: 'writer.otherUserConnected',
    sections: SECTIONS,
    users: ['otherWriter'],
    run: async (t) => {
      const holder = await t.connect('otherWriter');
      const c = await t.openSurely('writer');
      t.hello(c, { writer: holder.writer });
      await t.closing(c, 'writerInUse', true);
      await t.write(holder);
    },
  },
  {
    id: 'writer.otherUserOwned',
    sections: SECTIONS,
    users: ['otherWriter'],
    run: async (t) => {
      const writer = await writerOfAnother(t);
      // While the sequencer takes the other user for connected, it is that which closes the hello
      (await adoptOfAnother(t, writer)).end();
      const c = await t.openSurely('writer');
      t.hello(c, { writer });
      await t.closing(c, 'writerInUse', true);
    },
  },
  {
    id: 'writer.otherUserAdopted',
    sections: SECTIONS,
    users: ['otherWriter'],
    run: async (t) => {
      const other = await t.connect();
      const writer = await writerOfAnother(t);
      const c = await adoptOfAnother(t, writer);
      const batch = t.batch(c, { writer, batchNumber: 2 });
      await t.refused(c, batch, 'writerInUse');
      await t.goesOn([batch], c, other);
    },
  },
  {
    id: 'writer.otherUserPrevious',
    sections: SECTIONS,
    users: ['otherWriter'],
    run: async (t) => {
      const other = await t.connect();
      const writer = await writerOfAnother(t);
      const c = await t.connect();
      const batch = t.batch(c, { previousWriters: [writer] });
      await t.refused(c, batch, 'invalid');
      await t.goesOn([batch], c, other);
    },
  },
];
