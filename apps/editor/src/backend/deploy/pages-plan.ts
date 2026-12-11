import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { clientContentSecurityPolicy, clientSecurityHeaders } from "@radianengine/build";
import { pagesAssetKey } from "./blake3.ts";

/**
 * Cloudflare limits on the free plan, the same for Pages (developers.cloudflare.com/pages/platform/limits) and Workers
 * static assets (developers.cloudflare.com/workers/platform/limits/#static-assets), checked 2026-12-01.
 */
export const PAGES_LIMITS = {
  /** Files per site (Pages) or per Worker version on the free plan (100,000 on paid plans). */
  maxFiles: 20_000,
  /** Bytes per file: 25 MiB. */
  maxFileBytes: 25 * 1024 * 1024,
  /** Rules in a `_headers` file. */
  maxHeaderRules: 100,
};

/** Single-file purge: URLs per request on every plan below Enterprise. */
export const PURGE_BATCH = 100;

/** Content types the client's files are served with. Cloudflare compresses the text and font types itself (Brotli). */
const CONTENT_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json",
  map: "application/json",
  prefab: "application/json",
  scene: "application/json",
  model: "application/json",
  mat: "application/json",
  sound: "application/json",
  item: "application/json",
  txt: "text/plain; charset=utf-8",
  shader: "text/plain; charset=utf-8",
  hlsl: "text/plain; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  ico: "image/x-icon",
  ktx2: "image/ktx2",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
  wasm: "application/wasm",
};

/** The Content-Type for a file name. */
export function contentTypeFor(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return (dot > 0 && CONTENT_TYPES[name.slice(dot + 1).toLowerCase()]) || "application/octet-stream";
}

/** How a URL is cached. */
export type CacheClass = "shell" | "immutable" | "revalidate";

/** Path prefixes whose files are named by their content (a new build changes the name, never the bytes). */
const IMMUTABLE_PREFIXES = ["static/", "assets/_compiled/t/", "assets/_compiled/m/", "assets/_compiled/i/", "assets/_packs/"];

/** Files that start every visit and must always be revalidated. */
const SHELL_FILES = new Set(["index.html", "sw.js"]);

/** How a client file (forward-slash path relative to the client folder) is cached. */
export function cacheClassOf(path: string): CacheClass {
  if (SHELL_FILES.has(path))
    return "shell";

  return IMMUTABLE_PREFIXES.some((prefix) => path.startsWith(prefix)) ? "immutable" : "revalidate";
}

/** Cache-Control for a cache class. KTX2 also gets no-transform: Basis textures are already supercompressed. */
export function cacheControlFor(path: string): string {
  const cls = cacheClassOf(path);
  if (cls !== "immutable")
    return "no-cache";

  return path.startsWith("assets/_compiled/t/") ? "public, max-age=31536000, immutable, no-transform" : "public, max-age=31536000, immutable";
}

/**
 * The `_headers` file a deployment gets (a Worker version takes its text in `assets.config._headers`, Pages as a
 * file). Rules never overlap on Cache-Control: both join every matching rule's values with commas, so an `/assets/*`
 * catch-all would turn the immutable rules into `immutable, no-cache`. Files no rule names get Cloudflare's default,
 * `public, max-age=0, must-revalidate` (revalidated by ETag, like `no-cache`). The Content-Security-Policy (`csp`,
 * `@radianengine/build`'s `clientContentSecurityPolicy`) goes on the HTML document only, as the publish step's `_headers`
 * does: a worker takes the policy of its own script's response, and the asset worker needs none.
 */
export function pagesHeadersFile(csp: string = clientContentSecurityPolicy()): string {
  const security = clientSecurityHeaders(csp);
  const indent = (values: string[]) => values.map((line) => `  ${line}`);
  const lines = [
    "# Written by Deploy for Cloudflare (apps/editor/src/backend/deploy). Hashed files are cached for a year;",
    "# the page, the service worker and the asset manifest are revalidated on every load.",
    "/*",
    ...indent(security.every),
    "/",
    "  Cache-Control: no-cache",
    ...indent(security.document),
    "/index.html",
    "  Cache-Control: no-cache",
    ...indent(security.document),
    "/sw.js",
    "  Cache-Control: no-cache",
    "/assets/manifest.json",
    "  Cache-Control: no-cache",
    "/static/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "/assets/_compiled/t/*",
    "  Cache-Control: public, max-age=31536000, immutable, no-transform",
    "/assets/_compiled/m/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "/assets/_compiled/i/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "/assets/_packs/*",
    "  Cache-Control: public, max-age=31536000, immutable",
  ];
  return `${lines.join("\n")}\n`;
}

/** One file of a deployment (a Pages deployment or a Worker version). */
export interface PagesFile {
  /** Path relative to the site root, without the leading slash (`assets/manifest.json`). */
  path: string;
  /** Asset key: BLAKE3 of base64 + extension, 32 hex. Pages and Workers static assets (wrangler) both use it. */
  key: string;
  /** SHA-256 of the bytes, hex (for verifying what the site serves). */
  sha256: string;
  /** Bytes. */
  size: number;
  /** Content-Type it is uploaded with. */
  contentType: string;
  /** Cache class. */
  cache: CacheClass;
  /** Absolute local file, or null for a file carried over from an earlier deployment (already on Cloudflare). */
  source: string | null;
}

/** What earlier publishes left on Cloudflare, kept per project in the builds folder. */
export interface PagesDeployState {
  /** Format version. */
  version: 1;
  /** Production deployments, newest first. */
  deployments: Array<{
    /** Build version stamp. */
    build: string;
    /** Cloudflare deployment id. */
    id: string;
    /** ISO time. */
    at: string;
    /** Files by path (no leading slash). */
    files: Record<string, { key: string; sha256: string; size: number; contentType: string }>;
  }>;
}

/** A publish worked out from a client folder and the previous state, before anything is uploaded. */
export interface PagesPlan {
  /** Build version stamp of the client. */
  build: string;
  /** Every file of the new deployment, new build and carried over. */
  files: PagesFile[];
  /** Files of this build. */
  buildFiles: number;
  /** Hashed files of earlier builds kept in the deployment. */
  carried: PagesFile[];
  /** Paths new since the last deployment. */
  added: string[];
  /** Paths whose bytes changed. */
  changed: string[];
  /** Paths of the last deployment no longer served (not carried over). */
  removed: string[];
  /** Files whose bytes Cloudflare may not have yet (new or changed), the most the upload sends. */
  upload: PagesFile[];
  /** Site paths to purge after promotion: unversioned URLs whose bytes changed (and `/` with index.html). */
  purge: string[];
  /** Files left out of the deployment, with why. */
  skipped: Array<{ path: string; reason: string }>;
  /** Limit problems that stop the publish. */
  errors: string[];
  /** Notes worth reading. */
  warnings: string[];
  /** Total bytes of the deployment's own files. */
  bytes: number;
  /** The `_headers` file. */
  headers: string;
  /** Whether there was a previous state to diff against. */
  hasPrevious: boolean;
}

/** Every file under `dir` as forward-slash relative paths. */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory())
        walk(path);
      else if (entry.isFile())
        out.push(relative(dir, path).split(sep).join("/"));
    }
  };
  walk(dir);
  return out.sort();
}

/** Why a client file is not uploaded, or null to upload it. */
export function skipReason(path: string, all: ReadonlySet<string>): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (path.split("/").some((part) => part.startsWith(".")))
    return "dotfile";

  if (path === "_headers" || path === "_redirects" || path === "_routes.json" || path === "_worker.js")
    return "Cloudflare control file (Deploy writes its own _headers)";

  if ((name.endsWith(".br") || name.endsWith(".gz")) && all.has(path.slice(0, -3)))
    return "precompressed copy (Cloudflare compresses with Brotli itself)";

  if (name.endsWith(".map"))
    return "source map (kept out of the public site)";

  return null;
}

/** Key cache: asset keys by SHA-256 + extension, so unchanged files are not hashed with BLAKE3 again. */
export type KeyCache = Map<string, string>;

/**
 * Plan a publish of a client folder: hash every file (SHA-256 to compare, the asset key to upload), diff against
 * the last production deployment, carry over the hashed files of the last `keepPrevious` deployments so pages already
 * open keep loading, and list the unversioned URLs to purge. Touches nothing remote.
 */
export async function planPages(options: { clientDir: string; build: string; previous: PagesDeployState | null; keepPrevious: number; keyCache?: KeyCache; platform?: "Workers" | "Pages"; csp?: string }): Promise<PagesPlan> {
  const { clientDir, build, previous } = options;
  const platform = options.platform ?? "Pages";
  if (!existsSync(join(clientDir, "index.html")))
    throw new Error(`${clientDir} has no index.html: publish the client first`);

  const all = listFiles(clientDir);
  const present = new Set(all);
  const plan: PagesPlan = { build, files: [], buildFiles: 0, carried: [], added: [], changed: [], removed: [], upload: [], purge: [], skipped: [], errors: [], warnings: [], bytes: 0, headers: pagesHeadersFile(options.csp), hasPrevious: !!previous?.deployments.length };
  const keyCache = options.keyCache ?? new Map<string, string>();

  for (const path of all) {
    const reason = skipReason(path, present);
    if (reason) {
      plan.skipped.push({ path, reason });
      continue;
    }

    const source = join(clientDir, ...path.split("/"));
    const size = statSync(source).size;
    if (size > PAGES_LIMITS.maxFileBytes) {
      plan.errors.push(`${path} is ${(size / 1048576).toFixed(1)} MiB; ${platform} serves files up to 25 MiB (shrink it or host large files on R2, docs/deploy-cloudflare.md)`);
      continue;
    }

    const data = await readFile(source);
    const sha256 = createHash("sha256").update(data).digest("hex");
    const ext = path.includes(".") ? path.slice(path.lastIndexOf(".")) : "";
    const cacheKey = `${sha256}${ext}`;
    let key = keyCache.get(cacheKey);
    if (!key) {
      key = pagesAssetKey(data, path);
      keyCache.set(cacheKey, key);
    }

    plan.files.push({ path, key, sha256, size, contentType: contentTypeFor(path), cache: cacheClassOf(path), source });
    plan.bytes += size;
  }

  plan.buildFiles = plan.files.length;
  const last = previous?.deployments[0]?.files ?? {};
  const own = new Map(plan.files.map((f) => [f.path, f]));
  for (const file of plan.files) {
    const before = last[file.path];
    if (!before)
      plan.added.push(file.path);
    else if (before.sha256 !== file.sha256 || before.contentType !== file.contentType)
      plan.changed.push(file.path);
  }

  // Hashed files of earlier deployments stay: an open page of an older build still asks for its own bundles, textures,
  // meshes and packs. They are already on Cloudflare, so carrying them costs nothing to upload.
  for (const deployment of (previous?.deployments ?? []).slice(0, Math.max(0, options.keepPrevious))) {
    for (const [path, entry] of Object.entries(deployment.files)) {
      if (own.has(path) || cacheClassOf(path) !== "immutable")
        continue;

      const carried: PagesFile = { path, ...entry, cache: "immutable", source: null };
      own.set(path, carried);
      plan.carried.push(carried);
    }
  }

  plan.files.push(...plan.carried);
  plan.removed = Object.keys(last).filter((path) => !own.has(path)).sort();
  plan.upload = plan.files.filter((f) => f.source && (plan.added.includes(f.path) || plan.changed.includes(f.path) || !plan.hasPrevious));

  const purge = new Set<string>();
  for (const path of [...plan.changed, ...plan.removed]) {
    if (cacheClassOf(path) === "immutable")
      continue;

    purge.add(`/${path}`);
    if (path === "index.html")
      purge.add("/");
  }

  if (!plan.hasPrevious) {
    purge.add("/");
    purge.add("/index.html");
    purge.add("/sw.js");
    purge.add("/assets/manifest.json");
  }

  plan.purge = [...purge].sort();

  if (plan.files.length > PAGES_LIMITS.maxFiles)
    plan.errors.push(`The deployment has ${plan.files.length} files (${plan.carried.length} carried over); ${platform} allows ${PAGES_LIMITS.maxFiles} on the free plan. Lower Keep Previous Builds or ship fewer files`);
  else if (plan.files.length > PAGES_LIMITS.maxFiles * 0.8)
    plan.warnings.push(`${plan.files.length} of the ${PAGES_LIMITS.maxFiles} files ${platform} allows on the free plan`);

  const largest = plan.files.reduce((max, f) => Math.max(max, f.size), 0);
  if (largest > PAGES_LIMITS.maxFileBytes * 0.85)
    plan.warnings.push(`The largest file is ${(largest / 1048576).toFixed(1)} MiB, close to ${platform}' 25 MiB limit`);

  if (!own.has("index.html"))
    plan.errors.push("index.html is missing");

  return plan;
}

/** The deployment manifest Pages takes: `/path` to blob key. */
export function pagesManifest(plan: PagesPlan): Record<string, string> {
  const manifest: Record<string, string> = {};
  for (const file of plan.files)
    manifest[`/${file.path}`] = file.key;

  return manifest;
}

/** The manifest a Worker assets upload session takes: `/path` to the file's key and size. */
export function workerAssetManifest(plan: PagesPlan): Record<string, { hash: string; size: number }> {
  const manifest: Record<string, { hash: string; size: number }> = {};
  for (const file of plan.files)
    manifest[`/${file.path}`] = { hash: file.key, size: file.size };

  return manifest;
}

/**
 * The state entry to record after a production deployment of `plan`: the build's own files only, so carried-over files
 * age out after Keep Previous Builds deployments instead of piling up.
 */
export function stateEntry(plan: PagesPlan, id: string): PagesDeployState["deployments"][number] {
  const files: PagesDeployState["deployments"][number]["files"] = {};
  for (const file of plan.files.filter((f) => f.source))
    files[file.path] = { key: file.key, sha256: file.sha256, size: file.size, contentType: file.contentType };

  return { build: plan.build, id, at: new Date().toISOString(), files };
}

/** Human-readable size. */
export function formatBytes(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : bytes >= 1e3 ? `${(bytes / 1e3).toFixed(1)} kB` : `${bytes} B`;
}
