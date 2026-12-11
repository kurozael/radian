/**
 * Persistent draw bin table, O(N + B log B) counting-sort scatter grouping, per-object classification
 * cache (`KeptCache`), and geometric-error LOD selection with hysteresis, ported from Borealis
 * (`Borealis/Pipeline/Features/MeshRenderFeature.Bins.cs` and `MeshRenderFeature.cs`).
 */

/** Hysteresis factor for generated LOD levels: a level transitions coarser only under 0.75x of the error limit. */
export const LOD_LEVEL_HYSTERESIS = 0.75;

/** Default bin eviction lifetime in frames (matches Borealis `BinLifetime`). */
export const BIN_LIFETIME = 1024;

/** Default sweep cadence in frames (matches Borealis `BinSweepInterval`). */
export const BIN_SWEEP_INTERVAL = 64;

/** Minimum bin table size before age-based sweeps run (matches Borealis `KeptBins`). */
export const KEPT_BINS = 4096;

/** Persistent draw state shared by one instanced run, keyed by `(pipelineId, materialId, meshId, submesh, lod)`. */
export interface DrawBin {
  readonly id: number;
  readonly pipelineId: number;
  readonly materialId: number;
  readonly meshId: number;
  readonly submesh: number;
  readonly lod: number;
  /** Composite key for fast comparisons; exact tie-breaking uses {@link compareBins}. */
  readonly sortKey: number;
  /** Internal: last grouping stamp that touched this bin. */
  stamp: number;
  /** Internal: count of items in this bin for the active grouping. */
  count: number;
  /** Internal: current scatter write cursor for the active grouping. */
  fill: number;
  /** Last frame/prepare counter that referenced this bin. */
  lastUsedFrame: number;
  /** True once evicted by {@link DrawBinTable.sweepUnused}; cached references must reacquire. */
  dropped: boolean;
}

/** One contiguous range of grouped items sharing a single {@link DrawBin}. */
export interface BinRun {
  bin: DrawBin;
  start: number;
  count: number;
}

/**
 * Exact lexicographic comparator ordering bins by `(pipelineId, materialId, meshId, submesh, lod)`
 * so consecutive draws minimize `setPipeline` first, then `setBindGroup(1)`, then VB/IB switches.
 */
export function compareBins(a: DrawBin, b: DrawBin): number {
  if (a.pipelineId !== b.pipelineId)
    return a.pipelineId - b.pipelineId;
  if (a.materialId !== b.materialId)
    return a.materialId - b.materialId;
  if (a.meshId !== b.meshId)
    return a.meshId - b.meshId;
  if (a.submesh !== b.submesh)
    return a.submesh - b.submesh;
  return a.lod - b.lod;
}

/**
 * Pack a 5-tuple `(pipelineId, materialId, meshId, submesh, lod)` into an approximate monotonic JS number
 * (safe up to 53 bits) for fast pre-checks; exact ordering always uses {@link compareBins}.
 */
function approximateSortKey(pipelineId: number, materialId: number, meshId: number, submesh: number, lod: number): number {
  return (
    (pipelineId & 0xfff) * 0x10000000000 +
    (materialId & 0xffff) * 0x1000000 +
    (meshId & 0xffff) * 0x100 +
    ((submesh & 0x1f) << 3) +
    (lod & 0x7)
  );
}

/**
 * Persistent draw bin table and O(N + B log B) counting-sort scatter grouper.
 *
 * Instead of O(N log N) sorting every visible draw item each frame, {@link groupByBin} counts items per
 * touched bin in O(N), sorts only the small array of B touched bins in O(B log B), prefix-sums their
 * ranges, and scatters items in O(N) while preserving each bin's relative item order.
 */
export class DrawBinTable {
  private readonly bins = new Map<number | string, DrawBin>();
  private nextBinId = 1;
  private frameCounter = 0;
  private groupStamp = 0;

  private touched: DrawBin[] = [];
  private grouped = new Int32Array(256);
  private runPool: BinRun[] = [];

  /** Number of buckets sorted (diagnostic counter; skipped when already sorted or single-bin). */
  bucketsSorted = 0;

  /** Number of bins currently cached. */
  get binCount(): number {
    return this.bins.size;
  }

  /** Retrieve or create the persistent bin for `(pipelineId, materialId, meshId, submesh, lod)`. */
  binFor(pipelineId: number, materialId: number, meshId: number, submesh: number, lod = 0): DrawBin {
    const packed = approximateSortKey(pipelineId, materialId, meshId, submesh, lod);
    const key: number | string =
      (pipelineId >>> 0) < 0x1000 && (materialId >>> 0) < 0x10000 && (meshId >>> 0) < 0x10000 && (submesh >>> 0) < 0x20 && (lod >>> 0) < 8
        ? packed
        : `${pipelineId}:${materialId}:${meshId}:${submesh}:${lod}`;
    let bin = this.bins.get(key);
    if (bin) {
      bin.lastUsedFrame = this.frameCounter;
      return bin;
    }

    bin = {
      id: this.nextBinId++,
      pipelineId,
      materialId,
      meshId,
      submesh,
      lod,
      sortKey: packed,
      stamp: 0,
      count: 0,
      fill: 0,
      lastUsedFrame: this.frameCounter,
      dropped: false,
    };
    this.bins.set(key, bin);
    return bin;
  }

  /**
   * Advance the prepare counter and evict stale bins when above {@link keptLimit}.
   * Evicted bins set `dropped = true` so {@link KeptCache} entries reacquire them on next use.
   */
  sweepUnused(
    frame?: number,
    lifetime = BIN_LIFETIME,
    sweepInterval = BIN_SWEEP_INTERVAL,
    keptLimit = KEPT_BINS,
  ): number {
    this.frameCounter = frame !== undefined ? frame : this.frameCounter + 1;
    if (sweepInterval > 1 && this.frameCounter % sweepInterval !== 0)
      return 0;
    if (this.bins.size <= keptLimit)
      return 0;

    let evicted = 0;
    for (const [key, bin] of this.bins) {
      if (this.frameCounter - bin.lastUsedFrame < lifetime)
        continue;
      bin.dropped = true;
      this.bins.delete(key);
      evicted++;
    }

    return evicted;
  }

  /**
   * Group `items[0..count-1]` in place by their {@link DrawBin}, ordered by
   * `(pipelineId, materialId, meshId, submesh, lod)`.
   *
   * Runs in O(N + B log B) where B is the number of distinct active bins (typically 10-200).
   * Returns the active {@link BinRun}s in sorted order (reusing pooled objects when `outRuns` is passed or omitted).
   */
  groupByBin(
    items: number[] | Int32Array | Uint32Array,
    count: number,
    getBin: (item: number) => DrawBin,
    outRuns?: BinRun[],
  ): BinRun[] {
    const runs = outRuns ?? [];
    runs.length = 0;
    if (count <= 0)
      return runs;

    const stamp = ++this.groupStamp;
    const touched = this.touched;
    let touchedCount = 0;

    for (let i = 0; i < count; i++) {
      const bin = getBin(items[i]);
      if (bin.stamp !== stamp) {
        bin.stamp = stamp;
        bin.count = 0;
        bin.lastUsedFrame = this.frameCounter;
        touched[touchedCount++] = bin;
      }
      bin.count++;
    }

    if (touchedCount === 1) {
      const single = touched[0];
      runs.push(this.pooledRun(0, single, 0, count));
      return runs;
    }

    // Check if touched bins are already in sorted order before invoking sort.
    let sorted = true;
    for (let i = 1; i < touchedCount; i++) {
      if (compareBins(touched[i - 1], touched[i]) > 0) {
        sorted = false;
        break;
      }
    }

    if (!sorted) {
      touched.length = touchedCount;
      touched.sort(compareBins);
      this.bucketsSorted++;
    }

    let start = 0;
    for (let i = 0; i < touchedCount; i++) {
      const bin = touched[i];
      bin.fill = start;
      runs.push(this.pooledRun(i, bin, start, bin.count));
      start += bin.count;
    }

    if (this.grouped.length < count)
      this.grouped = new Int32Array(Math.max(count, this.grouped.length * 2));

    const grouped = this.grouped;
    for (let i = 0; i < count; i++) {
      const item = items[i];
      const bin = getBin(item);
      grouped[bin.fill++] = item;
    }

    for (let i = 0; i < count; i++)
      items[i] = grouped[i];

    return runs;
  }

  private pooledRun(index: number, bin: DrawBin, start: number, count: number): BinRun {
    let run = this.runPool[index];
    if (!run) {
      run = { bin, start, count };
      this.runPool[index] = run;
    } else {
      run.bin = bin;
      run.start = start;
      run.count = count;
    }
    return run;
  }

  /** Clear all cached bins (marking existing handles dropped). */
  clear(): void {
    for (const bin of this.bins.values())
      bin.dropped = true;
    this.bins.clear();
    this.touched.length = 0;
    this.bucketsSorted = 0;
  }
}

/**
 * Per-object persistent classification record (Borealis `Kept`): caches resolved bins and shadow/blend
 * flags across frames until the object's mesh, materials, shader registry, pipelines, or LOD changes.
 */
export interface KeptRecord<TSubmesh = unknown> {
  meshId: number;
  modelVersion: number;
  registryVersion: number;
  pipelineVersion: number;
  lod: number;
  overrideRef: object | null;
  materialGroup: string | null;
  /** Per-submesh persistent draw bins. */
  bins: DrawBin[];
  /** Per-submesh cached payload (e.g. resolved material / pipeline handle). */
  submeshes: TSubmesh[];
  /** True if any submesh is translucent. */
  hasTranslucent: boolean;
  /** True if any submesh casts shadows. */
  hasCaster: boolean;
  /** Last LOD level chosen for hysteresis continuity. */
  keptLod: number;
}

/**
 * WeakMap-backed persistent classification cache for scene renderables.
 * Objects automatically drop from the cache when garbage-collected.
 */
export class KeptCache<TObj extends object, TSubmesh = unknown> {
  private readonly records = new WeakMap<TObj, KeptRecord<TSubmesh>>();

  /** Get the cached record for `obj` if it still matches all versions and has no dropped bins. */
  getValid(
    obj: TObj,
    meshId: number,
    modelVersion: number,
    registryVersion: number,
    pipelineVersion: number,
    lod: number,
    overrideRef: object | null,
    materialGroup: string | null,
  ): KeptRecord<TSubmesh> | null {
    const record = this.records.get(obj);
    if (!record)
      return null;

    if (
      record.meshId !== meshId ||
      record.modelVersion !== modelVersion ||
      record.registryVersion !== registryVersion ||
      record.pipelineVersion !== pipelineVersion ||
      record.lod !== lod ||
      record.overrideRef !== overrideRef ||
      record.materialGroup !== materialGroup
    ) {
      return null;
    }

    for (let i = 0; i < record.bins.length; i++) {
      if (record.bins[i].dropped)
        return null;
    }

    return record;
  }

  /** Retrieve the raw record (e.g. to read `keptLod` even when versions changed). */
  peek(obj: TObj): KeptRecord<TSubmesh> | undefined {
    return this.records.get(obj);
  }

  /** Store or update the classification record for `obj`. */
  set(obj: TObj, record: KeptRecord<TSubmesh>): void {
    this.records.set(obj, record);
  }

  /** Remove a cached record explicitly. */
  delete(obj: TObj): void {
    this.records.delete(obj);
  }
}

/**
 * Select a mesh LOD level using Borealis's screen-space geometric error metric with 0.75 hysteresis.
 *
 * `errors` is indexed by LOD level: `errors[0] === 0` (full detail), `errors[k]` is the cumulative
 * geometric error normalized by the mesh's model-space half-diagonal (bounding sphere radius).
 *
 * Switches to a finer level when the current `keptLevel`'s projected pixel error exceeds `maxPixelError`,
 * or to a coarser level only when its projected pixel error is at most `LOD_LEVEL_HYSTERESIS * maxPixelError`.
 */
export function chooseLodLevel(
  errors: readonly number[] | undefined,
  keptLevel: number,
  centerX: number,
  centerY: number,
  centerZ: number,
  extentX: number,
  extentY: number,
  extentZ: number,
  camX: number,
  camY: number,
  camZ: number,
  tanHalfFov: number,
  screenWidth: number,
  maxPixelError = 1.5,
  lodOverride = -1,
): number {
  if (!errors || errors.length <= 1)
    return 0;

  const maxLevel = errors.length - 1;
  if (lodOverride >= 0)
    return Math.min(lodOverride, maxLevel);

  if (maxPixelError <= 0 || tanHalfFov <= 0 || screenWidth <= 0)
    return 0;

  // Distance from camera to nearest point on the world AABB (0 when camera is inside the box).
  const ox = Math.max(Math.abs(centerX - camX) - extentX, 0);
  const oy = Math.max(Math.abs(centerY - camY) - extentY, 0);
  const oz = Math.max(Math.abs(centerZ - camZ) - extentZ, 0);
  const distance = Math.sqrt(ox * ox + oy * oy + oz * oz);
  if (!(distance > 0))
    return 0;

  const radius = Math.sqrt(extentX * extentX + extentY * extentY + extentZ * extentZ);
  const units = (radius * screenWidth * 0.5) / (tanHalfFov * maxPixelError) / distance;

  const kept = Math.max(0, Math.min(keptLevel, maxLevel));
  if (errors[kept] * units > 1.0)
    return coarsestLevelUnder(errors, 1.0, units);

  return Math.max(kept, coarsestLevelUnder(errors, LOD_LEVEL_HYSTERESIS, units));
}

/**
 * Select a mesh LOD level for an orthographic directional shadow cascade using shadow texels per world unit
 * (`texelsPerUnit = shadowResolution / cascadeWorldWidth`).
 */
export function chooseLodByTexels(
  errors: readonly number[] | undefined,
  worldRadius: number,
  texelsPerUnit: number,
  maxTexelError = 1.5,
  lodOverride = -1,
): number {
  if (!errors || errors.length <= 1)
    return 0;

  const maxLevel = errors.length - 1;
  if (lodOverride >= 0)
    return Math.min(lodOverride, maxLevel);

  if (maxTexelError <= 0 || texelsPerUnit <= 0 || worldRadius <= 0)
    return 0;

  const units = (worldRadius * texelsPerUnit) / maxTexelError;
  return coarsestLevelUnder(errors, 1.0, units);
}

function coarsestLevelUnder(errors: readonly number[], limit: number, units: number): number {
  let level = 0;
  for (let k = 1; k < errors.length; k++) {
    if (errors[k] * units <= limit)
      level = k;
  }
  return level;
}
