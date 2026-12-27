// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * One check while it runs: its document, its connections, what they exchanged last, and the waits.
 *
 * Every wait looks at all the connections of the check: a `closing` or a `refused` nothing waited
 * for ends the check at once, as the sequencer could not serve it (`retryable`) or did what the
 * protocol does not say.
 */

import type { Value } from '@sakuzu/tabane';
import type { Batch, Operation } from '../batch.js';
import { generateClientWriterId, recordId } from '../ids.js';
import type { MessageSocket } from '../transport.js';
import { type Message, PROTOCOL } from '../wire.js';
import { digestOf, isObject, isSerial, type KnownBatch, RawConnection } from './raw-connection.js';
import { addressOf, invalidOptions, wordsOf } from './report-values.js';
import type {
  CheckAccess,
  CheckedExchange,
  CheckSequencerOptions,
  CheckUser,
  NotCheckedCause,
} from './types.js';

/** What the checks of one call share */
export interface Session {
  readonly options: CheckSequencerOptions;
  readonly timeoutMs: number;
  /** The documents a check used */
  readonly documents: Set<string>;
  /** Whether a connection opened yet */
  opened: boolean;
  /** What the first `welcome` told */
  capabilities: readonly string[];
  durable: boolean;
  limits: { readonly batchBytes: number; readonly presenceBytes: number };
}

/** The sequencer did not do what the protocol says */
export class CheckFailure extends Error {
  constructor(
    readonly expected: string,
    readonly actual: string,
    /** Whether it failed as nothing came in time */
    readonly late = false,
  ) {
    super(`expected ${expected}, came ${actual}`);
  }
}

/** It cannot be told whether the sequencer does what the protocol says */
export class NotChecked extends Error {
  constructor(
    override readonly cause: NotCheckedCause,
    reason: string,
  ) {
    super(reason);
  }
}

/** What a `hello` names, but for what is the same in all */
export interface HelloOptions {
  readonly writer?: string;
  readonly adopt?: readonly string[];
  readonly seen?: number;
  readonly capabilities?: readonly string[];
  /** Members put in the place of those of the hello (undefined: the member is left out) */
  readonly replace?: Readonly<Record<string, Value | undefined>>;
}

/** What a batch holds in place of the usual */
export interface BatchOptions {
  readonly writer?: string;
  readonly batchNumber?: number;
  readonly seen?: number;
  readonly purpose?: string;
  readonly previousWriters?: readonly string[];
  /** Operations after those that create the record of the batch, whose id is given */
  readonly more?: (id: string) => readonly Operation[];
}

/** The last exchanges a report shows */
const EXCHANGES = 20;

/** The batches that wait for their answers at once: a sequencer is not to be flooded */
const IN_FLIGHT = 20;

export class CheckRun {
  readonly #connections: RawConnection[] = [];
  readonly #waiters = new Set<() => void>();
  /** An error of the options that was found by what came */
  #wrongOptions: Error | null = null;
  /** The last things sent and received */
  readonly exchange: CheckedExchange[] = [];
  /** The serial of the document when the check first connected (null before) */
  #base: number | null = null;
  /** Whether the check is over: what still waits gives up */
  #over = false;

  constructor(
    readonly session: Session,
    readonly document: string,
  ) {}

  /** The serial of the document before the check */
  get base(): number {
    return this.#base ?? 0;
  }

  // === Waits ===

  /**
   * Waits until `look` gives something. A failure tells `expected`, and what `actual` gives or that
   * nothing came
   */
  async until<T>(
    look: () => T | undefined,
    expected: string,
    actual: () => string = () => 'nothing of it',
  ): Promise<T> {
    const { timeoutMs } = this.session;
    const end = Date.now() + timeoutMs;
    for (;;) {
      if (this.#wrongOptions) throw this.#wrongOptions;
      if (this.#over) throw new NotChecked('unavailable', 'the check is over');
      const found = look();
      if (found !== undefined) return found;
      this.#refuseUnexpected(expected);
      const left = end - Date.now();
      if (left <= 0) {
        throw new CheckFailure(expected, `${actual()} in ${timeoutMs / 1000} s`, true);
      }
      await this.#change(left);
    }
  }

  /** Waits for a message on a connection that was not waited for before */
  take(c: RawConnection, matches: (m: Message) => boolean, expected: string): Promise<Message> {
    return this.until(() => {
      const m = c.received.find((x) => !c.handled.has(x) && matches(x));
      if (m) c.handled.add(m);
      return m;
    }, expected);
  }

  /** Waits until something changes, or a time passes (ms) */
  #change(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#waiters.add(done);
    });
  }

  #wake(): void {
    for (const waiter of [...this.#waiters]) waiter();
  }

  /** Ends the check when something came on a connection that nothing waited for */
  #refuseUnexpected(expected: string): void {
    for (const c of this.#connections) {
      if (c.released) continue;
      for (const m of c.received) {
        if (c.handled.has(m) || (m.type === 'closing' && c.mayClose)) continue;
        if (m.type === 'closing' || m.type === 'refused') {
          if (m.retryable === true) throw new NotChecked('unavailable', `came ${wordsOf(m)}`);
          throw new CheckFailure(expected, wordsOf(m));
        }
        if (m.type === 'reset') {
          throw new CheckFailure(
            expected,
            `${wordsOf(m)} that is not after the serial ${c.start}, which was asked for`,
          );
        }
      }
      if (c.unreadable !== null) {
        throw new CheckFailure(expected, `a frame that is no message: ${c.unreadable}`);
      }
      if (c.closed && !c.mayEnd) {
        throw new CheckFailure(expected, `the end of the connection (${c.closed.code})`);
      }
    }
  }

  /** The check passed all it waited for: nothing unexpected may have come */
  finish(): void {
    if (this.#wrongOptions) throw this.#wrongOptions;
    this.#refuseUnexpected('nothing more');
  }

  /** Ends every connection, and waits until they ended (a server that is gone may never tell so) */
  async end(): Promise<void> {
    this.#over = true;
    for (const c of this.#connections) c.end();
    this.#wake();
    const end = Date.now() + this.session.timeoutMs;
    while (this.#connections.some((c) => c.state !== 'closed') && Date.now() < end) {
      await this.#change(end - Date.now());
    }
  }

  /** The connections end without a word from now on, as the server is stopped */
  releaseAll(): void {
    for (const c of this.#connections) c.released = true;
  }

  // === Connections ===

  /** Opens a WebSocket: null when the other side refused it, or nothing listens there */
  async open(user: CheckUser): Promise<RawConnection | null> {
    const { options, timeoutMs } = this.session;
    const access = await options.getAccess(this.document, user);
    if (!access) {
      if (user === 'writer') throw invalidOptions('`getAccess` gives no `writer`');
      throw new NotChecked('notConfigured', `no \`${user}\``);
    }
    if (this.#over) throw new NotChecked('unavailable', 'the check is over');
    const c = this.#createConnection(user, access);
    c.mayEnd = true;
    this.#connections.push(c);
    const end = Date.now() + timeoutMs;
    while (c.state === 'opening' && !this.#over && Date.now() < end) {
      await this.#change(end - Date.now());
    }
    if (c.state === 'open') {
      c.mayEnd = false;
      this.session.opened = true;
      return c;
    }
    const silent = c.state === 'opening';
    c.end();
    if (!this.session.opened) {
      throw invalidOptions(`no WebSocket opens at ${addressOf(access.url)} (${user})`);
    }
    if (!silent) return null;
    throw new CheckFailure(
      'the WebSocket opens, or is refused',
      `no answer to the WebSocket of \`${user}\` in ${timeoutMs / 1000} s`,
    );
  }

  #createConnection(user: CheckUser, access: CheckAccess): RawConnection {
    const createSocket =
      this.session.options.createSocket ??
      ((url: string, protocols: readonly string[]): MessageSocket => {
        try {
          return new WebSocket(url, [...protocols]) as MessageSocket;
        } catch {
          // Its words may hold the query of the address, or a subprotocol
          throw invalidOptions(
            `no WebSocket can be made for ${addressOf(url)} and its subprotocols (${user})`,
          );
        }
      });
    const index = this.#connections.length;
    const c = new RawConnection(index, user, access, createSocket, (e) => this.#exchanged(c, e));
    c.changed = () => this.#wake();
    return c;
  }

  #exchanged(c: RawConnection, e: CheckedExchange): void {
    this.exchange.push(e);
    if (this.exchange.length > EXCHANGES) this.exchange.shift();
    if (e.from === 'sequencer' && 'message' in e) {
      const m = c.received.at(-1) as Message;
      if (m.type === 'reset') this.#reset(c, m);
      if (m.type === 'batches') this.#lookAtUsers(c);
    }
    this.#wake();
  }

  /** A `reset` to a snapshot after the serial asked for is right: the batches go on after it */
  #reset(c: RawConnection, m: Message): void {
    const { snapshot } = m;
    if (!isObject(snapshot) || !isSerial(snapshot.serial) || snapshot.serial <= c.start) return;
    c.handled.add(m);
    c.start = snapshot.serial;
    c.batches.length = 0;
  }

  /** The users of the options are to be verified: the rules of the writer ids are of those */
  #lookAtUsers(c: RawConnection): void {
    for (const { batch, digest } of c.batches) {
      if (!isObject(batch?.user) || batch.user.verified !== false) continue;
      const own = this.#connections.some((x) =>
        [...x.sent.values()].some((b) => digestOf(b) === digest),
      );
      if (own) this.#wrongOptions = invalidOptions('the sequencer does not verify the users');
    }
  }

  /** Sends a `hello` on a connection */
  hello(c: RawConnection, o: HelloOptions = {}): void {
    c.writer = o.writer ?? generateClientWriterId();
    c.start = o.seen ?? this.base;
    const { name, version } = this.session.options.schema;
    const hello: Record<string, Value | undefined> = {
      type: 'hello',
      protocol: PROTOCOL,
      document: this.document,
      writer: c.writer,
      ...(o.adopt && { adopt: o.adopt }),
      seen: c.start,
      schema: { name, version },
      capabilities: o.capabilities ?? [],
      credential: c.access.credential,
      ...o.replace,
    };
    for (const k of Object.keys(hello)) if (hello[k] === undefined) delete hello[k];
    c.send(hello as Message);
  }

  /** Opens a WebSocket that is to open */
  async openSurely(user: CheckUser): Promise<RawConnection> {
    const c = await this.open(user);
    if (!c)
      throw new CheckFailure('the WebSocket opens', `the WebSocket of \`${user}\` did not open`);
    return c;
  }

  /** Connects a user, and waits for the `welcome` */
  async connect(user: CheckUser = 'writer', o: HelloOptions = {}): Promise<RawConnection> {
    const c = await this.openSurely(user);
    this.hello(c, o);
    await this.welcomed(c);
    return c;
  }

  /** Waits for the `welcome` of a connection, and keeps what the check goes by */
  async welcomed(c: RawConnection): Promise<Message> {
    const welcome = await this.take(c, (m) => m.type === 'welcome', 'a welcome');
    c.welcome = welcome;
    const { serial, readOnly } = welcome;
    if (!isSerial(serial)) {
      throw new CheckFailure(
        'a welcome with the serial of the document',
        `serial ${typeof serial}`,
      );
    }
    const { documents, options } = this.session;
    if (!documents.has(this.document)) {
      if (serial !== 0 && !options.canUseExistingDocument) {
        throw invalidOptions(
          `the document ${this.document} holds batches already (canUseExistingDocument)`,
        );
      }
      documents.add(this.document);
    }
    if (c.user !== 'reader' && readOnly === true) {
      throw invalidOptions(`\`${c.user}\` may not write`);
    }
    this.#base ??= serial;
    return welcome;
  }

  /**
   * Waits until the sequencer closes a connection for a reason. `welcome` in its place fails, and a
   * `closing` for another reason that is retryable tells that the sequencer is not available
   */
  async closing(c: RawConnection, reason: string, retryable: boolean): Promise<void> {
    const expected = `closing (${reason}, retryable: ${retryable})`;
    const m = await this.take(c, (x) => x.type === 'closing' || x.type === 'welcome', expected);
    if (m.type === 'closing' && m.reason !== reason && m.retryable === true) {
      throw new NotChecked('unavailable', `came ${wordsOf(m)}`);
    }
    if (m.type !== 'closing' || m.reason !== reason || m.retryable !== retryable) {
      throw new CheckFailure(expected, wordsOf(m));
    }
    await this.ended(c, 'the end of the connection after its closing');
  }

  /** Waits until the sequencer ended a connection */
  async ended(c: RawConnection, expected: string): Promise<void> {
    c.mayEnd = true;
    await this.until(() => (c.state === 'closed' ? true : undefined), expected);
  }

  // === Batches ===

  /** A batch of a connection: it creates the record of the number of the batch */
  batch(c: RawConnection, o: BatchOptions = {}): Batch {
    const writer = o.writer ?? c.writer;
    const batchNumber = o.batchNumber ?? c.nextNumber;
    if (writer === c.writer) c.nextNumber = Math.max(c.nextNumber, batchNumber + 1);
    const id = recordId(writer, Math.max(1, batchNumber));
    return {
      writer,
      batchNumber,
      seen: o.seen ?? this.base,
      purpose: o.purpose ?? 'edit',
      operations: [...this.session.options.createOperations(id), ...(o.more?.(id) ?? [])],
      ...(o.previousWriters && { previousWriters: o.previousWriters }),
    };
  }

  send(c: RawConnection, batch: Batch): void {
    c.send({ type: 'batch', ...batch } as unknown as Message);
  }

  /** Waits for the answer of a batch */
  answer(c: RawConnection, { writer, batchNumber }: Batch, expected: string): Promise<Message> {
    return this.take(
      c,
      (m) =>
        (m.type === 'accepted' || m.type === 'refused') &&
        m.writer === writer &&
        m.batchNumber === batchNumber,
      expected,
    );
  }

  /** Waits for the `accepted` of a batch, and gives its serial */
  async accepted(c: RawConnection, batch: Batch): Promise<number> {
    const expected = `accepted of batch ${batch.batchNumber}`;
    const m = await this.answer(c, batch, expected);
    if (m.type === 'refused' && m.retryable === true) {
      throw new NotChecked('unavailable', `came ${wordsOf(m)}`);
    }
    if (m.type !== 'accepted' || !isSerial(m.serial)) throw new CheckFailure(expected, wordsOf(m));
    return m.serial;
  }

  /** Sends a batch, and waits for its serial */
  async write(
    c: RawConnection,
    o: BatchOptions = {},
  ): Promise<{ readonly batch: Batch; readonly serial: number }> {
    const batch = this.batch(c, o);
    this.send(c, batch);
    return { batch, serial: await this.accepted(c, batch) };
  }

  /** Sends many batches, some at once. Gives the last serial */
  async writeMany(c: RawConnection, count: number): Promise<number> {
    const waiting: Batch[] = [];
    let last = 0;
    const next = async () => {
      last = await this.accepted(c, waiting.shift() as Batch);
    };
    for (let i = 0; i < count; i++) {
      if (waiting.length >= IN_FLIGHT) await next();
      const batch = this.batch(c);
      waiting.push(batch);
      this.send(c, batch);
    }
    while (waiting.length > 0) await next();
    return last;
  }

  /**
   * Sends a batch, and waits for a `refused` of it for good, for a reason when one is given. What
   * comes for a reason of the sequencer's own (retryable) tells that it is not available
   *
   * @param otherReasons - Reasons that are right too
   */
  async refused(
    c: RawConnection,
    batch: Batch,
    reason?: string,
    otherReasons: readonly string[] = [],
  ): Promise<void> {
    this.send(c, batch);
    const why = reason === undefined ? '' : `${reason}, `;
    const expected = `refused of batch ${batch.batchNumber} (${why}retryable: false)`;
    const m = await this.answer(c, batch, expected);
    const right =
      m.type === 'refused' &&
      (reason === undefined ||
        m.reason === reason ||
        otherReasons.some((other) => other === m.reason));
    if (right && m.retryable === false) return;
    if (m.type === 'refused' && m.retryable === true && !(reason !== undefined && right)) {
      throw new NotChecked('unavailable', `came ${wordsOf(m)}`);
    }
    throw new CheckFailure(expected, wordsOf(m));
  }

  /** Waits until a connection learned of a serial */
  sees(c: RawConnection, serial: number): Promise<KnownBatch> {
    return this.until(() => {
      if (c.start >= serial) {
        throw new NotChecked('inconclusive', 'the sequencer sent a snapshot in place of the batch');
      }
      return c.batches.find((b) => b.serial === serial);
    }, `the batch with the serial ${serial}, handed on`);
  }

  /** The batches a connection learned after the serial it goes on from, in the order they came */
  #after(c: RawConnection): readonly KnownBatch[] {
    // What the document held before the check is not looked at when the connection asked for it
    return c.start < this.base ? c.batches.filter((b) => !(b.serial <= this.base)) : c.batches;
  }

  /** Every serial came once, in order, from that a connection asked for up to one */
  inOrder(c: RawConnection, last: number, batches = this.#after(c)): void {
    const first = Math.max(c.start, this.base) + 1;
    let next = first;
    for (const b of batches) {
      if (b.serial !== next) {
        throw new CheckFailure(`the serial ${next} next`, `the serial ${b.serial}`);
      }
      next++;
    }
    if (next <= last) {
      throw new CheckFailure(`the serials up to ${last}`, `the serials up to ${next - 1}`);
    }
  }

  /**
   * What is right after batches that were refused: a right one of a connection is taken and handed
   * on, no serial is missing, and those refused did not come to the other connection
   */
  async goesOn(
    refused: readonly Batch[],
    from: RawConnection,
    other: RawConnection,
  ): Promise<void> {
    const { serial } = await this.write(from);
    await this.sees(other, serial);
    const digests = new Set(refused.map(digestOf));
    const wrong = other.batches.find((b) => digests.has(b.digest));
    if (wrong) {
      throw new CheckFailure(
        `the refused batch ${wrong.batchNumber} handed to nobody`,
        `it came with the serial ${wrong.serial}`,
      );
    }
    this.inOrder(other, serial);
  }

  /**
   * Does something again until the sequencer knows that a connection ended (it may learn so later):
   * `attempt` gives undefined while the writer is still in use
   */
  async untilFree<T>(attempt: () => Promise<T | undefined>, expected: string): Promise<T> {
    const end = Date.now() + this.session.timeoutMs;
    for (;;) {
      const found = await attempt();
      if (found !== undefined) return found;
      if (Date.now() >= end) {
        throw new CheckFailure(expected, 'writerInUse, for the writer of a connection that ended');
      }
      await this.#change(Math.min(50, this.session.timeoutMs));
    }
  }
}
