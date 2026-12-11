/** One stored entry: the key tuple as first given and its value. */
interface TupleEntry<K, V> {
  /** The key tuple. */
  key: K;
  /** The value. */
  value: V;
}

/** A trie node: the next element of the key leads to a child, and a complete key ends at an entry. */
interface TupleNode<K, V> {
  /** Children by the next key element. */
  next: Map<unknown, TupleNode<K, V>> | null;
  /** The entry whose key ends here. */
  entry: TupleEntry<K, V> | null;
}

/**
 * A map keyed by tuples compared element by element, the way a C# `Dictionary<(A, B), V>` compares `ValueTuple` keys.
 * A plain `Map` compares array keys by identity, so `map.get([a, b])` would never find what `map.set([a, b], v)` stored.
 * Elements compare like `Map` keys (SameValueZero): numbers and strings by value, objects and classes by identity.
 * Lookups walk nested maps and allocate nothing beyond the key array the caller builds.
 */
export class TupleMap<K extends readonly unknown[], V> implements Iterable<[K, V]> {
  /** The trie root. */
  private readonly root: TupleNode<K, V> = { next: null, entry: null };

  /** Every entry in insertion order. */
  private readonly ordered = new Set<TupleEntry<K, V>>();

  /** @param entries Initial entries. */
  constructor(entries?: Iterable<readonly [K, V]> | null) {
    if (entries) {
      for (const [key, value] of entries)
        this.set(key, value);
    }
  }

  /** How many entries there are. */
  get size(): number {
    return this.ordered.size;
  }

  /** The node for `key`, created along the way when `create` is set. */
  private node(key: K, create: boolean): TupleNode<K, V> | null {
    let node = this.root;
    for (let i = 0; i < key.length; i++) {
      let child = node.next?.get(key[i]);
      if (!child) {
        if (!create)
          return null;

        child = { next: null, entry: null };
        (node.next ??= new Map()).set(key[i], child);
      }

      node = child;
    }

    return node;
  }

  /** The value stored under `key`, or undefined. */
  get(key: K): V | undefined {
    return this.node(key, false)?.entry?.value;
  }

  /** Whether `key` has a value. */
  has(key: K): boolean {
    return this.node(key, false)?.entry != null;
  }

  /** Store `value` under `key`. */
  set(key: K, value: V): this {
    const node = this.node(key, true)!;
    if (node.entry) {
      node.entry.value = value;
    } else {
      node.entry = { key, value };
      this.ordered.add(node.entry);
    }

    return this;
  }

  /** Remove `key`; true when it was there. */
  delete(key: K): boolean {
    const node = this.node(key, false);
    if (!node?.entry)
      return false;

    this.ordered.delete(node.entry);
    node.entry = null;
    return true;
  }

  /** Remove every entry. */
  clear(): void {
    this.root.next = null;
    this.root.entry = null;
    this.ordered.clear();
  }

  /** Each entry's key and value, in insertion order. */
  *entries(): IterableIterator<[K, V]> {
    for (const entry of [...this.ordered])
      yield [entry.key, entry.value];
  }

  /** Each key, in insertion order. */
  *keys(): IterableIterator<K> {
    for (const entry of [...this.ordered])
      yield entry.key;
  }

  /** Each value, in insertion order. */
  *values(): IterableIterator<V> {
    for (const entry of [...this.ordered])
      yield entry.value;
  }

  /** Call `callback` for each entry. */
  forEach(callback: (value: V, key: K, map: this) => void): void {
    for (const [key, value] of this.entries())
      callback(value, key, this);
  }

  /** Iterate the entries. */
  [Symbol.iterator](): IterableIterator<[K, V]> {
    return this.entries();
  }
}

/** A set of tuples compared element by element, the way a C# `HashSet<(A, B)>` compares `ValueTuple` items. */
export class TupleSet<K extends readonly unknown[]> implements Iterable<K> {
  /** The members, as keys of a {@link TupleMap}. */
  private readonly map = new TupleMap<K, true>();

  /** @param items Initial members. */
  constructor(items?: Iterable<K> | null) {
    if (items) {
      for (const item of items)
        this.add(item);
    }
  }

  /** How many members there are. */
  get size(): number {
    return this.map.size;
  }

  /** Add `item`. */
  add(item: K): this {
    this.map.set(item, true);
    return this;
  }

  /** Whether `item` is a member. */
  has(item: K): boolean {
    return this.map.has(item);
  }

  /** Remove `item`; true when it was a member. */
  delete(item: K): boolean {
    return this.map.delete(item);
  }

  /** Remove every member. */
  clear(): void {
    this.map.clear();
  }

  /** Each member, in insertion order. */
  values(): IterableIterator<K> {
    return this.map.keys();
  }

  /** Call `callback` for each member. */
  forEach(callback: (value: K, key: K, set: this) => void): void {
    for (const item of this.map.keys())
      callback(item, item, this);
  }

  /** Iterate the members. */
  [Symbol.iterator](): IterableIterator<K> {
    return this.map.keys();
  }
}
