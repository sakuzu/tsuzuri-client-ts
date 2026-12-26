// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A replica over a WebSocket to a sequencer, as the protocol says (the protocol, section
 * 11): it says hello, sends its batches, and applies the batches and what was accepted in the
 * order of their serials. The tests use it against a sequencer of another implementation
 */

import { decodeCanonicalValue, encodeCanonicalValue, type Value } from '@sakuzu/tabane';
import type { Batch, Operation, SequencedBatch } from '../../src/batch.js';
import { compactMessage, readableMessage, WriterTable } from '../../src/compact.js';
import { type RefusalReason, Replica } from '../../src/replica.js';
import type { Schema } from '../../src/schema.js';
import { summarize, summaryDigest } from '../../src/summary.js';

type Message = Record<string, Value>;

/** What waits for its turn in the order of the serials */
type Due = { readonly accepted: number } | { readonly batch: SequencedBatch };

export class WsReplica {
  readonly replica: Replica;
  readonly refusals: Message[] = [];
  readonly notices: Message[] = [];
  #ws: WebSocket | null = null;
  readonly #due = new Map<number, Due>();
  #welcome: Message | null = null;
  /** The writers the sequencer numbers, and the writers this replica numbers, on a connection */
  #in = new WriterTable();
  #out = new WriterTable();

  constructor(
    readonly url: string,
    readonly document: string,
    readonly schema: Schema,
    writer: string,
    readonly credential: string,
  ) {
    this.replica = new Replica({ schema, writer });
  }

  get online(): boolean {
    return this.#ws !== null;
  }

  /** Connects, says hello and sends again what waits (the sequencer drops what it has) */
  async connect(): Promise<Message> {
    const ws = new WebSocket(this.url);
    ws.binaryType = 'arraybuffer';
    this.#welcome = null;
    this.#in = new WriterTable();
    this.#out = new WriterTable();
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('the connection failed'));
    });
    ws.onmessage = (ev) =>
      this.#receive(
        readableMessage(
          decodeCanonicalValue(new Uint8Array(ev.data as ArrayBuffer)) as Message,
          this.#in,
        ),
      );
    ws.onclose = () => {
      if (this.#ws === ws) this.#ws = null;
    };
    this.#ws = ws;
    this.#send({
      type: 'hello',
      protocol: 'tsuzuri/1.0',
      document: this.document,
      writer: this.replica.writer,
      seen: this.replica.confirmed.serial,
      schema: { name: this.schema.name, version: this.schema.version },
      capabilities: [],
      credential: this.credential,
    });
    await until(() => this.#welcome !== null, 'welcome');
    this.replica.resend();
    this.sendWaiting();
    return this.#welcome as unknown as Message;
  }

  /** Goes offline: what is written meanwhile waits */
  disconnect(): void {
    this.#ws?.close();
    this.#ws = null;
  }

  /** Writes a batch: applied at once over what is shown, and sent when online */
  write(operations: readonly Operation[], purpose = 'edit'): Batch {
    const b = this.replica.write(operations, purpose);
    this.sendWaiting();
    return b;
  }

  /** Sends the batches not sent yet */
  sendWaiting(): void {
    if (!this.#ws) return;
    for (const b of this.replica.takeOutgoing()) {
      this.#send({ type: 'batch', ...(b as unknown as Message) });
    }
  }

  /** The digest of the state of the serials applied */
  digest(): string {
    return summaryDigest(summarize(this.replica.confirmed));
  }

  /** Sends a message in the compact form, over the table of the writers this replica numbers */
  #send(m: Message): void {
    this.#ws?.send(encodeCanonicalValue(compactMessage(m, this.#out)) as Uint8Array<ArrayBuffer>);
  }

  #receive(m: Message): void {
    switch (m.type) {
      case 'welcome':
        this.#welcome = m;
        return;
      case 'batches':
        for (const x of m.batches as unknown as SequencedBatch[]) {
          this.#due.set(x.serial, { batch: x });
        }
        break;
      case 'accepted':
        if ((m.serial as number) > this.replica.confirmed.serial) {
          this.#due.set(m.serial as number, { accepted: m.batchNumber as number });
        }
        break;
      case 'refused':
        this.refusals.push(m);
        this.replica.refuse(
          m.batchNumber as number,
          m.retryable === true,
          m.reason as RefusalReason,
        );
        return;
      case 'notice':
        this.notices.push(m);
        return;
      default:
        return;
    }
    // The batches and what was accepted are applied in the order of their serials
    for (;;) {
      const next = this.replica.confirmed.serial + 1;
      const due = this.#due.get(next);
      if (!due) break;
      this.#due.delete(next);
      if ('batch' in due) {
        this.replica.receive(due.batch);
        continue;
      }
      const own = this.replica.waiting.find((b) => b.batchNumber === due.accepted);
      if (!own) throw new Error(`accepted the batch ${due.accepted}, which does not wait`);
      this.replica.receive({ ...own, serial: next });
    }
    for (const s of [...this.#due.keys()])
      if (s <= this.replica.confirmed.serial) this.#due.delete(s);
  }
}

/** Waits until a condition holds */
export async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
