// Node-only helpers (dedicated server, editor backend, tools). Never import from browser code.
import { readFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { AssetProvider } from "./resources/resource-library.ts";
import type { CookieItem, CookieStore } from "./core/cookies.ts";
import type { FileStore } from "./core/file-system.ts";
import type { RecordStore } from "./core/record-store.ts";
import { SqliteRecordStore } from "./sqlite-record-store.ts";

export { RECORD_SCHEMA_VERSION, SqliteRecordStore, type SqliteRecordStoreOptions, loadSqlite } from "./sqlite-record-store.ts";

/** The files in `folder` (names, or with `recursive` paths relative to it, forward-slashed); empty when missing. */
function listFolder(folder: string, recursive: boolean): string[] {
  if (!existsSync(folder) || !statSync(folder).isDirectory())
    return [];

  if (!recursive)
    return readdirSync(folder, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);

  return (readdirSync(folder, { recursive: true, withFileTypes: true }) as Array<{ isFile(): boolean; name: string; parentPath: string }>)
    .filter((e) => e.isFile())
    .map((e) => relative(folder, join(e.parentPath, e.name)).split("\\").join("/"));
}

/**
 * A {@link FileStore} over a folder on disk: the dedicated server's `FileSystem.data` (its data folder, `$VAST_DATA`).
 * Writes go through a temporary file and a rename, so a crash mid-save never leaves half a file behind.
 */
export class NodeFileStore implements FileStore {
  /** @param root The folder (created on the first write). */
  constructor(readonly root: string) {}

  /** The absolute path of a store path. */
  private full(path: string): string {
    return join(this.root, path);
  }

  /** The file's text, or null. */
  readText(path: string): string | null {
    const file = this.full(path);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  }

  /** Create or replace a file atomically. */
  writeText(path: string, text: string): void {
    const file = this.full(path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, text);
    renameSync(`${file}.tmp`, file);
  }

  /** Whether a file exists. */
  exists(path: string): boolean {
    const file = this.full(path);
    return existsSync(file) && statSync(file).isFile();
  }

  /** Whether a folder exists. */
  directoryExists(path: string): boolean {
    const folder = this.full(path);
    return existsSync(folder) && statSync(folder).isDirectory();
  }

  /** Delete a file. */
  delete(path: string): void {
    rmSync(this.full(path), { force: true });
  }

  /** Files in a folder. */
  list(folder: string, recursive: boolean): string[] {
    return listFolder(this.full(folder), recursive);
  }

  /** The record database `name` in the folder: a SQLite file ({@link SqliteRecordStore}). */
  openRecords(name: string): RecordStore {
    return new SqliteRecordStore(this.full(name), { name });
  }
}

/**
 * Keeps each cookie container in a JSON file in a folder (`<name>.json`), written whole on every change through a
 * temporary file, so a crash never leaves half a file. The dedicated server's `Game.cookies` store.
 */
export class FileCookieStore implements CookieStore {
  /** The folder holding the files (created on the first save). */
  constructor(readonly folder: string) {}

  /** The file of a container (names are made file-safe). */
  private file(name: string): string {
    return join(this.folder, `${name.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`);
  }

  load(name: string): Record<string, CookieItem> | null {
    const file = this.file(name);
    if (!existsSync(file))
      return null;

    try {
      return JSON.parse(readFileSync(file, "utf8")) as Record<string, CookieItem>;
    } catch {
      return null;
    }
  }

  save(name: string, cookies: Record<string, CookieItem>): void {
    mkdirSync(this.folder, { recursive: true });
    const file = this.file(name);
    writeFileSync(`${file}.tmp`, JSON.stringify(cookies, null, 2));
    renameSync(`${file}.tmp`, file);
  }
}

/** Reads assets straight from a folder on disk, synchronously when asked - the server's provider. */
export class FileAssetProvider implements AssetProvider {
  constructor(readonly root: string) {}

  private resolve(path: string): string {
    return join(this.root, path);
  }

  async readText(path: string): Promise<string> {
    return readFile(this.resolve(path), "utf8");
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const buffer = await readFile(this.resolve(path));
    return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
  }

  readTextSync(path: string): string | null {
    const full = this.resolve(path);
    return existsSync(full) ? readFileSync(full, "utf8") : null;
  }

  readBinarySync(path: string): ArrayBuffer | null {
    const full = this.resolve(path);
    if (!existsSync(full))
      return null;

    const buffer = readFileSync(full);
    return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
  }

  /** The files in a content folder (for `FileSystem.mounted.findFile`). */
  listSync(folder: string, recursive: boolean): string[] {
    return listFolder(this.resolve(folder), recursive);
  }
}

export { parseGlb, computeNormals, computeTangents, computeBounds, type MeshData, type SubMesh, type GlbDecoders, type MeshoptDecoderLike } from "./render/glb.ts";
export { COMPILED_FOLDER, COMPILED_MANIFEST_PATH, COMPILED_MANIFEST_VERSION, parseCompiledManifest, type CompiledAssetManifest, type CompiledTextureEntry, type CompiledMeshEntry, type CompiledImageEntry, type CompiledTextureChannels } from "./resources/compiled-assets.ts";
