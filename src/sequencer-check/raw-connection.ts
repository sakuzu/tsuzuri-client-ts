// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A connection of a check: it sends what it is told, wrong messages included, and keeps everything
 * that comes in its order. Unlike `Connection` it never connects or sends again by itself, which
 * would hide a fault of the sequencer
 */

import type { Value } from '@sakuzu/tabane';
import { type Batch, batchDigest, type SequencedBatch } from '../batch.js';
import type { MessageSocket } from '../transport.js';
import { type Message, MessageCodec } from '../wire.js';
import type { CheckAccess, CheckedExchange, CheckUser } from './types.js';

/** A batch with its serial, as a connection learned it */
export interface KnownBatch {
  readonly serial: number;
  readonly writer: string;
  readonly batchNumber: number;
  readonly digest: string;
  /** The batch as it came in `batches` (absent: its `accepted` came) */
  readonly batch?: SequencedBatch & { readonly user?: Value };
}

/** The digest of a batch in hex */
export function digestOf(batch: Batch): string {
  return [...batchDigest(batch)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Whether a value is an object value */
export function isObject(v: unknown): v is Readonly<Record<string, Value>> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Whether a value is a serial */
export function isSerial(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 0;
}

export class RawConnection {
  readonly #codec = new MessageCodec();
  readonly #socket: MessageSocket;
  readonly #tell: (exchange: CheckedExchange) => void;
  /** Every message that came, in order */
  readonly received: Message[] = [];
  /** The messages a check waited for: what is left of `closing` and `refused` is unexpected */
  readonly handled = new Set<Message>();
  /** The batches sent on it, by `writer/number`: the last sent of each */
  readonly sent = new Map<string, Batch>();
  /** The batches it learned, in the order they came */
  readonly batches: KnownBatch[] = [];
  /** How the WebSocket is */
  state: 'opening' | 'open' | 'closed' = 'opening';
  /** The code and the reason it ended with */
  closed: { readonly code: number; readonly reason: string } | null = null;
  /** Why a frame that came could not be read */
  unreadable: string | null = null;
  /** Whether what comes from now on is not looked at: the check ended it, or let it end */
  released = false;
  /** Whether it may end without a word: its end is waited for */
  mayEnd = false;
  /** Whether a `closing` may come at any time: it is waited for later */
  mayClose = false;
  /** The serial after which batches are to come: that asked for, or that of a snapshot */
  start = 0;
  /** The writer its `hello` named */
  writer = '';
  /** The number of the next batch of its writer */
  nextNumber = 1;
  /** Its `welcome` */
  welcome: Message | null = null;

  constructor(
    /** Its number among the connections of the check, from 0 */
    readonly index: number,
    readonly user: CheckUser,
    /** How it was opened */
    readonly access: CheckAccess,
    createSocket: (url: string, protocols: readonly string[]) => MessageSocket,
    tell: (exchange: CheckedExchange) => void,
  ) {
    this.#tell = tell;
    this.#socket = createSocket(access.url, access.protocols ?? []);
    this.#socket.binaryType = 'arraybuffer';
    this.#socket.onopen = () => {
      if (this.state !== 'opening') return;
      this.state = 'open';
      // It was given up while it opened
      if (this.released) this.end();
      // Nothing was exchanged yet, but what waits for it goes on
      this.changed();
    };
    this.#socket.onmessage = (event) => this.#take(event.data);
    // What failed is told by the end that follows
    this.#socket.onerror = () => {};
    this.#socket.onclose = (event) => {
      if (this.state === 'closed') return;
      this.state = 'closed';
      this.closed = { code: event.code, reason: event.reason };
      this.#tell({ connection: this.index, from: 'sequencer', closed: this.closed });
    };
  }

  /** Called when something changed that is no exchange */
  changed: () => void = () => {};

  send(message: Message): void {
    const bytes = this.#codec.encode(message);
    if (message.type === 'batch') {
      const { type: _, ...batch } = message;
      const b = batch as unknown as Batch;
      this.sent.set(`${b.writer}/${b.batchNumber}`, b);
    }
    this.#tell({ connection: this.index, from: 'replica', message });
    if (this.state === 'open') this.#socket.send(bytes as Uint8Array<ArrayBuffer>);
  }

  /** Sends a frame as it is */
  sendBytes(bytes: Uint8Array<ArrayBuffer>): void {
    this.#tell({ connection: this.index, from: 'replica', bytes });
    if (this.state === 'open') this.#socket.send(bytes);
  }

  /** Ends it from this side */
  end(): void {
    this.released = true;
    if (this.state === 'closed') return;
    try {
      this.#socket.close(1000);
    } catch {
      // One that did not open yet may not be closed on some runtimes
    }
  }

  #take(data: ArrayBuffer | string): void {
    // A frame of text holds no message (the protocol, section 11.1)
    if (typeof data === 'string' || this.unreadable !== null) return;
    const bytes = new Uint8Array(data);
    let message: Message;
    try {
      message = this.#codec.decode(bytes);
    } catch (error) {
      this.unreadable = error instanceof Error ? error.message : String(error);
      this.#tell({ connection: this.index, from: 'sequencer', bytes });
      return;
    }
    this.received.push(message);
    this.#learn(message);
    this.#tell({ connection: this.index, from: 'sequencer', message });
  }

  /** Keeps the batches a message tells of */
  #learn(m: Message): void {
    if (m.type === 'accepted') {
      const { writer, batchNumber, serial } = m;
      if (typeof writer !== 'string' || typeof batchNumber !== 'number' || !isSerial(serial)) {
        return;
      }
      // Told again: its place was the first
      const again = this.batches.some(
        (k) => !k.batch && k.writer === writer && k.batchNumber === batchNumber,
      );
      const own = this.sent.get(`${writer}/${batchNumber}`);
      if (again || !own) return;
      this.batches.push({ serial, writer, batchNumber, digest: digestOf(own) });
    } else if (m.type === 'batches' && Array.isArray(m.batches)) {
      for (const b of m.batches as readonly Value[]) {
        if (!isObject(b)) continue;
        const batch = b as unknown as SequencedBatch;
        let digest: string;
        try {
          digest = digestOf(batch);
        } catch {
          digest = 'no digest: a member of the batch is missing';
        }
        const { serial, writer, batchNumber } = batch;
        this.batches.push({ serial, writer, batchNumber, digest, batch });
      }
    }
  }
}
