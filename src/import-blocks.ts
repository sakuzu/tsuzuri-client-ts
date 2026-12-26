// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The blocks of an import: the records of one kind of an import written into blocks of the Tabane
 * format, with the neutral values every block of an import holds (the protocol, sections 13.2 and
 * 18, Appendix A)
 *
 * A block of an import holds the values of its rows only. Its ids are those of the writer
 * `FZZZZZZZZZZZZ` numbered from 1, its parent is none (the empty string of Tabane) and its stem is
 * `V`, the same in every block: no reader uses them, and the attach gives the records their ids
 * and their place. So the same records and the same sizes give the same blocks, and the same
 * names, wherever they are written, and one block may be attached any number of times.
 *
 * The rows are cut into pages as Tabane does (the most rows and the most points of a page), then
 * the pages are put into blocks in their order: a block takes the next page while the bytes of its
 * pages stay within the most bytes of a block, and a page larger alone is a block of its own.
 * Whether a block takes a page is decided by the bytes of the page as it is written in that block,
 * after the pages before it there, with the neutral values of the block (its ids from 1).
 */

import {
  type Block,
  blockFromPages,
  type ColumnType,
  type CoordinateDimensions,
  DEFAULT_TARGET_BYTES,
  pageSizesOf,
  type Row,
  type Value,
  writePage,
} from '@sakuzu/tabane';
import { blockRowOfRecord, NEUTRAL_STEM, NEUTRAL_WRITER } from './block-rows.js';
import { TsuzuriError } from './errors.js';
import { recordId } from './ids.js';
import { fieldSchemaOf, type KindSchema, type Schema } from './schema.js';
import { sha256 } from './sha256.js';
import { shapeFromValue } from './shape.js';
import type { DocumentRecord } from './store.js';
import { getOwn, toHex } from './util.js';

/** The sizes a writer sets for the blocks of an import (those of Tabane when omitted) */
export interface ImportBlockOptions {
  /** The most rows of a page: 2^20 or fewer (1,000 when omitted) */
  readonly targetRows?: number;
  /** The most points of a page (40,000 when omitted); a row of more is a page of its own */
  readonly targetVertices?: number;
  /** The most bytes of the pages of a block (4 MiB when omitted); a page larger alone is a block */
  readonly targetBytes?: number;
}

/** A block of an import, written */
export interface ImportBlock {
  /** The name of the block: the SHA-256 of its content, in hex (the `block` of its attaches) */
  readonly name: string;
  /** The content and the offsets of its parts, as Tabane writes a block (to pack into its file) */
  readonly block: Block;
  /** The index of its first row among the records written (its rows follow it in their order) */
  readonly first: number;
  /** The number of its rows (its attaches take them from their `row`, `count` each) */
  readonly count: number;
}

/**
 * A record of an import as a row of its block, checked ({@link importBlockRow}): the values of its
 * columns, its shape with the same number of values in each point (NaN where a point has none)
 */
export interface ImportBlockRow {
  /** The values of the row by column, as a page holds them */
  readonly values: Readonly<Record<string, unknown>>;
  /** The axes of the points of its shape (undefined for a row of no shape) */
  readonly dimensions?: CoordinateDimensions;
}

/** The columns of the rows of a kind: its columns, and the `others` column of its shape */
function columnsOf(k: KindSchema): Record<string, ColumnType> {
  const out: Record<string, ColumnType> = {};
  for (const [name, c] of Object.entries(k.columns ?? {})) {
    out[name] = c.type;
    if (c.others !== undefined) out[c.others] = 'value';
  }
  return out;
}

/** A record of `kind` holding `fields`, its shape fields as shapes, to be written as a row */
function recordOf(schema: Schema, kind: string, fields: Readonly<Record<string, Value>>) {
  const rec: DocumentRecord = {
    id: recordId(NEUTRAL_WRITER, 1),
    kind,
    fields: new Map(),
    shapes: new Map(),
    place: null,
    deleted: false,
    created: { serial: 0, writer: NEUTRAL_WRITER, batchNumber: 0 },
    base: null,
    writes: new Map(),
    block: null,
  };
  for (const [name, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    const f = fieldSchemaOf(schema, kind, name);
    if (f.merge === 'shape' && v !== null) {
      const shape = shapeFromValue(v, f.points ?? null, NEUTRAL_WRITER, 0);
      if (shape) {
        rec.shapes.set(name, shape);
        continue;
      }
    }
    rec.fields.set(name, v);
  }
  return rec;
}

/** The most rows of a page of Tabane */
const MAX_PAGE_ROWS = 2 ** 20;

function checkSize(name: string, v: number | undefined, most = Number.MAX_SAFE_INTEGER): void {
  if (v !== undefined && v > most) {
    throw new TsuzuriError('invalidInput', `${name} is more than ${most}: ${v}`);
  }
  if (v !== undefined && (!Number.isSafeInteger(v) || v < 1)) {
    throw new TsuzuriError('invalidInput', `${name} is not a number of 1 or more: ${v}`);
  }
}

function checkSizes(sizes: ImportBlockOptions): void {
  checkSize('targetRows', sizes.targetRows, MAX_PAGE_ROWS);
  checkSize('targetVertices', sizes.targetVertices);
  checkSize('targetBytes', sizes.targetBytes);
}

/**
 * A record of an import as a row of its block, for {@link writeImportBlockRows}: what
 * {@link writeImportBlocks} makes of each of its records. A writer who leaves out the records that
 * cannot be rows, or reads the rows again, makes each of them once by it
 *
 * @param schema - The schema of the document
 * @param kind - The kind of the record, a kind with `columns`
 * @param fields - The fields of the record, as the rules hold them (a shape field holds the value
 *   of its shape)
 * @throws TsuzuriError (`blockRow`) when the record cannot be a row of a block of an import (the
 *   schema, section 1.5), with the reason
 */
export function importBlockRow(
  schema: Schema,
  kind: string,
  fields: Readonly<Record<string, Value>>,
): ImportBlockRow {
  const rec = recordOf(schema, kind, fields);
  const { values = {}, dimensions } = blockRowOfRecord(schema, rec);
  return { values, ...(dimensions !== undefined && { dimensions }) };
}

/**
 * Writes the records of one kind of an import into the blocks of the import, with the neutral
 * values of a block of an import (the protocol, section 13.2). The rows of a block may go under many
 * parents: an attach for each run of rows under one parent adds them from its `row`, with the ids
 * of the writer that follow those of the attach before, and its own key (section 18). Each record
 * is the fields of a record of `kind`, as the rules hold them (a shape field holds the value of its
 * shape). A record without the shape field is a row of no value in its column. The same records and
 * the same sizes give the same blocks wherever they are written
 *
 * @param schema - The schema of the document
 * @param kind - The kind of the records, a kind with `columns`
 * @param records - The fields of each record, in the order of the import
 * @param sizes - The sizes of the pages and the blocks (those of Tabane when omitted)
 * @returns The blocks in their order (none for no record)
 * @throws TsuzuriError (`blockRow`) when a record cannot be a row of a block of an import (the
 *   schema, section 1.5), with the reason; (`invalidInput`) for a size that is not one
 */
export function writeImportBlocks(
  schema: Schema,
  kind: string,
  records: readonly Readonly<Record<string, Value>>[],
  sizes: ImportBlockOptions = {},
): ImportBlock[] {
  checkSizes(sizes);
  const rows = records.map((fields, i) => {
    try {
      return importBlockRow(schema, kind, fields);
    } catch (err) {
      if (err instanceof TsuzuriError && err.code === 'blockRow') {
        throw new TsuzuriError('blockRow', `the record ${i} of the import: ${err.message}`, {
          ...err.details,
          record: i,
        });
      }
      throw err;
    }
  });
  return writeImportBlockRows(schema, kind, rows, sizes);
}

/**
 * Writes rows made by {@link importBlockRow} into the blocks of an import: the blocks
 * {@link writeImportBlocks} writes of the records of the rows
 *
 * @param schema - The schema of the document
 * @param kind - The kind of the records of the rows, a kind with `columns`
 * @param rows - The rows, in the order of the import
 * @param sizes - The sizes of the pages and the blocks (those of Tabane when omitted)
 * @returns The blocks in their order (none for no row)
 * @throws TsuzuriError (`invalidInput`) for a size that is not one
 */
export function writeImportBlockRows(
  schema: Schema,
  kind: string,
  rows: readonly ImportBlockRow[],
  sizes: ImportBlockOptions = {},
): ImportBlock[] {
  checkSizes(sizes);
  if (rows.length === 0) return [];
  const k = getOwn(schema.kinds, kind) as KindSchema;
  const columns = columnsOf(k);
  const pageSizes = pageSizesOf(
    rows.map((r, i) => ({
      id: recordId(NEUTRAL_WRITER, i + 1),
      values: r.values as Row['values'],
    })),
    columns,
    { targetRows: sizes.targetRows, targetVertices: sizes.targetVertices },
  );
  const targetBytes = sizes.targetBytes ?? DEFAULT_TARGET_BYTES;
  const out: ImportBlock[] = [];
  let pages: Uint8Array[] = [];
  let pageRows: number[] = [];
  let bytes = 0;
  let firstOfBlock = 0;
  let first = 0;
  const close = (): void => {
    const block = blockFromPages(pages, pageRows);
    out.push({
      name: toHex(sha256(block.content)),
      block,
      first: firstOfBlock,
      count: block.rows,
    });
    pages = [];
    pageRows = [];
    bytes = 0;
  };
  for (const size of pageSizes) {
    // The page as a page of the block being made, after its pages, or as the first of the next
    const write = (): Uint8Array => {
      const at = first - firstOfBlock;
      return writePage({
        place: { parent: '', stem: NEUTRAL_STEM, first: at },
        columns,
        rows: rows.slice(first, first + size).map((r, i) => ({
          id: recordId(NEUTRAL_WRITER, at + i + 1),
          ...(r.dimensions !== undefined && { dimensions: r.dimensions }),
          values: r.values as Row['values'],
        })),
      });
    };
    let page = write();
    if (pages.length > 0 && bytes + page.length > targetBytes) {
      close();
      firstOfBlock = first;
      page = write();
    }
    pages.push(page);
    pageRows.push(size);
    bytes += page.length;
    first += size;
  }
  if (pages.length > 0) close();
  return out;
}
