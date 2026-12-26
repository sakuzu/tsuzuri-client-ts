// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The one error of the package: every function and method that fails throws a
 * {@link TsuzuriError} whose code says why
 */

/**
 * Why a {@link TsuzuriError} was thrown
 *
 * - `invalidInput`: an argument is not what the function takes (a writer id, a number of a
 *   record, a key)
 * - `keyTooLong`: no key under the limit of a key is left between two keys, so the keys around
 *   them are to be made again (`spreadKeys`)
 * - `invalidSchema`: a schema is not well formed
 * - `invalidSummary`: a summary does not describe a state
 * - `invalidCompactForm`: a value has no compact form, or a compact form is not one
 * - `blockRow`: a record cannot be a row of a block, or a row a record (`details.reason` says
 *   why)
 * - `environment`: the rules cannot read a block or a snapshot a batch needs
 * - `outOfOrder`: a batch is applied out of the order of the serials
 * - `skipped`: a batch would be skipped whole even now, so it is not made (`details.reason` and
 *   `details.operation` say why and where)
 * - `invalidState`: a state breaks what the rules keep (a cycle of places)
 * - `schema`: a batch moves the document to a major version of the schema the replica is not of
 *   (a `migrate`): the replica applies no batch from it on, as the sequencer closes it with
 *   `schema` (the protocol, section 7.4)
 * - `extensionMissing`: the schema of a document needs an extension this implementation does not
 *   have at the major version it names (the protocol, section 22)
 * - `limit`: what is to be sent would be over a limit the sequencer told (`details.limit` and
 *   `details.bytes` say which and how many)
 */
export type TsuzuriErrorCode =
  | 'invalidInput'
  | 'keyTooLong'
  | 'invalidSchema'
  | 'invalidSummary'
  | 'invalidCompactForm'
  | 'blockRow'
  | 'environment'
  | 'outOfOrder'
  | 'skipped'
  | 'invalidState'
  | 'schema'
  | 'extensionMissing'
  | 'limit';

/** More about the cause of a {@link TsuzuriError} */
export interface TsuzuriErrorDetails {
  /**
   * Why a record cannot be a row of a block (`blockRow`, a `BlockRowReason`), or why a batch
   * would be skipped whole (`skipped`, a `SkipReason`)
   */
  readonly reason?: string;
  /** The index of the record of an import that cannot be a row (`blockRow`, of an import) */
  readonly record?: number;
  /** The index of the operation the batch would be skipped at (`skipped`) */
  readonly operation?: number;
  /**
   * The operations of a write split into batches made before the batch that would be skipped whole
   * (`skipped`, when it is not the first)
   */
  readonly made?: number;
  /** The limit the sequencer told, in bytes (`limit`) */
  readonly limit?: number;
  /** The bytes what was to be sent would take (`limit`) */
  readonly bytes?: number;
}

/** The error of the package */
export class TsuzuriError extends Error {
  /** Why it was thrown */
  readonly code: TsuzuriErrorCode;
  /** More about the cause */
  readonly details?: TsuzuriErrorDetails;

  /**
   * @param code - Why it is thrown
   * @param message - A description in English, for logs
   * @param details - More about the cause
   */
  constructor(code: TsuzuriErrorCode, message: string, details?: TsuzuriErrorDetails) {
    super(message);
    this.name = 'TsuzuriError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}
