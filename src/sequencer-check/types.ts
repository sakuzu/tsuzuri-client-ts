// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** The options and the report of `checkSequencer` */

import type { Value } from '@sakuzu/tabane';
import type { Operation } from '../batch.js';
import type { MessageSocket } from '../transport.js';

/**
 * Who a connection of the check is
 *
 * - `writer`: a user who may write, and whom the sequencer verifies
 * - `otherWriter`: another user who may write, verified too
 * - `reader`: a user who may only read
 * - `badCredential`: a credential the sequencer refuses
 */
export type CheckUser = 'writer' | 'otherWriter' | 'reader' | 'badCredential';

/** How a user connects to a document */
export interface CheckAccess {
  /** The address of the WebSocket */
  readonly url: string;
  /** The subprotocols of the WebSocket */
  readonly protocols?: readonly string[];
  /** The credential of the `hello` */
  readonly credential: Value;
}

/** The options of `checkSequencer` */
export interface CheckSequencerOptions {
  /** The schema the documents are of */
  readonly schema: {
    /** Its name */
    readonly name: string;
    /** Its version, `MAJOR.MINOR` */
    readonly version: string;
  };
  /** Makes a document to check with, and gives its id. The check writes to it */
  readonly createDocument: () => string | Promise<string>;
  /**
   * Gives how a user connects to a document (null: there is no such user, and what needs one is not
   * checked). It is called before every connection, so a credential may be short-lived
   */
  readonly getAccess: (
    document: string,
    user: CheckUser,
  ) => CheckAccess | null | Promise<CheckAccess | null>;
  /** Makes operations the document takes: they create the record `id` */
  readonly createOperations: (id: string) => readonly Operation[];
  /** Stops the server at once, as a crash does, and starts it again */
  readonly restart?: () => Promise<void>;
  /**
   * Whether a document may hold batches before the check writes to it. Without it such a document
   * is refused, so that a document in use given by mistake is not written to
   */
  readonly canUseExistingDocument?: boolean;
  /** The ids of the checks to run (all when omitted) */
  readonly only?: readonly string[];
  /** The longest wait for each answer, and for a connection to open (ms; 5 seconds when omitted) */
  readonly timeoutMs?: number;
  /** Opens a WebSocket (that of the runtime when omitted) */
  readonly createSocket?: (url: string, protocols: readonly string[]) => MessageSocket;
}

/** One check of the report */
export interface CheckOfReport {
  /** Its id, `batch.collision` for example */
  readonly id: string;
  /** The sections of the protocol it checks */
  readonly sections: readonly string[];
}

/**
 * Why something was not checked
 *
 * - `notConfigured`: the options do not hold what it needs
 * - `notApplicable`: the `welcome` tells that it does not apply to the sequencer
 * - `unavailable`: the sequencer could not serve the check now
 * - `inconclusive`: the answers agree with the protocol, and do not tell whether the sequencer
 *   keeps what is checked
 * - `welcomeFailed`: the check `hello.welcome` failed
 * - `notSelected`: `only` does not name it
 */
export type NotCheckedCause =
  | 'notConfigured'
  | 'notApplicable'
  | 'unavailable'
  | 'inconclusive'
  | 'welcomeFailed'
  | 'notSelected';

/** Something sent or received on a connection of a check */
export type CheckedExchange = {
  /** The connection of the check, from 0 */
  readonly connection: number;
  /** Who sent it */
  readonly from: 'replica' | 'sequencer';
} & (
  | {
      /** The message, in the readable form, its credential hidden and its long values cut */
      readonly message: Readonly<Record<string, Value>>;
    }
  | {
      /** A frame that is no message */
      readonly bytes: Uint8Array;
    }
  | {
      /** The connection ended */
      readonly closed: {
        /** The code of the WebSocket */
        readonly code: number;
        /** The reason of the WebSocket */
        readonly reason: string;
      };
    }
);

/** What came of one check */
export type CheckResult = CheckOfReport &
  (
    | {
        /** The sequencer did what the protocol says */
        readonly status: 'passed';
      }
    | {
        /** The sequencer did something else */
        readonly status: 'failed';
        /** What the protocol says */
        readonly expected: string;
        /** What came */
        readonly actual: string;
        /** The last things sent and received, in their order */
        readonly exchange: readonly CheckedExchange[];
      }
    | {
        /** It was not checked */
        readonly status: 'notChecked';
        /** Why */
        readonly cause: NotCheckedCause;
        /** The cause in words */
        readonly reason: string;
      }
  );

/** The report of `checkSequencer` */
export interface SequencerReport {
  /** The version of the protocol the checks are of */
  readonly protocol: string;
  /** The capabilities the `welcome` named */
  readonly capabilities: readonly string[];
  /** Every check, in the order of the document of the tool */
  readonly results: readonly CheckResult[];
  /** What this tool does not check */
  readonly notCovered: readonly string[];
}
