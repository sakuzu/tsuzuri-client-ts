// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Undo and redo of one writer (the protocol, section 10)
 *
 * An undo is a batch of the writer that writes back what a step of its own changed, as any other
 * write: each target the step wrote goes back to the value it had before the step, and a later
 * serial stays, so a target another writer wrote since is written over. A target the step did not
 * write keeps what others did. Only the restores carry a condition: the delete they take back is
 * still the last write of the tombstone (the protocol, section 10.2).
 *
 * - A step holds, for each of its targets, whether it is in effect or taken back. An undo writes
 *   the targets in effect that it can write, and a redo the targets taken back that it can write,
 *   each with the value it had just before the undo; a target it cannot write keeps its mark and
 *   goes with the step (the protocol, section 10.1)
 * - Whether an operation of an undo or a redo can be written is read from the shown state after
 *   the operations before it in the same batch: a write of a record that is not live, of an element
 *   that is a tombstone or under one, a move into a container its writer sees deleted, and a
 *   restore whose condition does not hold, are not written
 * - An undo or a redo that can write nothing sends nothing, and moves the step to the other side
 *   all the same
 * - The marks of a step are taken again when the batch of its undo or redo comes back with its
 *   serial: a target whose operation the rules skipped is as it was before
 * - What an operation changed is read from the state before its batch: the shown state when the
 *   batch is made, and the confirmed state when it comes back with its serial (the previous values
 *   of a step are taken then). A step that writes one target twice is put back to the value
 *   before the step, once; a step that writes a shape or a text field whole is put back by the
 *   whole value before it, the writes of its elements or characters in the same step with it,
 *   whichever of its batches wrote them
 * - A place is put back between the records that were next to it, where they are now; the
 *   records others added there stay
 * - A deleted point or part is brought back from its tombstone, so it keeps its place among the
 *   elements others added next to it
 * - A batch not sent yet that is the last waiting one is dropped instead, as if it had never been
 *   made; so is the undo or the redo of a step not sent yet, when the step goes back the other way
 * - The batches of one edit can be joined into one step (a text written as it is typed): the
 *   step is put back to what was there before its first batch, a restore on the condition that
 *   the last batch of the step that deleted its target is its last write. A batch made off the
 *   history that only made records can be taken onto it, for an edit that joins it
 */

import { isSameValue, Reference, type Value } from '@sakuzu/tabane';
import { type Applied, applyBatch, elementLast, textTableOf } from './apply.js';
import { attachName, type Condition, type Operation, type Selection } from './batch.js';
import { TsuzuriError } from './errors.js';
import { elementId, parseElementId, parseRecordId } from './ids.js';
import { compareKeys, keyBetween, spreadKeys } from './order-key.js';
import { batchKey, type IdMap, remapOperation, rowsOf } from './remap.js';
import {
  aheadEnvironment,
  type ReceivedBatch,
  type Replica,
  resetsOf,
  WAITING_SERIAL,
  type WriterChange,
  type WriterView,
} from './replica.js';
import { mergeOf } from './schema.js';
import { isSelection, selectionIds } from './selection.js';
import { deletedAncestor, type Shape, shapeValue } from './shape.js';
import {
  type BlockState,
  type DocumentRecord,
  isLive,
  OverlayRulesState,
  orderedChildKeys,
  placeOf,
  type RulesState,
  revisionOf,
} from './store.js';
import { codePoints, type TextCharacter } from './text.js';
import { compareUtf8 } from './util.js';

/** What putting back an operation takes: an operation, or a place between the records next to it */
type Intent =
  | {
      readonly type: 'operation';
      readonly operation: Operation;
      /**
       * A restore or a delete of one record of an operation of many records: the undo or the redo
       * writes the restores, or the deletes, of one condition next to each other as one
       * `restoreMany`, or one `deleteMany` (the protocol, section 10.2)
       */
      readonly many?: true;
    }
  | {
      readonly type: 'placeBack';
      readonly id: string;
      readonly parent: string | null;
      readonly prev: string | null;
      readonly next: string | null;
      /** The key it had there: taken again where a new one would grow long */
      readonly key: string;
    }
  /** The targets an operation that names the step takes back, by their keys (an extension's) */
  | { readonly type: 'step'; readonly keys: readonly string[] };

/** The key of the intent of the targets an operation that names the step takes back */
const NAMED_KEY = 'x';

/** The digits past which a key made for a record put back gives way to the key it had */
const LONG_KEY_LENGTH = 32;

/** Strings numbered in the order they are met: an id, a field or an element is held once */
class Names {
  readonly #numbers = new Map<string, number>();
  readonly #names: string[] = [];

  of(name: string): number {
    let n = this.#numbers.get(name);
    if (n === undefined) {
      n = this.#names.length;
      this.#names.push(name);
      this.#numbers.set(name, n);
    }
    return n;
  }

  at(n: number): string {
    return this.#names[n] as string;
  }
}

/**
 * The key of a target of a step: the numbers of its record and of what it is of the record, as one
 * number; a string for an intent of no target, which is a target of its own
 */
export type TargetKey = number | string;

/** The numbers of the targets of a record (a number of a record is below 2 ** 27) */
const TARGETS_OF_RECORD = 2 ** 26;

/**
 * How the rules of an extension take a step back by naming it in one operation rather than by
 * writing its values (the protocol, section 10), given to a history ({@link useStepNaming}). The
 * history holds the keys of the targets such an operation takes back as values it does not read:
 * what they are of is the extension's own
 */
export interface StepNaming {
  /** Whether the steps are taken back by naming them now */
  inUse(): boolean;
  /**
   * What an undo or a redo of a step is, before it is written (undefined: it is written as the
   * history writes it): `step` is the last step of a side, or the step a tag names
   * ({@link StepTags}), null when there is none. With `keepLimits`, the history keeps its limits
   * after it as after an undo or a redo written
   */
  before(
    direction: 'undo' | 'redo',
    step: StepState | null,
  ):
    | {
        /** What the undo or the redo returns */
        readonly result: HistoryResult;
        /** Whether the history keeps its limits after it */
        readonly keepLimits: boolean;
      }
    | undefined;
  /** Told the bytes of the budget of the history its steps do not take (with `maxBytes`) */
  leftBytes?(bytes: number): void;
  /** Whether an operation of a batch of a step is taken back by naming the step */
  names(op: Operation): boolean;
  /**
   * The keys of the targets an operation taken back by naming the step writes, read over the state
   * before its batch: `made` holds the records its step made before it, and `ofWhole` tells a field
   * the batch writes whole
   */
  targetsOf(
    op: Operation,
    state: RulesState,
    made: ReadonlySet<string>,
    ofWhole: (id: string, field: string) => boolean,
  ): readonly string[];
  /** The keys of the targets the rules read a batch of a step at a serial takes back by naming */
  takenBack(serial: number): readonly string[];
  /** Whether a target can be taken back or brought back over a state */
  live(key: string, state: RulesState): boolean;
  /** The operation that takes back the batches of a step of a writer by naming them */
  undoOf(writer: string, batches: readonly number[]): Operation;
  /** The operation that brings back what an undo of a batch took back */
  redoOf(writer: string, batchNumber: number): Operation;
  /**
   * What the rules decided of an operation that names a step, at a serial and an index (undefined:
   * nothing): a value the history gives back to {@link notTaken}
   */
  decided(serial: number, index: number): unknown;
  /**
   * The records of a target not taken back as the rules decided (null: none; undefined for a key
   * that is not of a target taken back by naming): a value the history gives back to
   * {@link putBack}
   */
  notTaken(key: TargetKey, decided: unknown): unknown;
  /**
   * The targets of a step with the marks of before put back on those of a key, of its records `of`
   * (every record when null): a target is cut where those end, so the others keep their marks.
   * `put` puts the marks on a target. Undefined for a key that is not of a target taken back by
   * naming
   */
  putBack<
    T extends {
      /** The key */
      readonly key: TargetKey;
      /** The undo or the redo that set its mark last (null for the step itself) */
      readonly markedBy: number | null;
    },
  >(
    targets: readonly T[],
    key: TargetKey,
    of: unknown,
    /** The undo or the redo whose marks go */
    mark: number,
    put: (t: T) => void,
  ): T[] | undefined;
  /** An operation made again under a new writer id ({@link Replica.changeWriter}) */
  remap(op: Operation, map: IdMap): Operation;
  /**
   * A key with the records and the elements a change of the writer made again: several, when it made
   * again some of the records of the key only
   */
  remapKey(key: string, recordIds: ReadonlyMap<string, string>, map: IdMap): readonly string[];
  /** What the target of a key is: every element of a field, one element, or another */
  kindOf(key: string): 'whole' | 'element' | 'other';
  /** The key of every element of a field of a record */
  wholeKey(id: string, field: string): string;
  /** The key of every element of the field of the key of one element (null for another key) */
  wholeOf(key: string): string | null;
  /** The record of a key (a record of its run, for a target of many records) */
  recordOf(key: string): string;
  /**
   * The keys of the targets of a step with none that shares records with another: the batches of a
   * step may write the same target by different records, and a record has its marks once
   */
  disjoint(keys: readonly string[]): readonly string[];
  /**
   * A key cut where the targets of the step had their marks by other records of it: the pieces,
   * each with the target whose marks it takes (none for a piece no target had). Undefined when the
   * key is taken whole
   */
  pieces<
    T extends {
      /** The key */
      readonly key: TargetKey;
    },
  >(
    key: string,
    marks: readonly T[],
  ):
    | readonly {
        /** The key */
        readonly key: string;
        /** The target whose marks it takes */
        readonly from?: T;
      }[]
    | undefined;
}

/** Gives a history how an extension takes steps back by naming them ({@link useStepNaming}) */
let giveNaming: (history: UndoHistory, naming: StepNaming) => void;

/**
 * Gives a history how the rules of an extension take a step back by naming it, from now on, for
 * the steps made from now on (a history given it before any step is made)
 */
export function useStepNaming(history: UndoHistory, naming: StepNaming): void {
  giveNaming(history, naming);
}

/** What an undo or a redo of a step reads of it before it is written ({@link StepNaming.before}) */
export interface StepState {
  /** Its batch was dropped before it was sent: a redo makes it again */
  readonly dropped: boolean;
  /** The serials of its batches applied */
  readonly serials: readonly number[];
  /**
   * Whether the undo or the redo would write an operation that names the step: the step has
   * targets taken back by naming it that the undo (those in effect) or the redo (those taken back)
   * would write, one of them live in the shown state, or one the operations the undo or the redo
   * writes before it may bring back. A step without one is put back by the operations of the
   * protocol alone
   */
  readonly names: boolean;
}

/** What makes a tag of a step a type of its own */
declare const stepTag: unique symbol;

/**
 * A value that names a step of a history ({@link StepTags}): it names the same step while the
 * step is in the history, when the step is made again under a new writer id or as a new batch, and
 * across its undos and redos. It names nothing once the step left the history, or was joined to
 * another
 */
export interface StepTag {
  /** Only the package makes one */
  readonly [stepTag]: true;
}

/** What an undo or a redo of a step a tag names did ({@link StepTags.undo}) */
export interface StepWriteResult {
  /** As an undo or a redo of the last step answers ({@link UndoHistory.undo}) */
  readonly result: HistoryResult;
  /** The numbers of every batch it made, in their order (none when it made none) */
  readonly batches: readonly number[];
  /**
   * Whether it wrote all it could: false when it stopped after its first batch (a later batch
   * would be skipped whole, or another error), and for a result an extension gave before it
   */
  readonly complete: boolean;
}

/**
 * The steps of a history named by tags (an extension's, {@link useStepTags}): an undo and a redo
 * of a step named, wherever it is, the step the last edit made, steps joined after they were
 * made, and steps let go of by the one that names them
 */
export interface StepTags {
  /**
   * The step the last edit made or joined ({@link UndoHistory.edit}, {@link UndoHistory.take}):
   * the step of the batches it made when a later batch would be skipped whole, null when it made
   * none (a take that put nothing), and once that step left the history
   */
  readonly lastEdit: StepTag | null;
  /** Whether a tag names a step of the history */
  has(tag: StepTag): boolean;
  /**
   * The order of two steps as the steps were first made (below 0 when `a` is before `b`): a step
   * made again under a new writer id in part is after the step it was cut from, and right before
   * the steps made after that one; a step made again as a new batch by a redo keeps its place,
   * though its batch is newer
   *
   * @throws TsuzuriError (`invalidInput`) for a tag that names no step
   */
  compare(a: StepTag, b: StepTag): number;
  /** What an undo or a redo of a step reads of it before it is written (null: no step) */
  stateOf(tag: StepTag, direction: 'undo' | 'redo'): StepState | null;
  /**
   * Whether a step can be joined to an earlier one: both are steps of the writer id of the replica
   * that were never taken back nor dropped, `earlier` before `later` (other steps may be between).
   * Without a naming in use, a step that writes a shape or a text field whole is not joined to one
   * that wrote its elements or characters: its value before is that of the earlier batches
   */
  canJoin(earlier: StepTag, later: StepTag): boolean;
  /**
   * Joins a step to an earlier one: an undo of `earlier` takes back the batches of both at once.
   * `later` names nothing from then on
   *
   * @throws TsuzuriError (`invalidState`) when it cannot ({@link canJoin})
   */
  join(earlier: StepTag, later: StepTag): void;
  /**
   * Takes back the targets of a step that are in effect, wherever the step is: those an undo that
   * stopped left too. The step is then a step to redo. Null when none is in effect, or the tag
   * names no step
   *
   * @throws What the undo threw before it made its first batch; after it, the undo stops and its
   *   result is not complete
   */
  undo(tag: StepTag): StepWriteResult | null;
  /**
   * Makes again the targets of a step that are taken back, as {@link undo} takes them back
   *
   * @throws What the redo threw before it made its first batch: `skipped` too, for a step dropped
   *   before it was sent that would be skipped whole now. The step stays where it is
   */
  redo(tag: StepTag): StepWriteResult | null;
  /**
   * Lets go of a step: it leaves the history, what it keeps leaves the bytes of the history, and
   * the naming is told the bytes left ({@link StepNaming.leftBytes}). Nothing for a tag that names
   * no step
   */
  release(tag: StepTag): void;
  /**
   * Whether the steps leave the history only when they are let go of (false when made): the
   * history then lets go of no step past its limits, nor of the steps to redo on a new edit, nor of
   * a step whose redo would be skipped whole (the redo throws, and the step stays)
   */
  keepSteps: boolean;
}

/** What the history tells the one that names its steps by tags ({@link useStepTags}) */
export interface StepTagEvents {
  /**
   * A step was cut where its writer id changed ({@link UndoHistory.changeWriter}): `from` names
   * its batches made before, and `tag` the step of its batches made again
   */
  split?(from: StepTag, tag: StepTag): void;
  /**
   * The history let go of steps by itself: nothing was left of them once a batch was forgotten
   * ({@link UndoHistory.forgetBatch}) or not made again under a new writer id, the history was
   * emptied ({@link UndoHistory.clear}), or, but with {@link StepTags.keepSteps}, the steps went
   * past its limits or were to redo when a new edit came, or a step dropped before it was sent would
   * be skipped whole at its redo ({@link UndoHistory.redo})
   */
  removed?(tags: readonly StepTag[]): void;
}

/** Gives the steps of a history named by tags ({@link useStepTags}) */
let giveTags: (history: UndoHistory, events: StepTagEvents) => StepTags;

/**
 * The steps of a history named by tags, for an extension that keeps steps of its own over them;
 * `events` are told what the history does to the steps by itself. One for a history: the same
 * steps when it is asked again, the events given first
 */
export function useStepTags(history: UndoHistory, events: StepTagEvents = {}): StepTags {
  return giveTags(history, events);
}

/** The keys of the targets of the steps of a history */
class TargetKeys {
  readonly names = new Names();

  /** How an extension takes steps back by naming them (undefined: none) */
  constructor(readonly naming?: StepNaming) {}
  /** The number of each target that is not a field nor an element of one */
  static readonly #PLACE = 0;
  static readonly #DELETED = 1;
  static readonly #BLOCK = 2;
  /** The number of each field, and of each of its elements */
  readonly #fields = new Map<string, { own: number; elements: Map<string, number> }>();
  #next = 3;

  #key(record: string, target: number): number {
    return this.names.of(record) * TARGETS_OF_RECORD + target;
  }

  #field(field: string): { own: number; elements: Map<string, number> } {
    let f = this.#fields.get(field);
    if (!f) {
      f = { own: this.#next++, elements: new Map() };
      this.#fields.set(field, f);
    }
    return f;
  }

  place(id: string): number {
    return this.#key(id, TargetKeys.#PLACE);
  }

  deleted(id: string): number {
    return this.#key(id, TargetKeys.#DELETED);
  }

  block(name: string): number {
    return this.#key(name, TargetKeys.#BLOCK);
  }

  field(id: string, field: string): number {
    return this.#key(id, this.#field(field).own);
  }

  element(id: string, field: string, element: string): number {
    const { elements } = this.#field(field);
    let n = elements.get(element);
    if (n === undefined) {
      n = this.#next++;
      elements.set(element, n);
    }
    return this.#key(id, n);
  }
}

/** What an intent kept as it is takes, about (an object of an operation and its fields) */
const OTHER_INTENT_BYTES = 200;

/** What a target of a step takes once its targets are joined, about (its object and its marks) */
const TARGET_BYTES = 160;

/** The bytes of a value written whole, about (an object of V8) */
function valueBytes(v: Value): number {
  if (v === null || typeof v !== 'object') return typeof v === 'string' ? 16 + v.length * 2 : 8;
  if (Array.isArray(v)) return 16 + v.reduce((t: number, x) => t + valueBytes(x as Value), 0);
  let n = 32;
  for (const [k, x] of Object.entries(v)) n += k.length * 2 + valueBytes(x as Value);
  return n;
}

/** What an entry of {@link IntentColumns} is */
const OTHER = 0;
const VERTEX_MOVE = 1;
const SET_VALUE = 2;
const SET_NONE = 3;
const RESTORE = 4;
const DELETE = 5;
const MANY_RESTORE = 6;
const MANY_DELETE = 7;

/**
 * What puts back the operations of a batch, as columns: the moves of vertices and the writes of a
 * field of many records hold a few numbers each, and the rest as they are. An intent is made when
 * it is read: a step is kept as long as the document is open, and read when it is taken back
 */
class IntentColumns implements Iterable<Intent> {
  readonly length: number;
  readonly #names: Names;
  readonly #kinds: Uint8Array;
  readonly #records: Int32Array;
  /** The field of an entry, the element of a move of a vertex, the condition of a restore */
  readonly #fields: Int32Array;
  readonly #elements: Int32Array;
  /** The numbers of the point of each move of a vertex (NaN for a null of it) */
  readonly #pointAt: Int32Array;
  readonly #numbers: Float64Array;
  readonly #values: (Value | undefined)[] | null;
  readonly #conditions: Condition[] = [];
  readonly #others = new Map<number, Intent>();

  /** An estimate of the bytes it takes: its columns, the values written whole and the rest */
  readonly bytes: number;

  constructor(list: readonly Intent[], names: Names) {
    const n = list.length;
    this.length = n;
    this.#names = names;
    this.#kinds = new Uint8Array(n);
    this.#records = new Int32Array(n);
    this.#fields = new Int32Array(n);
    this.#elements = new Int32Array(n);
    this.#pointAt = new Int32Array(n + 1);
    let numbers = 0;
    let values = false;
    for (const it of list) {
      if (it.type !== 'operation') continue;
      if (it.operation.type === 'vertexMove') numbers += it.operation.at.length;
      else if (it.operation.type === 'set') values = true;
    }
    this.#numbers = new Float64Array(numbers);
    this.#values = values ? new Array<Value | undefined>(n) : null;
    let at = 0;
    list.forEach((it, i) => {
      this.#pointAt[i] = at;
      const op = it.type === 'operation' ? it.operation : null;
      if (op?.type === 'vertexMove') {
        this.#kinds[i] = VERTEX_MOVE;
        this.#records[i] = names.of(op.id);
        this.#fields[i] = names.of(op.field);
        this.#elements[i] = names.of(op.element);
        for (const x of op.at) this.#numbers[at++] = x ?? Number.NaN;
      } else if (op?.type === 'set') {
        const has = Object.hasOwn(op, 'value');
        this.#kinds[i] = has ? SET_VALUE : SET_NONE;
        this.#records[i] = names.of(op.id);
        this.#fields[i] = names.of(op.field);
        if (has) (this.#values as (Value | undefined)[])[i] = op.value;
      } else if (op?.type === 'restore') {
        this.#kinds[i] = it.type === 'operation' && it.many ? MANY_RESTORE : RESTORE;
        this.#records[i] = names.of(op.id);
        this.#elements[i] = this.#conditionOf(op.condition);
      } else if (op?.type === 'delete') {
        this.#kinds[i] = it.type === 'operation' && it.many ? MANY_DELETE : DELETE;
        this.#records[i] = names.of(op.id);
      } else {
        this.#others.set(i, it);
      }
    });
    this.#pointAt[n] = at;
    let bytes = 17 * n + 4 + this.#numbers.byteLength + this.#others.size * OTHER_INTENT_BYTES;
    for (const v of this.#values ?? []) if (v !== undefined) bytes += valueBytes(v);
    this.bytes = bytes;
  }

  /** The number of a condition: the restores of a batch name one */
  #conditionOf(c: Condition): number {
    const last = this.#conditions[this.#conditions.length - 1];
    if (last === c) return this.#conditions.length - 1;
    this.#conditions.push(c);
    return this.#conditions.length - 1;
  }

  #at(i: number): Intent {
    const names = this.#names;
    const kind = this.#kinds[i];
    if (kind === OTHER) return this.#others.get(i) as Intent;
    const id = names.at(this.#records[i] as number);
    let operation: Operation;
    if (kind === VERTEX_MOVE) {
      const at: (number | null)[] = [];
      for (let k = this.#pointAt[i] as number; k < (this.#pointAt[i + 1] as number); k++) {
        const x = this.#numbers[k] as number;
        at.push(Number.isNaN(x) ? null : x);
      }
      const field = names.at(this.#fields[i] as number);
      const element = names.at(this.#elements[i] as number);
      operation = { type: 'vertexMove', id, field, element, at };
    } else if (kind === SET_VALUE) {
      const field = names.at(this.#fields[i] as number);
      operation = { type: 'set', id, field, value: this.#values?.[i] as Value };
    } else if (kind === SET_NONE) {
      operation = { type: 'set', id, field: names.at(this.#fields[i] as number) };
    } else if (kind === RESTORE || kind === MANY_RESTORE) {
      operation = {
        type: 'restore',
        id,
        condition: this.#conditions[this.#elements[i] as number] as Condition,
      };
    } else {
      operation = { type: 'delete', id };
    }
    return kind === MANY_RESTORE || kind === MANY_DELETE
      ? { type: 'operation', operation, many: true }
      : { type: 'operation', operation };
  }

  *[Symbol.iterator](): Iterator<Intent> {
    for (let i = 0; i < this.length; i++) yield this.#at(i);
  }
}

/** A writer and the number of one of its batches */
interface BatchRef {
  readonly writer: string;
  readonly batchNumber: number;
}

/** A target of a step: what one of its operations changed, and whether it is in effect */
interface Target {
  readonly key: TargetKey;
  /** What takes it back */
  undo: Intent;
  /** What brings it back: the value it had just before the undo that took it back */
  redo: Intent | null;
  /** Whether it is in effect (else taken back) */
  inEffect: boolean;
  /** The undo or the redo that set its mark last ({@link Action.mark}; null for the step itself) */
  markedBy: number | null;
  /**
   * The last redo that wrote it, when it was a delete: a restore that takes it back names it in
   * place of the delete of the step
   */
  lastRedo: BatchRef | null;
  /** A target an operation that names the step took back: the undo, which a redo names */
  by: BatchRef | null;
}

/** A batch of a step, and how to put back its operations, read from the state before it */
interface Part {
  readonly batch: number;
  /** Its operations, until it came back with its serial: what puts them back is read by then */
  operations: readonly Operation[];
  /** The records it makes */
  readonly made: readonly string[];
  /** The indexes of the operations that only make room for a key: no target of the step */
  readonly spread?: ReadonlySet<number>;
  intents: IntentColumns;
  /** Its serial, once it came back with it */
  serial?: number;
  /**
   * Of a batch refused (its number is then 0, that of no batch): the targets of it alone that a redo
   * written before the refusal writes again, by whether the redo was applied. What puts them back is
   * kept while the redo waits, and then while what it wrote is in effect
   */
  redone?: Map<TargetKey, boolean>;
}

/** A step of the history: the batches of one edit, and the targets they wrote */
interface Step {
  /** The writer of its batches */
  writer: string;
  parts: Part[];
  readonly purpose: string;
  /** Its targets as they were last joined: read them by `targetsOf`, which joins them again */
  targets: Target[];
  /** The keys of the targets of the history */
  readonly keys: TargetKeys;
  /**
   * A batch joined it, or the previous values of one of its batches came, since its targets were
   * joined: they are joined again when they are read. A step that was never taken back nor made
   * again holds no mark (its targets are what its batches wrote), so its targets wait to be read,
   * and joining a batch to it costs only that batch, however many it holds
   */
  stale: boolean;
  /** Whether it was taken back or brought back once (a later edit no longer joins it) */
  moved: boolean;
  /** Its batch was dropped before it was sent: a redo makes it again */
  dropped: boolean;
  /**
   * A batch of it was refused for good, or skipped whole, and left it: it leaves the history when
   * the batches left turn out to have changed nothing
   */
  lost: boolean;
  /** What names it ({@link StepTags}) */
  readonly tag: StepTag;
  /**
   * Where it is among the steps as their batches were made: the number of the step it was made as,
   * then how many times it was cut from that step under a new writer id
   */
  readonly order: readonly [number, number];
}

/** The marks of a target, to put back */
interface Marks {
  readonly inEffect: boolean;
  readonly redo: Intent | null;
  readonly markedBy: number | null;
  readonly lastRedo: BatchRef | null;
  readonly by: BatchRef | null;
}

/** An undo or a redo of a step that waits for its serial */
interface Action {
  readonly step: Step;
  /** The steps cut from it since, under a new writer id: the undo or the redo wrote them too */
  readonly cut?: readonly Step[];
  readonly direction: 'undo' | 'redo';
  /**
   * What its marks name: a number of its own in the history, not that of its batch, which another
   * batch may have once the writer id changed
   */
  readonly mark: number;
  /** The targets each of its operations wrote, by the index of the operation */
  written: readonly (readonly TargetKey[])[];
  /**
   * The characters of each of its operations that is a `textRestore`, in the order of the
   * targets it wrote (undefined for another operation)
   */
  readonly characters?: readonly (readonly string[] | undefined)[];
  /**
   * The marks of the targets it wrote before it (put right when the undo or the redo that set them
   * was not applied)
   */
  readonly before: Map<TargetKey, Marks>;
  /** Whether the undo or the redo is this batch alone (not split into batches over the limit) */
  readonly alone: boolean;
}

/**
 * What an extension adds to what an undo or a redo did (the protocol, section 22), as the keys of
 * this interface: an extension adds one by declaring it in this interface of this module
 * (`declare module`). The protocol adds none
 */
// biome-ignore lint/suspicious/noEmptyInterface: the results of extensions are declared into it
export interface ExtensionHistoryResults {}

/**
 * What an undo or a redo did: the batch made, `dropped` (the batch it takes back was not sent and
 * is dropped instead), `unchanged` (it could write nothing and sent nothing; the step moved to the
 * other side all the same, but for a step dropped before it was sent that would be skipped whole
 * now, which leaves the history; with {@link StepTags.keepSteps} its redo throws, and it stays), or
 * null when there is no step to take back or make again
 */
export type HistoryResult = number | 'dropped' | 'unchanged' | keyof ExtensionHistoryResults | null;

/** The limits of a history ({@link UndoHistory}) */
export interface UndoHistoryOptions {
  /**
   * The most steps it keeps on each side, the oldest let go of first (the oldest an undo can take
   * back, or the farthest a redo can make again): an undo stops at the oldest kept. No limit when
   * omitted
   */
  readonly maxSteps?: number;
  /**
   * The bytes of what its steps keep to put themselves back, an estimate. Past it, the oldest
   * steps are let go of, the last one kept. No limit when omitted
   */
  readonly maxBytes?: number;
}

/** The undo and redo of a replica's writer */
export class UndoHistory {
  readonly #undo: Step[] = [];
  readonly #redo: Step[] = [];
  /** The number of the next undo or redo ({@link Action.mark}) */
  #nextMark = 1;
  /** The undos and redos that wait for their serials, by the writer and the number of their batch */
  readonly #actions = new Map<string, Action>();
  /** The batches the last write off the history made ({@link write}), while it is the last write */
  #lastWrite: readonly number[] | null = null;
  /**
   * The first number of the batches made since what the shown state held last changed otherwise
   * than by the batches of this writer applied as they were shown: the confirmed state before a
   * batch of this number or after is what the batch was made over
   */
  #sameFrom = 0;
  /** How many times the replica was reset when the history last looked */
  #resets = 0;
  /** The keys of the targets of the steps */
  #keys = new TargetKeys();
  /** How an extension takes steps back by naming them (undefined: none) */
  #naming: StepNaming | undefined;
  /** The number the next step made gets ({@link Step.order}) */
  #made = 0;
  /** The step the last edit made or joined ({@link StepTags.lastEdit}) */
  #lastEdit: StepTag | null = null;
  /** Whether the steps leave only when they are let go of ({@link StepTags.keepSteps}) */
  #keepSteps = false;
  /** What is told of the steps the history lets go of by itself, and of those cut */
  #events: StepTagEvents | undefined;
  /** The steps named by tags, once an extension asked for them */
  #tags: StepTags | undefined;

  readonly #limits: UndoHistoryOptions;

  static {
    giveNaming = (history, naming) => {
      history.#naming = naming;
      history.#keys = new TargetKeys(naming);
    };
    giveTags = (history, events) => history.#tagsOf(events);
  }

  constructor(
    /** The replica whose edits it holds */
    readonly replica: Replica,
    limits: UndoHistoryOptions = {},
  ) {
    this.#limits = limits;
  }

  /** An estimate of the bytes its steps keep to put themselves back */
  get bytes(): number {
    let n = 0;
    for (const step of this.#undo) n += stepBytes(step);
    for (const step of this.#redo) n += stepBytes(step);
    return n;
  }

  /**
   * Keeps the steps within the limits: the oldest let go of past the most steps and the bytes (none
   * with {@link StepTags.keepSteps}); the naming is told the bytes left
   */
  #keepLimits(): void {
    const { maxSteps, maxBytes } = this.#limits;
    const keep = this.#keepSteps;
    const gone: Step[] = [];
    if (maxSteps !== undefined && !keep) {
      while (this.#undo.length > maxSteps) gone.push(this.#letGo(this.#undo));
      while (this.#redo.length > maxSteps) gone.push(this.#letGo(this.#redo));
    }
    if (maxBytes !== undefined) {
      let own = this.bytes;
      while (!keep && own > maxBytes && this.#undo.length + this.#redo.length > 1) {
        const step = this.#letGo(this.#undo.length > 1 ? this.#undo : this.#redo);
        gone.push(step);
        own -= stepBytes(step);
      }
      this.#naming?.leftBytes?.(Math.max(0, maxBytes - own));
    }
    this.#removed(gone);
  }

  /** Tells the steps the history let go of by itself */
  #removed(steps: readonly Step[]): void {
    if (steps.length === 0) return;
    if (steps.some((s) => s.tag === this.#lastEdit)) this.#lastEdit = null;
    this.#events?.removed?.(steps.map((s) => s.tag));
  }

  /** A new step, after the others in the order of {@link StepTags.compare} */
  #newStep(writer: string, parts: Part[], purpose: string): Step {
    return newStep(writer, parts, purpose, this.#keys, [this.#made++, 0]);
  }

  /** Lets go of the oldest step of a side: nothing waits for its undo or redo any more */
  #letGo(side: Step[]): Step {
    const step = side.shift() as Step;
    for (const [n, a] of this.#actions) if (a.step === step) this.#actions.delete(n);
    return step;
  }

  /** Whether there is a step to take back */
  get canUndo(): boolean {
    return this.#undo.length > 0;
  }

  /** Whether there is a step to make again */
  get canRedo(): boolean {
    return this.#redo.length > 0;
  }

  /** The number of steps an undo can take back */
  get undoStepCount(): number {
    return this.#undo.length;
  }

  /** The number of steps a redo can make again */
  get redoStepCount(): number {
    return this.#redo.length;
  }

  /**
   * Makes a batch of an edit and puts it on the history. An edit whose message would be over the
   * limit of the sequencer ({@link Replica.batchBytes}) is made as several batches, in the order of
   * its operations, joined into one step (the protocol, sections 10.1 and 11.7). Returns the number
   * of its (first) batch
   *
   * @param options.join - The batch joins the last step, when it is a step of this writer id that
   *   was never taken back: the step then takes back both batches at once
   * @param options.spread - The operations of the edit that only make room for a key
   *   (`spreadKeys`): they are written with it, and no step puts them back
   * @throws TsuzuriError (`skipped`) when a batch would be skipped whole: nothing is made when it
   *   is the first; when a later one is, the batches before it are made and on the history, and
   *   `made` of the details is the number of their operations (`operation` counts from the first
   *   operation of the edit)
   */
  edit(
    operations: readonly Operation[],
    purpose = 'edit',
    options: {
      readonly join?: boolean;
      readonly spread?: ReadonlySet<Operation>;
      /** What its writer saw when it began ({@link Replica.viewNow}); what it sees now if omitted */
      readonly view?: WriterView;
      /** The serial its writer saw when it began, without a view ({@link Replica.write}) */
      readonly seen?: number;
    } = {},
  ): number {
    const top = this.#undo.at(-1);
    const writer = this.replica.writer;
    let step =
      options.join && top && !top.moved && !top.dropped && top.writer === writer ? top : null;
    this.#lastWrite = null;
    this.#lastEdit = null;
    let first: number | undefined;
    let made = 0;
    // The batches of one edit are written from what its writer saw before the first
    const from =
      options.view === undefined && options.seen === undefined
        ? { view: this.replica.viewNow() }
        : { view: options.view, seen: options.seen };
    try {
      for (const ops of this.replica.split(operations, purpose, from)) {
        const spread = indexesOf(ops, options.spread);
        const intents = this.#intents(
          ops,
          this.replica.shown,
          { writer, batchNumber: this.replica.nextBatchNumber },
          { spread, ...(step && { earlier: step.parts }) },
        );
        const { batchNumber: batch } = this.#writeAfter(ops, purpose, made, from);
        const part = this.#part(batch, ops, spread, intents);
        if (step) {
          step.parts.push(part);
          step.stale = true;
        } else {
          step = this.#newStep(writer, [part], purpose);
          this.#undo.push(step);
        }
        this.#lastEdit = step.tag;
        first ??= batch;
        made += ops.length;
      }
    } finally {
      if (first !== undefined) {
        this.#clearRedo();
        this.#keepLimits();
      }
    }
    return first as number;
  }

  /** A batch of a step */
  #part(
    batch: number,
    operations: readonly Operation[],
    spread: ReadonlySet<number> | undefined,
    intents: readonly Intent[],
  ): Part {
    return {
      batch,
      operations,
      made: madeBy(operations),
      ...(spread && { spread }),
      intents: new IntentColumns(intents, this.#keys.names),
    };
  }

  /**
   * Makes one of the batches of a write split into batches, after `made` operations of it made in
   * the batches before: a refusal tells how many those were
   */
  #writeAfter(
    operations: readonly Operation[],
    purpose: string,
    made: number,
    from: { readonly view?: WriterView; readonly seen?: number },
  ) {
    try {
      return this.replica.write(operations, purpose, from);
    } catch (e) {
      if (made === 0 || !(e instanceof TsuzuriError) || e.code !== 'skipped') throw e;
      throw new TsuzuriError('skipped', e.message, {
        ...e.details,
        operation: made + (e.details?.operation ?? 0),
        made,
      });
    }
  }

  /**
   * Puts on the history a batch of this writer made off it (`write`) that waits for its serial
   * and only makes records (`create`, and `max`): a step that takes them back, for an edit of
   * them that joins it. The first batch of the last write off the history, when it was split into
   * batches, puts them all into the step
   *
   * @returns Whether it was put (false for a batch that does not wait, or that does more)
   */
  take(batchNumber: number): boolean {
    this.#lastEdit = null;
    const writer = this.replica.writer;
    const numbers =
      this.#lastWrite?.[0] === batchNumber ? this.#lastWrite : ([batchNumber] as const);
    const parts: Part[] = [];
    let purpose = '';
    for (const n of numbers) {
      const batch = this.replica.waiting.find((b) => b.batchNumber === n && b.writer === writer);
      if (!batch) return false;
      if (!batch.operations.every((op) => op.type === 'create' || op.type === 'max')) return false;
      const intents: Intent[] = [];
      for (const op of batch.operations) {
        if (op.type !== 'create') continue;
        intents.push({ type: 'operation', operation: { type: 'delete', id: op.id } });
      }
      parts.push(this.#part(n, batch.operations, undefined, intents.reverse()));
      purpose ||= batch.purpose;
    }
    this.#lastWrite = null;
    const step = this.#newStep(writer, parts, purpose);
    this.#undo.push(step);
    this.#lastEdit = step.tag;
    this.#clearRedo();
    this.#keepLimits();
    return true;
  }

  /**
   * Makes a batch that is not put on the history (a batch of setup, a job), or several when its
   * message would be over the limit of the sequencer ({@link Replica.batchBytes}). Returns the
   * number of its (first) batch
   *
   * @throws TsuzuriError (`skipped`) as {@link edit}
   */
  write(operations: readonly Operation[], purpose: string): number {
    const batches: number[] = [];
    let made = 0;
    try {
      const from = { view: this.replica.viewNow() };
      for (const ops of this.replica.split(operations, purpose, from)) {
        batches.push(this.#writeAfter(ops, purpose, made, from).batchNumber);
        made += ops.length;
      }
    } finally {
      this.#lastWrite = batches.length > 0 ? batches : null;
    }
    return batches[0] as number;
  }

  /** Puts back the last step */
  undo(): HistoryResult {
    const result = this.#back(this.#undo, this.#redo, 'undo');
    if (result !== null && this.#keepsLimits) this.#keepLimits();
    return result;
  }

  /** Makes again the last step put back */
  redo(): HistoryResult {
    const result = this.#back(this.#redo, this.#undo, 'redo');
    if (result !== null && this.#keepsLimits) this.#keepLimits();
    return result;
  }

  /** Whether the last undo or redo keeps the limits after it */
  #keepsLimits = true;

  #back(from: Step[], to: Step[], direction: 'undo' | 'redo'): HistoryResult {
    this.#lastWrite = null;
    this.#keepsLimits = true;
    const step = from.at(-1);
    if (this.#naming) {
      const before = this.#naming.before(direction, step ? this.#stateOf(step, direction) : null);
      if (before !== undefined) {
        this.#keepsLimits = before.keepLimits;
        return before.result;
      }
    }
    if (!step) return null;
    from.pop();
    try {
      if (step.dropped) return this.#again(step, to);
      const dropped = this.#dropLast(step, direction);
      if (dropped) {
        to.push(step);
        if (step.lost) this.#dropEmptied();
        return 'dropped';
      }
      const made = this.#write(step, direction);
      step.moved = true;
      to.push(step);
      return made;
    } catch (e) {
      const skipped = e instanceof TsuzuriError && e.code === 'skipped';
      if (step.dropped && skipped && !this.#keepSteps) {
        // It would be skipped whole now (what it wrote was made by a batch refused since, or
        // another writer moved a container under it): kept, it would stop each redo, and hold the
        // steps under it
        this.#removed([step]);
        return 'unchanged';
      }
      from.push(step);
      throw e;
    }
  }

  /**
   * Makes again a step whose batch was dropped before it was sent, as a new batch: the step it is
   * then, named by the same tag, goes on a side. Returns the number of the batch
   */
  #again(step: Step, to: Step[]): number {
    const part = step.parts[0] as Part;
    const writer = this.replica.writer;
    const { spread } = part;
    const number = this.replica.nextBatchNumber;
    const remap = this.#renumbering(writer, part.batch, number);
    const operations = remap(part.operations);
    const intents = this.#intents(
      operations,
      this.replica.shown,
      { writer, batchNumber: number },
      { spread },
    );
    const { batchNumber: batch } = this.replica.write(operations, step.purpose);
    const again = newStep(
      writer,
      [this.#part(batch, operations, spread, intents)],
      step.purpose,
      this.#keys,
      step.order,
      step.tag,
    );
    to.push(again);
    // The steps dropped before it name what it made by its number
    for (const s of this.#redo) {
      if (!s.dropped || s.writer !== writer) continue;
      s.parts = s.parts.map((p) => ({ ...p, operations: remap(p.operations) }));
    }
    return batch;
  }

  /**
   * Gives operations the new number of a batch dropped and made again: the ids of the elements and
   * the characters it made, and the conditions on it, name its number
   */
  #renumbering(writer: string, before: number, after: number) {
    // A step dropped under a writer id before made none (its batch is 0 here, the number the
    // elements of the rows of an attach have: `changeWriter`)
    if (before === 0) return (operations: readonly Operation[]) => operations;
    const map: IdMap = {
      records: new Map(),
      batches: new Map([[batchKey(writer, before), { writer, batchNumber: after }]]),
    };
    return (operations: readonly Operation[]) => operations.map((op) => this.#remap(op, map));
  }

  /** An operation with the ids a map makes again */
  #remap(op: Operation, map: IdMap): Operation {
    return this.#naming ? this.#naming.remap(op, map) : remapOperation(op, map);
  }

  /** What an undo or a redo of a step reads of it before it is written */
  #stateOf(step: Step, direction: 'undo' | 'redo'): StepState {
    return {
      dropped: step.dropped,
      serials: step.parts.flatMap((p) => (p.serial === undefined ? [] : [p.serial])),
      names: !step.dropped && this.#names(step, direction),
    };
  }

  /**
   * Whether an undo or a redo of a step would write an operation that names it: a target taken back
   * by naming it among those it would write, live in the shown state, or that one of the operations
   * it writes may bring back ({@link StepState.names})
   */
  #names(step: Step, direction: 'undo' | 'redo'): boolean {
    const naming = this.#naming;
    if (!naming) return false;
    const named = (t: Target) => t.undo.type === 'step';
    const candidates = candidatesOf(step, direction);
    if (!candidates.some(named)) return false;
    const shown = this.replica.shown;
    if (candidates.some((t) => named(t) && naming.live(t.key as string, shown))) return true;
    return candidates.some(
      (t) => !named(t) && bringsBack(direction === 'undo' ? undoOf(t) : t.redo),
    );
  }

  /**
   * Takes back an undo or a redo by dropping its batch, when its batch was not sent and is the last
   * waiting one: the undo of a step of one batch not sent, or the undo or the redo of a step not
   * sent that the step goes back from
   */
  #dropLast(step: Step, direction: 'undo' | 'redo'): boolean {
    const last = this.replica.waiting.at(-1);
    if (!last || !this.replica.isUnsent(last.batchNumber)) return false;
    const key = batchKey(last.writer, last.batchNumber);
    const action = this.#actions.get(key);
    if (action) {
      // An undo or a redo split into batches is taken back by a redo or an undo, not dropped
      if (action.step !== step || action.direction === direction || !action.alone) return false;
      if (!this.replica.dropUnsent(last.batchNumber)) return false;
      this.#actions.delete(key);
      putBackMarks(step, wholeOf(action), action.mark);
      this.#pruneRedone([step]);
      return true;
    }
    // A step of one batch not sent: dropped as if it had never been made
    if (
      direction !== 'undo' ||
      step.moved ||
      step.parts.length !== 1 ||
      step.writer !== this.replica.writer ||
      (step.parts[0] as Part).batch !== last.batchNumber ||
      !this.replica.dropUnsent(last.batchNumber)
    ) {
      return false;
    }
    step.dropped = true;
    return true;
  }

  /**
   * Writes an undo or a redo of a step: the targets it can write, read operation by operation over
   * the shown state. Nothing is sent when it can write none
   */
  #write(
    step: Step,
    direction: 'undo' | 'redo',
    report?: { readonly batches: number[]; complete: boolean },
  ): number | 'unchanged' {
    const writer = this.replica.writer;
    const next = this.replica.nextBatchNumber;
    // The batch each operation goes in, a later one when the undo or the redo is split into
    // batches over the limit: what puts back an operation names its batch (a restore that takes
    // back a delete of it), so each operation has its own, set once the operations are split
    const refs: { writer: string; batchNumber: number }[] = [];
    const scratch = new OverlayRulesState(this.replica.shown);
    const order = new ChildOrder(scratch);
    const named = (t: Target) => t.undo.type === 'step';
    const going = new Set<string>();
    if (direction === 'undo')
      for (const part of step.parts) for (const id of part.made) going.add(id);
    const candidates = candidatesOf(step, direction);
    const ops: Operation[] = [];
    const written: TargetKey[][] = [];
    /** The targets each operation writes, and what puts each back */
    const writes: { target: Target; inverse: Intent | null }[][] = [];
    /** Whether each operation puts back a record of an operation of many records */
    const many: boolean[] = [];
    let stepDone = false;
    for (const t of candidates) {
      if (named(t)) {
        // The targets an operation that names the step takes back, or those that bring them back,
        // are read over the state where it is: at the first of them
        if (stepDone) continue;
        stepDone = true;
        const naming = this.#naming as StepNaming;
        const live = candidates.filter((x) => named(x) && naming.live(x.key as string, scratch));
        if (live.length === 0) continue;
        if (direction === 'undo') {
          ops.push(
            naming.undoOf(
              step.writer,
              step.parts.flatMap((p) => (p.redone ? [] : [p.batch])),
            ),
          );
          written.push(live.map((x) => x.key));
          writes.push(live.map((x) => ({ target: x, inverse: null })));
          many.push(false);
        } else {
          // One that brings back for each undo that took back a part of the step
          const undos = new Map<string, Target[]>();
          for (const x of live) {
            const by = x.by as BatchRef;
            const k = `${by.writer}/${by.batchNumber}`;
            const list = undos.get(k);
            if (list) list.push(x);
            else undos.set(k, [x]);
          }
          const byNumber = [...undos.values()].sort(
            (p, q) =>
              ((p[0] as Target).by as BatchRef).batchNumber -
              ((q[0] as Target).by as BatchRef).batchNumber,
          );
          for (const list of byNumber) {
            const by = (list[0] as Target).by as BatchRef;
            ops.push(naming.redoOf(by.writer, by.batchNumber));
            written.push(list.map((x) => x.key));
            writes.push(list.map((x) => ({ target: x, inverse: null })));
            many.push(false);
          }
        }
        for (let i = refs.length; i < ops.length; i++) refs.push({ writer, batchNumber: next });
        continue;
      }
      const intent = direction === 'undo' ? undoOf(t) : (t.redo as Intent);
      const [op, ...around] = resolve(intent, scratch, order, going);
      if (!op || !writable(op, scratch)) continue;
      const me = { writer, batchNumber: next };
      let inverse =
        direction === 'undo' ? (this.#intents([op], scratch, me, { order })[0] ?? null) : null;
      // What puts back a record of an operation of many records goes with the others again
      if (intent.type === 'operation' && intent.many && inverse?.type === 'operation') {
        inverse = { ...inverse, many: true };
      }
      // An operation the rules would skip (a move into a record under it) is not written. The value
      // of a field merged as the last write is taken on a record that can be written, and what
      // comes after reads neither it nor what it wrote: it is not applied twice
      if (!this.#lastValue(scratch, op) && !this.#over(scratch, op, me.batchNumber, order))
        continue;
      ops.push(op);
      refs.push(me);
      written.push([t.key]);
      writes.push([{ target: t, inverse }]);
      many.push(intent.type === 'operation' && intent.many === true);
      // The keys made again around a place that had no key left: no target, their order stays
      for (const other of around) {
        if (!this.#over(scratch, other, next, order)) continue;
        ops.push(other);
        refs.push({ writer, batchNumber: next });
        written.push([]);
        writes.push([]);
        many.push(false);
      }
    }
    if (ops.length === 0) return 'unchanged';
    joinMany(this.replica.shown, ops, refs, written, writes, many);
    joinTexts(ops, refs, written, writes, many);
    const fromView = { view: this.replica.viewNow() };
    const parts = this.replica.split(ops, direction, fromView);
    let first: number | undefined;
    let at = 0;
    for (const part of parts) {
      const from = at;
      at += part.length;
      // The number the batch of the part gets
      const number = this.replica.nextBatchNumber;
      for (let i = from; i < at; i++) (refs[i] as { batchNumber: number }).batchNumber = number;
      let batch: number;
      try {
        ({ batchNumber: batch } = this.replica.write(part, direction, fromView));
      } catch (e) {
        // A later batch that would be skipped whole: its targets keep their marks, and go with the
        // step as targets it could not write. With a report, so does a later batch that throws
        // otherwise: the batches made stay, and the report tells it stopped
        const skipped = e instanceof TsuzuriError && e.code === 'skipped';
        if (first === undefined || (!skipped && !report)) throw e;
        if (report) report.complete = false;
        break;
      }
      first ??= batch;
      report?.batches.push(batch);
      const mark = this.#nextMark++;
      const before = new Map<TargetKey, Marks>();
      for (const list of writes.slice(from, at)) {
        for (const { target, inverse } of list) {
          before.set(target.key, marksOf(target));
          target.markedBy = mark;
          if (direction === 'undo') {
            target.inEffect = false;
            target.redo = inverse;
            if (named(target)) target.by = { writer, batchNumber: batch };
          } else {
            target.inEffect = true;
            target.by = null;
            // A restore that takes back this redo names it
            target.lastRedo = { writer, batchNumber: batch };
          }
        }
      }
      this.#actions.set(batchKey(writer, batch), {
        step,
        direction,
        mark,
        written: written.slice(from, at),
        characters: ops.slice(from, at).map(charactersOf),
        before,
        alone: parts.length === 1,
      });
    }
    return first as number;
  }

  /** Whether an operation writes a value of a field merged as the last write */
  #lastValue(state: RulesState, op: Operation): boolean {
    if (op.type !== 'set') return false;
    const kind = state.getRecordHead
      ? state.getRecordHead(op.id)?.kind
      : state.getRecord(op.id)?.kind;
    return kind !== undefined && mergeOf(this.replica.schema, kind, op.field) === 'register';
  }

  /**
   * Applies an operation of an undo or a redo over a scratch state, for the ones after it; returns
   * whether the rules applied it. `order` follows the state
   */
  #over(state: RulesState, op: Operation, batch: number, order: ChildOrder): boolean {
    const from = op.type === 'place' ? (state.getRecord(op.id)?.place ?? null) : null;
    const applied = applyBatch(
      state,
      {
        writer: this.replica.writer,
        batchNumber: batch,
        seen: this.replica.confirmed.serial,
        purpose: 'undo',
        operations: [op],
        serial: WAITING_SERIAL,
      },
      aheadEnvironment(this.replica),
    );
    if (applied.skipped !== undefined) return false;
    order.follow(op, from);
    return true;
  }

  /**
   * Takes the marks of a step again when the batch of its undo or redo comes back with its serial,
   * and the previous values of a step when one of its batches does; forgets the steps of a batch
   * skipped whole, and everything after the document was replaced or migrated
   */
  receive(r: ReceivedBatch): void {
    // A snapshot the replica opened from may hold what others wrote under the batches that wait
    const resets = resetsOf(this.replica);
    if (resets !== this.#resets) {
      this.#resets = resets;
      this.#sameFrom = this.replica.nextBatchNumber;
    }
    const asShown = r.own && r.applied.operations.every((o) => o.status === 'applied');
    // A batch accepted before the writer id changed keeps the writer id and the number it had: one
    // of the batches made again has the same number
    const { writer, batchNumber: n } = r.batch;
    // It was made over the batches before it: one that waits still has no serial before this one
    const madeOver =
      r.own &&
      writer === this.replica.writer &&
      n >= this.#sameFrom &&
      !this.replica.waiting.some((b) => b.writer === writer && b.batchNumber < n);
    if (!asShown || r.applied.skipped) this.#sameFrom = this.replica.nextBatchNumber;
    if (!r.own) {
      const whole = (op: Operation) => op.type === 'replace' || op.type === 'migrate';
      if (!r.applied.skipped && r.batch.operations.some(whole)) this.clear();
      return;
    }
    const key = batchKey(writer, n);
    const action = this.#actions.get(key);
    if (action) {
      this.#actions.delete(key);
      this.#takeMarks(action, { writer, batchNumber: n }, r.applied);
      this.#settled(action);
      return;
    }
    if (r.applied.skipped) {
      this.#forgetBatch(writer, n);
      return;
    }
    // The previous values of the step, read from the confirmed state before its batch
    const step = this.#stepOf(writer, n);
    const part = step?.parts.find((p) => p.batch === n);
    if (!step || !part) return;
    part.serial = r.applied.serial;
    // Applied as it was shown over what it was made over, its operations read from the state
    // before it what they read when it was made
    const named = this.#naming?.inUse() === true;
    if (r.previous && (named || !asShown || !madeOver)) this.#readAgain(r, step, part);
    // What puts them back is read: it is not made again, and they no longer wait
    part.operations = [];
    if (step.lost) this.#dropEmptied();
  }

  /** What puts back a batch of a step, read from the confirmed state before it */
  #readAgain(r: ReceivedBatch, step: Step, part: Part): void {
    const n = part.batch;
    const previous = r.previous as NonNullable<ReceivedBatch['previous']>;
    const naming = this.#naming?.inUse() ? this.#naming : undefined;
    const before = new OverlayRulesState(this.replica.confirmed, { rowsApart: !!naming });
    for (const [id, rec] of previous.records) before.putRecord(id, rec);
    for (const [name, b] of previous.blocks) before.putBlock(name, b);
    let intents = this.#intents(
      part.operations,
      before,
      { writer: step.writer, batchNumber: n },
      {
        results: r.applied,
        ...(part.spread && { spread: part.spread }),
        earlier: step.parts.slice(0, step.parts.indexOf(part)),
      },
    );
    // Taken back by naming the step, the targets are those the rules read
    if (naming) {
      const keys = naming.takenBack(r.applied.serial);
      const at = intents.findIndex((it) => it.type === 'step');
      intents = intents.filter((it) => it.type !== 'step');
      if (keys.length > 0) {
        intents.splice(at < 0 ? intents.length : at, 0, { type: 'step', keys });
      }
    }
    part.intents = new IntentColumns(intents, this.#keys.names);
    step.stale = true;
    // The marks of a step taken back or made again are joined now, from the marks they have now
    if (step.moved) targetsOf(step);
    this.#keepLimits();
  }

  /** The marks of the targets an undo or a redo wrote, as the rules applied it */
  #takeMarks(action: Action, batch: BatchRef, applied: Applied): void {
    if (applied.skipped !== undefined) {
      this.#notWritten(action);
      return;
    }
    const steps = [action.step, ...(action.cut ?? [])];
    const redone =
      action.direction === 'redo'
        ? steps.flatMap((s) => s.parts.flatMap((p) => (p.redone ? [p.redone] : [])))
        : [];
    const unchanged: TargetKey[] = [];
    const back: MarksBack[] = [];
    action.written.forEach((keys, i) => {
      const status = applied.operations[i]?.status;
      const kept = status === 'applied' || status === 'unchanged' || status === 'tombstoned';
      // The records of a restoreMany, and the characters of a textRestore, whose condition did
      // not hold keep their marks of before
      const lost = applied.operations[i]?.lost;
      const characters = action.characters?.[i];
      let lostKeys: Set<TargetKey> | null = null;
      if (lost?.length && characters) {
        const gone = new Set(lost);
        lostKeys = new Set(keys.filter((_, j) => gone.has(characters[j] as string)));
      } else if (lost?.length) {
        lostKeys = new Set<TargetKey>(lost.map((id) => this.#keys.deleted(id)));
      }
      // An operation that names a step: the targets the rules took back or brought back, by
      // records; the records of a target it did not take back keep their marks of before
      const naming = this.#naming;
      const decided =
        kept && naming?.inUse() === true ? naming.decided(applied.serial, i) : undefined;
      for (const key of keys) {
        const m = action.before.get(key);
        if (!m) continue;
        if (decided !== undefined) {
          const left = (naming as StepNaming).notTaken(key, decided);
          if (left !== undefined) {
            if (left !== null) back.push({ key, of: left, marks: m });
            continue;
          }
        }
        if (!kept || lostKeys?.has(key)) back.push({ key, of: null, marks: m });
        else if (status === 'unchanged') unchanged.push(key);
        else for (const of of redone) if (of.has(key)) of.set(key, true);
      }
    });
    this.#putBack(action, back);
    if (action.direction === 'redo') this.#keepLastRedo(action, steps, unchanged, batch);
  }

  /**
   * A redo that found targets as it makes them (its undo was not applied, say) wrote nothing on them:
   * what deleted them last is what it was before the redo, and the next undo names that
   */
  #keepLastRedo(
    action: Action,
    steps: readonly Step[],
    unchanged: readonly TargetKey[],
    batch: BatchRef,
  ): void {
    const wrote = (r: BatchRef | null) =>
      r !== null && r.batchNumber === batch.batchNumber && r.writer === batch.writer;
    const keys = new Set(unchanged);
    if (keys.size === 0) return;
    for (const step of steps) {
      for (const t of targetsOf(step)) {
        if (!keys.has(t.key) || !wrote(t.lastRedo)) continue;
        t.lastRedo = (action.before.get(t.key) as Marks).lastRedo;
      }
    }
    for (const a of this.#actions.values()) {
      if (![a.step, ...(a.cut ?? [])].some((s) => steps.includes(s))) continue;
      for (const key of keys) {
        const before = a.before.get(key);
        if (!before || !wrote(before.lastRedo)) continue;
        a.before.set(key, { ...before, lastRedo: (action.before.get(key) as Marks).lastRedo });
      }
    }
  }

  /** The undos and the redos of the steps of an action that wait after it */
  #laterOf(action: Action): Action[] {
    const steps = new Set([action.step, ...(action.cut ?? [])]);
    return [...this.#actions.values()].filter(
      (a) => a !== action && [a.step, ...(a.cut ?? [])].some((s) => steps.has(s)),
    );
  }

  /**
   * Puts back the marks of before an undo or a redo that was not applied at all: on its step, and
   * among the marks the undos and the redos of the step that wait after it hold as those before
   * them
   */
  #notWritten(action: Action): void {
    this.#putBack(action, wholeOf(action));
  }

  /**
   * Puts back marks of before an undo or a redo: on its steps, and among the marks the undos and
   * the redos of those steps that wait after it hold as those before them
   */
  #putBack(action: Action, back: readonly MarksBack[]): void {
    if (back.length === 0) return;
    const { mark } = action;
    for (const step of [action.step, ...(action.cut ?? [])]) putBackMarks(step, back, mark);
    for (const a of this.#laterOf(action)) {
      const held = [...a.before].map(([key, marks]) => ({ key, whole: key, ...marks }));
      const put = putBackOn(held, this.#naming, back, mark, (t, m) => Object.assign(t, m));
      a.before.clear();
      for (const { key, whole: _, ...marks } of put) a.before.set(key, marks);
      if (put === held) continue;
      // A key cut in pieces is cut among the targets the action wrote too
      const pieces = new Map<TargetKey, TargetKey[]>();
      for (const { key, whole } of put) {
        const list = pieces.get(whole);
        if (list) list.push(key);
        else pieces.set(whole, [key]);
      }
      a.written = a.written.map((keys) => keys.flatMap((k) => pieces.get(k) ?? [k]));
    }
  }

  /**
   * Takes a batch that was not applied out of its step. A target a later batch of the step wrote
   * too, and that did not come back with its serial, goes back to the value before the step, which
   * the batch taken out held: the shown state holds the later batch already
   */
  #takeOut(step: Step, batchNumber: number): void {
    const at = step.parts.findIndex((p) => p.batch === batchNumber);
    if (at < 0) return;
    // The marks are those of the targets of every batch
    if (step.moved) targetsOf(step);
    const part = step.parts[at] as Part;
    const made = new Set(part.made);
    const held = new Map<TargetKey, Intent>();
    for (const it of part.intents) {
      // The targets taken back by naming the step hold no value
      if (it.type === 'step') continue;
      const id = it.type === 'operation' ? targetOf(it.operation) : it.id;
      const key = intentKey(it, step.keys);
      if (key !== null && !(id !== null && made.has(id))) held.set(key, it);
    }
    const redone = this.#redonePart(step, part, held);
    step.parts = step.parts.flatMap((p) => (p !== part ? [p] : redone ? [redone] : []));
    for (const p of step.parts.slice(redone ? at + 1 : at)) {
      if (held.size === 0) break;
      if (p.serial !== undefined) continue;
      let changed = false;
      const intents = [...p.intents].map((it) => {
        const key = it.type === 'step' ? null : intentKey(it, step.keys);
        const before = key === null ? undefined : held.get(key);
        if (key === null || before === undefined) return it;
        held.delete(key);
        changed = true;
        const cond = conditionOf(it);
        return cond ? withCondition(before, cond) : before;
      });
      if (changed) p.intents = new IntentColumns(intents, step.keys.names);
    }
    step.lost = true;
    step.stale = true;
    // The marks of a step taken back or made again are joined now, from the marks they have now
    if (step.moved) targetsOf(step);
  }

  /**
   * What is kept of a batch taken out of its step: its targets no other batch of the step wrote,
   * and that a waiting redo writes again, with what puts them back. The redo writes values, not the
   * batch: it is applied without it
   */
  #redonePart(step: Step, part: Part, held: ReadonlyMap<TargetKey, Intent>): Part | null {
    if (!step.moved || held.size === 0) return null;
    const redone = new Map<TargetKey, boolean>();
    for (const a of this.#actions.values()) {
      if (a.direction !== 'redo' || (a.step !== step && !a.cut?.includes(step))) continue;
      for (const key of a.before.keys()) if (held.has(key)) redone.set(key, false);
    }
    if (redone.size === 0) return null;
    for (const p of step.parts) {
      if (p === part) continue;
      for (const it of p.intents) {
        const key = it.type === 'step' ? null : intentKey(it, step.keys);
        if (key !== null) redone.delete(key);
      }
    }
    if (redone.size === 0) return null;
    const intents = [...held].flatMap(([key, it]) => (redone.has(key) ? [it] : []));
    return {
      batch: 0,
      operations: [],
      made: [],
      intents: new IntentColumns(intents, step.keys.names),
      redone,
    };
  }

  /**
   * Lets go of the targets of the batches refused that no redo writes any more ({@link Part.redone}):
   * no redo of them was applied, or an undo took back the last one
   */
  #pruneRedone(steps: readonly Step[]): void {
    for (const step of steps) {
      if (!step.parts.some((p) => p.redone)) continue;
      const waits = new Set<TargetKey>();
      const waitsRedo = new Set<TargetKey>();
      for (const a of this.#actions.values()) {
        if (a.step !== step && !a.cut?.includes(step)) continue;
        for (const key of a.before.keys()) {
          waits.add(key);
          if (a.direction === 'redo') waitsRedo.add(key);
        }
      }
      const inEffect = new Set(targetsOf(step).flatMap((t) => (t.inEffect ? [t.key] : [])));
      const parts: Part[] = [];
      for (const p of step.parts) {
        const { redone } = p;
        if (!redone) {
          parts.push(p);
          continue;
        }
        const before = redone.size;
        for (const [key, applied] of redone) {
          const kept = applied ? waits.has(key) || inEffect.has(key) : waitsRedo.has(key);
          if (!kept) redone.delete(key);
        }
        if (redone.size === before) parts.push(p);
        else if (redone.size > 0) {
          const left = [...p.intents].filter((it) =>
            redone.has(intentKey(it, step.keys) as TargetKey),
          );
          parts.push({ ...p, intents: new IntentColumns(left, step.keys.names) });
        }
      }
      step.parts = parts;
      step.stale = true;
      // The marks are joined now, from the marks they have now
      targetsOf(step);
    }
  }

  /** After an undo or a redo no longer waits: what of its steps was kept for it goes */
  #settled(action: Action): void {
    const steps = [action.step, ...(action.cut ?? [])];
    if (!steps.some((s) => s.lost)) return;
    this.#pruneRedone(steps);
    this.#dropEmptied();
  }

  /**
   * Lets go of the steps a batch was taken out of that have nothing to put back. While one of their
   * batches waits, what it changed is not known: it is read when it comes back with its serial
   */
  #dropEmptied(): void {
    const waits = (s: Step) =>
      s.parts.some((p) =>
        this.replica.waiting.some((b) => b.writer === s.writer && b.batchNumber === p.batch),
      );
    const emptied = (s: Step) =>
      s.lost && !s.dropped && (s.parts.length === 0 || (!waits(s) && targetsOf(s).length === 0));
    this.#removed([...remove(this.#undo, emptied), ...remove(this.#redo, emptied)]);
  }

  /**
   * Forgets a batch of this writer that left the waiting batches without being applied (refused
   * for good, or skipped whole): it leaves the step it is a batch of, whose other batches can still
   * be taken back and made again, and a step with nothing left leaves the history; an undo or a redo
   * of a step leaves its marks as they were before it
   */
  forgetBatch(batchNumber: number): void {
    this.#forgetBatch(this.replica.writer, batchNumber);
  }

  #forgetBatch(writer: string, batchNumber: number): void {
    this.#sameFrom = this.replica.nextBatchNumber;
    const batch = batchKey(writer, batchNumber);
    const action = this.#actions.get(batch);
    if (action) {
      this.#actions.delete(batch);
      this.#notWritten(action);
      this.#settled(action);
      return;
    }
    const step = this.#stepOf(writer, batchNumber);
    if (!step) return;
    this.#takeOut(step, batchNumber);
    this.#dropEmptied();
  }

  /**
   * Follows the waiting batches made again under a new writer id ({@link Replica.changeWriter}):
   * the steps of those batches take their new numbers, and what puts them back names the new ids.
   * The batches not made again leave their steps, as {@link forgetBatch} takes them out, and the
   * steps a redo could not make again are forgotten: of a batch dropped before it was sent that
   * made a record or an element. A step whose batches were made again in part ends where the writer id changed: its batches made again are a step of their own.
   * After `collision`, the history is emptied: the writer id before is the writer of another
   * instance
   */
  changeWriter(change: WriterChange): void {
    this.#lastWrite = null;
    this.#sameFrom = this.replica.nextBatchNumber;
    if (change.reason === 'collision') {
      this.clear();
      return;
    }
    const batches = new Map<string, { writer: string; batchNumber: number }>();
    for (const [before, after] of change.renumbered) {
      batches.set(batchKey(change.previous, before), { writer: change.writer, batchNumber: after });
    }
    const map: IdMap = {
      records: change.recordIds,
      batches,
      rows: rowsOf(change.previous, change.writer, change.rowRuns),
    };
    const gone = new Set(change.failed.map((f) => f.batch.batchNumber));
    // Before the batches take their new numbers, which may be those of the batches gone
    for (const f of change.failed) {
      const key = batchKey(change.previous, f.batch.batchNumber);
      const action = this.#actions.get(key);
      if (!action) continue;
      this.#actions.delete(key);
      this.#notWritten(action);
    }
    for (const n of gone) {
      const step = this.#stepOf(change.previous, n);
      if (step && !step.dropped) this.#takeOut(step, n);
    }
    this.#pruneRedone([...this.#undo, ...this.#redo]);
    const naming = this.#naming;
    const remapOp = (op: Operation) => this.#remap(op, map);
    // A key of a target taken back by naming the step: its records and elements made again
    const remapKey = (key: string): readonly string[] =>
      naming ? naming.remapKey(key, change.recordIds, map) : [key];
    const remapIntent = (it: Intent): Intent => {
      if (it.type === 'operation') {
        return { type: 'operation', operation: remapOp(it.operation) };
      }
      if (it.type === 'step') return { type: 'step', keys: it.keys.flatMap(remapKey) };
      return {
        ...it,
        id: change.recordIds.get(it.id) ?? it.id,
        parent: it.parent === null ? null : (change.recordIds.get(it.parent) ?? it.parent),
        prev: it.prev === null ? null : (change.recordIds.get(it.prev) ?? it.prev),
        next: it.next === null ? null : (change.recordIds.get(it.next) ?? it.next),
      };
    };
    const refOf = (r: BatchRef | null) =>
      r && (batches.get(batchKey(r.writer, r.batchNumber)) ?? r);
    const remapMarks = (m: Marks): Marks => ({
      inEffect: m.inEffect,
      redo: m.redo && remapIntent(m.redo),
      markedBy: m.markedBy,
      lastRedo: refOf(m.lastRedo),
      by: refOf(m.by),
    });
    /** The keys of the targets of the steps that have other ones, by those before */
    const keysOf = new Map<Step, Map<TargetKey, readonly TargetKey[]>>();
    const removed: Step[] = [];
    const cut: [StepTag, StepTag][] = [];
    const cutSteps = new Map<Step, Step>();
    const follow = (list: Step[]) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const s = list[i] as Step;
        const keys = new Map<TargetKey, readonly TargetKey[]>();
        s.targets = targetsOf(s).flatMap((t) => {
          const undo = remapIntent(t.undo);
          const now =
            typeof t.key === 'string' ? remapKey(t.key) : [intentKey(undo, s.keys) ?? t.key];
          if (now.length !== 1 || now[0] !== t.key) keys.set(t.key, now);
          return now.map((key) => ({
            ...t,
            ...remapMarks(t),
            key,
            undo: undo.type === 'step' ? { type: 'step' as const, keys: [key as string] } : undo,
          }));
        });
        if (keys.size > 0) keysOf.set(s, keys);
        if (s.writer !== change.previous) continue;
        if (!s.parts.some((p) => change.renumbered.has(p.batch))) continue;
        // What is kept of a batch refused goes with those made again: the redo that writes it is one
        const isAgain = (p: Part) => !!p.redone || change.renumbered.has(p.batch);
        const again = s.parts.filter(isAgain);
        const remapped = again.map((p) => {
          const part = this.#part(
            change.renumbered.get(p.batch) ?? 0,
            p.operations.map(remapOp),
            p.spread,
            [...p.intents].map(remapIntent),
          );
          if (p.redone)
            part.redone = new Map(
              [...p.redone].flatMap(([k, v]) =>
                (keys.get(k) ?? [k]).map((now) => [now, v] as const),
              ),
            );
          return part;
        });
        if (again.length === s.parts.length) {
          s.writer = change.writer;
          s.parts = remapped;
          s.targets = joinTargets(s.parts, s.targets, s.keys);
          continue;
        }
        // Made again in part: the batches made again are a step of their own, after the others
        const kept = s.parts.filter((p) => !isAgain(p));
        s.parts = kept;
        const marks = s.targets;
        s.targets = joinTargets(kept, marks, s.keys);
        const tail = newStep(change.writer, remapped, s.purpose, this.#keys, [
          s.order[0],
          s.order[1] + 1,
        ]);
        tail.targets = joinTargets(remapped, marks, this.#keys);
        tail.stale = false;
        tail.moved = s.moved;
        tail.lost = s.lost;
        // Taken back before the others, and made again after them: a redo takes the last of its side
        list.splice(list === this.#redo ? i : i + 1, 0, tail);
        cut.push([s.tag, tail.tag]);
        cutSteps.set(s, tail);
      }
    };
    // A batch dropped before it was sent is made again by a redo. What it made has ids of the writer
    // id before, and none under the new one: its step is forgotten, and those that name it
    const dropped = (s: Step) => s.dropped && s.writer === change.previous;
    const steps = this.#redo.filter(dropped);
    const lost = {
      writers: new Set([change.previous, change.writer]),
      batches: new Set(
        [...gone, ...steps.flatMap((s) => s.parts.map((p) => p.batch))]
          // Not the batch of the elements of the rows of an attach, which are there
          .filter((n) => n !== 0)
          .map((n) => batchKey(change.previous, n)),
      ),
    };
    for (const s of steps) {
      const part = s.parts[0] as Part;
      const operations = part.operations.map(remapOp);
      if (namesLost(operations, lost, this.replica.shown)) continue;
      s.writer = change.writer;
      // Of no batch: a number of the writer id before may be that of a batch of the new one
      s.parts = [this.#part(0, operations, part.spread, [...part.intents].map(remapIntent))];
    }
    removed.push(...remove(this.#redo, dropped));
    follow(this.#undo);
    follow(this.#redo);
    const actions = [...this.#actions];
    this.#actions.clear();
    const made = new Map(change.batches.map((b) => [b.batchNumber, b]));
    for (const [key, a] of actions) {
      const to = batches.get(key);
      // Without one, that of a batch the sequencer accepted already: it waits for it still
      const operations = to && made.get(to.batchNumber)?.operations;
      const steps = [a.step, ...(a.cut ?? [])];
      const keysNow = (k: TargetKey): readonly TargetKey[] => {
        for (const step of steps) {
          const now = keysOf.get(step)?.get(k);
          if (now !== undefined) return now;
        }
        return [k];
      };
      const cutNow = steps.flatMap((step) => cutSteps.get(step) ?? []);
      this.#actions.set(to ? batchKey(to.writer, to.batchNumber) : key, {
        ...a,
        written: a.written.map((of) => of.flatMap(keysNow)),
        ...(operations && { characters: operations.map(charactersOf) }),
        before: new Map(
          [...a.before].flatMap(([k, m]) => keysNow(k).map((now) => [now, remapMarks(m)] as const)),
        ),
        // One of a step cut in two took back both: it is not dropped to bring one of them back
        ...(cutNow.length > 0 && { cut: [...(a.cut ?? []), ...cutNow] }),
        alone: a.alone && cutNow.length === 0,
      });
    }
    this.#removed(removed);
    for (const [from, tag] of cut) this.#events?.split?.(from, tag);
    this.#dropEmptied();
  }

  /** Forgets every step */
  clear(): void {
    const gone = [...this.#undo, ...this.#redo];
    this.#lastWrite = null;
    this.#sameFrom = this.replica.nextBatchNumber;
    this.#keys = new TargetKeys(this.#naming);
    this.#undo.length = 0;
    this.#redo.length = 0;
    this.#actions.clear();
    this.#removed(gone);
  }

  #clearRedo(): void {
    if (this.#keepSteps) return;
    for (const s of this.#redo) {
      for (const [n, a] of this.#actions) if (a.step === s) this.#actions.delete(n);
    }
    const gone = this.#redo.splice(0);
    this.#removed(gone);
  }

  /** The step a tag names, and where it is */
  #find(tag: StepTag): { readonly side: Step[]; readonly step: Step } | undefined {
    for (const side of [this.#undo, this.#redo]) {
      const step = side.find((s) => s.tag === tag);
      if (step) return { side, step };
    }
    return undefined;
  }

  /** The step a tag names, or the error of a tag that names none */
  #named(tag: StepTag): Step {
    const found = this.#find(tag);
    if (!found) throw new TsuzuriError('invalidInput', 'the tag names no step of the history');
    return found.step;
  }

  /** The steps of the history named by tags ({@link useStepTags}) */
  #tagsOf(events: StepTagEvents): StepTags {
    if (this.#tags) return this.#tags;
    this.#events = events;
    const history = this;
    this.#tags = {
      get lastEdit() {
        return history.#lastEdit;
      },
      has: (tag) => this.#find(tag) !== undefined,
      compare: (a, b) => compareOrder(this.#named(a), this.#named(b)),
      stateOf: (tag, direction) => {
        const found = this.#find(tag);
        return found ? this.#stateOf(found.step, direction) : null;
      },
      canJoin: (earlier, later) => this.#joinable(earlier, later) !== null,
      join: (earlier, later) => this.#join(earlier, later),
      undo: (tag) => this.#backNamed(tag, 'undo'),
      redo: (tag) => this.#backNamed(tag, 'redo'),
      release: (tag) => this.#release(tag),
      get keepSteps() {
        return history.#keepSteps;
      },
      set keepSteps(keep: boolean) {
        history.#keepSteps = keep;
      },
    };
    return this.#tags;
  }

  /** The two steps of tags when the later can be joined to the earlier ({@link StepTags.canJoin}) */
  #joinable(
    earlier: StepTag,
    later: StepTag,
  ): { readonly earlier: Step; readonly later: Step } | null {
    if (earlier === later) return null;
    const e = this.#find(earlier);
    const l = this.#find(later);
    if (!e || !l || e.side !== this.#undo || l.side !== this.#undo) return null;
    const writer = this.replica.writer;
    for (const s of [e.step, l.step]) if (s.moved || s.dropped || s.writer !== writer) return null;
    if (compareOrder(e.step, l.step) >= 0) return null;
    if (this.#naming?.inUse() !== true && wholeOverElements(e.step, l.step)) return null;
    return { earlier: e.step, later: l.step };
  }

  #join(earlier: StepTag, later: StepTag): void {
    const steps = this.#joinable(earlier, later);
    if (!steps) throw new TsuzuriError('invalidState', 'the steps cannot be joined');
    const { earlier: e, later: l } = steps;
    // The batches in the order they were made: a step joined to a later step first, then to one
    // between, still lists its batches in their order
    e.parts = [...e.parts, ...l.parts].sort((p, q) => p.batch - q.batch);
    e.stale = true;
    this.#undo.splice(this.#undo.indexOf(l), 1);
    if (this.#lastEdit === later) this.#lastEdit = earlier;
    // The limits kept as after every change of the steps (the bytes, the sum of the parts, stay)
    this.#keepLimits();
  }

  /** Takes back, or makes again, a step a tag names ({@link StepTags.undo}) */
  #backNamed(tag: StepTag, direction: 'undo' | 'redo'): StepWriteResult | null {
    const found = this.#find(tag);
    if (!found) return null;
    const { side, step } = found;
    this.#lastWrite = null;
    this.#keepsLimits = true;
    // Nothing to take back, or to make again
    if (step.dropped ? direction === 'undo' : candidatesOf(step, direction).length === 0) {
      return null;
    }
    if (this.#naming) {
      const before = this.#naming.before(direction, this.#stateOf(step, direction));
      if (before !== undefined) {
        if (before.result !== null && before.keepLimits) this.#keepLimits();
        return { result: before.result, batches: [], complete: false };
      }
    }
    const to = direction === 'undo' ? this.#redo : this.#undo;
    const at = side.indexOf(step);
    side.splice(at, 1);
    let out: StepWriteResult;
    try {
      if (step.dropped) {
        const batch = this.#again(step, to);
        out = { result: batch, batches: [batch], complete: true };
      } else if (this.#dropLast(step, direction)) {
        to.push(step);
        if (step.lost) this.#dropEmptied();
        out = { result: 'dropped', batches: [], complete: true };
      } else {
        const report = { batches: [] as number[], complete: true };
        const result = this.#write(step, direction, report);
        step.moved = true;
        to.push(step);
        out = { result, batches: report.batches, complete: report.complete };
      }
    } catch (e) {
      side.splice(at, 0, step);
      throw e;
    }
    if (this.#keepsLimits) this.#keepLimits();
    return out;
  }

  /** Lets go of a step a tag names ({@link StepTags.release}) */
  #release(tag: StepTag): void {
    const found = this.#find(tag);
    if (!found) return;
    const { side, step } = found;
    side.splice(side.indexOf(step), 1);
    for (const [n, a] of this.#actions) if (a.step === step) this.#actions.delete(n);
    if (this.#lastEdit === tag) this.#lastEdit = null;
    this.#keepLimits();
  }

  #stepOf(writer: string, batch: number): Step | undefined {
    const has = (s: Step) => s.writer === writer && s.parts.some((p) => p.batch === batch);
    return this.#undo.find(has) ?? this.#redo.find(has);
  }

  /**
   * How to put back a batch, read from a state before it. `me` is the batch: a restore that takes
   * back one of its deletes names it. With the results of the batch as the rules applied it, an
   * operation that changed nothing (unchanged, skipped) is not put back. `spread` are the indexes
   * of the operations that only make room for a key, not put back. `order` is the order of the
   * children of the state, when it is kept across calls. `earlier` are the batches before it of
   * the step it joins: a whole write of a field whose elements or characters they wrote is put
   * back to the value before them
   */
  #intents(
    all: readonly Operation[],
    state: RulesState,
    me: BatchRef,
    how: {
      readonly results?: Applied;
      readonly spread?: ReadonlySet<number> | undefined;
      readonly order?: ChildOrder;
      readonly earlier?: readonly Part[];
    } = {},
  ): Intent[] {
    const { results, spread, order = new ChildOrder(state), earlier } = how;
    const ops =
      results || spread
        ? all.filter((_, i) => {
            if (spread?.has(i)) return false;
            if (!results) return true;
            const status = results.operations[i]?.status;
            return status === 'applied' || status === 'tombstoned';
          })
        : all;
    const cond: Condition = { revision: me };
    const out: Intent[] = [];
    const seen = new Set<TargetKey>();
    const made = new Set<string>();
    const targets = this.#keys;
    // The shape and text fields the batch writes whole: their elements and characters are put back
    // with the whole value
    const whole = new Set<string>();
    for (const op of ops) {
      if (op.type !== 'set' && op.type !== 'setMany') continue;
      for (const id of op.type === 'set' ? [op.id] : manyIds(op, state)) {
        const r = state.getRecord(id);
        const merge = r ? mergeOf(this.replica.schema, r.kind, op.field) : undefined;
        if (merge === 'shape' || merge === 'text') whole.add(`${id}\u0000${op.field}`);
      }
    }
    const first = (key: TargetKey) => {
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    };
    const shapeOf = (id: string, field: string): Shape | undefined =>
      state.getRecord(id)?.shapes.get(field);
    const characterOf = (id: string, field: string, c: string): TextCharacter | undefined => {
      const r = state.getRecord(id);
      return r && textTableOf(state, r, field).index.get(c);
    };
    const ofWhole = (id: string, field: string) => whole.has(`${id}\u0000${field}`);
    // What puts back the elements and the characters the batches before it in the step wrote, by
    // record and field, read when a whole write needs it
    let elementWrites: Map<string, Operation[]> | undefined;
    // Taken back by naming the step, the operations an extension names are taken back by one
    // operation: their targets, put back where the last of them is
    const naming = this.#naming?.inUse() ? this.#naming : undefined;
    const keys: string[] = [];
    let stepAt = -1;
    for (const op of ops) {
      if (naming?.names(op)) {
        stepAt = out.length;
        for (const key of naming.targetsOf(op, state, made, ofWhole)) {
          if (!seen.has(key)) {
            seen.add(key);
            keys.push(key);
          }
        }
        continue;
      }
      switch (op.type) {
        case 'create':
          made.add(op.id);
          out.push({ type: 'operation', operation: { type: 'delete', id: op.id } });
          break;
        case 'set':
        case 'setMany': {
          // A set-many is put back by a set of the previous value of the field of each record of
          // its selection it changed (the protocol, section 10.2): a record that held the value
          // it wrote is left out, as a `set` that is `unchanged` is
          const many = op.type === 'setMany';
          const has = Object.hasOwn(op, 'value');
          for (const id of many ? manyIds(op, state) : [op.id]) {
            if (made.has(id)) continue;
            const key = targets.field(id, op.field);
            if (seen.has(key)) continue;
            const r = state.getRecord(id);
            if (!r) continue;
            const merge = mergeOf(this.replica.schema, r.kind, op.field);
            const shaped = merge === 'shape';
            const s = shaped ? r.shapes.get(op.field) : undefined;
            let prev = s ? shapeValue(s) : r.fields.get(op.field);
            // The elements or the characters the batches before it in the step wrote are put
            // back with the whole value: it is the value before them
            if ((shaped || merge === 'text') && earlier?.length) {
              elementWrites ??= elementWritesOf(earlier);
              const back = elementWrites.get(`${id}\u0000${op.field}`);
              if (back) prev = this.#valueBefore(state, id, op.field, shaped, back, me);
            }
            if (
              many &&
              (has
                ? prev !== undefined && isSameValue(prev, op.value as Value)
                : prev === undefined)
            ) {
              continue;
            }
            seen.add(key);
            out.push({
              type: 'operation',
              operation:
                prev === undefined
                  ? { type: 'set', id, field: op.field }
                  : { type: 'set', id, field: op.field, value: prev },
            });
          }
          break;
        }
        case 'place': {
          if (made.has(op.id) || !first(targets.place(op.id))) break;
          const place = placeOf(state, op.id);
          if (!place) break;
          const siblings = order.of(place.parent);
          const i = siblings.indexOf(op.id);
          out.push({
            type: 'placeBack',
            id: op.id,
            parent: place.parent,
            prev: siblings.ids.at(i - 1) ?? null,
            next: siblings.ids.at(i + 1) ?? null,
            key: place.key,
          });
          break;
        }
        case 'delete': {
          // A delete of a record that is not live only because a container is deleted makes it a
          // tombstone of its own (the protocol, section 8.5): it is put back by a restore too
          const r = state.getRecord(op.id);
          if (made.has(op.id) || !r || r.deleted || !first(targets.deleted(op.id))) break;
          out.push({
            type: 'operation',
            operation: { type: 'restore', id: op.id, condition: cond },
          });
          break;
        }
        case 'restore':
          if (!first(targets.deleted(op.id))) break;
          out.push({ type: 'operation', operation: { type: 'delete', id: op.id } });
          break;
        case 'deleteMany':
          // Put back by a restoreMany of the records of its selection it makes tombstones, with
          // the condition that names its batch (the protocol, section 10.2)
          for (const id of manyIds(op, state)) {
            const r = state.getRecord(id);
            if (made.has(id) || !r || r.deleted || !first(targets.deleted(id))) continue;
            out.push({
              type: 'operation',
              operation: { type: 'restore', id, condition: cond },
              many: true,
            });
          }
          break;
        case 'restoreMany':
          // Put back by a deleteMany of the records it brings back: a record it leaves
          // unchanged, or whose condition does not hold, is not named
          for (const id of manyIds(op, state)) {
            const r = state.getRecord(id);
            if (!r?.deleted || !holds(op.condition, revisionOf(r, '$deleted'))) continue;
            if (!first(targets.deleted(id))) continue;
            out.push({ type: 'operation', operation: { type: 'delete', id }, many: true });
          }
          break;
        case 'attach': {
          const name = attachName(op);
          if (!first(targets.block(name))) break;
          out.push({ type: 'operation', operation: { type: 'detach', attach: name } });
          break;
        }
        case 'detach': {
          const b = state.getBlock(op.attach);
          if (!b?.attached || !first(targets.block(op.attach))) break;
          out.push({ type: 'operation', operation: attachOf(b) });
          break;
        }
        case 'vertexMove': {
          if (ofWhole(op.id, op.field)) break;
          const n = shapeOf(op.id, op.field)?.index.get(op.element);
          if (!n?.point || !first(targets.element(op.id, op.field, op.element))) break;
          out.push({
            type: 'operation',
            operation: {
              type: 'vertexMove',
              id: op.id,
              field: op.field,
              element: op.element,
              at: [...n.point],
            },
          });
          break;
        }
        case 'vertexInsert':
        case 'partInsert':
          if (ofWhole(op.id, op.field)) break;
          seen.add(targets.element(op.id, op.field, op.element));
          out.push({
            type: 'operation',
            operation: {
              type: op.type === 'vertexInsert' ? 'vertexDelete' : 'partDelete',
              id: op.id,
              field: op.field,
              element: op.element,
            },
          });
          break;
        case 'vertexDelete':
        case 'partDelete': {
          if (ofWhole(op.id, op.field)) break;
          const n = shapeOf(op.id, op.field)?.index.get(op.element);
          if (!n || n.deleted || !first(targets.element(op.id, op.field, op.element))) break;
          out.push({
            type: 'operation',
            operation: {
              type: op.type === 'vertexDelete' ? 'vertexRestore' : 'partRestore',
              id: op.id,
              field: op.field,
              element: op.element,
              condition: cond,
            },
          });
          break;
        }
        case 'vertexRestore':
        case 'partRestore': {
          if (ofWhole(op.id, op.field)) break;
          const n = shapeOf(op.id, op.field)?.index.get(op.element);
          if (!n?.deleted || !first(targets.element(op.id, op.field, op.element))) break;
          out.push({
            type: 'operation',
            operation: {
              type: op.type === 'vertexRestore' ? 'vertexDelete' : 'partDelete',
              id: op.id,
              field: op.field,
              element: op.element,
            },
          });
          break;
        }
        case 'textInsert': {
          // Put back by a delete of the characters it made (the protocol, section 10.2)
          if (ofWhole(op.id, op.field)) break;
          const p = typeof op.character === 'string' ? parseElementId(op.character) : null;
          if (!p || typeof op.text !== 'string') break;
          const count = codePoints(op.text).length;
          for (let k = 0; k < count; k++) {
            const c = elementId(p.writer, p.batchNumber, p.index + k);
            seen.add(targets.element(op.id, op.field, c));
            out.push({
              type: 'operation',
              operation: { type: 'textDelete', id: op.id, field: op.field, characters: [c] },
            });
          }
          break;
        }
        case 'textDelete': {
          // Put back by a restore of the characters it made tombstones
          if (ofWhole(op.id, op.field)) break;
          for (const c of op.characters) {
            const ch = characterOf(op.id, op.field, c);
            if (!ch || ch.deleted || !first(targets.element(op.id, op.field, c))) continue;
            out.push({
              type: 'operation',
              operation: {
                type: 'textRestore',
                id: op.id,
                field: op.field,
                characters: [c],
                condition: cond,
              },
            });
          }
          break;
        }
        case 'textRestore': {
          // Put back by a delete of the characters it brought back
          if (ofWhole(op.id, op.field)) break;
          const r = state.getRecord(op.id);
          for (const c of op.characters) {
            const ch = characterOf(op.id, op.field, c);
            if (!r || !ch?.deleted) continue;
            if (!holds(op.condition, ch.revision ?? ch.created ?? revisionOf(r, op.field)))
              continue;
            if (!first(targets.element(op.id, op.field, c))) continue;
            out.push({
              type: 'operation',
              operation: { type: 'textDelete', id: op.id, field: op.field, characters: [c] },
            });
          }
          break;
        }
        default:
          // A max, a replace and a migrate are not put back
          break;
      }
    }
    if (keys.length > 0) out.splice(stepAt, 0, { type: 'step', keys });
    return out.reverse();
  }

  /**
   * The value of a shape or a text field over a state once what puts back the writes of its
   * elements or characters by the batches before in the step is applied (the later first): the
   * value before the step, which its whole write is put back to (the protocol, section 10.2)
   */
  #valueBefore(
    state: RulesState,
    id: string,
    field: string,
    shaped: boolean,
    back: readonly Operation[],
    me: BatchRef,
  ): Value | undefined {
    const scratch = new OverlayRulesState(state);
    for (const op of back) {
      applyBatch(
        scratch,
        {
          writer: me.writer,
          batchNumber: me.batchNumber,
          seen: this.replica.confirmed.serial,
          purpose: 'undo',
          operations: [op],
          serial: WAITING_SERIAL,
        },
        aheadEnvironment(this.replica),
      );
    }
    const r = scratch.getRecord(id);
    const s = shaped ? r?.shapes.get(field) : undefined;
    return s ? shapeValue(s) : r?.fields.get(field);
  }
}

/**
 * The records of the selection of a `setMany`, as a state names them (none when it is not of a
 * right form, or names what the state does not have)
 */
function manyIds(
  op: Extract<Operation, { type: 'setMany' } | { type: 'deleteMany' } | { type: 'restoreMany' }>,
  state: RulesState,
): string[] {
  if (!isSelection(op.selection)) return [];
  const ids = selectionIds(state, op.selection);
  return Array.isArray(ids) ? ids : [];
}

/**
 * Joins the restores, or the deletes, that put back the records of an operation of many records
 * and stand next to each other in one undo or redo, of one condition and one batch, into one
 * `restoreMany`, or one `deleteMany` (the protocol, section 10.2): the rows of a block by runs of
 * their numbers, the other records by their ids. The lists of the operations follow
 */
function joinMany(
  state: RulesState,
  ops: Operation[],
  refs: { writer: string; batchNumber: number }[],
  written: TargetKey[][],
  writes: { target: Target; inverse: Intent | null }[][],
  many: boolean[],
): void {
  const sameRun = (i: number, j: number): boolean => {
    const a = ops[i] as Operation;
    const b = ops[j] as Operation;
    if (!many[i] || !many[j] || a.type !== b.type) return false;
    if ((refs[i] as BatchRef).batchNumber !== (refs[j] as BatchRef).batchNumber) return false;
    if (a.type !== 'restore' || b.type !== 'restore') return a.type === 'delete';
    return (
      a.condition.revision.writer === b.condition.revision.writer &&
      a.condition.revision.batchNumber === b.condition.revision.batchNumber
    );
  };
  for (let i = ops.length - 1; i >= 0; i--) {
    if (!many[i]) continue;
    let from = i;
    while (from > 0 && sameRun(from - 1, i)) from--;
    const ids = ops.slice(from, i + 1).map((op) => (op as { id: string }).id);
    const first = ops[from] as Operation;
    const selection = selectionOfIds(state, ids);
    const joined: Operation =
      first.type === 'restore'
        ? { type: 'restoreMany', selection, condition: first.condition }
        : { type: 'deleteMany', selection };
    ops.splice(from, i + 1 - from, joined);
    refs.splice(from + 1, i - from);
    written.splice(from, i + 1 - from, written.slice(from, i + 1).flat());
    writes.splice(from, i + 1 - from, writes.slice(from, i + 1).flat());
    many.splice(from, i + 1 - from, false);
    i = from;
  }
}

/**
 * Joins the deletes, or the restores, of one character each that stand next to each other in one
 * undo or redo, of one text, one batch and one condition, into one `textDelete`, or one
 * `textRestore`, of all their characters. The lists of the operations follow
 */
function joinTexts(
  ops: Operation[],
  refs: { writer: string; batchNumber: number }[],
  written: TargetKey[][],
  writes: { target: Target; inverse: Intent | null }[][],
  many: boolean[],
): void {
  const sameRun = (i: number, j: number): boolean => {
    const a = ops[i] as Operation;
    const b = ops[j] as Operation;
    if (a.type !== b.type || (a.type !== 'textDelete' && a.type !== 'textRestore')) return false;
    if (b.type !== 'textDelete' && b.type !== 'textRestore') return false;
    if (a.id !== b.id || a.field !== b.field) return false;
    if ((refs[i] as BatchRef).batchNumber !== (refs[j] as BatchRef).batchNumber) return false;
    if (a.type !== 'textRestore' || b.type !== 'textRestore') return true;
    return (
      a.condition.revision.writer === b.condition.revision.writer &&
      a.condition.revision.batchNumber === b.condition.revision.batchNumber
    );
  };
  for (let i = ops.length - 1; i > 0; i--) {
    let from = i;
    while (from > 0 && sameRun(from - 1, i)) from--;
    if (from === i) continue;
    const run = ops.slice(from, i + 1) as (TextDeleteOp | TextRestoreOp)[];
    const characters = run.flatMap((op) => op.characters);
    const first = run[0] as TextDeleteOp | TextRestoreOp;
    ops.splice(from, i + 1 - from, { ...first, characters } as Operation);
    refs.splice(from + 1, i - from);
    written.splice(from, i + 1 - from, written.slice(from, i + 1).flat());
    writes.splice(from, i + 1 - from, writes.slice(from, i + 1).flat());
    many.splice(from, i + 1 - from, false);
    i = from;
  }
}

type TextDeleteOp = Extract<Operation, { type: 'textDelete' }>;
type TextRestoreOp = Extract<Operation, { type: 'textRestore' }>;

/** A selection of records: the rows of attaches by runs of their numbers, the others by id */
function selectionOfIds(state: RulesState, ids: readonly string[]): Selection {
  const rows = new Map<string, number[]>();
  const others: string[] = [];
  for (const id of ids) {
    const name = state.getRecordHead?.(id)?.block ?? state.getRecord(id)?.block ?? null;
    const b = name === null ? undefined : state.getBlock(name);
    const p = parseRecordId(id);
    if (b && p && p.writer === b.writer && p.number >= b.first && p.number < b.first + b.count) {
      const list = rows.get(b.name);
      if (list) list.push(p.number - b.first);
      else rows.set(b.name, [p.number - b.first]);
    } else {
      others.push(id);
    }
  }
  const out: { rows?: [string, (number | [number, number])[]][]; ids?: string[] } = {};
  if (rows.size > 0) {
    out.rows = [...rows].map(([name, list]) => {
      const sorted = [...new Set(list)].sort((a, b) => a - b);
      const runs: (number | [number, number])[] = [];
      for (let k = 0; k < sorted.length; ) {
        let end = k;
        while (end + 1 < sorted.length && sorted[end + 1] === (sorted[end] as number) + 1) end++;
        const start = sorted[k] as number;
        runs.push(end === k ? start : [start, end - k + 1]);
        k = end + 1;
      }
      return [name, runs];
    });
  }
  if (others.length > 0) out.ids = others;
  return out;
}

/** The characters an operation brings back, when it is a `textRestore` */
function charactersOf(op: Operation): readonly string[] | undefined {
  return op.type === 'textRestore' ? op.characters : undefined;
}

/** The marks of a target to put back, of its records `of` (every record when null) */
interface MarksBack {
  readonly key: TargetKey;
  readonly of: unknown;
  readonly marks: Marks;
}

/** The marks of before of everything an undo or a redo wrote */
function wholeOf(action: Action): MarksBack[] {
  return [...action.before].map(([key, marks]) => ({ key, of: null, marks }));
}

/** Puts back the marks of before an undo or a redo on the targets of a step it wrote */
function putBackMarks(step: Step, back: readonly MarksBack[], mark: number): void {
  step.targets = putBackOn(targetsOf(step), step.keys.naming, back, mark, putMarks);
}

/**
 * Puts back marks on the targets that still have those of the undo or the redo `mark`: the targets,
 * the same array when none was cut. No two targets share records, so a target is found by its key,
 * and all are looked at only for a key none has, that of a target cut since
 */
function putBackOn<T extends { readonly key: TargetKey; readonly markedBy: number | null }>(
  targets: T[],
  naming: StepNaming | undefined,
  back: readonly MarksBack[],
  mark: number,
  put: (t: T, marks: Marks) => void,
): T[] {
  let all = targets;
  let byKey = new Map(all.map((t) => [t.key, t]));
  /** The targets cut since `all` was made, and their pieces */
  const cut = new Map<T, T[]>();
  const join = () => {
    if (cut.size === 0) return;
    all = all.flatMap((t) => cut.get(t) ?? [t]);
    byKey = new Map(all.map((t) => [t.key, t]));
    cut.clear();
  };
  for (const { key, of, marks } of back) {
    if (!byKey.has(key)) join();
    const t = byKey.get(key);
    if (t && t.markedBy !== mark) continue;
    if (t && of === null) {
      put(t, marks);
      continue;
    }
    const pieces = naming?.putBack(t ? [t] : all, key, of, mark, (x) => put(x, marks));
    if (t && !pieces) put(t, marks);
    else if (t && pieces && pieces.length > 1) {
      cut.set(t, pieces);
      byKey.delete(key);
    } else if (!t && pieces && pieces.length > all.length) {
      all = pieces;
      byKey = new Map(all.map((x) => [x.key, x]));
    }
  }
  join();
  return all;
}

function newStep(
  writer: string,
  parts: Part[],
  purpose: string,
  keys: TargetKeys,
  order: readonly [number, number],
  tag: StepTag = Object.freeze({}) as StepTag,
): Step {
  return {
    writer,
    parts,
    purpose,
    // Joined when they are first read: a step not taken back holds what puts it back alone
    targets: [],
    keys,
    stale: true,
    moved: false,
    dropped: false,
    lost: false,
    tag,
    order,
  };
}

/**
 * The targets an undo (those in effect) or a redo (those taken back) of a step would write. A redo
 * does not write again those kept of a batch refused ({@link Part.redone})
 */
function candidatesOf(step: Step, direction: 'undo' | 'redo'): Target[] {
  const named = (t: Target) => t.undo.type === 'step';
  const refused = (t: Target) => step.parts.some((p) => p.redone?.has(t.key));
  return direction === 'undo'
    ? targetsOf(step).filter((t) => t.inEffect)
    : targetsOf(step)
        .filter(
          (t) => !t.inEffect && !refused(t) && (t.redo !== null || (named(t) && t.by !== null)),
        )
        .reverse();
}

/** The operations of an undo or a redo that may make live a record or an element that was not */
const BRINGS_BACK: ReadonlySet<string> = new Set([
  'restore',
  'restoreMany',
  'attach',
  'vertexRestore',
  'partRestore',
  'textRestore',
]);

/** Whether an intent may make live what was not */
function bringsBack(it: Intent | null): boolean {
  return it?.type === 'operation' && BRINGS_BACK.has(it.operation.type);
}

/** An estimate of the bytes a step keeps to put itself back */
function stepBytes(step: Step): number {
  let n = step.targets.length * TARGET_BYTES;
  for (const part of step.parts) n += part.intents.bytes;
  return n;
}

/** The targets of a step, joined again from its batches when they changed since (`stale`) */
function targetsOf(step: Step): Target[] {
  if (step.stale) {
    step.targets = joinTargets(step.parts, step.targets, step.keys);
    step.stale = false;
  }
  return step.targets;
}

/** The marks of a target */
function marksOf(t: Target): Marks {
  return {
    inEffect: t.inEffect,
    redo: t.redo,
    markedBy: t.markedBy,
    lastRedo: t.lastRedo,
    by: t.by,
  };
}

function putMarks(t: Target, m: Marks): void {
  t.inEffect = m.inEffect;
  t.redo = m.redo;
  t.markedBy = m.markedBy;
  t.lastRedo = m.lastRedo;
  t.by = m.by;
}

/** What takes a target back now: a restore names the last redo that deleted it again */
function undoOf(t: Target): Intent {
  return t.lastRedo ? withCondition(t.undo, { revision: t.lastRedo }) : t.undo;
}

/** The attach that brings back an attach as it is: of its name, with the same members */
function attachOf(b: BlockState): Operation {
  return {
    type: 'attach',
    block: b.block,
    kind: b.kind,
    writer: b.writer,
    first: b.first,
    count: b.count,
    ...(b.row > 0 && { row: b.row }),
    parent: b.parent,
    key: b.key,
  };
}

/** The indexes of the operations of a set among some (undefined for none) */
function indexesOf(
  operations: readonly Operation[],
  set: ReadonlySet<Operation> | undefined,
): ReadonlySet<number> | undefined {
  if (!set || set.size === 0) return undefined;
  const out = new Set<number>();
  operations.forEach((op, i) => {
    if (set.has(op)) out.add(i);
  });
  return out.size > 0 ? out : undefined;
}

/**
 * A list with a gap at the place of its last change: records put back one after the other go in at
 * places next to each other, so moving the items of the whole list for each would take a time that
 * grows as the square of their number
 */
class GapList {
  #items: (string | undefined)[];
  /** The items before the gap are at their indices; those after it start at `#gapEnd` */
  #gapStart: number;
  #gapEnd: number;

  constructor(items: readonly string[]) {
    this.#items = [...items];
    this.#gapStart = items.length;
    this.#gapEnd = items.length;
  }

  get length(): number {
    return this.#items.length - (this.#gapEnd - this.#gapStart);
  }

  /** The item at an index (undefined outside the list) */
  at(i: number): string | undefined {
    if (i < 0) return undefined;
    return this.#items[i < this.#gapStart ? i : i + this.#gapEnd - this.#gapStart];
  }

  /** Puts the gap before an index */
  #moveGap(i: number): void {
    const items = this.#items;
    const size = this.#gapEnd - this.#gapStart;
    if (i < this.#gapStart) items.copyWithin(i + size, i, this.#gapStart);
    else if (i > this.#gapStart) items.copyWithin(this.#gapStart, this.#gapEnd, i + size);
    this.#gapStart = i;
    this.#gapEnd = i + size;
  }

  insert(i: number, item: string): void {
    if (this.#gapStart === this.#gapEnd) {
      // A gap as long as the list, at the end of it
      const length = this.#items.length;
      this.#gapStart = length;
      this.#items.length = length * 2 + 8;
      this.#gapEnd = this.#items.length;
    }
    this.#moveGap(i);
    this.#items[this.#gapStart++] = item;
  }

  remove(i: number): void {
    this.#moveGap(i);
    this.#gapEnd++;
  }
}

/** The lookups of children after which their indexes are read once ({@link Children.indexOf}) */
const INDEX_AFTER = 32;

/** The children of a parent in their order, to find one in without reading them all */
class Children {
  readonly #keys = new Map<string, string>();
  /** The index of each child, read once many were looked up, while none is put in or taken out */
  #index: Map<string, number> | null = null;
  #unchanged = true;
  #lookups = 0;
  /** The ids of the children in their order: by key, then by id */
  readonly ids: GapList;

  constructor(state: RulesState, parent: string | null) {
    const { ids, keys } = orderedChildKeys(state, parent);
    this.ids = new GapList(ids);
    ids.forEach((id, i) => {
      this.#keys.set(id, keys[i] as string);
    });
  }

  /** The key of a child (undefined when it is not one) */
  keyOf(id: string): string | undefined {
    return this.#keys.get(id);
  }

  /** The index of a child (-1 when it is not one) */
  indexOf(id: string): number {
    const key = this.#keys.get(id);
    if (key === undefined) return -1;
    if (this.#index) return this.#index.get(id) as number;
    if (this.#unchanged && ++this.#lookups > INDEX_AFTER) {
      // Many children looked up (the operations of many of them): their indexes, read once
      const index = new Map<string, number>();
      for (let i = 0; i < this.ids.length; i++) index.set(this.ids.at(i) as string, i);
      this.#index = index;
      return index.get(id) as number;
    }
    return this.#firstFrom(key, id);
  }

  /** Takes a child out */
  remove(id: string): void {
    const i = this.indexOf(id);
    if (i < 0) return;
    this.#changed();
    this.ids.remove(i);
    this.#keys.delete(id);
  }

  /** Puts a child in */
  add(id: string, key: string): void {
    this.#changed();
    this.ids.insert(this.#firstFrom(key, id), id);
    this.#keys.set(id, key);
  }

  /** The indexes read are not those of the children any more */
  #changed(): void {
    this.#unchanged = false;
    this.#index = null;
  }

  /** The index of the first child at or after a key and an id */
  #firstFrom(key: string, id: string): number {
    let low = 0;
    let high = this.ids.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      const other = this.ids.at(middle) as string;
      const before = compareKeys(this.#keys.get(other) as string, key) || compareUtf8(other, id);
      if (before < 0) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}

/**
 * The children of the parents of a state in their order, read once for all the operations of a
 * batch: reading them for each would take a time that grows as the square of their number. The
 * state may go on while they are held when each operation applied to it is told
 */
class ChildOrder {
  readonly #state: RulesState;
  readonly #parents = new Map<string | null, Children>();

  constructor(state: RulesState) {
    this.#state = state;
  }

  /** The children of a parent */
  of(parent: string | null): Children {
    let children = this.#parents.get(parent);
    if (!children) {
      children = new Children(this.#state, parent);
      this.#parents.set(parent, children);
    }
    return children;
  }

  /**
   * Follows an operation applied to the state: a move (`from` the place the record had), or what
   * makes new children (the others leave the records under their parents, tombstones included)
   */
  follow(op: Operation, from: DocumentRecord['place']): void {
    if (
      op.type === 'create' ||
      op.type === 'attach' ||
      op.type === 'replace' ||
      op.type === 'migrate'
    ) {
      this.#parents.clear();
    }
    if (op.type !== 'place') return;
    if (from) this.#parents.get(from.parent)?.remove(op.id);
    const place = placeOf(this.#state, op.id);
    if (place) this.#parents.get(place.parent)?.add(op.id, place.key);
  }
}

/**
 * The operations of an intent, read from a state now (none when it puts back nothing): the first
 * puts it back; the ones after it, when no key was left there, make room around it. `going` holds
 * the records the same undo takes away (a group the step made around them)
 */
function resolve(
  it: Intent,
  state: RulesState,
  order: ChildOrder,
  going: ReadonlySet<string>,
): Operation[] {
  if (it.type === 'operation') return [it.operation];
  if (it.type === 'step') return [];
  if (!state.getRecord(it.id)) return [];
  const siblings = order.of(it.parent);
  const self = siblings.indexOf(it.id);
  // The index in the siblings without the record itself
  const without = (i: number) => (self >= 0 && i > self ? i - 1 : i);
  const at = (i: number) => siblings.ids.at(self >= 0 && i >= self ? i + 1 : i);
  const count = siblings.ids.length - (self >= 0 ? 1 : 0);
  const keyAt = (i: number) => {
    const id = i >= 0 && i < count ? at(i) : undefined;
    return id === undefined ? null : (siblings.keyOf(id) ?? null);
  };
  const pi = it.prev ? without(siblings.indexOf(it.prev)) : -1;
  const ni = it.next ? without(siblings.indexOf(it.next)) : -1;
  // The record goes before the sibling at this index
  const gap = pi >= 0 ? pi + 1 : ni >= 0 ? ni : count;
  const a = keyAt(gap - 1);
  let b = keyAt(gap);
  if (a !== null && b !== null && a >= b) b = null;
  let key: string | null = null;
  try {
    key = keyBetween(a, b);
  } catch (e) {
    if (!(e instanceof TsuzuriError) || e.code !== 'keyTooLong') throw e;
  }
  // Records put back one after the other into one place each take a key between the last one and
  // the same neighbor, one digit longer every few of them: a key grown long gives way to the one
  // it had, when that is shorter and stands there still among the records that stay
  if (key === null || (key.length > LONG_KEY_LENGTH && key.length > it.key.length)) {
    let low = gap - 1;
    while (low >= 0 && going.has(at(low) as string)) low--;
    let high = gap;
    while (high < count && going.has(at(high) as string)) high++;
    const below = keyAt(low);
    const above = keyAt(high);
    if ((below === null || below < it.key) && (above === null || it.key < above)) key = it.key;
  }
  if (key !== null) return [{ type: 'place', id: it.id, parent: it.parent, key }];
  // No key is left there: the keys of the live records around it are made again. A record that is
  // not live keeps its key whatever is written (the protocol, section 8.5)
  const live: string[] = [];
  let liveGap = 0;
  for (let i = 0; i < count; i++) {
    const id = at(i) as string;
    if (!isLive(state, id)) continue;
    if (i < gap) liveGap++;
    live.push(id);
  }
  const { start, keys } = spreadKeys(
    live.map((id) => siblings.keyOf(id) as string),
    liveGap,
    1,
  );
  const mine = liveGap - start;
  const others = keys.flatMap((key, i): Operation[] => {
    if (i === mine) return [];
    const id = live[start + (i < mine ? i : i - 1)] as string;
    return [{ type: 'place', id, parent: it.parent, key }];
  });
  return [{ type: 'place', id: it.id, parent: it.parent, key: keys[mine] as string }, ...others];
}

/** Whether a parent (null for the root) is live */
function liveParent(state: RulesState, parent: string | null): boolean {
  return parent === null || isLive(state, parent);
}

/**
 * Whether an operation of an undo or a redo can be written over a state (the protocol, section
 * 10.1): a write of the values of a record and a delete when the record is live; an operation of
 * an element when the record is live and the element is neither a tombstone nor under one; a
 * restore when the parent and the ancestors of what it brings back are live and its condition
 * holds; an attach and a detach when the parent of the attach and its ancestors are live; a move
 * when the record and its new parent are live
 */
function writable(op: Operation, state: RulesState): boolean {
  switch (op.type) {
    case 'set':
    case 'delete':
      return isLive(state, op.id);
    case 'place':
      return isLive(state, op.id) && liveParent(state, op.parent);
    case 'restore': {
      const r = state.getRecord(op.id);
      if (!r?.deleted || !holds(op.condition, revisionOf(r, '$deleted'))) return false;
      return liveParent(state, r.place?.parent ?? null) && !detachedRow(state, r);
    }
    case 'attach':
    case 'detach':
      return liveParent(
        state,
        op.type === 'attach' ? op.parent : (state.getBlock(op.attach)?.parent ?? null),
      );
    case 'vertexMove':
    case 'vertexDelete':
    case 'partDelete': {
      if (!isLive(state, op.id)) return false;
      const n = state.getRecord(op.id)?.shapes.get(op.field)?.index.get(op.element);
      return n !== undefined && deletedAncestor(n) === null;
    }
    case 'vertexRestore':
    case 'partRestore': {
      if (!isLive(state, op.id)) return false;
      const r = state.getRecord(op.id) as DocumentRecord;
      const n = r.shapes.get(op.field)?.index.get(op.element);
      if (!n?.deleted || !holds(op.condition, elementLast(r, op.field, n))) return false;
      return n.parent === null || deletedAncestor(n.parent) === null;
    }
    case 'textDelete':
    case 'textRestore': {
      // A write of the characters of a record that is live, of characters the field has: a delete
      // of those that are not tombstones, a restore of tombstones whose condition holds
      if (!isLive(state, op.id)) return false;
      const r = state.getRecord(op.id) as DocumentRecord;
      const t = textTableOf(state, r, op.field);
      return op.characters.every((c) => {
        const ch = t.index.get(c);
        if (!ch) return false;
        if (op.type === 'textDelete') return !ch.deleted;
        return (
          ch.deleted && holds(op.condition, ch.revision ?? ch.created ?? revisionOf(r, op.field))
        );
      });
    }
    default:
      return true;
  }
}

/** Whether a record is a row of a block that is detached */
function detachedRow(state: RulesState, r: DocumentRecord): boolean {
  return r.block !== null && state.getBlock(r.block)?.attached === false;
}

function holds(c: Condition, last: { writer: string; batchNumber: number }): boolean {
  return last.writer === c.revision.writer && last.batchNumber === c.revision.batchNumber;
}

/** Takes out of a list the items to drop; returns them */
function remove<T>(list: T[], drop: (x: T) => boolean): T[] {
  const out: T[] = [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (drop(list[i] as T)) out.push(...list.splice(i, 1));
  }
  return out;
}

/** The order of two steps as they were first made ({@link StepTags.compare}) */
function compareOrder(a: Step, b: Step): number {
  return a.order[0] - b.order[0] || a.order[1] - b.order[1];
}

/**
 * Whether a step writes whole a shape or a text field whose elements or characters an earlier
 * step wrote: what it holds of the value before is that of the earlier batches
 */
function wholeOverElements(earlier: Step, later: Step): boolean {
  const elements = elementWritesOf(earlier.parts);
  if (elements.size === 0) return false;
  for (const p of later.parts) {
    for (const it of p.intents) {
      if (it.type !== 'operation' || it.operation.type !== 'set') continue;
      if (elements.has(`${it.operation.id}\u0000${it.operation.field}`)) return true;
    }
  }
  return false;
}

/** The operations that put back a write of an element or a character */
const ELEMENT_INTENTS: ReadonlySet<string> = new Set([
  'vertexMove',
  'vertexDelete',
  'vertexRestore',
  'partDelete',
  'partRestore',
  'textDelete',
  'textRestore',
]);

/**
 * What puts back the writes of elements and characters of batches of a step, by record and field,
 * in the order an undo writes them (the later batch first)
 */
function elementWritesOf(parts: readonly Part[]): Map<string, Operation[]> {
  const out = new Map<string, Operation[]>();
  for (let i = parts.length - 1; i >= 0; i--) {
    for (const it of (parts[i] as Part).intents) {
      if (it.type !== 'operation' || !ELEMENT_INTENTS.has(it.operation.type)) continue;
      const op = it.operation as { id: string; field: string };
      const k = `${op.id}\u0000${op.field}`;
      const list = out.get(k);
      if (list) list.push(it.operation);
      else out.set(k, [it.operation]);
    }
  }
  return out;
}

/**
 * The targets of a step of batches, in the order to put them back, with the marks they had: the
 * intents of each later batch on targets the earlier did not write, then the intents of the
 * earlier, a restore on the condition of the last batch that deleted its target; the records the
 * step made are put back by their deletion alone, and the elements and the characters of a field
 * the step writes whole by that whole write
 */
function joinTargets(parts: readonly Part[], marks: readonly Target[], keys: TargetKeys): Target[] {
  const had = new Map(marks.map((t) => [t.key, t]));
  // The shape and text fields the step writes whole, by any of its batches: the writes of their
  // elements or characters by the step are put back with the whole value, by its set (the
  // protocol, section 10.2) or by the operation that names the step, not on their own
  const naming = keys.naming;
  const wholes = new Set<TargetKey>();
  const wholeSteps = new Set<string>();
  // Read only when the step writes elements or characters (a step of sets alone has none)
  let elements = false;
  for (const p of parts) {
    for (const it of p.intents) {
      if (it.type === 'step') {
        for (const k of it.keys) {
          const kind = (naming as StepNaming).kindOf(k);
          if (kind === 'whole') wholeSteps.add(k);
          else if (kind === 'element') elements = true;
        }
      } else if (it.type === 'operation' && ELEMENT_INTENTS.has(it.operation.type)) {
        elements = true;
      }
    }
  }
  if (elements) {
    for (const p of parts) {
      for (const it of p.intents) {
        if (it.type === 'operation' && it.operation.type === 'set') {
          wholes.add(keys.field(it.operation.id, it.operation.field));
        }
      }
    }
  }
  const ofWhole = (it: Intent): boolean => {
    if (!elements || it.type !== 'operation' || !ELEMENT_INTENTS.has(it.operation.type)) {
      return false;
    }
    const op = it.operation as { id: string; field: string };
    return (
      wholes.has(keys.field(op.id, op.field)) ||
      (wholeSteps.size > 0 && wholeSteps.has((naming as StepNaming).wholeKey(op.id, op.field)))
    );
  };
  const stepOfWhole = (key: string): boolean => {
    const w = elements && wholeSteps.size > 0 ? (naming as StepNaming).wholeOf(key) : null;
    return w !== null && wholeSteps.has(w);
  };
  // The intents of each batch on targets the earlier did not write, by batch (the earliest first)
  const chunks: Intent[][] = [];
  // Where the intent of each key is, among the intents of the earlier batches: the one the later
  // batches change (of the earliest batch that wrote the key, the last of its intents)
  const places = new Map<TargetKey, { readonly chunk: Intent[]; readonly at: number }>();
  // The targets of the operation that names the step gathered over the batches, by where its
  // intent is
  const gathered = new Map<{ readonly chunk: Intent[]; readonly at: number }, Set<string>>();
  const made = new Set<string>();
  for (const p of parts) {
    const fresh: Intent[] = [];
    for (const it of p.intents) {
      const id =
        it.type === 'operation' ? targetOf(it.operation) : it.type === 'step' ? null : it.id;
      if (id !== null && made.has(id)) continue;
      if (ofWhole(it)) continue;
      const key = intentKey(it, keys);
      const where = key === null ? undefined : places.get(key);
      if (where === undefined) {
        fresh.push(it);
        continue;
      }
      if (it.type === 'step') {
        // The targets it takes back, of both batches, but those of the records the step made
        // (deleted when it is taken back)
        let all = gathered.get(where);
        if (!all) {
          all = new Set((where.chunk[where.at] as { type: 'step'; keys: readonly string[] }).keys);
          gathered.set(where, all);
        }
        for (const k of it.keys) if (!made.has((naming as StepNaming).recordOf(k))) all.add(k);
        continue;
      }
      // The target was written by both: put back to the value before the step (a restore, on
      // the condition of the later write)
      const cond = conditionOf(it);
      if (cond) where.chunk[where.at] = withCondition(where.chunk[where.at] as Intent, cond);
    }
    // The keys of this batch are new: none of the earlier batches has them
    fresh.forEach((it, at) => {
      const key = intentKey(it, keys);
      if (key !== null) places.set(key, { chunk: fresh, at });
    });
    chunks.push(fresh);
    for (const id of p.made) made.add(id);
  }
  for (const [where, all] of gathered) where.chunk[where.at] = { type: 'step', keys: [...all] };
  // The intents of the later batches first
  const intents: Intent[] = [];
  for (let c = chunks.length - 1; c >= 0; c--)
    for (const it of chunks[c] as Intent[]) intents.push(it);
  const out: Target[] = [];
  const added = new Set<TargetKey>();
  const add = (key: TargetKey, undo: Intent, m: Target | undefined) => {
    if (added.has(key)) return;
    added.add(key);
    out.push({
      key,
      undo,
      redo: m?.redo ?? null,
      inEffect: m?.inEffect ?? true,
      markedBy: m?.markedBy ?? null,
      lastRedo: m?.lastRedo ?? null,
      by: m?.by ?? null,
    });
  };
  // A target taken back by naming the step had its marks by other records of it (the rules cut
  // them otherwise, or an undo took back some of them): each piece takes the marks it had
  const addStep = (key: string) => {
    const exact = had.get(key);
    const pieces = exact ? undefined : (naming as StepNaming).pieces(key, marks);
    if (!pieces) {
      add(key, { type: 'step', keys: [key] }, exact);
      return;
    }
    for (const piece of pieces) add(piece.key, { type: 'step', keys: [piece.key] }, piece.from);
  };
  intents.forEach((it, i) => {
    if (it.type === 'step') {
      for (const key of (naming as StepNaming).disjoint(it.keys)) {
        if (!stepOfWhole(key)) addStep(key);
      }
      return;
    }
    const key = intentKey(it, keys) ?? `#${i}`;
    add(key, it, had.get(key));
  });
  return out;
}

/** The target an intent puts back (null for one of no target) */
function intentKey(it: Intent, keys: TargetKeys): TargetKey | null {
  if (it.type === 'placeBack') return keys.place(it.id);
  if (it.type === 'step') return NAMED_KEY;
  const op = it.operation;
  switch (op.type) {
    case 'set':
      return keys.field(op.id, op.field);
    case 'delete':
    case 'restore':
      return keys.deleted(op.id);
    case 'attach':
      return keys.block(attachName(op));
    case 'detach':
      return keys.block(op.attach);
    case 'vertexMove':
    case 'vertexDelete':
    case 'vertexRestore':
    case 'partDelete':
    case 'partRestore':
      return keys.element(op.id, op.field, op.element);
    case 'textDelete':
    case 'textRestore':
      // An intent names one character
      return keys.element(op.id, op.field, op.characters[0] as string);
    default:
      return null;
  }
}

/**
 * Whether a value names, at any depth, a record of one of some writer ids that a state does not
 * hold, or an element of one of some batches (`batchKey`)
 */
function namesLost(
  v: unknown,
  lost: { readonly writers: ReadonlySet<string>; readonly batches: ReadonlySet<string> },
  state: RulesState,
): boolean {
  if (typeof v === 'string') {
    const element = parseElementId(v);
    if (element) return lost.batches.has(batchKey(element.writer, element.batchNumber));
    const record = parseRecordId(v);
    return record !== null && lost.writers.has(record.writer) && !state.getRecord(v);
  }
  if (v === null || typeof v !== 'object') return false;
  const inner = v instanceof Reference ? [v.id] : Object.values(v);
  return inner.some((x) => namesLost(x, lost, state));
}

/** The records operations make */
function madeBy(operations: readonly Operation[]): string[] {
  const out: string[] = [];
  for (const op of operations) if (op.type === 'create') out.push(op.id);
  return out;
}

/** The record an operation writes (null for an operation of an attach or of the document) */
function targetOf(op: Operation): string | null {
  return 'id' in op && typeof op.id === 'string' ? op.id : null;
}

/** The condition of the restore of an intent (undefined for another) */
function conditionOf(it: Intent): Condition | undefined {
  if (it.type !== 'operation' || !('condition' in it.operation)) return undefined;
  return it.operation.condition;
}

/** A restore of an intent on another condition (any other intent as it is) */
function withCondition(it: Intent, cond: Condition): Intent {
  if (it.type !== 'operation') return it;
  const op = it.operation;
  if (!('condition' in op)) return it;
  return { ...it, operation: { ...op, condition: cond } as Operation };
}
