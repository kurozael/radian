/** Typed wrappers over the editor backend (apps/editor/src/backend/api.ts), or browser sandbox when hosted statically. */
import { IS_WEB_SANDBOX, SandboxEditorApi } from "./sandbox-api.ts";

/** One node of the asset tree. */
export interface AssetEntry {
  /** Asset-relative path. */
  path: string;
  /** File or folder name. */
  name: string;
  /** Folder or file. */
  type: "dir" | "file";
  /** File size in bytes. */
  size?: number;
  /** Last modified time (ms since epoch). */
  mtime?: number;
  /** Folder contents. */
  children?: AssetEntry[];
}

/** The open project, as the backend reports it. */
export interface ProjectInfo {
  /** Human-readable title. */
  title: string;
  /** Package ident. */
  ident: string;
  /** Owning organisation. */
  org: string;
  /** Project file, repo-relative when inside the repository. */
  file: string;
  /** Project folder. */
  directory: string;
  /** Assets folder. */
  assets: string;
  /** Code entry modules. */
  code: { shared: string | null; client: string | null; server: string | null };
  /** Startup scene, relative to the assets folder. */
  startupScene: string | null;
  /** Whether imported content (manifest.json) exists. */
  hasAssets: boolean;
}

/** A publish job. */
export interface BuildJob {
  /** Job id. */
  id: string;
  /** Version stamp. */
  version: string;
  /** Project `org.ident`. */
  project: string;
  /** Progress. */
  status: "running" | "succeeded" | "failed";
  /** Start time (ms since epoch). */
  startedAt: number;
  /** End time (ms since epoch). */
  finishedAt?: number;
  /** Build output so far. */
  log: Array<{ time: number; level: "info" | "error"; text: string }>;
  /** Absolute output folder. */
  outputDir: string;
  /** Platform the dedicated server is packaged for, e.g. `linux-x64`. */
  target: string;
  /** The server .tar.gz for Linux targets, once written. */
  archive?: string;
}

/** A platform the dedicated server can be published for. */
export interface BuildTarget {
  /** Target id, e.g. `linux-x64`. */
  id: string;
  /** Menu label, e.g. "Linux x64". */
  label: string;
}

/** The publish targets the backend offers. */
export interface BuildTargetList {
  /** Every target, the default first. */
  targets: BuildTarget[];
  /** The target used when none is chosen. */
  defaultTarget: string;
}

/** The local dedicated server started from the editor. */
export interface ServerStatus {
  /** Whether it is running. */
  running: boolean;
  /** Start time (ms since epoch). */
  startedAt: number | null;
  /** Recent output. */
  log: string[];
}

/** The project's code folder, listed for the asset browser's Code view. */
export interface CodeTree {
  /** The code folder, repo-relative when inside the repository; null when the project has no code. */
  root: string | null;
  /** The code folder's absolute path (forward slashes), for opening files in an external code editor. */
  absolute: string | null;
  /** Folders and source files, relative to the code folder. */
  entries: AssetEntry[];
}

/** What the backend wrote for New Script. */
export interface CreatedScript {
  /** The new file, relative to the code folder. */
  path: string;
  /** The exported class. */
  className: string;
  /** The name the class registers under. */
  typeName: string;
  /** The entry module that now exports the class. */
  entry: "shared" | "client" | "server";
  /** The entry file, relative to the code folder. */
  entryPath: string;
}

/** Parse a JSON response, throwing the backend's error message on failure. */
async function json<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `${response.status} ${response.statusText}`);
  }

  return (await response.json()) as T;
}

/** POST a JSON body. */
const post = (url: string, body?: unknown) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

/** The editor backend's HTTP API (automatically swaps to the browser sandbox when built with VITE_EDITOR_WEB=1). */
const HttpEditorApi = {
  project: () => fetch("/api/project").then((r) => json<ProjectInfo>(r)),
  tree: () => fetch("/api/tree").then((r) => json<AssetEntry[]>(r)),
  readText: (path: string) =>
    fetch(`/api/file?path=${encodeURIComponent(path)}`).then((r) => {
      if (!r.ok) throw new Error(`Failed to read ${path}`);
      return r.text();
    }),
  writeText: (path: string, text: string) =>
    fetch(`/api/file?path=${encodeURIComponent(path)}`, { method: "PUT", body: text }).then((r) => json<{ ok: true }>(r)),
  remove: (path: string) => post("/api/file/delete", { path }).then((r) => json<{ ok: true }>(r)),
  rename: (from: string, to: string) => post("/api/file/rename", { from, to }).then((r) => json<{ ok: true }>(r)),
  mkdir: (path: string) => post("/api/file/mkdir", { path }).then((r) => json<{ ok: true }>(r)),
  /** Publish the project with its dedicated server packaged for `target`. */
  startBuild: (target?: string) => post("/api/build", { target }).then((r) => json<BuildJob>(r)),
  /** The platforms Publish can package the dedicated server for. */
  buildTargets: () => fetch("/api/build/targets").then((r) => json<BuildTargetList>(r)),
  build: (id: string) => fetch(`/api/build?id=${encodeURIComponent(id)}`).then((r) => json<BuildJob>(r)),
  serverStatus: () => fetch("/api/server").then((r) => json<ServerStatus>(r)),
  serverStart: () => post("/api/server/start").then((r) => json<ServerStatus>(r)),
  serverStop: () => post("/api/server/stop").then((r) => json<ServerStatus>(r)),
  code: () => fetch("/api/code").then((r) => json<CodeTree>(r)),
  /** Write a new component script into `folder` (relative to the code folder) and export it from its entry. */
  createScript: (folder: string, name: string) => post("/api/code/script", { folder, name }).then((r) => json<CreatedScript>(r)),

  /** Subscribe to asset-folder changes, and optionally to code-folder changes. Returns an unsubscribe function. */
  onChanged(listener: (paths: string[]) => void, onCode?: () => void): () => void {
    const source = new EventSource("/api/events");
    source.onmessage = (event) => {
      const data = JSON.parse(event.data) as { type: string; paths: string[] };
      if (data.type === "changed")
        listener(data.paths);
      else if (data.type === "code")
        onCode?.();
    };

    return () => source.close();
  },
};

export const EditorApi = IS_WEB_SANDBOX ? SandboxEditorApi : HttpEditorApi;
