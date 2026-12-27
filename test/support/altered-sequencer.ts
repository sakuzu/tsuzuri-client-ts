// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Stands before a sequencer and changes one thing of what passes, so that a right sequencer looks
 * like one with a fault. It reads each side with a codec of its own, as the tables of the writers
 * are those of a connection
 */

import type { Value } from '@sakuzu/tabane';
import type { MessageSocket } from '../../src/transport.js';
import { type Message, MessageCodec } from '../../src/wire.js';

/** What passes of a message: changed, several in its place, or nothing */
type Passed = Message | readonly Message[] | null;

/** What is changed on one connection */
export interface Alteration {
  /** A message to the sequencer */
  readonly toSequencer?: (m: Message) => Passed;
  /** A message to the replica */
  readonly toReplica?: (m: Message) => Passed;
  /** A frame passed to the replica before a message (null: none) */
  readonly frameToReplica?: (m: Message) => Uint8Array | null;
  /** Whether a frame to the sequencer that is no message passes (it does when omitted) */
  readonly passUnreadable?: boolean;
  /** Whether the replica is told of the end of the connection (it is when omitted) */
  readonly passEnd?: () => boolean;
}

/** Ends the connection of the sequencer in place of passing a message */
export const END = 'end' as const;

type CreateSocket = (url: string, protocols: readonly string[]) => MessageSocket;

const listOf = (p: Passed): readonly Message[] =>
  p === null ? [] : Array.isArray(p) ? (p as readonly Message[]) : [p as Message];

/** Opens the sockets of `createSocket`, each with a change `alter` makes for it */
export function alterSockets(createSocket: CreateSocket, alter: () => Alteration): CreateSocket {
  return (url, protocols) => {
    const inner = createSocket(url, protocols);
    const change = alter();
    const codecs = {
      fromReplica: new MessageCodec(),
      toSequencer: new MessageCodec(),
      fromSequencer: new MessageCodec(),
      toReplica: new MessageCodec(),
    };
    const outer: MessageSocket = {
      binaryType: 'arraybuffer',
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send: (bytes) => {
        let m: Message;
        try {
          m = codecs.fromReplica.decode(bytes);
        } catch {
          if (change.passUnreadable !== false) inner.send(bytes);
          return;
        }
        for (const x of listOf(change.toSequencer ? change.toSequencer(m) : m)) {
          if ((x as { type: string }).type === END) inner.close();
          else inner.send(codecs.toSequencer.encode(x) as Uint8Array<ArrayBuffer>);
        }
      },
      close: (code, reason) => inner.close(code, reason),
    };
    inner.binaryType = 'arraybuffer';
    inner.onopen = (event) => outer.onopen?.(event);
    inner.onerror = (event) => outer.onerror?.(event);
    inner.onclose = (event) => {
      if (change.passEnd?.() ?? true) outer.onclose?.(event);
    };
    inner.onmessage = (event) => {
      const m = codecs.fromSequencer.decode(new Uint8Array(event.data as ArrayBuffer));
      const frame = change.frameToReplica?.(m);
      if (frame) outer.onmessage?.({ data: frame.slice().buffer } as MessageEvent<ArrayBuffer>);
      for (const x of listOf(change.toReplica ? change.toReplica(m) : m)) {
        const data = codecs.toReplica.encode(x).slice().buffer;
        outer.onmessage?.({ data } as MessageEvent<ArrayBuffer>);
      }
    };
    return outer;
  };
}

/** A message with some members in the place of its own (undefined: the member is left out) */
export function withMembers(
  m: Message,
  members: Readonly<Record<string, Value | undefined>>,
): Message {
  const out: Record<string, Value | undefined> = { ...m, ...members };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out as Message;
}
