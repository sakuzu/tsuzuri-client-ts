// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The check of a sequencer: the example of a server passes it, and the same server with one thing
 * changed fails the check of that thing, for every check
 */

import type { Value } from '@sakuzu/tabane';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type CheckResult,
  type CheckSequencerOptions,
  checkSequencer,
} from '../src/sequencer-check.js';
import type { MessageSocket } from '../src/transport.js';
import type { Message } from '../src/wire.js';
import { type Alteration, alterSockets, END, withMembers } from './support/altered-sequencer.js';
import { type ExampleServer, optionsOf, startExampleServer } from './support/example-server.js';

let server: ExampleServer;
beforeAll(async () => {
  server = await startExampleServer();
});
afterAll(() => server.close());

const webSocket = (url: string, protocols: readonly string[]) =>
  new WebSocket(url, [...protocols]) as MessageSocket;

const idsOf = (results: readonly CheckResult[], status: CheckResult['status']) =>
  results.filter((r) => r.status === status).map((r) => r.id);

/** The words of the failures, for the message of a test */
const failuresOf = (results: readonly CheckResult[]) =>
  results.flatMap((r) =>
    r.status === 'failed' ? [`${r.id}: expected ${r.expected}, came ${r.actual}`] : [],
  );

/** One thing changed, and what the failure of its check says */
interface Fault {
  /** What is changed, on each connection */
  readonly alter: () => Alteration;
  readonly expected: RegExp;
  readonly actual: RegExp;
}

/** A hello that is wrong is given to the sequencer as a right one */
const corrects = (
  wrong: (hello: Message) => boolean,
  members: Readonly<Record<string, Value>>,
  reason: string,
): Fault => ({
  alter: () => ({
    toSequencer: (m) => (m.type === 'hello' && wrong(m) ? withMembers(m, members) : m),
  }),
  expected: new RegExp(`closing \\(${reason}, retryable: false\\)`),
  actual: /^welcome$/,
});

const SCHEMA = { name: 'example.board', version: '1.0' };
const versionOf = (m: Message) => (m.schema as { version: string }).version;

const FAULTS: Readonly<Record<string, Fault>> = {
  'hello.welcome': {
    alter: () => ({
      toReplica: (m) => (m.type === 'welcome' ? withMembers(m, { limits: undefined }) : m),
    }),
    expected: /welcome with its members/,
    actual: /limits/,
  },
  'hello.minorVersion': {
    alter: () => {
      let refuses = false;
      return {
        toSequencer: (m) => {
          refuses = m.type === 'hello' && versionOf(m) !== SCHEMA.version;
          return m;
        },
        toReplica: (m) =>
          refuses && m.type === 'welcome'
            ? { type: 'closing', reason: 'schema', retryable: false }
            : m,
      };
    },
    expected: /a welcome/,
    actual: /closing \(schema/,
  },
  'hello.schema': corrects(
    (m) => (m.schema as { name: string }).name !== SCHEMA.name,
    { schema: SCHEMA },
    'schema',
  ),
  'hello.protocol': corrects(
    (m) => m.protocol !== 'tsuzuri/1.0',
    { protocol: 'tsuzuri/1.0' },
    'protocol',
  ),
  'hello.invalid': corrects((m) => m.writer === undefined, { writer: '1AAAAAAAAAAAA' }, 'invalid'),
  'hello.credential': corrects(
    (m) => m.credential === 'no-such-token',
    { credential: 'token-of-ann' },
    'credential',
  ),
  'message.unknownType': {
    alter: () => ({
      toSequencer: (m) =>
        ['hello', 'batch', 'catchUp', 'presence'].includes(m.type) ? m : { type: END },
    }),
    expected: /accepted of batch 1/,
    actual: /end of the connection/,
  },
  'message.unreadable': {
    alter: () => ({ passUnreadable: false }),
    expected: /end of the connection/,
    actual: /stayed open/,
  },
};

describe('the example of a server', () => {
  it('passes every check that applies to it', { timeout: 60_000 }, async () => {
    const start = Date.now();
    const report = await checkSequencer(optionsOf(server));
    expect(failuresOf(report.results)).toEqual([]);
    expect(idsOf(report.results, 'notChecked')).toEqual([]);
    expect(report.protocol).toBe('1.0.0');
    expect(report.capabilities).toEqual(['textMerge']);
    expect(Date.now() - start).toBeLessThan(30_000);
  });
});

describe('a sequencer with one fault', () => {
  it('is there for every check', async () => {
    const { results } = await checkSequencer({ ...optionsOf(server), only: [] });
    expect(results.map((r) => r.id)).toEqual(Object.keys(FAULTS));
  });

  for (const [id, fault] of Object.entries(FAULTS)) {
    it(`fails ${id}`, async () => {
      const { results } = await checkSequencer({
        ...optionsOf(server),
        only: [id],
        timeoutMs: 1000,
        createSocket: alterSockets(webSocket, fault.alter),
      });
      const result = results.find((r) => r.id === id);
      expect(result).toMatchObject({
        status: 'failed',
        expected: expect.stringMatching(fault.expected),
        actual: expect.stringMatching(fault.actual),
      });
      if (id !== 'hello.welcome') expect(idsOf(results, 'passed')).toContain('hello.welcome');
    });
  }
});

describe('what a check tells', () => {
  it('hides the credential, the subprotocols and the query of the address', async () => {
    const options: CheckSequencerOptions = {
      ...optionsOf(server),
      getAccess: () => ({
        url: `${server.url}?ticket=secret-ticket`,
        protocols: ['secret-protocol'],
        credential: 'token-of-ann',
      }),
      createSocket: alterSockets(webSocket, FAULTS['hello.welcome'].alter),
    };
    const report = await checkSequencer(options);
    const text = JSON.stringify(report);
    expect(text).toContain('(hidden)');
    expect(text).not.toMatch(/secret|token-of/);
    expect(report.results.slice(1).every((r) => 'cause' in r && r.cause === 'welcomeFailed')).toBe(
      true,
    );
  });

  it('tells a sequencer that is busy as unavailable, not as failed', async () => {
    const { results } = await checkSequencer({
      ...optionsOf(server),
      only: ['message.unknownType'],
      createSocket: alterSockets(webSocket, () => ({
        toReplica: (m) =>
          m.type === 'accepted'
            ? {
                type: 'refused',
                writer: m.writer,
                batchNumber: m.batchNumber,
                retryable: true,
                reason: 'busy',
              }
            : m,
      })),
    });
    expect(results.find((r) => r.id === 'message.unknownType')).toMatchObject({
      status: 'notChecked',
      cause: 'unavailable',
      reason: expect.stringContaining('busy'),
    });
  });

  it('tells what the options do not hold', async () => {
    const options = optionsOf(server);
    const { results } = await checkSequencer({
      ...options,
      only: ['hello.credential'],
      getAccess: (d, user) => (user === 'badCredential' ? null : options.getAccess(d, user)),
    });
    expect(results.find((r) => r.id === 'hello.credential')).toMatchObject({
      status: 'notChecked',
      cause: 'notConfigured',
    });
    expect(results.find((r) => r.id === 'hello.schema')).toMatchObject({ cause: 'notSelected' });
  });
});

describe('options that cannot be used', () => {
  const wrong: Record<string, () => Partial<CheckSequencerOptions>> = {
    'no writer': () => ({ getAccess: () => null }),
    'an id of no check': () => ({ only: ['hello.other'] }),
    'an address where nothing listens': () => ({
      getAccess: () => ({ url: 'ws://127.0.0.1:1', credential: 'token-of-ann' }),
    }),
    'an address that is none': () => ({
      getAccess: () => ({ url: 'not an address', credential: 'token-of-ann' }),
    }),
    'a writer who may only read': () => ({
      getAccess: () => ({ url: server.url, credential: 'token-of-cat' }),
    }),
    'users not verified': () => ({
      only: ['message.unknownType'],
      createSocket: alterSockets(webSocket, () => ({
        toReplica: (m) =>
          m.type === 'accepted'
            ? [m, { type: 'batches', batches: [{ ...LAST_BATCH.value, serial: 1 }] }]
            : m,
        toSequencer: (m) => {
          const { type: _, ...batch } = m;
          if (m.type === 'batch') {
            LAST_BATCH.value = { ...batch, user: { id: 'ann', verified: false } };
          }
          return m;
        },
      })),
    }),
  };
  const LAST_BATCH: { value: Record<string, Value> } = { value: {} };

  for (const [name, options] of Object.entries(wrong)) {
    it(`throws for ${name}, and leaves no connection`, async () => {
      await expect(
        checkSequencer({ ...optionsOf(server), timeoutMs: 1000, ...options() }),
      ).rejects.toMatchObject({ name: 'TsuzuriError', code: 'invalidInput' });
      await expect.poll(() => server.connections()).toBe(0);
    });
  }

  it('throws for a document in use, and writes nothing to it', async () => {
    const options = optionsOf(server);
    const document = '00000000-0000-4000-8000-000000000001';
    const createDocument = () => document;
    const only = ['message.unknownType'];
    await checkSequencer({ ...options, createDocument, only });
    await expect(checkSequencer({ ...options, createDocument, only })).rejects.toMatchObject({
      code: 'invalidInput',
      message: expect.stringContaining(document),
    });
    const { results } = await checkSequencer({
      ...options,
      createDocument,
      only,
      canUseExistingDocument: true,
    });
    expect(failuresOf(results)).toEqual([]);
    expect(idsOf(results, 'passed')).toContain('message.unknownType');
  });

  it('gives what a function of the options throws as it is', async () => {
    const error = new Error('no document today');
    const createDocument = () => Promise.reject(error);
    await expect(checkSequencer({ ...optionsOf(server), createDocument })).rejects.toBe(error);
  });
});
