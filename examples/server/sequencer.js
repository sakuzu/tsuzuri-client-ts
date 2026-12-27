// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

// @ts-check

/**
 * A small sequencer of the Tsuzuri protocol, for one process: it numbers the batches of each
 * document, keeps them in a file and hands them to the replicas. It knows nothing of WebSockets
 * (`server.js` does), and does not apply the operations: the replicas do.
 *
 * It has no presence, no blocks of imports, no snapshots and no jobs of a server. `docs/server.md`
 * tells how it works and what to add. The numbers in the comments are the sections of the protocol
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { decodeCanonicalValue, encodeCanonicalValue } from '@sakuzu/tabane';
import {
  batchDigest,
  compactMessage,
  FIXED_WRITER,
  isSameMajor,
  isServerWriter,
  isWriterId,
  readableMessage,
  WriterTable,
} from '@sakuzu/tsuzuri-client';
import { BatchLog } from './batch-log.js';

/**
 * @typedef {import('@sakuzu/tabane').ValueObject} ValueObject
 * @typedef {import('@sakuzu/tsuzuri-client').Batch} Batch
 * @typedef {import('@sakuzu/tsuzuri-client').Operation} Operation
 * @typedef {import('./batch-log.js').KeptBatch} KeptBatch
 * @typedef {Record<string, any>} Message
 */

/**
 * @typedef {object} Socket What a connection needs of a WebSocket
 * @property {(bytes: Uint8Array) => void} send Sends a binary frame
 * @property {() => void} close Closes it, after the frames sent before
 */

/**
 * @typedef {object} Access What a user may do with a document
 * @property {string} user The id of the user, not empty
 * @property {boolean} [readOnly] Whether the user may only read
 */

/**
 * @typedef {object} SequencerOptions
 * @property {string} directory Where the files of the documents are
 * @property {{ name: string, version: string }} schema The schema of every document
 * @property {Operation[]} [firstOperations] What the first batch of
 *   a new document writes, such as a record of settings (none when omitted)
 * @property {(credential: unknown, document: string) => Promise<Access | null> | Access | null}
 *   authenticate Who a credential is of, and what they may do with a document (null: refused)
 * @property {number} [batchBytes] The most bytes of the message of a batch (1 MiB when omitted)
 * @property {number} [documentBytes] The bytes of the file of a document above which it takes no more
 *   batches (1.75 GiB when omitted: Node reads a file whole up to 2 GiB)
 */

const DOCUMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The most batches, and bytes of them, sent in one message when a replica catches up */
const BATCHES_OF_MESSAGE = 200;
const BYTES_OF_MESSAGE = 4 * 2 ** 20;

/** The writer of a server that writes the first batch of a document (3.1) */
const FIRST_WRITER = '8000000000000';

/** @param {unknown} v */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {unknown} v @param {number} least */
const isNumber = (v, least) => Number.isSafeInteger(v) && Number(v) >= least;

/** Whether a value is the id of a writer of a client (3.1) @param {unknown} v */
const isClientWriter = (v) =>
  typeof v === 'string' && isWriterId(v) && !isServerWriter(v) && v !== FIXED_WRITER;

/** @param {unknown} v */
const isListOfWriters = (v) =>
  Array.isArray(v) && v.every(isClientWriter) && new Set(v).size === v.length;

/** Whether a message is a hello (11.2) @param {Message} m */
const isHello = (m) =>
  m.type === 'hello' &&
  typeof m.protocol === 'string' &&
  typeof m.document === 'string' &&
  DOCUMENT_ID.test(m.document) &&
  isClientWriter(m.writer) &&
  (m.adopt === undefined || isListOfWriters(m.adopt)) &&
  isNumber(m.seen, 0) &&
  isObject(m.schema) &&
  typeof m.schema.name === 'string' &&
  typeof m.schema.version === 'string';

/** Whether a batch has the form a writer sends (6.1) @param {Message} m */
const isBatch = (m) =>
  isClientWriter(m.writer) &&
  isNumber(m.batchNumber, 1) &&
  isNumber(m.seen, 0) &&
  typeof m.purpose === 'string' &&
  Array.isArray(m.operations) &&
  m.operations.every((o) => isObject(o) && typeof o.type === 'string') &&
  (m.time === undefined || typeof m.time === 'number') &&
  // A number nobody gave a name (11.8). One in an operation is found by `canBeSent`
  !Object.keys(m).some((name) => /^(0|[1-9]\d{0,8})$/.test(name)) &&
  (m.previousWriters === undefined ||
    (isListOfWriters(m.previousWriters) &&
      m.previousWriters.length > 0 &&
      !m.previousWriters.includes(m.writer)));

/**
 * Whether the message that hands a batch to the replicas can be written (6.1). A batch that could be
 * read may be one that cannot: it has a member of a number nobody gave, say, or an operation too
 * deep for `batches`. Once kept, it would keep every replica from opening the document
 *
 * @param {KeptBatch} batch
 */
function canBeSent(batch) {
  try {
    writeMessage({ type: 'batches', batches: [batch] }, new WriterTable());
    return true;
  } catch {
    return false;
  }
}

/** @param {Message} message @param {WriterTable} writers */
const writeMessage = (message, writers) =>
  encodeCanonicalValue(compactMessage(/** @type {ValueObject} */ (message), writers));

/** What a client may not write here: only a server writes the first two, and this one has no blocks */
const NOT_TAKEN = new Set(['replace', 'migrate', 'attach']);

/** The batches of one document, and the connections that have it open */
class Document {
  /** @type {Set<Connection>} */
  connections = new Set();
  /**
   * What tells a batch sent again: the digest and the serial of each, by writer and number
   *
   * @type {Map<string, { digest: string, serial: number }>}
   */
  #taken = new Map();
  /**
   * The highest number taken of each writer, and the user who wrote its first batch (none for a
   * writer of a server)
   *
   * @type {Map<string, { highest: number, user: string | undefined }>}
   */
  #writers = new Map();
  /** Whether it was told that the document takes no more batches */
  toldFull = false;
  #log;

  /** @param {string} id @param {string} path @param {Operation[]} firstOperations */
  constructor(id, path, firstOperations) {
    this.id = id;
    this.#log = new BatchLog(path);
    for (const batch of this.#log.batches) this.#index(batch);
    if (this.serial > 0 || firstOperations.length === 0) return;
    try {
      this.#begin(firstOperations);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  get serial() {
    return this.#log.batches.length;
  }

  /** The number of bytes of its file */
  get bytes() {
    return this.#log.bytes;
  }

  /** The batches after a serial, in parts that are each one message @param {number} serial */
  *batchesAfter(serial) {
    const { batches, sizes } = this.#log;
    for (let start = serial, end = serial; start < batches.length; start = end) {
      let bytes = 0;
      do bytes += sizes[end++] ?? 0;
      while (
        end < batches.length &&
        end - start < BATCHES_OF_MESSAGE &&
        bytes + (sizes[end] ?? 0) <= BYTES_OF_MESSAGE
      );
      yield batches.slice(start, end);
    }
  }

  /** @param {string} writer */
  ownerOf(writer) {
    return this.#writers.get(writer)?.user;
  }

  /** @param {string} writer */
  highestOf(writer) {
    return this.#writers.get(writer)?.highest ?? 0;
  }

  /** @param {Batch} batch */
  taken(batch) {
    return this.#taken.get(`${batch.writer}/${batch.batchNumber}`);
  }

  /** Keeps a batch, whose serial is the next @param {KeptBatch} batch */
  append(batch) {
    this.#log.append(batch);
    this.#index(batch);
  }

  close() {
    this.#log.close();
  }

  /**
   * Writes the first batch of a new document, which is of the server and of no user. A process that
   * stopped before the batch was kept left an empty file, and the next one writes it
   *
   * @param {Operation[]} operations
   */
  #begin(operations) {
    /** @type {KeptBatch} */
    const batch = {
      writer: FIRST_WRITER,
      batchNumber: 1,
      seen: 0,
      purpose: 'setup',
      operations,
      serial: 1,
      acceptedAt: Date.now(),
    };
    if (!canBeSent(batch)) throw new Error('the first operations cannot be sent');
    this.append(batch);
  }

  /** @param {KeptBatch} batch */
  #index(batch) {
    const { writer, batchNumber, serial } = batch;
    const digest = Buffer.from(batchDigest(batch)).toString('hex');
    this.#taken.set(`${writer}/${batchNumber}`, { digest, serial });
    const user = this.ownerOf(writer) ?? batch.user?.id;
    this.#writers.set(writer, { highest: batchNumber, user });
  }
}

/** One connection of a replica */
class Connection {
  open = true;
  user = '';
  /** The writer of the replica, and those it adopts @type {string[]} */
  writers = [];
  /** The writers it named and may not write as @type {Set<string>} */
  inUse = new Set();
  /** @type {Document | null} */
  #document = null;
  #readOnly = false;
  #sequencer;
  #socket;
  // The writers each side named so far, which the messages give as numbers (11.8)
  #received = new WriterTable();
  #sent = new WriterTable();
  /** @type {Promise<void>} */
  #work = Promise.resolve();

  /** @param {Sequencer} sequencer @param {Socket} socket */
  constructor(sequencer, socket) {
    this.#sequencer = sequencer;
    this.#socket = socket;
  }

  /** Takes a binary frame, after those before it @param {Uint8Array} bytes */
  receive(bytes) {
    this.#work = this.#work.then(async () => {
      if (!this.open) return;
      try {
        await this.#take(bytes);
      } catch (error) {
        // A frame that is no message of the protocol closes the connection (11.1)
        console.error('A connection is closed:', error);
        this.end();
      }
    });
    return this.#work;
  }

  /** The connection ended, by either side */
  end() {
    if (!this.open) return;
    this.open = false;
    this.#socket.close();
    this.#sequencer.left(this, this.#document);
  }

  /** Ends the connection, and tells why (11.4) @param {string} reason @param {boolean} retryable */
  closeWith(reason, retryable) {
    this.send({ type: 'closing', reason, retryable });
    this.end();
  }

  /** @param {Message} message */
  send(message) {
    if (!this.open) return;
    this.#socket.send(writeMessage(message, this.#sent));
  }

  /** @param {Uint8Array} bytes */
  async #take(bytes) {
    /** @type {Message} */
    const message = readableMessage(
      /** @type {ValueObject} */ (decodeCanonicalValue(bytes)),
      this.#received,
    );
    if (!this.#document) return this.#hello(message);
    if (message.type === 'batch') this.#batch(this.#document, message, bytes.length);
    else if (message.type === 'catchUp') this.#catchUp(this.#document, message.serial);
    // A message of a type it does not know is ignored (11.1)
  }

  /** @param {Message} hello */
  async #hello(hello) {
    const { schema, authenticate, batchBytes } = this.#sequencer;
    if (!isHello(hello)) return this.closeWith('invalid', false);
    if (!hello.protocol.startsWith('tsuzuri/1.')) return this.closeWith('protocol', false);
    let access;
    try {
      access = await authenticate(hello.credential, hello.document);
    } catch (error) {
      console.error('A credential could not be checked:', error);
      return this.closeWith('unavailable', true);
    }
    if (!this.open) return;
    if (!access) return this.closeWith('credential', false);
    if (!isSameMajor(schema, hello.schema)) return this.closeWith('schema', false);

    // From here on nothing waits: no other connection comes in between
    const document = this.#sequencer.openDocument(hello.document);
    if (!document) return this.closeWith('unavailable', true);
    this.user = access.user;
    this.#readOnly = access.readOnly ?? false;
    this.#document = document;
    const holders = this.#nameWriters(document, hello.writer, hello.adopt ?? []);
    if (!holders) return this.closeWith('writerInUse', true);
    document.connections.add(this);
    // The same user connects again, or opened a copy: the connection before gives way
    for (const holder of holders) holder.closeWith('writerInUse', true);
    this.send({
      type: 'welcome',
      protocol: 'tsuzuri/1.0',
      serial: document.serial,
      snapshot: null,
      capabilities: ['textMerge'],
      limits: { batchBytes, recordBytes: 0, records: 0, presenceBytes: 0 },
      durable: true,
      readOnly: this.#readOnly,
    });
    this.#catchUp(document, hello.seen);
  }

  /**
   * Decides the writers a hello names (11.5): one connection at a time writes as a writer, and a
   * writer belongs to the user who wrote its first batch. Gives the connections that hold one of
   * them now, or null when this one is not taken in
   *
   * @param {Document} document @param {string} writer @param {string[]} adopt
   */
  #nameWriters(document, writer, adopt) {
    /** @param {string} w */
    const isOfAnother = (w) => (document.ownerOf(w) ?? this.user) !== this.user;
    if (isOfAnother(writer)) return null;
    const writers = [...new Set([writer, ...adopt.filter((w) => !isOfAnother(w))])];
    const inUse = new Set(adopt.filter(isOfAnother));
    /** @type {Set<Connection>} */
    const holders = new Set();
    for (const other of document.connections) {
      for (const w of writers) {
        if (!other.writers.includes(w)) continue;
        if (other.user !== this.user) return null;
        if (other.inUse.has(w)) continue;
        holders.add(other);
        inUse.add(w);
      }
    }
    this.writers = writers;
    this.inUse = inUse;
    return holders;
  }

  /** Sends the batches after a serial (12) @param {Document} document @param {unknown} serial */
  #catchUp(document, serial) {
    if (!isNumber(serial, 0)) throw new Error('the serial of a catchUp is not one');
    let after = Number(serial);
    if (after > document.serial) {
      // The replica has more than the log, as after a backup was put back: it starts again
      this.send({ type: 'reset', snapshot: null });
      after = 0;
    }
    for (const batches of document.batchesAfter(after)) this.send({ type: 'batches', batches });
  }

  /** Takes a batch (11.5) @param {Document} document @param {Message} message @param {number} size */
  #batch(document, message, size) {
    const { writer, batchNumber, seen, purpose, operations, previousWriters, time } = message;
    if (typeof writer !== 'string' || !isNumber(batchNumber, 0)) {
      throw new Error('a batch does not name its writer and its number');
    }
    /** Refuses the batch, for good unless `more` says so (11.6) @param {string} reason @param {Message} [more] */
    const refuse = (reason, more) =>
      this.send({ type: 'refused', writer, batchNumber, retryable: false, reason, ...more });
    if (!isBatch(message)) return refuse('invalid');
    /** @type {Batch} */
    const batch = {
      writer,
      batchNumber,
      seen,
      purpose,
      operations,
      ...(previousWriters && { previousWriters }),
      ...(time !== undefined && { time }),
    };

    // A batch it has is answered as before, whatever the connection may write now: the replica did
    // not hear the first answer. So what was taken is looked at first (11.5, step 1)
    const before = document.taken(batch);
    if (before) {
      if (before.digest !== Buffer.from(batchDigest(batch)).toString('hex')) {
        return refuse('collision');
      }
      return this.send({ type: 'accepted', writer, batchNumber, serial: before.serial });
    }
    if (batchNumber <= document.highestOf(writer)) return refuse('unverifiable');
    if (this.inUse.has(writer)) return refuse('writerInUse');
    if (!this.writers.includes(writer)) return refuse('invalid');
    if (this.#readOnly) return refuse('readOnly');
    /** @param {string} w */
    const isOwn = (w) => document.ownerOf(w) === this.user;
    if (previousWriters && !previousWriters.every(isOwn)) return refuse('invalid');
    if (operations.some((/** @type {Message} */ o) => NOT_TAKEN.has(o.type))) {
      return refuse('invalid');
    }
    const { batchBytes, documentBytes } = this.#sequencer;
    if (size > batchBytes) {
      return refuse('limit', { limit: 'batchBytes', limitValue: batchBytes, current: size });
    }

    if (document.bytes > documentBytes) {
      // Not for good: the batch waits in its client. The later ones need no `outOfOrder` (11.5), as
      // a document that is full takes none of them either
      if (!document.toldFull) {
        console.error(`The document ${document.id} takes no more batches: its file is too large`);
      }
      document.toldFull = true;
      return refuse('maintenance', { retryable: true });
    }
    /** @type {KeptBatch} */
    const sequenced = {
      ...batch,
      serial: document.serial + 1,
      acceptedAt: Date.now(),
      user: { id: this.user, verified: true },
    };
    if (!canBeSent(sequenced)) return refuse('invalid');
    try {
      document.append(sequenced);
    } catch (error) {
      // What the file holds is not known now: everyone connects again, and it is read again
      console.error('A batch could not be kept:', error);
      return this.#sequencer.fail(document);
    }
    // Nothing is told before the batch is kept
    this.send({ type: 'accepted', writer, batchNumber, serial: sequenced.serial });
    for (const other of document.connections) {
      if (other !== this) other.send({ type: 'batches', batches: [sequenced] });
    }
  }
}

/** The documents of a directory, each open while a replica has it open */
export class Sequencer {
  /** @type {Map<string, Document>} */
  #documents = new Map();
  /** @type {Set<Connection>} */
  #connections = new Set();
  #directory;
  #firstOperations;

  /** @param {SequencerOptions} options */
  constructor({
    directory,
    schema,
    firstOperations = [],
    authenticate,
    batchBytes = 2 ** 20,
    documentBytes = 7 * 2 ** 28,
  }) {
    this.#directory = directory;
    this.schema = schema;
    this.#firstOperations = firstOperations;
    this.authenticate = authenticate;
    this.batchBytes = batchBytes;
    this.documentBytes = documentBytes;
    mkdirSync(directory, { recursive: true });
  }

  /** Takes a socket that opened @param {Socket} socket */
  connect(socket) {
    const connection = new Connection(this, socket);
    this.#connections.add(connection);
    return connection;
  }

  /** The document of an id, read from its file when it is not open (null when it cannot be) @param {string} id */
  openDocument(id) {
    let document = this.#documents.get(id);
    if (!document) {
      try {
        document = new Document(id, join(this.#directory, `${id}.log`), this.#firstOperations);
      } catch (error) {
        console.error(`The document ${id} cannot be opened:`, error);
        return null;
      }
      this.#documents.set(id, document);
    }
    return document;
  }

  /** A connection ended @param {Connection} connection @param {Document | null} document */
  left(connection, document) {
    this.#connections.delete(connection);
    if (!document) return;
    document.connections.delete(connection);
    if (document.connections.size > 0 || this.#documents.get(document.id) !== document) return;
    this.#documents.delete(document.id);
    document.close();
  }

  /** The file of a document failed: its replicas connect again @param {Document} document */
  fail(document) {
    for (const connection of document.connections) connection.closeWith('unavailable', true);
  }

  /** Ends every connection: the replicas connect again later, to the next process */
  close() {
    for (const connection of this.#connections) connection.closeWith('shutdown', true);
  }
}
