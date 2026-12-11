/**
 * Per-pass GPU timing with timestamp queries. When {@link GpuPassTimer.enabled} is set and the device has the
 * `timestamp-query` feature, every render and compute pass begun on an instrumented frame encoder gets a begin and an
 * end timestamp; a few frames later the results land in {@link GpuPassTimer.passes} (GPU ms per pass label, passes with
 * the same label summed) and {@link GpuPassTimer.totalMs}.
 *
 * Chrome quantizes timestamps to 100 microseconds unless it runs with `--enable-webgpu-developer-features`, so short
 * passes read as 0 or 0.1 ms without that flag.
 *
 * ```ts
 * renderer.gpuTiming.enabled = true;
 * // ...render some frames...
 * console.table(renderer.stats.gpuPasses);
 * ```
 */
/** Per-pass CPU draw and state-bind census recorded alongside GPU timestamps. */
export interface PassCensus {
  drawCalls: number;
  instances: number;
  pipelineBinds: number;
  bindGroupBinds: number;
  vbBinds: number;
}

/** Diagnostic timing snapshot returned by {@link GpuPassTimer.snapshot}. */
export interface GpuTimingSnapshot {
  supported: boolean;
  enabled: boolean;
  totalMs: number;
  spanMs: number;
  gapMs: number;
  framesRead: number;
  passes: Record<string, number>;
  passCensus: Record<string, PassCensus>;
}

export class GpuPassTimer {
  /** Record pass timestamps on the next frames. Off by default: it costs a query resolve and a readback per frame. */
  enabled = false;

  /** Whether the device can write timestamps at all. */
  readonly supported: boolean;

  /** GPU ms per pass label of the latest frame read back. Labels missing from that frame are removed. */
  readonly passes: Record<string, number> = {};

  /** Per-pass CPU draw/bind counts recorded on the latest frame. */
  readonly passCensus: Record<string, PassCensus> = {};

  /** Sum of every pass's GPU ms in the latest frame read back. */
  totalMs = 0;

  /** GPU ms from the first pass's start to the last pass's end in the latest frame read back (includes gaps). */
  spanMs = 0;

  /** Unaccounted GPU time between timed passes (e.g. buffer/texture copies and barriers). */
  get gapMs(): number {
    return Math.max(0, this.spanMs - this.totalMs);
  }

  /** Frames whose timings have been read back. */
  framesRead = 0;

  /** Timestamp pairs the query set holds; grows when a frame begins more passes. */
  private capacity = 0;

  /** Query set shared by every frame (frames execute in queue order, so reuse is safe). */
  private querySet: GPUQuerySet | null = null;

  /** QUERY_RESOLVE target the query set resolves into before the copy to a readback buffer. */
  private resolveBuffer: GPUBuffer | null = null;

  /** Mappable copies of resolved frames; one is in flight per pending frame. */
  private readonly readbacks: Array<{ buffer: GPUBuffer; busy: boolean; labels: string[] }> = [];

  /** Pass labels begun on the frame being encoded, in timestamp-pair order. */
  private labels: string[] = [];

  /** Pairs written on the frame being encoded. */
  private count = 0;

  /** Whether the frame being encoded is instrumented. */
  private active = false;

  /** Readbacks waiting for their map to finish. */
  private readonly inFlight = new Set<Promise<void>>();

  /** Creates the timer for `device`. */
  constructor(private readonly device: GPUDevice) {
    this.supported = device.features.has("timestamp-query");
  }

  /** Reset per-pass CPU census counters in place at the start of a frame (avoids per-frame object/GC churn). */
  beginFrame(): void {
    for (const key in this.passCensus) {
      const entry = this.passCensus[key];
      entry.drawCalls = 0;
      entry.instances = 0;
      entry.pipelineBinds = 0;
      entry.bindGroupBinds = 0;
      entry.vbBinds = 0;
    }
  }

  /** Record CPU draw and state-bind counts for one pass label (accumulating when a label runs multiple times). */
  recordPass(label: string, drawCalls: number, instances: number, pipelineBinds: number, bindGroupBinds: number, vbBinds: number): void {
    const existing = this.passCensus[label];
    if (existing) {
      existing.drawCalls += drawCalls;
      existing.instances += instances;
      existing.pipelineBinds += pipelineBinds;
      existing.bindGroupBinds += bindGroupBinds;
      existing.vbBinds += vbBinds;
    } else {
      this.passCensus[label] = { drawCalls, instances, pipelineBinds, bindGroupBinds, vbBinds };
    }
  }

  /** Return a plain-object diagnostic snapshot of GPU timings and per-pass CPU census. */
  snapshot(): GpuTimingSnapshot {
    const passes: Record<string, number> = { ...this.passes };
    const passCensus: Record<string, PassCensus> = {};
    for (const key in this.passCensus) {
      const value = this.passCensus[key];
      if (value.drawCalls > 0)
        passCensus[key] = { ...value };
    }
    return {
      supported: this.supported,
      enabled: this.enabled,
      totalMs: this.totalMs,
      spanMs: this.spanMs,
      gapMs: this.gapMs,
      framesRead: this.framesRead,
      passes,
      passCensus,
    };
  }

  /**
   * Start a frame: when enabled, patch `encoder` so each pass it begins gets timestamp writes. Pass descriptors that
   * already carry their own `timestampWrites` keep them and are not timed.
   */
  instrument(encoder: GPUCommandEncoder): void {
    this.beginFrame();
    this.active = this.enabled && this.supported;
    this.count = 0;
    if (!this.active)
      return;

    this.labels = [];
    this.ensureCapacity(this.capacity || 128);
    const beginRender = encoder.beginRenderPass.bind(encoder);
    const beginCompute = encoder.beginComputePass.bind(encoder);
    encoder.beginRenderPass = (descriptor: GPURenderPassDescriptor) => beginRender(this.withTimestamps(descriptor));
    encoder.beginComputePass = (descriptor?: GPUComputePassDescriptor) => beginCompute(this.withTimestamps(descriptor ?? {}));
  }

  /** End a frame on `encoder` (before `finish`): resolve this frame's queries into a free readback buffer. */
  resolve(encoder: GPUCommandEncoder): void {
    if (!this.active || this.count === 0 || !this.querySet || !this.resolveBuffer)
      return;

    const readback = this.freeReadback();
    if (!readback)
      return;

    const bytes = this.count * 16;
    encoder.resolveQuerySet(this.querySet, 0, this.count * 2, this.resolveBuffer, 0);
    encoder.copyBufferToBuffer(this.resolveBuffer, 0, readback.buffer, 0, bytes);
    readback.busy = true;
    readback.labels = this.labels;
    this.pendingReadback = readback;
  }

  /** The readback the frame being encoded resolved into, mapped by {@link submitted}. */
  private pendingReadback: GpuPassTimer["readbacks"][number] | null = null;

  /** Call after the frame's command buffer is submitted: starts reading its timestamps back. */
  submitted(): void {
    const readback = this.pendingReadback;
    this.pendingReadback = null;
    this.active = false;
    if (!readback)
      return;

    const labels = readback.labels;
    const pairs = labels.length;
    const done = readback.buffer.mapAsync(GPUMapMode.READ, 0, pairs * 16).then(() => {
      const times = new BigUint64Array(readback.buffer.getMappedRange(0, pairs * 16));
      this.publish(labels, times);
      readback.buffer.unmap();
    }).catch(() => {
      // The device was lost or the buffer destroyed; drop this frame.
    }).finally(() => {
      readback.busy = false;
      this.inFlight.delete(done);
    });
    this.inFlight.add(done);
  }

  /** Resolves once every submitted frame's timings have been read back. */
  async settled(): Promise<void> {
    while (this.inFlight.size > 0)
      await Promise.all([...this.inFlight]);
  }

  /** Release the GPU objects. */
  destroy(): void {
    this.querySet?.destroy();
    this.resolveBuffer?.destroy();
    for (const readback of this.readbacks)
      readback.buffer.destroy();
    this.readbacks.length = 0;
  }

  /** `descriptor` with this frame's next timestamp pair, or unchanged once the query set is full. */
  private withTimestamps<T extends GPURenderPassDescriptor | GPUComputePassDescriptor>(descriptor: T): T {
    if (descriptor.timestampWrites || !this.querySet)
      return descriptor;

    if (this.count >= this.capacity) {
      // Grow for the next frame; this one's extra passes go untimed.
      this.grow = true;
      return descriptor;
    }

    const index = this.count++;
    this.labels.push(descriptor.label || "unlabeled");
    return { ...descriptor, timestampWrites: { querySet: this.querySet, beginningOfPassWriteIndex: index * 2, endOfPassWriteIndex: index * 2 + 1 } };
  }

  /** Set when a frame ran out of query pairs, so the next frame gets a larger set. */
  private grow = false;

  /** Make room for `pairs` timestamp pairs (recreating the query set and every readback buffer). */
  private ensureCapacity(pairs: number): void {
    if (this.grow) {
      this.grow = false;
      pairs = this.capacity * 2;
    }

    if (this.querySet && pairs <= this.capacity)
      return;

    this.destroy();
    this.capacity = pairs;
    this.querySet = this.device.createQuerySet({ label: "gpu pass timing", type: "timestamp", count: pairs * 2 });
    this.resolveBuffer = this.device.createBuffer({ label: "gpu pass timing resolve", size: pairs * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  }

  /** A readback buffer not waiting on a map, creating one (up to four in flight). */
  private freeReadback(): GpuPassTimer["readbacks"][number] | null {
    const size = this.capacity * 16;
    for (const readback of this.readbacks)
      if (!readback.busy && readback.buffer.size >= size)
        return readback;

    if (this.readbacks.length >= 4)
      return null;

    const readback = { buffer: this.device.createBuffer({ label: "gpu pass timing readback", size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), busy: false, labels: [] as string[] };
    this.readbacks.push(readback);
    return readback;
  }

  /** Turn one frame's raw timestamps into {@link passes}, {@link totalMs} and {@link spanMs}. */
  private publish(labels: string[], times: BigUint64Array): void {
    for (const key of Object.keys(this.passes))
      this.passes[key] = 0;

    let total = 0;
    let first = 0n;
    let last = 0n;
    for (let i = 0; i < labels.length; i++) {
      const begin = times[i * 2];
      const end = times[i * 2 + 1];
      // Some drivers report zeros for passes they skipped; an inverted pair is unusable.
      const ms = end > begin ? Number(end - begin) / 1e6 : 0;
      this.passes[labels[i]] = (this.passes[labels[i]] ?? 0) + ms;
      total += ms;
      if (begin > 0n && (first === 0n || begin < first))
        first = begin;
      if (end > last)
        last = end;
    }

    for (const key of Object.keys(this.passes))
      if (!labels.includes(key))
        delete this.passes[key];

    this.totalMs = total;
    this.spanMs = last > first ? Number(last - first) / 1e6 : 0;
    this.framesRead++;
  }
}
