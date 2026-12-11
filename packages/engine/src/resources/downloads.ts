/**
 * What the runtime is downloading: every asset fetch the browser makes (the asset provider's reads, the renderer's
 * texture and mesh loads, prefetches) reports here, so loading screens can show real progress in bytes and files
 * and know when the world has finished streaming. engine tracks package downloads for its loading screen the same way
 * (`LoadingScreen.TrackDownload`); here the unit is one file.
 */

/** What a download is, which loading screens group into one bar segment each. */
export type DownloadKind = "code" | "data" | "textures" | "meshes" | "audio" | "fonts" | "images" | "other";

/** Every kind, in the order loading screens list them. */
export const DOWNLOAD_KINDS: readonly DownloadKind[] = ["code", "data", "textures", "meshes", "audio", "fonts", "images", "other"];

/** Extension to kind, for {@link AssetDownloads.kindOf}. */
const KIND_BY_EXTENSION: Readonly<Record<string, DownloadKind>> = {
  ".js": "code",
  ".mjs": "code",
  ".css": "code",
  ".wasm": "code",
  ".json": "data",
  ".prefab": "data",
  ".scene": "data",
  ".model": "data",
  ".mat": "data",
  ".sound": "data",
  ".item": "data",
  ".ktx2": "textures",
  ".glb": "meshes",
  ".wav": "audio",
  ".mp3": "audio",
  ".ogg": "audio",
  ".ttf": "fonts",
  ".otf": "fonts",
  ".woff": "fonts",
  ".woff2": "fonts",
  ".png": "images",
  ".jpg": "images",
  ".jpeg": "images",
  ".webp": "images",
  ".svg": "images",
};

/** A fetch that failed: `status` is the HTTP status, or 0 when the network itself failed (offline, reset, DNS). */
export class AssetFetchError extends Error {
  /**
   * @param status HTTP status, 0 for a network failure.
   * @param path What was being fetched.
   * @param message Description.
   */
  constructor(
    readonly status: number,
    readonly path: string,
    message: string,
  ) {
    super(message);
    this.name = "AssetFetchError";
  }

  /** Whether trying again might work: the network failed, the server erred or asked to slow down. */
  get transient(): boolean {
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

/** Time source: `performance.now()` where it exists. */
function now(): number {
  return globalThis.performance?.now() ?? Date.now();
}

/** One file being fetched. Created by {@link AssetDownloads.begin}; finish it with {@link end} or {@link fail}. */
export class AssetDownload {
  /** Bytes received so far. */
  bytes = 0;

  /** Whether it is still coming down. */
  state: "active" | "done" | "failed" = "active";

  /** When it started (`performance.now()`). */
  readonly startedAt = now();

  /** When it finished or failed, 0 while active. */
  finishedAt = 0;

  /**
   * @param path Asset path or URL, for loading screens to name.
   * @param kind Which segment it counts towards.
   * @param expectedBytes Size known up front (a manifest entry), 0 when unknown.
   * @param owner The tracker it reports to.
   */
  constructor(
    readonly path: string,
    readonly kind: DownloadKind,
    public expectedBytes: number,
    private readonly owner: AssetDownloadsImpl,
  ) {}

  /** The size to count it as: what is expected, or what arrived when that is more. */
  get size(): number {
    return Math.max(this.expectedBytes, this.bytes);
  }

  /** How far through it is, 0 to 1 (0 while the size is unknown, 1 once done). */
  get fraction(): number {
    if (this.state !== "active")
      return 1;

    return this.expectedBytes > 0 ? Math.min(1, this.bytes / this.expectedBytes) : 0;
  }

  /** Report the bytes received so far (cumulative). */
  progress(bytes: number): void {
    if (this.state !== "active" || bytes <= this.bytes)
      return;

    this.owner.received(this, bytes - this.bytes);
    this.bytes = bytes;
  }

  /** The file arrived; `bytes` is its final size when known (else it counts as its expected size). */
  end(bytes?: number): void {
    if (this.state !== "active")
      return;

    this.progress(bytes ?? Math.max(this.bytes, this.expectedBytes));

    this.state = "done";
    this.finishedAt = now();
    this.owner.finished(this);
  }

  /** The file could not be fetched. */
  fail(): void {
    if (this.state !== "active")
      return;

    this.state = "failed";
    this.finishedAt = now();
    this.owner.finished(this);
  }
}

/** Totals of the downloads since the tracker was last idle (a "batch", like the engine's per-load download list). */
export interface DownloadBatch {
  /** Files started. */
  files: number;
  /** Files finished (done or failed). */
  finishedFiles: number;
  /** Files that failed. */
  failedFiles: number;
  /** Bytes the batch will fetch: each file's expected size, or what arrived when that is more. */
  totalBytes: number;
  /** Bytes received. */
  bytes: number;
}

/** One kind's share of the current batch, for a segmented progress bar. */
export interface DownloadKindSummary extends DownloadBatch {
  /** Which kind. */
  kind: DownloadKind;
}

/** Listener for {@link AssetDownloads.onChange}. */
export type DownloadListener = (download: AssetDownload, event: "begin" | "progress" | "end") => void;

/** The tracker behind {@link AssetDownloads}. */
export class AssetDownloadsImpl {
  /** Downloads in flight. */
  readonly active = new Set<AssetDownload>();

  /** The current batch: everything since the tracker was last idle. */
  readonly batch: DownloadBatch = { files: 0, finishedFiles: 0, failedFiles: 0, totalBytes: 0, bytes: 0 };

  /** Lifetime totals since the page loaded. */
  readonly lifetime: DownloadBatch = { files: 0, finishedFiles: 0, failedFiles: 0, totalBytes: 0, bytes: 0 };

  /** When the last download finished (`performance.now()`), 0 before any; meaningful while {@link idle}. */
  idleSince = 0;

  /** The current batch per kind. */
  private readonly kinds = new Map<DownloadKind, DownloadKindSummary>();

  /** Recent (time, bytes) samples for {@link bitsPerSecond}. */
  private readonly samples: Array<{ time: number; bytes: number }> = [];

  /** Change listeners. */
  private readonly listeners = new Set<DownloadListener>();

  /** Whether nothing is coming down. */
  get idle(): boolean {
    return this.active.size === 0;
  }

  /** How far through the current batch, 0 to 1, by bytes when known, else by files (1 when idle). */
  get batchFraction(): number {
    const batch = this.batch;
    if (batch.files === 0)
      return 1;

    if (batch.totalBytes > 0) {
      let unknown = 0;
      for (const download of this.active)
        if (download.expectedBytes <= 0) unknown++;

      // Files of unknown size count by file until they finish, so the bar never jumps backwards much.
      const byBytes = batch.bytes / batch.totalBytes;
      return unknown === 0 ? Math.min(1, byBytes) : Math.min(byBytes, batch.finishedFiles / batch.files);
    }

    return batch.finishedFiles / batch.files;
  }

  /** Transfer rate over the last second and a half, in bits per second (0 when nothing moved). */
  get bitsPerSecond(): number {
    const cutoff = now() - 1500;
    while (this.samples.length > 0 && this.samples[0].time < cutoff)
      this.samples.shift();

    if (this.samples.length === 0)
      return 0;

    let bytes = 0;
    for (const sample of this.samples)
      bytes += sample.bytes;

    const span = Math.max(250, now() - this.samples[0].time);
    return (bytes * 8 * 1000) / span;
  }

  /** The current batch split by kind, in {@link DOWNLOAD_KINDS} order, kinds with no files left out. */
  byKind(): DownloadKindSummary[] {
    const out: DownloadKindSummary[] = [];
    for (const kind of DOWNLOAD_KINDS) {
      const summary = this.kinds.get(kind);
      if (summary && summary.files > 0)
        out.push(summary);
    }

    return out;
  }

  /** Which kind a path or URL is, by extension (query strings ignored). */
  kindOf(path: string): DownloadKind {
    const clean = path.split(/[?#]/)[0].toLowerCase();
    const dot = clean.lastIndexOf(".");
    return dot >= 0 ? (KIND_BY_EXTENSION[clean.slice(dot)] ?? "other") : "other";
  }

  /**
   * Start tracking a download. A begin while idle starts a new batch. `expectedBytes` is the size when known up front
   * (0 otherwise); `kind` defaults to {@link kindOf} the path.
   */
  begin(path: string, expectedBytes = 0, kind: DownloadKind = this.kindOf(path)): AssetDownload {
    if (this.active.size === 0)
      this.resetBatch();

    const download = new AssetDownload(path, kind, Math.max(0, expectedBytes), this);
    this.active.add(download);
    for (const batch of [this.batch, this.lifetime, this.kindSummary(kind)]) {
      batch.files++;
      batch.totalBytes += download.expectedBytes;
    }

    this.emit(download, "begin");
    return download;
  }

  /**
   * Fetch `url` and track it as `path`, reporting bytes as the body streams in. Resolves with the response body (the
   * whole body is read, so the bytes are counted even when the caller only wants text). Throws on network errors and
   * non-2xx statuses, failing the download.
   */
  async fetch(url: string, path: string, expectedBytes = 0, init?: RequestInit): Promise<{ response: Response; body: ArrayBuffer }> {
    const download = this.begin(path, expectedBytes);
    try {
      let response: Response;
      try {
        response = await fetch(url, init);
      } catch (error) {
        throw new AssetFetchError(0, path, `Network error fetching ${path}: ${error instanceof Error ? error.message : error}`);
      }

      if (!response.ok)
        throw new AssetFetchError(response.status, path, `HTTP ${response.status} for ${path}`);

      if (download.expectedBytes <= 0) {
        // Content-Length is the encoded size, which is what moves over the wire; use it only for the estimate.
        const length = Number(response.headers.get("content-length") ?? 0);
        if (length > 0 && !response.headers.get("content-encoding"))
          this.expect(download, length);
      }

      let body: ArrayBuffer;
      try {
        body = await readBody(response, (bytes) => download.progress(bytes));
      } catch (error) {
        throw new AssetFetchError(0, path, `Network error reading ${path}: ${error instanceof Error ? error.message : error}`);
      }

      download.end(body.byteLength);
      return { response, body };
    } catch (error) {
      download.fail();
      throw error;
    }
  }

  /** Raise a download's expected size once it is known. */
  expect(download: AssetDownload, bytes: number): void {
    if (download.state !== "active" || bytes <= download.expectedBytes)
      return;

    const extra = Math.max(0, bytes - download.size);
    download.expectedBytes = bytes;
    for (const batch of [this.batch, this.lifetime, this.kindSummary(download.kind)])
      batch.totalBytes += extra;
  }

  /** Listen to every begin, progress and end; returns an unsubscribe function. */
  onChange(listener: DownloadListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Forget everything (tests). */
  reset(): void {
    this.active.clear();
    this.resetBatch();
    Object.assign(this.lifetime, { files: 0, finishedFiles: 0, failedFiles: 0, totalBytes: 0, bytes: 0 });
    this.samples.length = 0;
    this.idleSince = 0;
  }

  /** @internal Bytes arrived for a download. */
  received(download: AssetDownload, delta: number): void {
    // Bytes past the expected size grow the total with them, so the bar reaches the end exactly.
    const over = Math.max(0, download.bytes + delta - Math.max(download.expectedBytes, download.bytes));
    for (const batch of [this.batch, this.lifetime, this.kindSummary(download.kind)]) {
      batch.bytes += delta;
      batch.totalBytes += over;
    }

    this.samples.push({ time: now(), bytes: delta });
    if (this.samples.length > 512)
      this.samples.splice(0, this.samples.length - 512);

    this.emit(download, "progress");
  }

  /** @internal A download finished or failed. */
  finished(download: AssetDownload): void {
    if (!this.active.delete(download))
      return;

    // A file that came in under its expected size (or failed part way) stops counting the bytes it never sent.
    const unsent = download.size - download.bytes;
    for (const batch of [this.batch, this.lifetime, this.kindSummary(download.kind)]) {
      batch.totalBytes -= unsent;
      batch.finishedFiles++;
      if (download.state === "failed")
        batch.failedFiles++;
    }

    if (this.active.size === 0)
      this.idleSince = download.finishedAt;

    this.emit(download, "end");
  }

  /** The current batch's summary for one kind, created on first use. */
  private kindSummary(kind: DownloadKind): DownloadKindSummary {
    let summary = this.kinds.get(kind);
    if (!summary) {
      summary = { kind, files: 0, finishedFiles: 0, failedFiles: 0, totalBytes: 0, bytes: 0 };
      this.kinds.set(kind, summary);
    }

    return summary;
  }

  /** Start a new batch. */
  private resetBatch(): void {
    Object.assign(this.batch, { files: 0, finishedFiles: 0, failedFiles: 0, totalBytes: 0, bytes: 0 });
    this.kinds.clear();
  }

  /** Tell the listeners. */
  private emit(download: AssetDownload, event: "begin" | "progress" | "end"): void {
    for (const listener of this.listeners)
      listener(download, event);
  }
}

/** Read a response body to the end, reporting the cumulative byte count as chunks arrive. */
export async function readBody(response: Response, onBytes: (bytes: number) => void): Promise<ArrayBuffer> {
  const reader = response.body?.getReader();
  if (!reader) {
    const body = await response.arrayBuffer();
    onBytes(body.byteLength);
    return body;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done)
      break;

    chunks.push(value);
    total += value.byteLength;
    onBytes(total);
  }

  if (chunks.length === 1)
    return chunks[0].buffer.slice(chunks[0].byteOffset, chunks[0].byteOffset + chunks[0].byteLength) as ArrayBuffer;

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return out.buffer;
}

/** Process-wide download tracker. */
export const AssetDownloads = new AssetDownloadsImpl();
