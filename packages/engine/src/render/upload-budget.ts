/**
 * Frame-budgeted GPU asset upload queue (`UploadQueue` / `UploadBudget`) with ms/byte caps,
 * loading-veil high-throughput mode, forward-progress guarantee (`admits()`), and read-ahead
 * backpressure for asset workers. Ported from Borealis (`Borealis.Backend/UploadBudget.cs` and
 * `BackendDevice.Streaming.cs`).
 */

/** Asset category for upload accounting. */
export type UploadCategory = "textures" | "meshes" | "lods";

/** Per-frame upload budgets for gameplay vs loading-veil mode and worker read-ahead backpressure. */
export interface UploadBudgetConfig {
  /** Max CPU milliseconds spent encoding/copying uploads per gameplay frame (default 3 ms). */
  maxMsPerFrame: number;
  /** Max GPU upload bytes per gameplay frame (default 12 MiB). */
  maxBytesPerFrame: number;
  /** Max CPU milliseconds per frame while behind a loading veil (default 16 ms). */
  loadingMaxMsPerFrame: number;
  /** Max GPU upload bytes per frame while behind a loading veil (default 48 MiB). */
  loadingMaxBytesPerFrame: number;
  /** Soft queued-byte cap above which worker read-ahead dispatch applies backpressure (default 64 MiB). */
  readAheadMaxBytes: number;
}

/** Default Borealis-inspired upload budgets. */
export function defaultUploadBudgetConfig(): UploadBudgetConfig {
  return {
    maxMsPerFrame: 3,
    maxBytesPerFrame: 12 * 1024 * 1024,
    loadingMaxMsPerFrame: 16,
    loadingMaxBytesPerFrame: 48 * 1024 * 1024,
    readAheadMaxBytes: 64 * 1024 * 1024,
  };
}

/** One indivisible GPU upload unit scheduled through {@link UploadQueue}. */
export interface UploadTask {
  category: UploadCategory;
  /** Estimated bytes uploaded (used for byte-cap admission and backpressure). */
  bytes: number;
  /** Optional debug label. */
  label?: string;
  /**
   * Whether {@link execute} records commands onto the shared `GPUCommandEncoder` that require submission.
   * Defaults to true. Set false for `mappedAtCreation` buffer uploads that need no command submission.
   */
  needsSubmit?: boolean;
  /** Perform the upload work; `encoder` is only passed when `needsSubmit !== false`. */
  execute(encoder: GPUCommandEncoder | null): void;
  /**
   * Invoked strictly AFTER the command buffer containing {@link execute} has been submitted to `device.queue`
   * (safe place to destroy staging buffers or close ImageBitmaps without WebGPU validation errors).
   */
  onComplete?: () => void;
  /** Invoked if {@link execute} throws. */
  onError?: (error: unknown) => void;
}

/** Summary returned by {@link UploadQueue.drain}. */
export interface UploadDrainResult {
  tasksExecuted: number;
  bytesUploaded: number;
  elapsedMs: number;
  remainingTasks: number;
  remainingBytes: number;
  budgetCapped: boolean;
}

/** Cumulative and per-frame diagnostic statistics for {@link UploadQueue}. */
export interface UploadQueueStats {
  queuedTasks: number;
  queuedBytes: number;
  totalTasks: number;
  totalBytes: number;
  texturesBytes: number;
  meshesBytes: number;
  lodsBytes: number;
  lastFrameTasks: number;
  lastFrameBytes: number;
  lastFrameMs: number;
  framesBudgetCapped: number;
  backpressureWaits: number;
}

interface QueuedEntry {
  task: UploadTask;
  resolve: () => void;
  reject: (reason: unknown) => void;
}

/**
 * Central per-frame upload queue drained once per frame at the top of `Renderer.render()`.
 *
 * - Batches all admitted GPU copy/mipmap commands into a single `GPUCommandEncoder` and a single
 *   `device.queue.submit()` per frame instead of firing per-asset submits.
 * - Guarantees forward progress via {@link admits}: a single oversized asset larger than the frame
 *   byte budget is still admitted when the frame budget is empty (`frameBytesSpent === 0`).
 * - Falls back to immediate execution when no render loop has called {@link drain} yet (so headless
 *   unit tests and pre-loop initialization never hang awaiting a drain).
 */
export class UploadQueue {
  readonly config: UploadBudgetConfig;
  readonly stats: UploadQueueStats = {
    queuedTasks: 0,
    queuedBytes: 0,
    totalTasks: 0,
    totalBytes: 0,
    texturesBytes: 0,
    meshesBytes: 0,
    lodsBytes: 0,
    lastFrameTasks: 0,
    lastFrameBytes: 0,
    lastFrameMs: 0,
    framesBudgetCapped: 0,
    backpressureWaits: 0,
  };

  private readonly queue: QueuedEntry[] = [];
  private readonly backpressureWaiters: Array<() => void> = [];
  private readonly deferredCompletes: Array<() => void> = [];
  private loadingMode = false;
  private _activeDrain = false;
  private frameBytesSpent = 0;
  private readonly now: () => number;

  constructor(config?: Partial<UploadBudgetConfig>, now: () => number = () => performance.now()) {
    this.config = { ...defaultUploadBudgetConfig(), ...config };
    this.now = now;
  }

  /** Switch between gameplay caps (3 ms / 12 MiB) and loading-veil caps (16 ms / 48 MiB). */
  setLoadingMode(loading: boolean): void {
    this.loadingMode = loading;
  }

  /** True while loading-veil high-throughput budgets are active. */
  get isLoadingMode(): boolean {
    return this.loadingMode;
  }

  /** Current per-frame byte budget. */
  get activeBytesBudget(): number {
    return this.loadingMode ? this.config.loadingMaxBytesPerFrame : this.config.maxBytesPerFrame;
  }

  /** Current per-frame CPU millisecond budget. */
  get activeMsBudget(): number {
    return this.loadingMode ? this.config.loadingMaxMsPerFrame : this.config.maxMsPerFrame;
  }

  /** True once a render loop has activated frame-budgeted draining via {@link drain} or {@link setActiveDrain}. */
  get activeDrain(): boolean {
    return this._activeDrain;
  }

  /** Explicitly enable or disable frame-queued draining (false = immediate execution fallback). */
  setActiveDrain(active: boolean): void {
    this._activeDrain = active;
  }

  /** Bytes currently waiting in the queue. */
  get queuedBytes(): number {
    return this.stats.queuedBytes;
  }

  /** Tasks currently waiting in the queue. */
  get queuedTasks(): number {
    return this.queue.length;
  }

  /**
   * Borealis `Admits()` forward-progress check: returns true if `pendingBytes + bytes` fits within
   * the remaining byte budget for this frame, OR if the frame is still empty (`frameBytesSpent === 0`
   * and `pendingBytes === 0`) so a single oversized asset larger than the frame cap always makes progress.
   */
  admits(pendingBytes: number, bytes: number): boolean {
    const budget = this.activeBytesBudget;
    if (this.frameBytesSpent + pendingBytes + bytes <= budget)
      return true;
    return this.frameBytesSpent === 0 && pendingBytes === 0 && bytes > 0;
  }

  /** True when queued decoded payloads meet or exceed `config.readAheadMaxBytes`. */
  shouldBackpressure(): boolean {
    return this.stats.queuedBytes >= this.config.readAheadMaxBytes;
  }

  /**
   * Resolves immediately when queued bytes are below `readAheadMaxBytes`, or waits until {@link drain}
   * frees room (read-ahead backpressure for `AssetWorkers`).
   */
  waitForReadAheadRoom(): Promise<void> {
    if (!this.shouldBackpressure())
      return Promise.resolve();

    this.stats.backpressureWaits++;
    return new Promise((resolve) => {
      this.backpressureWaiters.push(resolve);
    });
  }

  /**
   * Schedule an upload task. If no frame drain loop is active yet, runs immediately so tests and
   * pre-loop startup never block.
   */
  enqueue(device: GPUDevice, task: UploadTask): Promise<void> {
    if (!this._activeDrain)
      return this.executeImmediate(device, task);

    const bytes = Math.max(0, task.bytes);
    this.stats.queuedBytes += bytes;
    this.stats.queuedTasks = this.queue.length + 1;
    return new Promise<void>((resolve, reject) => {
      this.queue.push({ task, resolve, reject });
    });
  }

  /**
   * Drain admitted upload tasks for this frame using a shared command encoder under the active ms and
   * byte budgets. If `externalEncoder` is omitted (recommended), creates one encoder and submits once
   * before invoking `onComplete` callbacks (destroying staging buffers safely after submit).
   *
   * If `externalEncoder` is provided, records onto it and defers `onComplete` callbacks until
   * {@link notifySubmitted} (or the next {@link drain} call) so staging buffers are never destroyed
   * before submission.
   */
  drain(device: GPUDevice, externalEncoder?: GPUCommandEncoder): UploadDrainResult {
    this._activeDrain = true;
    // Any deferred cleanups from a prior external-encoder frame are now safely submitted.
    this.notifySubmitted();

    this.frameBytesSpent = 0;
    const startMs = this.now();
    const msBudget = this.activeMsBudget;

    let localEncoder: GPUCommandEncoder | null = null;
    let tasksExecuted = 0;
    let bytesUploaded = 0;
    let budgetCapped = false;
    const completed: QueuedEntry[] = [];

    while (this.queue.length > 0) {
      const next = this.queue[0];
      const bytes = Math.max(0, next.task.bytes);
      const elapsed = this.now() - startMs;
      const fitsTime = tasksExecuted === 0 || elapsed < msBudget;
      if (!fitsTime || !this.admits(0, bytes)) {
        budgetCapped = true;
        this.stats.framesBudgetCapped++;
        break;
      }

      this.queue.shift();
      this.stats.queuedBytes = Math.max(0, this.stats.queuedBytes - bytes);
      this.stats.queuedTasks = this.queue.length;

      const needsSubmit = next.task.needsSubmit !== false;
      let encoder: GPUCommandEncoder | null = null;
      if (needsSubmit) {
        if (externalEncoder) {
          encoder = externalEncoder;
        } else {
          localEncoder ??= device.createCommandEncoder({ label: "upload queue" });
          encoder = localEncoder;
        }
      }

      try {
        next.task.execute(encoder);
        this.frameBytesSpent += bytes;
        bytesUploaded += bytes;
        tasksExecuted++;
        this.recordCategoryBytes(next.task.category, bytes);
        completed.push(next);
      } catch (error) {
        next.task.onError?.(error);
        next.reject(error);
      }
    }

    if (localEncoder)
      device.queue.submit([localEncoder.finish()]);

    for (let i = 0; i < completed.length; i++) {
      const entry = completed[i];
      const onComplete = entry.task.onComplete;
      if (onComplete) {
        if (externalEncoder && entry.task.needsSubmit !== false) {
          this.deferredCompletes.push(onComplete);
        } else {
          onComplete();
        }
      }
      entry.resolve();
    }

    const elapsedMs = this.now() - startMs;
    this.stats.lastFrameTasks = tasksExecuted;
    this.stats.lastFrameBytes = bytesUploaded;
    this.stats.lastFrameMs = elapsedMs;

    this.wakeBackpressureWaiters();

    return {
      tasksExecuted,
      bytesUploaded,
      elapsedMs,
      remainingTasks: this.queue.length,
      remainingBytes: this.stats.queuedBytes,
      budgetCapped,
    };
  }

  /**
   * Run deferred `onComplete` callbacks (e.g. staging buffer destroys) after an external command
   * encoder passed to {@link drain} has been submitted to `device.queue`.
   */
  notifySubmitted(): void {
    if (this.deferredCompletes.length === 0)
      return;
    const list = this.deferredCompletes.splice(0);
    for (let i = 0; i < list.length; i++)
      list[i]();
  }

  /** Reject and drop all pending tasks (e.g. on renderer teardown). */
  clear(reason: Error = new Error("upload queue cleared")): void {
    this.notifySubmitted();
    const pending = this.queue.splice(0);
    this.stats.queuedTasks = 0;
    this.stats.queuedBytes = 0;
    for (const entry of pending) {
      entry.task.onError?.(reason);
      entry.reject(reason);
    }
    this.wakeBackpressureWaiters();
  }

  private executeImmediate(device: GPUDevice, task: UploadTask): Promise<void> {
    const needsSubmit = task.needsSubmit !== false;
    const encoder = needsSubmit ? device.createCommandEncoder({ label: task.label ?? "immediate upload" }) : null;
    try {
      task.execute(encoder);
      if (encoder)
        device.queue.submit([encoder.finish()]);
      const bytes = Math.max(0, task.bytes);
      this.recordCategoryBytes(task.category, bytes);
      task.onComplete?.();
      return Promise.resolve();
    } catch (error) {
      task.onError?.(error);
      return Promise.reject(error);
    }
  }

  private recordCategoryBytes(category: UploadCategory, bytes: number): void {
    this.stats.totalTasks++;
    this.stats.totalBytes += bytes;
    if (category === "textures")
      this.stats.texturesBytes += bytes;
    else if (category === "meshes")
      this.stats.meshesBytes += bytes;
    else
      this.stats.lodsBytes += bytes;
  }

  private wakeBackpressureWaiters(): void {
    if (this.backpressureWaiters.length === 0 || this.shouldBackpressure())
      return;
    const waiters = this.backpressureWaiters.splice(0);
    for (let i = 0; i < waiters.length; i++)
      waiters[i]();
  }
}

/** Alias matching Borealis terminology. */
export { UploadQueue as UploadBudget };
