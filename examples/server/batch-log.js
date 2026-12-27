// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

// @ts-check

/**
 * The batches of one document in one file, in the order of their serials. Each is written as a head
 * and its bytes. The head is the length of the bytes (4 bytes), their SHA-256 (32 bytes), and the
 * start of the SHA-256 of these two (4 bytes): a length that is damaged is told from a batch written
 * in part
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { decodeBatch, encodeBatch } from '@sakuzu/tsuzuri-client';

/**
 * @typedef {import('@sakuzu/tsuzuri-client').SequencedBatch & {
 *   acceptedAt: number, user?: { id: string, verified: boolean },
 * }} KeptBatch A batch with what the sequencer added to it (6.2): no user for a batch of a server
 */

const HEAD = 40;

/** @param {Uint8Array} bytes */
const sha256 = (bytes) => createHash('sha256').update(bytes).digest();

/** @param {Uint8Array} body */
function headOf(body) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const start = Buffer.concat([length, sha256(body)]);
  return Buffer.concat([start, sha256(start).subarray(0, 4)]);
}

/**
 * Reads the batch at a place of a file: its bytes and where the next begins, or null when a crash
 * left it written in part, which only the last can be. Throws when the file is damaged there: what
 * follows may be batches that were accepted
 *
 * @param {Buffer} bytes @param {number} at
 */
function readAt(bytes, at) {
  const head = bytes.subarray(at, at + HEAD);
  if (head.length < HEAD) return null;
  if (!sha256(head.subarray(0, 36)).subarray(0, 4).equals(head.subarray(36))) {
    // A file can grow before its bytes are written: the rest of it is then zeros
    if (bytes.subarray(at + HEAD).every((b) => b === 0)) return null;
    throw new Error(`the head at the byte ${at} is damaged`);
  }
  const next = at + HEAD + head.readUInt32BE(0);
  if (next > bytes.length) return null;
  const body = bytes.subarray(at + HEAD, next);
  if (sha256(body).equals(head.subarray(4, 36))) return { body, next };
  if (next === bytes.length) return null;
  throw new Error(`the batch at the byte ${at} is damaged`);
}

export class BatchLog {
  /**
   * The batches kept: that of the serial n is at n - 1
   *
   * @type {KeptBatch[]}
   */
  batches = [];
  /** The number of bytes of each @type {number[]} */
  sizes = [];
  #file;
  /** Where the last batch ends */
  #end = 0;

  /** @param {string} path */
  constructor(path) {
    this.#file = openSync(path, 'a+');
    try {
      const bytes = readFileSync(path);
      while (this.#end < bytes.length) {
        const read = readAt(bytes, this.#end);
        if (!read) break;
        this.batches.push(/** @type {KeptBatch} */ (decodeBatch(read.body)));
        this.sizes.push(read.body.length);
        this.#end = read.next;
      }
      if (this.#end < bytes.length) {
        // Nobody was told of a batch written in part. Its bytes are kept beside, for you to look at
        const dropped = `${path}.dropped-${Date.now()}`;
        console.error(`The end of ${path}, from the byte ${this.#end}, is moved to ${dropped}`);
        writeFileSync(dropped, bytes.subarray(this.#end));
        ftruncateSync(this.#file, this.#end);
      }
      fsyncSync(this.#file);
      // The name of a new file is kept by its directory
      const directory = openSync(dirname(path), 'r');
      fsyncSync(directory);
      closeSync(directory);
    } catch (error) {
      closeSync(this.#file);
      throw error;
    }
  }

  /** The number of bytes of the file */
  get bytes() {
    return this.#end;
  }

  /**
   * Keeps a batch: when this returns, the batch survives a crash. When it throws, whether the file
   * holds the batch is not known: close the log and read it again
   *
   * @param {KeptBatch} batch
   */
  append(batch) {
    const body = encodeBatch(batch);
    try {
      writeFileSync(this.#file, Buffer.concat([headOf(body), body]));
      fsyncSync(this.#file);
    } catch (error) {
      // Take back what was written of it, so that a full disk does not keep the file from opening
      ftruncateSync(this.#file, this.#end);
      throw error;
    }
    this.batches.push(batch);
    this.sizes.push(body.length);
    this.#end += HEAD + body.length;
  }

  close() {
    closeSync(this.#file);
  }
}
