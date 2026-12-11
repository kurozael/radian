import { AssetDownloads, AssetFetchError, DOWNLOAD_KINDS, type AssetDownload, type DownloadKind } from "../resources/downloads.ts";

/**
 * One kind of file coming down for the load under way: the engine's `Menu.LoadingDownload`, one per kind of file (code,
 * data, textures, models, sounds...) rather than per package, so a loading screen can draw one bar segment each.
 */
export class LoadingDownload {
  /** Bytes it will fetch: expected sizes, or what arrived when more. */
  totalSize = 0;
  /** Bytes received. */
  downloaded = 0;
  /** Files started. */
  files = 0;
  /** Files finished. */
  finishedFiles = 0;

  /**
   * @param ident The kind of file.
   * @param title Its name for the screen, a `#token`.
   */
  constructor(
    readonly ident: DownloadKind,
    readonly title: string,
  ) {}

  /** Every file of it has arrived. */
  get isComplete(): boolean {
    return this.files > 0 && this.finishedFiles >= this.files;
  }

  /** How far through it is, 0 to 1: by bytes when sizes are known, else by files. */
  get fraction(): number {
    if (this.isComplete)
      return 1;

    if (this.totalSize > 0)
      return Math.min(1, this.downloaded / this.totalSize);

    return this.files > 0 ? this.finishedFiles / this.files : 0;
  }
}

/** A task the load waits on (engine `LoadingContext`). */
export class LoadingContext {
  /** Whether it has finished. */
  isCompleted = false;

  /**
   * @param title What it is, shown while it runs (a `#token` or text).
   * @param task The work.
   */
  constructor(
    readonly title: string,
    readonly task: Promise<unknown>,
  ) {
    void task.then(
      () => (this.isCompleted = true),
      () => (this.isCompleted = true),
    );
  }
}

/** Something that stopped the load, shown in place of progress until it is retried. */
export interface LoadingError {
  /**
   * `network`: a download failed and retrying may work; `storage`: the device is short of room for the game's files;
   * `webgpu`: the browser cannot render; `fatal`: anything else.
   */
  kind: "network" | "storage" | "webgpu" | "server" | "fatal";
  /** Heading (a `#token` or text). */
  title: string;
  /** What happened and what to do (a `#token` or text). */
  message: string;
  /** Technical detail under the message (the error's own text). */
  detail?: string;
  /** Called by the screen's Retry button; no button without it. */
  retry?: () => void;
}

/** Phrase token for a download kind's segment. */
function kindTitle(kind: DownloadKind): string {
  return `#boot.download.${kind}`;
}

/**
 * The engine's loading screen state (engine `Sandbox.LoadingScreen`): whether it is up, its title and subtitle, the
 * downloads of the load under way and the tasks it waits on. Data only: the browser's {@link BootScreen} draws it over
 * the page, and game code reads or sets it the way engine games do. Downloads are counted from the moment it is shown
 * until it hides, like the engine's per-load download list.
 */
export class LoadingScreen {
  /** Backing field for {@link title}. */
  private static _title = "#boot.status.starting";

  /** Backing field for {@link subtitle}. */
  private static _subtitle = "";

  /** Backing field for {@link stepFraction}. */
  private static _stepFraction: number | null = null;

  /**
   * Optional hook invoked whenever {@link title}, {@link subtitle}, {@link stepFraction}, or {@link error} changes
   * so {@link BootScreen} can repaint immediately even if `requestAnimationFrame` is momentarily paused.
   */
  static onStatusChange: (() => void) | null = null;

  /** A title to show (a `#token` or text). */
  static get title(): string {
    return LoadingScreen._title;
  }

  static set title(value: string) {
    if (LoadingScreen._title === value)
      return;

    LoadingScreen._title = value;
    LoadingScreen.version++;
    LoadingScreen.onStatusChange?.();
  }

  /** A subtitle to show under the title, e.g. the file being loaded. Empty to show the latest download's name. */
  static get subtitle(): string {
    return LoadingScreen._subtitle;
  }

  static set subtitle(value: string) {
    if (LoadingScreen._subtitle === value)
      return;

    LoadingScreen._subtitle = value;
    LoadingScreen.version++;
    LoadingScreen.onStatusChange?.();
  }

  /** A URL to show as the background image, or null for the project's own. */
  static media: string | null = null;

  /**
   * How far through the step in {@link title} it is, 0 to 1, for a bar while nothing is downloading (compiling,
   * building the world). Null when the step cannot say.
   */
  static get stepFraction(): number | null {
    return LoadingScreen._stepFraction;
  }

  static set stepFraction(value: number | null) {
    if (LoadingScreen._stepFraction === value)
      return;

    LoadingScreen._stepFraction = value;
    LoadingScreen.version++;
    LoadingScreen.onStatusChange?.();
  }

  /** What stopped the load, or null while it is going. */
  static error: LoadingError | null = null;

  /** Bumped on every change, so screens redraw only when something moved. */
  static version = 0;

  /** Whether the screen is up. */
  private static visible = false;

  /** Downloads seen since the screen was shown. */
  private static readonly seen = new Set<AssetDownload>();

  /** Bytes and files fetched before the engine ran (the boot loader's script downloads), per kind. */
  private static readonly early = new Map<DownloadKind, { bytes: number; files: number }>();

  /** Tasks the load waits on. */
  private static readonly taskList: LoadingContext[] = [];

  /** {@link downloads} as last built, and the version it was built at. */
  private static cache: { version: number; downloads: LoadingDownload[] } = { version: -1, downloads: [] };

  /** The latest download to start while visible, for the subtitle. */
  private static latest: AssetDownload | null = null;

  /** Whether the screen is up. Showing or hiding it starts a new download list. */
  static get isVisible(): boolean {
    return LoadingScreen.visible;
  }

  static set isVisible(value: boolean) {
    if (LoadingScreen.visible === value)
      return;

    LoadingScreen.visible = value;
    LoadingScreen.seen.clear();
    LoadingScreen.early.clear();
    LoadingScreen.latest = null;
    if (value) {
      // Whatever is already in flight belongs to this load.
      for (const download of AssetDownloads.active)
        LoadingScreen.seen.add(download);
    } else {
      LoadingScreen._stepFraction = null;
      LoadingScreen.error = null;
      LoadingScreen.taskList.length = 0;
      LoadingScreen.onStatusChange = null;
    }

    LoadingScreen.version++;
  }

  /** Everything coming down for this load, one entry per kind of file that has any, in a fixed order. */
  static get downloads(): readonly LoadingDownload[] {
    if (LoadingScreen.cache.version === LoadingScreen.version)
      return LoadingScreen.cache.downloads;

    const byKind = new Map<DownloadKind, LoadingDownload>();
    const entry = (kind: DownloadKind) => {
      let download = byKind.get(kind);
      if (!download) {
        download = new LoadingDownload(kind, kindTitle(kind));
        byKind.set(kind, download);
      }

      return download;
    };

    for (const [kind, early] of LoadingScreen.early) {
      const download = entry(kind);
      download.files += early.files;
      download.finishedFiles += early.files;
      download.totalSize += early.bytes;
      download.downloaded += early.bytes;
    }

    for (const file of LoadingScreen.seen) {
      // Failed attempts are excluded so retrying a failed batch does not double-count total bytes.
      if (file.state === "failed")
        continue;

      const download = entry(file.kind);
      download.files++;
      if (file.state !== "active")
        download.finishedFiles++;

      download.downloaded += file.bytes;
      download.totalSize += file.state === "active" ? file.size : file.bytes;
    }

    const downloads = DOWNLOAD_KINDS.map((kind) => byKind.get(kind)).filter((d): d is LoadingDownload => !!d && d.files > 0);
    LoadingScreen.cache = { version: LoadingScreen.version, downloads };
    return downloads;
  }

  /** The tasks the load is waiting on. */
  static get tasks(): readonly LoadingContext[] {
    return LoadingScreen.taskList.filter((task) => !task.isCompleted);
  }

  /** The name of the newest file still coming down, or of the last one to start, for diagnostics. */
  static get latestDownload(): string {
    const latest = LoadingScreen.latest;
    if (!latest)
      return "";

    const path = latest.path.split(/[?#]/)[0];
    return path.slice(path.lastIndexOf("/") + 1);
  }

  /**
   * Localized category token (`#boot.download.<kind>`) for the newest active download (falling back to the last
   * download to start), so loading screens show player-friendly categories instead of raw asset filenames/extensions.
   */
  static get latestDownloadTitle(): string {
    let current: AssetDownload | null = LoadingScreen.latest;
    if (!current || current.state !== "active") {
      for (const file of LoadingScreen.seen) {
        if (file.state === "active" && (!current || current.state !== "active" || file.startedAt >= current.startedAt))
          current = file;
      }
    }
    return current ? kindTitle(current.kind) : "";
  }

  /** Transfer rate right now, in megabits a second. */
  static get mbps(): number {
    return AssetDownloads.bitsPerSecond / 1_000_000;
  }

  /** Count bytes fetched before the engine started (the page's own script and stylesheet downloads) as finished. */
  static addEarlyDownload(kind: DownloadKind, bytes: number, files: number): void {
    if (!LoadingScreen.visible || files <= 0)
      return;

    const early = LoadingScreen.early.get(kind) ?? { bytes: 0, files: 0 };
    early.bytes += Math.max(0, bytes);
    early.files += files;
    LoadingScreen.early.set(kind, early);
    LoadingScreen.version++;
  }

  /** Wait on `task` as part of the load, showing `title` while it is the oldest one running (engine `AddLoadingTask`). */
  static addTask(title: string, task: Promise<unknown>): LoadingContext {
    const context = new LoadingContext(title, task);
    LoadingScreen.taskList.push(context);
    LoadingScreen.version++;
    void task.finally(() => LoadingScreen.version++).catch(() => {});
    return context;
  }

  /**
   * Run one step of the load under `title`. A download failing for a reason that may pass (the network dropped,
   * the server erred) shows the network error with a Retry button and runs the step again once it is pressed; any
   * other error is thrown.
   */
  static async step<T>(title: string, work: () => Promise<T>): Promise<T> {
    for (;;) {
      LoadingScreen.title = title;
      LoadingScreen.version++;
      try {
        return await work();
      } catch (error) {
        if (!LoadingScreen.isTransient(error))
          throw error;

        await LoadingScreen.waitForRetry({
          kind: "network",
          title: "#boot.error.network.title",
          message: "#boot.error.network.message",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /** Show `error` with a Retry button and resolve when it is pressed (the error clears then). */
  static waitForRetry(error: Omit<LoadingError, "retry">): Promise<void> {
    return new Promise((resolve) => {
      LoadingScreen.fail({
        ...error,
        retry: () => {
          LoadingScreen.clearError();
          resolve();
        },
      });
    });
  }

  /** Show an error in place of progress. */
  static fail(error: LoadingError): void {
    LoadingScreen.error = error;
    LoadingScreen.version++;
    LoadingScreen.onStatusChange?.();
  }

  /** Clear the error and drop failed downloads so retries report accurate totals. */
  static clearError(): void {
    for (const file of LoadingScreen.seen) {
      if (file.state === "failed")
        LoadingScreen.seen.delete(file);
    }
    LoadingScreen.error = null;
    LoadingScreen.version++;
    LoadingScreen.onStatusChange?.();
  }

  /** Whether an error is a failed download that may work when tried again. */
  static isTransient(error: unknown): boolean {
    if (error instanceof AssetFetchError)
      return error.transient;

    // fetch() rejects with a TypeError when the network fails.
    return error instanceof TypeError && /fetch|network|load/i.test(error.message);
  }

  /** @internal A download began, progressed or ended. */
  static observe(download: AssetDownload, event: "begin" | "progress" | "end"): void {
    if (!LoadingScreen.visible)
      return;

    if (event === "begin") {
      LoadingScreen.seen.add(download);
      LoadingScreen.latest = download;
    }

    LoadingScreen.version++;
  }
}

AssetDownloads.onChange((download, event) => LoadingScreen.observe(download, event));
