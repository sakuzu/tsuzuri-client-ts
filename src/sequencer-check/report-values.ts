// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** What a report shows: messages in words, and values without secrets and not too long */

import { Bytes, type Value } from '@sakuzu/tabane';
import { TsuzuriError } from '../errors.js';
import type { Message } from '../wire.js';
import type { CheckedExchange } from './types.js';

/** The most characters of a string, and bytes, a report holds */
const LONGEST = 200;
/** The most items of an array a report holds */
const MOST_ITEMS = 20;

/** The error of options that cannot be used */
export function invalidOptions(message: string): TsuzuriError {
  return new TsuzuriError('invalidInput', message);
}

/** An address without its query, which may hold a credential */
export function addressOf(url: string): string {
  return url.replace(/\?.*$/s, '');
}

function cutValue(v: Value): Value {
  if (typeof v === 'string') {
    return v.length > LONGEST ? `${v.slice(0, LONGEST)}... (${v.length} characters)` : v;
  }
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Bytes) return new Bytes(v.toUint8Array().slice(0, LONGEST));
  if (Array.isArray(v)) {
    const items = (v as readonly Value[]).slice(0, MOST_ITEMS).map(cutValue);
    return v.length > MOST_ITEMS ? [...items, `... (${v.length} items)`] : items;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cutValue(x as Value)])) as Value;
}

/** What was exchanged as the report shows it */
export function cutExchange(e: CheckedExchange): CheckedExchange {
  if ('message' in e) {
    const hidden = 'credential' in e.message ? { ...e.message, credential: '(hidden)' } : e.message;
    return { ...e, message: cutValue(hidden) as Message };
  }
  return 'bytes' in e ? { ...e, bytes: e.bytes.slice(0, LONGEST) } : e;
}

/** A message in a few words */
export function wordsOf(m: Message): string {
  switch (m.type) {
    case 'accepted':
      return `accepted of batch ${m.batchNumber} with serial ${m.serial}`;
    case 'refused':
      return `refused of batch ${m.batchNumber} (${m.reason}, retryable: ${m.retryable})`;
    case 'closing':
      return `closing (${m.reason}, retryable: ${m.retryable})`;
    case 'reset':
      return `reset with ${m.snapshot === null ? 'no snapshot' : 'a snapshot'}`;
    default:
      return m.type;
  }
}
