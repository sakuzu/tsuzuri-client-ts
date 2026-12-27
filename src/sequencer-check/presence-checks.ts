// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The checks of presence. What is shown goes in `drags`, which a sequencer passes to everyone who
 * may write; it decides itself who sees a `state`
 */

import type { Value } from '@sakuzu/tabane';
import type { Message } from '../wire.js';
import { CheckFailure, type CheckRun, NotChecked } from './check-run.js';
import { isObject, isSerial, type RawConnection } from './raw-connection.js';
import type { Check } from './run.js';

const SECTIONS = ['16'] as const;
const CAPABILITIES = ['presence'] as const;

/** Connects a user who shows presence */
const connect = (t: CheckRun, user: 'writer' | 'otherWriter' | 'reader') =>
  t.connect(user, { capabilities: CAPABILITIES });

/** Shows values of a writer: null takes one away */
function show(
  c: RawConnection,
  drags: Readonly<Record<string, Value>>,
  more: Readonly<Record<string, Value>> = {},
): void {
  c.send({ type: 'presence', state: {}, drags, ...more });
}

const membersOf = (v: Value | undefined): Readonly<Record<string, Value>> => (isObject(v) ? v : {});

/** The presences of a writer a connection was sent */
const presencesOf = (c: RawConnection, writer: string): readonly Message[] =>
  c.received.filter((m) => m.type === 'presence' && m.writer === writer);

/** What a connection sees of a writer: the members left after every presence it was sent */
function shownOf(c: RawConnection, writer: string, part: 'drags' | 'state'): Map<string, Value> {
  const shown = new Map<string, Value>();
  for (const m of presencesOf(c, writer)) {
    if (m.whole === true) shown.clear();
    for (const [name, value] of Object.entries(membersOf(m[part]))) {
      if (value === null) shown.delete(name);
      else shown.set(name, value);
    }
  }
  return shown;
}

const wordsOfShown = (shown: ReadonlyMap<string, Value>) =>
  shown.size === 0 ? 'nothing shown' : `${[...shown.keys()].join(', ')} shown`;

/** Waits until a connection sees a value of a writer, and gives the presence that set it last */
function seen(
  t: CheckRun,
  c: RawConnection,
  writer: string,
  name: string,
  value: Value,
): Promise<Message> {
  return t.until(
    () => {
      if (shownOf(c, writer, 'drags').get(name) !== value) return undefined;
      return presencesOf(c, writer)
        .filter((m) => membersOf(m.drags)[name] === value)
        .at(-1);
    },
    `the presence of the writer, with ${name} in its drags`,
    () => wordsOfShown(shownOf(c, writer, 'drags')),
  );
}

export const PRESENCE_CHECKS: readonly Check[] = [
  {
    id: 'presence.passed',
    sections: SECTIONS,
    users: ['otherWriter'],
    needs: ['presence'],
    run: async (t) => {
      const c = await connect(t, 'writer');
      const other = await connect(t, 'otherWriter');
      show(c, { a: 1 });
      const { user } = await seen(t, other, c.writer, 'a', 1);
      if (!isObject(user) || typeof user.id !== 'string' || user.id === '') {
        throw new CheckFailure('a presence with `user`: {id}', 'no such `user`');
      }
    },
  },
  {
    id: 'presence.members',
    sections: SECTIONS,
    users: ['otherWriter'],
    needs: ['presence'],
    run: async (t) => {
      const c = await connect(t, 'writer');
      const other = await connect(t, 'otherWriter');
      show(c, { a: 1, b: 1, c: 1 });
      await seen(t, other, c.writer, 'c', 1);
      show(c, { a: 2, b: null });
      await t.until(
        () => {
          const shown = shownOf(other, c.writer, 'drags');
          return shown.get('a') === 2 && !shown.has('b') && shown.get('c') === 1 ? true : undefined;
        },
        'a changed, b taken away, c as before',
        () => wordsOfShown(shownOf(other, c.writer, 'drags')),
      );
    },
  },
  {
    id: 'presence.joined',
    sections: SECTIONS,
    users: ['otherWriter'],
    needs: ['presence'],
    run: async (t) => {
      const c = await connect(t, 'writer');
      const other = await connect(t, 'otherWriter');
      show(c, { a: 1 });
      await seen(t, other, c.writer, 'a', 1);
      const late = await connect(t, 'otherWriter');
      await t.until(
        () =>
          presencesOf(late, c.writer).find((m) => m.whole === true && membersOf(m.drags).a === 1),
        'the presence shown before, `whole`, to a connection that comes later',
      );
    },
  },
  {
    id: 'presence.follows',
    sections: SECTIONS,
    users: ['otherWriter'],
    needs: ['presence'],
    run: async (t) => {
      const c = await connect(t, 'writer');
      const other = await connect(t, 'otherWriter');
      const batch = t.batch(c);
      t.send(c, batch);
      show(c, { a: 1 }, { follows: { writer: batch.writer, batchNumber: batch.batchNumber } });
      const serial = await t.accepted(c, batch);
      const m = await seen(t, other, c.writer, 'a', 1);
      if (m.serial !== serial) {
        throw new CheckFailure(
          `a presence with the serial ${serial} of the batch it follows`,
          isSerial(m.serial) ? `the serial ${m.serial}` : 'no serial',
        );
      }
    },
  },
  {
    id: 'presence.left',
    sections: SECTIONS,
    users: ['otherWriter'],
    needs: ['presence'],
    run: async (t) => {
      const c = await connect(t, 'writer');
      const other = await connect(t, 'otherWriter');
      const { serial } = await t.write(c);
      show(c, { a: 1 });
      await seen(t, other, c.writer, 'a', 1);
      // An empty one may have come before, as the other connected
      const from = other.received.length;
      c.end();
      const isEmpty = (v: Value | undefined) => Object.keys(membersOf(v)).length === 0;
      const m = await t.until(
        () =>
          other.received
            .slice(from)
            .find(
              (x) =>
                x.type === 'presence' &&
                x.writer === c.writer &&
                x.whole === true &&
                isEmpty(x.state) &&
                isEmpty(x.drags),
            ),
        'a presence `whole` with no member, of the writer that left',
      );
      if (!isSerial(m.serial) || m.serial < serial) {
        throw new CheckFailure(
          `the serial ${serial} of its last batch, or a later one`,
          isSerial(m.serial) ? `the serial ${m.serial}` : 'no serial',
        );
      }
    },
  },
  {
    id: 'presence.readOnlyDrags',
    sections: SECTIONS,
    users: ['otherWriter', 'reader'],
    needs: ['presence'],
    run: async (t) => {
      const other = await connect(t, 'otherWriter');
      const reader = await connect(t, 'reader');
      show(reader, { a: 1 });
      reader.send({ type: 'presence', state: { mark: 1 }, drags: {} });
      const passes = () => presencesOf(other, reader.writer).some((m) => 'a' in membersOf(m.drags));
      try {
        await t.until(
          () => (shownOf(other, reader.writer, 'state').has('mark') || passes() ? true : undefined),
          'the state of the reader',
        );
      } catch (error) {
        // The sequencer decides who sees a state
        if (error instanceof CheckFailure && error.late) {
          throw new NotChecked('inconclusive', 'the sequencer does not show the state of a reader');
        }
        throw error;
      }
      if (passes()) {
        throw new CheckFailure('no drags of a connection that may not write', 'its drags came');
      }
    },
  },
  {
    id: 'presence.limit',
    sections: ['11.7', '16'],
    users: ['otherWriter'],
    needs: ['presence', 'presenceBytes'],
    run: async (t) => {
      const c = await connect(t, 'writer');
      const other = await connect(t, 'otherWriter');
      show(c, { a: 1 });
      await seen(t, other, c.writer, 'a', 1);
      show(c, { a: 'x'.repeat(t.session.limits.presenceBytes + 1) });
      await t.until(
        () => (shownOf(other, c.writer, 'drags').has('a') ? undefined : true),
        'a member over `presenceBytes` taken away',
        () => 'it is still shown',
      );
    },
  },
];
