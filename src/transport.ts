// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The transports of the messages over a WebSocket (the protocol, section 11.1): in the thread of
 * the client, or in a Worker
 *
 * A transport opens one connection at a time and carries messages in the readable form
 * (`wire.ts`); the connection (`connection.ts`) says hello and opens it again when it ends. The
 * WebSocket and the bytes may be held by a Worker (`socket-worker.ts`), so that the thread of the
 * client only takes the messages it applies; the Worker posts them as plain data.
 */

import type { Extensions } from './extension.js';
import { DEFAULT_TIMEOUT_MS } from './time-limit.js';
import { type Message, MessageCodec, messageOfPost, postOfMessage } from './wire.js';

/** What a transport tells the connection */
export interface TransportListener {
  /** The connection opened */
  onOpen(): void;
  /**
   * A message came
   *
   * @param bytes - Its bytes on the connection (0 when the transport does not know them)
   * @param writers - The writers it added to the table of the other side (the protocol, section
   *   11.8), in the order of their numbers, empty when it added none: with those of the messages
   *   before it on this connection, the writer of a number is at the index of that number
   */
  onMessage(message: Message, bytes: number, writers: readonly string[]): void;
  /**
   * Whether the messages are to wait undecoded until `resume`: read, a message takes many times
   * its bytes
   */
  isFull?(): boolean;
  /**
   * What threw so that the connection could not open: the function of its address, or the making
   * of its socket. Its end is told after it (`onClose`); a connection that did not open in time is
   * not told here
   */
  onError?(error: unknown): void;
  /** The connection ended (a code of the WebSocket, and its reason) */
  onClose(code: number, reason: string): void;
}

/** A transport of the messages */
export interface Transport {
  /**
   * Opens a connection (one at a time; an open one is closed first)
   *
   * @param timeoutMs - The longest wait for this one to open (ms), in place of the time of the
   *   transport: the connection gives what is left of its own (`ConnectionOptions.timeoutMs`)
   */
  open(listener: TransportListener, timeoutMs?: number): void;
  /** Sends a message on the open connection */
  send(message: Message): void;
  /** Closes the connection */
  close(): void;
  /** Goes on with the messages that wait, once the listener is no longer full */
  resume?(): void;
}

/** A WebSocket, as far as the transports use it */
export interface MessageSocket {
  /** How frames of bytes are given (`arraybuffer`) */
  binaryType: BinaryType;
  /** Sends a frame */
  send(data: Uint8Array<ArrayBuffer>): void;
  /** Closes the socket */
  close(code?: number, reason?: string): void;
  /** Called when it opened */
  onopen: ((event: Event) => void) | null;
  /** Called with each frame */
  onmessage: ((event: MessageEvent<ArrayBuffer | string>) => void) | null;
  /** Called when it failed */
  onerror: ((event: Event) => void) | null;
  /** Called when it closed */
  onclose: ((event: CloseEvent) => void) | null;
}

/** The code of a connection that ended with no closing frame */
const ABNORMAL_CLOSURE = 1006;

/** The bytes from which a message is decoded in parts, the client going on between them */
const LONG_MESSAGE_BYTES = 1 << 16;

/** How long a long message is decoded before the client goes on (ms) */
const DECODE_MILLISECONDS = 16;

/** The options of a transport over a WebSocket */
export interface SocketTransportOptions {
  /**
   * The address of the WebSocket of the sequencer; a function is called at every opening, and may
   * give a promise (an address that does not come counts as a connection that ended, and what it
   * threw or rejected with is told to `onError` of the listener)
   */
  readonly url: string | (() => string | Promise<string>);
  /** The subprotocols (the operator may carry the credential in one) */
  readonly protocols?: readonly string[];
  /**
   * The longest wait for the connection to open, the address included (ms): one that takes longer
   * is given up and ends (`DEFAULT_TIMEOUT_MS`, 5 seconds, when omitted). A time given to `open` takes its
   * place
   */
  readonly timeoutMs?: number;
  /** Opens a WebSocket (`new WebSocket` when omitted; the tests give one of their own) */
  createSocket?(url: string, protocols: readonly string[]): MessageSocket;
  /** The extensions whose members and operations the messages may hold (none when omitted) */
  readonly extensions?: Extensions;
}

/**
 * The messages of a connection, decoded in the order they came and given to its listener: a short
 * one at once, a long one in parts over several tasks, and none while the listener is full
 */
class MessageReader {
  readonly #codec: MessageCodec;
  readonly #listener: TransportListener;
  readonly #open: () => boolean;
  readonly #refuse: (reason: string) => void;
  /** The messages that came, not decoded yet */
  readonly #frames: Uint8Array[] = [];
  /** Whether a message could not be decoded: nothing of the connection is read after it */
  #refused = false;
  /** The long message being decoded, and the length of the table of the writers before it */
  #long: {
    readonly parts: Generator<void, Message, void>;
    readonly bytes: number;
    readonly before: number;
  } | null = null;
  /** Whether the messages go on in a later task */
  #later = false;
  /** Whether the messages are being taken now */
  #reading = false;

  constructor(
    codec: MessageCodec,
    listener: TransportListener,
    open: () => boolean,
    refuse: (reason: string) => void,
  ) {
    this.#codec = codec;
    this.#listener = listener;
    this.#open = open;
    this.#refuse = refuse;
  }

  add(bytes: Uint8Array): void {
    this.#frames.push(bytes);
    this.goOn();
  }

  goOn(): void {
    if (this.#reading || this.#later) return;
    this.#reading = true;
    const end = performance.now() + DECODE_MILLISECONDS;
    try {
      while (this.#open() && this.#next()) {
        if (performance.now() < end) continue;
        this.#later = true;
        setTimeout(() => {
          this.#later = false;
          this.goOn();
        }, 0);
        return;
      }
    } finally {
      this.#reading = false;
    }
  }

  /** A step of the messages: false when there is nothing to do for now */
  #next(): boolean {
    if (this.#refused) return false;
    if (!this.#long && (this.#frames.length === 0 || this.#listener.isFull?.())) return false;
    let message: Message | undefined;
    let bytes = 0;
    // The writers the message adds are those the table of the codec has after the ones before it
    let before = this.#codec.receivedWriters.length;
    try {
      if (!this.#long) {
        const frame = this.#frames.shift() as Uint8Array;
        if (frame.length < LONG_MESSAGE_BYTES) {
          message = this.#codec.decode(frame);
          bytes = frame.length;
        } else {
          this.#long = { parts: this.#codec.decodeInParts(frame), bytes: frame.length, before };
        }
      }
      if (this.#long) {
        const part = this.#long.parts.next();
        if (!part.done) return true;
        message = part.value;
        bytes = this.#long.bytes;
        before = this.#long.before;
        this.#long = null;
      }
    } catch {
      // A message that cannot be decoded closes the connection. The codec may have added writers
      // the listener is not told of: no message of this connection is read after it (the frames
      // that come while the socket closes are left), and the next connection starts a new table
      this.#refused = true;
      this.#frames.length = 0;
      this.#long = null;
      this.#refuse('a message that cannot be decoded');
      return false;
    }
    this.#listener.onMessage(message as Message, bytes, this.#codec.receivedWriters.slice(before));
    return true;
  }
}

/** The socket of an opening, once its address came */
interface OpeningSocket {
  readonly socket: MessageSocket;
  readonly codec: MessageCodec;
  readonly reader: MessageReader;
}

/** An opening of a connection: a transport has one of now at most, and leaves what the others say */
interface Opening {
  readonly listener: TransportListener;
  /** Gives the opening up once the time passed */
  readonly timer: ReturnType<typeof setTimeout>;
  /** Its socket (null while its address has not come) */
  made: OpeningSocket | null;
}

/** Why an opening ends */
type Ending =
  /** The client closed it, or opened another */
  | { readonly by: 'client' }
  /** Its socket closed */
  | { readonly by: 'socket'; readonly code: number; readonly reason: string }
  /** It did not open: the listener is told of a connection that ended with no closing frame */
  | { readonly by: 'failure'; readonly reason: string }
  /** It could not open, for what threw: the listener is told of it, and then as of a failure */
  | { readonly by: 'thrown'; readonly reason: string; readonly error: unknown };

/** A transport over a WebSocket in the thread of the client */
export function createSocketTransport(options: SocketTransportOptions): Transport {
  const createSocket =
    options.createSocket ??
    ((url: string, protocols: readonly string[]) =>
      new WebSocket(url, [...protocols]) as unknown as MessageSocket);
  /** The opening of now (null when none) */
  let current: Opening | null = null;

  /** Ends an opening if it is the one of now: what it, its address and its socket say later is left */
  const end = (opening: Opening, ending: Ending): void => {
    if (current !== opening) return;
    current = null;
    clearTimeout(opening.timer);
    if (ending.by !== 'socket') opening.made?.socket.close();
    if (ending.by === 'socket') {
      opening.listener.onClose(ending.code, ending.reason);
      return;
    }
    if (ending.by === 'client') return;
    if (ending.by === 'thrown') opening.listener.onError?.(ending.error);
    opening.listener.onClose(ABNORMAL_CLOSURE, ending.reason);
  };

  /** Makes the socket of an opening at the address that came, if it is still the one of now */
  const start = (opening: Opening, url: string): void => {
    if (current !== opening) return;
    let socket: MessageSocket;
    try {
      socket = createSocket(url, options.protocols ?? []);
    } catch (error) {
      end(opening, { by: 'thrown', reason: 'the socket could not be made', error });
      return;
    }
    const codec = new MessageCodec(options.extensions);
    const reader = new MessageReader(
      codec,
      opening.listener,
      () => current === opening,
      (reason) => {
        socket.close(1002, reason);
      },
    );
    opening.made = { socket, codec, reader };
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => {
      if (current !== opening) return;
      clearTimeout(opening.timer);
      opening.listener.onOpen();
    };
    socket.onmessage = (event) => {
      if (current !== opening || typeof event.data === 'string') return;
      reader.add(new Uint8Array(event.data));
    };
    socket.onclose = (event) => {
      end(opening, { by: 'socket', code: event.code, reason: event.reason });
    };
  };

  return {
    open(listener, timeoutMs) {
      if (current) end(current, { by: 'client' });
      const opening: Opening = {
        listener,
        // A machine that lost its power answers nothing: the opening is given up, and what its
        // address and its socket say later is left
        timer: setTimeout(
          () => end(opening, { by: 'failure', reason: 'the connection did not open in time' }),
          timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ),
        made: null,
      };
      current = opening;
      const noAddress = (error: unknown) =>
        end(opening, {
          by: 'thrown',
          reason: 'the address of the connection did not come',
          error,
        });
      let url: string | Promise<string>;
      try {
        url = typeof options.url === 'string' ? options.url : options.url();
      } catch (error) {
        noAddress(error);
        return;
      }
      // An address given at once opens the socket at once
      if (typeof url === 'string') start(opening, url);
      else url.then((address) => start(opening, address), noAddress);
    },
    send(message) {
      const made = current?.made;
      made?.socket.send(made.codec.encode(message) as Uint8Array<ArrayBuffer>);
    },
    close() {
      if (current) end(current, { by: 'client' });
    },
    resume() {
      current?.made?.reader.goOn();
    },
  };
}

/** What the thread of the client says to the Worker of the socket */
export type SocketWorkerRequest =
  | {
      /** What to do */
      readonly type: 'open';
      /** The address of the WebSocket */
      readonly url: string;
      /** The subprotocols */
      readonly protocols?: readonly string[];
      /** The longest wait for the connection to open (ms), when the client gives one */
      readonly timeoutMs?: number;
    }
  | {
      /** What to do */
      readonly type: 'send';
      /** The message, as plain data */
      readonly message: unknown;
    }
  | {
      /** What to do */
      readonly type: 'close';
    };

/** What the Worker of the socket says to the thread of the client */
export type SocketWorkerEvent =
  | {
      /** What happened */
      readonly type: 'open';
      /** The number of the connection */
      readonly connection: number;
    }
  | {
      /** What happened */
      readonly type: 'message';
      /** The number of the connection */
      readonly connection: number;
      /** The message, as plain data */
      readonly message: unknown;
      /** The writers the message added (`TransportListener.onMessage`) */
      readonly writers: readonly string[];
    }
  | {
      /** What happened */
      readonly type: 'close';
      /** The number of the connection */
      readonly connection: number;
      /** The code of the end */
      readonly code: number;
      /** The reason of the end */
      readonly reason: string;
    };

/** A Worker, as far as the transport uses it */
export interface WorkerLike {
  /** Asks the Worker */
  postMessage(message: SocketWorkerRequest): void;
  /** Hears what the Worker tells */
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<SocketWorkerEvent>) => void,
  ): void;
}

/** The options of {@link createWorkerTransport} */
export interface WorkerTransportOptions {
  /** The Worker that holds the socket (`@sakuzu/tsuzuri-client/socket-worker`) */
  readonly worker: WorkerLike;
  /** The address of the WebSocket */
  readonly url: string;
  /** The subprotocols of the WebSocket */
  readonly protocols?: readonly string[];
}

/**
 * A transport whose WebSocket a Worker holds (`socket-worker.ts`): the Worker reads and writes
 * the bytes, and the thread of the client takes the messages. A time given to `open` is sent to the
 * Worker, which waits for the socket that long
 */
export function createWorkerTransport(options: WorkerTransportOptions): Transport {
  let listener: TransportListener | null = null;
  /** The connection the client waits for (the ones of before are over) */
  let current = 0;
  options.worker.addEventListener('message', (event) => {
    const data = event.data;
    if (!listener || data.connection !== current) return;
    if (data.type === 'open') listener.onOpen();
    else if (data.type === 'message') {
      // A Worker of a version before the writers were posted sends none
      listener.onMessage(messageOfPost(data.message), 0, data.writers ?? []);
    } else listener.onClose(data.code, data.reason);
  });
  return {
    open(next, timeoutMs) {
      listener = next;
      current++;
      options.worker.postMessage({
        type: 'open',
        url: options.url,
        ...(options.protocols && { protocols: options.protocols }),
        ...(timeoutMs !== undefined && { timeoutMs }),
      });
    },
    send(message) {
      options.worker.postMessage({ type: 'send', message: postOfMessage(message) });
    },
    close() {
      listener = null;
      options.worker.postMessage({ type: 'close' });
    },
  };
}

/** The scope of the Worker of the socket, as far as it uses it */
export interface SocketWorkerScope {
  /** Tells the client */
  postMessage(message: SocketWorkerEvent): void;
  /** Hears what the client asks */
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<SocketWorkerRequest>) => void,
  ): void;
}

/** The options of {@link startSocketWorker} */
export interface SocketWorkerOptions {
  /** Makes the WebSocket (the one of the runtime when omitted) */
  createSocket?(url: string, protocols: readonly string[]): MessageSocket;
  /** The extensions whose members the messages carry (none when omitted) */
  readonly extensions?: Extensions;
}

/**
 * Runs the side of the socket in a Worker: opens the WebSocket the client asks for, reads and
 * writes its bytes, and posts the messages to the client (each connection numbered, so that the
 * client leaves out what a connection of before says)
 */
export function startSocketWorker(
  scope: SocketWorkerScope,
  options: SocketWorkerOptions = {},
): void {
  let connection = 0;
  let open: Transport | null = null;
  scope.addEventListener('message', (event) => {
    const request = event.data;
    if (request.type === 'open') {
      open?.close();
      connection++;
      const number = connection;
      open = createSocketTransport({
        url: request.url,
        ...(request.protocols && { protocols: request.protocols }),
        ...(options.createSocket && { createSocket: options.createSocket }),
        ...(options.extensions && { extensions: options.extensions }),
      });
      const listener: TransportListener = {
        onOpen: () => scope.postMessage({ type: 'open', connection: number }),
        onMessage: (message, _bytes, writers) =>
          scope.postMessage({
            type: 'message',
            connection: number,
            message: postOfMessage(message),
            writers,
          }),
        onClose: (code, reason) =>
          scope.postMessage({ type: 'close', connection: number, code, reason }),
      };
      open.open(listener, request.timeoutMs);
    } else if (request.type === 'send') {
      open?.send(messageOfPost(request.message));
    } else {
      open?.close();
      open = null;
    }
  });
}
