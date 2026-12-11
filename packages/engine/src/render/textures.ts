import { Log } from "../core/log.ts";
import { ResourceLibrary } from "../resources/resource-library.ts";
import { Texture } from "../resources/assets.ts";
import type { CompiledTextureEntry } from "../resources/compiled-assets.ts";
import { AssetDownloads, type AssetDownload } from "../resources/downloads.ts";
import { AssetWorkers } from "./codecs/asset-workers.ts";
import { chooseTranscodeTarget, compressionSupport, formatBlockInfo, textureByteSize, type CompressionSupport } from "./codecs/texture-formats.ts";
import type { RenderSettings } from "./render-settings.ts";
import type { UploadQueue } from "./upload-budget.ts";
import { lazyRenderPipelines, type LazyPipelines } from "./pipeline-cache.ts";

/** Which built-in 1x1 texture stands in while a texture loads, or when it is missing. */
export type TextureFallback = "white" | "black" | "normal" | "grey" | "transparent";

/** Color textures decode sRGB; data textures (normals, roughness, masks) stay linear. */
export type TextureColorSpace = "srgb" | "linear";

/** Default idle duration (30 seconds) before LRU eviction considers a texture eligible. */
export const DEFAULT_TEXTURE_IDLE_EVICT_MS = 30_000;

/** Optional wiring for {@link TextureCache}. */
export interface TextureCacheOptions {
  /** Frame-budgeted upload queue; falls back to immediate upload when omitted or inactive. */
  uploadQueue?: UploadQueue;
  /** Renderer settings supplying `maxTextureDimension` and `textureVramBudgetMb`. */
  settings?: RenderSettings;
  /** Optional callback fired right before a texture is destroyed (eviction or hot-reload invalidation). */
  onTextureDestroyed?: (texture: GPUTexture, path: string) => void;
}

/**
 * Lightweight handle to a cached texture's LRU timestamps, returned by {@link TextureCache.get} so cached material
 * and sky bind groups can refresh active textures in O(1) without map lookups or string hashing.
 */
export interface TextureUsageToken {
  lastUsedFrame: number;
  lastUsedAt: number;
}

/** One cached texture. */
interface CacheEntry extends TextureUsageToken {
  /** Normalized asset path. */
  path: string;
  /** Load progress. */
  status: "loading" | "ready" | "error";
  /** The GPU texture once ready. */
  texture: GPUTexture | null;
  /** Its default view once ready. */
  view: GPUTextureView | null;
  /** GPU bytes it occupies, for {@link TextureStats}. */
  bytes: number;
  /** Uploaded block-compressed. */
  compressed: boolean;
  /** Last render frame number that accessed this texture. */
  lastUsedFrame: number;
  /** Last timestamp (`performance.now()`) that accessed this texture, for >30s LRU eviction. */
  lastUsedAt: number;
}

/** GPU memory held by loaded textures and loads still in flight (profiling, load screens). */
export interface TextureStats {
  /** Textures resident. */
  textures: number;
  /** Of those, uploaded block-compressed. */
  compressed: number;
  /** GPU bytes including mip chains. */
  bytes: number;
  /** Bytes fetched for textures (compiled KTX2 or source images). */
  downloadBytes: number;
  /** Loads started and not finished. */
  pending: number;
  /** Milliseconds the main thread spent creating and filling textures (uploads, mip generation). */
  mainThreadMs: number;
  /** `performance.now()` when the latest load finished. */
  lastLoadedAt: number;
  /** Cumulative count of textures evicted by LRU VRAM pressure. */
  evicted: number;
}

const MIP_SHADER = /* wgsl */ `
struct VsOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };

@vertex fn vs(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var out: VsOut;
  out.position = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  return out;
}

@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;

@fragment fn fs(in: VsOut) -> @location(0) vec4f {
  return textureSample(src, samp, in.uv);
}
`;

/**
 * Most bytes one staging buffer of a compiled texture carries. Creating a buffer mapped at creation costs the main
 * thread about 0.5 ms per MiB on a cold allocation (a 4096x4096 BC5 normal map's 21 MiB took 11 ms in one frame
 * after undocking at Haven), so large textures upload in pieces the upload queue spreads over frames.
 */
export const TEXTURE_STAGING_CHUNK_BYTES = 4 * 1024 * 1024;

/** One `copyBufferToTexture` of a {@link StagingChunk}: whole block rows of one mip level. */
export interface StagingCopy {
  /** Mip level written. */
  mipLevel: number;
  /** Byte offset of the first row within the chunk's staging buffer. */
  offset: number;
  /** Bytes per row of blocks, as in the transcoded data (a multiple of 256). */
  bytesPerRow: number;
  /** Rows of blocks copied. */
  rows: number;
  /** First texel row written. */
  originY: number;
  /** Copy width in texels (whole blocks). */
  width: number;
  /** Copy height in texels (whole blocks). */
  height: number;
}

/** A contiguous byte range of a transcoded texture uploaded through one staging buffer. */
export interface StagingChunk {
  /** First byte in the transcoded data. */
  start: number;
  /** One past the last byte. */
  end: number;
  /** The copies it feeds, in mip order. */
  copies: StagingCopy[];
}

/**
 * Split a transcoded mip chain (levels laid out back to back, as the asset worker writes them) into contiguous
 * chunks of at most `maxBytes`, cutting levels at block-row boundaries. Small trailing mips share a chunk. A single
 * row larger than `maxBytes` still gets a chunk of its own.
 */
export function planStagingChunks(levels: readonly { offset: number; bytesPerRow: number; rowsPerImage: number; width: number; height: number }[], maxBytes: number): StagingChunk[] {
  const chunks: StagingChunk[] = [];
  let current: StagingChunk | null = null;
  for (let mipLevel = 0; mipLevel < levels.length; mipLevel++) {
    const level = levels[mipLevel];
    const blockHeight = level.height / level.rowsPerImage;
    let row = 0;
    while (row < level.rowsPerImage) {
      const at = level.offset + row * level.bytesPerRow;
      let room = current ? maxBytes - (current.end - current.start) : 0;
      if (!current || room < level.bytesPerRow) {
        current = { start: at, end: at, copies: [] };
        chunks.push(current);
        room = maxBytes;
      }

      const rows = Math.min(level.rowsPerImage - row, Math.max(1, Math.floor(room / level.bytesPerRow)));
      current.copies.push({ mipLevel, offset: at - current.start, bytesPerRow: level.bytesPerRow, rows, originY: row * blockHeight, width: level.width, height: rows * blockHeight });
      current.end = at + rows * level.bytesPerRow;
      row += rows;
    }
  }
  return chunks;
}

/** Estimate the effective mip-0 dimensions after applying a `maxDimension` cap (respecting block alignment). */
function cappedDimensions(width: number, height: number, maxDimension: number | undefined): [number, number] {
  if (!maxDimension || maxDimension <= 0)
    return [width, height];

  let w = width;
  let h = height;
  while (Math.max(w, h) > maxDimension && (w > 4 || h > 4)) {
    const nw = Math.max(1, w >> 1);
    const nh = Math.max(1, h >> 1);
    if (nw % 4 !== 0 || nh % 4 !== 0)
      break;
    w = nw;
    h = nh;
  }
  return [w, h];
}

/**
 * GPU textures keyed by (normalized asset path, color space). Requests return a fallback view
 * immediately and swap in the real texture when it arrives; {@link version} bumps on every arrival
 * or eviction so materials know to rebuild their bind groups.
 *
 * When an {@link UploadQueue} is attached and draining, GPU copies and mip generation are batched
 * into the frame's upload budget instead of issuing per-asset `queue.submit()` bursts.
 */
export class TextureCache {
  /** Increments whenever any texture finishes loading, invalidates, or evicts. */
  version = 0;

  /**
   * Increments ONLY when a cached GPU texture is destroyed (LRU eviction or hot-reload invalidation), so already
   * complete material/sky bind groups rebuild before submitting a frame without churning on new texture arrivals.
   */
  invalidationVersion = 0;

  /** Memory and loading counters. */
  readonly stats: TextureStats = { textures: 0, compressed: 0, bytes: 0, downloadBytes: 0, pending: 0, mainThreadMs: 0, lastLoadedAt: 0, evicted: 0 };

  /** Cached textures by `colorSpace:path`. */
  private readonly entries = new Map<string, CacheEntry>();
  /** Built-in stand-in textures. */
  private readonly fallbacks = new Map<TextureFallback, GPUTextureView>();
  /** Mip generation pipelines per render format, compiled on first use or by {@link warmPipelines}. */
  private readonly mipPipelines: LazyPipelines<GPUTextureFormat, GPURenderPipeline>;
  /** Sampler the mip generator reads the previous level with. */
  private readonly mipSampler: GPUSampler;
  /** The mip generator's shader, created on first use. */
  private mipModule: GPUShaderModule | null = null;
  /** Block compression the device was created with. */
  private readonly support: CompressionSupport;
  /** Paths whose compiled variant is ignored because the source changed since (editor hot reload). */
  private readonly sourceOnly = new Set<string>();

  private uploadQueue: UploadQueue | null;
  private settings: RenderSettings | null;
  private onTextureDestroyed: ((texture: GPUTexture, path: string) => void) | null;
  private currentFrame = 0;
  private currentNowMs = 0;

  constructor(private readonly device: GPUDevice, options?: TextureCacheOptions) {
    this.uploadQueue = options?.uploadQueue ?? null;
    this.settings = options?.settings ?? null;
    this.onTextureDestroyed = options?.onTextureDestroyed ?? null;
    this.mipSampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
    this.mipPipelines = lazyRenderPipelines(device, "mipmap", (format: GPUTextureFormat) => this.mipPipelineDescriptor(format));
    this.support = compressionSupport(device);

    const solid = (name: TextureFallback, rgba: number[]) => {
      const texture = device.createTexture({ label: `fallback ${name}`, size: [1, 1], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      device.queue.writeTexture({ texture }, new Uint8Array(rgba), { bytesPerRow: 4 }, [1, 1]);
      this.fallbacks.set(name, texture.createView());
    };

    solid("white", [255, 255, 255, 255]);
    solid("black", [0, 0, 0, 255]);
    solid("normal", [128, 128, 255, 255]);
    solid("grey", [128, 128, 128, 255]);
    solid("transparent", [0, 0, 0, 0]);
  }

  /** Attach or detach a frame-budgeted {@link UploadQueue}. */
  setUploadQueue(queue: UploadQueue | null): void {
    this.uploadQueue = queue;
  }

  /** Attach or detach {@link RenderSettings} (`maxTextureDimension`, `textureVramBudgetMb`). */
  setSettings(settings: RenderSettings | null): void {
    this.settings = settings;
  }

  /** Register a callback invoked right before any cached texture is destroyed. */
  setOnTextureDestroyed(callback: ((texture: GPUTexture, path: string) => void) | null): void {
    this.onTextureDestroyed = callback;
  }

  /**
   * Stamp the active render frame and run soft-VRAM-ceiling LRU eviction when `stats.bytes` exceeds
   * `settings.textureVramBudgetMb` (if configured).
   */
  beginFrame(frame: number, nowMs: number = performance.now()): number {
    this.currentFrame = frame;
    this.currentNowMs = nowMs;

    const budgetMb = this.settings?.textureVramBudgetMb ?? 0;
    if (budgetMb > 0) {
      const softCapBytes = budgetMb * 1024 * 1024;
      if (this.stats.bytes > softCapBytes)
        return this.evictIdle(softCapBytes, DEFAULT_TEXTURE_IDLE_EVICT_MS, nowMs);
    }

    return 0;
  }

  /**
   * Evict ready textures that have gone unused for at least `idleMs` (default 30 s) whenever resident
   * `stats.bytes` exceeds `softBudgetBytes`, oldest first, stopping once under budget.
   */
  evictIdle(
    softBudgetBytes: number = (this.settings?.textureVramBudgetMb ?? 512) * 1024 * 1024,
    idleMs: number = DEFAULT_TEXTURE_IDLE_EVICT_MS,
    nowMs: number = this.currentNowMs || performance.now(),
  ): number {
    if (softBudgetBytes <= 0 || this.stats.bytes <= softBudgetBytes)
      return 0;

    const candidates: Array<{ key: string; entry: CacheEntry }> = [];
    for (const [key, entry] of this.entries) {
      if (entry.status !== "ready" || !entry.texture)
        continue;
      if (this.currentFrame > 0 && this.currentFrame - entry.lastUsedFrame < 2)
        continue;
      if (nowMs - entry.lastUsedAt < idleMs)
        continue;
      candidates.push({ key, entry });
    }

    if (candidates.length === 0)
      return 0;

    candidates.sort((a, b) => a.entry.lastUsedAt - b.entry.lastUsedAt);

    let evicted = 0;
    for (let i = 0; i < candidates.length && this.stats.bytes > softBudgetBytes; i++) {
      const { key, entry } = candidates[i];
      const texture = entry.texture!;
      this.onTextureDestroyed?.(texture, entry.path);
      texture.destroy();
      this.stats.textures--;
      this.stats.bytes = Math.max(0, this.stats.bytes - entry.bytes);
      if (entry.compressed)
        this.stats.compressed--;
      this.stats.evicted++;
      this.entries.delete(key);
      evicted++;
    }

    if (evicted > 0) {
      this.version++;
      this.invalidationVersion++;
    }

    return evicted;
  }

  /** Refresh LRU timestamps for textures referenced by a cached material or sky bind group drawn this frame. */
  touch(tokens: readonly (TextureUsageToken | null)[]): void {
    const frame = this.currentFrame;
    const now = this.currentNowMs || performance.now();
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token) {
        token.lastUsedFrame = frame;
        token.lastUsedAt = now;
      }
    }
  }

  /** A built-in 1x1 texture. */
  fallback(kind: TextureFallback): GPUTextureView {
    return this.fallbacks.get(kind)!;
  }

  /**
   * The view for `path`, or `fallback` while it loads / when it is missing. `ready` reports whether the
   * returned view is the final texture, so callers can rebuild once it lands.
   */
  get(path: string | null | undefined, colorSpace: TextureColorSpace, fallback: TextureFallback): { view: GPUTextureView; ready: boolean; token: TextureUsageToken | null } {
    if (!path)
      return { view: this.fallback(fallback), ready: true, token: null };

    const normalized = ResourceLibrary.normalizePath(path);
    const key = `${colorSpace}:${normalized}`;
    const now = this.currentNowMs || performance.now();
    let entry = this.entries.get(key);

    if (!entry) {
      entry = { path: normalized, status: "loading", texture: null, view: null, bytes: 0, compressed: false, lastUsedFrame: this.currentFrame, lastUsedAt: now };
      this.entries.set(key, entry);
      void this.load(normalized, colorSpace, entry);
    } else {
      entry.lastUsedFrame = this.currentFrame;
      entry.lastUsedAt = now;
    }

    if (entry.status === "ready" && entry.view)
      return { view: entry.view, ready: true, token: entry };

    return { view: this.fallback(fallback), ready: entry.status === "error", token: entry };
  }

  /** The loaded GPU texture for `path`, or null while it loads, after an error, or if never requested. */
  peekTexture(path: string, colorSpace: TextureColorSpace): GPUTexture | null {
    const entry = this.entries.get(`${colorSpace}:${ResourceLibrary.normalizePath(path)}`);
    if (!entry)
      return null;

    entry.lastUsedFrame = this.currentFrame;
    entry.lastUsedAt = this.currentNowMs || performance.now();
    return entry.status === "ready" ? entry.texture : null;
  }

  /** Forget a texture so the next request reloads it (editor hot reload). It reloads from its source. */
  invalidate(path: string): void {
    const normalized = ResourceLibrary.normalizePath(path);
    this.sourceOnly.add(normalized);
    for (const colorSpace of ["srgb", "linear"]) {
      const key = `${colorSpace}:${normalized}`;
      const entry = this.entries.get(key);
      if (entry?.texture) {
        this.onTextureDestroyed?.(entry.texture, entry.path);
        this.stats.textures--;
        this.stats.bytes = Math.max(0, this.stats.bytes - entry.bytes);
        if (entry.compressed)
          this.stats.compressed--;

        entry.texture.destroy();
      }

      this.entries.delete(key);
    }

    this.version++;
    this.invalidationVersion++;
  }

  /** Load `path` into `entry`: the compiled variant when there is one, else the source image. */
  private async load(path: string, colorSpace: TextureColorSpace, entry: CacheEntry): Promise<void> {
    this.stats.pending++;
    let download: AssetDownload | null = null;
    try {
      const provider = ResourceLibrary.provider;
      if (!provider)
        throw new Error("no asset provider");

      const compiled = this.sourceOnly.has(path) ? undefined : (await provider.compiled?.())?.textures[path];
      // Tracked from fetch to upload, so loading screens count the texture until it is resident.
      download = AssetDownloads.begin(path, compiled?.bytes ?? ResourceLibrary.manifestEntry(path)?.size ?? 0, "textures");
      let texture: GPUTexture | null = null;
      if (compiled) {
        try {
          texture = await this.loadCompiled(path, compiled, colorSpace);
        } catch (error) {
          Log.warning(`Compiled texture for ${path} failed, loading the source: ${error instanceof Error ? error.message : error}`);
        }
      }

      texture ??= await this.loadSource(path, colorSpace);

      // If invalidated while loading, discard the freshly uploaded texture cleanly.
      const key = `${colorSpace}:${path}`;
      if (this.entries.get(key) !== entry) {
        texture.destroy();
        return;
      }

      entry.texture = texture;
      entry.view = texture.createView();
      entry.bytes = textureByteSize(texture.format, texture.width, texture.height, texture.mipLevelCount);
      entry.compressed = formatBlockInfo(texture.format).blockSize > 1;
      entry.lastUsedFrame = this.currentFrame;
      entry.lastUsedAt = this.currentNowMs || performance.now();
      entry.status = "ready";
      this.stats.textures++;
      this.stats.bytes += entry.bytes;
      if (entry.compressed)
        this.stats.compressed++;

      const resource = ResourceLibrary.peek<Texture>(path);
      if (resource instanceof Texture) {
        resource.width = texture.width;
        resource.height = texture.height;
        resource.renderData ??= entry.view;
      }
    } catch (error) {
      entry.status = "error";
      download?.fail();
      Log.warning(`Texture ${path} failed to load: ${error instanceof Error ? error.message : error}`);
    } finally {
      download?.end();
      this.stats.pending--;
      this.stats.lastLoadedAt = performance.now();
    }

    this.version++;
  }

  /** Transcode a compiled KTX2 on an asset worker and copy its mip chain into a new texture. */
  private async loadCompiled(path: string, compiled: CompiledTextureEntry, colorSpace: TextureColorSpace): Promise<GPUTexture> {
    const workers = AssetWorkers.shared;
    const provider = ResourceLibrary.provider!;
    if (!workers)
      throw new Error("asset workers are unavailable");

    const maxDimension = this.settings?.maxTextureDimension;
    const [effW, effH] = cappedDimensions(compiled.width, compiled.height, maxDimension);
    const target = chooseTranscodeTarget(compiled.channels, compiled.codec, colorSpace === "srgb", this.support, effW, effH);
    const url = provider.url?.(compiled.file);
    const result = await workers.transcodeTexture(
      url ? { url } : { bytes: await provider.readBinary(compiled.file) },
      target,
      maxDimension ? { maxDimension } : undefined,
    );
    this.stats.downloadBytes += result.downloadBytes;

    let texture: GPUTexture | null = null;
    let failed = false;
    const chunks = planStagingChunks(result.levels, TEXTURE_STAGING_CHUNK_BYTES);
    const source = new Uint8Array(result.data);

    // A buffer mapped at creation takes its piece of the mip chain in one copy and never waits on the GPU process,
    // unlike queue.writeTexture, which stalls the main thread while the GPU process is busy (seen at 1.2 s on first
    // load). Pieces of at most TEXTURE_STAGING_CHUNK_BYTES keep each buffer's creation short.
    const recordChunk = (encoder: GPUCommandEncoder, chunk: StagingChunk): GPUBuffer | null => {
      if (failed)
        return null;

      const started = performance.now();
      texture ??= this.device.createTexture({
        label: path,
        size: [result.width, result.height],
        format: target.gpuFormat,
        mipLevelCount: result.levels.length,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });

      const length = chunk.end - chunk.start;
      const staging = this.device.createBuffer({
        label: `${path} upload`,
        size: Math.max(4, Math.ceil(length / 4) * 4),
        usage: GPUBufferUsage.COPY_SRC,
        mappedAtCreation: true,
      });
      new Uint8Array(staging.getMappedRange(), 0, length).set(source.subarray(chunk.start, chunk.end));
      staging.unmap();

      for (const copy of chunk.copies) {
        encoder.copyBufferToTexture(
          { buffer: staging, offset: copy.offset, bytesPerRow: copy.bytesPerRow, rowsPerImage: copy.rows },
          { texture, mipLevel: copy.mipLevel, origin: [0, copy.originY] },
          [copy.width, copy.height],
        );
      }

      this.stats.mainThreadMs += performance.now() - started;
      return staging;
    };

    // Copies of earlier pieces may already be recorded on this frame's encoder, so a failed texture is destroyed
    // after the frame is submitted.
    const fail = () => {
      failed = true;
      const doomed = texture;
      texture = null;
      if (doomed)
        queueMicrotask(() => doomed.destroy());
    };

    if (this.uploadQueue) {
      const queue = this.uploadQueue;
      await Promise.all(chunks.map((chunk) => {
        let staging: GPUBuffer | null = null;
        return queue.enqueue(this.device, {
          category: "textures",
          bytes: chunk.end - chunk.start,
          label: `${path} upload`,
          needsSubmit: true,
          execute: (encoder) => {
            staging = recordChunk(encoder!, chunk);
          },
          onComplete: () => {
            staging?.destroy();
            staging = null;
          },
          onError: () => {
            const doomed = staging;
            staging = null;
            if (doomed)
              queueMicrotask(() => doomed.destroy());
            fail();
          },
        });
      }));
      if (failed || !texture)
        throw new Error("upload failed");
      return texture;
    }

    const encoder = this.device.createCommandEncoder({ label: `${path} upload` });
    const stagings = chunks.map((chunk) => recordChunk(encoder, chunk));
    this.device.queue.submit([encoder.finish()]);
    for (const staging of stagings)
      staging?.destroy();
    return texture!;
  }

  /** Decode a source image with the browser and build its mip chain on the GPU. */
  private async loadSource(path: string, colorSpace: TextureColorSpace): Promise<GPUTexture> {
    const provider = ResourceLibrary.provider!;
    const url = provider.url?.(path);
    let blob: Blob;

    if (url) {
      const response = await fetch(url);
      if (!response.ok)
        throw new Error(`HTTP ${response.status}`);

      blob = await response.blob();
    } else {
      blob = new Blob([await provider.readBinary(path)]);
    }

    this.stats.downloadBytes += blob.size;
    const bitmap = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
    const format: GPUTextureFormat = colorSpace === "srgb" ? "rgba8unorm-srgb" : "rgba8unorm";
    const mipLevelCount = Math.floor(Math.log2(Math.max(bitmap.width, bitmap.height))) + 1;
    const uploadBytes = textureByteSize(format, bitmap.width, bitmap.height, mipLevelCount);
    const state: { texture: GPUTexture | null } = { texture: null };
    let closed = false;
    const closeBitmap = () => {
      if (!closed) {
        closed = true;
        bitmap.close();
      }
    };

    const recordUpload = (encoder: GPUCommandEncoder | null) => {
      const started = performance.now();
      const created = this.device.createTexture({
        label: path,
        size: [bitmap.width, bitmap.height],
        format,
        mipLevelCount,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      state.texture = created;

      this.device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: created }, [bitmap.width, bitmap.height]);
      closeBitmap();
      if (mipLevelCount > 1 && encoder)
        this.encodeMips(encoder, created, format, mipLevelCount);
      this.stats.mainThreadMs += performance.now() - started;
    };

    if (this.uploadQueue) {
      await this.uploadQueue.enqueue(this.device, {
        category: "textures",
        bytes: uploadBytes,
        label: `${path} source`,
        needsSubmit: mipLevelCount > 1,
        execute: (encoder) => recordUpload(encoder),
        onComplete: closeBitmap,
        onError: () => {
          closeBitmap();
          state.texture?.destroy();
          state.texture = null;
        },
      });
      return state.texture!;
    }

    const encoder = mipLevelCount > 1 ? this.device.createCommandEncoder({ label: "mipmaps" }) : null;
    try {
      recordUpload(encoder);
      if (encoder)
        this.device.queue.submit([encoder.finish()]);
      return state.texture!;
    } catch (error) {
      closeBitmap();
      state.texture?.destroy();
      throw error;
    }
  }

  /**
   * Compile the mip generators for the formats uncompressed images upload as (`rgba8unorm`, and its sRGB view)
   * ahead of the first such texture streaming in during play. Resolves when they are ready.
   */
  warmPipelines(): Promise<unknown> {
    return Promise.all([this.mipPipelines.warm("rgba8unorm"), this.mipPipelines.warm("rgba8unorm-srgb")]);
  }

  /** The mip generator's pipeline descriptor for a render format. */
  private mipPipelineDescriptor(format: GPUTextureFormat): GPURenderPipelineDescriptor {
    this.mipModule ??= this.device.createShaderModule({ label: "mipmap", code: MIP_SHADER });
    return {
      label: `mipmap ${format}`,
      layout: "auto",
      vertex: { module: this.mipModule, entryPoint: "vs" },
      fragment: { module: this.mipModule, entryPoint: "fs", targets: [{ format }] },
      primitive: { topology: "triangle-list" },
    };
  }

  /** Record mip 1..levels-1 downsample render passes onto `encoder`. */
  private encodeMips(encoder: GPUCommandEncoder, texture: GPUTexture, format: GPUTextureFormat, levels: number): void {
    if (levels <= 1)
      return;

    const pipeline = this.mipPipelines.get(format);

    for (let level = 1; level < levels; level++) {
      const bindGroup = this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: texture.createView({ baseMipLevel: level - 1, mipLevelCount: 1 }) },
          { binding: 1, resource: this.mipSampler },
        ],
      });

      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: texture.createView({ baseMipLevel: level, mipLevelCount: 1 }), loadOp: "clear", storeOp: "store" }],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
    }
  }
}
