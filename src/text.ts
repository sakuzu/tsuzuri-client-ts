// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The texts: fields merged character by character (the protocol, sections 5.6, 7.5 and 8.12)
 *
 * A field merged as `text` holds a string. A field written whole holds only its string: the ids of
 * its characters are those of the write that made it whole, numbered from 0 in the order of the
 * string, and are not stored. A field written character by character keeps the table of its
 * characters ({@link TextTable}): every character with its id, its tombstone and its writes, in
 * their order, tombstones included. The string readers see is that of its live characters.
 */

import { elementId } from './ids.js';
import type { Revision } from './shape.js';

/** A character of a text: one Unicode code point, with a character id */
export interface TextCharacter {
  /** The id of the character */
  readonly id: string;
  /** The code point, as a string of one character */
  readonly text: string;
  /** Whether it was deleted (a tombstone) */
  deleted: boolean;
  /** The write that added it (null for a character of the whole write of the field) */
  created: Revision | null;
  /** The last write of it after it was made: a delete or a restore (null when none) */
  revision: Revision | null;
}

/** The table of the characters of a text field written character by character */
export interface TextTable {
  /** Every character in its order, tombstones included */
  readonly characters: TextCharacter[];
  /** The characters by id */
  readonly index: Map<string, TextCharacter>;
}

/** The ids of the characters of a text written whole: of its writer and its batch */
export interface TextIds {
  readonly writer: string;
  readonly batchNumber: number;
}

/** The code points of a string, each a string of one character (a pair of surrogates is one) */
export function codePoints(s: string): string[] {
  return Array.from(s);
}

/** Whether a string is of Unicode: it holds no surrogate that is not one of a pair */
export function isUnicode(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (d < 0xdc00 || d > 0xdfff) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** The table of a text written whole: its characters with the ids of the write (none stored) */
export function tableOfWhole(value: string, ids: TextIds): TextTable {
  const characters: TextCharacter[] = [];
  const index = new Map<string, TextCharacter>();
  let k = 0;
  for (const text of codePoints(value)) {
    const c: TextCharacter = {
      id: elementId(ids.writer, ids.batchNumber, k++),
      text,
      deleted: false,
      created: null,
      revision: null,
    };
    characters.push(c);
    index.set(c.id, c);
  }
  return { characters, index };
}

/** The string readers see of a text: its live characters */
export function textValue(t: TextTable): string {
  let s = '';
  for (const c of t.characters) if (!c.deleted) s += c.text;
  return s;
}

/** A deep copy of a table */
export function cloneText(t: TextTable): TextTable {
  const characters: TextCharacter[] = [];
  const index = new Map<string, TextCharacter>();
  for (const c of t.characters) {
    const copy: TextCharacter = { ...c };
    characters.push(copy);
    index.set(copy.id, copy);
  }
  return { characters, index };
}

/** A deep copy of the tables of a record (null when it has none) */
export function cloneTexts(
  texts: ReadonlyMap<string, TextTable> | null | undefined,
): Map<string, TextTable> | null {
  if (!texts || texts.size === 0) return null;
  const out = new Map<string, TextTable>();
  for (const [k, t] of texts) out.set(k, cloneText(t));
  return out;
}

/**
 * Puts characters in a table at a place: right after `after`, right before `before`, or at the
 * start with neither. Of two inserts right after the same character, the later goes right after
 * it; the batches are applied in the order of their serials, so that is where each goes
 */
export function insertCharacters(
  t: TextTable,
  at: { readonly after?: string; readonly before?: string },
  added: readonly TextCharacter[],
): void {
  let i = 0;
  if (at.after !== undefined) i = t.characters.indexOf(t.index.get(at.after) as TextCharacter) + 1;
  else if (at.before !== undefined)
    i = t.characters.indexOf(t.index.get(at.before) as TextCharacter);
  // Not spread as arguments: a paste may add more characters than a call takes
  const tail = t.characters.splice(i);
  for (const c of added) {
    t.characters.push(c);
    t.index.set(c.id, c);
  }
  for (const c of tail) t.characters.push(c);
}
