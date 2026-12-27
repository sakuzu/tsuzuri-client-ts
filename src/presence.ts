// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The presence of the writers of a document, on the side of a replica (the protocol, section 16)
 *
 * A writer shows members: those of `state` (a cursor, a selection, a shape being drawn) and those
 * of `drags` (what it drags), each a name the product chooses and a value of its own. This client
 * never reads the values: it passes the members on by their names, and never renames them.
 *
 * - The writer sets members by their names, null taking one away; only the members set are sent.
 *   While the client is not connected, and while it waits to send, it holds the last value of each
 *   member only, and sends what it shows whole once it connects (none when it shows nothing)
 * - A presence to be shown after the changes the writer made so far names, in `follows`, the last
 *   batch its replica made, when that batch was sent on the connection: the connection sends the
 *   batches not sent yet first. A batch held back is not named
 * - When a batch of the writer is refused for good, its presence is sent again whole
 * - When the writer leaves, a presence `whole` with no member says so
 * - The presence of each other writer is held member by member: a presence sets the members it
 *   names and takes away those of null, and `whole` takes away every member it does not name. A
 *   presence with `serial` is shown once the confirmed state reached that serial, and what was
 *   shown before stays until then; meanwhile, the last value of each member only waits. A later
 *   presence that sets a member that waits waits with it, so that the value before never comes back
 *   over it. A writer that shows no member any more is gone
 * - When the connection ends, the presence of the others is forgotten (each is told gone): the
 *   sequencer sends it again on the next connection
 * - The sequencer tells the most bytes of the presence of one writer (`presenceBytes` of its
 *   limits, 0 for none): a setting that would take the presence of this writer over it is refused,
 *   and the presence stays as it was. A sequencer without the capability `presence` is sent none
 */

import { encodeCanonicalValue, type Value } from '@sakuzu/tabane';
import { TsuzuriError } from './errors.js';
import { MAX_FIELD_DEPTH, nestsWithin } from './schema.js';
import type { Message } from './wire.js';

/** The members of a presence by their names, of `state` or of `drags` */
export type PresenceMembers = Readonly<Record<string, Value>>;

/** A change of the presence of this writer: each member by its name, null to take it away */
export interface PresenceChange {
  /** The members of `state` to set */
  readonly state?: Readonly<Record<string, Value | null>>;
  /** The members of `drags` to set */
  readonly drags?: Readonly<Record<string, Value | null>>;
}

/** What a writer shows */
export interface ShownPresence {
  /** The writer id */
  readonly writer: string;
  /** Who it is, as the operator shows them (undefined when the sequencer did not tell) */
  readonly user: Value | undefined;
  /** Its members of `state` */
  readonly state: PresenceMembers;
  /** Its members of `drags` */
  readonly drags: PresenceMembers;
}

/** The batch a presence follows: a writer and the number of one of its batches */
export interface FollowedBatch {
  /** Its writer */
  readonly writer: string;
  /** Its number */
  readonly batchNumber: number;
}

/**
 * What a connection gives the presence of its writer: the means to send, and the batch a
 * presence follows
 */
export interface PresenceLink {
  /** Sends a message of presence on the connection */
  send(message: Message): void;
  /**
   * The last batch the replica made, once it is sent on the connection (the batches not sent yet
   * are sent first); null when it made none, or holds it back
   */
  getFollowed(): FollowedBatch | null;
  /**
   * The writer id the connection named: that of the replica, or the one it is to take once it
   * caught up. A presence of it is left ({@link PresenceOptions.getWriter} when omitted)
   */
  getWriter?(): string;
}

/** What the sequencer tells of presence when the connection opens (its welcome) */
export interface PresenceTerms {
  /** Whether it passes presence on (the capability `presence`) */
  readonly passedOn: boolean;
  /** The most bytes of the presence of one writer (0 for none) */
  readonly limit: number;
}

/** A presence of another writer that waits for the confirmed state to reach its serial */
interface Waiting {
  serial: number;
  readonly whole: boolean;
  readonly user: Value | undefined;
  state: Map<string, Value | null>;
  drags: Map<string, Value | null>;
}

/** What is held of another writer */
interface Other {
  user: Value | undefined;
  readonly state: Map<string, Value>;
  readonly drags: Map<string, Value>;
}

/**
 * The canonical bytes this writer's presence takes, member by member: of each member of `state`
 * and of `drags`, by its name, the bytes of its name and its value in an object
 */
interface Sizes {
  readonly state: Map<string, number>;
  readonly drags: Map<string, number>;
}

/** The options of {@link Presence} */
export interface PresenceOptions {
  /** The serial of the confirmed state of the replica, read when a presence comes */
  getConfirmedSerial(): number;
  /** The writer id of the replica: a presence of its own writer is left */
  getWriter(): string;
}

/** The presence of the writers of a document, on the side of a replica */
export class Presence {
  readonly #options: PresenceOptions;
  readonly #state = new Map<string, Value>();
  readonly #drags = new Map<string, Value>();
  /**
   * The bytes of the members of this writer, as of the last setting checked against a limit or
   * the last leave. Null before the first such setting, and after a setting made while the
   * sequencer told no limit (it was not counted)
   */
  #sizes: Sizes | null = null;
  #link: PresenceLink | null = null;
  #terms: PresenceTerms = { passedOn: false, limit: 0 };
  readonly #others = new Map<string, Other>();
  /** The presences of each other writer that wait for their serials, in the order they came */
  readonly #waiting = new Map<string, Waiting[]>();
  readonly #listeners = new Set<(writer: string, shown: ShownPresence | null) => void>();

  constructor(options: PresenceOptions) {
    this.#options = options;
  }

  /** What this writer shows */
  get own(): {
    /** The members of `state` */
    readonly state: PresenceMembers;
    /** The members of `drags` */
    readonly drags: PresenceMembers;
  } {
    return { state: Object.fromEntries(this.#state), drags: Object.fromEntries(this.#drags) };
  }

  /**
   * Whether the sequencer of the connection passes presence on (false while there is none): the
   * presence of this writer is sent only then
   */
  get passedOn(): boolean {
    return this.#link !== null && this.#terms.passedOn;
  }

  /** The most bytes of the presence of one writer the sequencer told (0 for none) */
  get limit(): number {
    return this.#terms.limit;
  }

  /**
   * Sets members of the presence of this writer, null taking one away, and sends them when the
   * connection passes presence on. A value is held as it is given, and is not to be changed once
   * set: its bytes are counted when it is set
   *
   * @param options.afterChanges - The presence is to be shown after the changes the writer made so
   *   far: it names the last batch the replica made, once sent on the connection
   * @throws TsuzuriError (`limit`) when the presence would be over the most bytes the sequencer
   *   told: nothing is set
   * @throws TsuzuriError (`invalidInput`) for a member whose value is not a value, or nests more
   *   than 24 arrays and objects: nothing is set
   */
  set(change: PresenceChange, options: { readonly afterChanges?: boolean } = {}): void {
    const state = new Map(this.#state);
    const drags = new Map(this.#drags);
    for (const [members, into] of [
      [change.state, state],
      [change.drags, drags],
    ] as const) {
      for (const [name, value] of Object.entries(members ?? {})) {
        if (value === undefined) {
          throw new TsuzuriError('invalidInput', `the member ${name} of a presence has no value`);
        }
        if (!nestsWithin(value, MAX_FIELD_DEPTH)) {
          throw new TsuzuriError('invalidInput', `the member ${name} of a presence nests too deep`);
        }
        if (value === null) into.delete(name);
        else into.set(name, value);
      }
    }
    const sizes = this.#checkLimit(change, state, drags);
    this.#replace(state, drags);
    this.#sizes = sizes;
    if (!this.passedOn) return;
    const message: Record<string, Value> = {
      type: 'presence',
      state: { ...(change.state ?? {}) } as Value,
      drags: { ...(change.drags ?? {}) } as Value,
    };
    if (options.afterChanges) {
      const followed = this.#link?.getFollowed();
      if (followed) message.follows = { ...followed };
    }
    this.#link?.send(message as Message);
  }

  /** Takes away every member of this writer, and tells the others it left */
  leave(): void {
    this.#replace(new Map(), new Map());
    this.#sizes = { state: new Map(), drags: new Map() };
    if (this.passedOn) this.#link?.send(wholeMessage(new Map(), new Map(), null));
  }

  /**
   * Sends again what this writer shows, whole (a batch of its writer was refused for good, and the
   * sequencer dropped the presence that waited for it)
   *
   * @param options.afterChanges - It is shown after the batches made again (a new writer id)
   */
  resend(options: { readonly afterChanges?: boolean } = {}): void {
    if (!this.passedOn) return;
    const followed = options.afterChanges ? (this.#link?.getFollowed() ?? null) : null;
    this.#link?.send(wholeMessage(this.#state, this.#drags, followed));
  }

  /** What the other writers show, by writer */
  listOthers(): ReadonlyMap<string, ShownPresence> {
    const out = new Map<string, ShownPresence>();
    for (const writer of this.#others.keys()) out.set(writer, this.#shown(writer) as ShownPresence);
    return out;
  }

  /** Hears what another writer shows when it changes (null: it is gone) */
  subscribe(listener: (writer: string, shown: ShownPresence | null) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  // === The connection ===

  /**
   * A connection opened (its welcome came): the presence of the others held before is forgotten,
   * and this writer's is sent whole when it shows a member
   */
  connect(link: PresenceLink, terms: PresenceTerms): void {
    this.#forgetOthers();
    this.#link = link;
    this.#terms = terms;
    if (this.passedOn && (this.#state.size > 0 || this.#drags.size > 0)) {
      link.send(wholeMessage(this.#state, this.#drags, null));
    }
  }

  /** The connection ended: the presence of the others is forgotten, and nothing is sent */
  disconnect(): void {
    this.#link = null;
    this.#forgetOthers();
  }

  /** A message of presence came */
  receive(m: Message): void {
    const writer = m.writer;
    const own = this.#link?.getWriter?.() ?? this.#options.getWriter();
    if (typeof writer !== 'string' || writer === own) return;
    const entry: Waiting = {
      serial: typeof m.serial === 'number' ? m.serial : 0,
      whole: m.whole === true,
      user: m.user,
      state: membersOf(m.state),
      drags: membersOf(m.drags),
    };
    const link = this.#link;
    // What the serial reached and was not shown yet is of before
    this.confirm();
    // A listener ended the connection it came on
    if (this.#link !== link) return;
    for (const w of this.#waiting.get(writer) ?? []) {
      if (setSameMember(w, entry)) entry.serial = Math.max(entry.serial, w.serial);
    }
    if (entry.serial > this.#options.getConfirmedSerial()) this.#wait(writer, entry);
    else this.#show(writer, [entry]);
  }

  /** The confirmed state moved: the presences that waited for it are shown */
  confirm(): void {
    const serial = this.#options.getConfirmedSerial();
    for (const [writer, list] of [...this.#waiting]) {
      // A listener told of the writer before ended the connection
      if (this.#waiting.get(writer) !== list) continue;
      const later = list.findIndex((w) => w.serial > serial);
      const reached = list.splice(0, later < 0 ? list.length : later);
      if (list.length === 0) this.#waiting.delete(writer);
      if (reached.length > 0) this.#show(writer, reached);
    }
  }

  /**
   * Keeps a presence that waits, in the order of the serials: of each member the last value only,
   * and a `whole` in the place of what waited before it
   */
  #wait(writer: string, entry: Waiting): void {
    let list = this.#waiting.get(writer);
    if (!list || entry.whole) {
      list = [];
      this.#waiting.set(writer, list);
    }
    for (const w of list) {
      for (const name of entry.state.keys()) w.state.delete(name);
      for (const name of entry.drags.keys()) w.drags.delete(name);
    }
    const left = list.filter((w) => w.whole || w.state.size > 0 || w.drags.size > 0);
    const after = left.filter((w) => w.serial > entry.serial);
    list.splice(0, list.length, ...left.slice(0, left.length - after.length), entry, ...after);
  }

  /**
   * Shows presences of a writer, in their order, and tells the listeners once. A member a `whole`
   * does not name stays while a later value of it waits: the value of the `whole` was dropped for it
   */
  #show(writer: string, entries: readonly Waiting[]): void {
    // A presence without whole that names no member changes nothing
    const changes = entries.filter((w) => w.whole || w.state.size > 0 || w.drags.size > 0);
    if (changes.length === 0) return;
    const held = this.#others.get(writer);
    const other: Other = held ?? { user: undefined, state: new Map(), drags: new Map() };
    const later = this.#waiting.get(writer) ?? [];
    for (const entry of changes) {
      if (entry.user !== undefined) other.user = entry.user;
      for (const part of ['state', 'drags'] as const) {
        const into = other[part];
        if (entry.whole) {
          for (const name of [...into.keys()]) {
            if (!later.some((w) => w[part].has(name))) into.delete(name);
          }
        }
        for (const [name, value] of entry[part]) {
          if (value === null) into.delete(name);
          else into.set(name, value);
        }
      }
    }
    if (other.state.size === 0 && other.drags.size === 0) {
      if (this.#others.delete(writer)) this.#tell(writer, null);
      return;
    }
    this.#others.set(writer, other);
    this.#tell(writer, this.#shown(writer));
  }

  #shown(writer: string): ShownPresence | null {
    const other = this.#others.get(writer);
    if (!other) return null;
    return {
      writer,
      user: other.user,
      state: Object.fromEntries(other.state),
      drags: Object.fromEntries(other.drags),
    };
  }

  #forgetOthers(): void {
    this.#waiting.clear();
    const gone = [...this.#others.keys()];
    this.#others.clear();
    for (const writer of gone) this.#tell(writer, null);
  }

  #tell(writer: string, shown: ShownPresence | null): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(writer, shown);
      } catch (error) {
        console.error('Error in a listener of the presence:', error);
      }
    }
  }

  /**
   * Refuses a presence over the most bytes the sequencer told, and gives the bytes of the members
   * once the change is set (null when the sequencer tells no limit)
   *
   * What is counted is the canonical bytes of `{state, drags}` holding every member (the protocol,
   * section 11.7), without writing it whole: the bytes of each member are kept, and only the
   * members the change names are written again. In the canonical form an object is its kind, the
   * number of its keys (an unsigned variable-length integer) and each key with its value, so the
   * whole is the bytes of `{state: {}, drags: {}}`, the bytes of each member, and what the number
   * of the members of `state` and of `drags` takes past one byte. While the sequencer tells no
   * limit, nothing is written and no bytes are kept: the first setting checked against a limit
   * writes every member once
   */
  #checkLimit(
    change: PresenceChange,
    state: ReadonlyMap<string, Value>,
    drags: ReadonlyMap<string, Value>,
  ): Sizes | null {
    const limit = this.#terms.limit;
    if (limit <= 0) return null;
    let sizes: Sizes;
    if (this.#sizes === null) {
      sizes = { state: sizesOf(state), drags: sizesOf(drags) };
    } else {
      sizes = { state: new Map(this.#sizes.state), drags: new Map(this.#sizes.drags) };
      for (const [members, held, into] of [
        [change.state, state, sizes.state],
        [change.drags, drags, sizes.drags],
      ] as const) {
        for (const name of Object.keys(members ?? {})) {
          const value = held.get(name);
          if (value === undefined) into.delete(name);
          else into.set(name, memberBytes(name, value));
        }
      }
    }
    const bytes = bytesOf(sizes);
    if (bytes > limit) {
      throw new TsuzuriError(
        'limit',
        `the presence would take ${bytes} bytes, over the ${limit} the sequencer takes`,
        { limit, bytes },
      );
    }
    return sizes;
  }

  #replace(state: ReadonlyMap<string, Value>, drags: ReadonlyMap<string, Value>): void {
    this.#state.clear();
    for (const [k, v] of state) this.#state.set(k, v);
    this.#drags.clear();
    for (const [k, v] of drags) this.#drags.set(k, v);
  }
}

/** Whether two presences of a writer set a member of the same name (a whole one sets every member) */
function setSameMember(a: Waiting, b: Waiting): boolean {
  if (a.whole || b.whole) return true;
  for (const name of a.state.keys()) if (b.state.has(name)) return true;
  for (const name of a.drags.keys()) if (b.drags.has(name)) return true;
  return false;
}

/** The canonical bytes of an object holding, under one key, an object with no key */
const EMPTY_MEMBERS_BYTES = encodeCanonicalValue({ s: {} }).length;
/** The canonical bytes of a presence with no member */
const EMPTY_PRESENCE_BYTES = encodeCanonicalValue({ state: {}, drags: {} }).length;

/**
 * The bytes a member takes in the object of its members: its name, then its value. The value is
 * written as deep as it is in the presence (`{state: {name: value}}`), so a value nested too deep
 * for the canonical form is refused as it would be in the whole
 */
function memberBytes(name: string, value: Value): number {
  return encodeCanonicalValue({ s: { [name]: value } }).length - EMPTY_MEMBERS_BYTES;
}

/** The bytes of each member, by its name */
function sizesOf(members: ReadonlyMap<string, Value>): Map<string, number> {
  const out = new Map<string, number>();
  for (const [name, value] of members) out.set(name, memberBytes(name, value));
  return out;
}

/** The bytes of the unsigned variable-length integer of a number of keys: 7 bits a byte */
function countBytes(count: number): number {
  let bytes = 1;
  for (let rest = count; rest > 0x7f; rest = Math.floor(rest / 0x80)) bytes++;
  return bytes;
}

/** The canonical bytes of `{state, drags}` holding the members of these bytes */
function bytesOf(sizes: Sizes): number {
  let bytes = EMPTY_PRESENCE_BYTES;
  for (const members of [sizes.state, sizes.drags]) {
    // The number of the keys takes one byte in the presence with no member
    bytes += countBytes(members.size) - 1;
    for (const size of members.values()) bytes += size;
  }
  return bytes;
}

/** The members of a value of a message (an object), null keeping its place */
function membersOf(v: Value | undefined): Map<string, Value | null> {
  const out = new Map<string, Value | null>();
  if (v === null || v === undefined || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [name, value] of Object.entries(v as Readonly<Record<string, Value>>)) {
    out.set(name, value);
  }
  return out;
}

/** A presence `whole` of what a writer shows */
function wholeMessage(
  state: ReadonlyMap<string, Value>,
  drags: ReadonlyMap<string, Value>,
  followed: FollowedBatch | null,
): Message {
  return {
    type: 'presence',
    whole: true,
    state: Object.fromEntries(state),
    drags: Object.fromEntries(drags),
    ...(followed && { follows: { ...followed } }),
  } as Message;
}
