// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** Runs the checks one after the other, and makes the report */

import { DEFAULT_TIMEOUT_MS } from '../time-limit.js';
import { BATCH_CHECKS } from './batch-checks.js';
import { CATCH_UP_CHECKS } from './catch-up-checks.js';
import { CheckFailure, CheckRun, NotChecked, type Session } from './check-run.js';
import { HELLO_CHECKS } from './hello-checks.js';
import { MESSAGE_CHECKS } from './message-checks.js';
import { PRESENCE_CHECKS } from './presence-checks.js';
import { cutExchange, invalidOptions } from './report-values.js';
import type {
  CheckOfReport,
  CheckResult,
  CheckSequencerOptions,
  CheckUser,
  NotCheckedCause,
  SequencerReport,
} from './types.js';
import { WRITER_CHECKS } from './writer-checks.js';

/** The version of the document of the protocol the checks are of */
const PROTOCOL_VERSION = '1.1.0';

/** The check whose `welcome` the others go by */
const WELCOME = 'hello.welcome';

/** The check that ends the connections of every document: it runs last */
const RESTARTS = 'batch.durable';

const NOT_COVERED: readonly string[] = [
  'snapshots',
  'blocks',
  'versions',
  'writes of the server',
  'notices',
  'the check of the small records (rules)',
  'changes of the permission while connected',
  'maintenance',
  'the order after a refusal not for good (outOfOrder)',
  'batches before the welcome',
  'members under a number the protocol does not name',
  'batches sent again on a connection that may not write',
  'extensions',
];

/** The most bytes of a batch or a presence a check sends */
const MOST_BYTES = 32 * 2 ** 20;

/** The longest time a timer takes */
const LONGEST_TIMEOUT_MS = 2 ** 31 - 1;

/** What a check needs, but for the users: of the options (`restart`), or of the `welcome` */
type Need = 'restart' | 'durable' | 'batchBytes' | 'presence' | 'presenceBytes';

/** A check */
export interface Check extends CheckOfReport {
  /** The users it needs besides `writer` */
  readonly users?: readonly CheckUser[];
  readonly needs?: readonly Need[];
  /** Throws a `CheckFailure` or a `NotChecked` unless it passes */
  readonly run: (t: CheckRun) => Promise<void>;
}

const CHECKS: readonly Check[] = [
  ...HELLO_CHECKS,
  ...MESSAGE_CHECKS,
  ...BATCH_CHECKS,
  ...WRITER_CHECKS,
  ...CATCH_UP_CHECKS,
  ...PRESENCE_CHECKS,
];

/** Why the options do not hold what a check needs (null when they do) */
async function missingOption(check: Check, t: CheckRun): Promise<string | null> {
  for (const user of check.users ?? []) {
    if ((await t.session.options.getAccess(t.document, user)) === null) return `no \`${user}\``;
  }
  if (check.needs?.includes('restart') && !t.session.options.restart) return 'no `restart`';
  return null;
}

/** Why the `welcome` tells that a check does not apply (null when it does) */
function notApplicable(check: Check, session: Session): string | null {
  const { capabilities, durable, limits } = session;
  for (const need of check.needs ?? []) {
    if (need === 'durable' && !durable) return 'the sequencer is not `durable`';
    if (need === 'presence' && !capabilities.includes('presence')) {
      return 'the sequencer has no capability `presence`';
    }
    if (need === 'batchBytes') {
      if (limits.batchBytes === 0) return 'the sequencer tells no `batchBytes`';
      if (limits.batchBytes > MOST_BYTES) return '`batchBytes` is over 32 MiB';
    }
    if (need === 'presenceBytes') {
      const { batchBytes, presenceBytes } = limits;
      if (presenceBytes === 0) return 'the sequencer tells no `presenceBytes`';
      if (presenceBytes > MOST_BYTES) return '`presenceBytes` is over 32 MiB';
      if (batchBytes > 0 && presenceBytes > batchBytes)
        return '`presenceBytes` is over `batchBytes`';
    }
  }
  return null;
}

async function runCheck(check: Check, session: Session): Promise<CheckResult> {
  const { id, sections } = check;
  const notChecked = (cause: NotCheckedCause, reason: string): CheckResult => ({
    id,
    sections,
    status: 'notChecked',
    cause,
    reason,
  });
  const document = await session.options.createDocument();
  const t = new CheckRun(session, document);
  try {
    const missing = await missingOption(check, t);
    if (missing !== null) return notChecked('notConfigured', missing);
    const other = notApplicable(check, session);
    if (other !== null) return notChecked('notApplicable', other);
    await check.run(t);
    t.finish();
    return { id, sections, status: 'passed' };
  } catch (error) {
    if (error instanceof NotChecked) return notChecked(error.cause, error.message);
    if (error instanceof CheckFailure) {
      const { expected, actual } = error;
      const exchange = t.exchange.map(cutExchange);
      return { id, sections, status: 'failed', expected, actual, exchange };
    }
    throw error;
  } finally {
    await t.end();
  }
}

/**
 * Checks that a sequencer that runs exchanges the messages of the protocol as its document says. It
 * connects by WebSockets, writes to the documents `createDocument` makes, and compares what comes
 * with the protocol. A check runs once: one that fails is not tried again
 *
 * @throws TsuzuriError (`invalidInput`) when the options cannot be used: `getAccess` gives no
 *   `writer`, or one who may not write or is not verified, a document holds batches already
 *   (`canUseExistingDocument`), `only` names no check, or the first connection does not open. What
 *   a function of the options throws is thrown as it is. Every connection is closed before
 */
export async function checkSequencer(options: CheckSequencerOptions): Promise<SequencerReport> {
  const { only, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  for (const id of only ?? []) {
    if (!CHECKS.some((c) => c.id === id)) throw invalidOptions(`no check has the id ${id}`);
  }
  if (!(timeoutMs > 0 && timeoutMs <= LONGEST_TIMEOUT_MS))
    throw invalidOptions(`not a time to wait: ${timeoutMs}`);
  const session: Session = {
    options,
    timeoutMs,
    documents: new Set(),
    opened: false,
    capabilities: [],
    durable: false,
    limits: { batchBytes: 0, presenceBytes: 0 },
  };
  const results = new Map<string, CheckResult>();
  let welcome: CheckResult | null = null;
  const order = [
    ...CHECKS.filter((c) => c.id !== RESTARTS),
    ...CHECKS.filter((c) => c.id === RESTARTS),
  ];
  for (const check of order) {
    const { id, sections } = check;
    const skip = (cause: NotCheckedCause, reason: string) =>
      results.set(id, { id, sections, status: 'notChecked', cause, reason });
    if (id !== WELCOME && only && !only.includes(id))
      skip('notSelected', '`only` does not name it');
    else if (welcome?.status === 'failed') skip('welcomeFailed', `${WELCOME} failed`);
    else if (welcome?.status === 'notChecked') skip('unavailable', welcome.reason);
    else {
      const result = await runCheck(check, session);
      results.set(id, result);
      if (id === WELCOME) welcome = result;
    }
  }
  return {
    protocol: PROTOCOL_VERSION,
    capabilities: session.capabilities,
    results: CHECKS.map((c) => results.get(c.id) as CheckResult),
    notCovered: NOT_COVERED,
  };
}
