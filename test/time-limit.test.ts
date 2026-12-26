// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A machine that answers nothing: the sockets and the credentials give up on it, and the waits
 * before connecting again stay what they were
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Connection } from '../src/connection.js';
import { Replica } from '../src/replica.js';
import { DEFAULT_TIMEOUT_MS } from '../src/time-limit.js';
import {
  createSocketTransport,
  createWorkerTransport,
  type MessageSocket,
  type SocketTransportOptions,
  type SocketWorkerEvent,
  type SocketWorkerRequest,
  startSocketWorker,
  type Transport,
  type TransportListener,
} from '../src/transport.js';
import { A, DRAWING } from './scenarios/common.js';

const DOCUMENT = 'b6f7c1d0-0000-4000-8000-000000000001';

/** A socket that stays as the test leaves it */
function silentSocket(): MessageSocket & { close: ReturnType<typeof vi.fn> } {
  return {
    binaryType: 'blob',
    send: vi.fn(),
    close: vi.fn(),
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
  } as unknown as MessageSocket & { close: ReturnType<typeof vi.fn> };
}

function listening() {
  return {
    onOpen: vi.fn<TransportListener['onOpen']>(),
    onMessage: vi.fn<TransportListener['onMessage']>(),
    onClose: vi.fn<TransportListener['onClose']>(),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a socket that does not open', () => {
  it('is closed at the time, once, and what it says later is left', () => {
    const socket = silentSocket();
    const transport = createSocketTransport({ url: 'ws://gone', createSocket: () => socket });
    const listener = listening();
    transport.open(listener);
    vi.advanceTimersByTime(DEFAULT_TIMEOUT_MS - 1);
    expect(socket.close).not.toHaveBeenCalled();
    expect(listener.onClose).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(listener.onClose).toHaveBeenCalledTimes(1);
    expect(listener.onClose.mock.calls[0]?.[0]).toBe(1006);
    socket.onopen?.({} as Event);
    socket.onclose?.({ code: 1006, reason: '' } as CloseEvent);
    expect(listener.onOpen).not.toHaveBeenCalled();
    expect(listener.onClose).toHaveBeenCalledTimes(1);
  });

  it('is not cut once it opened', () => {
    const socket = silentSocket();
    const transport = createSocketTransport({ url: 'ws://here', createSocket: () => socket });
    const listener = listening();
    transport.open(listener);
    vi.advanceTimersByTime(DEFAULT_TIMEOUT_MS - 1);
    socket.onopen?.({} as Event);
    vi.advanceTimersByTime(DEFAULT_TIMEOUT_MS * 2);
    expect(listener.onOpen).toHaveBeenCalledTimes(1);
    expect(socket.close).not.toHaveBeenCalled();
    expect(listener.onClose).not.toHaveBeenCalled();
  });

  it('tells nothing more when it failed before the time, or was closed by the client', () => {
    const failed = silentSocket();
    const transport = createSocketTransport({ url: 'ws://gone', createSocket: () => failed });
    const listener = listening();
    transport.open(listener);
    failed.onclose?.({ code: 1006, reason: '' } as CloseEvent);
    vi.advanceTimersByTime(DEFAULT_TIMEOUT_MS);
    expect(listener.onClose).toHaveBeenCalledTimes(1);
    expect(failed.close).not.toHaveBeenCalled();

    const left = listening();
    transport.open(left);
    transport.close();
    vi.advanceTimersByTime(DEFAULT_TIMEOUT_MS);
    expect(left.onClose).not.toHaveBeenCalled();
  });

  it('counts from the last opening', () => {
    const sockets = [silentSocket(), silentSocket()];
    let made = 0;
    const transport = createSocketTransport({
      url: 'ws://gone',
      createSocket: () => sockets[made++] as MessageSocket,
    });
    const listener = listening();
    transport.open(listener);
    vi.advanceTimersByTime(DEFAULT_TIMEOUT_MS - 1);
    transport.open(listener);
    vi.advanceTimersByTime(DEFAULT_TIMEOUT_MS - 1);
    expect(sockets[1]?.close).not.toHaveBeenCalled();
    expect(listener.onClose).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(sockets[1]?.close).toHaveBeenCalledTimes(1);
    expect(listener.onClose).toHaveBeenCalledTimes(1);
  });

  it('is closed in the Worker of the socket, and the client is told', () => {
    const socket = silentSocket();
    const posted: SocketWorkerEvent[] = [];
    let ask: ((event: MessageEvent<SocketWorkerRequest>) => void) | undefined;
    startSocketWorker(
      {
        postMessage: (message) => posted.push(message),
        addEventListener: (_, listener) => {
          ask = listener;
        },
      },
      { createSocket: () => socket },
    );
    ask?.({ data: { type: 'open', url: 'ws://gone' } } as MessageEvent<SocketWorkerRequest>);
    vi.advanceTimersByTime(DEFAULT_TIMEOUT_MS);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(posted).toEqual([expect.objectContaining({ type: 'close', connection: 1, code: 1006 })]);
  });
});

describe('the waits before connecting again', () => {
  /** The waits of a connection each of whose attempts fails at the time */
  async function waitsWith(
    random: number,
    credential: () => string | Promise<string>,
  ): Promise<number[]> {
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const waits: number[] = [];
    const connection = new Connection({
      replica: new Replica({ schema: DRAWING, writer: A }),
      transport: createSocketTransport({ url: 'ws://gone', createSocket: silentSocket }),
      document: DOCUMENT,
      getCredential: credential,
      setTimer: (task, ms) => {
        waits.push(ms);
        task();
      },
    });
    connection.connect();
    while (waits.length < 7) await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    connection.close();
    return waits.slice(0, 7);
  }

  it('stay what they were after sockets that do not open', async () => {
    expect(await waitsWith(0, () => 'token')).toEqual([
      1000, 2000, 4000, 8000, 16_000, 30_000, 30_000,
    ]);
    expect(await waitsWith(0.5, () => 'token')).toEqual([
      1500, 3000, 6000, 12_000, 24_000, 30_000, 30_000,
    ]);
  });

  it('stay what they were after credentials that do not come', async () => {
    const never = () => new Promise<string>(() => undefined);
    expect(await waitsWith(0, never)).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
  });

  it('opens no socket for a credential that comes too late', async () => {
    let give: (credential: string) => void = () => undefined;
    const open = vi.fn();
    const connection = new Connection({
      replica: new Replica({ schema: DRAWING, writer: A }),
      transport: { open, send: vi.fn(), close: vi.fn() },
      document: DOCUMENT,
      getCredential: () =>
        new Promise<string>((resolve) => {
          give = resolve;
        }),
      setTimer: () => undefined,
    });
    connection.connect();
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    expect(connection.status).toBe('offline');
    give('token');
    await vi.advanceTimersByTimeAsync(0);
    expect(open).not.toHaveBeenCalled();
    connection.close();
  });
});

describe('a time of its own', () => {
  const TIME = 30_000;

  it('is waited by the socket and the credential, and DEFAULT_TIMEOUT_MS when none is given', async () => {
    /** The time a socket that does not open is given up at */
    const socketWaited = (reachTime?: number): number => {
      const transport = createSocketTransport({
        url: 'ws://gone',
        createSocket: silentSocket,
        ...(reachTime !== undefined && { timeoutMs: reachTime }),
      });
      const listener = listening();
      transport.open(listener);
      let ms = 0;
      while (listener.onClose.mock.calls.length === 0) {
        vi.advanceTimersByTime(1000);
        ms += 1000;
      }
      expect(listener.onClose.mock.calls).toEqual([[1006, 'the connection did not open in time']]);
      return ms;
    };
    /** The time a credential that does not come is given up at */
    const credentialWaited = async (reachTime?: number): Promise<number> => {
      const errors: unknown[] = [];
      const connection = new Connection({
        replica: new Replica({ schema: DRAWING, writer: A }),
        transport: { open: vi.fn(), send: vi.fn(), close: vi.fn() },
        document: DOCUMENT,
        getCredential: () => new Promise<string>(() => undefined),
        setTimer: () => undefined,
        ...(reachTime !== undefined && { timeoutMs: reachTime }),
      });
      connection.onError((error) => errors.push(error));
      connection.connect();
      let ms = 0;
      while (connection.status === 'connecting') {
        await vi.advanceTimersByTimeAsync(1000);
        ms += 1000;
      }
      expect(connection.status).toBe('offline');
      // A credential that did not come threw nothing
      expect(errors).toEqual([]);
      connection.close();
      return ms;
    };
    expect(socketWaited(TIME)).toBe(TIME);
    expect(socketWaited()).toBe(DEFAULT_TIMEOUT_MS);
    expect(await credentialWaited(TIME)).toBe(TIME);
    expect(await credentialWaited()).toBe(DEFAULT_TIMEOUT_MS);
  });
});

describe('the time of a connection, the credential and the transport together', () => {
  const TIME = 30_000;
  const CREDENTIAL = 12_000;

  /** A credential that comes after `ms` */
  const slowCredential = (ms: number) => () =>
    new Promise<string>((resolve) => setTimeout(() => resolve('token'), ms));

  /** The time a connection whose socket does not open counts as one that ended */
  async function endedAt(connection: Connection): Promise<number> {
    const errors: unknown[] = [];
    connection.onError((error) => errors.push(error));
    connection.connect();
    let ms = 0;
    while (connection.status === 'connecting') {
      await vi.advanceTimersByTimeAsync(1000);
      ms += 1000;
    }
    expect(connection.status).toBe('offline');
    // A connection that did not open in time failed in nothing
    expect(errors).toEqual([]);
    connection.close();
    return ms;
  }

  /** A connection over a socket that does not open */
  function overSilence(
    transport: Transport,
    credentialMs: number,
    reachTime: number | undefined,
  ): Connection {
    return new Connection({
      replica: new Replica({ schema: DRAWING, writer: A }),
      transport,
      document: DOCUMENT,
      getCredential: slowCredential(credentialMs),
      setTimer: () => undefined,
      ...(reachTime !== undefined && { timeoutMs: reachTime }),
    });
  }

  /** A transport over sockets that do not open, and the times it was given at each opening */
  function silentTransport(reachTime?: number): {
    readonly transport: Transport;
    readonly given: (number | undefined)[];
  } {
    const given: (number | undefined)[] = [];
    const inner = createSocketTransport({
      url: 'ws://gone',
      createSocket: silentSocket,
      ...(reachTime !== undefined && { timeoutMs: reachTime }),
    });
    return {
      given,
      transport: {
        open: (listener, time) => {
          given.push(time);
          inner.open(listener, time);
        },
        send: (message) => inner.send(message),
        close: () => inner.close(),
      },
    };
  }

  it('gives the transport what the credential left of the time', async () => {
    // The time of the transport itself is longer: the one the connection gives takes its place
    const { transport, given } = silentTransport(TIME * 2);
    expect(await endedAt(overSilence(transport, CREDENTIAL, TIME))).toBe(TIME);
    expect(given).toEqual([TIME - CREDENTIAL]);
  });

  it('waits 5 seconds for the credential and the time of the transport when none is given', async () => {
    const own = silentTransport(TIME);
    expect(await endedAt(overSilence(own.transport, 4000, undefined))).toBe(4000 + TIME);
    expect(own.given).toEqual([undefined]);
    const none = silentTransport();
    expect(await endedAt(overSilence(none.transport, 4000, undefined))).toBe(
      4000 + DEFAULT_TIMEOUT_MS,
    );
    // The credential is not waited for longer than before
    const late = silentTransport(TIME);
    expect(await endedAt(overSilence(late.transport, DEFAULT_TIMEOUT_MS + 1000, undefined))).toBe(
      DEFAULT_TIMEOUT_MS,
    );
    expect(late.given).toEqual([]);
  });

  it('opens no transport when the credential came with none of the time left', async () => {
    // The machine slept while the credential was asked: its clock passed the time before the
    // timers ran, and the credential came first
    const { transport, given } = silentTransport(TIME);
    const clock = performance.now.bind(performance);
    const connection = new Connection({
      replica: new Replica({ schema: DRAWING, writer: A }),
      transport,
      document: DOCUMENT,
      getCredential: () =>
        new Promise<string>((resolve) =>
          setTimeout(() => {
            vi.spyOn(performance, 'now').mockImplementation(() => clock() + TIME);
            resolve('token');
          }, CREDENTIAL),
        ),
      setTimer: () => undefined,
      timeoutMs: TIME,
    });
    expect(await endedAt(connection)).toBe(CREDENTIAL);
    expect(given).toEqual([]);
  });

  it('is the time the Worker of the socket waits for it', async () => {
    const requests: SocketWorkerRequest[] = [];
    const sockets: ReturnType<typeof silentSocket>[] = [];
    const toClient: ((event: MessageEvent<SocketWorkerEvent>) => void)[] = [];
    const toWorker: ((event: MessageEvent<SocketWorkerRequest>) => void)[] = [];
    startSocketWorker(
      {
        postMessage: (data) => {
          for (const listener of toClient) listener({ data } as MessageEvent<SocketWorkerEvent>);
        },
        addEventListener: (_type, listener) => toWorker.push(listener),
      },
      {
        createSocket: () => {
          const socket = silentSocket();
          sockets.push(socket);
          return socket;
        },
      },
    );
    const transport = createWorkerTransport({
      url: 'ws://gone',
      worker: {
        postMessage: (data) => {
          requests.push(data);
          for (const listener of toWorker) listener({ data } as MessageEvent<SocketWorkerRequest>);
        },
        addEventListener: (_type, listener) => toClient.push(listener),
      },
    });
    expect(await endedAt(overSilence(transport, CREDENTIAL, TIME))).toBe(TIME);
    expect(await endedAt(overSilence(transport, 4000, undefined))).toBe(4000 + DEFAULT_TIMEOUT_MS);
    expect(requests.filter((r) => r.type === 'open')).toEqual([
      { type: 'open', url: 'ws://gone', timeoutMs: TIME - CREDENTIAL },
      { type: 'open', url: 'ws://gone' },
    ]);
    // The Worker gave up each socket at the time
    for (const socket of sockets) expect(socket.close).toHaveBeenCalledTimes(1);
  });
});

describe('an address that comes later', () => {
  it('opens the socket once it came, within the time counted from the opening', async () => {
    const opened: string[] = [];
    let give: (url: string) => void = () => undefined;
    const transport = createSocketTransport({
      url: () =>
        new Promise<string>((resolve) => {
          give = resolve;
        }),
      createSocket: (url) => {
        opened.push(url);
        return silentSocket();
      },
    });
    const listener = listening();
    transport.open(listener);
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS - 1);
    expect(opened).toEqual([]);
    give('ws://first');
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toEqual(['ws://first']);
    expect(listener.onClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(listener.onClose.mock.calls).toEqual([[1006, 'the connection did not open in time']]);
  });

  it('opens no socket when it comes too late, or after the transport was closed', async () => {
    const opened: string[] = [];
    const gives: ((url: string) => void)[] = [];
    const transport = createSocketTransport({
      url: () => new Promise<string>((resolve) => gives.push(resolve)),
      createSocket: (url) => {
        opened.push(url);
        return silentSocket();
      },
    });
    const late = listening();
    transport.open(late);
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    expect(late.onClose.mock.calls).toEqual([[1006, 'the connection did not open in time']]);
    gives[0]?.('ws://late');
    await vi.advanceTimersByTimeAsync(0);

    const left = listening();
    transport.open(left);
    transport.close();
    gives[1]?.('ws://left');
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    expect(left.onClose).not.toHaveBeenCalled();

    // Only the address of the last opening opens a socket
    const first = listening();
    const second = listening();
    transport.open(first);
    transport.open(second);
    gives[2]?.('ws://before');
    gives[3]?.('ws://last');
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toEqual(['ws://last']);
    expect(first.onClose).not.toHaveBeenCalled();
  });

  it('ends the connection when it does not come', async () => {
    for (const url of [
      () => Promise.reject(new Error('no address')),
      () => {
        throw new Error('no address');
      },
    ]) {
      const createSocket = vi.fn(silentSocket);
      const transport = createSocketTransport({ url, createSocket });
      const listener = listening();
      transport.open(listener);
      await vi.advanceTimersByTimeAsync(0);
      expect(listener.onClose.mock.calls).toEqual([
        [1006, 'the address of the connection did not come'],
      ]);
      expect(createSocket).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
      expect(listener.onClose).toHaveBeenCalledTimes(1);
    }
  });
});

describe('a socket that cannot be made', () => {
  it('ends the connection at once, its address given at once or by a promise', async () => {
    for (const url of ['ws://bad', () => 'ws://bad', async () => 'ws://bad']) {
      const transport = createSocketTransport({
        url,
        createSocket: () => {
          throw new SyntaxError('not an address of a WebSocket');
        },
      });
      const listener = listening();
      transport.open(listener);
      await vi.advanceTimersByTimeAsync(0);
      expect(listener.onClose.mock.calls).toEqual([[1006, 'the socket could not be made']]);
      await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
      expect(listener.onClose).toHaveBeenCalledTimes(1);
    }
  });
});

describe('what threw so that a connection could not open', () => {
  /** A listener that writes down what it is told, in order */
  function told() {
    const said: unknown[][] = [];
    const listener: TransportListener = {
      onOpen: () => said.push(['open']),
      onMessage: () => said.push(['message']),
      onError: (error) => said.push(['error', error]),
      onClose: (code, reason) => said.push(['close', code, reason]),
    };
    return { said, listener };
  }

  it('is told before the end: what the address throws, rejects with, and the socket throws', async () => {
    const thrown = new Error('no address');
    const rejected = new Error('the address was refused');
    const unmade = new SyntaxError('not an address of a WebSocket');
    const cases: [SocketTransportOptions['url'], unknown, string][] = [
      [
        () => {
          throw thrown;
        },
        thrown,
        'the address of the connection did not come',
      ],
      [() => Promise.reject(rejected), rejected, 'the address of the connection did not come'],
      ['ws://bad', unmade, 'the socket could not be made'],
      [() => 'ws://bad', unmade, 'the socket could not be made'],
      [async () => 'ws://bad', unmade, 'the socket could not be made'],
    ];
    for (const [url, error, reason] of cases) {
      const transport = createSocketTransport({
        url,
        createSocket: () => {
          throw unmade;
        },
      });
      const { said, listener } = told();
      transport.open(listener);
      await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
      expect(said).toEqual([
        ['error', error],
        ['close', 1006, reason],
      ]);
    }
  });

  it('is nothing when the address or the socket did not come in time, or the socket closed', async () => {
    const late = told();
    createSocketTransport({ url: 'ws://gone', createSocket: silentSocket }).open(late.listener);
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    expect(late.said).toEqual([['close', 1006, 'the connection did not open in time']]);

    const noAddress = told();
    const createSocket = vi.fn(silentSocket);
    createSocketTransport({
      url: () => new Promise<string>(() => undefined),
      createSocket,
    }).open(noAddress.listener);
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    expect(noAddress.said).toEqual([['close', 1006, 'the connection did not open in time']]);
    expect(createSocket).not.toHaveBeenCalled();

    const socket = silentSocket();
    const closed = told();
    createSocketTransport({ url: 'ws://gone', createSocket: () => socket }).open(closed.listener);
    socket.onclose?.({ code: 1006, reason: '' } as CloseEvent);
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    expect(closed.said).toEqual([['close', 1006, '']]);
  });
});
