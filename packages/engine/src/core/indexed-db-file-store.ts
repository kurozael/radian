import { MemoryFileStore } from "./file-system.ts";
import { Log } from "./log.ts";

/** The part of an IndexedDB request the store waits on. */
interface IdbRequestLike<T> {
  /** The request's value once it succeeded. */
  readonly result: T;
  /** Why it failed. */
  readonly error: unknown;
  /** Called when it succeeds. */
  onsuccess: ((event: unknown) => void) | null;
  /** Called when it fails. */
  onerror: ((event: unknown) => void) | null;
}

/** The part of an IndexedDB open request the store uses. */
interface IdbOpenRequestLike extends IdbRequestLike<IdbDatabaseLike> {
  /** Called when the database is new or older than the requested version. */
  onupgradeneeded: ((event: unknown) => void) | null;
  /** Called when another tab holds an older version open. */
  onblocked?: ((event: unknown) => void) | null;
}

/** The part of an IndexedDB object store the store uses. */
interface IdbObjectStoreLike {
  /** Write a record. */
  put(value: string, key: string): unknown;
  /** Remove a record. */
  delete(key: string): unknown;
  /** Every key, in key order. */
  getAllKeys(): IdbRequestLike<unknown[]>;
  /** Every value, in key order. */
  getAll(): IdbRequestLike<unknown[]>;
}

/** The part of an IndexedDB transaction the store uses. */
interface IdbTransactionLike {
  /** The transaction's object store. */
  objectStore(name: string): IdbObjectStoreLike;
  /** Called when every request committed. */
  oncomplete: ((event: unknown) => void) | null;
  /** Called when a request failed. */
  onerror: ((event: unknown) => void) | null;
  /** Called when the transaction was aborted (quota exceeded, for one). */
  onabort: ((event: unknown) => void) | null;
  /** Why it failed or aborted. */
  readonly error?: unknown;
}

/** The part of an IndexedDB database the store uses. */
interface IdbDatabaseLike {
  /** Create an object store (only during an upgrade). */
  createObjectStore(name: string): unknown;
  /** Start a transaction over the object store. */
  transaction(store: string, mode: "readonly" | "readwrite"): IdbTransactionLike;
  /** Close the connection. */
  close(): void;
  /** Called when another tab wants to upgrade the database. */
  onversionchange?: ((event: unknown) => void) | null;
}

/** The part of the browser's `indexedDB` the store uses; tests pass a fake. */
export interface IdbFactoryLike {
  /** Open (creating or upgrading) a database. */
  open(name: string, version?: number): IdbOpenRequestLike;
}

/** The object store every file lives in, keyed by its normalized path. */
const FILES = "files";

/** Version of the database layout. */
const VERSION = 1;

/** The environment's `indexedDB`, when it has one (browsers). */
function indexedDbOf(): IdbFactoryLike | undefined {
  try {
    return (globalThis as { indexedDB?: IdbFactoryLike }).indexedDB;
  } catch {
    return undefined;
  }
}

/** Wait for a request. */
function settle<T>(request: IdbRequestLike<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * A {@link MemoryFileStore} that survives page reloads: the browser's `FileSystem.data`, the counterpart of the engine
 * keeping `FileSystem.Data` in a folder on the player's machine. {@link open} reads every file of an IndexedDB
 * database into memory, so reads stay synchronous as ported code expects; writes and deletes update memory at once and
 * are written through to the database in one transaction per burst (the microtask after the first change).
 */
export class IndexedDbFileStore extends MemoryFileStore {
  /** Changes not yet written to the database: text to put, or null to delete. */
  private pending = new Map<string, string | null>();

  /** The write in flight, chained after the previous one, or null when idle. */
  private writing: Promise<void> | null = null;

  /** Whether a failed write was already reported (a full disk would warn on every save otherwise). */
  private warned = false;

  /** @param database The open database. */
  private constructor(private readonly database: IdbDatabaseLike) {
    super();
    // Another tab upgrading the layout must not wait on this one; later writes stay in memory.
    database.onversionchange = () => database.close();
  }

  /**
   * Open the database `name` and load every file in it. Resolves null when the environment has no IndexedDB or it
   * cannot be opened (blocked storage, some private windows), leaving the caller on a memory store.
   */
  static async open(name: string, factory?: IdbFactoryLike): Promise<IndexedDbFileStore | null> {
    factory ??= indexedDbOf();
    if (!factory)
      return null;

    try {
      const request = factory.open(name, VERSION);
      request.onupgradeneeded = () => request.result.createObjectStore(FILES);
      const database = await settle(request);
      const store = new IndexedDbFileStore(database);
      const transaction = database.transaction(FILES, "readonly");
      const files = transaction.objectStore(FILES);
      const [keys, values] = await Promise.all([settle(files.getAllKeys()), settle(files.getAll())]);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const value = values[i];
        if (typeof key === "string" && typeof value === "string")
          store.loadFile(key, value);
      }

      return store;
    } catch (error) {
      Log.warning(`Saved data (${name}) could not be opened; this session's saves will not persist`, error);
      return null;
    }
  }

  /** Create or replace a file, and write it to the database. */
  override writeText(path: string, text: string): void {
    super.writeText(path, text);
    this.queue(path, text);
  }

  /** Delete a file, and remove it from the database. */
  override delete(path: string): void {
    super.delete(path);
    this.queue(path, null);
  }

  /** Resolves once every change made so far is in the database (or failed to write). */
  async flush(): Promise<void> {
    while (this.writing)
      await this.writing;
  }

  /** Add a file read from the database without writing it back. */
  private loadFile(path: string, text: string): void {
    super.writeText(path, text);
  }

  /** Remember a change and start a write for the burst it belongs to. */
  private queue(path: string, text: string | null): void {
    const first = this.pending.size === 0;
    this.pending.set(path, text);
    if (!first)
      return;

    const previous = this.writing ?? Promise.resolve();
    const write = previous.then(() => this.write());
    this.writing = write;
    void write.then(() => {
      if (this.writing === write)
        this.writing = null;
    });
  }

  /** Write the pending changes in one transaction. */
  private write(): Promise<void> {
    const batch = this.pending;
    this.pending = new Map();
    if (batch.size === 0)
      return Promise.resolve();

    return new Promise((resolve) => {
      const fail = (error: unknown) => {
        if (!this.warned) {
          this.warned = true;
          Log.warning("Saved data could not be written; changes last for this session only", error);
        }

        resolve();
      };

      try {
        const transaction = this.database.transaction(FILES, "readwrite");
        const files = transaction.objectStore(FILES);
        for (const [path, text] of batch) {
          if (text === null)
            files.delete(path);
          else
            files.put(text, path);
        }

        transaction.oncomplete = () => resolve();
        transaction.onerror = () => fail(transaction.error);
        transaction.onabort = () => fail(transaction.error);
      } catch (error) {
        fail(error);
      }
    });
  }
}
