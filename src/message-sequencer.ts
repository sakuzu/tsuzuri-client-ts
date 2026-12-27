// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A sequencer in memory that speaks the messages of the protocol over fake WebSockets, for the
 * tests of a connection without a runtime of the web or a server (`@sakuzu/tsuzuri-client/testing`)
 *
 * It numbers the batches with {@link MemorySequencer}, answers hello with a welcome and the batches
 * after the serial the replica has, sends `accepted` to the connection of a batch and the batch to
 * the others, and refuses a batch while it is in maintenance. With a limit of the bytes of a batch
 * (`batchBytes`), told in the welcome, it refuses a batch over it (`limit`, for good). The welcome
 * names the latest snapshot (`snapshot`), and a replica above the serial of the document, and a
 * connection told so ({@link MessageSequencer.resetOf}), is reset to it and given the batches after
 * it. A message of a type it does not know (one of an extension) is given to the test to answer
 * ({@link MessageSequencer.otherMessage}), and an acceptance holds what an extension stamps on its
 * batch.
 *
 * A writer id that another connection names (the protocol, section 11.5) is decided by the users of
 * the connections, the strings they are opened with ({@link MessageSequencer.socketOf}), an empty
 * one being of no verified user. When the connection that names it and every other that names it
 * (by `writer` or `adopt`) are of one user, not empty, the new connection is taken in: the one
 * that holds the writer id is closed (`writerInUse`), and the new one does not hold it, its batches
 * of that writer refused (`writerInUse`) unless the log holds them; when none holds it, the new one
 * holds it. Otherwise the new connection is closed (`writerInUse`) before it is taken in. A writer
 * id also belongs to the user who wrote its first batch ({@link MemorySequencer.getOwner}): a
 * connection of another user is closed (`writerInUse`) when it is its `writer`, whether a connection
 * names it or not, and when it adopts it, the writer is set aside, its batches of it refused
 * (`writerInUse`).
 *
 * With the capability `presence` (the protocol, section 16), it holds the members each writer
 * shows and the serial they follow, sends a connection that opens the presence of every other
 * writer whole, and passes a presence that follows a batch only once it kept the batch, with its
 * serial. Meanwhile a later presence of the connection that sets one of its members waits with it,
 * of each member the last value only, and one of other members is passed as it comes; a presence
 * whole waits in the place of those. A batch refused for good drops the presences that wait for
 * it. When the connection of a writer ends, the others are told it is gone, with the serial of its
 * last batch, or, when another connection of that writer shows presence, that presence whole, with
 * that serial or a later one. A presence over `presenceBytes` has the members it names taken away.
 * The `user` of a presence is the value the connection was opened with, `{id}` of its user when
 * none was given.
 *
 * The messages are in the compact form, their ids numbers over the tables of each connection, as
 * on a real one. The frames are delivered in a later task, so a test waits for what it checks to
 * come ({@link MessageSequencer.delivered}), not for a time.
 *
 * Its table of the writers (the protocol, section 11.8) is one per connection, lasting as long as
 * the connection. With {@link MessageSequencer.oneWriterTable}, it keeps one table for the
 * document instead, which every connection numbers its writers over: a writer enters it as a
 * message that names it is written (the writers of the ids in the operations too), and each
 * connection is sent, in the next message, the writers of the table it was not sent yet, in the
 * order of their numbers. So the welcome carries the whole table, but for the writers sent
 * before it with the batches given to a connection that had not said hello yet: no writer is sent
 * twice on a connection.
 */

import {
  decodeCanonicalValue,
  encodeCanonicalValue,
  type Value,
  type ValueObject,
} from '@sakuzu/tabane';
import type { Batch } from './batch.js';
import { compactMessage, MEMBER_NUMBERS, readableMessage, WriterTable } from './compact.js';
import type { SnapshotReference } from './connection.js';
import { type Extensions, NO_EXTENSIONS } from './extension.js';
import type { MemorySequencer } from './testing.js';
import type { MessageSocket } from './transport.js';

/** A message as the sequencer reads and sends it */
export type Message = Record<string, Value>;

/** The side of a client of a fake WebSocket */
class FakeSocket implements MessageSocket {
  binaryType: BinaryType = 'blob';
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<ArrayBuffer | string>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  closed = false;

  constructor(readonly server: ServerConnection) {}

  send(data: Uint8Array<ArrayBuffer>): void {
    if (this.closed) return;
    const copy = new Uint8Array(data);
    this.server.sequencer.later(() => this.server.receive(copy));
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.server.ended();
    this.server.sequencer.later(() => this.onclose?.({ code, reason } as CloseEvent));
  }

  /** A frame from the sequencer */
  deliver(bytes: Uint8Array): void {
    if (this.closed) return;
    const buffer = bytes.slice().buffer;
    this.server.sequencer.later(() => {
      if (!this.closed) this.onmessage?.({ data: buffer } as MessageEvent<ArrayBuffer>);
    });
  }
}

/** A presence of a connection that waits for the batch it follows */
interface WaitingPresence {
  readonly follows: { readonly writer: string; readonly batchNumber: number };
  whole: boolean;
  readonly state: Map<string, Value | null>;
  readonly drags: Map<string, Value | null>;
}

/** A connection as the sequencer holds it */
export class ServerConnection {
  /**
   * The side of the client
   *
   * @internal
   */
  readonly socket: FakeSocket;
  /** The writers of the client (its numbering) and of this side */
  readonly #in: WriterTable;
  readonly #out: WriterTable;
  /** The writers of the one table of the sequencer sent so far (`oneWriterTable`) */
  #sentWriters = 0;
  /** The writer its hello named (null before it) */
  writer: string | null = null;
  /** The writers it adopts */
  adopt: string[] = [];
  /**
   * The writers it does not write: those it named while another connection held them, and those of
   * another user it adopts, which it does not name (`adopt` does not hold them)
   */
  readonly inUse = new Set<string>();
  /** Whether it is open */
  open = true;
  /** The members the writer of the connection shows, and the serial they follow */
  readonly state = new Map<string, Value>();
  /** The members of `drags` its writer shows */
  readonly drags = new Map<string, Value>();
  /** The serial its presence follows */
  serial = 0;
  /**
   * The presences that wait for the batch they follow, in their order
   *
   * @internal
   */
  readonly waiting: WaitingPresence[] = [];

  constructor(
    /** The sequencer it is of */
    readonly sequencer: MessageSequencer,
    /** The user it was opened with */
    readonly user: string,
    /** The `user` of its presence */
    readonly presenceUser: Value,
  ) {
    this.#in = new WriterTable();
    this.#out = new WriterTable();
    this.socket = new FakeSocket(this);
    sequencer.later(() => this.socket.onopen?.({} as Event));
  }

  /** Whether its writer shows a member of presence */
  get shows(): boolean {
    return this.state.size > 0 || this.drags.size > 0;
  }

  /** Whether it named a writer, as its own or adopted */
  names(writer: string): boolean {
    return this.writer === writer || this.adopt.includes(writer);
  }

  /** Whether it holds a writer: it named it, not while another held it */
  holds(writer: string): boolean {
    return this.open && this.names(writer) && !this.inUse.has(writer);
  }

  /** Takes a frame of the client */
  receive(bytes: Uint8Array): void {
    if (!this.open) return;
    const s = this.sequencer;
    const m = readableMessage(
      decodeCanonicalValue(bytes) as ValueObject,
      this.#in,
      s.extensions,
    ) as Message;
    s.received.push(m);
    switch (m.type) {
      case 'hello':
        this.#hello(m);
        return;
      case 'batch': {
        if (s.batchBytes > 0 && bytes.length > s.batchBytes) {
          this.send({
            type: 'refused',
            writer: m.writer as string,
            batchNumber: m.batchNumber as number,
            retryable: false,
            reason: 'limit',
            limit: 'batchBytes',
            limitValue: s.batchBytes,
            current: bytes.length,
          });
          s.refusedForGood(this, m.writer as string, m.batchNumber as number);
          return;
        }
        const { type: _, time: __, ...batch } = m;
        s.take(this, batch as unknown as Batch);
        return;
      }
      case 'catchUp':
        this.sendBatches(s.hub.log.slice(m.serial as number));
        return;
      case 'presence':
        if (s.capabilities.includes('presence')) s.presence(this, m);
        return;
      default:
        // A message of an extension is the test's to answer
        s.otherMessage?.(m, (answer) => this.send(answer));
        return;
    }
  }

  #hello(m: Message): void {
    const s = this.sequencer;
    const writer = m.writer as string;
    const foreign = (named: string): boolean => {
      const owner = s.hub.getOwner(named);
      return owner !== undefined && owner !== this.user;
    };
    const adopts = (m.adopt as string[] | undefined) ?? [];
    // The writers of another user it adopts are set aside: closed for them, it would name them again
    const aside = adopts.filter(foreign);
    const adopt = adopts.filter((named) => !foreign(named));
    if (foreign(writer)) {
      this.send({ type: 'closing', reason: 'writerInUse', retryable: true });
      this.close(1000, 'writerInUse');
      return;
    }
    // Every writer it names is decided before it is taken in: one of another user, or of none
    // verified, closes it; one of its user that another holds is taken over
    const holders = new Set<ServerConnection>();
    const inUse: string[] = [];
    for (const named of [writer, ...adopt]) {
      const others = s.namers(named, this);
      if (others.length === 0) continue;
      if (this.user === '' || others.some((o) => o.user !== this.user)) {
        this.send({ type: 'closing', reason: 'writerInUse', retryable: true });
        this.close(1000, 'writerInUse');
        return;
      }
      const holder = others.find((o) => o.holds(named));
      if (holder) {
        holders.add(holder);
        inUse.push(named);
      }
    }
    this.writer = writer;
    this.adopt = adopt;
    for (const named of [...inUse, ...aside]) this.inUse.add(named);
    // The connections it took over are closed after the batches they sent
    for (const holder of holders) {
      holder.send({ type: 'closing', reason: 'writerInUse', retryable: true });
      holder.close(1000, 'writerInUse');
    }
    s.named = (m.capabilities as string[] | undefined) ?? [];
    this.send({
      type: 'welcome',
      protocol: 'tsuzuri/1.0',
      serial: s.hub.log.length,
      snapshot: s.snapshot as unknown as Value,
      capabilities: [...s.capabilities],
      limits: {
        batchBytes: s.batchBytes,
        recordBytes: 0,
        records: 0,
        presenceBytes: s.capabilities.includes('presence') ? s.presenceBytes : 0,
      },
      durable: true,
      readOnly: s.readOnly,
    });
    if ((m.seen as number) > s.hub.log.length) {
      this.reset(s.snapshot);
    } else {
      this.sendBatches(s.hub.log.slice(m.seen as number));
    }
    // The presence of every other writer, whole
    if (!s.capabilities.includes('presence')) return;
    for (const other of s.connections) {
      if (other === this || !other.writer || other.writer === writer || !other.shows) continue;
      this.send(other.presenceMessage(true));
    }
  }

  /** The presence of the writer of the connection, as the sequencer passes it on */
  presenceMessage(
    whole: boolean,
    members?: {
      state: ReadonlyMap<string, Value | null>;
      drags: ReadonlyMap<string, Value | null>;
    },
  ): Message {
    const state = members?.state ?? this.state;
    const drags = members?.drags ?? this.drags;
    return {
      type: 'presence',
      writer: this.writer as string,
      user: this.presenceUser,
      state: Object.fromEntries(state) as Value,
      drags: Object.fromEntries(drags) as Value,
      ...(whole && { whole: true }),
      ...(this.serial > 0 && { serial: this.serial }),
    };
  }

  /** Sends a message in the compact form, its ids as numbers over the table of this side */
  send(m: Message): void {
    if (!this.open) return;
    const s = this.sequencer;
    if (!s.oneWriterTable) {
      this.socket.deliver(
        encodeCanonicalValue(compactMessage(m as ValueObject, this.#out, s.extensions)),
      );
      return;
    }
    // The one table names the writers new to it, which another connection may have been sent
    // already: the message carries every writer of the table not sent on this connection yet
    const compact: Record<string, Value> = {
      ...compactMessage(m as ValueObject, s.writerTable, s.extensions),
    };
    const key = String(MEMBER_NUMBERS.writers);
    delete compact[key];
    const all = s.writerTable.ids;
    if (this.#sentWriters < all.length) {
      compact[key] = all.slice(this.#sentWriters);
      this.#sentWriters = all.length;
    }
    this.socket.deliver(encodeCanonicalValue(compact));
  }

  /** Tells the replica to open from a snapshot, and gives it the batches after it */
  reset(snapshot: SnapshotReference | null): void {
    this.send({ type: 'reset', snapshot: snapshot as unknown as Value });
    this.sendBatches(this.sequencer.hub.log.slice(snapshot?.serial ?? 0));
  }

  /** Sends batches with their serials (nothing for none) */
  sendBatches(batches: readonly Batch[]): void {
    if (batches.length > 0) this.send({ type: 'batches', batches: batches as unknown as Value });
  }

  /** The connection ended, by either side */
  ended(): void {
    if (!this.open) return;
    this.open = false;
    this.sequencer.left(this);
  }

  /** The sequencer closes it with a code, after the frames it sent before */
  close(code: number, reason: string): void {
    this.ended();
    this.sequencer.later(() => {
      if (this.socket.closed) return;
      this.socket.closed = true;
      this.socket.onclose?.({ code, reason } as CloseEvent);
    });
  }

  /** The network fails */
  drop(): void {
    this.close(1006, '');
  }
}

/** The options of {@link MessageSequencer} */
export interface MessageSequencerOptions {
  /** The extensions whose members and operations the messages may hold */
  readonly extensions?: Extensions;
}

/** A sequencer that speaks the messages of the protocol over fake WebSockets */
export class MessageSequencer {
  /** The capabilities its welcome names */
  capabilities: readonly string[] = ['presence'];
  /** The capabilities the last hello named */
  named: readonly string[] = [];
  /**
   * Whether it keeps one table of its writers for the document, numbering each writer the same on
   * every connection, in place of one table per connection (the head of this module). It is set
   * before any connection opens, and not changed while one is open
   */
  oneWriterTable = false;
  /**
   * The one table of its writers, when it keeps one (`oneWriterTable`): for the tests to read, never
   * to add to (a writer added here is sent to no connection in order)
   */
  readonly writerTable = new WriterTable();
  /** The connections open */
  readonly connections = new Set<ServerConnection>();
  /** Every message the sequencer read, in order */
  readonly received: Message[] = [];
  /** The most bytes of the message of a batch it takes, told in the welcome (0 for none) */
  batchBytes = 0;
  /** The most bytes of the presence of one writer, told in the welcome (0 for none) */
  presenceBytes = 0;
  /** Whether it refuses batches for now, as in maintenance */
  maintenance = false;
  /** Whether its welcome says that the connection may not write */
  readOnly = false;
  /** The latest snapshot of the document */
  snapshot: SnapshotReference | null = null;
  /**
   * Takes a message of a type it does not know (one of an extension, the protocol, section 22),
   * with a way to answer it on the connection it came on: a test sets it. Such a message is
   * dropped when it is not set
   */
  otherMessage: ((message: Message, answer: (m: Message) => void) => void) | null = null;
  /** The frames and the events of the fake sockets not delivered yet */
  inFlight = 0;
  /** The extensions whose members the messages may hold */
  readonly extensions: Extensions;

  constructor(
    /** The sequencer that numbers the batches */
    readonly hub: MemorySequencer,
    options: MessageSequencerOptions = {},
  ) {
    this.extensions = options.extensions ?? NO_EXTENSIONS;
  }

  /** Delivers a frame or an event of a fake socket in a later task, counted until it ran */
  later(task: () => void): void {
    this.inFlight++;
    setTimeout(() => {
      try {
        task();
      } finally {
        this.inFlight--;
      }
    }, 0);
  }

  /** Waits until every frame and event sent so far, and those they made, were delivered */
  async delivered(): Promise<void> {
    for (let i = 0; i < 1000; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (this.inFlight === 0) return;
    }
    throw new Error('the frames were not delivered');
  }

  /** The connection open that holds a writer, but one (undefined for none) */
  holder(writer: string, but?: ServerConnection): ServerConnection | undefined {
    for (const c of this.connections) if (c !== but && c.holds(writer)) return c;
    return undefined;
  }

  /** The connections open that named a writer, as their own or adopted, but one */
  namers(writer: string, but?: ServerConnection): ServerConnection[] {
    return [...this.connections].filter((c) => c !== but && c.open && c.names(writer));
  }

  /**
   * Opens a fake WebSocket to it (give it to a transport as `createSocket`), of a user (`user`
   * when omitted; an empty one is of no verified user), the `user` of its presence `presenceUser`
   * (`{id: user}` when omitted)
   */
  socketOf(
    user = 'user',
    presenceUser?: ValueObject,
  ): (url: string, protocols: readonly string[]) => MessageSocket {
    return () => {
      const connection = new ServerConnection(this, user, presenceUser ?? { id: user });
      this.connections.add(connection);
      return connection.socket;
    };
  }

  /** Takes a batch of a connection */
  take(from: ServerConnection, batch: Batch): void {
    const refuse = (reason: string, retryable: boolean) => {
      from.send({
        type: 'refused',
        writer: batch.writer,
        batchNumber: batch.batchNumber,
        retryable,
        reason,
      });
      if (!retryable) this.refusedForGood(from, batch.writer, batch.batchNumber);
    };
    // A batch refused as of a writer in use comes again under its number, and the presence that
    // follows it is passed on once it is kept
    this.#refused.delete(`${batch.writer}/${batch.batchNumber}`);
    // A writer it does not write: a batch the log holds is answered as before
    if (
      from.inUse.has(batch.writer) &&
      this.hub.getSerial(batch.writer, batch.batchNumber) === undefined
    ) {
      refuse('writerInUse', false);
      return;
    }
    if (!from.names(batch.writer) && !from.inUse.has(batch.writer)) {
      refuse('invalid', false);
      return;
    }
    if (this.maintenance) {
      refuse('maintenance', true);
      return;
    }
    const before = this.hub.log.length;
    const answer = this.hub.submit(batch, from.user);
    if ('refused' in answer) {
      refuse(answer.refused, answer.retryable);
      return;
    }
    // The acceptance holds what an extension stamps on the batch (the protocol, section 22)
    const kept = this.hub.log[answer.serial - 1] as unknown as Readonly<Record<string, Value>>;
    const stamped: Message = {};
    for (const m of this.extensions.stampedMembers) {
      const v = kept?.[m];
      if (v !== undefined) stamped[m] = v;
    }
    from.send({
      ...stamped,
      type: 'accepted',
      writer: batch.writer,
      batchNumber: batch.batchNumber,
      serial: answer.serial,
    });
    if (this.hub.log.length === before) return;
    const sequenced = this.hub.log[this.hub.log.length - 1] as Batch;
    for (const other of this.connections) if (other !== from) other.sendBatches([sequenced]);
    this.#release(from);
  }

  /** Writes a batch of a writer of a server (a job), handed to every connection */
  job(batch: Batch): void {
    const before = this.hub.log.length;
    this.hub.submit(batch, 'server');
    if (this.hub.log.length === before) return;
    const sequenced = this.hub.log[this.hub.log.length - 1] as Batch;
    for (const c of this.connections) c.sendBatches([sequenced]);
  }

  /** The batches a writer asked for are no longer kept: it opens from a snapshot */
  resetOf(writer: string, snapshot: SnapshotReference | null): void {
    for (const c of this.connections) if (c.writer === writer) c.reset(snapshot);
  }

  /** Tells every connection a message */
  broadcast(m: Message): void {
    for (const c of this.connections) c.send(m);
  }

  /** Ends every connection, as a network that fails */
  dropAll(): void {
    for (const c of [...this.connections]) c.drop();
  }

  // === Presence (the protocol, section 16) ===

  /** A presence of a connection */
  presence(from: ServerConnection, m: Message): void {
    if (!from.writer) return;
    const state = membersOf(m.state);
    const drags = membersOf(m.drags);
    const whole = m.whole === true;
    const follows = followsOf(m.follows);
    this.#limit(from, state, drags, whole);
    if (follows && this.#refused.has(`${follows.writer}/${follows.batchNumber}`)) return;
    if (follows && this.hub.getSerial(follows.writer, follows.batchNumber) === undefined) {
      this.#wait(from, { follows, whole, state, drags });
      return;
    }
    // A presence that sets a member of one that waits waits with it, and a whole waits in their
    // place, for the last of the batches they name
    const last = from.waiting.at(-1);
    const shared = from.waiting.find((w) => sharesMember(w, state, drags));
    if (!follows && last && (whole || shared)) {
      this.#wait(from, {
        follows: (whole ? last : (shared as WaitingPresence)).follows,
        whole,
        state,
        drags,
      });
      return;
    }
    const serial = follows
      ? (this.hub.getSerial(follows.writer, follows.batchNumber) as number)
      : 0;
    this.#pass(from, { whole, state, drags }, serial);
  }

  /** Keeps a presence that waits: of each member the last value, a whole in the place of those */
  #wait(from: ServerConnection, p: WaitingPresence): void {
    if (p.whole) from.waiting.length = 0;
    for (const w of from.waiting) {
      for (const name of p.state.keys()) w.state.delete(name);
      for (const name of p.drags.keys()) w.drags.delete(name);
    }
    // One that names no member any more changes nothing
    const left = from.waiting.filter((w) => w.whole || w.state.size > 0 || w.drags.size > 0);
    from.waiting.splice(0, from.waiting.length, ...left, p);
  }

  /** Passes on the presences of a connection that waited for the batches it kept */
  #release(from: ServerConnection): void {
    while (from.waiting.length > 0) {
      const w = from.waiting[0] as WaitingPresence;
      const serial = this.hub.getSerial(w.follows.writer, w.follows.batchNumber);
      if (serial === undefined) return;
      from.waiting.shift();
      this.#pass(from, w, serial);
    }
  }

  /** The batches refused for good, by `writer/number`: a presence that follows one is dropped */
  readonly #refused = new Set<string>();

  /** A batch refused for good: the presences that wait for it are dropped */
  refusedForGood(from: ServerConnection, writer: string, batchNumber: number): void {
    this.#refused.add(`${writer}/${batchNumber}`);
    const left = from.waiting.filter(
      (w) => w.follows.writer !== writer || w.follows.batchNumber !== batchNumber,
    );
    from.waiting.splice(0, from.waiting.length, ...left);
  }

  /** Takes away the members a presence names when it would take its writer over the limit */
  #limit(
    from: ServerConnection,
    state: Map<string, Value | null>,
    drags: Map<string, Value | null>,
    whole: boolean,
  ): void {
    if (this.presenceBytes <= 0) return;
    const next = (own: Map<string, Value>, set: Map<string, Value | null>) => {
      const out = new Map(whole ? [] : own);
      for (const [k, v] of set) {
        if (v === null) out.delete(k);
        else out.set(k, v);
      }
      return Object.fromEntries(out);
    };
    const bytes = encodeCanonicalValue({
      state: next(from.state, state),
      drags: next(from.drags, drags),
    }).length;
    if (bytes <= this.presenceBytes) return;
    for (const k of state.keys()) state.set(k, null);
    for (const k of drags.keys()) drags.set(k, null);
  }

  /** Puts what a presence sets in what its writer shows, and passes it on to the others */
  #pass(
    from: ServerConnection,
    p: Pick<WaitingPresence, 'whole' | 'state' | 'drags'>,
    serial: number,
  ): void {
    if (p.whole) {
      from.state.clear();
      from.drags.clear();
    }
    for (const [from_, into] of [
      [p.state, from.state],
      [p.drags, from.drags],
    ] as const) {
      for (const [k, v] of from_) {
        if (v === null) into.delete(k);
        else into.set(k, v);
      }
    }
    if (serial > 0) from.serial = serial;
    const message = {
      type: 'presence',
      writer: from.writer as string,
      user: from.presenceUser,
      state: Object.fromEntries(p.state) as Value,
      drags: Object.fromEntries(p.drags) as Value,
      ...(p.whole && { whole: true }),
      ...(serial > 0 && { serial }),
    };
    for (const other of this.connections) if (other !== from && other.open) other.send(message);
  }

  /**
   * A connection ended: the others are told its writer is gone, or, when another connection of
   * that writer shows presence, that presence whole
   */
  left(c: ServerConnection): void {
    this.connections.delete(c);
    const writer = c.writer;
    if (!writer || !this.capabilities.includes('presence')) return;
    const shown = c.shows;
    c.state.clear();
    c.drags.clear();
    c.waiting.length = 0;
    const last = this.hub.getLastSerial(writer);
    const stand = [...this.connections].find((o) => o.open && o.writer === writer && o.shows);
    let message: Message;
    if (stand) {
      // Never before the last batch of the writer
      stand.serial = Math.max(stand.serial, last);
      message = stand.presenceMessage(true);
    } else if (shown) {
      c.serial = last;
      message = c.presenceMessage(true, { state: new Map(), drags: new Map() });
    } else {
      return;
    }
    // A connection of the writer is not told: a replica leaves the presence of its own writer, and
    // one that takes the writer over is not welcomed yet when the one before is closed
    for (const other of this.connections) {
      if (other.open && other.writer !== writer) other.send(message);
    }
  }
}

function membersOf(v: Value | undefined): Map<string, Value | null> {
  const out = new Map<string, Value | null>();
  if (v === null || v === undefined || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, x] of Object.entries(v as Readonly<Record<string, Value>>)) out.set(k, x);
  return out;
}

function followsOf(v: Value | undefined): { writer: string; batchNumber: number } | null {
  if (v === null || v === undefined || typeof v !== 'object' || Array.isArray(v)) return null;
  const { writer, batchNumber } = v as Readonly<Record<string, Value>>;
  return typeof writer === 'string' && typeof batchNumber === 'number'
    ? { writer, batchNumber }
    : null;
}

function sharesMember(
  w: WaitingPresence,
  state: ReadonlyMap<string, Value | null>,
  drags: ReadonlyMap<string, Value | null>,
): boolean {
  for (const k of state.keys()) if (w.state.has(k)) return true;
  for (const k of drags.keys()) if (w.drags.has(k)) return true;
  return false;
}
