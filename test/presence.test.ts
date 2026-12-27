// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The presence of the writers of a document (the protocol, section 16), between clients connected
 * to a sequencer that speaks the messages of the protocol
 */

import { encodeCanonicalValue, type Value } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { TsuzuriError } from '../src/errors.js';
import { Presence, type PresenceLink, type ShownPresence } from '../src/presence.js';
import { A, B, C, figure, L1, rid } from './scenarios/common.js';
import { type Connected, connected, sequencer, settle, until } from './support/connected.js';

/** What a client was told of the presence of the others, in order */
function heard(c: Connected): { writer: string; shown: ShownPresence | null; serial: number }[] {
  const out: { writer: string; shown: ShownPresence | null; serial: number }[] = [];
  c.presence.subscribe((writer, shown) =>
    out.push({ writer, shown, serial: c.replica.confirmed.serial }),
  );
  return out;
}

const shownOf = (c: Connected, writer: string) => {
  const p = c.presence.listOthers().get(writer);
  return p && { state: p.state, drags: p.drags };
};

describe('the presence of a writer', () => {
  it('is set member by member: the others stay, null takes one away, whole the rest', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    a.presence.set({ state: { cursor: [1, 2], tool: 'pen' }, drags: { cursor: { id: 'x' } } });
    await until(() => shownOf(b, A) !== undefined);
    a.presence.set({ state: { cursor: [3, 4] } });
    await until(() => (shownOf(b, A)?.state.cursor as Value[])?.[0] === 3);
    // A name in state and the same name in drags are two members
    expect(shownOf(b, A)).toEqual({
      state: { cursor: [3, 4], tool: 'pen' },
      drags: { cursor: { id: 'x' } },
    });
    a.presence.set({ state: { tool: null } });
    await until(() => shownOf(b, A)?.state.tool === undefined);
    expect(shownOf(b, A)).toEqual({ state: { cursor: [3, 4] }, drags: { cursor: { id: 'x' } } });
    expect(a.presence.own).toEqual({ state: { cursor: [3, 4] }, drags: { cursor: { id: 'x' } } });
    // Only the members set are sent
    const sent = server.received.filter((m) => m.type === 'presence');
    expect(sent.at(-1)).toEqual({ type: 'presence', state: { tool: null }, drags: {} });
    // A presence whole takes away every member it does not name
    server.broadcast({
      type: 'presence',
      writer: C,
      user: 'carol',
      state: { a: 1, b: 2 },
      drags: {},
    });
    await until(() => shownOf(b, C) !== undefined);
    server.broadcast({ type: 'presence', writer: C, whole: true, state: { b: 3 }, drags: {} });
    await until(() => shownOf(b, C)?.state.b === 3);
    expect(shownOf(b, C)).toEqual({ state: { b: 3 }, drags: {} });
    expect(b.presence.listOthers().get(C)?.user).toBe('carol');
  });

  it('of every other writer is sent whole to a client that comes later', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    a.presence.set({ state: { cursor: [1, 1] } });
    a.presence.set({ drags: { d: { id: 'r' } } });
    b.presence.set({ state: { cursor: [2, 2] } });
    await until(() => shownOf(a, B) !== undefined && shownOf(b, A)?.drags.d !== undefined);
    const c = connected(server, C);
    await settle(server, a, b, c);
    await until(() => shownOf(c, A) !== undefined && shownOf(c, B) !== undefined);
    expect(shownOf(c, A)).toEqual({ state: { cursor: [1, 1] }, drags: { d: { id: 'r' } } });
    expect(shownOf(c, B)).toEqual({ state: { cursor: [2, 2] }, drags: {} });
  });

  it('shown after the changes made is shown after the batch, also one sent again', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    const told = heard(b);
    const id = rid(A, 1);
    // The batch is refused for a while, and sent again: the presence waits for it
    server.maintenance = true;
    a.history.edit([figure(id, L1, 'V')]);
    a.presence.set({ drags: { moved: { id } } }, { afterChanges: true });
    const sent = server.received.filter((m) => m.type === 'presence');
    await until(() => server.received.filter((m) => m.type === 'presence').length > sent.length);
    expect(server.received.filter((m) => m.type === 'presence').at(-1)?.follows).toEqual({
      writer: A,
      batchNumber: 1,
    });
    await until(() => server.received.some((m) => m.type === 'batch'));
    server.maintenance = false;
    await settle(server, a, b);
    await until(() => told.length > 0);
    // When it is shown, the batch it follows is applied
    const serial = server.hub.getSerial(A, 1) as number;
    expect(told[0]?.serial).toBeGreaterThanOrEqual(serial);
    expect(told[0]?.shown?.drags).toEqual({ moved: { id } });
    expect(b.replica.confirmed.getRecord(id)).toBeDefined();
  });

  it('that waits keeps the last value of each member, and the others are passed at once', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    const told = heard(b);
    server.maintenance = true;
    a.history.edit([figure(rid(A, 1), L1, 'V')]);
    a.presence.set({ state: { cursor: 1 } }, { afterChanges: true });
    a.presence.set({ state: { cursor: 2 } });
    a.presence.set({ state: { tool: 'pen' } });
    await until(() => told.length > 0);
    // The member that does not wait is shown before the batch
    expect(told[0]?.shown?.state).toEqual({ tool: 'pen' });
    server.maintenance = false;
    await settle(server, a, b);
    await until(() => told.length > 1);
    expect(told.map((t) => t.shown?.state)).toEqual([{ tool: 'pen' }, { tool: 'pen', cursor: 2 }]);
  });

  it('is sent again whole when a batch is refused for good', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    a.presence.set({ state: { tool: 'pen' } });
    await until(() => shownOf(b, A) !== undefined);
    server.batchBytes = 200;
    server.dropAll();
    await until(
      () => a.connection.welcome?.limits.batchBytes === 200 && a.connection.status === 'online',
    );
    const before = server.received.filter((m) => m.type === 'presence').length;
    a.replica.write([figure(rid(A, 1), L1, 'V', { 'p.text': 'x'.repeat(400) })]);
    a.presence.set({ state: { cursor: 9 } }, { afterChanges: true });
    await until(() => a.replica.failed.length > 0);
    await until(() => shownOf(b, A)?.state.cursor === 9);
    const sent = server.received.filter((m) => m.type === 'presence').slice(before);
    expect(sent.at(-1)).toEqual({
      type: 'presence',
      whole: true,
      state: { tool: 'pen', cursor: 9 },
      drags: {},
    });
  });

  it('is sent whole on a connection again, and the others are forgotten and taken again', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    a.presence.set({ state: { cursor: [1, 1] } });
    b.presence.set({ state: { cursor: [2, 2] } });
    await until(() => shownOf(a, B) !== undefined && shownOf(b, A) !== undefined);
    const told = heard(a);
    const hellos = server.received.filter((m) => m.type === 'hello').length;
    server.dropAll();
    // Forgotten when the connection ended
    await until(() => told.some((t) => t.writer === B && t.shown === null));
    await settle(server, a, b);
    await until(() => shownOf(a, B) !== undefined && shownOf(b, A) !== undefined);
    const after = server.received.slice(
      server.received.findIndex(
        (_m, i) =>
          server.received.slice(0, i + 1).filter((x) => x.type === 'hello').length > hellos,
      ),
    );
    expect(after.filter((m) => m.type === 'presence')).toContainEqual({
      type: 'presence',
      whole: true,
      state: { cursor: [1, 1] },
      drags: {},
    });
    expect(shownOf(a, B)).toEqual({ state: { cursor: [2, 2] }, drags: {} });
  });

  it('of a writer whose connection ended is gone after its last batch', async () => {
    const server = sequencer();
    const a = connected(server, A);
    const b = connected(server, B);
    await settle(server, a, b);
    const told = heard(b);
    a.presence.set({ state: { cursor: 1 } });
    await until(() => told.length > 0);
    a.history.edit([figure(rid(A, 1), L1, 'V')]);
    a.connection.sendWaiting();
    await until(() => server.hub.getSerial(A, 1) !== undefined);
    // The network of A fails: the sequencer tells the others
    for (const c of [...server.connections]) {
      if (server.received.length > 0 && c.writer === A) c.drop();
    }
    a.connection.close();
    await until(() => told.some((t) => t.writer === A && t.shown === null));
    const gone = told.find((t) => t.writer === A && t.shown === null);
    expect(gone?.serial).toBeGreaterThanOrEqual(server.hub.getSerial(A, 1) as number);
    expect(b.presence.listOthers().has(A)).toBe(false);
  });

  it('that would be over the limit is refused, and stays as it was', async () => {
    const server = sequencer();
    server.presenceBytes = 64;
    const a = connected(server, A);
    await settle(server, a);
    expect(a.presence.limit).toBe(64);
    a.presence.set({ state: { cursor: [1, 2] } });
    try {
      a.presence.set({ state: { text: 'x'.repeat(100) } });
      expect.unreachable();
    } catch (e) {
      expect((e as TsuzuriError).code).toBe('limit');
    }
    expect(a.presence.own).toEqual({ state: { cursor: [1, 2] }, drags: {} });
    await server.delivered();
    expect(server.received.filter((m) => m.type === 'presence')).toHaveLength(1);
  });

  it('is not sent to a sequencer without the capability', async () => {
    const server = sequencer();
    server.capabilities = [];
    const a = connected(server, A);
    await settle(server, a);
    expect(a.presence.passedOn).toBe(false);
    a.presence.set({ state: { cursor: [1, 2] } });
    a.presence.leave();
    await server.delivered();
    expect(server.received.filter((m) => m.type === 'presence')).toEqual([]);
    expect(() => a.presence.set({ state: { x: 1 } })).not.toThrow(TsuzuriError);
  });
});

describe('the presence of another writer that waits for its serial', () => {
  let serial = 0;
  const taken = () => {
    serial = 0;
    const p = new Presence({ getConfirmedSerial: () => serial, getWriter: () => A });
    const told: (Pick<ShownPresence, 'state' | 'drags'> | null)[] = [];
    const heard = () =>
      p.subscribe((_, shown) => told.push(shown && { state: shown.state, drags: shown.drags }));
    const receive = (m: Record<string, Value>) => p.receive({ type: 'presence', writer: B, ...m });
    /** The confirmed state moves, and the presence is not told so */
    const move = (to: number) => {
      serial = to;
    };
    const reach = (to: number) => {
      move(to);
      p.confirm();
    };
    return { presence: p, heard, told, receive, reach, move };
  };

  it('is never shown over a value that came after it', () => {
    const { heard, told, receive, reach } = taken();
    heard();
    receive({ state: { cursor: 1 }, serial: 2 });
    // The sequencer passed the one before on: the later one follows no batch
    receive({ state: { cursor: 2 } });
    receive({ state: { tool: 'pen' } });
    expect(told).toEqual([{ state: { tool: 'pen' }, drags: {} }]);
    reach(2);
    expect(told.at(-1)).toEqual({ state: { tool: 'pen', cursor: 2 }, drags: {} });
  });

  it('waits no longer than what holds a member of it', () => {
    const { heard, told, receive, reach } = taken();
    heard();
    receive({ state: { cursor: 1 }, serial: 2 });
    receive({ drags: { grab: 1 }, serial: 4 });
    receive({ state: { cursor: 2 } });
    reach(2);
    expect(told).toEqual([{ state: { cursor: 2 }, drags: {} }]);
    reach(4);
    expect(told.at(-1)).toEqual({ state: { cursor: 2 }, drags: { grab: 1 } });
  });

  it('takes away every member it does not name when it is whole, those that wait too', () => {
    const { heard, told, receive, reach } = taken();
    heard();
    receive({ drags: { grab: 1 } });
    receive({ drags: { grab: null }, state: { typed: 1 }, serial: 3 });
    // It waits with what it takes the place of: what it drags stays until the batch that writes it
    receive({ state: { cursor: 1 }, whole: true });
    expect(told).toEqual([{ state: {}, drags: { grab: 1 } }]);
    reach(3);
    expect(told.slice(1)).toEqual([{ state: { cursor: 1 }, drags: {} }]);
    receive({ whole: true, serial: 4 });
    reach(4);
    expect(told.slice(2)).toEqual([null]);
  });

  it('is not told gone while a later value of a member waits', () => {
    const { heard, told, receive, reach } = taken();
    heard();
    receive({ state: { cursor: 0 } });
    receive({ state: { cursor: 1 }, whole: true, serial: 3 });
    receive({ state: { cursor: 2 } });
    reach(3);
    expect(told.splice(0)).toEqual([
      { state: { cursor: 0 }, drags: {} },
      { state: { cursor: 2 }, drags: {} },
    ]);
    // Of what a whole one named, only a later value waits, and it shows no other
    receive({ state: { tool: 'pen' }, whole: true, serial: 5 });
    receive({ state: { tool: 'brush' }, serial: 6 });
    reach(5);
    reach(6);
    expect(told.splice(0)).toEqual([
      { state: {}, drags: {} },
      { state: { tool: 'brush' }, drags: {} },
    ]);
    // Of each member the last value only waits, that it is taken away too: the one before stays
    receive({ drags: { grab: 'old' } });
    receive({ state: { cursor: 1 }, whole: true, serial: 7 });
    receive({ drags: { grab: 'new' }, serial: 8 });
    reach(7);
    expect(told.at(-1)).toEqual({ state: { cursor: 1 }, drags: { grab: 'old' } });
    reach(8);
    expect(told.at(-1)).toEqual({ state: { cursor: 1 }, drags: { grab: 'new' } });
  });

  it('is not told before it shows a member, nor gone when it showed none', () => {
    const { heard, presence, told, receive, reach } = taken();
    heard();
    receive({ state: { cursor: 1 }, user: { id: 'b' }, serial: 2 });
    receive({ state: { cursor: null }, serial: 3 });
    expect(presence.listOthers().size).toBe(0);
    reach(3);
    receive({ whole: true });
    expect(told).toEqual([]);
  });

  it('is shown before one that came after its serial was reached, though it was not told so', () => {
    const { heard, told, receive, reach, move } = taken();
    heard();
    receive({ state: { cursor: 1 }, serial: 2 });
    move(2);
    receive({ state: { cursor: 2 } });
    receive({ state: { cursor: 3 }, serial: 4 });
    move(4);
    receive({ whole: true });
    reach(4);
    expect(told.map((t) => t?.state.cursor)).toEqual([1, 2, 3, undefined]);
    expect(told.at(-1)).toBeNull();
  });

  it('is forgotten when a listener ends the connection meanwhile', () => {
    for (const isFirst of [true, false]) {
      const { presence, heard, told, receive, reach, move } = taken();
      presence.connect({ send: () => {}, getFollowed: () => null }, { passedOn: true, limit: 0 });
      if (!isFirst) heard();
      presence.subscribe((_, shown) => {
        if (shown) presence.disconnect();
      });
      if (isFirst) heard();
      receive({ state: { cursor: 1 }, serial: 2 });
      receive({ writer: C, state: { cursor: 1 }, serial: 2 });
      reach(2);
      // A listener called after it hears only what is so now
      const ended = isFirst ? [null] : [{ state: { cursor: 1 }, drags: {} }, null];
      expect(told.splice(0)).toEqual(ended);
      expect(presence.listOthers().size).toBe(0);
      // The same as another presence comes, which is of the connection that ended
      presence.connect({ send: () => {}, getFollowed: () => null }, { passedOn: true, limit: 0 });
      receive({ state: { cursor: 1 }, serial: 4 });
      move(4);
      receive({ state: { cursor: 2 } });
      expect(told).toEqual(ended);
      expect(presence.listOthers().size).toBe(0);
    }
  });

  it('leaves no connection open that a listener ended as it opened', () => {
    const { presence, receive } = taken();
    const link = { send: () => {}, getFollowed: () => null };
    presence.connect(link, { passedOn: true, limit: 0 });
    receive({ state: { cursor: 1 } });
    presence.subscribe((_, shown) => {
      if (!shown) presence.disconnect();
    });
    presence.connect(link, { passedOn: true, limit: 0 });
    expect(presence.passedOn).toBe(false);
  });

  it('is told to every listener in order, though one makes a later one shown', () => {
    const { presence, heard, told, receive, reach } = taken();
    presence.subscribe((_, shown) => {
      if (shown?.state.cursor === 1) reach(3);
    });
    heard();
    receive({ state: { cursor: 1 }, serial: 2 });
    receive({ state: { tool: 'pen' }, serial: 3 });
    reach(2);
    expect(told).toEqual([{ state: { cursor: 1, tool: 'pen' }, drags: {} }]);
  });
});

describe('the bytes of the presence of this writer, counted member by member', () => {
  const LIMIT = 100_000;
  const link: PresenceLink = { send: () => {}, getFollowed: () => null };
  const made = (): Presence => {
    const p = new Presence({ getConfirmedSerial: () => 0, getWriter: () => A });
    p.connect(link, { passedOn: true, limit: LIMIT });
    return p;
  };
  /** A member too large for any limit of these tests, to have the bytes counted told */
  const PROBE = 'p'.repeat(LIMIT);

  /**
   * The bytes counted with the probe set besides what the presence holds, which the probe being
   * refused leaves as it was; they are those of the presence written whole with the probe
   */
  const expectCounted = (p: Presence): void => {
    const before = p.own;
    let told: number | undefined;
    try {
      p.set({ state: { probe: PROBE } });
    } catch (e) {
      expect((e as TsuzuriError).code).toBe('limit');
      told = (e as TsuzuriError).details?.bytes as number;
    }
    const whole = encodeCanonicalValue({
      state: { ...before.state, probe: PROBE },
      drags: before.drags,
    }).length;
    expect(told).toBe(whole);
    expect(p.own).toEqual(before);
  };

  it('follows members set, set again and taken away, in state and in drags', () => {
    const p = made();
    expectCounted(p);
    p.set({ state: { cursor: [1.5, 2.5], tool: 'pen' } });
    expectCounted(p);
    // A name in state and the same name in drags are two members
    p.set({ drags: { cursor: { id: 'x' } } });
    expectCounted(p);
    // A name of characters of more than one byte in UTF-8
    p.set({ state: { カーソル: 'あいう' } });
    expectCounted(p);
    p.set({ state: { cursor: [3, 4, 5, 6], tool: 'eraser' }, drags: { cursor: null } });
    expectCounted(p);
    p.set({ state: { tool: null, missing: null } });
    expectCounted(p);
  });

  it('is that of no member once every member is set to null, and after leave', () => {
    const p = made();
    p.set({ state: { cursor: [1, 2], tool: 'pen' }, drags: { grab: { id: 'x' } } });
    p.set({ state: { cursor: null, tool: null }, drags: { grab: null } });
    expect(p.own).toEqual({ state: {}, drags: {} });
    expectCounted(p);
    p.set({ state: { cursor: [1, 2] }, drags: { grab: { id: 'y' } } });
    p.leave();
    expectCounted(p);
    p.set({ state: { cursor: [7, 8] } });
    expectCounted(p);
  });

  it('stays across a connection that ends and opens again with another limit', () => {
    const p = made();
    p.set({ state: { cursor: [1, 2], text: 'abc' }, drags: { grab: { id: 'x' } } });
    p.disconnect();
    p.connect(link, { passedOn: true, limit: LIMIT + 10 });
    expectCounted(p);
    p.set({ state: { text: 'abcdef' } });
    expectCounted(p);
  });

  it('counts the members set while there is no limit once a limit is told', () => {
    const p = new Presence({ getConfirmedSerial: () => 0, getWriter: () => A });
    p.set({ state: { cursor: [1, 2], text: 'abc' } });
    p.connect(link, { passedOn: true, limit: 0 });
    p.set({ drags: { grab: { id: 'x' } } });
    p.disconnect();
    p.connect(link, { passedOn: true, limit: LIMIT });
    p.set({ state: { text: 'abcd' } });
    expectCounted(p);
    p.set({ state: { cursor: null } });
    expectCounted(p);
  });

  it('follows the number of the members past what one byte holds', () => {
    const p = made();
    const members = (from: number, to: number, value: Value | null) =>
      Object.fromEntries(Array.from({ length: to - from }, (_, i) => [`m${from + i}`, value]));
    // With the probe, 127 members and 128 members of state
    p.set({ state: members(0, 126, 1) });
    expectCounted(p);
    p.set({ state: members(126, 127, 1) });
    expectCounted(p);
    p.set({ state: members(127, 200, 2), drags: members(0, 130, true) });
    expectCounted(p);
    p.set({ state: members(126, 200, null), drags: members(1, 130, null) });
    expectCounted(p);
  });

  it('forgets the bytes counted while there is no limit, and counts them again', () => {
    const p = made();
    p.set({ state: { cursor: [1, 2], text: 'abc' }, drags: { grab: { id: 'x' } } });
    expectCounted(p);
    p.disconnect();
    p.connect(link, { passedOn: true, limit: 0 });
    p.set({ state: { tool: 'pen', text: 'abcdefgh' }, drags: { grab: null } });
    p.disconnect();
    p.connect(link, { passedOn: true, limit: LIMIT });
    expectCounted(p);
    p.set({ state: { cursor: null } });
    expectCounted(p);
  });

  it('refuses a value nested deeper than 24, and sets nothing', () => {
    const p = made();
    let deep: Value = 1;
    for (let i = 0; i < 24; i++) deep = [deep];
    p.set({ state: { cursor: deep } });
    expectCounted(p);
    expect(() => p.set({ state: { cursor: [deep] } })).toThrow(/nests too deep/);
    expect(() => p.set({ drags: { a: 1, b: { deep } } })).toThrow(/nests too deep/);
    expect(p.own).toEqual({ state: { cursor: deep }, drags: {} });
    expectCounted(p);
  });

  it('is kept as it was when a setting over the limit is refused', () => {
    const p = new Presence({ getConfirmedSerial: () => 0, getWriter: () => A });
    p.connect(link, { passedOn: true, limit: 64 });
    p.set({ state: { cursor: [1, 2] } });
    expect(() => p.set({ state: { text: 'x'.repeat(100) }, drags: { a: 1 } })).toThrow(
      TsuzuriError,
    );
    expect(p.own).toEqual({ state: { cursor: [1, 2] }, drags: {} });
    const whole = (state: Record<string, Value>) =>
      encodeCanonicalValue({ state, drags: {} }).length;
    // The bytes counted after the refusal are told by the next setting over the limit
    try {
      p.set({ state: { text: 'y'.repeat(50) } });
      expect.unreachable();
    } catch (e) {
      expect((e as TsuzuriError).details?.bytes).toBe(
        whole({ cursor: [1, 2], text: 'y'.repeat(50) }),
      );
    }
    // A setting within the limit is set
    p.set({ state: { text: 'y'.repeat(10) } });
    expect(p.own.state.text).toBe('y'.repeat(10));
  });
});
