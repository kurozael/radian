import { ResourceLibrary } from "../resources/resource-library.ts";
import type { IdbFactoryLike } from "./indexed-db-file-store.ts";
import { MemoryRecordStore, type RecordStore } from "./record-store.ts";

/**
 * Synchronous storage behind a {@link BaseFileSystem}. Paths are relative, forward-slashed and already normalized.
 * The dedicated server uses a folder on disk (`NodeFileStore` in `@radianengine/engine/node`); the browser keeps files in
 * IndexedDB (`IndexedDbFileStore`, loaded into memory by {@link FileSystem.preloadData}).
 */
export interface FileStore {
  /** The file's text, or null when it does not exist. */
  readText(path: string): string | null;
  /** Create or replace a file (creating its folders). */
  writeText(path: string, text: string): void;
  /** Whether a file exists. */
  exists(path: string): boolean;
  /** Whether a folder exists. */
  directoryExists?(path: string): boolean;
  /** Delete a file; no-op when missing. */
  delete(path: string): void;
  /** The names (not paths) of the files directly in a folder, or recursively their paths relative to it. */
  list(folder: string, recursive: boolean): string[];
  /**
   * Open the record database `name` in this store (the Node folder store opens SQLite). Optional: without it,
   * {@link BaseFileSystem.openRecords} keeps the records in memory and persists them as `<name>.json`.
   */
  openRecords?(name: string): RecordStore;
}

/** Keeps files in a map: tests, and the default before a host or the browser installs a durable one. */
export class MemoryFileStore implements FileStore {
  /** Every file by path. */
  private readonly files = new Map<string, string>();

  /** Record databases opened in this store, by name. */
  private readonly records = new Map<string, MemoryRecordStore>();

  /** A record database kept in memory with this store, so reopening it (a restarted host in a test) sees its records. */
  openRecords(name: string): RecordStore {
    let store = this.records.get(name);
    if (!store)
      this.records.set(name, (store = new MemoryRecordStore(name)));

    return store;
  }

  /** The file's text, or null. */
  readText(path: string): string | null {
    return this.files.get(path) ?? null;
  }

  /** Create or replace a file. */
  writeText(path: string, text: string): void {
    this.files.set(path, text);
  }

  /** Whether a file exists. */
  exists(path: string): boolean {
    return this.files.has(path);
  }

  /** Whether any file sits under the folder. */
  directoryExists(path: string): boolean {
    const prefix = path ? `${path}/` : "";
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix))
        return true;
    }

    return false;
  }

  /** Delete a file. */
  delete(path: string): void {
    this.files.delete(path);
  }

  /** Files in a folder. */
  list(folder: string, recursive: boolean): string[] {
    const prefix = folder ? `${folder}/` : "";
    const out: string[] = [];
    for (const key of this.files.keys()) {
      if (!key.startsWith(prefix))
        continue;

      const rest = key.slice(prefix.length);
      if (recursive || !rest.includes("/"))
        out.push(rest);
    }

    return out;
  }
}

/** Matches an engine `FindFile` wildcard (`*.png`, `vast_*.json`). */
function wildcard(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

/** Normalize a path for a store: forward slashes, no leading slash or `./`, no `..`. */
function clean(path: string): string {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".")
      continue;

    if (part === "..")
      throw new Error(`Path ${path} leaves its file system`);

    parts.push(part);
  }

  return parts.join("/");
}

/**
 * A synchronous file system (engine `BaseFileSystem`): `FileSystem.data` for the game's own saves, `FileSystem.mounted`
 * for the project's content. Paths never leave the store (`..` throws).
 */
export class BaseFileSystem {
  /** @param store Where the files live; replaced with {@link setStore}. */
  constructor(private store: FileStore) {}

  /** Swap the backing store (the dedicated server points `FileSystem.data` at its data folder). */
  setStore(store: FileStore): void {
    this.store = store;
  }

  /** The backing store. */
  get backing(): FileStore {
    return this.store;
  }

  /** Record databases opened through {@link openRecords}, with the store they belong to. */
  private readonly records = new Map<string, { store: FileStore; records: RecordStore }>();

  /**
   * The record database `name` in this file system (opened once per backing store and kept open): SQLite in the
   * dedicated server's data folder, otherwise the store's own or a JSON-file fallback. See {@link RecordStore}.
   */
  openRecords(name: string): RecordStore {
    const path = clean(name);
    const open = this.records.get(path);
    if (open && open.store === this.store && open.records.isOpen)
      return open.records;

    const records = this.store.openRecords?.(path) ?? new MemoryRecordStore(path, this.store);
    this.records.set(path, { store: this.store, records });
    return records;
  }

  /** The text of a file; throws when it does not exist (engine `ReadAllText`). */
  readAllText(path: string): string {
    const text = this.store.readText(clean(path));
    if (text === null)
      throw new Error(`File not found: ${path}`);

    return text;
  }

  /** Create or replace a file (engine `WriteAllText`). */
  writeAllText(path: string, text: string): void {
    this.store.writeText(clean(path), text);
  }

  /** A file parsed as JSON, or null when missing or unreadable (engine `ReadJson`). */
  readJson<T>(path: string, fallback: T | null = null): T | null {
    const text = this.store.readText(clean(path));
    if (text === null)
      return fallback;

    try {
      return JSON.parse(text) as T;
    } catch {
      return fallback;
    }
  }

  /** Write a value as JSON (engine `WriteJson`). */
  writeJson(path: string, value: unknown): void {
    this.writeAllText(path, JSON.stringify(value, null, 2));
  }

  /** Whether a file exists (engine `FileExists`). */
  fileExists(path: string): boolean {
    return this.store.exists(clean(path));
  }

  /** Whether a folder exists (engine `DirectoryExists`). */
  directoryExists(path: string): boolean {
    return this.store.directoryExists?.(clean(path)) ?? false;
  }

  /** Folders are created as files are written; kept for ported code (engine `CreateDirectory`). */
  createDirectory(_path: string): void {}

  /** Delete a file (engine `DeleteFile`). */
  deleteFile(path: string): void {
    this.store.delete(clean(path));
  }

  /** Files in `folder` matching `pattern`, as paths relative to it (engine `FindFile`). */
  findFile(folder: string, pattern = "*", recursive = false): string[] {
    const match = wildcard(pattern);
    return this.store.list(clean(folder), recursive).filter((name) => match.test(name.slice(name.lastIndexOf("/") + 1)));
  }
}

/** A file system kept in memory. */
export class MemoryFileSystem extends BaseFileSystem {
  /** An empty in-memory file system. */
  constructor() {
    super(new MemoryFileStore());
  }
}

/** Reads the project's content through the resource library's provider (synchronous on the server only). */
class MountedFileStore implements FileStore {
  /** Texts fetched ahead by {@link preload}, for providers that cannot read synchronously (the browser's). */
  private readonly preloaded = new Map<string, string>();

  /** The asset's text, or null where it cannot be read synchronously. */
  readText(path: string): string | null {
    const normalized = ResourceLibrary.normalizePath(path);
    return this.preloaded.get(normalized) ?? ResourceLibrary.provider?.readTextSync?.(normalized) ?? null;
  }

  /** Fetch `paths` so later synchronous reads find them; a file that cannot be read is skipped. */
  async preload(paths: Iterable<string>): Promise<void> {
    const provider = ResourceLibrary.provider;
    if (!provider)
      return;

    await Promise.all([...paths].map(async (path) => {
      const normalized = ResourceLibrary.normalizePath(path);
      try {
        this.preloaded.set(normalized, await provider.readText(normalized));
      } catch {
        // Missing content reads as missing, as it would on a synchronous provider.
      }
    }));
  }

  /** Content is read-only. */
  writeText(path: string): void {
    throw new Error(`Mounted content is read-only: ${path}`);
  }

  /** Whether the asset exists: readable as text, or listed in the build's manifest (images, sounds, models). */
  exists(path: string): boolean {
    return this.readText(path) !== null || ResourceLibrary.manifest.includes(ResourceLibrary.normalizePath(path));
  }

  /** Content is read-only. */
  delete(path: string): void {
    throw new Error(`Mounted content is read-only: ${path}`);
  }

  /**
   * The build's manifest, which the browser loads at boot and a published server ships, joined with the provider's
   * listing when it has one (the server's folder provider), so the engine's `FileSystem.Mounted.FindFile` sees the same
   * files on both sides: a published server's folder holds no images or sounds, but its manifest lists them.
   */
  list(folder: string, recursive: boolean): string[] {
    const normalized = ResourceLibrary.normalizePath(folder);
    const listed = ResourceLibrary.provider?.listSync?.(normalized, recursive);
    const prefix = normalized === "" ? "" : `${normalized.replace(/\/+$/, "")}/`;
    const names: string[] = listed ? [...listed] : [];
    const seen = listed ? new Set(listed) : null;
    for (const path of ResourceLibrary.manifest) {
      if (!path.startsWith(prefix))
        continue;
      const name = path.slice(prefix.length);
      if ((recursive || !name.includes("/")) && !seen?.has(name))
        names.push(name);
    }
    return names;
  }
}

/** The store behind {@link FileSystem.mounted}. */
const mountedStore = new MountedFileStore();

/**
 * Engine `FileSystem`: `data` is the game's writable store (the dedicated server's data folder, `$VAST_DATA`, default
 * `./data`; in the browser an IndexedDB database per project once {@link FileSystem.preloadData} ran, else memory),
 * `mounted` the project's read-only content.
 */
export const FileSystem = {
  /** The game's own saves (engine `FileSystem.Data`). */
  data: new BaseFileSystem(new MemoryFileStore()),
  /** The project's content (engine `FileSystem.Mounted`). */
  mounted: new BaseFileSystem(mountedStore),

  /**
   * Fetch content files for synchronous `mounted` reads on providers that only read asynchronously (the browser).
   * The client runtime preloads the project's data files at boot, as the engine has them mounted from the start.
   */
  preloadMounted(paths: Iterable<string>): Promise<void> {
    return mountedStore.preload(paths);
  },

  /**
   * Keep `data` between sessions in the browser, as the engine keeps `FileSystem.Data` on the player's machine: loads the
   * IndexedDB database `name` (one per project, `vast.data.<org.ident>`) so reads stay synchronous, and writes through
   * to it from then on. Files written to the memory store before it loaded are carried over. Without IndexedDB (or
   * when it cannot be opened) `data` stays in memory. Pass `factory` to use another IndexedDB (tests).
   */
  async preloadData(name: string, factory?: IdbFactoryLike): Promise<void> {
    const { IndexedDbFileStore } = await import("./indexed-db-file-store.ts");
    const store = await IndexedDbFileStore.open(name, factory);
    if (!store)
      return;

    const previous = FileSystem.data.backing;
    if (previous instanceof MemoryFileStore && !(previous instanceof IndexedDbFileStore)) {
      for (const path of previous.list("", true))
        store.writeText(path, previous.readText(path)!);
    }

    FileSystem.data.setStore(store);
  },
};
