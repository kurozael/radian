import type { FsDirHandle, FsFileHandle, FsHandle } from "./sandbox-api.ts";

const IDB_FS_DB = "radian-browser-fs-v1";
const FILES_STORE = "files";
const DIRS_STORE = "dirs";
const IGNORED_SEGMENTS = new Set([".git", "node_modules", ".import-cache", "dist", "dist-web", "builds", ".vite", "target"]);

interface StoredFileRow {
  key: string;
  projectId: string;
  path: string;
  data: ArrayBuffer;
  type: string;
  lastModified: number;
}

interface StoredDirRow {
  key: string;
  projectId: string;
  path: string;
}

function openFsDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_FS_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(FILES_STORE)) {
        const s = db.createObjectStore(FILES_STORE, { keyPath: "key" });
        s.createIndex("by_project", "projectId", { unique: false });
      }
      if (!db.objectStoreNames.contains(DIRS_STORE)) {
        const s = db.createObjectStore(DIRS_STORE, { keyPath: "key" });
        s.createIndex("by_project", "projectId", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB filesystem"));
  });
}

function fileKey(projectId: string, relPath: string): string {
  return `${projectId}::${relPath}`;
}

function joinRel(prefix: string, name: string): string {
  return prefix ? `${prefix}/${name}` : name;
}

async function getAllForProject<T>(storeName: string, projectId: string): Promise<T[]> {
  const db = await openFsDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).index("by_project").getAll(projectId);
    req.onsuccess = () => resolve((req.result as T[]) ?? []);
    req.onerror = () => reject(req.error ?? new Error(`Failed reading ${storeName}`));
  });
}

async function getFileRow(projectId: string, relPath: string): Promise<StoredFileRow | undefined> {
  const db = await openFsDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FILES_STORE, "readonly");
    const req = tx.objectStore(FILES_STORE).get(fileKey(projectId, relPath));
    req.onsuccess = () => resolve(req.result as StoredFileRow | undefined);
    req.onerror = () => reject(req.error ?? new Error(`Failed reading ${relPath}`));
  });
}

async function putFileRow(row: StoredFileRow): Promise<void> {
  const db = await openFsDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(FILES_STORE, "readwrite");
    tx.objectStore(FILES_STORE).put(row);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error(`Failed writing ${row.path}`));
  });
}

async function putDirRow(projectId: string, relPath: string): Promise<void> {
  if (!relPath)
    return;
  const db = await openFsDb();
  const parts = relPath.split("/").filter(Boolean);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(DIRS_STORE, "readwrite");
    const store = tx.objectStore(DIRS_STORE);
    let cur = "";
    for (const part of parts) {
      cur = joinRel(cur, part);
      const row: StoredDirRow = { key: fileKey(projectId, cur), projectId, path: cur };
      store.put(row);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error(`Failed creating dir ${relPath}`));
  });
}

/** Delete every stored file and directory belonging to a browser-persisted project. */
export async function deleteIdbProject(projectId: string): Promise<void> {
  const [files, dirs] = await Promise.all([
    getAllForProject<StoredFileRow>(FILES_STORE, projectId),
    getAllForProject<StoredDirRow>(DIRS_STORE, projectId),
  ]);
  const db = await openFsDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([FILES_STORE, DIRS_STORE], "readwrite");
    const fs = tx.objectStore(FILES_STORE);
    const ds = tx.objectStore(DIRS_STORE);
    for (const f of files) fs.delete(f.key);
    for (const d of dirs) ds.delete(d.key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Failed deleting browser project"));
  });
}

class IdbFsFileHandle implements FsFileHandle {
  readonly kind = "file" as const;
  readonly name: string;
  private readonly projectId: string;
  private readonly relPath: string;

  constructor(projectId: string, relPath: string, name: string) {
    this.projectId = projectId;
    this.relPath = relPath;
    this.name = name;
  }

  async getFile(): Promise<File> {
    const row = await getFileRow(this.projectId, this.relPath);
    if (!row)
      throw new DOMException(`File not found: ${this.relPath}`, "NotFoundError");
    return new File([row.data], this.name, { type: row.type || "application/octet-stream", lastModified: row.lastModified });
  }

  async createWritable(): Promise<{ write(data: string | Blob | ArrayBuffer): Promise<void>; close(): Promise<void> }> {
    const chunks: Uint8Array[] = [];
    let mime = "application/octet-stream";

    return {
      async write(data: string | Blob | ArrayBuffer): Promise<void> {
        if (typeof data === "string") {
          chunks.push(new TextEncoder().encode(data));
          mime = "text/plain; charset=utf-8";
        } else if (data instanceof Blob) {
          chunks.push(new Uint8Array(await data.arrayBuffer()));
          if (data.type) mime = data.type;
        } else {
          chunks.push(new Uint8Array(data));
        }
      },
      close: async (): Promise<void> => {
        const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const parentDir = this.relPath.includes("/") ? this.relPath.slice(0, this.relPath.lastIndexOf("/")) : "";
        if (parentDir)
          await putDirRow(this.projectId, parentDir);
        await putFileRow({
          key: fileKey(this.projectId, this.relPath),
          projectId: this.projectId,
          path: this.relPath,
          data: merged.buffer,
          type: mime,
          lastModified: Date.now(),
        });
      },
    };
  }
}

/**
 * IndexedDB-backed implementation of {@link FsDirHandle}, giving Firefox, Safari, and any other browser
 * full persistent local project editing with the exact same interface as the File System Access API.
 */
export class IdbFsDirHandle implements FsDirHandle {
  readonly kind = "directory" as const;
  readonly name: string;
  readonly projectId: string;
  private readonly relPrefix: string;

  constructor(projectId: string, name: string, relPrefix = "") {
    this.projectId = projectId;
    this.name = name;
    this.relPrefix = relPrefix;
  }

  async *entries(): AsyncIterableIterator<[string, FsHandle]> {
    const [files, dirs] = await Promise.all([
      getAllForProject<StoredFileRow>(FILES_STORE, this.projectId),
      getAllForProject<StoredDirRow>(DIRS_STORE, this.projectId),
    ]);

    const prefix = this.relPrefix ? `${this.relPrefix}/` : "";
    const childDirs = new Set<string>();
    const childFiles = new Map<string, string>();

    for (const d of dirs) {
      if (!d.path.startsWith(prefix)) continue;
      const rest = d.path.slice(prefix.length);
      if (!rest) continue;
      const seg = rest.split("/")[0];
      if (seg) childDirs.add(seg);
    }

    for (const f of files) {
      if (!f.path.startsWith(prefix)) continue;
      const rest = f.path.slice(prefix.length);
      if (!rest) continue;
      const slash = rest.indexOf("/");
      if (slash === -1)
        childFiles.set(rest, f.path);
      else
        childDirs.add(rest.slice(0, slash));
    }

    for (const dirName of [...childDirs].sort()) {
      yield [dirName, new IdbFsDirHandle(this.projectId, dirName, joinRel(this.relPrefix, dirName))];
    }
    for (const [fileName, fullRel] of [...childFiles.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      yield [fileName, new IdbFsFileHandle(this.projectId, fullRel, fileName)];
    }
  }

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FsDirHandle> {
    const nextRel = joinRel(this.relPrefix, name);
    if (options?.create) {
      await putDirRow(this.projectId, nextRel);
      return new IdbFsDirHandle(this.projectId, name, nextRel);
    }

    const [files, dirs] = await Promise.all([
      getAllForProject<StoredFileRow>(FILES_STORE, this.projectId),
      getAllForProject<StoredDirRow>(DIRS_STORE, this.projectId),
    ]);
    const dirPrefix = `${nextRel}/`;
    const exists = dirs.some((d) => d.path === nextRel || d.path.startsWith(dirPrefix)) || files.some((f) => f.path.startsWith(dirPrefix));
    if (!exists)
      throw new DOMException(`Directory not found: ${nextRel}`, "NotFoundError");

    return new IdbFsDirHandle(this.projectId, name, nextRel);
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FsFileHandle> {
    const nextRel = joinRel(this.relPrefix, name);
    const existing = await getFileRow(this.projectId, nextRel);
    if (!existing) {
      if (!options?.create)
        throw new DOMException(`File not found: ${nextRel}`, "NotFoundError");
      if (this.relPrefix)
        await putDirRow(this.projectId, this.relPrefix);
      await putFileRow({
        key: fileKey(this.projectId, nextRel),
        projectId: this.projectId,
        path: nextRel,
        data: new ArrayBuffer(0),
        type: "application/octet-stream",
        lastModified: Date.now(),
      });
    }
    return new IdbFsFileHandle(this.projectId, nextRel, name);
  }

  async removeEntry(name: string, options?: { recursive?: boolean }): Promise<void> {
    const target = joinRel(this.relPrefix, name);
    const prefix = `${target}/`;
    const [files, dirs] = await Promise.all([
      getAllForProject<StoredFileRow>(FILES_STORE, this.projectId),
      getAllForProject<StoredDirRow>(DIRS_STORE, this.projectId),
    ]);

    const matchingFiles = files.filter((f) => f.path === target || (options?.recursive && f.path.startsWith(prefix)));
    const matchingDirs = dirs.filter((d) => d.path === target || (options?.recursive && d.path.startsWith(prefix)));
    if (matchingFiles.length === 0 && matchingDirs.length === 0)
      throw new DOMException(`Not found: ${target}`, "NotFoundError");

    const db = await openFsDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([FILES_STORE, DIRS_STORE], "readwrite");
      const fs = tx.objectStore(FILES_STORE);
      const ds = tx.objectStore(DIRS_STORE);
      for (const f of matchingFiles) fs.delete(f.key);
      for (const d of matchingDirs) ds.delete(d.key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error(`Failed removing ${target}`));
    });
  }
}

/** Pick a local folder via `<input type="file" webkitdirectory>` (supported in Firefox, Safari, Chrome, Edge). */
export function pickFolderViaFileInput(): Promise<{ folderName: string; files: Array<{ relPath: string; file: File }> } | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.setAttribute("webkitdirectory", "");
    input.setAttribute("directory", "");
    input.style.position = "fixed";
    input.style.left = "-9999px";
    document.body.appendChild(input);

    let settled = false;
    const finish = (result: { folderName: string; files: Array<{ relPath: string; file: File }> } | null) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(result);
    };

    input.addEventListener("change", () => {
      const list = Array.from(input.files ?? []);
      if (list.length === 0) {
        finish(null);
        return;
      }

      const firstRel = (list[0] as File & { webkitRelativePath?: string }).webkitRelativePath || list[0].name;
      const folderName = firstRel.includes("/") ? firstRel.split("/")[0] : "local-project";
      const files: Array<{ relPath: string; file: File }> = [];

      for (const file of list) {
        const raw = ((file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name).replace(/\\/g, "/");
        const rel = raw.startsWith(`${folderName}/`) ? raw.slice(folderName.length + 1) : raw;
        const segments = rel.split("/").filter(Boolean);
        if (segments.length === 0 || segments.some((s) => IGNORED_SEGMENTS.has(s)))
          continue;
        files.push({ relPath: segments.join("/"), file });
      }

      finish({ folderName, files });
    });

    input.addEventListener("cancel", () => finish(null));
    input.click();
  });
}

// ============================================================================
// Zero-dependency ZIP Archive Export (Store + IEEE CRC32)
// ============================================================================

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++)
      c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++)
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function collectFilesForZip(dir: FsDirHandle, prefix: string, out: Array<{ path: string; bytes: Uint8Array }>): Promise<void> {
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === "directory") {
      if (IGNORED_SEGMENTS.has(name)) continue;
      await collectFilesForZip(handle, joinRel(prefix, name), out);
    } else {
      const file = await handle.getFile();
      out.push({ path: joinRel(prefix, name), bytes: new Uint8Array(await file.arrayBuffer()) });
    }
  }
}

/** Package an entire {@link FsDirHandle} project into a standard `.zip` file and download it to disk. */
export async function exportDirectoryAsZip(root: FsDirHandle, zipFileName: string): Promise<number> {
  const entries: Array<{ path: string; bytes: Uint8Array }> = [];
  await collectFilesForZip(root, "", entries);
  entries.sort((a, b) => a.path.localeCompare(b.path));

  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.path);
    const data = entry.bytes;
    const crc = crc32(data);
    const size = data.byteLength;

    const local = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 flag
    lv.setUint16(8, 0, true); // Store
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    local.set(nameBytes, 30);

    localParts.push(local, data);

    const central = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.byteLength + size;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const blob = new Blob([...localParts, ...centralParts, eocd] as BlobPart[], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = zipFileName.endsWith(".zip") ? zipFileName : `${zipFileName}.zip`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return entries.length;
}
