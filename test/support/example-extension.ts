// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The example extension of the vectors (vectors/README.md): it adds to the summary of a shape the
 * member `example`, revisions by names, and a row of a snapshot holds each as the cell
 * `$example.<name>`. Only the cases `multi-polygon-edited` and `point-root` of `snapshot` of
 * `block-rows.json` use it
 */

import type { Extension } from '../../src/extension.js';

const CELL = '$example.';

export const EXAMPLE_EXTENSION: Extension = {
  name: 'example',
  major: 1,
  shapeRevisions: {
    member: 'example',
    cellOf: (name) => `${CELL}${name}`,
    nameOf: (cell) => (cell.startsWith(CELL) ? cell.slice(CELL.length) : undefined),
  },
};
