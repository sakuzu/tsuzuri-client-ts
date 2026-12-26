// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** The rows of a block held as a list, read one at a time (the tests give their rows so) */

import type { Value } from '@sakuzu/tabane';
import type { BlockRows } from '../../src/index.js';

/** The rows of a list as the rows of a block (undefined for none) */
export function blockRowsOf(
  rows: readonly Readonly<Record<string, Value>>[] | undefined,
): BlockRows | undefined {
  if (!rows) return undefined;
  return { count: rows.length, getRow: (index) => rows[index] as Readonly<Record<string, Value>> };
}
