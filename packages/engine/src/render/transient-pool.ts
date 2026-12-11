/**
 * Pooled transient GPU texture allocator keyed by `(role, width, height, format, samples, usage, ...)`
 * with idle-frame eviction and per-texture destroy callbacks for fine-grained bind-group invalidation.
 * Ported from Borealis (`Borealis/Gpu/TransientTextures.cs`).
 */

/** Default number of consecutive idle renders before an unused transient texture is released. */
export const DEFAULT_IDLE_RENDERS_BEFORE_RELEASE = 8;

/** Named transient scratch roles (extensible with custom strings). */
export type TransientTextureRole =
  | "pick"
  | "pickDepth"
  | "fogScratch"
  | "bloom"
  | "bloomDepth"
  | "depthChain"
  | "normalsGbuffer"
  | "contactShadowMask"
  | "ssrTrace"
  | "postScratch"
  | (string & {});

/** Shape descriptor for acquiring a pooled transient texture. */
export interface TransientTextureDesc {
  width: number;
  height: number;
  format: GPUTextureFormat;
  usage: GPUTextureUsageFlags;
  sampleCount?: number;
  mipLevelCount?: number;
  depthOrArrayLayers?: number;
  dimension?: GPUTextureDimension;
  label?: string;
}

/** A borrowed transient texture and its cached default view. */
export interface TransientTextureEntry {
  readonly role: TransientTextureRole;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly width: number;
  readonly height: number;
  readonly depthOrArrayLayers: number;
  readonly format: GPUTextureFormat;
  readonly sampleCount: number;
  readonly mipLevelCount: number;
  readonly usage: GPUTextureUsageFlags;
  readonly dimension: GPUTextureDimension;
}

/** Callback invoked right before a pooled texture is destroyed, for fine-grained bind-group invalidation. */
export type TransientDestroyCallback = (texture: GPUTexture, role: TransientTextureRole) => void;

/** Diagnostic statistics for {@link TransientTexturePool}. */
export interface TransientPoolStats {
  /** Total textures currently alive in the pool. */
  totalTextures: number;
  /** Textures currently loaned out during the active render. */
  loanedTextures: number;
  /** Estimated GPU memory in bytes occupied by pooled textures. */
  estimatedBytes: number;
  /** Cumulative count of textures evicted due to idleness. */
  evictedCount: number;
  /** Cumulative cache hits (reused textures). */
  hits: number;
  /** Cumulative cache misses (newly allocated textures). */
  misses: number;
}

interface PoolRecord {
  key: string;
  entry: TransientTextureEntry;
  estimatedBytes: number;
  loaned: boolean;
  idle: number;
}

/** Approximate bytes per texel for common transient render/compute texture formats. */
export function transientFormatBytes(format: GPUTextureFormat): number {
  switch (format) {
    case "r8unorm":
    case "r8snorm":
    case "r8uint":
    case "r8sint":
    case "stencil8":
      return 1;
    case "r16float":
    case "r16uint":
    case "r16sint":
    case "rg8unorm":
    case "rg8snorm":
    case "rg8uint":
    case "rg8sint":
    case "depth16unorm":
      return 2;
    case "rgba16float":
    case "rgba16uint":
    case "rgba16sint":
    case "rg32float":
    case "rg32uint":
    case "rg32sint":
    case "depth32float-stencil8":
      return 8;
    case "rgba32float":
    case "rgba32uint":
    case "rgba32sint":
      return 16;
    default:
      // rgba8unorm, rgba8unorm-srgb, bgra8unorm, rgb10a2unorm, rg11b10ufloat, r32float, r32uint, depth32float, depth24plus, ...
      return 4;
  }
}

function estimateTransientBytes(desc: Required<Pick<TransientTextureDesc, "width" | "height" | "depthOrArrayLayers" | "format" | "sampleCount" | "mipLevelCount">>): number {
  const bpp = transientFormatBytes(desc.format);
  let total = 0;
  for (let mip = 0; mip < desc.mipLevelCount; mip++) {
    const w = Math.max(1, desc.width >> mip);
    const h = Math.max(1, desc.height >> mip);
    total += w * h * desc.depthOrArrayLayers * desc.sampleCount * bpp;
  }
  return total;
}

function shapeKey(
  role: string,
  width: number,
  height: number,
  depthOrArrayLayers: number,
  format: GPUTextureFormat,
  sampleCount: number,
  mipLevelCount: number,
  usage: GPUTextureUsageFlags,
  dimension: GPUTextureDimension,
): string {
  return `${role}|${width}x${height}x${depthOrArrayLayers}|${format}|s${sampleCount}|m${mipLevelCount}|u${usage}|${dimension}`;
}

/**
 * Pool of temporary GPU textures borrowed during a render and returned in {@link endRender}.
 *
 * Textures unused for {@link idleRendersBeforeRelease} consecutive renders are destroyed automatically,
 * firing registered destroy listeners so bind groups referencing only those textures can be invalidated
 * without clearing unrelated bind groups.
 */
export class TransientTexturePool {
  readonly idleRendersBeforeRelease: number;
  readonly stats: TransientPoolStats = {
    totalTextures: 0,
    loanedTextures: 0,
    estimatedBytes: 0,
    evictedCount: 0,
    hits: 0,
    misses: 0,
  };

  private readonly records: PoolRecord[] = [];
  private readonly destroyListeners = new Set<TransientDestroyCallback>();

  constructor(
    private readonly device: GPUDevice,
    options?: { idleRendersBeforeRelease?: number; onDestroy?: TransientDestroyCallback },
  ) {
    this.idleRendersBeforeRelease = Math.max(1, options?.idleRendersBeforeRelease ?? DEFAULT_IDLE_RENDERS_BEFORE_RELEASE);
    if (options?.onDestroy)
      this.destroyListeners.add(options.onDestroy);
  }

  /** Register a listener invoked whenever a pooled texture is destroyed (evicted or disposed). */
  addDestroyListener(callback: TransientDestroyCallback): void {
    this.destroyListeners.add(callback);
  }

  /** Unregister a previously registered destroy listener. */
  removeDestroyListener(callback: TransientDestroyCallback): void {
    this.destroyListeners.delete(callback);
  }

  /**
   * Borrow a transient texture matching `(role, desc)`. The same underlying texture is never loaned
   * twice within the same render before {@link endRender} is called.
   */
  acquire(role: TransientTextureRole, desc: TransientTextureDesc): TransientTextureEntry {
    const width = Math.max(1, Math.trunc(desc.width));
    const height = Math.max(1, Math.trunc(desc.height));
    const depthOrArrayLayers = Math.max(1, Math.trunc(desc.depthOrArrayLayers ?? 1));
    const sampleCount = Math.max(1, Math.trunc(desc.sampleCount ?? 1));
    const mipLevelCount = Math.max(1, Math.trunc(desc.mipLevelCount ?? 1));
    const dimension: GPUTextureDimension = desc.dimension ?? "2d";
    const key = shapeKey(role, width, height, depthOrArrayLayers, desc.format, sampleCount, mipLevelCount, desc.usage, dimension);

    for (let i = 0; i < this.records.length; i++) {
      const record = this.records[i];
      if (record.loaned || record.key !== key)
        continue;

      record.loaned = true;
      record.idle = 0;
      this.stats.loanedTextures++;
      this.stats.hits++;
      return record.entry;
    }

    const texture = this.device.createTexture({
      label: desc.label ?? `transient ${role}`,
      size: depthOrArrayLayers > 1 || dimension === "3d" ? [width, height, depthOrArrayLayers] : [width, height],
      format: desc.format,
      sampleCount,
      mipLevelCount,
      usage: desc.usage,
      dimension,
    });
    const view = texture.createView();
    const entry: TransientTextureEntry = {
      role,
      texture,
      view,
      width,
      height,
      depthOrArrayLayers,
      format: desc.format,
      sampleCount,
      mipLevelCount,
      usage: desc.usage,
      dimension,
    };
    const estimatedBytes = estimateTransientBytes({ width, height, depthOrArrayLayers, format: desc.format, sampleCount, mipLevelCount });
    this.records.push({ key, entry, estimatedBytes, loaned: true, idle: 0 });
    this.stats.totalTextures = this.records.length;
    this.stats.loanedTextures++;
    this.stats.estimatedBytes += estimatedBytes;
    this.stats.misses++;
    return entry;
  }

  /**
   * Release all textures borrowed during the current render back to the pool, increment idle counters on
   * unborrowed entries, and destroy any texture idle for {@link idleRendersBeforeRelease} renders.
   * Returns the number of evicted textures.
   */
  endRender(): number {
    let evicted = 0;
    for (let i = this.records.length - 1; i >= 0; i--) {
      const record = this.records[i];
      if (record.loaned) {
        record.loaned = false;
        record.idle = 0;
        continue;
      }

      if (++record.idle < this.idleRendersBeforeRelease)
        continue;

      this.destroyRecord(record);
      this.records.splice(i, 1);
      evicted++;
      this.stats.evictedCount++;
    }

    this.stats.loanedTextures = 0;
    this.stats.totalTextures = this.records.length;
    return evicted;
  }

  /** Destroy every pooled texture immediately and invoke destroy listeners for each. */
  dispose(): void {
    for (let i = this.records.length - 1; i >= 0; i--)
      this.destroyRecord(this.records[i]);

    this.records.length = 0;
    this.stats.totalTextures = 0;
    this.stats.loanedTextures = 0;
    this.stats.estimatedBytes = 0;
  }

  private destroyRecord(record: PoolRecord): void {
    this.stats.estimatedBytes = Math.max(0, this.stats.estimatedBytes - record.estimatedBytes);
    for (const listener of this.destroyListeners)
      listener(record.entry.texture, record.entry.role);
    record.entry.texture.destroy();
  }
}
