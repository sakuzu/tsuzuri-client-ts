// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A writer id that another connection names (the protocol, section 11.5), and the `user` of a
 * presence, with the sequencer that speaks the messages of the protocol. A replica that connects
 * again under its writer id, while the sequencer still holds its connection before, takes the
 * place of that one when both are of one verified user, and is closed otherwise.
 *
 * The connection before is a live client here: told `writerInUse`, it makes a new writer id and
 * connects again. So what is checked is checked by writer id.
 */

import { encodeCanonicalValue, type Value, type ValueObject } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { Batch } from '../src/batch.js';
import { compactMessage, WriterTable } from '../src/compact.js';
import type { Closing, Refusal } from '../src/connection.js';
import type { MessageSequencer } from '../src/testing.js';
import { A, B, C, figure, L1, rid, S } from './scenarios/common.js';
import {
  type Connected,
  connected,
  DOCUMENT,
  sequencer,
  settle,
  until,
} from './support/connected.js';

const cursorOf = (c: Connected, writer: string) =>
  c.presence.listOthers().get(writer)?.state.cursor as Value[] | undefined;

/** The closings a client is told, in order */
function closings(c: Connected): Closing[] {
  const out: Closing[] = [];
  c.connection.onClosing((closing) => out.push(closing));
  return out;
}

/** The refusals a client is told, in order */
function refusals(c: Connected): Refusal[] {
  const out: Refusal[] = [];
  c.connection.onRefusal((refusal) => out.push(refusal));
  return out;
}

/** A message as a replica sends it */
const frame = (m: Record<string, Value>) =>
  encodeCanonicalValue(compactMessage(m as ValueObject, new WriterTable()));

/**
 * A connection driven by hand, of a user, that sends a hello: what the sequencer sends it is
 * dropped
 */
function byHand(server: MessageSequencer, user: string, hello: Record<string, Value>) {
  server.socketOf(user)('ws://sequencer', []);
  const conn = [...server.connections].at(-1);
  if (!conn) throw new Error('no connection');
  conn.send = () => {};
  conn.receive(
    frame({
      protocol: 'tsuzuri/1.0',
      document: DOCUMENT,
      capabilities: ['presence'],
      ...hello,
    }),
  );
  return conn;
}

describe('a writer id another connection names', () => {
  it('of the same user closes the connection that holds it, and the new one writes it once it connects again', async () => {
    const server = sequencer();
    const old = connected(server, A, { user: 'u1' });
    const viewer = connected(server, B, { user: 'u2' });
    await settle(server, old, viewer);
    const toldOld = closings(old);
    old.presence.set({ state: { cursor: [1, 1] } });
    await until(() => cursorOf(viewer, A)?.[0] === 1);
    // The replica connects again under its writer id, the sequencer still holding the one before
    const again = connected(server, A, { user: 'u1' });
    const refusedAgain = refusals(again);
    await until(() => toldOld.some((c) => c.reason === 'writerInUse'));
    // The presence of the writer is taken away from the others
    await until(() => !viewer.presence.listOthers().has(A));
    expect(again.replica.writer).toBe(A);
    expect(again.connection.status).toBe('online');
    // Its first batch of the writer is refused: it connects again at once, and holds the writer id
    again.history.edit([figure(rid(A, 1), L1, 'V')]);
    again.connection.sendWaiting();
    await until(() => refusedAgain.some((r) => r.reason === 'writerInUse' && r.writer === A));
    await settle(server, again, viewer);
    expect(refusedAgain).toHaveLength(1);
    expect(again.replica.writer).toBe(A);
    expect(server.hub.log.at(-1)?.writer).toBe(A);
  });

  it.each([
    ['not taken before', false],
    ['taken before, its answer lost', true],
  ])('is kept by a client that connects again, a batch of it %s', async (_what, taken) => {
    const server = sequencer();
    const viewer = connected(server, B, { user: 'u2' });
    const a = connected(server, A, { user: 'u1' });
    await settle(server, a, viewer);
    const refused = refusals(a);
    let changes = 0;
    a.connection.onWriterChange(() => changes++);
    a.connection.close();
    await server.delivered();
    // The connection before, which the sequencer holds still
    const before = byHand(server, 'u1', { type: 'hello', writer: A, seen: 0 });
    a.history.edit([figure(rid(A, 1), L1, 'V')]);
    if (taken) server.take(before, a.replica.waiting[0] as Batch);
    a.connection.connect();
    await until(() => a.connection.status === 'online');
    await settle(server, a, viewer);
    // One the log holds is answered as before
    expect(refused).toHaveLength(taken ? 0 : 1);
    expect(changes).toBe(0);
    expect(a.replica.writer).toBe(A);
    expect(server.hub.log.filter((b) => b.writer === A)).toHaveLength(1);
    expect(viewer.replica.confirmed.getRecord(rid(A, 1))).toBeDefined();
    // The presence that follows the batch is passed on, though the batch was refused once
    a.presence.set({ state: { cursor: [7, 7] } }, { afterChanges: true });
    await until(() => cursorOf(viewer, A)?.[0] === 7);
  });

  it('is kept again when the connection opened after the refusal ends for another reason', async () => {
    const server = sequencer();
    const a = connected(server, A, { user: 'u1' });
    await settle(server, a);
    const refused = refusals(a);
    let changes = 0;
    a.connection.onWriterChange(() => changes++);
    const take = server.take.bind(server);
    let takes = 0;
    server.take = (from, batch) => {
      // Refused, then the connection opened again is cut, then refused again, then taken
      takes++;
      if (takes === 2) {
        from.drop();
        return;
      }
      if (takes > 3) return take(from, batch);
      const { writer, batchNumber } = batch;
      from.send({
        type: 'refused',
        writer,
        batchNumber,
        retryable: false,
        reason: 'writerInUse',
      });
    };
    a.history.edit([figure(rid(A, 1), L1, 'V')]);
    await settle(server, a);
    expect(takes).toBe(4);
    expect(refused).toHaveLength(2);
    expect(changes).toBe(0);
    expect(server.hub.log.at(-1)?.writer).toBe(A);
  });

  it('tells the listeners of docs/usage.md that the batch waits still, and its step stays', async () => {
    // Refused once, the batch is sent again as it is; refused again, or as `collision`, it is made
    // again under a new writer id
    for (const [reason, times] of [
      ['writerInUse', 1],
      ['writerInUse', 2],
      ['collision', 1],
    ] as const) {
      const server = sequencer();
      const a = connected(server, A, { user: 'u1' });
      await settle(server, a);
      const lost: number[] = [];
      a.connection.onRefusal((refusal) => {
        if (refusal.retryable || refusal.writer !== a.replica.writer) return;
        lost.push(refusal.batchNumber);
        a.history.forgetBatch(refusal.batchNumber);
      });
      const refused = refusals(a);
      const take = server.take.bind(server);
      let takes = 0;
      server.take = (from, batch) => {
        takes++;
        if (takes > times) return take(from, batch);
        const { writer, batchNumber } = batch;
        from.send({ type: 'refused', writer, batchNumber, retryable: false, reason });
      };
      a.history.edit([figure(rid(A, 1), L1, 'V')]);
      await settle(server, a);
      expect(refused.map((r) => r.retryable)).toEqual(Array(times).fill(true));
      expect(lost).toEqual([]);
      expect(a.replica.failed).toEqual([]);
      const { writer } = a.replica;
      expect(writer === A).toBe(reason === 'writerInUse' && times === 1);
      expect(server.hub.log.at(-1)?.writer).toBe(writer);
      // After a collision the history is emptied: the writer id before is of another instance
      expect(a.history.canUndo).toBe(reason === 'writerInUse');
    }
  });

  it('answers a batch the log holds as before, on a connection that took the writer over', async () => {
    const server = sequencer();
    const old = connected(server, A, { user: 'u1' });
    await settle(server, old);
    old.history.edit([figure(rid(A, 1), L1, 'V')]);
    await settle(server, old);
    const kept = server.hub.log.at(-1) as Batch & { serial: number };
    expect(kept.writer).toBe(A);
    // A connection that names the writer again, driven by hand: a fresh replica would take
    // the batch of its writer for one of another instance, and leave the writer id
    const conn = byHand(server, 'u1', { type: 'hello', writer: A, seen: server.hub.log.length });
    expect(conn.inUse.has(A)).toBe(true);
    const sent: Record<string, Value>[] = [];
    conn.send = (m) => sent.push(m);
    const { serial: _, ...batch } = kept;
    server.take(conn, batch);
    server.take(conn, { ...batch, batchNumber: batch.batchNumber + 1 });
    expect(sent).toEqual([
      { type: 'accepted', writer: A, batchNumber: kept.batchNumber, serial: kept.serial },
      {
        type: 'refused',
        writer: A,
        batchNumber: kept.batchNumber + 1,
        retryable: false,
        reason: 'writerInUse',
      },
    ]);
    await server.delivered();
  });

  it('of another user, or of no verified user on both sides, closes the new connection', async () => {
    for (const [first, second] of [
      ['u1', 'u2'],
      ['', ''],
    ] as const) {
      const server = sequencer();
      const old = connected(server, A, { user: first });
      const viewer = connected(server, B, { user: 'u3' });
      await settle(server, old, viewer);
      old.presence.set({ state: { cursor: [1, 1] } });
      await until(() => cursorOf(viewer, A)?.[0] === 1);
      const toldOld = closings(old);
      const other = connected(server, A, { user: second });
      const toldOther = closings(other);
      await until(() => toldOther.some((c) => c.reason === 'writerInUse'));
      // The new replica makes a new writer id; the connection before stays, and its presence
      await until(() => other.replica.writer !== A);
      await settle(server, old, other, viewer);
      expect(toldOld).toEqual([]);
      expect(old.replica.writer).toBe(A);
      expect(old.connection.status).toBe('online');
      expect(cursorOf(viewer, A)).toEqual([1, 1]);
    }
  });

  it('that a connection of the same user took over is refused to another user', async () => {
    const server = sequencer();
    const old = connected(server, A, { user: 'u1' });
    await settle(server, old);
    const toldOld = closings(old);
    const again = connected(server, A, { user: 'u1' });
    await until(() => toldOld.some((c) => c.reason === 'writerInUse'));
    await until(() => again.connection.status === 'online');
    // No connection holds the writer id now: the one that took it over is compared too
    const stranger = connected(server, A, { user: 'u2' });
    const toldStranger = closings(stranger);
    await until(() => toldStranger.some((c) => c.reason === 'writerInUse'));
    await until(() => stranger.replica.writer !== A);
    expect(again.replica.writer).toBe(A);
    expect(again.connection.status).toBe('online');
  });

  it('tells the presence of another connection of the writer whole, not that it left, when it shows one', async () => {
    const server = sequencer();
    const viewer = connected(server, B, { user: 'u2' });
    const first = connected(server, A, { user: 'u1' });
    await settle(server, viewer, first);
    first.presence.set({ state: { cursor: [1, 1] } });
    await until(() => cursorOf(viewer, A)?.[0] === 1);
    // The second takes the writer over (the first is closed), and shows its presence. It is
    // driven by hand: a replica of the writer would read the batch of the third as its own
    const second = byHand(server, 'u1', { type: 'hello', writer: A, seen: server.hub.log.length });
    expect(second.inUse.has(A)).toBe(true);
    second.receive(frame({ type: 'presence', state: { cursor: [2, 2] }, drags: {} }));
    await until(() => cursorOf(viewer, A)?.[0] === 2);
    // The third holds the writer, which no connection held, shows its presence and writes
    const third = connected(server, A, { user: 'u1' });
    await until(() => third.connection.status === 'online');
    expect(server.holder(A)).toBeDefined();
    third.presence.set({ state: { cursor: [3, 3] } });
    await until(() => cursorOf(viewer, A)?.[0] === 3);
    third.history.edit([figure(rid(A, 1), L1, 'V')]);
    await settle(server, third, viewer);
    const last = server.hub.getLastSerial(A);
    expect(last).toBeGreaterThan(0);
    // What the viewer is sent, as the sequencer sends it
    const toViewer = [...server.connections].find((c) => c.writer === B);
    if (!toViewer) throw new Error('no connection of the viewer');
    const sentToViewer: Record<string, Value>[] = [];
    const send = toViewer.send.bind(toViewer);
    toViewer.send = (m) => {
      sentToViewer.push(m);
      send(m);
    };
    const heard: (Value[] | null)[] = [];
    viewer.presence.subscribe((writer, shown) => {
      if (writer === A) heard.push(shown ? (shown.state.cursor as Value[]) : null);
    });
    // When the third ends, the others are told the presence of the second whole, never before
    // the last batch of the writer
    third.connection.close();
    await until(() => cursorOf(viewer, A)?.[0] === 2);
    await server.delivered();
    expect(heard).not.toContain(null);
    expect(viewer.presence.listOthers().get(A)?.state).toEqual({ cursor: [2, 2] });
    expect(sentToViewer.filter((m) => m.type === 'presence' && m.writer === A)).toEqual([
      {
        type: 'presence',
        writer: A,
        user: { id: 'u1' },
        state: { cursor: [2, 2] },
        drags: {},
        whole: true,
        serial: last,
      },
    ]);
  });

  it('keeps a later serial of the presence told in place of one that left', async () => {
    const server = sequencer();
    const viewer = connected(server, B, { user: 'u2' });
    const first = connected(server, A, { user: 'u1' });
    await settle(server, viewer, first);
    // The second takes the writer over, and adopts another writer, which it may write
    const second = byHand(server, 'u1', {
      type: 'hello',
      writer: A,
      adopt: [C],
      seen: server.hub.log.length,
    });
    expect(second.inUse.has(A)).toBe(true);
    // The third holds the writer and writes
    const third = connected(server, A, { user: 'u1' });
    await until(() => third.connection.status === 'online');
    third.history.edit([figure(rid(A, 1), L1, 'V')]);
    await settle(server, third, viewer);
    const last = server.hub.getLastSerial(A);
    // The second writes a batch of the writer it adopted, later, and shows a presence after it
    second.receive(
      frame({
        type: 'batch',
        writer: C,
        batchNumber: 1,
        seen: server.hub.log.length,
        purpose: 'edit',
        operations: [figure(rid(C, 1), L1, 'W')] as unknown as Value,
      }),
    );
    const after = server.hub.getSerial(C, 1) as number;
    expect(after).toBeGreaterThan(last);
    second.receive(
      frame({
        type: 'presence',
        state: { cursor: [2, 2] },
        drags: {},
        follows: { writer: C, batchNumber: 1 },
      }),
    );
    await until(() => cursorOf(viewer, A)?.[0] === 2);
    const toViewer = [...server.connections].find((c) => c.writer === B);
    if (!toViewer) throw new Error('no connection of the viewer');
    const sentToViewer: Record<string, Value>[] = [];
    const send = toViewer.send.bind(toViewer);
    toViewer.send = (m) => {
      sentToViewer.push(m);
      send(m);
    };
    // When the third ends, the presence of the second keeps the serial of the batch it follows
    third.connection.close();
    await server.delivered();
    const told = sentToViewer.filter((m) => m.type === 'presence' && m.writer === A);
    expect(told.map((m) => [m.whole, m.serial])).toEqual([[true, after]]);
  });

  it('named in adopt by a connection of the same user closes the connection that holds it', async () => {
    const server = sequencer();
    const old = connected(server, A, { user: 'u1' });
    const viewer = connected(server, B, { user: 'u2' });
    await settle(server, old, viewer);
    old.presence.set({ state: { cursor: [1, 1] } });
    await until(() => cursorOf(viewer, A)?.[0] === 1);
    const toldOld = closings(old);
    // A new instance takes over a waiting batch of the writer of the connection before
    const waiting: Batch = {
      writer: A,
      batchNumber: 1,
      seen: server.hub.log.length,
      purpose: 'edit',
      operations: [figure(rid(A, 1), L1, 'V')],
    };
    const adopter = connected(server, C, { user: 'u1', adopted: [waiting] });
    await until(() => toldOld.some((c) => c.reason === 'writerInUse'));
    // The others are told the writer left: the new connection shows its presence as its own
    await until(() => !viewer.presence.listOthers().has(A));
    adopter.presence.set({ state: { cursor: [4, 4] } });
    await until(() => cursorOf(viewer, C)?.[0] === 4);
    expect(viewer.presence.listOthers().has(A)).toBe(false);
  });
});

describe('a writer id that belongs to another user', () => {
  /** A sequencer that holds a batch of the writer A of a user, whom no connection names */
  async function wroteAs(user: string): Promise<MessageSequencer> {
    const server = sequencer();
    const first = connected(server, A, { user });
    await settle(server, first);
    first.history.edit([figure(rid(A, 1), L1, 'V')]);
    await settle(server, first);
    first.connection.close();
    await server.delivered();
    return server;
  }

  it('closes the connection though none names it, and its replica writes under a new one', async () => {
    const server = await wroteAs('u1');
    // The writer that comes back is taken in with it, driven by hand as above
    expect(byHand(server, 'u1', { type: 'hello', writer: A, seen: 2 }).open).toBe(true);
    server.dropAll();
    const stranger = connected(server, A, { user: 'u2' });
    const told = closings(stranger);
    await until(() => told.some((c) => c.reason === 'writerInUse'));
    await until(() => stranger.replica.writer !== A);
    await settle(server, stranger);
    stranger.history.edit([{ type: 'set', id: L1, field: 'name', value: 'x' }]);
    await settle(server, stranger);
    expect(told).toHaveLength(1);
    expect(server.hub.log.at(-1)?.writer).toBe(stranger.replica.writer);
    expect(server.hub.getOwner(A)).toBe('u1');
  });

  it('keeps the batches adopted of it for the next instance, and the connection goes on', async () => {
    const server = await wroteAs('u1');
    const waiting: Batch = {
      writer: A,
      batchNumber: 2,
      seen: server.hub.log.length,
      purpose: 'edit',
      operations: [figure(rid(A, 2), L1, 'V')],
      // Refused for the writer before what its previous writers are is looked at
      previousWriters: [C],
    };
    const adopter = connected(server, B, { user: 'u2', adopted: [waiting] });
    const outcomes: string[] = [];
    adopter.connection.onAdoptedSettled((s) => outcomes.push(s.outcome));
    const told = closings(adopter);
    const refused = refusals(adopter);
    await until(() => outcomes.length > 0);
    expect(outcomes).toEqual(['kept']);
    expect(refused.map((r) => r.reason)).toEqual(['writerInUse', 'writerInUse', 'writerInUse']);
    expect(told).toEqual([]);
    adopter.history.edit([{ type: 'set', id: L1, field: 'name', value: 'x' }]);
    await settle(server, adopter);
    expect(adopter.replica.writer).toBe(B);
    expect(server.hub.log.at(-1)?.writer).toBe(B);
    expect(server.hub.getSerial(A, 2)).toBeUndefined();
  });

  it('does not close the connection of its user, and is not closed for it, when it adopts it', async () => {
    const server = await wroteAs('u1');
    const adopter = byHand(server, 'u2', { type: 'hello', writer: B, adopt: [A], seen: 2 });
    const owner = byHand(server, 'u1', { type: 'hello', writer: A, seen: 2 });
    expect([adopter.open, adopter.names(A), adopter.inUse.has(A)]).toEqual([true, false, true]);
    expect([owner.open, owner.holds(A)]).toEqual([true, true]);
    await server.delivered();
  });

  it('is of no one when its first batch came from no verified user, or it is of a server', async () => {
    const server = await wroteAs('');
    expect(server.hub.getOwner(A)).toBeUndefined();
    expect(byHand(server, 'u1', { type: 'hello', writer: A, seen: 2 }).holds(A)).toBe(true);
    expect(server.hub.getOwner(S)).toBeUndefined();
    // Nor is it a previous writer a batch of no verified user may name
    const batch = { writer: B, batchNumber: 1, seen: 2, purpose: 'edit' as const, operations: [] };
    expect(server.hub.submit({ ...batch, previousWriters: [A] }, '')).toEqual({
      refused: 'invalid',
      retryable: false,
    });
    await server.delivered();
  });
});

describe('the user of a presence', () => {
  it('is the value the connection was opened with, or the id of its user', async () => {
    const server = sequencer();
    const viewer = connected(server, C, { user: 'u3' });
    const named = connected(server, A, { user: 'u1', presenceUser: { id: 'u1', name: 'Aiko' } });
    const plain = connected(server, B, { user: 'u2' });
    await settle(server, viewer, named, plain);
    named.presence.set({ state: { cursor: [1, 1] } });
    plain.presence.set({ state: { cursor: [2, 2] } });
    await until(() => cursorOf(viewer, A) !== undefined && cursorOf(viewer, B) !== undefined);
    expect(viewer.presence.listOthers().get(A)?.user).toEqual({ id: 'u1', name: 'Aiko' });
    expect(viewer.presence.listOthers().get(B)?.user).toEqual({ id: 'u2' });
    // A name left out for a receiver: the operator gives `{id}`
    const unnamed = connected(server, '1DDDDDDDDDDDD', {
      user: 'u4',
      presenceUser: { id: 'u4' },
    });
    await settle(server, viewer, unnamed);
    unnamed.presence.set({ state: { cursor: [3, 3] } });
    await until(() => viewer.presence.listOthers().get(unnamed.replica.writer) !== undefined);
    expect(viewer.presence.listOthers().get(unnamed.replica.writer)?.user).toEqual({ id: 'u4' });
  });
});
