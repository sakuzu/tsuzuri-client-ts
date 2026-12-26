// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Texts merged character by character: writers who add and delete characters of one text all
 * keep what they did; characters added at the same place by two writers go in the order of their
 * serials; a whole write of a text makes new characters (the protocol, sections 5.6, 7.5 and 8.12)
 */

import type { Operation } from '../../src/batch.js';
import { runBatches } from '../vector-runner.js';
import {
  A,
  B,
  C,
  DRAWING,
  eid,
  eq,
  figure,
  L1,
  rec,
  rid,
  S,
  type Scenario,
  Seq,
} from './common.js';

const N = 'name';

/** The ids of the characters of the name of the first layer, `Layer 1`, made by the setup */
const layer = (i: number) => eid(S, 1, i);

const insert = (
  writer: string,
  batch: number,
  at: { after?: string; before?: string },
  text: string,
  id = L1,
  first = 0,
): Operation => ({
  type: 'textInsert',
  id,
  field: N,
  ...at,
  character: eid(writer, batch, first),
  text,
});

const del = (characters: string[], id = L1): Operation => ({
  type: 'textDelete',
  id,
  field: N,
  characters,
});

const restore = (
  characters: string[],
  writer: string,
  batchNumber: number,
  id = L1,
): Operation => ({
  type: 'textRestore',
  id,
  field: N,
  characters,
  condition: { revision: { writer, batchNumber } },
});

const nameOf = (s: Parameters<NonNullable<Scenario['check']>>[0], id = L1) => rec(s, id).fields[N];

function twoPlaces(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [insert(A, 1, { before: layer(0) }, 'My ')]);
  q.add(B, 1, [insert(B, 1, { after: layer(6) }, ' 2024')]);
  return {
    name: 'text-insert-two-places',
    description:
      'Two writers add characters at two places of one text at once, one before its first character and one after its last: both stay. The text keeps the table of its characters, those of its whole write with the ids of that write.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok'],
    check: (s) => eq(nameOf(s), 'My Layer 1 2024', 'name'),
  };
}

function afterSame(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [insert(A, 1, { after: layer(4) }, 'aa')]);
  q.add(B, 1, [insert(B, 1, { after: layer(4) }, 'bb')]);
  return {
    name: 'text-insert-after-same',
    description:
      'Two writers add characters right after the same character at once: the later serial goes right after it, and the characters of each insert stay together.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok'],
    check: (s) => eq(nameOf(s), 'Layerbbaa 1', 'name'),
  };
}

function beforeSame(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [insert(A, 1, { before: layer(5) }, 'aa')]);
  q.add(B, 1, [insert(B, 1, { before: layer(5) }, 'bb')]);
  return {
    name: 'text-insert-before-same',
    description:
      'Two writers add characters right before the same character at once: the later serial goes right before it.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok'],
    check: (s) => eq(nameOf(s), 'Layeraabb 1', 'name'),
  };
}

function typingRuns(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [insert(A, 1, { after: layer(6) }, 'a')]);
  q.add(B, 1, [insert(B, 1, { after: layer(6) }, 'x')]);
  q.add(A, 2, [insert(A, 2, { after: eid(A, 1, 0) }, 'b')]);
  q.add(B, 3, [insert(B, 2, { after: eid(B, 1, 0) }, 'y')]);
  q.add(A, 4, [insert(A, 3, { after: eid(A, 2, 0) }, 'c')]);
  return {
    name: 'text-typing-runs',
    description:
      'Two writers type at the same place at once, each character after the one it typed before, their batches taken in turn: the run of each writer stays together, and the later run goes first.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => eq(nameOf(s), 'Layer 1xyabc', 'name'),
  };
}

function codePoints(): Scenario {
  const q = new Seq().setup();
  // A pair of surrogates is one character, and so is a letter that a mark after it combines with
  q.add(A, 1, [insert(A, 1, { after: layer(6) }, ' \u{1F600}e\u0301')]);
  q.add(B, 1, [insert(B, 1, { after: eid(A, 1, 1) }, '!')]);
  q.add(C, 1, [del([eid(A, 1, 3)])]);
  return {
    name: 'text-code-points',
    description:
      'A character is a Unicode code point: a pair of surrogates is one character with one id, and a letter and the mark that combines with it are two. A writer adds after the character of the pair, another deletes the mark.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    check: (s) => eq(nameOf(s), 'Layer 1 \u{1F600}!e', 'name'),
  };
}

function deleteAndInsert(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [del([layer(1), layer(2), layer(3), layer(4)])]);
  q.add(B, 1, [insert(B, 1, { after: layer(3) }, 'X')]);
  return {
    name: 'text-delete-and-insert',
    description:
      'A writer deletes characters while another adds after one of them: a deleted character stays as a tombstone, so what is added after it keeps its place.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok'],
    check: (s) => eq(nameOf(s), 'LX 1', 'name'),
  };
}

function deleteTwice(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [del([layer(5), layer(6)])]);
  q.add(B, 1, [del([layer(6)])]);
  q.add(C, 1, [del([layer(6), layer(0)])]);
  return {
    name: 'text-delete-twice',
    description:
      'Writers delete the same character: a character that is a tombstone already is unchanged, and keeps the revision of the delete that made it one. A delete of a tombstone and of a live character is applied.',
    batches: q.batches,
    expect: ['ok', 'ok', ['unchanged'], 'ok'],
    check: (s) => eq(nameOf(s), 'ayer', 'name'),
  };
}

function restoreLost(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [del([layer(0)])]);
  q.add(B, 1, [del([layer(1)])]);
  // A takes its delete back: only the character it deleted comes back
  q.add(A, 2, [restore([layer(0), layer(1)], A, 1)]);
  return {
    name: 'text-restore-lost',
    description:
      'A restore brings back each character whose revision is the delete its condition names: it is applied and names in lost the characters whose condition did not hold, a character another writer deleted.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok'],
    checkResults: (r) =>
      eq(r[3].operations, [{ status: 'applied', lost: [layer(1)] }], 'the restore'),
    check: (s) => eq(nameOf(s), 'Lyer 1', 'name'),
  };
}

function restoreNone(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [del([layer(0)])]);
  q.add(B, 1, [del([layer(0)]), del([layer(1)])]);
  // The condition holds for no character: one deleted by another writer, named twice, and one
  // that is not a tombstone; then a restore of a character that is not a tombstone alone, and one
  // that brings back a character beside one that is not a tombstone
  q.add(C, 1, [
    restore([layer(1), layer(2), layer(1)], A, 1),
    restore([layer(2)], A, 1),
    restore([layer(0), layer(2)], A, 1),
  ]);
  return {
    name: 'text-restore-none',
    description:
      'A restore that brings back no character is conditionFailed when the condition did not hold for a character, and names those in lost, each once: a character whose tombstone has another revision. A character that is not a tombstone is unchanged for it and is not in lost, as for a restoreMany: a restore that names only such characters is unchanged. Each is skipped alone; the restore after them in the batch is applied.',
    batches: q.batches,
    expect: ['ok', 'ok', ['unchanged', 'applied'], ['conditionFailed', 'unchanged', 'applied']],
    checkResults: (r) =>
      eq(
        r[3].operations,
        [
          { status: 'conditionFailed', lost: [layer(1)] },
          { status: 'unchanged', lost: [] },
          { status: 'applied', lost: [] },
        ],
        'the restores',
      ),
    check: (s) => eq(nameOf(s), 'Lyer 1', 'name'),
  };
}

function wholeWriteThenInsert(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'set', id: L1, field: N, value: 'Roads' }]);
  // B had not seen the whole write: the characters it names are no longer in the field
  q.add(B, 1, [
    insert(B, 1, { after: layer(6) }, ' 2024'),
    del([layer(0)]),
    { type: 'set', id: L1, field: 'visible', value: false },
  ]);
  q.add(C, 2, [insert(C, 1, { after: eid(A, 1, 4) }, '!')]);
  return {
    name: 'text-whole-write-then-insert',
    description:
      'A whole write of a text makes new characters and keeps none of those before it as tombstones: an insert after, and a delete of, a character the field no longer has are skipped alone (missing), and the rest of their batch is applied. A writer who saw the whole write names its characters.',
    batches: q.batches,
    expect: ['ok', 'ok', ['missing', 'missing', 'applied'], 'ok'],
    check: (s) => {
      eq(nameOf(s), 'Roads!', 'name');
      eq(rec(s, L1).fields.visible, false, 'visible');
    },
  };
}

function wholeWriteSameValue(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'set', id: L1, field: N, value: 'Roads' }]);
  q.add(B, 1, [
    { type: 'set', id: L1, field: N, value: 'Roads' },
    insert(B, 1, { after: eid(B, 1, 4) }, '!', L1, 5),
  ]);
  return {
    name: 'text-whole-write-same-value',
    description:
      'A batch writes a text whole and adds characters after those of that write; another writer wrote the same value first: the whole write changes nothing and makes no character (unchanged), and the insert that names them is missing.',
    batches: q.batches,
    expect: ['ok', 'ok', ['unchanged', 'missing']],
    check: (s) => eq(nameOf(s), 'Roads', 'name'),
  };
}

function wholeWriteAfterEdit(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [insert(A, 1, { after: layer(6) }, '!')]);
  q.add(B, 2, [{ type: 'set', id: L1, field: N, value: 'Roads' }]);
  return {
    name: 'text-whole-write-after-edit',
    description:
      'A whole write of a text edited character by character makes new characters: the field keeps no table of them, and the ids of its characters are those of the whole write again.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok'],
    check: (s) => {
      eq(nameOf(s), 'Roads', 'name');
      eq(rec(s, L1).texts, undefined, 'texts');
    },
  };
}

function emptyText(): Scenario {
  const q = new Seq().setup();
  const g = rid(A, 1);
  q.add(A, 1, [{ type: 'create', id: g, kind: 'group', place: { parent: L1, key: 'V' } }]);
  // Neither saw a character: each adds at the start of a text that holds none
  q.add(A, 2, [insert(A, 2, {}, 'ab', g)]);
  q.add(B, 2, [insert(B, 1, {}, 'xy', g)]);
  q.add(A, 4, [insert(A, 3, { after: eid(A, 2, 1) }, 'c', g)]);
  return {
    name: 'text-insert-empty',
    description:
      'An insert into a field that holds no value starts from the empty string. Two writers who see a text with no character add at its start, naming none: both stay, the later serial first.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => eq(nameOf(s, g), 'xyabc', 'name'),
  };
}

function checks(): Scenario {
  const q = new Seq().setup();
  const g = rid(A, 1);
  // A field that does not merge as text
  q.add(A, 1, [
    { type: 'textInsert', id: L1, field: 'visible', character: eid(A, 1, 0), text: 'a' },
  ]);
  // An empty text
  q.add(A, 1, [insert(A, 2, { after: layer(0) }, '')]);
  // Both after and before
  q.add(A, 1, [insert(A, 3, { after: layer(0), before: layer(1) }, 'a')]);
  // The id of the first character is not of the writer and the batch
  q.add(A, 1, [insert(B, 1, { after: layer(0) }, 'a')]);
  // The record is not there
  q.add(A, 1, [insert(A, 5, {}, 'a', g)]);
  // The ids are taken: the first character of the whole write of the same batch
  q.add(A, 1, [
    { type: 'set', id: L1, field: N, value: 'Roads' },
    insert(A, 6, { after: eid(A, 6, 4) }, 'a'),
  ]);
  // The characters of a delete are not a list of character ids
  q.add(A, 1, [del(['x'])]);
  // A restore without a condition
  q.add(A, 1, [
    { type: 'textRestore', id: L1, field: N, characters: [layer(0)] } as unknown as Operation,
  ]);
  // A delete of a character the field does not have is skipped alone
  q.add(A, 1, [del([eid(B, 9, 0)]), insert(A, 9, { after: layer(6) }, '!')]);
  return {
    name: 'text-checks',
    description:
      'The checks of the operations of texts: a field that does not merge as text, an empty text, an insert that names both after and before, a first character of another writer or batch, a record that is not there, character ids that are taken, characters that are not character ids, and a restore without a condition skip the batch whole. A character the field does not have skips its operation alone (missing).',
    batches: q.batches,
    expect: [
      'ok',
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      { skip: 'missing', op: 0 },
      { skip: 'exists', op: 1 },
      { skip: 'invalid', op: 0 },
      { skip: 'invalid', op: 0 },
      ['missing', 'applied'],
    ],
    check: (s) => eq(nameOf(s), 'Layer 1!', 'name'),
  };
}

function notLive(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'delete', id: L1 }]);
  // B had not seen the delete
  q.add(B, 1, [insert(B, 1, { after: layer(6) }, '!'), del([layer(0)])]);
  q.add(A, 3, [
    { type: 'restore', id: L1, condition: { revision: { writer: A, batchNumber: 1 } } },
  ]);
  // A batch that deletes the record and then a character of it
  q.add(C, 4, [{ type: 'delete', id: L1 }, del([layer(1)])]);
  return {
    name: 'text-not-live',
    description:
      'Characters written to a record that is not live are kept in its tombstone (tombstoned), and show when the record comes back. A delete of a character after a delete of its record in the same batch changes nothing (unchanged): the character comes back with the record.',
    batches: q.batches,
    expect: ['ok', 'ok', ['tombstoned', 'tombstoned'], 'ok', ['applied', 'unchanged']],
    check: (s) => {
      eq(nameOf(s), 'ayer 1!', 'name');
      eq(rec(s, L1).deleted, true, 'deleted');
    },
  };
}

function undoInsert(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [insert(A, 1, { after: layer(6) }, ' abc')]);
  q.add(B, 2, [insert(B, 1, { after: eid(A, 1, 2) }, 'X')]);
  // A takes its insert back: the characters it made, and only those
  q.add(A, 2, [del([eid(A, 1, 0), eid(A, 1, 1), eid(A, 1, 2), eid(A, 1, 3)])], 'undo');
  // A takes the undo back: a redo of the undo of a delete
  q.add(A, 4, [restore([eid(A, 1, 0), eid(A, 1, 1), eid(A, 1, 2), eid(A, 1, 3)], A, 2)], 'redo');
  return {
    name: 'text-undo-insert',
    description:
      'An undo of an insert deletes the characters it made, and a redo brings them back with a restore: what another writer added among them meanwhile stays where it is.',
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok'],
    check: (s) => eq(nameOf(s), 'Layer 1 abXc', 'name'),
  };
}

function replaceKeepsIds(): Scenario {
  const q = new Seq().setup();
  q.add(A, 1, [{ type: 'set', id: L1, field: N, value: 'Roads' }]);
  q.add(A, 2, [insert(A, 2, { after: eid(A, 1, 4) }, '!')]);
  const v3 = runBatches(DRAWING, q.batches).state;
  q.add(B, 3, [insert(B, 1, { after: eid(A, 2, 0) }, '?')]);
  q.add(S, 4, [{ type: 'replace', snapshot: 'v3' }], 'job');
  // C wrote before the replace, having seen the characters of the version and the one B added
  q.add(C, 4, [insert(C, 1, { after: eid(A, 1, 0) }, 'x'), del([eid(B, 1, 0)])]);
  // A text written whole by what made its record, and one written whole by a set of the field
  const f = rid(A, 1);
  const g = rid(A, 2);
  q.add(A, 6, [figure(f, L1, 'W', { name: 'Fig' }), figure(g, L1, 'X')]);
  q.add(A, 7, [{ type: 'set', id: g, field: N, value: 'Gee' }]);
  const v8 = runBatches(DRAWING, q.batches, undefined, { v3 }).state;
  q.add(S, 8, [{ type: 'replace', snapshot: 'v8' }], 'job');
  q.add(B, 9, [
    insert(B, 2, { after: eid(A, 3, 2) }, 's', f),
    insert(B, 2, { after: eid(A, 4, 2) }, '!', g),
  ]);
  return {
    name: 'text-replace-keeps-ids',
    description:
      'A replace puts back the characters of the version with their ids: a write of a character the version holds stays, and one of a character added after the version is missing. Every character is then last written by the replace. The characters of a text written whole by a set of the field have the ids of that set, which the replace takes away as the revision of the field: the text keeps the table of its characters, so that their ids stay. A text written whole by what made its record keeps no table.',
    snapshots: { v3, v8 },
    batches: q.batches,
    expect: ['ok', 'ok', 'ok', 'ok', 'ok', ['applied', 'missing'], 'ok', 'ok', 'ok', 'ok'],
    check: (s) => {
      eq(nameOf(s), 'Rxoads!', 'name');
      eq(nameOf(s, f), 'Figs', 'the name of the first figure');
      eq(nameOf(s, g), 'Gee!', 'the name of the second figure');
    },
  };
}

export const scenarios: Scenario[] = [
  twoPlaces(),
  afterSame(),
  beforeSame(),
  typingRuns(),
  codePoints(),
  deleteAndInsert(),
  deleteTwice(),
  restoreLost(),
  restoreNone(),
  wholeWriteThenInsert(),
  wholeWriteSameValue(),
  wholeWriteAfterEdit(),
  emptyText(),
  checks(),
  notLive(),
  undoInsert(),
  replaceKeepsIds(),
];
