// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * How long a sequencer may keep silent before the client goes on without it
 *
 * A machine that lost its power answers nothing, and the time the runtime and the system wait for
 * it is theirs (more than a minute). A connection, a credential and a request of a block give up
 * here instead: what comes next asks again, and may be sent to another machine. A connection may
 * be given a time of its own for the credential and the transport together (`timeoutMs` of
 * `ConnectionOptions`), and a transport one for its socket (`timeoutMs` of
 * `SocketTransportOptions`), in place of which it waits for the time a connection gives.
 */

/** The longest wait for a machine that may be gone, when no other time is given (ms) */
export const DEFAULT_TIMEOUT_MS = 5000;

/**
 * What a promise gives, or a rejection once `time` passed (`DEFAULT_TIMEOUT_MS` when omitted). A promise
 * that settles later is left: what it gives is not used.
 */
export function withinReach<T>(
  promise: Promise<T>,
  what: string,
  time = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not come in time`)), time);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
