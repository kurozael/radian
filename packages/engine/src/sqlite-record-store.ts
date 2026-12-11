// Node-only: the SQLite record store behind `FileSystem.data.openRecords` on the dedicated server.
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import type { RecordStore, StoredRecord } from "./core/record-store.ts";

/** The schema version this build writes (`PRAGMA user_version`); {@link SqliteRecordStore} upgrades older files. */
export const RECORD_SCHEMA_VERSION = 1;

/** The `node:sqlite` module. */
type SqliteModule = typeof import("node:sqlite");

/** The loaded module, once. */
let sqliteModule: SqliteModule | null = null;

/**
 * Whether a process warning is `node:sqlite`'s one-time "SQLite is an experimental feature" ExperimentalWarning, the
 * only warning {@link loadSqlite} keeps out of the server log.
 */
function isSqliteExperimentalWarning(warning: string | Error, rest: unknown[]): boolean {
  const type = typeof rest[0] === "string" ? rest[0] : (rest[0] as { type?: string } | undefined)?.type ?? (warning instanceof Error ? warning.name : "");
  const text = warning instanceof Error ? warning.message : String(warning);
  return type === "ExperimentalWarning" && /SQLite/i.test(text);
}

/**
 * Load `node:sqlite` (built into Node 24, no flag) without its one-time ExperimentalWarning. Only that warning is
 * dropped; any other warning raised meanwhile goes through. Loaded through `process.getBuiltinModule`, so bundlers and
 * browsers never see an import.
 */
export function loadSqlite(): SqliteModule {
  if (sqliteModule)
    return sqliteModule;

  const emitWarning = process.emitWarning;
  process.emitWarning = function (this: NodeJS.Process, warning: string | Error, ...rest: unknown[]): void {
    if (!isSqliteExperimentalWarning(warning, rest))
      (emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    const loaded = process.getBuiltinModule("node:sqlite") as SqliteModule | undefined;
    if (!loaded)
      throw new Error("node:sqlite is not available: the server needs Node 24 (docs/deploy-linux.md)");

    sqliteModule = loaded;
    return loaded;
  } finally {
    process.emitWarning = emitWarning;
  }
}

/**
 * The maintenance worker: its own connection to the database, so checkpoints and backups never run on the game thread.
 * Messages: `{ close: true }` closes its connection (raising the shared `closed` flag) and ends the thread; `{ checkpoint: true }` folds the write-ahead log back into the file (PASSIVE: it never blocks the writer);
 * `{ backup, temporary, id }` runs `VACUUM INTO` the temporary file (a consistent snapshot through a read transaction)
 * and renames it into place, answering `{ id, error? }`. Kept as source text so a bundled server needs no extra file.
 */
const MAINTENANCE_WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const { renameSync, rmSync, existsSync } = require("node:fs");
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const type = typeof rest[0] === "string" ? rest[0] : (rest[0] && rest[0].type) || (warning instanceof Error ? warning.name : "");
  const text = warning instanceof Error ? warning.message : String(warning);
  if (type === "ExperimentalWarning" && /SQLite/i.test(text)) return;
  emitWarning.call(process, warning, ...rest);
};
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
process.emitWarning = emitWarning;
const db = new DatabaseSync(workerData.path);
db.exec("PRAGMA busy_timeout = 5000");
const closed = new Int32Array(workerData.closed);
parentPort.on("message", (message) => {
  if (message.close) {
    db.close();
    Atomics.store(closed, 0, 1);
    Atomics.notify(closed, 0);
    process.exit(0);
  }
  if (message.checkpoint) {
    try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch {}
    return;
  }
  if (message.backup) {
    try {
      rmSync(message.temporary, { force: true });
      db.prepare("VACUUM INTO ?").run(message.temporary);
      for (const suffix of ["-wal", "-shm"]) if (existsSync(message.backup + suffix)) rmSync(message.backup + suffix, { force: true });
      renameSync(message.temporary, message.backup);
      parentPort.postMessage({ id: message.id });
    } catch (error) {
      parentPort.postMessage({ id: message.id, error: String(error && error.message || error) });
    }
  }
});
`;

/** Options for {@link SqliteRecordStore}. */
export interface SqliteRecordStoreOptions {
  /** The store's name (defaults to the file name). */
  name?: string;
  /**
   * Run checkpoints and backups on a worker thread (default true). Without it they run on the calling thread: a
   * checkpoint after every commit, which costs the commit 10 to 20 ms per 6 MB written.
   */
  worker?: boolean;
}

/**
 * A {@link RecordStore} in one SQLite file, through Node's built-in `node:sqlite`.
 *
 * - Schema: `records(kind, id, json)` keyed by (kind, id), and `meta(key, value)`. `PRAGMA user_version` holds
 *   {@link RECORD_SCHEMA_VERSION}; opening an older file runs the migrations in `migrate`, each in its own
 *   transaction with its version bump, and a file from a newer build is refused rather than written.
 * - WAL journal with `synchronous=NORMAL`: a commit only appends to the write-ahead log (no wait for the disk), and a
 *   crash, of the process or the machine, never leaves a half-written transaction: SQLite only counts a transaction
 *   whose commit record reached the log. A power loss can lose the commits since the last checkpoint.
 * - Automatic checkpoints are off on the game thread's connection; a maintenance worker with its own connection
 *   checkpoints after each commit, so the game thread only pays for appending to the log. `busy_timeout` makes a
 *   second connection (the worker, a backup tool) wait for a lock instead of failing.
 * - {@link backupTo} is `VACUUM INTO` on the worker: a consistent, compacted copy taken from a read transaction while
 *   the game keeps writing, written to a temporary name and renamed into place.
 */
export class SqliteRecordStore implements RecordStore {
  /** The open database. */
  private readonly db: DatabaseSync;

  /** The maintenance worker, or null when checkpoints and backups run inline. */
  private worker: Worker | null = null;

  /** Raised by the worker once its connection is closed (see {@link close}). */
  private workerClosed: Int32Array | null = null;

  /** Backups waiting for the worker, by request id. */
  private readonly pendingBackups = new Map<number, { resolve(): void; reject(error: Error): void }>();

  /** The next backup request id. */
  private nextBackupId = 1;

  /** The store's name. */
  readonly name: string;

  /** Upsert one record. */
  private readonly putStatement: StatementSync;

  /** Delete one record. */
  private readonly deleteStatement: StatementSync;

  /** Delete one kind. */
  private readonly deleteKindStatement: StatementSync;

  /** Read one meta value. */
  private readonly getMetaStatement: StatementSync;

  /** Upsert one meta value. */
  private readonly setMetaStatement: StatementSync;

  /**
   * Open (creating when missing) the database at `path`.
   * @param path The file.
   * @param options Name and worker options.
   */
  constructor(readonly path: string, options: SqliteRecordStoreOptions = {}) {
    this.name = options.name ?? path.replace(/^.*[\\/]/, "");
    mkdirSync(dirname(path), { recursive: true });
    const { DatabaseSync } = loadSqlite();
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = NORMAL");
      this.db.exec("PRAGMA busy_timeout = 5000");
      // After a checkpoint the log is cut back to 64 MB, so one large save does not leave a large file behind.
      this.db.exec("PRAGMA journal_size_limit = 67108864");
      this.migrate();
    } catch (error) {
      // Release the file: a refused or unreadable database must not stay locked open.
      this.db.close();
      throw error;
    }
    this.putStatement = this.db.prepare("INSERT INTO records (kind, id, json) VALUES (?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET json = excluded.json");
    this.deleteStatement = this.db.prepare("DELETE FROM records WHERE kind = ? AND id = ?");
    this.deleteKindStatement = this.db.prepare("DELETE FROM records WHERE kind = ?");
    this.getMetaStatement = this.db.prepare("SELECT value FROM meta WHERE key = ?");
    this.setMetaStatement = this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
    if (options.worker !== false)
      this.startWorker();
  }

  /** Start the maintenance worker and turn automatic checkpoints off on this connection. */
  private startWorker(): void {
    try {
      const closed = new SharedArrayBuffer(4);
      const worker = new Worker(MAINTENANCE_WORKER, { eval: true, workerData: { path: this.path, closed } });
      this.workerClosed = new Int32Array(closed);
      worker.unref();
      worker.on("message", (message: { id: number; error?: string }) => {
        const pending = this.pendingBackups.get(message.id);
        if (!pending)
          return;

        this.pendingBackups.delete(message.id);
        if (message.error)
          pending.reject(new Error(message.error));
        else
          pending.resolve();
      });
      worker.on("error", () => this.stopWorker());
      worker.on("exit", () => this.stopWorker());
      this.worker = worker;
      this.db.exec("PRAGMA wal_autocheckpoint = 0");
    } catch {
      this.worker = null;
    }
  }

  /** Fall back to inline maintenance after the worker stopped. */
  private stopWorker(): void {
    if (!this.worker)
      return;

    this.worker = null;
    for (const pending of this.pendingBackups.values())
      pending.reject(new Error("the SQLite maintenance worker stopped"));

    this.pendingBackups.clear();
    if (this.db.isOpen)
      this.db.exec("PRAGMA wal_autocheckpoint = 1000");
  }

  /**
   * Create the schema, or upgrade a file written by an older build one version at a time. Each step runs in its own
   * transaction with the version bump, so an interrupted upgrade resumes where it stopped.
   */
  private migrate(): void {
    const version = Number((this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    if (version > RECORD_SCHEMA_VERSION)
      throw new Error(`${this.path} has record schema ${version}, newer than this build's ${RECORD_SCHEMA_VERSION}; run the newer server or restore a backup`);

    const steps: Array<() => void> = [
      // 0 -> 1: the initial schema.
      () => {
        this.db.exec("CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (kind, id))");
        this.db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      },
    ];
    for (let next = version; next < RECORD_SCHEMA_VERSION; next++) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        steps[next]();
        this.db.exec(`PRAGMA user_version = ${next + 1}`);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
  }

  /** Whether a transaction is open. */
  get inTransaction(): boolean {
    return this.db.isOpen && this.db.isTransaction;
  }

  /** False once closed. */
  get isOpen(): boolean {
    return this.db.isOpen;
  }

  /** Every record, each kind in first-written order (rowid order: an update keeps its row). */
  readAll(): StoredRecord[] {
    return this.db.prepare("SELECT kind, id, json FROM records ORDER BY rowid").all() as unknown as StoredRecord[];
  }

  /** How many records there are. */
  count(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM records").get() as { n: number }).n);
  }

  /** A meta value, or null. */
  getMeta(key: string): string | null {
    const row = this.getMetaStatement.get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  /** Set a meta value. */
  setMeta(key: string, value: string): void {
    this.setMetaStatement.run(key, value);
  }

  /** Open a write transaction (taking the write lock now, so the commit cannot fail on a busy database). */
  begin(): void {
    this.db.exec("BEGIN IMMEDIATE");
  }

  /** Commit the open transaction, then ask the worker to checkpoint. */
  commit(): void {
    this.db.exec("COMMIT");
    this.worker?.postMessage({ checkpoint: true });
  }

  /** Roll back the open transaction, if any. */
  rollback(): void {
    if (this.db.isTransaction)
      this.db.exec("ROLLBACK");
  }

  /** Create or replace a record. */
  put(kind: string, id: string, json: string): void {
    this.putStatement.run(kind, id, json);
  }

  /** Delete a record. */
  delete(kind: string, id: string): void {
    this.deleteStatement.run(kind, id);
  }

  /** Delete a kind. */
  deleteKind(kind: string): void {
    this.deleteKindStatement.run(kind);
  }

  /** Delete everything. */
  clear(): void {
    this.db.exec("DELETE FROM records");
    this.db.exec("DELETE FROM meta");
  }

  /** `VACUUM INTO` a temporary file beside this one, then rename it to `name`; on the worker when there is one. */
  backupTo(name: string): Promise<void> {
    if (this.db.isTransaction)
      return Promise.reject(new Error(`${this.name}: cannot back up inside a transaction`));

    const target = join(dirname(this.path), name);
    const temporary = `${target}.tmp`;
    if (this.worker) {
      const id = this.nextBackupId++;
      return new Promise<void>((resolve, reject) => {
        this.pendingBackups.set(id, { resolve, reject });
        this.worker!.postMessage({ backup: target, temporary, id });
      });
    }

    try {
      rmSync(temporary, { force: true });
      this.db.prepare("VACUUM INTO ?").run(temporary);
      for (const suffix of ["-wal", "-shm"]) {
        if (existsSync(target + suffix))
          rmSync(target + suffix, { force: true });
      }

      renameSync(temporary, target);
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error as Error);
    }
  }

  /** Stop the worker, fold the whole log back into the file and close it. */
  close(): void {
    const worker = this.worker;
    this.stopWorker();
    if (worker && this.workerClosed) {
      // The worker closes its own connection and exits. Wait (up to five seconds, e.g. for a backup in progress) until
      // its connection is closed, so the file is free when close returns (Windows refuses to delete an open file).
      worker.postMessage({ close: true });
      Atomics.wait(this.workerClosed, 0, 0, 5000);
    }
    if (!this.db.isOpen)
      return;

    if (this.db.isTransaction)
      this.db.exec("ROLLBACK");

    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // A reader still holds the log; SQLite checkpoints it on the next open.
    }

    this.db.close();
  }
}
