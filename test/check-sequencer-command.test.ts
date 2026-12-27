// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The command `tsuzuri-check-sequencer`, over the package built into a directory of its own: the
 * `dist` of the repository may be read by others meanwhile
 */

import { execFile, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import config from '../examples/server/check.config.mjs';
import type { SequencerReport } from '../src/sequencer-check.js';
import { MessageCodec } from '../src/wire.js';
import { type ExampleServer, startExampleServer } from './support/example-server.js';

/** What a sequencer that takes no connection now sends */
const CLOSING_FULL = new MessageCodec().encode({
  type: 'closing',
  reason: 'full',
  retryable: true,
});

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// The server waits for the disk at every batch, and no test here crashes a machine: without this, the
// tests that run at the same time wait for the disk, too
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  fsyncSync: () => {},
}));

let directory: string;
let server: ExampleServer;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'tsuzuri-command-'));
  for (const name of ['package.json', 'bin']) {
    cpSync(join(ROOT, name), join(directory, name), { recursive: true });
  }
  symlinkSync(join(ROOT, 'node_modules'), join(directory, 'node_modules'));
  const tsc = join(ROOT, 'node_modules/typescript/bin/tsc');
  const outDir = join(directory, 'dist');
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json', '--outDir', outDir], {
    cwd: ROOT,
  });
  server = await startExampleServer();
}, 120_000);

afterAll(async () => {
  await server?.close();
  rmSync(directory, { recursive: true, force: true });
});

/** Runs the command with the options of the example, with some changed, for the server that runs */
function run(changes: string, ...args: string[]) {
  const file = fileOf(
    'check.config.mjs',
    `const getAccess = (document, user) => {
  const access = config.getAccess(document, user);
  return access && { ...access, url: ${JSON.stringify(server.url)} };
};
// The options hold something open, as a server they started
setInterval(() => {}, 1000);
export default { ...config, getAccess, ${changes} };
`,
  );
  return runFile(file, ...args);
}

/** A file of options over those of the example */
function fileOf(name: string, code: string): string {
  const file = join(directory, name);
  const example = resolve(ROOT, 'examples/server/check.config.mjs');
  writeFileSync(file, `import config from ${JSON.stringify(example)};\n${code}\n`);
  return file;
}

function runFile(...args: string[]) {
  return new Promise<{ code: unknown; out: string; err: string }>((done) => {
    const command = join(directory, 'bin/check-sequencer.js');
    execFile(process.execPath, [command, ...args], (error, out, err) =>
      done({ code: error ? error.code : 0, out, err }),
    );
  });
}

describe('tsuzuri-check-sequencer', () => {
  it('prints the checks, and exits with 0 when none failed', async () => {
    const { code, out, err } = await run(
      '',
      '--only',
      'batch.sentAgain',
      '--only',
      'batch.readOnly',
    );
    expect(err).toBe('');
    expect(out).toMatch(/^passed +hello\.welcome +11\.3$/m);
    expect(out).toMatch(/^passed +batch\.sentAgain +11\.5$/m);
    expect(out).toMatch(/^notChecked +batch\.readOnly +11\.6 +notConfigured: no `reader`$/m);
    expect(out).toMatch(/^2 passed, 0 failed, 38 not checked$/m);
    expect(out).toMatch(/^not covered by this tool: snapshots, /m);
    expect(out).not.toContain('batch.serials');
    expect(code).toBe(0);
  });

  it('exits with 1 when a check failed, and tells what was exchanged', async () => {
    // The document is of another schema than the options say
    const changes = "schema: { name: 'example.other', version: '1.0' }";
    const text = await run(changes);
    expect(text.code).toBe(1);
    expect(text.out).toMatch(/^failed +hello\.welcome/m);
    expect(text.out).toMatch(/^ {2}exchange {2}0 > hello/m);
    expect(text.out).toMatch(/^ {12}0 < closing .*schema/m);
    expect(text.out).not.toContain('token-of');

    const json = await run(changes, '--json');
    expect(json.code).toBe(1);
    const report = JSON.parse(json.out) as SequencerReport;
    expect(report.results).toHaveLength(40);
    expect(report.results[0]).toMatchObject({ id: 'hello.welcome', status: 'failed' });
    expect(json.out).toContain('(hidden)');
    expect(json.out).not.toContain('token-of');
  });

  it('exits with 2 when the sequencer was not available', async () => {
    const { code, out } = await run(`
      createSocket: (url, protocols) => {
        const socket = new WebSocket(url, protocols);
        // The bytes of {type: 'closing', reason: 'full', retryable: true} in the compact form
        const closing = new Uint8Array(${JSON.stringify([...CLOSING_FULL])});
        const outer = { send: (b) => socket.send(b), close: (c, r) => socket.close(c, r) };
        socket.binaryType = 'arraybuffer';
        socket.onopen = (e) => outer.onopen(e);
        socket.onclose = (e) => outer.onclose(e);
        socket.onmessage = () => outer.onmessage({ data: closing.buffer });
        return outer;
      }`);
    expect(out).toMatch(/^notChecked +hello\.welcome +11\.3 +unavailable: .*full/m);
    expect(code).toBe(2);
  });

  it('exits with 3 when it cannot start, and says why', async () => {
    const wrong = await run('', '--only', 'no.such');
    expect(wrong).toMatchObject({ code: 3, out: '' });
    expect(wrong.err).toBe('no check has the id no.such\n');
    expect(await runFile()).toMatchObject({ code: 3, err: expect.stringMatching(/^Usage: /) });
    expect(await runFile(join(directory, 'not-there.mjs'))).toMatchObject({
      code: 3,
      err: expect.stringContaining('not-there.mjs'),
    });
    const thrown = await run("createDocument: () => { throw new Error('no document today'); }");
    expect(thrown).toMatchObject({
      code: 3,
      err: expect.stringContaining('no document today'),
    });
  });

  it('exits with 3 when a function of the options leaves it unfinished', async () => {
    const never = await runFile(
      fileOf(
        'never.mjs',
        'export default { ...config, createDocument: () => new Promise(() => {}) };',
      ),
    );
    expect(never).toMatchObject({
      code: 3,
      out: '',
      err: expect.stringContaining('never finished'),
    });
    const spawns = `import { spawn } from 'node:child_process';
const createDocument = () => {
  spawn('/no/such/server');
  return new Promise((resolve) => setTimeout(resolve, 5000, 'x'));
};
export default { ...config, createDocument };`;
    expect(await runFile(fileOf('spawns.mjs', spawns))).toMatchObject({
      code: 3,
      out: '',
      err: expect.stringContaining('/no/such/server'),
    });
  });

  it('has an example of its options for the server of the example', () => {
    expect(config.getAccess('', 'writer')).toMatchObject({ url: 'ws://127.0.0.1:8787' });
  });
});
