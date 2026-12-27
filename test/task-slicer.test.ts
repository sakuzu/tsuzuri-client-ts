// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskSlicer } from '../src/task-slicer.js';

/** A clock moved by hand */
class Clock {
  now = 0;
  readonly getTime = () => this.now;
}

afterEach(() => vi.unstubAllGlobals());

describe('the slicer of tasks', () => {
  it('tells when the task of now used its time, counted from the first time it is asked', async () => {
    const clock = new Clock();
    const slicer = new TaskSlicer({ getTime: clock.getTime });
    clock.now = 1000;
    expect(slicer.isOver).toBe(false);
    clock.now += 49;
    expect(slicer.isOver).toBe(false);
    clock.now += 1;
    expect(slicer.isOver).toBe(true);
    // Another task has its own time, whether it asked for one or not
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(slicer.isOver).toBe(false);
  });

  it('runs what is posted in the order given, each in a task of its own time', async () => {
    const clock = new Clock();
    const slicer = new TaskSlicer({ sliceMs: 10, getTime: clock.getTime });
    const seen: string[] = [];
    slicer.isOver;
    clock.now += 10;
    const done = new Promise<void>((resolve) => {
      for (const name of ['a', 'b', 'c']) {
        slicer.post(() => {
          seen.push(`${name} ${slicer.isOver}`);
          clock.now += 10;
          queueMicrotask(() => seen.push(`after ${name} ${slicer.isOver}`));
          if (name === 'c') queueMicrotask(resolve);
        });
      }
    });
    expect(seen).toEqual([]);
    await done;
    expect(seen).toEqual([
      'a false',
      'after a true',
      'b false',
      'after b true',
      'c false',
      'after c true',
    ]);
  });

  it('lets the timers and the sockets of Node run between two tasks', async () => {
    const slicer = new TaskSlicer({ sliceMs: 0 });
    let timers = 0;
    const count = setInterval(() => timers++, 1);
    const start = performance.now();
    for (let i = 0; i < 20; i++) {
      await slicer.pause();
      const until = performance.now() + 3;
      while (performance.now() < until);
    }
    clearInterval(count);
    expect(performance.now() - start).toBeGreaterThan(50);
    // One in each of the tasks, but those a slow machine joined
    expect(timers).toBeGreaterThan(5);
  });

  it('runs the tasks of a page, which has no setImmediate, by messages', async () => {
    vi.stubGlobal('setImmediate', undefined);
    const clock = new Clock();
    const slicer = new TaskSlicer({ sliceMs: 10, getTime: clock.getTime });
    const seen: string[] = [];
    slicer.isOver;
    clock.now += 10;
    expect(slicer.isOver).toBe(true);
    await new Promise<void>((resolve) => {
      slicer.post(() => {
        seen.push(`a ${slicer.isOver}`);
        slicer.post(() => {
          seen.push('c');
          resolve();
        });
      });
      slicer.post(() => seen.push('b'));
    });
    expect(seen).toEqual(['a false', 'b', 'c']);
  });

  it('waits for another task only once the time is used', async () => {
    const clock = new Clock();
    const slicer = new TaskSlicer({ getTime: clock.getTime });
    let tasks = 0;
    const count = setInterval(() => tasks++, 0);
    await slicer.pause();
    await slicer.pause();
    expect(tasks).toBe(0);
    clock.now += 50;
    await slicer.pause();
    expect(slicer.isOver).toBe(false);
    clearInterval(count);
  });

  it('does not keep a process of Node once nothing is posted', () => {
    const slicer = JSON.stringify(new URL('../src/task-slicer.ts', import.meta.url).href);
    const script = `
      const { TaskSlicer } = await import(${slicer});
      const slicer = new TaskSlicer({ sliceMs: 0 });
      for (let i = 0; i < 3; i++) await slicer.pause();
      slicer.isOver;
      console.log('done');
    `;
    const run = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', script],
      { timeout: 10_000, encoding: 'utf8' },
    );
    expect(run.stdout.trim()).toBe('done');
    expect(run.status).toBe(0);
  });
});
