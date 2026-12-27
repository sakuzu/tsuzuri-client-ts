// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Long work done in tasks of a short time each, so that a page draws and answers its user between
 * them: applying many batches, folding records into columns, reading the files of blocks
 *
 * In a page, the next task is asked for with a message to the thread itself (`MessageChannel`): a
 * timer of 0 ms waits 4 ms once nested, and a whole second in a page no one sees.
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

/** Runs a task after the task of now. One that is `idle` keeps no process of Node */
type Post = (task: () => void, idle: boolean) => void;

/**
 * Node takes the messages of a port one after another in one turn, those sent meanwhile too: its
 * sockets and timers would wait for all the work. What it runs with `setImmediate` they do not
 */
function postOfNode(): Post | null {
  const node = globalThis as { setImmediate?(task: () => void): { unref?(): void } | undefined };
  if (!node.setImmediate) return null;
  // Read at each call: a test may have put a clock of its own in place of it
  return (task, idle) => {
    const immediate = node.setImmediate?.(task);
    if (idle) immediate?.unref?.();
  };
}

/** Each message comes in a task of its own, in the order they are sent */
function postOfPage(): Post {
  const tasks: (() => void)[] = [];
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => tasks.shift()?.();
  return (task) => {
    tasks.push(task);
    port2.postMessage(null);
  };
}

/**
 * Tells work when the task it runs in used its time, and goes on with it in another. What works in
 * one thread shares one ({@link taskSlicer}), as it shares the tasks
 */
export class TaskSlicer {
  readonly #sliceMs: number;
  readonly #getTime: () => number;
  /** When the work of the task of now began (null when none did) */
  #since: number | null = null;
  /** Runs what is posted (made with the first) */
  #later: Post | null = null;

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
    this.#send(() => {}, true);
    return false;
  }

  /** Runs a task after the task of now, which is given its own time */
  post(task: () => void): void {
    this.#send(task, false);
  }

  /** Waits for another task when the task of now used its time */
  async pause(): Promise<void> {
    if (this.isOver) await new Promise<void>((resolve) => this.post(resolve));
  }

  #send(task: () => void, idle: boolean): void {
    this.#later ??= postOfNode() ?? postOfPage();
    this.#later(() => {
      this.#since = null;
      task();
    }, idle);
  }
}

/** The one the parts of a client in one thread share */
export const taskSlicer = new TaskSlicer();
