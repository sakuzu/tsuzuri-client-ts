// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { Reference } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { Operation } from '../src/batch.js';
import {
  BASE32,
  base32,
  generateClientWriterId,
  isServerWriter,
  isWriterId,
  parseBase32,
  parseElementId,
  parseRecordId,
  recordId,
} from '../src/ids.js';
import { isOrderKey, keyBetween, rowKey, rowSuffix } from '../src/order-key.js';
import { type IdMap, remapOperation, remapReferences, remapSelection } from '../src/remap.js';
import { sha256 } from '../src/sha256.js';
import { toHex } from '../src/util.js';

describe('ids', () => {
  it('are written in base 32', () => {
    expect(base32(0)).toBe('0');
    expect(base32(31)).toBe('Z');
    expect(base32(32)).toBe('10');
    expect(recordId('1AAAAAAAAAAAA', 42)).toBe('1AAAAAAAAAAAA-1A');
    expect(parseRecordId('1AAAAAAAAAAAA-1A')).toEqual({ writer: '1AAAAAAAAAAAA', number: 42 });
    expect(parseRecordId('1AAAAAAAAAAAA-01')).toBeNull();
    expect(parseElementId('1AAAAAAAAAAAA-2-Z')).toEqual({
      writer: '1AAAAAAAAAAAA',
      batchNumber: 2,
      index: 31,
    });
  });

  it('read only the characters of base 32, by their codes', () => {
    // Every character of the first 256 codes and a few past them: the digit of base 32 it is
    // read as, or none, as the characters of BASE32 say
    const chars = [
      ...Array.from({ length: 256 }, (_, i) => String.fromCharCode(i)),
      'Ａ',
      'あ',
      '\u{1F600}',
    ];
    for (const c of chars) {
      const digit = BASE32.indexOf(c);
      const valid = c.length === 1 && digit >= 0;
      expect(parseBase32(c)).toBe(valid ? digit : -1);
      expect(parseBase32(`1${c}`)).toBe(valid ? 32 + digit : -1);
      expect(isWriterId(`1AAAAAAAAAAA${c}`)).toBe(valid);
      expect(parseRecordId(`1AAAAAAAAAAAA-1${c}`)).toEqual(
        valid ? { writer: '1AAAAAAAAAAAA', number: 32 + digit } : null,
      );
      expect(parseRecordId(`1AAAAAAAAAA${c}A-1`)).toEqual(
        valid ? { writer: `1AAAAAAAAAA${c}A`, number: 1 } : null,
      );
    }
    expect(parseBase32('')).toBe(-1);
    expect(parseBase32('0')).toBe(0);
    expect(parseBase32('00')).toBe(-1);
    expect(parseBase32('7ZZZZZZZZZZ')).toBe(Number.MAX_SAFE_INTEGER);
    expect(parseBase32('80000000000')).toBe(-1);
    expect(parseRecordId('1AAAAAAAAAAAA-0')).toEqual({ writer: '1AAAAAAAAAAAA', number: 0 });
    expect(parseRecordId('1AAAAAAAAAAAA-')).toBeNull();
    expect(parseRecordId('1AAAAAAAAAAAA-ZZZZZZZZZZZ')).toBeNull();
  });

  it('set the writers of servers apart by the top bit', () => {
    expect(isServerWriter('8SSSSSSSSSSSS')).toBe(true);
    expect(isServerWriter('7ZZZZZZZZZZZZ')).toBe(false);
    expect(isWriterId('GAAAAAAAAAAAA')).toBe(false);
    for (let i = 0; i < 50; i++) {
      const w = generateClientWriterId();
      expect(isWriterId(w) && !isServerWriter(w) && w !== '0000000000000').toBe(true);
    }
  });
});

describe('keys', () => {
  it('can always be made between two others', () => {
    let a: string | null = null;
    const keys: string[] = [];
    for (let i = 0; i < 200; i++) {
      a = keyBetween(a, null);
      keys.push(a);
    }
    for (let i = 0; i < 200; i++) {
      const k = keyBetween(keys[0], keys[1]);
      expect(isOrderKey(k)).toBe(true);
      expect(keys[0] < k && k < keys[1]).toBe(true);
      keys.splice(1, 0, k);
    }
    expect(keyBetween(rowKey('V', 3), rowKey('V', 4)) > rowKey('V', 3)).toBe(true);
  });

  it('of rows keep the order of the rows', () => {
    let last = '';
    for (let i = 0; i < 300_000; i += 97) {
      const s = rowSuffix(i);
      expect(s > last).toBe(true);
      expect(s.includes('0')).toBe(false);
      last = s;
    }
  });
});

describe('sha256', () => {
  it('is SHA-256', () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 1000]) {
      const data = new Uint8Array(n).map((_, i) => (i * 31) & 255);
      expect(toHex(sha256(data))).toBe(createHash('sha256').update(data).digest('hex'));
    }
  });
});

describe('references made again', () => {
  it('follow the records made again, at any depth', () => {
    const records = new Map([['a', 'b']]);
    const v = { target: { featureId: new Reference('a') }, other: [new Reference('c')], n: 1 };
    const out = remapReferences(v, records) as typeof v;
    expect(out.target.featureId.id).toBe('b');
    expect(out.other).toBe(v.other);
    expect(remapReferences('a', records)).toBe('a');
    expect(remapReferences(v.other, records)).toBe(v.other);
  });
});

describe('selections made again', () => {
  const A = '1AAAAAAAAAAAA';
  const D = '1DDDDDDDDDDDD';
  // The rows of the attach A-2 made again as D-1: its name is the id of its first row
  const map: IdMap = {
    records: new Map([
      [recordId(A, 2), recordId(D, 1)],
      [recordId(A, 3), recordId(D, 2)],
    ]),
    batches: new Map(),
  };
  const selection = {
    rows: [
      [recordId(A, 2), [0, [1, 2]]],
      [recordId(A, 9), [0]],
    ],
    ids: [recordId(A, 3), 'osm:way/1'],
  };
  const made = {
    rows: [
      [recordId(D, 1), [0, [1, 2]]],
      [recordId(A, 9), [0]],
    ],
    ids: [recordId(D, 2), 'osm:way/1'],
  };

  it('of a set-many, a delete-many and a restore-many follow the records and the attaches made again', () => {
    for (const op of [
      { type: 'setMany', selection, field: 'name', value: 'n' },
      { type: 'deleteMany', selection },
      { type: 'restoreMany', selection, condition: { revision: { writer: A, batchNumber: 1 } } },
    ] as unknown as Operation[]) {
      expect(remapOperation(op, map)).toEqual({ ...op, selection: made });
    }
  });

  it('are made again for an extension, and what is not a selection is left as it is', () => {
    expect(remapSelection(selection, map)).toEqual(made);
    expect(remapSelection('x', map)).toBe('x');
    expect(remapSelection(null, map)).toBe(null);
  });

  it('of an attach and a detach follow the name made again', () => {
    const attach = {
      type: 'attach',
      block: 'b1',
      kind: 'figure',
      writer: A,
      first: 2,
      count: 2,
      parent: null,
      key: 'V',
    } as Operation;
    expect(remapOperation(attach, map)).toEqual({ ...attach, writer: D, first: 1 });
    const other = { ...attach, first: 9 } as Operation;
    expect(remapOperation(other, map)).toEqual(other);
    expect(remapOperation({ type: 'detach', attach: recordId(A, 2) }, map)).toEqual({
      type: 'detach',
      attach: recordId(D, 1),
    });
  });
});
