#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

// @ts-check

/**
 * The command `tsuzuri-check-sequencer`: runs `checkSequencer` with the options a file of JavaScript
 * exports as its default, and prints the report. It exits with
 *
 * - 0 when every check that applies passed, or could not tell
 * - 1 when a check failed
 * - 2 when none failed and the sequencer was not available for some
 * - 3 when it could not start or go on, as the options are wrong
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Bytes, valueToJSON } from '@sakuzu/tabane';
import { checkSequencer } from '@sakuzu/tsuzuri-client/sequencer-check';

/**
 * @typedef {import('@sakuzu/tsuzuri-client/sequencer-check').SequencerReport} SequencerReport
 * @typedef {import('@sakuzu/tsuzuri-client/sequencer-check').CheckResult} CheckResult
 * @typedef {import('@sakuzu/tsuzuri-client/sequencer-check').CheckedExchange} CheckedExchange
 */

const USAGE = 'Usage: tsuzuri-check-sequencer <file of the options> [--only <id>]... [--json]';

/** The most characters of a line of what was exchanged */
const LINE = 160;

/** The exchange in the JSON form of the values @param {CheckedExchange} e */
function toJSON(e) {
  if ('message' in e) return { ...e, message: valueToJSON(e.message) };
  return 'bytes' in e ? { ...e, bytes: valueToJSON(new Bytes(e.bytes)) } : e;
}

/** @param {SequencerReport} report */
function jsonOf(report) {
  const results = report.results.map((r) =>
    r.status === 'failed' ? { ...r, exchange: r.exchange.map(toJSON) } : r,
  );
  return `${JSON.stringify({ ...report, results }, null, 2)}\n`;
}

/** What was exchanged in one line @param {CheckedExchange} e */
function lineOf(e) {
  const start = `${e.connection} ${e.from === 'replica' ? '>' : '<'}`;
  if ('closed' in e) return `${start} the connection ended (${e.closed.code})`;
  if ('bytes' in e) return `${start} a frame that is no message: ${new Bytes(e.bytes)}`;
  const { type, ...members } = e.message;
  const text = `${start} ${String(type).padEnd(9)} ${JSON.stringify(valueToJSON(members))}`;
  return text.length > LINE ? `${text.slice(0, LINE)}...` : text;
}

/** @param {CheckResult} r */
function linesOf(r) {
  const start = `${r.status.padEnd(11)} ${r.id.padEnd(30)} ${r.sections.join(', ').padEnd(11)}`;
  if (r.status === 'notChecked') return [`${start} ${r.cause}: ${r.reason}`];
  if (r.status === 'passed') return [start.trimEnd()];
  const [first = 'nothing', ...rest] = r.exchange.map(lineOf);
  return [
    start.trimEnd(),
    `  expected  ${r.expected}`,
    `  actual    ${r.actual}`,
    `  exchange  ${first}`,
    ...rest.map((line) => `            ${line}`),
  ];
}

/** @param {SequencerReport} report */
function textOf({ results, notCovered }) {
  // What was not asked for is only counted
  const shown = results.filter((r) => r.status !== 'notChecked' || r.cause !== 'notSelected');
  /** @param {CheckResult['status']} status */
  const count = (status) => results.filter((r) => r.status === status).length;
  return [
    ...shown.flatMap(linesOf),
    `${count('passed')} passed, ${count('failed')} failed, ${count('notChecked')} not checked`,
    `not covered by this tool: ${notCovered.join(', ')}`,
    '',
  ].join('\n');
}

/** @param {SequencerReport} report */
function exitCodeOf({ results }) {
  if (results.some((r) => r.status === 'failed')) return 1;
  return results.some((r) => r.status === 'notChecked' && r.cause === 'unavailable') ? 2 : 0;
}

/** The report of the arguments, as it is printed, and the code to exit with */
async function run() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { only: { type: 'string', multiple: true }, json: { type: 'boolean' } },
  });
  const [file, ...others] = positionals;
  if (file === undefined || others.length > 0) throw new Error(USAGE);
  const { default: options } = await import(pathToFileURL(resolve(file)).href);
  if (options === null || typeof options !== 'object') {
    throw new Error(`${file} exports no options as its default`);
  }
  const report = await checkSequencer({ ...options, ...(values.only && { only: values.only }) });
  return { text: values.json ? jsonOf(report) : textOf(report), code: exitCodeOf(report) };
}

/** Says why it could not go on, and exits @param {any} error */
function giveUp(error) {
  const known = error?.name === 'TsuzuriError' || error?.message === USAGE;
  const text = known ? error.message : (error?.stack ?? String(error));
  process.stderr.write(`${text}\n`, () => process.exit(3));
}

// What the functions of the options leave behind: an error nobody waits for, and a promise that
// never settles, with which Node would end as if all were well
process.on('uncaughtException', giveUp);
process.on('beforeExit', () => giveUp('a function of the options never finished'));

// It exits by itself, once all is written: the file of the options may hold a server open
run().then(({ text, code }) => process.stdout.write(text, () => process.exit(code)), giveUp);
