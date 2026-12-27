// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

// Checks that every source file tracked by git starts with the two SPDX lines that name the
// copyright holder and the license, in the form of the REUSE specification:
//
//   // SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
//   // SPDX-License-Identifier: Apache-2.0
//
// Usage: node scripts/spdx.mjs

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const HEADER = [
  '// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi',
  '// SPDX-License-Identifier: Apache-2.0',
].join('\n');
const CODE = /\.(ts|mts|cts|js|mjs|cjs|go)$/;

/** A command says first what runs it */
const startsWithHeader = (text) => text.replace(/^#!\/usr\/bin\/env node\n/, '').startsWith(HEADER);

const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
  cwd: ROOT,
  encoding: 'utf8',
})
  .split('\n')
  .filter((f) => CODE.test(f) && !f.includes('/dist/'));

const missing = files.filter((f) => !startsWithHeader(readFileSync(join(ROOT, f), 'utf8')));
if (missing.length > 0) {
  console.error('spdx: files without the SPDX header:');
  for (const f of missing) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`spdx: ok (${files.length} files)`);
