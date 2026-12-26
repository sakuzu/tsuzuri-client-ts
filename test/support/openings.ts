// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The forms a connection opens a document in: as the connection does when the product gives
 * nothing, and into a state in memory the product makes (`openDocument`). A test of a snapshot
 * runs in both, and expects the same of both
 */

import type { ConnectionOptions } from '../../src/connection.js';
import type { Schema } from '../../src/schema.js';
import {
  checkSharedRows,
  putSharedBlock,
  putSnapshotBlock,
  snapshotState,
} from '../../src/snapshot.js';
import { MemoryRulesState } from '../../src/store.js';

export const OPENINGS = ['by the connection', 'by the product'] as const;

export type OpeningForm = (typeof OPENINGS)[number];

/** The options of a connection that opens a document in a form */
export function openingOptions(
  form: OpeningForm,
  schema: Schema,
): Pick<ConnectionOptions, 'openDocument'> {
  if (form === 'by the connection') return {};
  return {
    openDocument: (snapshot) => {
      const state = snapshot ? snapshotState(snapshot, schema) : new MemoryRulesState();
      return {
        putBlock: (block, rowBlocks) => putSnapshotBlock(state, schema, block, rowBlocks),
        ...(snapshot && {
          putSharedBlock: (block, pages) => putSharedBlock(state, schema, snapshot, block, pages),
        }),
        finish: () => {
          if (snapshot) checkSharedRows(state, snapshot);
          return state;
        },
      };
    },
  };
}
