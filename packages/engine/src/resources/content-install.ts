import { Log } from "../core/log.ts";
import { AssetDownloads, AssetFetchError, readBody, type AssetDownload } from "./downloads.ts";

/**
 * The content install list a published build writes (`@radianengine/build`'s publish step): every file the client can
 * fetch, so the loading screen downloads the whole game before play, like a launcher's update step.
 */
export interface ContentInstallList {
  /** {@link CONTENT_INSTALL_VERSION}. */
  version: number;
  /** Cache Storage cache the service worker answers versioned asset requests from. */
  cache: string;
  /** Asset path and size in bytes, for every asset file the client may fetch. */
  assets: Array<[string, number]>;
  /** Page-relative path and size of the bundle's lazily loaded chunks. */
  static: Array<[string, number]>;
}

/** Install list format version; a client ignores lists of any other version. */
export const CONTENT_INSTALL_VERSION = 1;

/** One file of the install. */
export interface InstallFile {
  /** Absolute URL, exactly as the client requests it (content hash included), which is also its cache key. */
  url: string;
  /** What to show while it downloads (asset path or bundle file). */
  path: string;
  /** Size in bytes (0 when unknown). */
  bytes: number;
}

/**
 * Downloads the install keeps in flight. Each request waits a round trip before its bytes flow, so with about a
 * thousand files the old six left a fast line mostly idle (about 40 Mbps on a 1 Gbps line); sixteen keep it busy
 * without starving the page's own requests.
 */
export const INSTALL_CONCURRENCY = 16;

/** Options for {@link ContentInstall.run}. */
export interface ContentInstallOptions {
  /**
   * Files downloaded at once (default {@link INSTALL_CONCURRENCY}). The install is about a thousand files over one
   * HTTP/2 connection, so its speed is set by how many requests are in flight, not by the connection count.
   */
  concurrency?: number;
  /** Attempts per file before it counts as failed (default 4). */
  attempts?: number;
  /** Called once the files left to download are known (`updating` when some were already installed). */
  onPlan?: (plan: { files: number; bytes: number; installed: number; updating: boolean }) => void;
  /** Called as each file starts downloading, for the loading screen's small print. */
  onFile?: (file: InstallFile) => void;
}

/** What the last install did. */
export interface ContentInstallStats {
  /** Files the build lists. */
  files: number;
  /** Bytes the build lists. */
  bytes: number;
  /** Files already in the cache from an earlier visit. */
  installedFiles: number;
  /** Files downloaded this time. */
  downloadedFiles: number;
  /** Bytes downloaded this time. */
  downloadedBytes: number;
  /** Cached files of older builds removed. */
  removedFiles: number;
  /** How long it took, in milliseconds. */
  ms: number;
  /** Whether the browser granted persistent storage (null when it cannot say). */
  persisted: boolean | null;
  /** Whether a service worker controls the page, so later requests are answered from the cache. */
  controlled: boolean;
}

/** The device has too little storage for the files left to download. */
export class InstallStorageError extends Error {
  /**
   * @param needed Bytes the install still has to store.
   * @param available Bytes the browser says it may still use.
   */
  constructor(
    readonly needed: number,
    readonly available: number,
  ) {
    super(`The game needs ${(needed / 1e6).toFixed(0)} MB of storage and ${(Math.max(0, available) / 1e6).toFixed(0)} MB is available`);
    this.name = "InstallStorageError";
  }
}

/** Some files could not be downloaded after every attempt. */
export class InstallFailedError extends Error {
  /**
   * @param failed The files that failed, with why.
   */
  constructor(readonly failed: Array<{ path: string; reason: string }>) {
    super(`${failed.length} file${failed.length === 1 ? "" : "s"} could not be downloaded (${failed[0]?.path}: ${failed[0]?.reason})`);
    this.name = "InstallFailedError";
  }
}

/** The part of a Cache Storage cache the install uses (declared here: the engine also builds without DOM types). */
interface InstallCache {
  /** Every stored request. */
  keys(): Promise<ReadonlyArray<{ url: string }>>;
  /** Store a response. */
  put(url: string, response: Response): Promise<void>;
  /** Remove a stored request. */
  delete(request: { url: string }): Promise<boolean>;
}

/** The browser APIs the install uses, each missing outside a secure browser page. */
interface InstallGlobals {
  /** Cache Storage. */
  caches?: { open(name: string): Promise<InstallCache> };
  /** Storage quota and persistence, and the service worker container. */
  navigator?: {
    storage?: { persist?(): Promise<boolean>; persisted?(): Promise<boolean>; estimate?(): Promise<{ quota?: number; usage?: number }> };
    serviceWorker?: { controller: unknown; addEventListener(type: "controllerchange", listener: () => void, options: { once: boolean }): void };
  };
}

/** The browser APIs, as far as they exist. */
const browser = globalThis as unknown as InstallGlobals;

/** Wait `ms` milliseconds. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Whether `url` uses an HTTP(S) scheme supported by browser Cache Storage (`Cache.put` rejects custom schemes). */
function isCacheableUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** Cache key (relative to the game's origin) recording that an install finished on this device. */
const INSTALLED_MARKER = "/__vast-installed";

/** Storage headroom kept free beyond the install itself (the browser's own bookkeeping, saves). */
const STORAGE_MARGIN_BYTES = 64 * 1024 * 1024;

/**
 * The content install: before play, download every file of the published build into Cache Storage (the cache the
 * service worker answers versioned requests from), so nothing streams in once the game starts and later loads need
 * no network. Files are keyed by their content-hashed URLs: a later visit downloads only files whose hash changed,
 * and a closed tab resumes where it stopped (each file is stored as soon as it arrives). Failed files are retried, then
 * reported so the loading screen can offer Retry rather than start with files missing. Progress goes through
 * {@link AssetDownloads}, so the loading screen shows bytes, speed, time left and file counts.
 */
class ContentInstallImpl {
  /**
   * Request header marking the install's own downloads, which the service worker passes to the network instead of
   * answering them itself. Mirrored in tools/build/publish-client.mjs.
   */
  readonly header = "x-vast-install";

  /** Whether an install finished this session (everything is local). */
  complete = false;

  /** What the last install did. */
  stats: ContentInstallStats | null = null;

  /** The files `list` names, as absolute URLs: assets through `assetUrl` (the provider's URL), bundle files from the page. */
  files(list: ContentInstallList, assetUrl: (path: string) => string, base: string): InstallFile[] {
    const out: InstallFile[] = [];
    for (const [path, bytes] of list.assets)
      out.push({ url: new URL(assetUrl(path), base).href, path, bytes });
    for (const [path, bytes] of list.static)
      out.push({ url: new URL(path, base).href, path, bytes });
    return out;
  }

  /**
   * Install `files` into the cache `cacheName`: skip what is there, check storage, download the rest a few at a time
   * (each retried with a growing pause), store each as it arrives, then drop cached files no longer listed. Throws
   * {@link InstallStorageError} when the device is short of room and {@link InstallFailedError} when files failed
   * (after the others finished, so a retry has less to do). Without Cache Storage it does nothing.
   */
  async run(files: InstallFile[], cacheName: string, options: ContentInstallOptions = {}): Promise<ContentInstallStats> {
    const started = performance.now();
    const stats: ContentInstallStats = { files: files.length, bytes: files.reduce((sum, f) => sum + f.bytes, 0), installedFiles: 0, downloadedFiles: 0, downloadedBytes: 0, removedFiles: 0, ms: 0, persisted: null, controlled: false };
    this.stats = stats;
    if (files.length > 0 && !isCacheableUrl(files[0].url)) {
      stats.installedFiles = files.length;
      stats.ms = performance.now() - started;
      this.complete = true;
      options.onPlan?.({ files: 0, bytes: 0, installed: files.length, updating: false });
      Log.info(`[Install] Skipping Cache Storage for local scheme (${new URL(files[0].url).protocol}); ${files.length} files are already local`);
      return stats;
    }

    if (!browser.caches) {
      Log.warning("[Install] Cache Storage is unavailable (an insecure page?): the game streams its files instead");
      return stats;
    }

    const cache = await browser.caches.open(cacheName);
    const cached = new Set((await cache.keys()).map((request) => request.url));
    const missing = files.filter((file) => !cached.has(file.url));
    stats.installedFiles = files.length - missing.length;
    const needed = missing.reduce((sum, f) => sum + f.bytes, 0);
    // An earlier install finished on this device: this one is an update. (The service worker may already have cached
    // a few files the page asked for on a first visit, which does not make it one.)
    const marker = new URL(INSTALLED_MARKER, files[0]?.url ?? "http://localhost/").href;
    options.onPlan?.({ files: missing.length, bytes: needed, installed: stats.installedFiles, updating: cached.has(marker) });

    stats.persisted = await this.persist();
    if (missing.length > 0)
      await this.checkStorage(needed);

    // Every download is tracked from the start, so the loading screen shows the whole install's size and time left.
    // Largest first: the big textures keep the line full while the many small files fill the gaps between them, and
    // the install never ends waiting on one large file that started last.
    const queue = [...missing].sort((a, b) => b.bytes - a.bytes).map((file) => ({ file, download: AssetDownloads.begin(file.path, file.bytes) }));
    const failed: Array<{ path: string; reason: string }> = [];
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        try {
          options.onFile?.(next.file);
          await this.install(cache, next.file, next.download, Math.max(1, options.attempts ?? 4));
          stats.downloadedFiles++;
          stats.downloadedBytes += next.file.bytes;
        } catch (error) {
          next.download.fail();
          failed.push({ path: next.file.path, reason: error instanceof Error ? error.message : String(error) });
        }
      }
    };

    await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? INSTALL_CONCURRENCY) }, worker));
    if (failed.length > 0)
      throw new InstallFailedError(failed);

    // Files of older builds are never asked for again.
    await cache.put(marker, new Response("installed", { headers: { "Content-Type": "text/plain" } }));
    const current = new Set([...files.map((file) => file.url), marker]);
    for (const request of await cache.keys()) {
      if (!current.has(request.url) && (await cache.delete(request)))
        stats.removedFiles++;
    }

    stats.controlled = await this.waitForController();
    stats.ms = performance.now() - started;
    this.complete = true;
    Log.info(`[Install] ${stats.downloadedFiles} files (${(stats.downloadedBytes / 1e6).toFixed(1)} MB) downloaded, ${stats.installedFiles} already installed, ${stats.removedFiles} old removed in ${(stats.ms / 1000).toFixed(1)} s${stats.persisted === false ? " (storage not persistent)" : ""}`);
    return stats;
  }

  /** Download one file (retrying transient failures), check its size and store it. */
  private async install(cache: InstallCache, file: InstallFile, download: AssetDownload, attempts: number): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await this.fetchFile(file);
        let body: ArrayBuffer;
        try {
          body = await readBody(response, (bytes) => download.progress(Math.min(bytes, file.bytes || bytes)));
        } catch (error) {
          throw new AssetFetchError(0, file.path, `Network error reading ${file.path}: ${error instanceof Error ? error.message : error}`);
        }
        if (file.bytes > 0 && body.byteLength !== file.bytes)
          throw new AssetFetchError(0, file.path, `${file.path} arrived with ${body.byteLength} of ${file.bytes} bytes`);

        const headers = { "Content-Type": response.headers.get("content-type") ?? "application/octet-stream", "Content-Length": String(body.byteLength) };
        await cache.put(file.url, new Response(body, { status: 200, headers }));
        download.end(body.byteLength);
        return;
      } catch (error) {
        // Only retry genuine network/HTTP transient errors, never non-transient Cache Storage errors (e.g. unsupported scheme or quota).
        const transient = error instanceof AssetFetchError ? error.transient : false;
        if (!transient || attempt >= attempts)
          throw error;

        await delay(500 * attempt * attempt);
      }
    }
  }

  /** Fetch one file past the service worker, failing on HTTP errors. */
  private async fetchFile(file: InstallFile): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(file.url, { headers: { [this.header]: "1" }, priority: "high" } as RequestInit);
    } catch (error) {
      throw new AssetFetchError(0, file.path, `Network error fetching ${file.path}: ${error instanceof Error ? error.message : error}`);
    }

    if (!response.ok)
      throw new AssetFetchError(response.status, file.path, `HTTP ${response.status} for ${file.path}`);

    return response;
  }

  /** Ask the browser not to evict the cache under storage pressure; null when it cannot say. */
  private async persist(): Promise<boolean | null> {
    const storage = browser.navigator?.storage;
    try {
      if (!storage?.persist)
        return null;

      return (await storage.persisted?.()) || (await storage.persist());
    } catch {
      return null;
    }
  }

  /** Throw {@link InstallStorageError} when the browser's quota leaves too little room for `needed` bytes. */
  private async checkStorage(needed: number): Promise<void> {
    const storage = browser.navigator?.storage;
    let estimate: { quota?: number; usage?: number } | undefined;
    try {
      estimate = await storage?.estimate?.();
    } catch {
      return;
    }

    if (!estimate?.quota)
      return;

    const available = estimate.quota - (estimate.usage ?? 0);
    if (available < needed + STORAGE_MARGIN_BYTES)
      throw new InstallStorageError(needed, available);
  }

  /**
   * Wait (briefly) for the service worker to control the page, so the game's requests are answered from the cache;
   * on a first visit it takes over once it activates. Resolves with whether it does.
   */
  private async waitForController(): Promise<boolean> {
    const container = browser.navigator?.serviceWorker;
    if (!container)
      return false;

    if (container.controller)
      return true;

    await Promise.race([new Promise<void>((resolve) => container.addEventListener("controllerchange", () => resolve(), { once: true })), delay(5000)]);
    return !!container.controller;
  }

  /** Forget the session's install (tests). */
  reset(): void {
    this.complete = false;
    this.stats = null;
  }
}

/** Process-wide content install. */
export const ContentInstall = new ContentInstallImpl();
