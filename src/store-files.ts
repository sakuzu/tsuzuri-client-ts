// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The files of the store of blocks (the protocol, section 13.2): the file of a block of rows, of
 * the manifest of a snapshot and of any block an extension names is a file of Tabane, whose parts
 * may be compressed with zstd (Appendix A). The client reads them as they come: it takes the parts
 * out of the file and decompresses them with the zstd it holds, so a product passes no
 * decompressor and never reads a file of Tabane itself. It also writes the file of a block it
 * makes (a block of an import), compressing each part with zstd when that makes it smaller, so a
 * product never writes one either.
 *
 * zstd is a WebAssembly module (`@hpcc-js/wasm-zstd`), loaded once a thread (a page or a Worker)
 * as the first file is read or written. Every read and write waits on the one promise kept, so
 * once it is loaded a call takes the same turns every time. A load that fails stays failed in that
 * thread, and every read and write fails with its error: the module keeps the failed load, and the only way to load it again
 * (`Zstd.unload`) leaves a rejection no one handles. Decompressing gives bytes of their own, never
 * a view of the memory of the module, so what is read can be cloned and its buffers moved to
 * another thread.
 */

import { Zstd } from '@hpcc-js/wasm-zstd';
import {
  type Block,
  type BlockFile,
  type Cache,
  type Compressor,
  type Page,
  packBlock,
  readBlockFile,
  readBlockFilePages,
  unpackFile,
} from '@sakuzu/tabane';
import { type TaskSlicer, taskSlicer } from './task-slicer.js';

/** The compressor of the parts, as zstd is loaded */
let loading: Promise<Compressor> | null = null;

/** The compressor of the parts: zstd is loaded the first time */
function zstdCompressor(): Promise<Compressor> {
  loading ??= Zstd.load().then(
    (zstd): Compressor => ({
      // Tabane keeps a part stored when its frame is not smaller
      compress: (raw) => zstd.compress(raw),
      // Tabane checks that what comes out has the length of the part
      decompress: (stored) => zstd.decompress(stored),
    }),
  );
  return loading;
}

/**
 * The content of a file of the store of blocks: its parts decompressed and put together, without
 * its caches. For the author of an extension that names blocks of its own
 *
 * @throws `TabaneError` when the bytes are not a file of Tabane, or a part cannot be decompressed
 *   to its length; the error of the load when zstd cannot be loaded
 */
export async function readStoreFile(file: Uint8Array): Promise<Uint8Array> {
  return unpackFile(file, { compressor: await zstdCompressor() });
}

/**
 * The file of a block of rows, read: its row blocks (`pages`) and the caches of the file, as
 * Tabane reads them. A block of a snapshot, of an import or of any other rows
 *
 * @throws `TabaneError` when the bytes are not the file of a block, or a part cannot be
 *   decompressed to its length; the error of the load when zstd cannot be loaded
 */
export async function readStoreBlock(file: Uint8Array): Promise<BlockFile> {
  return readBlockFile(file, { compressor: await zstdCompressor() });
}

/**
 * The file of a block of rows, read as {@link readStoreBlock} reads it, one row block at a time:
 * the rest of it is read in another task when the task of now used its time, so that a page draws
 * between them however large the block is
 *
 * @param slicer - Tells when a task used its time ({@link taskSlicer} when omitted)
 * @throws as {@link readStoreBlock} does
 */
export async function readStoreBlockInTasks(
  file: Uint8Array,
  slicer: TaskSlicer = taskSlicer,
): Promise<BlockFile> {
  const reading = readBlockFilePages(file, { compressor: await zstdCompressor() });
  const pages: Page[] = [];
  let caches: readonly Cache[] = [];
  for (;;) {
    await slicer.pause();
    const read = reading.next();
    if (read.done) {
      caches = read.value;
      break;
    }
    pages.push(read.value);
  }
  return { pages, caches: [...caches] };
}

/**
 * The file of a block this client made, to put in the store of blocks (`PUT
 * /documents/{document}/blocks/{name}`, the protocol, section 13.2): the head of the block and each
 * of its pages in a part of its own, as Tabane packs a block, each part compressed with zstd when
 * that makes it smaller. It holds no cache: a reader makes what it caches from the rows. The name
 * of the block, the SHA-256 of its content, is the same for the file, whose parts the reader
 * decompresses back into that content. The counterpart of {@link readStoreBlock}, for the blocks
 * of an import (`writeImportBlocks`)
 *
 * @param block - The block, as Tabane writes one (the `block` of an import block)
 * @throws the error of the load when zstd cannot be loaded; a `TabaneError` when the `partEnds` of
 * the block are not in order; an `Error` of zstd when a part cannot be compressed
 */
export async function writeStoreBlock(block: Block): Promise<Uint8Array> {
  return packBlock(block, { compressor: await zstdCompressor() });
}
