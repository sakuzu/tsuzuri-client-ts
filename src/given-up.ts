// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The records whose values an extension gave up (the protocol, section 22): the state holds no
 * record of them, and the extension keeps their ids for a while, each with a serial, so that an
 * operation that names one is answered as one on something that is not live
 *
 * A state holds what an extension keeps as one object that is never changed: another is put in its
 * place ({@link GivenUp}), so that putting back what a state held is putting back a reference.
 */

import {
  EMPTY_SET,
  hasId,
  intersect,
  isEmptySet,
  type RecordSet,
  subtract,
  union,
} from './record-sets.js';

/** The ids kept at a serial */
export interface GivenUpGroup {
  /** The serial */
  readonly serial: number;
  /** The ids, never none */
  readonly records: RecordSet;
}

/** The ids of the records whose values were given up, each at one serial. It is never changed */
export class GivenUpIds {
  /** No id */
  static readonly NONE: GivenUpIds = new GivenUpIds([]);

  /** The ids of each serial, in the order of the serials */
  readonly groups: readonly GivenUpGroup[];
  #all: RecordSet | null = null;

  /**
   * @param groups - The ids of each serial: no id is in two of them. Those of no id are left out
   */
  constructor(groups: Iterable<GivenUpGroup>) {
    this.groups = Object.freeze(
      [...groups].filter((g) => !isEmptySet(g.records)).sort((a, b) => a.serial - b.serial),
    );
  }

  /** Every id */
  get all(): RecordSet {
    this.#all ??= this.groups.reduce((all, g) => union(all, g.records), EMPTY_SET);
    return this.#all;
  }

  /** Whether an id is kept */
  has(id: string): boolean {
    return this.groups.length > 0 && hasId(this.all, id);
  }

  /** The serial an id is kept at (undefined for one that is not) */
  serialOf(id: string): number | undefined {
    if (!this.has(id)) return undefined;
    return this.groups.find((g) => hasId(g.records, id))?.serial;
  }

  /** Whether an id of a run of numbers of a writer is kept */
  overlaps(writer: string, first: number, count: number): boolean {
    if (this.groups.length === 0 || count <= 0) return false;
    return !isEmptySet(intersect({ runs: [{ writer, first, count }], opaque: [] }, this.all));
  }

  /** These with some ids at a serial, in place of the serial each was at */
  put(serial: number, records: RecordSet): GivenUpIds {
    if (isEmptySet(records)) return this;
    const others = this.delete(records).groups;
    const at = others.find((g) => g.serial === serial);
    return new GivenUpIds([
      ...others.filter((g) => g !== at),
      { serial, records: at ? union(at.records, records) : records },
    ]);
  }

  /** These without some ids */
  delete(records: RecordSet): GivenUpIds {
    if (isEmptySet(intersect(records, this.all))) return this;
    return new GivenUpIds(
      this.groups.map((g) => ({ serial: g.serial, records: subtract(g.records, records) })),
    );
  }

  /** These without the ids of a serial or of those before it, but for some that stay */
  deleteUpTo(serial: number, stay: RecordSet = EMPTY_SET): GivenUpIds {
    const old = this.groups
      .filter((g) => g.serial <= serial)
      .reduce((all, g) => union(all, g.records), EMPTY_SET);
    return this.delete(subtract(old, stay));
  }
}

/**
 * What a state holds of the records whose values an extension gave up. An extension may keep more in
 * its own object, which the state holds as it is given
 */
export interface GivenUp {
  /** The ids: the state holds no record of any of them */
  readonly ids: GivenUpIds;
}
