// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Which batches of the writer id of a replica are its own: the waiting batch of the number with
 * the same digest. The digests below are those a sequencer written in Go gives the same batches
 * (`BatchDigest` of its domain), so the answers here are the answers over the digests of the wire
 */

import { describe, expect, it, vi } from 'vitest';
import { type Batch, batchDigest, type Operation } from '../src/batch.js';
import { sharesWriter } from '../src/replica.js';
import { sha256 } from '../src/sha256.js';
import { MemoryRulesState, type RulesState } from '../src/store.js';
import { summarize, summaryDigest } from '../src/summary.js';
import { MemoryClient, MemorySequencer, syncClients } from '../src/testing.js';
import { A, B, DRAWING, L1, S, SETTINGS } from './scenarios/common.js';

vi.mock('../src/sha256.js', async (original) => {
  const actual = await original<typeof import('../src/sha256.js')>();
  return { ...actual, sha256: vi.fn(actual.sha256) };
});

const OPACITY: Operation = { type: 'set', id: L1, field: 'opacity', value: 0.3 };
const VISIBLE: Operation = { type: 'set', id: L1, field: 'visible', value: false };

const WAITING = {
  writer: A,
  batchNumber: 1,
  seen: 1,
  purpose: 'edit',
  operations: [OPACITY],
};

const SAME = 'd839340744bfac4f61e446bf0863f393fcd717ea70a212c39d17a757a7415391';

/** The batches of the writer and the number of the waiting one, with what makes each differ */
const OTHERS: readonly [string, Partial<Batch>, string][] = [
  ['seen', { seen: 2 }, '245783ebbeb92997831e9781ed52189dc86eea272aab84f80e15a6f2e14b4aa0'],
  [
    'purpose',
    { purpose: 'import' },
    'ed2d86a3ddc826363d31c9adf0c709d28f3d412541cd816b0e82555ed99ca425',
  ],
  [
    'operations',
    { operations: [VISIBLE] },
    '6da199ddc101dcb5c81d9ea52b706ce99cc9fd34cb6c8b49b365aa977857439a',
  ],
  [
    'an empty list of previous writers',
    { previousWriters: [] },
    'b7cad5123fc4338f2bab6f4d2cc7c04482dd413d872056ea6a9491acfc7fd850',
  ],
  [
    'previous writers',
    { previousWriters: ['1CCCCCCCCCCCC'] },
    '19e733da128ef5691d1994cca62c2f882b3518dab84d984cffac13e0b543e880',
  ],
];

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** A client with one batch waiting, and the batch */
function waiting(): { client: MemoryClient; mine: Batch; serial: number } {
  const hub = new MemorySequencer();
  hub.submit({
    writer: S,
    batchNumber: 1,
    seen: 0,
    purpose: 'setup',
    operations: [
      { type: 'create', id: SETTINGS, kind: 'settings', fields: { background: 'white' } },
      {
        type: 'create',
        id: L1,
        kind: 'layer',
        place: { parent: null, key: 'V' },
        fields: { name: 'Layer 1' },
      },
    ],
  });
  const client = new MemoryClient(hub, { schema: DRAWING, writer: A });
  syncClients(client);
  client.edit([OPACITY]);
  const mine = client.replica.waiting[0] as Batch;
  expect(mine).toEqual(WAITING);
  vi.mocked(sha256).mockClear();
  return { client, mine, serial: client.replica.confirmed.serial + 1 };
}

describe('the own batches of a replica', () => {
  it('takes an accepted batch as its own without a digest', () => {
    const { client, mine, serial } = waiting();
    expect(client.replica.accept(mine.batchNumber, serial).received?.own).toBe(true);
    expect(sha256).not.toHaveBeenCalled();
    expect(client.replica.waiting).toEqual([]);
  });

  it('takes a batch that came with the same digest as its own, the digest of each computed once', () => {
    const { client, mine, serial } = waiting();
    expect(hex(batchDigest(mine))).toBe(SAME);
    vi.mocked(sha256).mockClear();
    expect(client.replica.receive({ ...structuredClone(mine), serial }).own).toBe(true);
    expect(sha256).toHaveBeenCalledTimes(2);
  });

  it.each(OTHERS)(
    'takes a batch of another %s as the one of another instance',
    (_, other, digest) => {
      const { client, mine, serial } = waiting();
      // The parts it does not change are the very values of the waiting batch
      const theirs = { ...mine, ...other };
      expect(hex(batchDigest(theirs))).toBe(digest);
      expect(client.replica.receive({ ...theirs, serial }).own).toBe(false);
      expect(client.replica.waiting).toEqual([mine]);
    },
  );
});

describe('the batches of the writer of a replica that no longer wait', () => {
  /** A client whose batches 1 and 2 have their serials, and the state before them */
  function accepted() {
    const { client } = waiting();
    syncClients(client);
    client.edit([VISIBLE]);
    syncClients(client);
    expect(client.replica.waiting).toEqual([]);
    const hub = client.sequencer;
    return { client, hub, before: stateAt(hub, hub.log.length - 2) };
  }

  /** The state of the batches of a sequencer up to a serial, as a snapshot holds it */
  function stateAt(hub: MemorySequencer, serial: number): RulesState {
    const reader = new MemoryClient(hub, { schema: DRAWING, writer: B });
    reader.receive(serial);
    return reader.replica.confirmed;
  }

  it('applies them as any batch after a reset', () => {
    const { client, hub, before } = accepted();
    const want = summaryDigest(summarize(client.replica.confirmed));
    client.replica.reset(before);
    const tail = hub.log.slice(before.serial);
    expect(tail.map((b) => b.writer)).toEqual([A, A]);
    expect(tail.map((b) => client.replica.receive(b).own)).toEqual([false, false]);
    expect(summaryDigest(summarize(client.replica.confirmed))).toBe(want);
    expect(client.replica.waiting).toEqual([]);
    expect(client.replica.failed).toEqual([]);
  });

  it('keeps the batches that wait over them, and takes those as its own', () => {
    const { client, hub, before } = accepted();
    client.edit([{ type: 'set', id: L1, field: 'name', value: 'waits' }]);
    const mine = client.replica.waiting[0] as Batch;
    client.replica.reset(before);
    for (const b of hub.log.slice(before.serial)) expect(client.replica.receive(b).own).toBe(false);
    expect(client.replica.waiting).toEqual([mine]);
    expect(client.replica.shown.getRecord(L1)?.fields.get('name')).toBe('waits');
    expect(client.replica.confirmed.getRecord(L1)?.fields.get('visible')).toBe(false);
    const serial = client.replica.confirmed.serial + 1;
    expect(client.replica.receive({ ...mine, serial }).own).toBe(true);
    expect(client.replica.waiting).toEqual([]);
  });

  it('goes on with the batches made after the reset', () => {
    const { client, hub, before } = accepted();
    client.replica.reset(before);
    for (const b of hub.log.slice(before.serial)) client.replica.receive(b);
    client.edit([{ type: 'set', id: L1, field: 'name', value: 'after' }]);
    syncClients(client);
    expect(client.replica.waiting).toEqual([]);
    expect(client.replica.confirmed.getRecord(L1)?.fields.get('name')).toBe('after');
  });

  it('are applied as any batch without a reset, the writer id kept', () => {
    const { client, hub } = accepted();
    const serial = client.replica.confirmed.serial + 1;
    const again = { ...(hub.log.at(-1) as Batch), serial };
    expect(client.replica.receive(again).own).toBe(false);
    expect(client.replica.confirmed.serial).toBe(serial);
    // It may be of this instance: a batch it made had the number
    expect(sharesWriter(client.replica)).toBe(false);
  });
});

describe('the batches of another instance under the writer id of a replica', () => {
  it.each([
    ['a number no batch had yet', 2],
    ['the number of a waiting batch', 1],
  ])('tell that it is shared, until it is changed: of %s', (_what, batchNumber) => {
    const { client, mine, serial } = waiting();
    const theirs = { ...mine, batchNumber, operations: [VISIBLE] };
    expect(client.replica.receive({ ...theirs, serial }).own).toBe(false);
    expect(client.replica.confirmed.getRecord(L1)?.fields.get('visible')).toBe(false);
    expect(client.replica.waiting).toEqual([mine]);
    expect(sharesWriter(client.replica)).toBe(true);
    client.replica.changeWriter(B, { reason: 'collision' });
    expect(sharesWriter(client.replica)).toBe(false);
  });

  it('tell it of the number of a batch dropped, not of one of the new writer id', () => {
    const { client, serial } = waiting();
    client.edit([VISIBLE]);
    const second = client.replica.waiting[1] as Batch;
    expect(client.replica.dropUnsent(2)).toBe(true);
    client.replica.receive({ ...second, serial });
    expect(sharesWriter(client.replica)).toBe(true);
    client.replica.changeWriter(B, { reason: 'collision' });
    client.edit([VISIBLE]);
    syncClients(client);
    client.replica.reset(new MemoryRulesState());
    for (const b of client.sequencer.log) client.replica.receive(b);
    expect(client.sequencer.log.at(-1)).toMatchObject({ writer: B, batchNumber: 2 });
    expect(sharesWriter(client.replica)).toBe(false);
  });

  it('do not tell it of the own batch, though an earlier one waits still', () => {
    const { client, serial } = waiting();
    client.edit([VISIBLE]);
    const second = client.replica.waiting[1] as Batch;
    expect(client.replica.receive({ ...second, serial }).own).toBe(true);
    expect(sharesWriter(client.replica)).toBe(false);
  });
});
