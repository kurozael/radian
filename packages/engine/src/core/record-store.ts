import type { FileStore } from "./file-system.ts";

/** One stored record: its kind (a table-like grouping), its id within the kind, and its JSON text. */
export interface StoredRecord {
  /** The record's kind, e.g. "player". */
  kind: string;
  /** The record's id, unique within its kind. */
  id: string;
  /** The record as JSON text. */
  json: string;
}

/**
 * A keyed record database: JSON records grouped by kind, written in atomic transactions. The game's world save on a
 * dedicated server (`FileSystem.data.openRecords`), where the Node store is SQLite (`SqliteRecordStore` in
 * `@radianengine/engine/node`): one file in the data folder, so a save writes only the records that changed instead of
 * rewriting a whole file. Elsewhere (tests, the browser) it is {@link MemoryRecordStore}.
 *
 * Writes outside {@link begin} / {@link commit} apply one at a time; inside, they become visible to a reader of the
 * file only when the transaction commits, and all of them or none survive a crash.
 */
export interface RecordStore {
  /** The store's name (its file name in the data folder). */
  readonly name: string;
  /** Whether a transaction is open. */
  readonly inTransaction: boolean;
  /** False once {@link close} has run (a memory store stays open: closing it keeps its records for a reopen). */
  readonly isOpen: boolean;
  /** Every record, each kind's records in the order they were first written. */
  readAll(): StoredRecord[];
  /** How many records there are. */
  count(): number;
  /** A stored value outside the records (format version, timestamps), or null. */
  getMeta(key: string): string | null;
  /** Set a stored value outside the records. */
  setMeta(key: string, value: string): void;
  /** Open a transaction. Throws when one is already open. */
  begin(): void;
  /** Make the open transaction's writes durable and visible. */
  commit(): void;
  /** Discard the open transaction's writes. No-op when none is open. */
  rollback(): void;
  /** Create or replace a record. */
  put(kind: string, id: string, json: string): void;
  /** Delete a record; no-op when missing. */
  delete(kind: string, id: string): void;
  /** Delete every record of a kind. */
  deleteKind(kind: string): void;
  /** Delete every record and meta value. */
  clear(): void;
  /**
   * Write a consistent copy of the whole store, as it is now, to `name` beside it (replacing it only once the copy is
   * complete), e.g. a boot snapshot. The SQLite store copies on a worker thread, so the promise settles later; writes
   * made meanwhile are not in the copy. Must not be called inside a transaction.
   */
  backupTo(name: string): Promise<void>;
  /** Close the store; reopening it through {@link FileSystem.data} opens a new handle. */
  close(): void;
}

/** One kind's records in first-written order. */
type KindRows = Map<string, string>;

/**
 * A {@link RecordStore} in memory. With a backing {@link FileStore} it also persists itself as one JSON file there
 * (`<name>.json`, rewritten on every commit): the fallback for stores without a database, such as the browser's.
 */
export class MemoryRecordStore implements RecordStore {
  /** Committed records by kind. */
  private rows = new Map<string, KindRows>();

  /** Committed meta values. */
  private meta = new Map<string, string>();

  /** The committed state saved when a transaction began, restored by {@link rollback}. */
  private undo: { rows: Map<string, KindRows>; meta: Map<string, string> } | null = null;

  /**
   * @param name The store's name.
   * @param backing Where to persist the JSON file, or null to stay in memory.
   */
  constructor(readonly name: string, private readonly backing: FileStore | null = null) {
    const text = backing?.readText(this.fileName) ?? null;
    if (text === null)
      return;

    const saved = JSON.parse(text) as { meta?: Record<string, string>; rows?: StoredRecord[] };
    for (const [key, value] of Object.entries(saved.meta ?? {}))
      this.meta.set(key, value);

    for (const row of saved.rows ?? [])
      this.kindRows(row.kind).set(row.id, row.json);
  }

  /** The backing file's name. */
  private get fileName(): string {
    return `${this.name}.json`;
  }

  /** Whether a transaction is open. */
  get inTransaction(): boolean {
    return this.undo !== null;
  }

  /** Always open. */
  get isOpen(): boolean {
    return true;
  }

  /** A kind's rows, created on demand. */
  private kindRows(kind: string): KindRows {
    let rows = this.rows.get(kind);
    if (!rows)
      this.rows.set(kind, (rows = new Map()));

    return rows;
  }

  /** Every record. */
  readAll(): StoredRecord[] {
    const all: StoredRecord[] = [];
    for (const [kind, rows] of this.rows) {
      for (const [id, json] of rows)
        all.push({ kind, id, json });
    }

    return all;
  }

  /** How many records there are. */
  count(): number {
    let total = 0;
    for (const rows of this.rows.values())
      total += rows.size;

    return total;
  }

  /** A meta value, or null. */
  getMeta(key: string): string | null {
    return this.meta.get(key) ?? null;
  }

  /** Set a meta value. */
  setMeta(key: string, value: string): void {
    this.meta.set(key, value);
    this.persistOutsideTransaction();
  }

  /** Open a transaction. */
  begin(): void {
    if (this.undo)
      throw new Error(`${this.name}: a transaction is already open`);

    const rows = new Map<string, KindRows>();
    for (const [kind, kindRows] of this.rows)
      rows.set(kind, new Map(kindRows));

    this.undo = { rows, meta: new Map(this.meta) };
  }

  /** Commit the open transaction. */
  commit(): void {
    if (!this.undo)
      throw new Error(`${this.name}: no transaction is open`);

    this.undo = null;
    this.persist();
  }

  /** Roll back the open transaction. */
  rollback(): void {
    if (!this.undo)
      return;

    this.rows = this.undo.rows;
    this.meta = this.undo.meta;
    this.undo = null;
  }

  /** Create or replace a record. */
  put(kind: string, id: string, json: string): void {
    this.kindRows(kind).set(id, json);
    this.persistOutsideTransaction();
  }

  /** Delete a record. */
  delete(kind: string, id: string): void {
    this.rows.get(kind)?.delete(id);
    this.persistOutsideTransaction();
  }

  /** Delete a kind. */
  deleteKind(kind: string): void {
    this.rows.delete(kind);
    this.persistOutsideTransaction();
  }

  /** Delete everything. */
  clear(): void {
    this.rows.clear();
    this.meta.clear();
    this.persistOutsideTransaction();
  }

  /** Copy the committed state to another store of the same backing. */
  backupTo(name: string): Promise<void> {
    if (this.undo)
      return Promise.reject(new Error(`${this.name}: cannot back up inside a transaction`));

    const copy = new MemoryRecordStore(name, null);
    for (const row of this.readAll())
      copy.put(row.kind, row.id, row.json);

    for (const [key, value] of this.meta)
      copy.setMeta(key, value);

    MemoryRecordStore.backups.set(name, copy);
    this.backing?.writeText(`${name}.json`, copy.serialize());
    return Promise.resolve();
  }

  /** The last backups taken in memory, by name (tests read them). */
  static readonly backups = new Map<string, MemoryRecordStore>();

  /** Nothing to release. */
  close(): void {}

  /** The whole store as the backing file's JSON. */
  private serialize(): string {
    return JSON.stringify({ meta: Object.fromEntries(this.meta), rows: this.readAll() });
  }

  /** Write the backing file. */
  private persist(): void {
    this.backing?.writeText(this.fileName, this.serialize());
  }

  /** Write the backing file unless a transaction will. */
  private persistOutsideTransaction(): void {
    if (!this.undo)
      this.persist();
  }
}

/** What one batch of writes through a {@link RecordWriter} cost. */
export interface RecordWriteStats {
  /** Milliseconds spent turning values into JSON text. */
  serializeMs: number;
  /** Milliseconds spent in the store (puts, deletes, the commit). */
  writeMs: number;
  /** Records written (new or changed). */
  rows: number;
  /** Records deleted. */
  deleted: number;
  /** Records offered whose JSON had not changed, so nothing was written. */
  unchanged: number;
  /** Bytes of JSON written. */
  bytes: number;
}

/**
 * Writes records to a {@link RecordStore} only when they changed: it remembers the JSON text it last wrote (or read)
 * for every record and skips a put whose text is identical, so a save of a mostly unchanged world writes a few rows.
 * Writes outside a transaction are grouped into one by {@link batch}; {@link begin} / {@link commit} keep one open
 * across several calls (a save spread over frames); {@link rollback} after a failure re-reads the store.
 */
export class RecordWriter {
  /** The JSON text last written or read, by kind then id. */
  private readonly written = new Map<string, Map<string, string>>();

  /** Costs since the last {@link takeStats}. */
  private stats: RecordWriteStats = RecordWriter.emptyStats();

  /** @param store The store written to. */
  constructor(readonly store: RecordStore) {}

  /** Zeroed stats. */
  private static emptyStats(): RecordWriteStats {
    return { serializeMs: 0, writeMs: 0, rows: 0, deleted: 0, unchanged: 0, bytes: 0 };
  }

  /** The costs since the last call, then reset. */
  takeStats(): RecordWriteStats {
    const stats = this.stats;
    this.stats = RecordWriter.emptyStats();
    return stats;
  }

  /** A kind's remembered texts, created on demand. */
  private kindOf(kind: string): Map<string, string> {
    let rows = this.written.get(kind);
    if (!rows)
      this.written.set(kind, (rows = new Map()));

    return rows;
  }

  /** Remember records read from the store as already written. */
  remember(records: Iterable<StoredRecord>): void {
    for (const record of records)
      this.kindOf(record.kind).set(record.id, record.json);
  }

  /** Forget everything remembered (after a failed transaction, or when the store was cleared). */
  forget(): void {
    this.written.clear();
  }

  /** The ids written for a kind. */
  idsOf(kind: string): IterableIterator<string> {
    return this.kindOf(kind).keys();
  }

  /** Whether a record is stored (as far as this writer knows). */
  has(kind: string, id: string): boolean {
    return this.written.get(kind)?.has(id) ?? false;
  }

  /** The stored JSON text of a record (as far as this writer knows), or undefined. */
  textOf(kind: string, id: string): string | undefined {
    return this.written.get(kind)?.get(id);
  }

  /** Whether a transaction is open on the store. */
  get inTransaction(): boolean {
    return this.store.inTransaction;
  }

  /** Open a transaction. */
  begin(): void {
    this.store.begin();
  }

  /** Commit the open transaction. */
  commit(): void {
    const started = performance.now();
    this.store.commit();
    this.stats.writeMs += performance.now() - started;
  }

  /**
   * Roll back the open transaction, then re-read what the store holds: some remembered texts were never committed, and
   * a later {@link sweep} must still see every stored record to delete the ones that are gone.
   */
  rollback(): void {
    this.store.rollback();
    this.forget();
    this.remember(this.store.readAll());
  }

  /**
   * Run `writes` in a transaction of their own, or inside the one already open (they then commit with it). A failure
   * rolls back a transaction this call opened and rethrows.
   */
  batch(writes: () => void): void {
    if (this.store.inTransaction) {
      writes();
      return;
    }

    this.begin();
    try {
      writes();
      this.commit();
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  /** Write `value` as JSON unless the stored text is the same. Returns whether it was written. */
  write(kind: string, id: string, value: unknown): boolean {
    const started = performance.now();
    const text = JSON.stringify(value) ?? "null";
    this.stats.serializeMs += performance.now() - started;
    return this.writeText(kind, id, text);
  }

  /** Write JSON text unless the stored text is the same. Returns whether it was written. */
  writeText(kind: string, id: string, text: string): boolean {
    const rows = this.kindOf(kind);
    if (rows.get(id) === text) {
      this.stats.unchanged++;
      return false;
    }

    const started = performance.now();
    this.store.put(kind, id, text);
    this.stats.writeMs += performance.now() - started;
    rows.set(id, text);
    this.stats.rows++;
    this.stats.bytes += text.length;
    return true;
  }

  /** Delete a record if it is stored. */
  remove(kind: string, id: string): void {
    const rows = this.written.get(kind);
    if (!rows?.has(id))
      return;

    const started = performance.now();
    this.store.delete(kind, id);
    this.stats.writeMs += performance.now() - started;
    rows.delete(id);
    this.stats.deleted++;
  }

  /** Delete every stored record of `kind` whose id is not in `keep` (a section written whole). */
  sweep(kind: string, keep: ReadonlySet<string>): void {
    const rows = this.written.get(kind);
    if (!rows)
      return;

    for (const id of [...rows.keys()]) {
      if (!keep.has(id))
        this.remove(kind, id);
    }
  }
}
