// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The entry `@sakuzu/tsuzuri-client/sequencer-check`: checks that a sequencer that runs exchanges
 * the messages of the protocol as its document says, over connections of its own
 */

export { checkSequencer } from './sequencer-check/run.js';
export type {
  CheckAccess,
  CheckedExchange,
  CheckOfReport,
  CheckResult,
  CheckSequencerOptions,
  CheckUser,
  NotCheckedCause,
  SequencerReport,
} from './sequencer-check/types.js';
