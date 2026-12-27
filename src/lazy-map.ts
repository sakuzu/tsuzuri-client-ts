// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** What {@link LazyMap} is told for a key that is not read alone: every entry is read */
export const READ_ALL: unique symbol = Symbol('read all');

/**
 * A map of what a record holds that reads each key when it is asked for, and every entry only when
 * they are listed: a write of a field reads what it writes, and no other field
 */
export class LazyMap<K, V> extends Map<K, V> {
  #read: ((key: K) => V | undefined | typeof READ_ALL) | null;
  #all: ((known: ReadonlySet<K>) => Iterable<readonly [K, V]>) | null;
  /** The keys taken away before every entry was read */
  #gone: Set<K> | null = null;

  /**
   * @param read - The value of a key (undefined for none), {@link READ_ALL} to read every entry
   * @param all - Every entry, in their order. It may leave out those of the keys it is given, which
   *   the map holds or was told are gone: what it gives of them is not used
   */
  constructor(
    read: (key: K) => V | undefined | typeof READ_ALL,
    all: (known: ReadonlySet<K>) => Iterable<readonly [K, V]>,
  ) {
    super();
    this.#read = read;
    this.#all = all;
  }

  /** Reads every entry: what was written since goes over them, in their order */
  #fill(): void {
    const all = this.#all;
    if (!all) return;
    const own = [...super.entries()];
    const known = new Set(own.map(([k]) => k));
    for (const k of this.#gone ?? []) known.add(k);
    // Read whole before anything changes: what throws leaves the map as it was
    const read = [...all(known)];
    this.#read = null;
    this.#all = null;
    super.clear();
    for (const [k, v] of read) super.set(k, v);
    for (const [k, v] of own) super.set(k, v);
    for (const k of this.#gone ?? []) super.delete(k);
    this.#gone = null;
  }

  /** Whether what a key holds is known without reading it: read, written or taken away already */
  isRead(key: K): boolean {
    return !this.#read || super.has(key) || this.#gone?.has(key) === true;
  }

  /** Every entry but those of some keys, read without keeping them: these keys are not read */
  *others(known: ReadonlySet<K>): Iterable<[K, V]> {
    const all = this.#all;
    if (!all) {
      for (const e of super.entries()) if (!known.has(e[0])) yield e;
      return;
    }
    const own = [...super.entries()];
    const skip = new Set(known);
    for (const [k] of own) skip.add(k);
    for (const k of this.#gone ?? []) skip.add(k);
    for (const [k, v] of all(skip)) if (!skip.has(k)) yield [k, v];
    for (const e of own) if (!known.has(e[0])) yield e;
  }

  /** Takes a key away as {@link delete} does, without reading what it held */
  drop(key: K): void {
    super.delete(key);
    if (!this.#all) return;
    this.#gone ??= new Set();
    this.#gone.add(key);
  }

  override get(key: K): V | undefined {
    const read = this.#read;
    if (!read || super.has(key)) return super.get(key);
    if (this.#gone?.has(key)) return undefined;
    const value = read(key);
    if (value === READ_ALL) {
      this.#fill();
      return super.get(key);
    }
    // Kept, so that the value a key gives is one object however often it is asked for
    if (value !== undefined) super.set(key, value as V);
    return value as V | undefined;
  }

  override has(key: K): boolean {
    if (!this.#read) return super.has(key);
    return this.get(key) !== undefined;
  }

  override set(key: K, value: V): this {
    this.#gone?.delete(key);
    return super.set(key, value);
  }

  override delete(key: K): boolean {
    const had = this.has(key);
    this.drop(key);
    return had;
  }

  override clear(): void {
    this.#read = null;
    this.#all = null;
    this.#gone = null;
    super.clear();
  }

  override get size(): number {
    this.#fill();
    return super.size;
  }

  override forEach(f: (value: V, key: K, map: Map<K, V>) => void, thisArg?: unknown): void {
    this.#fill();
    super.forEach(f, thisArg);
  }

  override keys(): MapIterator<K> {
    this.#fill();
    return super.keys();
  }

  override values(): MapIterator<V> {
    this.#fill();
    return super.values();
  }

  override entries(): MapIterator<[K, V]> {
    this.#fill();
    return super.entries();
  }

  /** The entries, all of them read */
  override [Symbol.iterator](): MapIterator<[K, V]> {
    return this.entries();
  }
}

/** Whether what a key of a map holds is known without reading it ({@link LazyMap.isRead}) */
export function isKeyRead<K, V>(map: Map<K, V>, key: K): boolean {
  return !(map instanceof LazyMap) || map.isRead(key);
}

/** The entries of a map but those of some keys, which are not read ({@link LazyMap.others}) */
export function entriesBut<K, V>(map: Map<K, V>, known: ReadonlySet<K>): Iterable<[K, V]> {
  return map instanceof LazyMap ? map.others(known) : map;
}

/** Takes a key away from a map, without reading what it held when the map reads it later */
export function dropKey<K, V>(map: Map<K, V>, key: K): void {
  if (map instanceof LazyMap) map.drop(key);
  else map.delete(key);
}
