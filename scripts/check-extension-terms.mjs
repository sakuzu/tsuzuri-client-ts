// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

// Checks that the source of the package and its build hold none of the words of the extensions of
// the protocol in scripts/extension-terms.local.json, a list a maintainer keeps outside the
// repository (git ignores it), as a list in the repository would itself name them. Without the
// list there is nothing to check, and the script says so. The words are looked for in every token
// of a file (cut as scripts/check-neutral.mjs cuts them), and the substrings in its text as it is.
// The build (`dist`) is read when it is there. Prints each hit as file:line:word and their number,
// and exits 1 when there is one.
//
// Usage: node scripts/check-extension-terms.mjs

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { hitsOf } from './check-neutral.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const LIST = 'scripts/extension-terms.local.json';
const DIRS = ['src', 'dist'];

/** The files under a directory, recursively, sorted */
function filesOf(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...filesOf(path));
    else out.push(path);
  }
  return out;
}

function main() {
  if (!existsSync(join(ROOT, LIST))) {
    console.log(`extension terms: skipped (no ${LIST})`);
    return;
  }
  const list = JSON.parse(readFileSync(join(ROOT, LIST), 'utf8'));
  const terms = { words: list.words, proseWords: [], substrings: list.substrings };
  let count = 0;
  let files = 0;
  let all = 0;
  for (const dir of DIRS) {
    for (const path of filesOf(join(ROOT, dir))) {
      const text = readFileSync(path, 'utf8');
      if (text.includes('\0')) continue;
      all++;
      const shown = relative(ROOT, path);
      const hits = hitsOf(shown, text, terms);
      if (hits.length > 0) files++;
      for (const h of hits) console.log(`${shown}:${h.line}:${h.word}`);
      count += hits.length;
    }
  }
  if (count > 0) {
    console.error(`extension terms: ${count} hits in ${files} of ${all} files`);
    process.exit(1);
  }
  console.log(`extension terms: ok (${all} files)`);
}

main();
