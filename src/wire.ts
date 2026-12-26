// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The messages between a replica and a sequencer, and their bytes on a connection (the protocol,
 * sections 11.1 and 11.8)
 *
 * A message is the canonical bytes of one object value in the compact form (one binary frame of a
 * WebSocket per message): its members named by small numbers, and the ids of its batches written
 * as numbers over a table of writers per side (`compactMessage` and `readableMessage`). The codec
 * keeps both tables of a connection, so that the rest of the client reads and writes messages in
 * the readable form: members by their names (`type` names the message), ids as text.
 *
 * A codec is made again for every connection (the tables last as long as it).
 */

import {
  decodeCanonicalValue,
  decodeCanonicalValueInParts,
  encodeCanonicalValue,
  type Value,
  type ValueObject,
  valueFromJSON,
  valueToJSON,
} from '@sakuzu/tabane';
import { compactMessage, readableMessage, readableMessageInParts, WriterTable } from './compact.js';
import { type Extensions, NO_EXTENSIONS } from './extension.js';

/** The version of the protocol on a connection (the protocol, section 11.2) */
export const PROTOCOL = 'tsuzuri/1.0';

/** A message in the readable form (members by their names, ids as text) */
export type Message = {
  /** The type of the message */
  readonly type: string;
} & Readonly<Record<string, Value>>;

/** The bytes of the messages of one connection */
export class MessageCodec {
  /** The writers the other side named, by their numbers */
  readonly #received = new WriterTable();
  /** The writers this side named, by their numbers */
  readonly #sent = new WriterTable();
  readonly #extensions: Extensions;

  /** @param extensions - The extensions whose members and operations the messages may hold */
  constructor(extensions: Extensions = NO_EXTENSIONS) {
    this.#extensions = extensions;
  }

  /**
   * The writers the other side named so far, in the order of their numbers (its table of the
   * writers, the protocol, section 11.8): a writer is at the index of its number. It is the list
   * the codec holds, not a copy (a copy would cost the length of the table at every message): it
   * is not to be changed, and it grows as the next messages are decoded
   */
  get receivedWriters(): readonly string[] {
    return this.#received.ids;
  }

  /** The bytes of a message to send */
  encode(message: Message): Uint8Array {
    return encodeCanonicalValue(
      compactMessage(message as ValueObject, this.#sent, this.#extensions),
    );
  }

  /**
   * A message of the bytes read
   *
   * @throws when the bytes are not a message of the compact form (the connection is closed then)
   */
  decode(bytes: Uint8Array): Message {
    const value = decodeCanonicalValue(bytes);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('a message is an object');
    }
    const message = readableMessage(value as ValueObject, this.#received, this.#extensions);
    if (typeof message.type !== 'string') throw new Error('a message has its type');
    return message as Message;
  }

  /** {@link decode} in parts, for a long message: what runs it goes on between them */
  *decodeInParts(bytes: Uint8Array): Generator<void, Message, void> {
    const value = yield* decodeCanonicalValueInParts(bytes);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('a message is an object');
    }
    const message = yield* readableMessageInParts(
      value as ValueObject,
      this.#received,
      this.#extensions,
    );
    if (typeof message.type !== 'string') throw new Error('a message has its type');
    return message as Message;
  }
}

/** A message as plain data that a Worker can post (the values in their JSON form) */
export function postOfMessage(message: Message): unknown {
  return valueToJSON(message as ValueObject);
}

/** A message of plain data a Worker posted */
export function messageOfPost(data: unknown): Message {
  return valueFromJSON(data) as Message;
}
