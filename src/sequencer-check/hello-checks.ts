// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** The checks of `hello`, `welcome` and the reasons a connection is closed for */

import type { Value } from '@sakuzu/tabane';
import type { Message } from '../wire.js';
import { CheckFailure, type CheckRun, type HelloOptions, NotChecked } from './check-run.js';
import { isObject, isSerial } from './raw-connection.js';
import { wordsOf } from './report-values.js';
import type { Check } from './run.js';

/** What is wrong with a `welcome` (null: nothing) */
function wrongWelcome(m: Message): string | null {
  const { protocol, serial, snapshot, capabilities, limits, durable, readOnly } = m;
  if (typeof protocol !== 'string' || !protocol.startsWith('tsuzuri/1.')) {
    return 'no `protocol` that starts with tsuzuri/1.';
  }
  if (!isSerial(serial)) return 'no `serial`';
  if (snapshot !== null) {
    if (!isObject(snapshot)) return 'no `snapshot`, nor null';
    const { name, summaryDigest } = snapshot;
    if (typeof name !== 'string' || !isSerial(snapshot.serial) || summaryDigest === undefined) {
      return 'a `snapshot` without its name, serial or summaryDigest';
    }
  }
  if (!Array.isArray(capabilities) || !capabilities.every((c) => typeof c === 'string')) {
    return 'no list `capabilities`';
  }
  if (!isObject(limits)) return 'no `limits`';
  for (const name of ['batchBytes', 'recordBytes', 'records', 'presenceBytes']) {
    if (!isSerial(limits[name])) return `no \`${name}\` in its limits`;
  }
  if (typeof durable !== 'boolean') return 'no `durable`';
  return typeof readOnly === 'boolean' ? null : 'no `readOnly`';
}

/** A `hello` with one thing wrong is closed for a reason, while another connection is open */
async function closes(t: CheckRun, reason: string, o: HelloOptions): Promise<void> {
  const c = await t.openSurely('writer');
  t.hello(c, o);
  await t.closing(c, reason, false);
}

/** The schema of the options with another version */
function schemaOf(t: CheckRun, part: 'major' | 'minor'): Value {
  const { name, version } = t.session.options.schema;
  const [major = 1, minor = 0] = version.split('.').map(Number);
  const other = part === 'major' ? `${major + 1}.${minor}` : `${major}.${minor + 1}`;
  return { name, version: other };
}

export const HELLO_CHECKS: readonly Check[] = [
  {
    id: 'hello.welcome',
    sections: ['11.3'],
    run: async (t) => {
      const c = await t.openSurely('writer');
      t.hello(c);
      const expected = 'a welcome, before any batches';
      const first = await t.take(c, (m) => m.type === 'welcome' || m.type === 'batches', expected);
      if (first.type !== 'welcome') throw new CheckFailure(expected, wordsOf(first));
      const wrong = wrongWelcome(first);
      if (wrong !== null) throw new CheckFailure('a welcome with its members', wrong);
      c.handled.delete(first);
      await t.welcomed(c);
      const limits = first.limits as { batchBytes: number; presenceBytes: number };
      t.session.capabilities = first.capabilities as readonly string[];
      t.session.durable = first.durable as boolean;
      t.session.limits = limits;
    },
  },
  {
    id: 'hello.minorVersion',
    sections: ['11.3'],
    run: async (t) => {
      await t.connect('writer', { replace: { schema: schemaOf(t, 'minor') } });
    },
  },
  {
    id: 'hello.schema',
    sections: ['11.4'],
    run: async (t) => {
      await t.connect();
      const { name, version } = t.session.options.schema;
      await closes(t, 'schema', { replace: { schema: { name: `${name}.other`, version } } });
      await closes(t, 'schema', { replace: { schema: schemaOf(t, 'major') } });
    },
  },
  {
    id: 'hello.protocol',
    sections: ['11.4'],
    run: async (t) => {
      await t.connect();
      await closes(t, 'protocol', { replace: { protocol: 'tsuzuri/999.0' } });
    },
  },
  {
    id: 'hello.invalid',
    sections: ['11.4'],
    run: async (t) => {
      await t.connect();
      await closes(t, 'invalid', { replace: { writer: undefined } });
    },
  },
  {
    id: 'hello.credential',
    sections: ['11.4'],
    users: ['badCredential'],
    run: async (t) => {
      await t.connect();
      const c = await t.open('badCredential');
      // A sequencer may refuse the credential before the WebSocket opens
      if (c) {
        t.hello(c);
        await t.closing(c, 'credential', false);
      }
      // The server is there: it was the credential that was refused
      const again = await t.open('writer');
      if (!again) throw new NotChecked('unavailable', 'the sequencer took no connection any more');
      t.hello(again);
      await t.welcomed(again);
    },
  },
];
