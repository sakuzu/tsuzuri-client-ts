// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The check of a sequencer: the example of a server passes it, and the same server with one thing
 * changed fails the check of that thing, for every check
 */

import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import type { Value } from '@sakuzu/tabane';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateClientWriterId, isServerWriter } from '../src/ids.js';
import { MessageSequencer } from '../src/message-sequencer.js';
import type { Schema } from '../src/schema.js';
import {
  type CheckResult,
  type CheckSequencerOptions,
  checkSequencer,
} from '../src/sequencer-check.js';
import { MemorySequencer } from '../src/testing.js';
import type { MessageSocket } from '../src/transport.js';
import type { Message } from '../src/wire.js';
import { type Alteration, alterSockets, END, withMembers } from './support/altered-sequencer.js';
import { type ExampleServer, optionsOf, startExampleServer } from './support/example-server.js';

// The server waits for the disk at every batch, and no test here crashes a machine: without this, the
// tests that run at the same time wait for the disk, too
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  fsyncSync: () => {},
}));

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

/** The server learns of the end of a WebSocket just after its client */
const allGone = () => expect.poll(() => server.connections(), { timeout: 500 }).toBe(0);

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

const ACCEPTED = /^accepted of batch/;

/** The batches of a message, with what a function makes of them */
const withBatches = (
  m: Message,
  change: (batches: readonly Message[]) => readonly Message[],
): Message | null => {
  const batches = change(m.batches as unknown as readonly Message[]);
  return batches.length > 0 ? withMembers(m, { batches: batches as unknown as Value }) : null;
};

/** Every batch refused is told as accepted */
const refusedAsAccepted = (expected: RegExp): Fault => ({
  alter: () => ({
    toReplica: (m) => {
      const { writer, batchNumber } = m;
      return m.type === 'refused' ? { type: 'accepted', writer, batchNumber, serial: 9999 } : m;
    },
  }),
  expected,
  actual: ACCEPTED,
});

/** A batch that is right is told as refused */
const acceptedAsRefused = (picks: (batch: Message, hello: Message) => boolean): Fault => ({
  alter: () => {
    let hello: Message;
    let picked: Message | null = null;
    return {
      toSequencer: (m) => {
        if (m.type === 'hello') hello = m;
        if (m.type === 'batch' && picks(m, hello)) picked = m;
        return m;
      },
      toReplica: (m) => {
        const { writer, batchNumber } = m;
        if (m.type !== 'accepted') return m;
        if (writer !== picked?.writer || batchNumber !== picked?.batchNumber) return m;
        return { type: 'refused', writer, batchNumber, retryable: false, reason: 'invalid' };
      },
    };
  },
  expected: ACCEPTED,
  actual: /^refused .*invalid/,
});

/** A batch sent again is accepted with another serial */
const acceptedAnew = (): Fault => {
  const sent = new Set<string>();
  const again = new Set<string>();
  const nameOf = (m: Message) => `${m.writer}/${m.batchNumber}`;
  return {
    alter: () => ({
      toSequencer: (m) => {
        if (m.type !== 'batch') return m;
        if (sent.has(nameOf(m))) again.add(nameOf(m));
        sent.add(nameOf(m));
        return m;
      },
      toReplica: (m) =>
        m.type === 'accepted' && again.has(nameOf(m))
          ? withMembers(m, { serial: (m.serial as number) + 1 })
          : m,
    }),
    expected: /^accepted of batch 1 with serial 1/,
    actual: /^accepted of batch 1 with serial 2$/,
  };
};

/** A writer the sequencer has to refuse is given to it as another one, and back */
const renamesWriter = (isWrong: (writer: unknown, hello: Message) => boolean): Fault => ({
  alter: () => {
    let hello: Message;
    let wrong: Value | undefined;
    const right = generateClientWriterId();
    return {
      toSequencer: (m) => {
        if (m.type === 'hello') {
          hello = m;
          const rename = (w: Value) => (isWrong(w, m) ? right : w);
          const adopt = m.adopt as readonly Value[] | undefined;
          return withMembers(m, {
            writer: rename(m.writer),
            adopt: adopt ? adopt.map(rename) : [right],
          });
        }
        if (m.type !== 'batch' || !isWrong(m.writer, hello)) return m;
        wrong = m.writer;
        return withMembers(m, { writer: right });
      },
      toReplica: (m) => (m.writer === right && wrong ? withMembers(m, { writer: wrong }) : m),
    };
  },
  expected: /^refused of batch 1/,
  actual: ACCEPTED,
});

/** A writer of another user is given to the sequencer as a new one */
const newWriterForOther = (): Fault => {
  const writers = new Set<Value>();
  return {
    alter: () => ({
      toSequencer: (m) => {
        if (m.type !== 'hello') return m;
        if (writers.has(m.writer)) return withMembers(m, { writer: generateClientWriterId() });
        writers.add(m.writer);
        return m;
      },
    }),
    expected: /^closing \(writerInUse, retryable: true\)/,
    actual: /^welcome$/,
  };
};

const PRESENCE = [
  'presence.passed',
  'presence.members',
  'presence.joined',
  'presence.follows',
  'presence.left',
  'presence.readOnlyDrags',
  'presence.limit',
];

/** One thing changed of the presences that come to a replica */
const presences = (
  change: (m: Message) => Message | null,
  expected: RegExp,
  actual: RegExp,
): Fault => ({
  alter: () => ({ toReplica: (m) => (m.type === 'presence' ? change(m) : m) }),
  expected,
  actual,
});

/** The members of the drags that are null are left out */
const withoutNulls = (m: Message) => {
  const drags = Object.entries(m.drags as Readonly<Record<string, Value>>);
  return withMembers(m, { drags: Object.fromEntries(drags.filter(([, v]) => v !== null)) });
};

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
  'batch.serials': {
    alter: () => {
      let held: Message | null = null;
      let done = false;
      return {
        toReplica: (m) => {
          if (m.type !== 'batches' || done) return m;
          if (!held) {
            held = m;
            return null;
          }
          done = true;
          const [a] = held.batches as unknown as [Message];
          const [b, ...rest] = m.batches as unknown as [Message, ...Message[]];
          const swapped = [
            withMembers(b, { serial: a.serial }),
            withMembers(a, { serial: b.serial }),
          ];
          return withMembers(m, { batches: [...swapped, ...rest] as unknown as Value });
        },
      };
    },
    expected: /the same batch with the serial/,
    actual: /^batch \d+ of/,
  },
  'batch.handedOn': {
    alter: () => ({
      toReplica: (m) =>
        m.type === 'batches'
          ? withBatches(m, (all) => all.map((b) => withMembers(b, { purpose: 'undo' })))
          : m,
    }),
    expected: /the digest/,
    actual: /^[0-9a-f]{64}$/,
  },
  'batch.sentAgain': acceptedAnew(),
  'batch.sentAgainAfterReconnect': acceptedAnew(),
  'batch.collision': refusedAsAccepted(/refused of batch 1 \(collision/),
  'batch.numberGap': acceptedAsRefused((b) => b.batchNumber === 3),
  'batch.unverifiable': refusedAsAccepted(/refused of batch 2 \(unverifiable/),
  'batch.unnamedWriter': renamesWriter((w, hello) => w !== hello.writer),
  'batch.serverWriter': renamesWriter((w) => isServerWriter(w as string)),
  'batch.form': refusedAsAccepted(/refused of batch 0/),
  'batch.depth': refusedAsAccepted(/refused of batch 1 \(invalid/),
  'batch.limit': {
    alter: () => ({
      toReplica: (m) => (m.type === 'refused' ? withMembers(m, { limitValue: undefined }) : m),
    }),
    expected: /limitValue/,
    actual: /missing/,
  },
  'batch.readOnly': refusedAsAccepted(/refused of batch 1 \(readOnly/),
  'batch.durable': {
    alter: () => ({ toReplica: (m) => (m.type === 'batches' ? null : m) }),
    expected: /the batch with the serial 1, after the restart/,
    actual: /nothing of it in 1 s/,
  },
  'writer.takenOver': {
    alter: () => {
      let ends = true;
      return {
        toReplica: (m) => {
          if (m.type !== 'closing') return m;
          ends = false;
          return null;
        },
        passEnd: () => ends,
      };
    },
    expected: /closing \(writerInUse, retryable: true\)/,
    actual: /nothing of it/,
  },
  'writer.adopt': acceptedAsRefused((b, hello) => b.writer !== hello.writer),
  'writer.previousWriters': acceptedAsRefused((b) => b.previousWriters !== undefined),
  'writer.otherUserConnected': newWriterForOther(),
  'writer.otherUserOwned': newWriterForOther(),
  'writer.otherUserAdopted': refusedAsAccepted(/refused of batch 2 \(writerInUse/),
  'writer.otherUserPrevious': refusedAsAccepted(/refused of batch 1 \(invalid/),
  'catchUp.seen': {
    alter: () => ({
      toReplica: (m) =>
        m.type === 'batches' ? withBatches(m, (all) => all.slice(all.length > 1 ? 1 : 0)) : m,
    }),
    expected: /^the serial 3 next/,
    actual: /^the serial 4/,
  },
  'catchUp.whileWritten': {
    alter: () => {
      let done = false;
      return {
        toReplica: (m) => {
          if (m.type !== 'batches' || done) return m;
          done = true;
          return [m, withBatches(m, (all) => all.slice(-1)) as Message];
        },
      };
    },
    expected: /^the serial \d+ next/,
    actual: /^the serial \d+/,
  },
  'catchUp.asked': {
    alter: () => ({
      toReplica: (m) => (m.type === 'batches' ? withBatches(m, (all) => all.slice(1)) : m),
    }),
    expected: /^the serial 2 next/,
    actual: /^the serial 3/,
  },
  'catchUp.ahead': {
    alter: () => ({ toReplica: (m) => (m.type === 'reset' ? null : m) }),
    expected: /a reset/,
    actual: /^batches$/,
  },
  'presence.passed': presences((m) => withMembers(m, { user: undefined }), /`user`/, /no such/),
  'presence.members': presences(withoutNulls, /b taken away/, /a, b, c shown/),
  'presence.joined': presences((m) => (m.whole ? null : m), /`whole`/, /nothing/),
  'presence.follows': presences(
    (m) => withMembers(m, { serial: undefined }),
    /the serial 1/,
    /no serial/,
  ),
  'presence.left': presences((m) => (m.whole ? null : m), /`whole` with no member/, /nothing/),
  // The sequencer in memory passes them on: the relay that makes it right is left out
  'presence.readOnlyDrags': { alter: () => ({}), expected: /no drags/, actual: /its drags came/ },
  'presence.limit': presences(withoutNulls, /taken away/, /still shown/),
};

describe('the example of a server', () => {
  it('passes every check that applies to it', { timeout: 60_000 }, async () => {
    const start = Date.now();
    const report = await checkSequencer(optionsOf(server));
    expect(failuresOf(report.results)).toEqual([]);
    const notChecked = report.results.filter((r) => r.status === 'notChecked');
    expect(notChecked.map((r) => r.id)).toEqual(PRESENCE);
    expect(notChecked.every((r) => r.cause === 'notApplicable')).toBe(true);
    expect(report.protocol).toBe('1.1.0');
    expect(report.capabilities).toEqual(['textMerge']);
    expect(Date.now() - start).toBeLessThan(30_000);
  });
});

/** The options of a check of a sequencer in memory, which has presence */
function withPresence(alter: () => Alteration = () => ({})): CheckSequencerOptions {
  const schema: Schema = {
    ...SCHEMA,
    kinds: { note: { parents: ['$root'], fields: {} } },
  };
  let sequencer: MessageSequencer;
  const open = (url: string) => {
    // It has one permission for all: that of the connection that opens next
    sequencer.readOnly = url === 'reader';
    return sequencer.socketOf(url)(url, []);
  };
  return {
    ...optionsOf(server),
    createDocument: () => {
      sequencer = new MessageSequencer(new MemorySequencer({ schema }));
      sequencer.presenceBytes = 1000;
      return randomUUID();
    },
    getAccess: (_, user) => (user === 'badCredential' ? null : { url: user, credential: user }),
    createSocket: alterSockets(open, alter),
    timeoutMs: 1000,
  };
}

/** The drags of a reader are left out, as the sequencer in memory does not */
const dropsDragsOfReaders = (): Alteration => {
  let readOnly = false;
  return {
    toSequencer: (m) => (readOnly && m.type === 'presence' ? withMembers(m, { drags: {} }) : m),
    toReplica: (m) => {
      if (m.type === 'welcome') readOnly = m.readOnly === true;
      return m;
    },
  };
};

describe('a sequencer with presence', () => {
  it('passes the checks of presence', async () => {
    const { results } = await checkSequencer({
      ...withPresence(dropsDragsOfReaders),
      only: PRESENCE,
    });
    expect(failuresOf(results)).toEqual([]);
    expect(idsOf(results, 'passed')).toEqual(['hello.welcome', ...PRESENCE]);
  });

  it('may tell of a writer that shows nothing when a replica connects', async () => {
    const alter = (): Alteration => {
      const writers: Value[] = [];
      return {
        toReplica: (m) => {
          if (m.type !== 'welcome') return m;
          const empty = writersSeen.map((writer) => ({
            type: 'presence',
            writer,
            user: { id: 'x' },
            state: {},
            drags: {},
            whole: true,
            serial: 0,
          }));
          writersSeen.push(...writers);
          return [m, ...empty];
        },
        toSequencer: (m) => {
          if (m.type === 'hello') writers.push(m.writer);
          return m;
        },
      };
    };
    const writersSeen: Value[] = [];
    const { results } = await checkSequencer({ ...withPresence(alter), only: ['presence.left'] });
    expect(failuresOf(results)).toEqual([]);
    expect(idsOf(results, 'passed')).toContain('presence.left');
  });

  it('may hide the state of a reader', async () => {
    const hides = (): Alteration => {
      const { toSequencer, toReplica } = dropsDragsOfReaders();
      return {
        toSequencer,
        toReplica: (m) => (m.type === 'presence' ? null : (toReplica?.(m) ?? m)),
      };
    };
    const { results } = await checkSequencer({
      ...withPresence(hides),
      only: ['presence.readOnlyDrags'],
    });
    expect(results.find((r) => r.id === 'presence.readOnlyDrags')).toMatchObject({
      status: 'notChecked',
      cause: 'inconclusive',
    });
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
        ...(PRESENCE.includes(id)
          ? withPresence(fault.alter)
          : { ...optionsOf(server), createSocket: alterSockets(webSocket, fault.alter) }),
        only: [id],
        timeoutMs: 1000,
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

describe('a sequencer that keeps no user of a writer', () => {
  it('fails, though it closes a hello while the other user is connected', async () => {
    /** How long after a connection ended the sequencer learns of it (ms) */
    const delay = 100;
    const ends = new Map<Value, number>();
    const alter = (): Alteration => {
      let writer: Value = null;
      const isGone = (w: Value) => Date.now() - (ends.get(w) ?? Number.POSITIVE_INFINITY) > delay;
      return {
        toSequencer: (m) => {
          if (m.type !== 'hello') return m;
          const [adopted] = (m.adopt ?? []) as readonly Value[];
          // Closed as the hello of a writer in use
          if (adopted && !isGone(adopted)) {
            return withMembers(m, { writer: adopted, adopt: undefined });
          }
          if (isGone(m.writer)) return withMembers(m, { writer: generateClientWriterId() });
          writer = m.writer;
          return m;
        },
        passEnd: () => {
          if (writer !== null && !ends.has(writer)) ends.set(writer, Date.now());
          return true;
        },
      };
    };
    const { results } = await checkSequencer({
      ...optionsOf(server),
      only: ['writer.otherUserOwned'],
      createSocket: alterSockets(webSocket, alter),
    });
    expect(results.find((r) => r.id === 'writer.otherUserOwned')).toMatchObject({
      status: 'failed',
      actual: 'welcome',
    });
  });
});

describe('what comes in place of an answer', () => {
  const resultOf = async (id: string, options: Partial<CheckSequencerOptions>) => {
    const { results } = await checkSequencer({
      ...optionsOf(server),
      only: [id],
      timeoutMs: 1000,
      ...options,
    });
    return results.find((r) => r.id === id);
  };
  const altered = (alter: () => Alteration) => ({ createSocket: alterSockets(webSocket, alter) });

  it('takes a credential refused before the WebSocket opens', async () => {
    const { getAccess } = optionsOf(server);
    // Nothing listens there: the same to a client as a server that refuses the WebSocket
    const closed: CheckSequencerOptions['getAccess'] = (d, user) =>
      user === 'badCredential' ? { url: 'ws://127.0.0.1:1', credential: '' } : getAccess(d, user);
    expect(await resultOf('hello.credential', { getAccess: closed })).toMatchObject({
      status: 'passed',
    });
  });

  it('fails a WebSocket that is never answered', async () => {
    const silent = createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const { port } = silent.address() as AddressInfo;
    const { getAccess } = optionsOf(server);
    const hangs: CheckSequencerOptions['getAccess'] = (d, user) =>
      user === 'badCredential'
        ? { url: `ws://127.0.0.1:${port}`, credential: '' }
        : getAccess(d, user);
    expect(await resultOf('hello.credential', { getAccess: hangs })).toMatchObject({
      status: 'failed',
      actual: expect.stringContaining('no answer'),
    });
    silent.close();
  });

  it('fails a later connection that does not open', async () => {
    let connections = 0;
    const { getAccess } = optionsOf(server);
    const once: CheckSequencerOptions['getAccess'] = (d, user) =>
      ++connections > 1 ? { url: 'ws://127.0.0.1:1', credential: '' } : getAccess(d, user);
    expect(await resultOf('hello.minorVersion', { getAccess: once })).toMatchObject({
      status: 'failed',
      actual: expect.stringContaining('did not open'),
    });
  });

  it('checks nothing with a sequencer that takes no connection now', async () => {
    const { results } = await checkSequencer({
      ...optionsOf(server),
      ...altered(() => ({
        toReplica: (m) =>
          m.type === 'welcome' ? { type: 'closing', reason: 'full', retryable: true } : m,
      })),
    });
    expect(results.every((r) => r.status === 'notChecked' && r.cause === 'unavailable')).toBe(true);
  });

  it('fails a frame that is no message', async () => {
    const frame = new Uint8Array([0xff]);
    const result = await resultOf(
      'batch.numberGap',
      altered(() => ({ frameToReplica: (m) => (m.type === 'accepted' ? frame : null) })),
    );
    expect(result).toMatchObject({
      status: 'failed',
      actual: expect.stringContaining('no message'),
    });
  });

  /** A sequencer that keeps the batches after a serial only (null: it tells no snapshot) */
  const resets = (serial: number | null) =>
    altered(() => ({
      toReplica: (m) => {
        if (m.type !== 'batches') return m;
        const left = withBatches(m, (all) =>
          all.filter((b) => (b.serial as number) > (serial ?? 0)),
        );
        const snapshot = serial === null ? null : { name: 's', serial, summaryDigest: 'd' };
        return left ? [{ type: 'reset', snapshot }, left] : { type: 'reset', snapshot };
      },
    }));

  it('goes on after a snapshot that is after the serial asked for', async () => {
    expect(await resultOf('catchUp.seen', resets(4))).toMatchObject({ status: 'passed' });
  });

  it('cannot tell of batches a snapshot holds', async () => {
    expect(await resultOf('catchUp.seen', resets(5))).toMatchObject({
      status: 'notChecked',
      cause: 'inconclusive',
    });
  });

  for (const serial of [null, 1, 2]) {
    it(`fails a reset to ${serial === null ? 'no snapshot' : `the serial ${serial}`}`, async () => {
      expect(await resultOf('catchUp.seen', resets(serial))).toMatchObject({
        status: 'failed',
        actual: expect.stringMatching(/^reset/),
      });
    });
  }
});

describe('a sequencer that is right in another way', () => {
  const resultOf = async (id: string, alter: () => Alteration) => {
    const { results } = await checkSequencer({
      ...optionsOf(server),
      only: [id],
      timeoutMs: 1000,
      createSocket: alterSockets(webSocket, alter),
    });
    return results.find((r) => r.id === id);
  };
  const passed = { status: 'passed' };
  const inconclusive = { status: 'notChecked', cause: 'inconclusive' };

  it('may look at the number of a batch before its form', async () => {
    const alter = (): Alteration => {
      let highest = 0;
      return {
        toReplica: (m) => {
          const number = m.batchNumber as number;
          if (m.type === 'accepted') highest = Math.max(highest, number);
          return m.type === 'refused' && number <= highest
            ? withMembers(m, { reason: 'unverifiable' })
            : m;
        },
      };
    };
    expect(await resultOf('batch.form', alter)).toMatchObject(passed);
  });

  it('may refuse a batch over a limit not for good', async () => {
    const alter = (): Alteration => ({
      toReplica: (m) => (m.type === 'refused' ? withMembers(m, { retryable: true }) : m),
    });
    expect(await resultOf('batch.limit', alter)).toMatchObject(passed);
  });

  it('may no longer hold a batch to compare', async () => {
    const alter = (): Alteration => {
      const sent = new Set<Value>();
      let again = false;
      return {
        toSequencer: (m) => {
          if (m.type === 'batch') {
            again = sent.has(m.batchNumber);
            sent.add(m.batchNumber);
          }
          return m;
        },
        toReplica: (m) => {
          const { writer, batchNumber } = m;
          if (!again || (m.type !== 'accepted' && m.type !== 'refused')) return m;
          const reason = 'unverifiable';
          return { type: 'refused', writer, batchNumber, retryable: false, reason };
        },
      };
    };
    expect(await resultOf('batch.sentAgain', alter)).toMatchObject(inconclusive);
    expect(await resultOf('batch.collision', alter)).toMatchObject(inconclusive);
  });

  it('may refuse what is too large for another reason', async () => {
    const alter = (): Alteration => ({
      toReplica: (m) => (m.type === 'refused' ? withMembers(m, { reason: 'rules' }) : m),
    });
    expect(await resultOf('batch.limit', alter)).toMatchObject(inconclusive);
  });

  it('may send a snapshot in place of the first batch', async () => {
    const alter = (): Alteration => ({
      toReplica: (m) => {
        if (m.type !== 'batches') return m;
        const left = withBatches(m, (all) => all.filter((b) => b.serial !== 1));
        const reset = {
          type: 'reset',
          snapshot: { name: 's', serial: 1, summaryDigest: 'd' },
        } as const;
        const [first] = m.batches as unknown as readonly Message[];
        if (first.serial !== 1) return m;
        return left ? [reset, left] : reset;
      },
    });
    for (const id of ['batch.durable', 'batch.sentAgain', 'batch.sentAgainAfterReconnect']) {
      expect(await resultOf(id, alter)).toMatchObject(inconclusive);
    }
  });

  it('may not refuse a batch its log holds as the writer is in use, not even once', async () => {
    const sent = new Set<string>();
    let refused = 0;
    const alter = (): Alteration => {
      let isAgain = false;
      return {
        toSequencer: (m) => {
          if (m.type !== 'batch') return m;
          const name = `${m.writer}/${m.batchNumber}`;
          isAgain = sent.has(name);
          sent.add(name);
          return m;
        },
        toReplica: (m) => {
          if (m.type !== 'accepted' || !isAgain || refused > 0) return m;
          refused++;
          const { writer, batchNumber } = m;
          return { type: 'refused', writer, batchNumber, retryable: false, reason: 'writerInUse' };
        },
      };
    };
    const result = await resultOf('batch.sentAgainAfterReconnect', alter);
    expect(refused).toBe(1);
    expect(result).toMatchObject({
      status: 'failed',
      actual: expect.stringMatching(/^refused .*writerInUse/),
    });
  });

  it('may send a batch of its own before it answers a catchUp', async () => {
    const alter = (): Alteration => {
      let last: Message;
      return {
        toReplica: (m) => {
          if (m.type !== 'batches') return m;
          [last] = (m.batches as unknown as readonly Message[]).slice(-1);
          const own = withMembers(last, { serial: 4, batchNumber: 9 });
          return [withMembers(m, { batches: [own] as unknown as Value }), m];
        },
      };
    };
    expect(await resultOf('catchUp.asked', alter)).toMatchObject(passed);
  });

  describe('and learns late of the end of a connection', () => {
    let late: ExampleServer;
    beforeAll(async () => {
      late = await startExampleServer(100);
    });
    afterAll(() => late.close());

    it('passes the checks of the writer ids', async () => {
      const { results } = await checkSequencer(optionsOf(late));
      expect(failuresOf(results)).toEqual([]);
      expect(results.filter((r) => r.status === 'notChecked').map((r) => r.id)).toEqual(PRESENCE);
    });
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
    'subprotocols that are none': () => ({
      getAccess: () => ({ url: server.url, protocols: ['not one ='], credential: 'token-of-ann' }),
    }),
    'a time no timer takes': () => ({ timeoutMs: Number.POSITIVE_INFINITY }),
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
      await allGone();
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
    const error = new Error('not today');
    const createDocument = () => Promise.reject(error);
    await expect(checkSequencer({ ...optionsOf(server), createDocument })).rejects.toBe(error);
    let sockets = 0;
    const createSocket = (url: string, protocols: readonly string[]) => {
      if (++sockets > 1) throw error;
      return webSocket(url, protocols);
    };
    await expect(checkSequencer({ ...optionsOf(server), createSocket })).rejects.toBe(error);
    await allGone();
  });
});
