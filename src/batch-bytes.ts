// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The bytes of the message of a batch, and a write split into batches within a limit
 *
 * A sequencer tells in `welcome` the most bytes of the message of a batch it takes (`batchBytes`,
 * the protocol, section 11.7), and refuses a batch over it (section 11.5). A writer keeps each
 * batch within it: a write whose message would be over it is made as several batches, in the order
 * of its operations, which the history joins into one step (section 10.1).
 *
 * A batch goes on a connection as the canonical bytes of its message in the compact form (section
 * 11.8), its ids numbers over the table of writers of the connection. That table depends on what
 * the connection sent before, which the writer does not know when it makes the batch (it may be
 * sent again on another connection). So the bytes are counted as a bound:
 *
 * - as the first message of a connection to name its writers: each is added in `writers`
 * - each writer numbered as if {@link PADDING_WRITERS} others came before it: a number from 64 to
 *   8,191 takes one byte more than a smaller one, so the bound holds on any connection that named
 *   fewer than 8,192 writers
 * - with the largest batch number, seen serial and time (`time`, which a writer may add when it
 *   sends the batch)
 *
 * The operations of one record next to each other stay in one batch: an element an operation makes
 * has an id that names its batch, and the operations after it may name it. The batches after the
 * first are numbered after it, so the ids of the elements made for the first batch are made again
 * with the number of the batch they go in (`Replica.split`). The operations of one record
 * whose message alone is over the limit cannot be split: they are a batch of their own, which the
 * sequencer refuses.
 */

import {
  appendCanonicalValue,
  type CanonicalByteSink,
  type Value,
  type ValueObject,
} from '@sakuzu/tabane';
import type { Batch, Operation } from './batch.js';
import { compactMessage, compactOperations, MEMBER_NUMBERS, WriterTable } from './compact.js';
import { type Extensions, NO_EXTENSIONS } from './extension.js';

/** The writers counted before those of a batch (their numbers then take one byte more) */
const PADDING_WRITERS = 64;

/**
 * The most bytes the compact form of an operation takes over its readable form. A member is named
 * by a number no longer than its name, and an id written as numbers takes at least 9 bytes less
 * than as text (a writer numbered below 2^20); but the first id of a writer new to the table adds
 * the writer to `writers` (15 bytes), at most 6 bytes over its id as text. An operation names at
 * most 4 ids (`id`, `element`, one of `in`, `after` and `before`, and the writer of a condition)
 */
const COMPACT_OVER_READABLE = 4 * 6;

/**
 * The members of a batch the message holds but its operations: those of the protocol, and the
 * members the extensions add to a batch (`members`, none when omitted)
 */
export type BatchHeader = Pick<Batch, 'writer' | 'purpose' | 'previousWriters'> & {
  readonly members?: Readonly<Record<string, Value>>;
};

/** Counts the bytes of canonical values, with no array of their own */
class ByteCounter implements CanonicalByteSink {
  bytes = 0;

  addBytes(_source: Uint8Array, start: number, end: number): void {
    this.bytes += end - start;
  }
}

/** The number of bytes of an unsigned variable-length integer of the canonical form */
function varUintLength(value: number): number {
  let length = 1;
  let rest = value;
  while (rest > 0x7f) {
    rest = Math.floor(rest / 0x80);
    length++;
  }
  return length;
}

/** The bytes of the messages of the batches of one write, counted batch by batch */
class MessageBytes {
  readonly #header: BatchHeader;
  /** The extensions whose members and numbers the message is counted with */
  readonly #extensions: Extensions;
  readonly #counter = new ByteCounter();
  #table = new WriterTable();
  /** The bytes of the message with no operation, and the writers it adds */
  #base = 0;
  #writers = 0;
  /** The operations counted, the bytes they take, and the bytes of the writers they add */
  #count = 0;
  #operationBytes = 0;
  #writerBytes = 0;
  #addedWriters = 0;

  constructor(header: BatchHeader, extensions: Extensions = NO_EXTENSIONS) {
    this.#header = header;
    this.#extensions = extensions;
    this.reset();
  }

  /** The bytes of the message of the operations counted */
  get bytes(): number {
    // The list of operations, and of the writers added, as their counts grow
    const operations = varUintLength(this.#count) - varUintLength(0);
    const writers =
      varUintLength(this.#writers + this.#addedWriters) - varUintLength(this.#writers);
    return this.#base + operations + this.#operationBytes + writers + this.#writerBytes;
  }

  /**
   * A bound of the bytes of the message of operations, counted from their readable form with no
   * compact form made (a quicker count): the bytes of the message with no operation, of the list
   * of the operations as they are, what the compact form may add to each, and the count of the
   * writers added
   */
  readableBound(operations: readonly Operation[]): number {
    const list = this.#size(operations);
    const writers = 3;
    return (
      this.#base -
      (1 + varUintLength(0)) +
      list +
      COMPACT_OVER_READABLE * operations.length +
      writers
    );
  }

  /** Starts the message of another batch */
  reset(): void {
    const table = new WriterTable();
    for (let i = 0; i < PADDING_WRITERS; i++) table.assignNumber(`padding ${i}`);
    this.#table = table;
    const h = this.#header;
    const message = compactMessage(
      {
        ...h.members,
        type: 'batch',
        writer: h.writer,
        batchNumber: Number.MAX_SAFE_INTEGER,
        seen: Number.MAX_SAFE_INTEGER,
        purpose: h.purpose,
        operations: [],
        ...(h.previousWriters !== undefined && { previousWriters: [...h.previousWriters] }),
        time: Number.MAX_SAFE_INTEGER,
      },
      table,
      this.#extensions,
    );
    this.#base = this.#size(message);
    const writers = message[String(MEMBER_NUMBERS.writers)];
    this.#writers = Array.isArray(writers) ? writers.length : 0;
    this.#count = 0;
    this.#operationBytes = 0;
    this.#writerBytes = 0;
    this.#addedWriters = 0;
  }

  /** Counts an operation into the message */
  add(op: Operation): void {
    const added: string[] = [];
    const [compact] = compactOperations(
      [op] as unknown as ValueObject[],
      this.#table,
      added,
      this.#extensions,
    ) as [ValueObject];
    this.#count++;
    this.#operationBytes += this.#size(compact);
    for (const w of added) this.#writerBytes += this.#size(w);
    this.#addedWriters += added.length;
  }

  #size(value: unknown): number {
    this.#counter.bytes = 0;
    appendCanonicalValue(value, this.#counter);
    return this.#counter.bytes;
  }
}

/** The record an operation writes (none for an operation of attaches or of steps) */
function recordOf(op: Operation): string | undefined {
  const id = (op as { readonly id?: unknown }).id;
  return typeof id === 'string' ? id : undefined;
}

/**
 * Whether a batch may start at an operation: the operations of one record next to each other stay
 * in one batch, so that the elements an operation makes (whose ids name its batch) and those that
 * name them stay in the batch they were made for
 */
function mayStart(operations: readonly Operation[], i: number): boolean {
  const a = recordOf(operations[i - 1] as Operation);
  const b = recordOf(operations[i] as Operation);
  return a === undefined || b === undefined || a !== b;
}

/**
 * The operations of a write as the batches it makes, in order, the message of each within `limit`
 * bytes (none when it is 0): one list when they fit in one batch. A batch starts only where the
 * record of the operations changes ({@link mayStart}); the operations of one record over the limit
 * are a batch of their own, which the sequencer refuses
 */
export function splitByBytes(
  header: BatchHeader,
  operations: readonly Operation[],
  limit: number,
  extensions: Extensions = NO_EXTENSIONS,
): (readonly Operation[])[] {
  if (!(limit > 0) || operations.length <= 1) return [operations];
  const message = new MessageBytes(header, extensions);
  // Most writes are far within the limit: counted quickly from their readable form
  if (message.readableBound(operations) <= limit) return [operations];
  const parts: (readonly Operation[])[] = [];
  let start = 0;
  // The last operation after `start` a batch may start at (`start` for none)
  let boundary = 0;
  for (let i = 0; i < operations.length; i++) {
    if (i > start && mayStart(operations, i)) boundary = i;
    message.add(operations[i] as Operation);
    while (message.bytes > limit && boundary > start) {
      parts.push(operations.slice(start, boundary));
      start = boundary;
      message.reset();
      for (let j = start; j <= i; j++) {
        if (j > start && mayStart(operations, j)) boundary = j;
        message.add(operations[j] as Operation);
      }
    }
  }
  if (start === 0) return [operations];
  parts.push(operations.slice(start));
  return parts;
}
