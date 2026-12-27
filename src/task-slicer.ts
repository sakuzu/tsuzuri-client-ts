// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Long work done in tasks of a short time each, so that a page draws and answers its user between
 * them: applying many batches, folding records into columns, reading the files of blocks
 *
 * The next task is asked for with a message to the thread itself (`MessageChannel`): a timer of 0 ms
 * waits 4 ms once nested, and a whole second in a page no one sees.
 */

/** The time a task works for (ms) when the options tell none */
const SLICE_MS = 50;

/** The options of a {@link TaskSlicer} */
export interface TaskSlicerOptions {
  /** The time a task works for, in ms (50 when omitted) */
  readonly sliceMs?: number;
  /** The time now, in ms (`performance.now` when omitted) */
  getTime?(): number;
}

/** In Node, a port that listens keeps the process: the one here does only while work is left */
type NodePort = MessagePort & { ref?(): void; unref?(): void };

/**
 * Tells work when the task it runs in used its time, and goes on with it in another. What works in
 * one thread shares one ({@link taskSlicer}), as it shares the tasks
 */
export class TaskSlicer {
  readonly #sliceMs: number;
  readonly #getTime: () => number;
  /** When the work of the task of now began (null when none did) */
  #since: number | null = null;
  /** What each message sent to the thread runs (null for one that only tells that a task ended) */
  readonly #tasks: ((() => void) | null)[] = [];
  /** The end of the channel the messages are sent to, and the one they are taken at */
  #ends: { readonly sent: MessagePort; readonly taken: NodePort } | null = null;

  constructor(options: TaskSlicerOptions = {}) {
    this.#sliceMs = options.sliceMs ?? SLICE_MS;
    this.#getTime = options.getTime ?? (() => performance.now());
  }

  /**
   * Whether the task of now used its time: what is left of the work goes to another task
   * ({@link post}). The time of a task counts from the first time it is asked
   */
  get isOver(): boolean {
    const now = this.#getTime();
    if (this.#since !== null) return now - this.#since >= this.#sliceMs;
    this.#since = now;
    this.#send(null);
    return false;
  }

  /** Runs a task after the task of now, which is given its own time */
  post(task: () => void): void {
    this.#send(task);
  }

  /** Waits for another task when the task of now used its time */
  async pause(): Promise<void> {
    if (this.isOver) await new Promise<void>((resolve) => this.post(resolve));
  }

  #send(task: (() => void) | null): void {
    this.#ends ??= this.#open();
    this.#tasks.push(task);
    if (task) this.#ends.taken.ref?.();
    this.#ends.sent.postMessage(null);
  }

  /** A channel whose messages come to {@link #next}, each in a task of its own */
  #open(): { readonly sent: MessagePort; readonly taken: NodePort } {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => this.#next();
    const taken: NodePort = port1;
    taken.unref?.();
    return { sent: port2, taken };
  }

  #next(): void {
    this.#since = null;
    const task = this.#tasks.shift();
    if (this.#tasks.every((left) => left === null)) this.#ends?.taken.unref?.();
    task?.();
  }
}

/** The one the parts of a client in one thread share */
export const taskSlicer = new TaskSlicer();
