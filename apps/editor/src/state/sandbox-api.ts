import { signal } from "@preact/signals";
import type { AssetEntry, BuildJob, BuildTargetList, CodeTree, CreatedScript, ProjectInfo, ServerStatus } from "./api-client.ts";
import { deleteIdbProject, exportDirectoryAsZip, IdbFsDirHandle, pickFolderViaFileInput } from "./browser-fs.ts";

/** True when the editor was built as the hosted web application (`VITE_EDITOR_WEB=1`). */
export const IS_WEB_SANDBOX = import.meta.env.VITE_EDITOR_WEB === "1";

/** Base URL with trailing slash (e.g. `/` locally or `/editor/` when hosted under subpath). */
export const EDITOR_BASE_URL = (import.meta.env.BASE_URL || "/").replace(/\/?$/, "/");

/** One recently opened local folder or browser-persisted project stored in IndexedDB. */
export interface RecentProjectEntry {
  id: string;
  name: string;
  title: string;
  lastOpened: number;
  storageKind?: "local-folder" | "browser-storage";
}

/** True when a local project folder is currently mounted in the web editor. */
export const webProjectOpen = signal(false);

/** Folder name of the currently mounted local project, or null when on the Project Launcher. */
export const sandboxFolderName = signal<string | null>(null);

/** Recently opened local projects persisted in IndexedDB. */
export const recentLocalProjects = signal<RecentProjectEntry[]>([]);

/** Active workspace backing store in hosted web mode. */
export const sandboxSource = signal<"none" | "local-folder" | "browser-storage">("none");

/** True when the browser supports direct read/write disk access (`showDirectoryPicker`, e.g. Chrome/Edge). */
export function supportsDirectDiskAccess(): boolean {
  if (typeof window === "undefined")
    return false;
  if (new URLSearchParams(window.location.search).get("storage") === "browser")
    return false;
  return typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === "function";
}

/** True when the browser can open or create local projects (direct disk on Chrome/Edge, folder import + IndexedDB + ZIP export on Firefox/Safari). */
export function supportsLocalFolderPicker(): boolean {
  return typeof document !== "undefined";
}

interface FsPermissionDescriptor {
  mode?: "read" | "readwrite";
}

export interface FsDirHandle {
  readonly kind: "directory";
  readonly name: string;
  entries(): AsyncIterableIterator<[string, FsHandle]>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FsDirHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FsFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  queryPermission?(desc?: FsPermissionDescriptor): Promise<"granted" | "denied" | "prompt">;
  requestPermission?(desc?: FsPermissionDescriptor): Promise<"granted" | "denied" | "prompt">;
}

export interface FsFileHandle {
  readonly kind: "file";
  readonly name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<{ write(data: string | Blob | ArrayBuffer): Promise<void>; close(): Promise<void> }>;
}

export type FsHandle = FsDirHandle | FsFileHandle;

interface StoredRecentProject extends RecentProjectEntry {
  handle?: FsDirHandle;
  projectId?: string;
}

const DB_NAME = "radian-local-projects-v1";
const RECENTS_STORE = "recents";
const SECRETS_STORE = "secrets";
const HIDDEN_DIRS = new Set([".git", "node_modules", ".import-cache", "dist", "dist-web", "builds", ".vite", "target"]);

let localRootHandle: FsDirHandle | null = null;
let localAssetsHandle: FsDirHandle | null = null;
let localCodeHandle: FsDirHandle | null = null;
let localProjectFileName: string | null = null;
let localProjectJson: Record<string, unknown> | null = null;
let localAssetsRelDir = "assets";

const blobUrlCache = new Map<string, string>();
const changeListeners = new Set<(paths: string[]) => void>();
const codeListeners = new Set<() => void>();

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
}

function notifyChanged(paths: string[]): void {
  for (const listener of changeListeners)
    listener(paths);
}

function notifyCodeChanged(): void {
  for (const listener of codeListeners)
    listener();
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined")
    return Promise.resolve(null);

  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(RECENTS_STORE))
          db.createObjectStore(RECENTS_STORE, { keyPath: "id" });
        if (!db.objectStoreNames.contains(SECRETS_STORE))
          db.createObjectStore(SECRETS_STORE, { keyPath: "projectKey" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Load persisted recent local project handles from IndexedDB. */
export async function refreshRecentProjects(): Promise<RecentProjectEntry[]> {
  const db = await openDb();
  if (!db) {
    recentLocalProjects.value = [];
    return [];
  }

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(RECENTS_STORE, "readonly");
      const req = tx.objectStore(RECENTS_STORE).getAll();
      req.onsuccess = () => {
        const rows = ((req.result as StoredRecentProject[] | undefined) ?? [])
          .sort((a, b) => b.lastOpened - a.lastOpened)
          .slice(0, 10);
        const list = rows.map(({ id, name, title, lastOpened, storageKind }) => ({
          id,
          name,
          title,
          lastOpened,
          storageKind: storageKind ?? "local-folder",
        }));
        recentLocalProjects.value = list;
        resolve(list);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

async function saveRecentProject(handle: FsDirHandle, title: string): Promise<void> {
  const db = await openDb();
  if (!db)
    return;

  const isIdb = handle instanceof IdbFsDirHandle;
  const id = isIdb ? `idb:${handle.projectId}` : `dir:${handle.name}`;
  const entry: StoredRecentProject = isIdb
    ? { id, name: handle.name, title, lastOpened: Date.now(), storageKind: "browser-storage", projectId: handle.projectId }
    : { id, name: handle.name, title, lastOpened: Date.now(), storageKind: "local-folder", handle };

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(RECENTS_STORE, "readwrite");
      tx.objectStore(RECENTS_STORE).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });

  await refreshRecentProjects();
}

export async function removeRecentProject(id: string): Promise<void> {
  const db = await openDb();
  if (!db)
    return;

  if (id.startsWith("idb:")) {
    const projectId = id.slice(4);
    await deleteIdbProject(projectId).catch(() => {});
  }

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(RECENTS_STORE, "readwrite");
      tx.objectStore(RECENTS_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });

  await refreshRecentProjects();
}

/** Read browser-local per-user secrets for a project (stored only in IndexedDB, never written into project folder). */
export async function readLocalSecrets(projectKey: string): Promise<Record<string, Record<string, string>>> {
  const db = await openDb();
  if (!db)
    return {};

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(SECRETS_STORE, "readonly");
      const req = tx.objectStore(SECRETS_STORE).get(projectKey);
      req.onsuccess = () => {
        const row = req.result as { projectKey: string; groups?: Record<string, Record<string, string>> } | undefined;
        resolve(row?.groups ?? {});
      };
      req.onerror = () => resolve({});
    } catch {
      resolve({});
    }
  });
}

/** Save browser-local per-user secrets for a project into IndexedDB. */
export async function writeLocalSecrets(projectKey: string, groups: Record<string, Record<string, string>>): Promise<void> {
  const db = await openDb();
  if (!db)
    return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(SECRETS_STORE, "readwrite");
      tx.objectStore(SECRETS_STORE).put({ projectKey, groups });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

// ============================================================================
// File System Access API Helpers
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

async function ensurePermission(handle: FsDirHandle): Promise<void> {
  if (!handle.queryPermission || !handle.requestPermission)
    return;

  const perm = await handle.queryPermission({ mode: "readwrite" });
  if (perm === "granted")
    return;

  const granted = await handle.requestPermission({ mode: "readwrite" });
  if (granted !== "granted")
    throw new Error(`Read/write permission was not granted for '${handle.name}'.`);
}

async function mountDirectoryHandle(root: FsDirHandle): Promise<void> {
  await ensurePermission(root);

  // Discover *.project.json in root if present
  let projectFileName: string | null = null;
  let projectJson: Record<string, unknown> | null = null;
  for await (const [name, handle] of root.entries()) {
    if (handle.kind === "file" && name.endsWith(".project.json")) {
      projectFileName = name;
      try {
        const text = await (await handle.getFile()).text();
        projectJson = JSON.parse(text) as Record<string, unknown>;
      } catch {
        projectJson = null;
      }
      break;
    }
  }

  // Resolve assets folder (from project.json `Assets`, else `assets/` if present, else root itself)
  const declaredAssets = typeof projectJson?.Assets === "string" && projectJson.Assets.trim() ? normalizePath(projectJson.Assets) : null;
  let assetsDir: FsDirHandle = root;
  let assetsRel = "";
  if (declaredAssets) {
    assetsDir = await resolveDir(root, declaredAssets, true);
    assetsRel = declaredAssets;
  } else {
    try {
      assetsDir = await root.getDirectoryHandle("assets");
      assetsRel = "assets";
    } catch {
      assetsDir = root;
      assetsRel = "";
    }
  }

  // Optional `code/` folder
  let codeDir: FsDirHandle | null = null;
  try {
    codeDir = await root.getDirectoryHandle("code");
  } catch {
    codeDir = null;
  }

  revokeBlobUrls();
  localRootHandle = root;
  localAssetsHandle = assetsDir;
  localCodeHandle = codeDir;
  localProjectFileName = projectFileName;
  localProjectJson = projectJson;
  localAssetsRelDir = assetsRel;

  const title = typeof projectJson?.Title === "string" && projectJson.Title.trim() ? projectJson.Title.trim() : root.name;
  webProjectOpen.value = true;
  sandboxSource.value = root instanceof IdbFsDirHandle ? "browser-storage" : "local-folder";
  sandboxFolderName.value = root.name;

  await saveRecentProject(root, title);
  notifyChanged([]);
  notifyCodeChanged();
}

/** Prompt the user to pick an existing local project folder on disk (direct access in Chrome/Edge, folder import in Firefox/Safari). */
export async function openLocalFolderWorkspace(): Promise<boolean> {
  if (supportsDirectDiskAccess()) {
    const picker = (window as unknown as { showDirectoryPicker: (opts?: { mode?: "read" | "readwrite" }) => Promise<FsDirHandle> }).showDirectoryPicker;
    const root = await picker({ mode: "readwrite" });
    await mountDirectoryHandle(root);
    return true;
  }

  const picked = await pickFolderViaFileInput();
  if (!picked)
    return false;

  const projectId = picked.folderName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "local-project";
  await deleteIdbProject(projectId).catch(() => {});
  const root = new IdbFsDirHandle(projectId, picked.folderName);

  for (const item of picked.files) {
    const fh = await resolveFileHandle(root, item.relPath, true);
    const w = await fh.createWritable();
    await w.write(item.file);
    await w.close();
  }

  await mountDirectoryHandle(root);
  return true;
}

/** Reopen a previously used local project from IndexedDB recent handles or browser-persisted projects. */
export async function openRecentLocalProject(id: string): Promise<boolean> {
  const db = await openDb();
  if (!db)
    throw new Error("Recent projects are unavailable in this browser session.");

  const entry = await new Promise<StoredRecentProject | undefined>((resolve) => {
    try {
      const tx = db.transaction(RECENTS_STORE, "readonly");
      const req = tx.objectStore(RECENTS_STORE).get(id);
      req.onsuccess = () => resolve(req.result as StoredRecentProject | undefined);
      req.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });

  if (!entry) {
    await removeRecentProject(id);
    throw new Error("That recent project entry is no longer available.");
  }

  if (entry.storageKind === "browser-storage" && entry.projectId) {
    await mountDirectoryHandle(new IdbFsDirHandle(entry.projectId, entry.name));
    return true;
  }

  if (!entry.handle) {
    await removeRecentProject(id);
    throw new Error("That recent project entry is no longer available.");
  }

  await mountDirectoryHandle(entry.handle);
  return true;
}

/** Starter scene written when scaffolding a brand-new local project on disk. */
function makeStarterSceneJson(title: string): string {
  const g = () => crypto.randomUUID();
  return `${JSON.stringify(
    {
      __guid: g(),
      Title: title,
      ResourceVersion: 3,
      __version: 3,
      SceneProperties: {},
      GameObjects: [
        {
          __guid: g(),
          __version: 2,
          Flags: 0,
          Name: "Scene Information",
          Position: "0,0,0",
          Rotation: "0,0,0,1",
          Scale: "1,1,1",
          Tags: "",
          Enabled: true,
          Components: [
            {
              __type: "Sandbox.SceneInformation",
              __guid: g(),
              __enabled: true,
              Title: title,
              Author: "",
              Description: "Created in Radian Editor.",
            },
          ],
          Children: [],
        },
        {
          __guid: g(),
          __version: 2,
          Flags: 0,
          Name: "Sun",
          Position: "60,55,75",
          Rotation: "-0.38,-0.16,0.52,0.75",
          Scale: "1,1,1",
          Tags: "light_directional,light",
          Enabled: true,
          Components: [
            {
              __type: "Sandbox.DirectionalLight",
              __guid: g(),
              __enabled: true,
              LightColor: "3.0,2.85,2.6,1",
              SkyColor: "0.14,0.18,0.26,1",
              Shadows: true,
              ShadowCascadeCount: 4,
              ShadowBias: 0.0005,
            },
          ],
          Children: [],
        },
        {
          __guid: g(),
          __version: 2,
          Flags: 0,
          Name: "Main Camera",
          Position: "-64,-42,32",
          Rotation: "-0.08,0.12,0.28,0.95",
          Scale: "1,1,1",
          Tags: "maincamera",
          Enabled: true,
          Components: [
            {
              __type: "Sandbox.CameraComponent",
              __guid: g(),
              __enabled: true,
              FieldOfView: 60,
              IsMainCamera: true,
              BackgroundColor: "0.043,0.047,0.063,1",
              ZNear: 1,
              ZFar: 4000,
            },
          ],
          Children: [],
        },
      ],
    },
    null,
    2,
  )}\n`;
}

/** Scaffold a new Radian project (directly on disk in Chrome/Edge, or persisted in browser IndexedDB in Firefox/Safari) and open it. */
export async function createNewLocalProject(title: string): Promise<boolean> {
  const cleanTitle = title.trim() || "New Radian Project";
  const slug = cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "radian-project";

  let root: FsDirHandle;
  if (supportsDirectDiskAccess()) {
    const picker = (window as unknown as { showDirectoryPicker: (opts?: { mode?: "read" | "readwrite" }) => Promise<FsDirHandle> }).showDirectoryPicker;
    root = await picker({ mode: "readwrite" });
    await ensurePermission(root);
  } else {
    root = new IdbFsDirHandle(slug, slug);
  }

  const projectJson = {
    Title: cleanTitle,
    Type: "game",
    Org: "local",
    Ident: slug,
    Schema: 1,
    Assets: "assets",
    Metadata: {
      TickRate: 60,
      StartupScene: "scenes/main.scene",
    },
  };

  const writeToRoot = async (rel: string, content: string) => {
    const fh = await resolveFileHandle(root, rel, true);
    const w = await fh.createWritable();
    await w.write(content);
    await w.close();
  };

  await writeToRoot(`${slug}.project.json`, `${JSON.stringify(projectJson, null, 2)}\n`);
  const sceneText = makeStarterSceneJson(cleanTitle);
  await writeToRoot("assets/scenes/main.scene", sceneText);
  await resolveDir(root, "assets/prefabs", true);
  await resolveDir(root, "ProjectSettings", true);
  await writeToRoot(
    "assets/manifest.json",
    `${JSON.stringify({ version: 1, files: [{ path: "scenes/main.scene", kind: "scene", size: sceneText.length }] }, null, 2)}\n`,
  );

  await mountDirectoryHandle(root);
  return true;
}

/** Download the currently mounted project folder as a standard `.zip` archive to disk. */
export async function exportCurrentProjectZip(): Promise<number> {
  if (!localRootHandle)
    throw new Error("Open or create a project first before exporting.");

  const ident = typeof localProjectJson?.Ident === "string" && localProjectJson.Ident.trim()
    ? localProjectJson.Ident.trim()
    : localRootHandle.name || "radian-project";
  return exportDirectoryAsZip(localRootHandle, `${ident}.zip`);
}

/** Close the mounted local project and return to the Project Launcher. */
export function closeLocalFolderWorkspace(): void {
  revokeBlobUrls();
  localRootHandle = null;
  localAssetsHandle = null;
  localCodeHandle = null;
  localProjectFileName = null;
  localProjectJson = null;
  localAssetsRelDir = "assets";
  webProjectOpen.value = false;
  sandboxSource.value = "none";
  sandboxFolderName.value = null;
  notifyChanged([]);
  notifyCodeChanged();
}

// ============================================================================
// Project-Root File Helpers (Used by Local-Disk Project Settings)
// ============================================================================

export function getMountedProjectMeta(): {
  open: boolean;
  rootName: string;
  projectFile: string;
  assetsDir: string;
  fullIdent: string;
} | null {
  if (!localRootHandle)
    return null;

  const org = typeof localProjectJson?.Org === "string" && localProjectJson.Org ? localProjectJson.Org : "local";
  const ident =
    typeof localProjectJson?.Ident === "string" && localProjectJson.Ident
      ? localProjectJson.Ident
      : localRootHandle.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
  return {
    open: true,
    rootName: localRootHandle.name,
    projectFile: localProjectFileName ?? `${ident}.project.json`,
    assetsDir: localAssetsRelDir,
    fullIdent: `${org}.${ident}`,
  };
}

export async function readProjectRootText(relPath: string): Promise<string | null> {
  if (!localRootHandle)
    return null;

  try {
    const fh = await resolveFileHandle(localRootHandle, relPath, false);
    const file = await fh.getFile();
    return await file.text();
  } catch {
    return null;
  }
}

export async function writeProjectRootText(relPath: string, text: string): Promise<void> {
  if (!localRootHandle)
    throw new Error("Open a local project folder first.");

  const fh = await resolveFileHandle(localRootHandle, relPath, true);
  const w = await fh.createWritable();
  await w.write(text);
  await w.close();

  // Keep cached project.json metadata in sync if the project file was updated
  if (localProjectFileName && normalizePath(relPath) === normalizePath(localProjectFileName)) {
    try {
      localProjectJson = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Ignore parse error on manual edit
    }
  }
}

// ============================================================================
// ResourceLibrary Asset Provider Helpers
// ============================================================================

export async function sandboxReadText(rawPath: string): Promise<string> {
  const path = normalizePath(rawPath);
  if (!localAssetsHandle)
    throw new Error(`No local project folder is open (${path})`);

  const fh = await resolveFileHandle(localAssetsHandle, path, false);
  const file = await fh.getFile();
  return file.text();
}

export async function sandboxReadBinary(rawPath: string): Promise<ArrayBuffer> {
  const path = normalizePath(rawPath);
  if (!localAssetsHandle)
    throw new Error(`No local project folder is open (${path})`);

  const fh = await resolveFileHandle(localAssetsHandle, path, false);
  const file = await fh.getFile();
  return file.arrayBuffer();
}

export function sandboxAssetUrl(rawPath: string): string {
  const path = normalizePath(rawPath);
  return blobUrlCache.get(path) ?? `${EDITOR_BASE_URL}assets/${path}`;
}

/** Pre-create Blob URLs for image assets in a local folder so Asset Browser thumbnails render cleanly. */
async function populateImageBlobUrls(entries: AssetEntry[]): Promise<void> {
  if (!localAssetsHandle)
    return;

  const visit = async (list: AssetEntry[]) => {
    for (const e of list) {
      if (e.type === "dir" && e.children) {
        await visit(e.children);
      } else if (e.type === "file" && /\.(png|jpe?g|webp|svg|gif)$/i.test(e.name) && !blobUrlCache.has(e.path)) {
        try {
          const fh = await resolveFileHandle(localAssetsHandle!, e.path, false);
          const file = await fh.getFile();
          blobUrlCache.set(e.path, URL.createObjectURL(file));
        } catch {
          // Skip unreadable thumbnail
        }
      }
    }
  };
  await visit(entries);
}

// ============================================================================
// Virtual EditorApi Implementation for Hosted Web Editor (Local Disk Backed)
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
    if (!localRootHandle || !localAssetsHandle) {
      return {
        title: "Radian Editor",
        ident: "workspace",
        org: "local",
        file: "",
        directory: "",
        assets: "",
        code: { shared: null, client: null, server: null },
        startupScene: null,
        hasAssets: false,
      };
    }

    const tree = await scanLocalTree(localAssetsHandle);
    const meta = (localProjectJson?.Metadata ?? {}) as Record<string, unknown>;
    const declaredStartup = typeof meta.StartupScene === "string" && meta.StartupScene.trim() ? normalizePath(meta.StartupScene) : null;
    const title = typeof localProjectJson?.Title === "string" && localProjectJson.Title.trim() ? localProjectJson.Title.trim() : localRootHandle.name;
    const org = typeof localProjectJson?.Org === "string" && localProjectJson.Org ? localProjectJson.Org : "local";
    const ident =
      typeof localProjectJson?.Ident === "string" && localProjectJson.Ident
        ? localProjectJson.Ident
        : localRootHandle.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");

    return {
      title,
      ident,
      org,
      file: localProjectFileName ? `${localRootHandle.name}/${localProjectFileName}` : `${localRootHandle.name}`,
      directory: localRootHandle.name,
      assets: localAssetsRelDir ? `${localRootHandle.name}/${localAssetsRelDir}` : localRootHandle.name,
      code: {
        shared: localCodeHandle ? `${localRootHandle.name}/code` : null,
        client: null,
        server: null,
      },
      startupScene: declaredStartup ?? findFirstScene(tree),
      hasAssets: tree.length > 0,
    };
  },

  async tree(): Promise<AssetEntry[]> {
    if (!localAssetsHandle)
      return [];

    const tree = await scanLocalTree(localAssetsHandle);
    void populateImageBlobUrls(tree);
    return tree;
  },

  readText: sandboxReadText,

  async writeText(rawPath: string, text: string): Promise<{ ok: true }> {
    if (!localAssetsHandle)
      throw new Error("Open or create a local project folder first.");

    const path = normalizePath(rawPath);
    const fh = await resolveFileHandle(localAssetsHandle, path, true);
    const writable = await fh.createWritable();
    await writable.write(text);
    await writable.close();
    notifyChanged([path]);
    return { ok: true };
  },

  async remove(rawPath: string): Promise<{ ok: true }> {
    if (!localAssetsHandle)
      throw new Error("Open or create a local project folder first.");

    const path = normalizePath(rawPath);
    const slash = path.lastIndexOf("/");
    const parent = slash >= 0 ? await resolveDir(localAssetsHandle, path.slice(0, slash), false) : localAssetsHandle;
    const name = slash >= 0 ? path.slice(slash + 1) : path;
    await parent.removeEntry(name, { recursive: true });
    notifyChanged([path]);
    return { ok: true };
  },

  async rename(rawFrom: string, rawTo: string): Promise<{ ok: true }> {
    if (!localAssetsHandle)
      throw new Error("Open or create a local project folder first.");

    const from = normalizePath(rawFrom);
    const to = normalizePath(rawTo);
    const data = await sandboxReadBinary(from);
    const fh = await resolveFileHandle(localAssetsHandle, to, true);
    const writable = await fh.createWritable();
    await writable.write(data);
    await writable.close();
    await SandboxEditorApi.remove(from);
    notifyChanged([from, to]);
    return { ok: true };
  },

  async mkdir(rawPath: string): Promise<{ ok: true }> {
    if (!localAssetsHandle)
      throw new Error("Open or create a local project folder first.");

    const path = normalizePath(rawPath);
    await resolveDir(localAssetsHandle, path, true);
    notifyChanged([path]);
    return { ok: true };
  },

  async startBuild(): Promise<BuildJob> {
    throw new Error("Publishing builds is available from the Radian CLI (`npm run publish`).");
  },

  async buildTargets(): Promise<BuildTargetList> {
    return { targets: [], defaultTarget: "" };
  },

  async build(): Promise<BuildJob> {
    throw new Error("Publishing builds is available from the Radian CLI.");
  },

  async serverStatus(): Promise<ServerStatus> {
    return { running: false, startedAt: null, log: [] };
  },

  async serverStart(): Promise<ServerStatus> {
    throw new Error("Dedicated server hosting is available from the Radian CLI (`npm run dev:server`).");
  },

  async serverStop(): Promise<ServerStatus> {
    return { running: false, startedAt: null, log: [] };
  },

  async code(): Promise<CodeTree> {
    if (!localRootHandle || !localCodeHandle)
      return { root: null, absolute: null, entries: [] };

    return {
      root: `${localRootHandle.name}/code`,
      absolute: `${localRootHandle.name}/code`,
      entries: await scanLocalTree(localCodeHandle),
    };
  },

  async createScript(folder: string, name: string): Promise<CreatedScript> {
    if (!localRootHandle)
      throw new Error("Open or create a local project folder first.");

    localCodeHandle ??= await localRootHandle.getDirectoryHandle("code", { create: true });
    const cleanName = name.trim().replace(/[^A-Za-z0-9_]/g, "") || "MyComponent";
    const className = cleanName[0].toUpperCase() + cleanName.slice(1);
    const fileSlug = className.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
    const relPath = folder ? `${normalizePath(folder)}/${fileSlug}.ts` : `src/${fileSlug}.ts`;
    const typeName = `Game.${className}`;

    const content = `import { Component, property, register } from "@radianengine/engine";

@register("${typeName}")
export class ${className} extends Component {
  @property()
  speed = 1;

  override onUpdate(): void {
    // Runs every frame in play mode
  }
}
`;

    const fh = await resolveFileHandle(localCodeHandle, relPath, true);
    const w = await fh.createWritable();
    await w.write(content);
    await w.close();
    notifyCodeChanged();

    return {
      path: relPath,
      className,
      typeName,
      entry: "shared",
      entryPath: "src/index.ts",
    };
  },

  onChanged(listener: (paths: string[]) => void, onCode?: () => void): () => void {
    changeListeners.add(listener);
    if (onCode)
      codeListeners.add(onCode);
    return () => {
      changeListeners.delete(listener);
      if (onCode)
        codeListeners.delete(onCode);
    };
  },
};
