import { Log } from "@radianengine/engine";

/**
 * Drift-corrected fixed-rate loop for the dedicated server. Each tick is scheduled against an absolute
 * deadline (so timer jitter never accumulates), the callback receives the real elapsed seconds, and a
 * stall larger than a few ticks resyncs instead of spiralling. Logs a timing summary every minute.
 */
export class FixedTicker {
  /** Milliseconds between ticks. */
  private readonly intervalMs: number;
  /** Deadline of the next tick (performance.now() time). */
  private nextAt = 0;
  /** When the previous tick ran. */
  private lastAt = 0;
  /** The pending tick timer. */
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Between {@link start} and {@link stop}. */
  private running = false;
  /** Ticks measured since the last report. */
  private samples = 0;
  /** Total tick time since the last report. */
  private totalMs = 0;
  /** Slowest tick since the last report. */
  private worstMs = 0;
  /** Ticks over budget since the last report. */
  private lateTicks = 0;
  /** When the next timing summary is due. */
  private reportAt = 0;

  /** A ticker calling `onTick` with the elapsed seconds `rate` times a second once started. */
  constructor(readonly rate: number, private readonly onTick: (dt: number) => void) {
    this.intervalMs = 1000 / rate;
  }

  /** Start ticking (no-op while running). */
  start(): void {
    if (this.running)
      return;

    this.running = true;
    this.lastAt = performance.now();
    this.nextAt = this.lastAt + this.intervalMs;
    this.reportAt = this.lastAt + 60_000;
    this.schedule();
  }

  /** Stop ticking; a tick in progress finishes, none follows. */
  stop(): void {
    this.running = false;
    if (this.timer)
      clearTimeout(this.timer);

    this.timer = null;
  }

  /** Arm the timer for the next deadline. */
  private schedule(): void {
    if (!this.running)
      return;

    const wait = this.nextAt - performance.now();
    this.timer = setTimeout(() => this.run(), Math.max(0, wait));
  }

  /** Run one tick, record its timing and schedule the next. */
  private run(): void {
    if (!this.running)
      return;

    const now = performance.now();
    const dt = (now - this.lastAt) / 1000;
    this.lastAt = now;

    const started = performance.now();
    try {
      this.onTick(dt);
    } catch (error) {
      Log.error("[Server] tick failed", error);
    }

    const elapsed = performance.now() - started;
    this.samples++;
    this.totalMs += elapsed;
    this.worstMs = Math.max(this.worstMs, elapsed);
    if (elapsed > this.intervalMs)
      this.lateTicks++;

    this.nextAt += this.intervalMs;

    // Fell several ticks behind (a GC pause or debugger stop): resync rather than burst-catch-up.
    if (performance.now() - this.nextAt > this.intervalMs * 5)
      this.nextAt = performance.now() + this.intervalMs;

    if (now >= this.reportAt) {
      Log.info(`[Server] tick avg ${(this.totalMs / this.samples).toFixed(2)}ms, worst ${this.worstMs.toFixed(2)}ms, over budget ${this.lateTicks}/${this.samples}`);
      this.samples = 0;
      this.totalMs = 0;
      this.worstMs = 0;
      this.lateTicks = 0;
      this.reportAt = now + 60_000;
    }

    this.schedule();
  }
}
