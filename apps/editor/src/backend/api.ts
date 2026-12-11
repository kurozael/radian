import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, sep } from "node:path";
import { safeAssetPath, toAssetPath, type ProjectPaths } from "./paths.ts";
import { buildTargets, getBuildJob, listBuilds, startBuild } from "./builder.ts";
import { dedicatedServerStatus, startDedicatedServer, stopDedicatedServer } from "./dedicated-server.ts";
import { buildCodeTree, codeRoot, createScript } from "./code.ts";
import { handleSettingsRoute } from "./settings/routes.ts";
import { handleDeployRoute } from "./deploy/routes.ts";
import { displayPath } from "@radianengine/build";

/** One node of the asset tree sent to the asset browser. */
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

type Next = (error?: unknown) => void;

const MIME: Record<string, string> = {
  ".json": "application/json",
  ".prefab": "application/json",
  ".scene": "application/json",
  ".model": "application/json",
  ".mat": "application/json",
  ".sound": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".glb": "model/gltf-binary",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ttf": "font/ttf",
};

/** Folders inside assets/ the editor never shows. */
const HIDDEN = new Set([".import-cache"]);

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req)
    chunks.push(chunk as Buffer);

  return Buffer.concat(chunks);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

/** Build the recursive asset directory tree concurrently so large asset libraries scan quickly. */
async function buildTree(paths: ProjectPaths, dir: string): Promise<AssetEntry[]> {
  const dirEntries = await readdir(dir, { withFileTypes: true });
  const resolved = await Promise.all(
    dirEntries.map(async (entry): Promise<AssetEntry | null> => {
      if (HIDDEN.has(entry.name))
        return null;

      const full = join(dir, entry.name);
      if (entry.isDirectory())
        return { path: toAssetPath(paths, full), name: entry.name, type: "dir", children: await buildTree(paths, full) };

      if (entry.isFile()) {
        const info = await stat(full);
        return { path: toAssetPath(paths, full), name: entry.name, type: "file", size: info.size, mtime: info.mtimeMs };
      }

      return null;
    }),
  );

  const entries = resolved.filter((entry): entry is AssetEntry => entry !== null);
  return entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
}

/**
 * Pushes asset-folder changes to every connected editor tab as server-sent events, so open prefabs,
 * models and the asset browser refresh when files change on disk (importer runs, git pulls).
 */
class ChangeFeed {
  private readonly clients = new Set<ServerResponse>();
  private watcher: FSWatcher | null = null;
  /** Watches the project's code folder so the asset browser's Code view stays current. */
  private codeWatcher: FSWatcher | null = null;
  private pending = new Set<string>();
  /** Whether a code file changed since the last flush. */
  private codeChanged = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly paths: ProjectPaths) {}

  attach(res: ServerResponse): void {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    res.write(": connected\n\n");
    this.clients.add(res);
    res.on("close", () => this.clients.delete(res));
    this.ensureWatching();
  }

  private ensureWatching(): void {
    const code = codeRoot(this.paths.project);
    if (!this.codeWatcher && code && existsSync(code)) {
      this.codeWatcher = watch(code, { recursive: true }, (_event, file) => {
        if (!file || String(file).includes("node_modules"))
          return;

        this.codeChanged = true;
        this.timer ??= setTimeout(() => this.flush(), 150);
      });
    }

    if (this.watcher || !existsSync(this.paths.assets))
      return;

    this.watcher = watch(this.paths.assets, { recursive: true }, (_event, file) => {
      if (!file)
        return;

      const path = String(file).split("\\").join("/");
      if (path.startsWith(".import-cache"))
        return;

      this.pending.add(path);
      this.timer ??= setTimeout(() => this.flush(), 150);
    });
  }

  private flush(): void {
    this.timer = null;
    const changed = [...this.pending];
    this.pending.clear();

    let payload = changed.length ? `data: ${JSON.stringify({ type: "changed", paths: changed })}\n\n` : "";
    if (this.codeChanged)
      payload += `data: ${JSON.stringify({ type: "code", paths: [] })}\n\n`;

    this.codeChanged = false;
    for (const client of this.clients)
      client.write(payload);
  }
}

/**
 * The editor's HTTP API as connect-style middleware. Mounted into the Vite dev server by the editor's
 * vite.config and by the standalone `server.ts`. Every path is confined to the assets folder.
 */
export function createEditorApi(paths: ProjectPaths) {
  const feed = new ChangeFeed(paths);

  return async function handle(req: IncomingMessage, res: ServerResponse, next: Next): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith("/api/"))
      return next();

    // Project Settings: public values, the per-user secret store and env exports (settings/routes.ts).
    if (await handleSettingsRoute(paths, req, res, url))
      return;

    // Publish the client to Cloudflare and one-click Deploy (deploy/routes.ts).
    if (await handleDeployRoute(paths, req, res, url))
      return;

    const route = `${req.method} ${url.pathname}`;

    try {
      switch (route) {
        case "GET /api/project": {
          const { project } = paths;
          const meta = (project.json.Metadata ?? {}) as Record<string, unknown>;
          return sendJson(res, 200, {
            title: project.title,
            ident: project.ident,
            org: project.org,
            file: displayPath(project.file),
            directory: displayPath(project.directory),
            assets: displayPath(project.assets),
            code: {
              shared: project.code.shared && displayPath(project.code.shared),
              client: project.code.client && displayPath(project.code.client),
              server: project.code.server && displayPath(project.code.server),
            },
            startupScene: typeof meta.StartupScene === "string" ? meta.StartupScene : null,
            hasAssets: existsSync(join(paths.assets, "manifest.json")),
          });
        }

        case "GET /api/tree":
          return sendJson(res, 200, existsSync(paths.assets) ? await buildTree(paths, paths.assets) : []);

        case "GET /api/file": {
          const full = safeAssetPath(paths, url.searchParams.get("path") ?? "");
          if (!existsSync(full))
            return sendJson(res, 404, { error: "Not found" });

          res.setHeader("Content-Type", MIME[extname(full).toLowerCase()] ?? "application/octet-stream");
          res.setHeader("Cache-Control", "no-store");
          res.end(await readFile(full));
          return;
        }

        case "PUT /api/file": {
          const full = safeAssetPath(paths, url.searchParams.get("path") ?? "");
          await mkdir(dirname(full), { recursive: true });
          // Write to a sibling temp file first so a crash never leaves a half-written prefab.
          const temp = `${full}.tmp-${process.pid}`;
          await writeFile(temp, await readBody(req));
          await rename(temp, full);
          return sendJson(res, 200, { ok: true });
        }

        case "POST /api/file/delete": {
          const { path } = JSON.parse((await readBody(req)).toString()) as { path: string };
          await rm(safeAssetPath(paths, path), { recursive: true });
          return sendJson(res, 200, { ok: true });
        }

        case "POST /api/file/rename": {
          const { from, to } = JSON.parse((await readBody(req)).toString()) as { from: string; to: string };
          const target = safeAssetPath(paths, to);
          if (existsSync(target))
            return sendJson(res, 409, { error: `${to} already exists` });

          await mkdir(dirname(target), { recursive: true });
          await rename(safeAssetPath(paths, from), target);
          return sendJson(res, 200, { ok: true });
        }

        case "POST /api/file/mkdir": {
          const { path } = JSON.parse((await readBody(req)).toString()) as { path: string };
          await mkdir(safeAssetPath(paths, path), { recursive: true });
          return sendJson(res, 200, { ok: true });
        }

        case "GET /api/code": {
          const root = codeRoot(paths.project);
          if (!root || !existsSync(root))
            return sendJson(res, 200, { root: null, absolute: null, entries: [] });

          return sendJson(res, 200, { root: displayPath(root), absolute: root.split(sep).join("/"), entries: await buildCodeTree(root) });
        }

        case "POST /api/code/script": {
          const { folder, name } = JSON.parse((await readBody(req)).toString()) as { folder?: unknown; name?: unknown };
          if (typeof name !== "string" || !name.trim())
            return sendJson(res, 400, { error: "A script needs a name" });

          return sendJson(res, 200, await createScript(paths.project, typeof folder === "string" ? folder : "", name));
        }

        case "GET /api/events":
          feed.attach(res);
          return;

        case "POST /api/build": {
          const body = (await readBody(req)).toString();
          const { target } = (body ? JSON.parse(body) : {}) as { target?: unknown };
          return sendJson(res, 200, startBuild(paths, { target: typeof target === "string" ? target : undefined }));
        }

        case "GET /api/build/targets":
          return sendJson(res, 200, buildTargets());

        case "GET /api/build": {
          const job = getBuildJob(url.searchParams.get("id") ?? "");
          return job ? sendJson(res, 200, job) : sendJson(res, 404, { error: "Unknown build" });
        }

        case "GET /api/builds":
          return sendJson(res, 200, await listBuilds(paths));

        case "GET /api/server":
          return sendJson(res, 200, dedicatedServerStatus());

        case "POST /api/server/start":
          await startDedicatedServer(paths);
          return sendJson(res, 200, dedicatedServerStatus());

        case "POST /api/server/stop":
          stopDedicatedServer();
          return sendJson(res, 200, dedicatedServerStatus());

        default:
          return sendJson(res, 404, { error: `No route for ${route}` });
      }
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  };
}
