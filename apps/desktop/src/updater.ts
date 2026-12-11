import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/** Name of the manifest published at the root of a client build for desktop updates. */
export const DESKTOP_MANIFEST_NAME = "desktop-manifest.json";

/** One file entry listed inside `desktop-manifest.json`. */
export interface DesktopManifestFile {
  /** Forward-slash path relative to the client root (never absolute, never traversing `..`). */
  readonly path: string;
  /** Expected file size in bytes. */
  readonly bytes: number;
  /** Expected lowercase 64-char hex SHA-256 digest of the raw file bytes. */
  readonly sha256: string;
}

/** Parsed `desktop-manifest.json` describing one published client build. */
export interface DesktopManifest {
  /** Manifest schema version (currently 1). */
  readonly version: 1;
  /** Published build version string. */
  readonly build: string;
  /** Optional package identifier (`org.ident`). */
  readonly ident?: string;
  /** Optional project display title. */
  readonly title?: string;
  /** Every file belonging to this build. */
  readonly files: readonly DesktopManifestFile[];
}

/** Diff between a remote {@link DesktopManifest} and the local install directory. */
export interface UpdatePlan {
  /** True when every remote file is present and verified on disk and nothing obsolete remains. */
  readonly upToDate: boolean;
  /** Files missing locally or whose hash/size differs from the remote manifest. */
  readonly toDownload: readonly DesktopManifestFile[];
  /** Files present in the previous local manifest that no longer exist in the remote build. */
  readonly toDelete: readonly string[];
  /** Total bytes to fetch across {@link toDownload}. */
  readonly downloadBytes: number;
  /** Total number of files in the remote manifest. */
  readonly totalFiles: number;
}

/** Progress snapshot reported while {@link syncClient} checks and updates a local install. */
export interface UpdateProgress {
  /** Current update stage. */
  readonly phase: "checking" | "downloading" | "cleaning" | "ready" | "offline" | "error";
  /** Human-readable status text shown in the launcher UI. */
  readonly message: string;
  /** Bytes downloaded so far in the current sync pass. */
  readonly downloadedBytes: number;
  /** Total bytes planned for the current sync pass. */
  readonly totalBytes: number;
  /** Number of files completed so far. */
  readonly completedFiles: number;
  /** Total number of files planned to download. */
  readonly totalFiles: number;
  /** Remote or local build identifier when known. */
  readonly build?: string;
}

/** Options accepted by {@link syncClient}. */
export interface SyncClientOptions {
  /** Remote HTTPS origin serving `desktop-manifest.json` and client files. */
  readonly updateUrl: string;
  /** Local writable directory holding the synced client files (e.g. `userData/client`). */
  readonly installDir: string;
  /** Optional fallback read-only bundled client directory used when offline with no prior sync. */
  readonly fallbackClientDir?: string | null;
  /** Parallel file downloads (default 16). */
  readonly concurrency?: number;
  /** Optional progress callback for the launcher UI. */
  readonly onProgress?: (progress: UpdateProgress) => void;
  /** Optional `fetch` override for testing. */
  readonly fetchImpl?: typeof fetch;
  /** Optional abort signal to cancel an in-flight update. */
  readonly signal?: AbortSignal;
}

/** Outcome returned by {@link syncClient}. */
export interface SyncClientResult {
  /** Absolute client directory ready to serve through `vast-app://app`. */
  readonly clientDir: string;
  /** Build identifier of the ready client, or null if unknown. */
  readonly build: string | null;
  /** True when the update server could not be reached and a local copy is being used instead. */
  readonly offline: boolean;
  /** True when at least one file was downloaded or removed during this sync. */
  readonly updated: boolean;
  /** Count of files downloaded and verified. */
  readonly downloadedFiles: number;
  /** Count of obsolete files deleted. */
  readonly deletedFiles: number;
}

/**
 * Whether an update origin may be trusted: `https:` only, since the manifest it serves decides which files run in the
 * game window and a plain-http origin could be rewritten in transit. Plain http is allowed for this machine alone
 * (`localhost`, `127.0.0.1`, `[::1]`), for local development against `serve-client.mjs`.
 */
export function isAllowedUpdateUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.username || parsed.password)
    return false;
  if (parsed.protocol === "https:")
    return true;
  if (parsed.protocol !== "http:")
    return false;

  const host = parsed.hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
}

/** Validate a relative manifest path, ensuring it stays strictly inside `rootDir` with no traversal. */
export function resolveManifestTarget(rootDir: string, relPath: string): string | null {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 512)
    return null;
  if (relPath.includes("\0") || relPath.includes("\\") || relPath.startsWith("/") || relPath.endsWith("/"))
    return null;

  const segments = relPath.split("/");
  if (segments.some((s) => s === "" || s === "." || s === ".."))
    return null;

  const root = path.resolve(rootDir);
  const full = path.resolve(root, ...segments);
  if (!full.startsWith(root + path.sep))
    return null;

  return full;
}

/** Validate and normalize raw JSON parsed from `desktop-manifest.json`. */
export function parseDesktopManifest(raw: unknown): DesktopManifest {
  if (!raw || typeof raw !== "object")
    throw new Error("Invalid desktop manifest: expected object.");

  const data = raw as Record<string, unknown>;
  if (data.version !== 1)
    throw new Error(`Unsupported desktop manifest version: ${String(data.version)}`);
  if (typeof data.build !== "string" || data.build.trim().length === 0)
    throw new Error("Invalid desktop manifest: missing build string.");
  if (!Array.isArray(data.files))
    throw new Error("Invalid desktop manifest: missing files array.");

  const seen = new Set<string>();
  const files: DesktopManifestFile[] = [];
  for (const item of data.files) {
    if (!item || typeof item !== "object")
      throw new Error("Invalid desktop manifest entry.");
    const row = item as Record<string, unknown>;
    if (typeof row.path !== "string" || !resolveManifestTarget("/root", row.path))
      throw new Error(`Invalid desktop manifest path: ${String(row.path)}`);
    if (typeof row.bytes !== "number" || !Number.isInteger(row.bytes) || row.bytes < 0)
      throw new Error(`Invalid desktop manifest byte size for ${row.path}`);
    if (typeof row.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(row.sha256))
      throw new Error(`Invalid desktop manifest sha256 for ${row.path}`);
    if (seen.has(row.path))
      continue;
    seen.add(row.path);
    files.push({ path: row.path, bytes: row.bytes, sha256: row.sha256 });
  }

  return {
    version: 1,
    build: data.build.trim(),
    ident: typeof data.ident === "string" ? data.ident : undefined,
    title: typeof data.title === "string" ? data.title : undefined,
    files,
  };
}

/** Read and parse a previously persisted `desktop-manifest.json` from `installDir`, or null if missing/corrupt. */
export function readLocalManifest(installDir: string): DesktopManifest | null {
  const manifestPath = path.join(installDir, DESKTOP_MANIFEST_NAME);
  if (!existsSync(manifestPath))
    return null;

  try {
    return parseDesktopManifest(JSON.parse(readFileSync(manifestPath, "utf8")));
  } catch {
    return null;
  }
}

/** Compute the lowercase hex SHA-256 digest of a file on disk. */
function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/**
 * Compute the minimal set of files to download and delete to bring `installDir` into exact parity with `remote`.
 * Reuses already-installed files whose hash and byte size match, and falls back to hashing disk files if no local
 * manifest exists yet.
 */
export function planUpdate(remote: DesktopManifest, installDir: string, localManifest: DesktopManifest | null): UpdatePlan {
  const localByPath = new Map<string, DesktopManifestFile>();
  if (localManifest) {
    for (const file of localManifest.files)
      localByPath.set(file.path, file);
  }

  const remotePaths = new Set<string>();
  const toDownload: DesktopManifestFile[] = [];
  let downloadBytes = 0;

  for (const entry of remote.files) {
    remotePaths.add(entry.path);
    const target = resolveManifestTarget(installDir, entry.path);
    if (!target)
      throw new Error(`Refusing unsafe manifest path: ${entry.path}`);

    let matches = false;
    if (existsSync(target)) {
      try {
        const stat = statSync(target);
        if (stat.isFile() && stat.size === entry.bytes) {
          const prev = localByPath.get(entry.path);
          if (prev && prev.sha256 === entry.sha256 && prev.bytes === entry.bytes)
            matches = true;
          else if (!prev && sha256File(target) === entry.sha256)
            matches = true;
        }
      } catch {
        matches = false;
      }
    }

    if (!matches) {
      toDownload.push(entry);
      downloadBytes += entry.bytes;
    }
  }

  const toDelete: string[] = [];
  if (localManifest) {
    for (const old of localManifest.files) {
      if (!remotePaths.has(old.path))
        toDelete.push(old.path);
    }
  }

  return {
    upToDate: toDownload.length === 0 && toDelete.length === 0 && localManifest?.build === remote.build,
    toDownload,
    toDelete,
    downloadBytes,
    totalFiles: remote.files.length,
  };
}

/** Remove empty parent directories between `filePath` and `rootDir` (never deleting `rootDir` itself). */
function pruneEmptyParents(rootDir: string, filePath: string): void {
  const root = path.resolve(rootDir);
  let current = path.dirname(path.resolve(filePath));
  while (current !== root && current.startsWith(root + path.sep)) {
    try {
      if (readdirSync(current).length > 0)
        break;
      rmSync(current, { recursive: false });
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}

/** Wait `ms` milliseconds, rejecting early if `signal` aborts. */
function waitRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Update aborted."));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Update aborted."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** True when an HTTP status is worth retrying after a short pause. */
function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Fetch one manifest file with up to 3 attempts on transient network or 5xx/429 errors. */
async function fetchFileBytes(fetchFn: typeof fetch, url: string, relPath: string, signal?: AbortSignal): Promise<Buffer> {
  const maxAttempts = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetchFn(url, { cache: "no-store", signal });
      if (!response.ok) {
        if (isTransientStatus(response.status) && attempt < maxAttempts) {
          await waitRetry(300 * attempt * attempt, signal);
          continue;
        }
        throw new Error(`Failed to download ${relPath} (HTTP ${response.status}).`);
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (err) {
      if (signal?.aborted || attempt >= maxAttempts)
        throw err;
      if (err instanceof Error && err.message.startsWith("Failed to download "))
        throw err;
      await waitRetry(300 * attempt * attempt, signal);
    }
  }
}

/** Build the remote URL for a relative client file path without collapsing percent-encoding. */
function remoteFileUrl(baseUrl: string, relPath: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const encoded = relPath.split("/").map((segment) => encodeURIComponent(segment)).join("/");
  return `${cleanBase}/${encoded}`;
}

/**
 * Synchronize `installDir` against `${updateUrl}/desktop-manifest.json`. Downloads only missing or changed files,
 * verifies every downloaded file's SHA-256 before moving it into place, deletes obsolete files from older builds, and
 * falls back to an existing local copy (or `fallbackClientDir`) when offline.
 */
export async function syncClient(options: SyncClientOptions): Promise<SyncClientResult> {
  if (!isAllowedUpdateUrl(options.updateUrl))
    throw new Error(`Refusing update server ${options.updateUrl}: updates must come from an https:// origin.`);

  const fetchFn = options.fetchImpl ?? fetch;
  const installDir = path.resolve(options.installDir);
  const localManifest = readLocalManifest(installDir);
  const report = options.onProgress ?? (() => {});

  report({
    phase: "checking",
    message: "Checking for updates...",
    downloadedBytes: 0,
    totalBytes: 0,
    completedFiles: 0,
    totalFiles: 0,
    build: localManifest?.build,
  });

  let remote: DesktopManifest;
  try {
    const response = await fetchFn(remoteFileUrl(options.updateUrl, DESKTOP_MANIFEST_NAME), {
      cache: "no-store",
      signal: options.signal,
    });
    if (!response.ok)
      throw new Error(`Update server responded with HTTP ${response.status}.`);
    remote = parseDesktopManifest(await response.json());
  } catch (err) {
    if (options.signal?.aborted)
      throw err;

    // Offline fallback: prefer already-synced userData copy, then bundled client resources.
    if (existsSync(path.join(installDir, "index.html"))) {
      report({
        phase: "offline",
        message: "Offline mode: launching installed version.",
        downloadedBytes: 0,
        totalBytes: 0,
        completedFiles: 0,
        totalFiles: 0,
        build: localManifest?.build,
      });
      return {
        clientDir: installDir,
        build: localManifest?.build ?? null,
        offline: true,
        updated: false,
        downloadedFiles: 0,
        deletedFiles: 0,
      };
    }

    const fallback = options.fallbackClientDir ? path.resolve(options.fallbackClientDir) : null;
    if (fallback && existsSync(path.join(fallback, "index.html"))) {
      const fallbackManifest = readLocalManifest(fallback);
      report({
        phase: "offline",
        message: "Offline mode: launching bundled version.",
        downloadedBytes: 0,
        totalBytes: 0,
        completedFiles: 0,
        totalFiles: 0,
        build: fallbackManifest?.build,
      });
      return {
        clientDir: fallback,
        build: fallbackManifest?.build ?? null,
        offline: true,
        updated: false,
        downloadedFiles: 0,
        deletedFiles: 0,
      };
    }

    const detail = err instanceof Error ? err.message : String(err);
    report({
      phase: "error",
      message: `Unable to reach update server: ${detail}`,
      downloadedBytes: 0,
      totalBytes: 0,
      completedFiles: 0,
      totalFiles: 0,
    });
    throw err;
  }

  const plan = planUpdate(remote, installDir, localManifest);
  if (plan.upToDate) {
    report({
      phase: "ready",
      message: "Up to date.",
      downloadedBytes: 0,
      totalBytes: 0,
      completedFiles: 0,
      totalFiles: 0,
      build: remote.build,
    });
    return {
      clientDir: installDir,
      build: remote.build,
      offline: false,
      updated: false,
      downloadedFiles: 0,
      deletedFiles: 0,
    };
  }

  mkdirSync(installDir, { recursive: true });

  const totalBytes = plan.downloadBytes;
  const totalFiles = plan.toDownload.length;
  let downloadedBytes = 0;
  let completedFiles = 0;

  if (totalFiles > 0) {
    report({
      phase: "downloading",
      message: `Downloading update (${totalFiles} files)...`,
      downloadedBytes: 0,
      totalBytes,
      completedFiles: 0,
      totalFiles,
      build: remote.build,
    });

    // Largest files first so big assets keep high-bandwidth links busy while small files fill the gaps.
    const queue = [...plan.toDownload].sort((a, b) => b.bytes - a.bytes);
    const concurrency = Math.max(1, Math.min(options.concurrency ?? 16, queue.length));

    const worker = async (): Promise<void> => {
      for (let entry = queue.shift(); entry; entry = queue.shift()) {
        const target = resolveManifestTarget(installDir, entry.path);
        if (!target)
          throw new Error(`Unsafe manifest path: ${entry.path}`);

        const data = await fetchFileBytes(fetchFn, remoteFileUrl(options.updateUrl, entry.path), entry.path, options.signal);
        const actualHash = createHash("sha256").update(data).digest("hex");
        if (actualHash !== entry.sha256)
          throw new Error(`Checksum mismatch for ${entry.path} (expected ${entry.sha256.slice(0, 12)}, got ${actualHash.slice(0, 12)}).`);

        await mkdir(path.dirname(target), { recursive: true });
        const tmpPath = `${target}.tmp.${randomBytes(6).toString("hex")}`;
        try {
          await writeFile(tmpPath, data);
          await rename(tmpPath, target);
        } catch (err) {
          await unlink(tmpPath).catch(() => {});
          throw err;
        }

        downloadedBytes += data.byteLength;
        completedFiles++;
        report({
          phase: "downloading",
          message: `Downloading update (${completedFiles}/${totalFiles})...`,
          downloadedBytes,
          totalBytes,
          completedFiles,
          totalFiles,
          build: remote.build,
        });
      }
    };

    await Promise.all(Array.from({ length: concurrency }, worker));
  }

  let deletedFiles = 0;
  if (plan.toDelete.length > 0) {
    report({
      phase: "cleaning",
      message: "Cleaning up old files...",
      downloadedBytes,
      totalBytes,
      completedFiles,
      totalFiles,
      build: remote.build,
    });
    for (const rel of plan.toDelete) {
      const target = resolveManifestTarget(installDir, rel);
      if (!target || !existsSync(target))
        continue;
      rmSync(target, { force: true });
      pruneEmptyParents(installDir, target);
      deletedFiles++;
    }
  }

  // Persist the manifest only after every file is verified and swapped into place.
  const manifestTarget = path.join(installDir, DESKTOP_MANIFEST_NAME);
  const manifestTmp = `${manifestTarget}.tmp.${randomBytes(6).toString("hex")}`;
  writeFileSync(manifestTmp, JSON.stringify(remote, null, 2) + "\n", "utf8");
  renameSync(manifestTmp, manifestTarget);

  report({
    phase: "ready",
    message: "Update complete.",
    downloadedBytes,
    totalBytes,
    completedFiles,
    totalFiles,
    build: remote.build,
  });

  return {
    clientDir: installDir,
    build: remote.build,
    offline: false,
    updated: completedFiles > 0 || deletedFiles > 0,
    downloadedFiles: completedFiles,
    deletedFiles,
  };
}
