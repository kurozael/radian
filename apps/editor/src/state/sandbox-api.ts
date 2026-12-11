import { signal } from "@preact/signals";
import type { AssetEntry, BuildJob, BuildTargetList, CodeTree, CreatedScript, ProjectInfo, ServerStatus } from "./api-client.ts";

/** True when the editor was built as the public static web sandbox (`VITE_EDITOR_WEB=1`). */
export const IS_WEB_SANDBOX = import.meta.env.VITE_EDITOR_WEB === "1";

/** Base URL with trailing slash (e.g. `/` locally or `/editor/` when hosted under subpath). */
export const EDITOR_BASE_URL = (import.meta.env.BASE_URL || "/").replace(/\/?$/, "/");

/** Active storage backend in web sandbox mode. */
export const sandboxSource = signal<"demo" | "local-folder">("demo");

/** Name of the mounted local folder when using File System Access API, else null. */
export const sandboxFolderName = signal<string | null>(null);

/** True when the browser supports the File System Access API (`showDirectoryPicker`). */
export function supportsLocalFolderPicker(): boolean {
  return typeof window !== "undefined" && typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === "function";
}

interface FsDirHandle {
  readonly kind: "directory";
  readonly name: string;
  entries(): AsyncIterableIterator<[string, FsHandle]>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FsDirHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FsFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
}

interface FsFileHandle {
  readonly kind: "file";
  readonly name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<{ write(data: string | Blob | ArrayBuffer): Promise<void>; close(): Promise<void> }>;
}

type FsHandle = FsDirHandle | FsFileHandle;

const DB_NAME = "radian-web-editor-sandbox-v1";
const STORE_NAME = "overlay";
const HIDDEN_DIRS = new Set([".git", "node_modules", ".import-cache", "dist", "dist-web", "builds"]);

interface OverlayRecord {
  path: string;
  kind: "file" | "dir" | "deleted";
  text?: string;
  mtime: number;
}

const memoryOverlay = new Map<string, OverlayRecord>();
let overlayLoaded = false;
let baseProject: ProjectInfo | null = null;
let baseTree: AssetEntry[] | null = null;
let localRootHandle: FsDirHandle | null = null;
let localAssetsHandle: FsDirHandle | null = null;
const blobUrlCache = new Map<string, string>();
const changeListeners = new Set<(paths: string[]) => void>();

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
}

function notifyChanged(paths: string[]): void {
  for (const listener of changeListeners)
    listener(paths);
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined")
    return Promise.resolve(null);

  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME))
          db.createObjectStore(STORE_NAME, { keyPath: "path" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function ensureOverlayLoaded(): Promise<void> {
  if (overlayLoaded)
    return;
  overlayLoaded = true;

  const db = await openDb();
  if (!db)
    return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = (req.result as OverlayRecord[] | undefined) ?? [];
        for (const row of rows)
          memoryOverlay.set(row.path, row);
        resolve();
      };
      req.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function persistOverlayRecord(record: OverlayRecord): Promise<void> {
  memoryOverlay.set(record.path, record);
  const db = await openDb();
  if (!db)
    return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function clearOverlay(): Promise<void> {
  memoryOverlay.clear();
  const db = await openDb();
  if (!db)
    return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function loadBaseMetadata(): Promise<{ project: ProjectInfo; tree: AssetEntry[] }> {
  if (!baseProject) {
    const res = await fetch(`${EDITOR_BASE_URL}sandbox/project.json`, { cache: "no-store" });
    if (res.ok) {
      baseProject = (await res.json()) as ProjectInfo;
    } else {
      baseProject = {
        title: "Radian Sandbox",
        ident: "sandbox",
        org: "radian",
        file: "examples/sandbox/radian-demo.project.json",
        directory: "examples/sandbox",
        assets: "examples/sandbox/assets",
        code: { shared: "code/src/index.ts", client: "code/src/client/index.ts", server: null },
        startupScene: "scenes/showcase.scene",
        hasAssets: true,
      };
    }
  }

  if (!baseTree) {
    const res = await fetch(`${EDITOR_BASE_URL}sandbox/tree.json`, { cache: "no-store" });
    baseTree = res.ok ? ((await res.json()) as AssetEntry[]) : [];
  }

  return { project: baseProject, tree: baseTree };
}

/** Merge static base tree with visitor IndexedDB overlay records. */
function buildMergedDemoTree(staticTree: AssetEntry[]): AssetEntry[] {
  const dirs = new Set<string>();
  const files = new Map<string, { size: number; mtime: number }>();

  const walk = (entries: AssetEntry[]) => {
    for (const entry of entries) {
      const p = normalizePath(entry.path);
      if (entry.type === "dir") {
        dirs.add(p);
        if (entry.children)
          walk(entry.children);
      } else {
        files.set(p, { size: entry.size ?? 0, mtime: entry.mtime ?? 0 });
      }
    }
  };
  walk(staticTree);

  for (const [path, rec] of memoryOverlay) {
    if (rec.kind === "deleted") {
      files.delete(path);
      dirs.delete(path);
      const prefix = `${path}/`;
      for (const f of [...files.keys()])
        if (f.startsWith(prefix)) files.delete(f);
      for (const d of [...dirs])
        if (d.startsWith(prefix)) dirs.delete(d);
    } else if (rec.kind === "dir") {
      dirs.add(path);
    } else if (rec.kind === "file") {
      files.set(path, { size: rec.text?.length ?? 0, mtime: rec.mtime });
      // Ensure parent folders exist
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++)
        dirs.add(parts.slice(0, i).join("/"));
    }
  }

  return buildTreeFromSets(dirs, files);
}

function buildTreeFromSets(dirs: Set<string>, files: Map<string, { size: number; mtime: number }>): AssetEntry[] {
  const rootChildren: AssetEntry[] = [];
  const dirMap = new Map<string, AssetEntry>();

  const ensureDir = (dirPath: string): AssetEntry => {
    const existing = dirMap.get(dirPath);
    if (existing)
      return existing;

    const slash = dirPath.lastIndexOf("/");
    const name = slash >= 0 ? dirPath.slice(slash + 1) : dirPath;
    const node: AssetEntry = { path: dirPath, name, type: "dir", children: [] };
    dirMap.set(dirPath, node);

    if (slash >= 0) {
      const parent = ensureDir(dirPath.slice(0, slash));
      parent.children!.push(node);
    } else {
      rootChildren.push(node);
    }
    return node;
  };

  for (const d of [...dirs].sort())
    ensureDir(d);

  for (const [filePath, meta] of files) {
    const slash = filePath.lastIndexOf("/");
    const name = slash >= 0 ? filePath.slice(slash + 1) : filePath;
    const node: AssetEntry = { path: filePath, name, type: "file", size: meta.size, mtime: meta.mtime };
    if (slash >= 0) {
      const parent = ensureDir(filePath.slice(0, slash));
      parent.children!.push(node);
    } else {
      rootChildren.push(node);
    }
  }

  const sortEntries = (list: AssetEntry[]) => {
    list.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    for (const item of list)
      if (item.children) sortEntries(item.children);
  };
  sortEntries(rootChildren);
  return rootChildren;
}

// ============================================================================
// File System Access API Helpers (Local Folder Mount)
// ============================================================================

async function resolveDir(root: FsDirHandle, relDir: string, create = false): Promise<FsDirHandle> {
  const clean = normalizePath(relDir);
  if (!clean)
    return root;

  let cur = root;
  for (const part of clean.split("/"))
    cur = await cur.getDirectoryHandle(part, { create });
  return cur;
}

async function resolveFileHandle(root: FsDirHandle, relPath: string, create = false): Promise<FsFileHandle> {
  const clean = normalizePath(relPath);
  const slash = clean.lastIndexOf("/");
  const dir = slash >= 0 ? await resolveDir(root, clean.slice(0, slash), create) : root;
  const name = slash >= 0 ? clean.slice(slash + 1) : clean;
  return dir.getFileHandle(name, { create });
}

async function scanLocalTree(dir: FsDirHandle, prefix = ""): Promise<AssetEntry[]> {
  const entries: AssetEntry[] = [];
  for await (const [name, handle] of dir.entries()) {
    if (HIDDEN_DIRS.has(name) || name.startsWith("."))
      continue;

    const path = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === "directory") {
      entries.push({ path, name, type: "dir", children: await scanLocalTree(handle, path) });
    } else {
      const file = await handle.getFile();
      entries.push({ path, name, type: "file", size: file.size, mtime: file.lastModified });
    }
  }
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
  return entries;
}

function revokeBlobUrls(): void {
  for (const url of blobUrlCache.values())
    URL.revokeObjectURL(url);
  blobUrlCache.clear();
}

/** Prompt the visitor to pick a local project or assets folder using the browser's File System Access API. */
export async function openLocalFolderWorkspace(): Promise<boolean> {
  if (!supportsLocalFolderPicker())
    throw new Error("Your browser does not support the File System Access API (use Chrome or Edge).");

  const picker = (window as unknown as { showDirectoryPicker: (opts?: { mode?: "read" | "readwrite" }) => Promise<FsDirHandle> }).showDirectoryPicker;
  const root = await picker({ mode: "readwrite" });

  // If the folder contains an `assets/` subfolder, mount that as the assets root; otherwise mount the folder itself.
  let assetsDir: FsDirHandle = root;
  try {
    assetsDir = await root.getDirectoryHandle("assets");
  } catch {
    assetsDir = root;
  }

  revokeBlobUrls();
  localRootHandle = root;
  localAssetsHandle = assetsDir;
  sandboxSource.value = "local-folder";
  sandboxFolderName.value = root.name;
  notifyChanged([]);
  return true;
}

/** Disconnect the local folder and switch back to the bundled Radian Sandbox demo. */
export function closeLocalFolderWorkspace(): void {
  revokeBlobUrls();
  localRootHandle = null;
  localAssetsHandle = null;
  sandboxSource.value = "demo";
  sandboxFolderName.value = null;
  notifyChanged([]);
}

/** Clear visitor edits in IndexedDB and restore the clean bundled demo workspace. */
export async function resetDemoWorkspace(): Promise<void> {
  await clearOverlay();
  if (sandboxSource.value === "local-folder")
    closeLocalFolderWorkspace();
  else
    notifyChanged([]);
}

// ============================================================================
// ResourceLibrary Asset Provider Helpers for Web Sandbox Mode
// ============================================================================

export async function sandboxReadText(rawPath: string): Promise<string> {
  const path = normalizePath(rawPath);
  if (localAssetsHandle) {
    const fh = await resolveFileHandle(localAssetsHandle, path, false);
    const file = await fh.getFile();
    return file.text();
  }

  await ensureOverlayLoaded();
  const rec = memoryOverlay.get(path);
  if (rec?.kind === "deleted")
    throw new Error(`404 ${path}`);
  if (rec?.kind === "file" && rec.text !== undefined)
    return rec.text;

  const res = await fetch(`${EDITOR_BASE_URL}assets/${path}`, { cache: "no-store" });
  if (!res.ok)
    throw new Error(`${res.status} ${path}`);
  return res.text();
}

export async function sandboxReadBinary(rawPath: string): Promise<ArrayBuffer> {
  const path = normalizePath(rawPath);
  if (localAssetsHandle) {
    const fh = await resolveFileHandle(localAssetsHandle, path, false);
    const file = await fh.getFile();
    return file.arrayBuffer();
  }

  await ensureOverlayLoaded();
  const rec = memoryOverlay.get(path);
  if (rec?.kind === "deleted")
    throw new Error(`404 ${path}`);
  if (rec?.kind === "file" && rec.text !== undefined)
    return new TextEncoder().encode(rec.text).buffer;

  const res = await fetch(`${EDITOR_BASE_URL}assets/${path}`, { cache: "no-store" });
  if (!res.ok)
    throw new Error(`${res.status} ${path}`);
  return res.arrayBuffer();
}

export function sandboxAssetUrl(rawPath: string): string {
  const path = normalizePath(rawPath);
  const cached = blobUrlCache.get(path);
  if (cached)
    return cached;

  return `${EDITOR_BASE_URL}assets/${path}`;
}

// ============================================================================
// Virtual EditorApi Implementation for Web Sandbox Mode
// ============================================================================

function findFirstScene(entries: AssetEntry[]): string | null {
  for (const e of entries) {
    if (e.type === "file" && e.path.endsWith(".scene"))
      return e.path;
    if (e.type === "dir" && e.children) {
      const found = findFirstScene(e.children);
      if (found)
        return found;
    }
  }
  return null;
}

export const SandboxEditorApi = {
  async project(): Promise<ProjectInfo> {
    if (localRootHandle && localAssetsHandle) {
      const tree = await scanLocalTree(localAssetsHandle);
      return {
        title: localRootHandle.name,
        ident: localRootHandle.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-"),
        org: "local",
        file: `${localRootHandle.name}/project.json`,
        directory: localRootHandle.name,
        assets: localAssetsHandle === localRootHandle ? localRootHandle.name : `${localRootHandle.name}/assets`,
        code: { shared: null, client: null, server: null },
        startupScene: findFirstScene(tree),
        hasAssets: tree.length > 0,
      };
    }

    const { project } = await loadBaseMetadata();
    return project;
  },

  async tree(): Promise<AssetEntry[]> {
    if (localAssetsHandle)
      return scanLocalTree(localAssetsHandle);

    await ensureOverlayLoaded();
    const { tree } = await loadBaseMetadata();
    return buildMergedDemoTree(tree);
  },

  readText: sandboxReadText,

  async writeText(rawPath: string, text: string): Promise<{ ok: true }> {
    const path = normalizePath(rawPath);
    if (localAssetsHandle) {
      const fh = await resolveFileHandle(localAssetsHandle, path, true);
      const writable = await fh.createWritable();
      await writable.write(text);
      await writable.close();
      notifyChanged([path]);
      return { ok: true };
    }

    await ensureOverlayLoaded();
    await persistOverlayRecord({ path, kind: "file", text, mtime: Date.now() });
    notifyChanged([path]);
    return { ok: true };
  },

  async remove(rawPath: string): Promise<{ ok: true }> {
    const path = normalizePath(rawPath);
    if (localAssetsHandle) {
      const slash = path.lastIndexOf("/");
      const parent = slash >= 0 ? await resolveDir(localAssetsHandle, path.slice(0, slash), false) : localAssetsHandle;
      const name = slash >= 0 ? path.slice(slash + 1) : path;
      await parent.removeEntry(name, { recursive: true });
      notifyChanged([path]);
      return { ok: true };
    }

    await ensureOverlayLoaded();
    await persistOverlayRecord({ path, kind: "deleted", mtime: Date.now() });
    notifyChanged([path]);
    return { ok: true };
  },

  async rename(rawFrom: string, rawTo: string): Promise<{ ok: true }> {
    const from = normalizePath(rawFrom);
    const to = normalizePath(rawTo);
    const text = await sandboxReadText(from);
    await SandboxEditorApi.writeText(to, text);
    await SandboxEditorApi.remove(from);
    notifyChanged([from, to]);
    return { ok: true };
  },

  async mkdir(rawPath: string): Promise<{ ok: true }> {
    const path = normalizePath(rawPath);
    if (localAssetsHandle) {
      await resolveDir(localAssetsHandle, path, true);
      notifyChanged([path]);
      return { ok: true };
    }

    await ensureOverlayLoaded();
    await persistOverlayRecord({ path, kind: "dir", mtime: Date.now() });
    notifyChanged([path]);
    return { ok: true };
  },

  async startBuild(): Promise<BuildJob> {
    throw new Error("Publishing is available in the local CLI editor (npx create-radian@latest).");
  },

  async buildTargets(): Promise<BuildTargetList> {
    return { targets: [], defaultTarget: "" };
  },

  async build(): Promise<BuildJob> {
    throw new Error("Publishing is available in the local CLI editor.");
  },

  async serverStatus(): Promise<ServerStatus> {
    return { running: false, startedAt: null, log: [] };
  },

  async serverStart(): Promise<ServerStatus> {
    throw new Error("Dedicated server hosting is available in the local CLI editor.");
  },

  async serverStop(): Promise<ServerStatus> {
    return { running: false, startedAt: null, log: [] };
  },

  async code(): Promise<CodeTree> {
    return { root: null, absolute: null, entries: [] };
  },

  async createScript(): Promise<CreatedScript> {
    throw new Error("Creating new TypeScript scripts requires the local dev server (npm run dev:editor).");
  },

  onChanged(listener: (paths: string[]) => void): () => void {
    changeListeners.add(listener);
    return () => changeListeners.delete(listener);
  },
};
