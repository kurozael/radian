import { Language } from "../core/language.ts";
import { AssetDownloads } from "../resources/downloads.ts";
import { LoadingScreen } from "./loading-screen.ts";
import type { BootApi, BootConfig, BootSegment, BootView } from "./boot-types.ts";

/** Options for {@link BootScreen.settle}. */
export interface BootScreenOptions {
  /** Resolves when the game's first view is built (its client entry's say-so); waited on first. */
  ready?: Promise<unknown> | null;
  /** How long nothing may be downloading or loading before the view counts as resident (default 500 ms). */
  quietMs?: number;
  /** Give up waiting after this long and show the game anyway (default 90 s). */
  timeoutMs?: number;
  /** Loads still in flight outside the download tracker (the renderer's texture and mesh queues). */
  pending?: () => number;
}

/** A shortest time the finished bar is shown before the screen fades, so the finish reads. */
const COMPLETE_FLASH_MS = 450;

/** Wait `ms` milliseconds. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wait for the next animation frame (or a short timer where there are none). */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => resolve()) : setTimeout(resolve, 16)));
}

/**
 * The boot and download screen over the page (the browser's half of the engine's loading screen): the inline boot script
 * puts it up from the first paint and downloads the bundle; this takes it over once the engine runs and draws the
 * engine's {@link LoadingScreen} state into it every frame (title, the file being fetched, one bar segment per kind
 * of download with bytes, speed and time left, errors with Retry) until the game's first view is resident.
 */
export class BootScreen {
  /** The page's boot screen once {@link attach} ran, or null (no boot screen: the editor, tests, samples). */
  static current: BootScreen | null = null;

  /**
   * The page's build stamp from its boot config (`2026.12.10-090000`, or `dev`), kept after the screen hides so the
   * game can show players which build they run; null on a page without a boot screen.
   */
  static build: string | null = null;

  /** {@link LoadingScreen.version} at the last draw. */
  private drawnVersion = -1;

  /** When the last draw was (`performance.now()`). */
  private drawnAt = 0;

  /** Whether the finish is being shown. */
  private complete = false;

  /** Whether {@link hide} ran. */
  private hidden = false;

  /** When the engine took the screen over. */
  private readonly attachedAt = performance.now();

  /** Last `(title|subtitle)` seen in {@link view}, for elapsed-time feedback on slow non-download steps. */
  private lastStageKey = "";

  /** `performance.now()` when {@link lastStageKey} first appeared. */
  private stageSince = performance.now();

  private constructor(private readonly api: BootApi) {}

  /**
   * Take over the page's boot screen: shows {@link LoadingScreen}, counts what the boot loader already downloaded
   * and starts drawing. Returns null when the page has none.
   */
  static attach(): BootScreen | null {
    if (BootScreen.current)
      return BootScreen.current;

    const api = (globalThis as { __vastBoot?: BootApi }).__vastBoot;
    if (!api || !api.visible)
      return null;

    const screen = new BootScreen(api);
    BootScreen.current = screen;
    BootScreen.build = typeof screen.config.build === "string" ? screen.config.build : null;
    LoadingScreen.isVisible = true;
    LoadingScreen.title = "#boot.status.starting";
    if (api.loaded)
      LoadingScreen.addEarlyDownload("code", api.loaded.bytes, api.loaded.files);

    api.onRetry = () => LoadingScreen.error?.retry?.();
    LoadingScreen.onStatusChange = () => screen.refresh();
    screen.draw();
    screen.loop();
    return screen;
  }

  /** The page's boot config. */
  get config(): BootConfig {
    return this.api.config;
  }

  /** The player's language, chosen by the boot script. */
  get language(): string {
    return this.api.language;
  }

  /** Whether the screen is still up. */
  get visible(): boolean {
    return !this.hidden && this.api.visible;
  }

  /** What the boot loader fetched before the engine ran, or null (dev). */
  get loaded(): BootApi["loaded"] {
    return this.api.loaded;
  }

  /** Milliseconds since the boot script started. */
  get elapsedMs(): number {
    return performance.now() - this.api.startedAt;
  }

  /**
   * A `#token` in the player's language (the boot phrases first, then the game's loaded phrase tables), or plain
   * text as written.
   */
  text(value: string, args?: Record<string, string | number>): string {
    if (!value.startsWith("#"))
      return value;

    const token = value.slice(1);
    const boot = this.api.phrase(token, args);
    if (boot !== token)
      return boot;

    return Language.has(token) ? Language.getPhrase(token, args) : token;
  }

  /**
   * Wait until the game's first view is resident: `ready` (the client entry's first view is built), then until nothing
   * has been downloading or loading for `quietMs`, web fonts have loaded and the page's images have decoded, so the
   * screen lifts onto a finished picture instead of pop-in. Gives up after `timeoutMs`.
   */
  async settle(options: BootScreenOptions = {}): Promise<void> {
    const quietMs = options.quietMs ?? 500;
    const deadline = performance.now() + (options.timeoutMs ?? 90_000);
    const remaining = () => Math.max(0, deadline - performance.now());

    if (options.ready)
      await Promise.race([options.ready.catch(() => {}), delay(remaining())]);

    LoadingScreen.title = "#boot.status.world";
    LoadingScreen.version++;
    // A couple of frames so the view draws and asks for what it needs.
    await nextFrame();
    await nextFrame();

    let quietSince = performance.now();
    while (performance.now() < deadline) {
      const busy = !AssetDownloads.idle || (options.pending?.() ?? 0) > 0 || this.pendingImages() > 0;
      const now = performance.now();
      if (busy)
        quietSince = now;
      else if (now - Math.max(quietSince, AssetDownloads.idleSince) >= quietMs)
        break;

      await nextFrame();
    }

    const fonts = (globalThis as { document?: { fonts?: { ready: Promise<unknown> } } }).document?.fonts;
    if (fonts)
      await Promise.race([fonts.ready, delay(remaining())]);
  }

  /** Flash the finished bar, then fade the screen out; resolves once it is gone. */
  async hide(): Promise<void> {
    if (this.hidden)
      return;

    this.hidden = true;
    this.complete = true;
    LoadingScreen.onStatusChange = null;
    this.draw();
    await delay(COMPLETE_FLASH_MS);
    LoadingScreen.isVisible = false;
    await this.api.hide();
    if (BootScreen.current === this)
      BootScreen.current = null;
  }

  /** Redraw immediately if the screen is still visible (called when status text or errors change). */
  refresh(): void {
    if (this.hidden || !this.api.visible)
      return;

    this.draw();
  }

  /** Draw every frame while visible, only when something changed (or twice a second for speed and time left). */
  private loop(): void {
    const tick = () => {
      if (this.hidden || !this.api.visible)
        return;

      const now = performance.now();
      if (LoadingScreen.version !== this.drawnVersion || now - this.drawnAt > 500)
        this.draw();

      requestAnimationFrame(tick);
    };

    requestAnimationFrame(tick);
  }

  /** Build the view from {@link LoadingScreen} and hand it to the page's screen. */
  private draw(): void {
    this.drawnVersion = LoadingScreen.version;
    this.drawnAt = performance.now();
    this.api.render(this.view());
  }

  /** What the screen shows now. */
  view(): BootView {
    const error = LoadingScreen.error;
    if (error) {
      return {
        status: "", detail: "", fraction: null, segments: [], bytes: 0, totalBytes: 0, mbps: 0, etaSeconds: null, complete: false,
        error: { kind: error.kind, title: this.text(error.title), message: this.text(error.message), detail: error.detail ?? "", retry: !!error.retry },
      };
    }

    const downloads = LoadingScreen.downloads;
    const downloading = downloads.some((d) => !d.isComplete);
    const status = this.text(LoadingScreen.tasks[0]?.title ?? LoadingScreen.title);

    let detail = LoadingScreen.subtitle ? this.text(LoadingScreen.subtitle) : "";
    if (!detail && downloading)
      detail = this.downloadDetail(downloads);

    if (this.complete) {
      return { status, detail: "", fraction: 1, segments: [{ share: 1, fraction: 1, done: true }], bytes: 0, totalBytes: 0, mbps: 0, etaSeconds: null, error: null, complete: true };
    }

    if (!downloading) {
      const step = LoadingScreen.stepFraction;
      const stageKey = `${status}\0${detail}`;
      const now = performance.now();
      if (stageKey !== this.lastStageKey) {
        this.lastStageKey = stageKey;
        this.stageSince = now;
      }
      const elapsedSec = Math.floor((now - this.stageSince) / 1000);
      let shownDetail = detail;
      if (elapsedSec >= 4) {
        if (detail) {
          const formatted = this.text("#boot.connecting.detail_elapsed", { Detail: detail, Seconds: elapsedSec });
          shownDetail = formatted !== "boot.connecting.detail_elapsed" ? formatted : `${detail} (${elapsedSec}s)`;
        } else {
          const fallback = this.text("#boot.connecting.still_working", { Seconds: elapsedSec });
          shownDetail = fallback !== "boot.connecting.still_working" ? fallback : `${elapsedSec}s`;
        }
      }
      return { status, detail: shownDetail, fraction: step, segments: [], bytes: 0, totalBytes: 0, mbps: 0, etaSeconds: null, error: null, complete: false };
    }

    // Drive a single continuous progress bar from overall download progress so parallel asset categories finishing
    // out of order never leave dark gaps in the middle of the track.
    const totalBytes = downloads.reduce((sum, d) => sum + d.totalSize, 0);
    const bytes = downloads.reduce((sum, d) => sum + Math.min(d.downloaded, d.totalSize), 0);
    const totalFiles = downloads.reduce((sum, d) => sum + d.files, 0);
    const finishedFiles = downloads.reduce((sum, d) => sum + d.finishedFiles, 0);
    const rawFraction = totalBytes > 0
      ? (finishedFiles < totalFiles ? Math.min(0.99, bytes / totalBytes) : bytes / totalBytes)
      : finishedFiles / Math.max(1, totalFiles);
    const fraction = Math.min(1, Math.max(0, rawFraction));
    const segments: BootSegment[] = [{ share: 1, fraction, done: false }];

    const mbps = LoadingScreen.mbps;
    const rate = (mbps * 1_000_000) / 8;
    const left = totalBytes - bytes;
    const rawEta = rate >= 8_000 && left > 0 && performance.now() - this.attachedAt > 1500 ? left / rate : null;
    const etaSeconds = rawEta !== null && rawEta <= 600 ? rawEta : null;
    return { status, detail, fraction, segments, bytes, totalBytes, mbps, etaSeconds, error: null, complete: false };
  }

  /**
   * Player-friendly subtitle for active asset downloads: shows the localized asset category (e.g. "Models",
   * "Textures", "Game Data") and file count when multiple files are queued, never raw asset filenames or extensions.
   */
  private downloadDetail(downloads: readonly { files: number; finishedFiles: number }[]): string {
    const kindToken = LoadingScreen.latestDownloadTitle;
    const resolvedKind = kindToken ? this.text(kindToken) : "";
    const kindLabel = kindToken && resolvedKind !== kindToken.slice(1) ? resolvedKind : "";

    const totalFiles = downloads.reduce((sum, d) => sum + d.files, 0);
    if (totalFiles > 1) {
      const finishedFiles = downloads.reduce((sum, d) => sum + d.finishedFiles, 0);
      const filesText = this.text("#boot.files", { Done: finishedFiles, Total: totalFiles });
      const resolvedFiles = filesText !== "boot.files" ? filesText : "";
      if (kindLabel && resolvedFiles)
        return `${kindLabel} (${resolvedFiles})`;
      return kindLabel || resolvedFiles;
    }

    return kindLabel;
  }

  /** Images on the page (outside the boot screen) still loading. */
  private pendingImages(): number {
    const doc = (globalThis as { document?: Document }).document;
    if (!doc)
      return 0;

    let pending = 0;
    for (const image of Array.from(doc.images)) {
      if (!image.complete && image.src && !image.closest("#vast-boot"))
        pending++;
    }

    return pending;
  }
}
