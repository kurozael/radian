import type { Scene } from "../../core/scene.ts";
import type { Vector3 } from "../../math/vector3.ts";
import type { Rotation } from "../../math/rotation.ts";
import type { TextureCache } from "../textures.ts";
import { POST_HDR_FORMAT, POST_LDR_FORMAT, type PostGpu } from "./gpu.ts";
import type { ExposureSettings } from "./post-math.ts";
import { RenderStage } from "../../components/post-processing.ts";

export { RenderStage };

/** The view being post processed. Matrices are camera-relative (origin at the camera), reverse-Z, infinite far. */
export interface PostView {
  /** Camera world position. */
  position: Vector3;
  /** Camera world rotation. */
  rotation: Rotation;
  /** Vertical field of view in degrees. */
  verticalFov: number;
  /** Near plane distance. */
  zNear: number;
  /** Camera-relative view-projection, column-major. */
  viewProjection: Float32Array;
  /** Its inverse. */
  inverseViewProjection: Float32Array;
  /** Last frame's camera-relative view-projection for this view (equal to the current one on the first frame). */
  previousViewProjection: Float32Array;
  /** This frame's camera position minus last frame's. */
  cameraDelta: [number, number, number];
}

/** The sun the volumetric fog scatters, taken from the main pass's frame uniforms. */
export interface PostLighting {
  /** Direction the sun's light travels, normalized; zero when there is no sun. */
  sunDirection: [number, number, number];
  /** Sun radiance. */
  sunColor: [number, number, number];
  /** Sun fog contribution scale (engine `DirectionalLight.FogStrength`). */
  sunFogStrength: number;
}

/** Description of a pooled post texture. */
export interface PostTextureDesc {
  /** Format. */
  format: GPUTextureFormat;
  /** Width in pixels. */
  width: number;
  /** Height in pixels. */
  height: number;
  /** Depth for 3D textures. */
  depth?: number;
  /** Mip levels. */
  mips?: number;
  /** Extra usage beyond TEXTURE_BINDING | RENDER_ATTACHMENT. */
  usage?: number;
  /** "3d" for volume textures. */
  dimension?: "2d" | "3d";
}

/** Idle renders before an unused pooled post texture is evicted and destroyed (Borealis `IdleRendersBeforeRelease`). */
export const POST_IDLE_RENDERS_BEFORE_RELEASE = 12;

/** Bloom final mip state handed directly to Tonemapping when no pass sits between Bloom and Tonemapping. */
export interface FusedBloomState {
  /** Final bloom mip 0 texture view. */
  view: GPUTextureView;
  /** Red tint * scale. */
  tintR: number;
  /** Green tint * scale. */
  tintG: number;
  /** Blue tint * scale. */
  tintB: number;
  /** Bloom composite mode (0 additive, 1 screen, 2 lerp). */
  mode: number;
}

/** A pooled texture and its cached views. */
interface PooledTexture {
  /** The texture. */
  texture: GPUTexture;
  /** Description key it was created with. */
  key: string;
  /** Per-mip views. */
  views: GPUTextureView[];
  /** All-mips view. */
  full: GPUTextureView;
  /** {@link PostFrame.renderIndex} on which this texture was last requested. */
  lastUsedRender: number;
}

/** A pass scheduled into a stage (engine `PostProcessLayer`). */
interface PostLayer {
  /** Stage it runs in. */
  stage: RenderStage;
  /** Order within the stage. */
  order: number;
  /** Insertion order, for stable sorting. */
  sequence: number;
  /** Debug name. */
  name: string;
  /** The pass. */
  run: (frame: PostFrame) => void;
}

/** Inputs for one post processed view. */
export interface PostFrameInput {
  /** Scene being drawn. */
  scene: Scene;
  /** Resolved single-sample HDR colour from the main pass (rgba16float, TEXTURE_BINDING | RENDER_ATTACHMENT). */
  color: GPUTexture;
  /** Single-sample depth (reverse-Z) with TEXTURE_BINDING, or null when the main pass cannot provide one. */
  depth: GPUTexture | null;
  /** The effects bloom layer (bloom-flagged particles, sprites and lines), added to bloom unthresholded; null when empty. */
  bloomLayer?: GPUTextureView | null;
  /** The view. */
  view: PostView;
  /** Lighting for fog. */
  lighting: PostLighting;
  /** Seconds of game time (film grain animation). */
  time: number;
  /** Real seconds since the last frame (exposure adaptation). */
  deltaTime: number;
}

/**
 * Per-view state while the post stack is built and executed: the colour chain (ping-ponging HDR, then 8-bit sRGB
 * after tonemapping), pooled scratch textures and the scheduled layers.
 */
export class PostFrame {
  /** Command encoder the passes record into. */
  encoder!: GPUCommandEncoder;
  /** Frame inputs. */
  input!: PostFrameInput;
  /** Exposure scale shaders apply this frame (engine `g_flToneMapScalarLinear`). */
  exposure = 1;
  /** Auto exposure settings set by the Tonemapping effect while building; null means a fixed exposure of 1. */
  exposureSettings: ExposureSettings | null = null;
  /** True once a pass has written the display-referred buffer (or directly to the swap chain). */
  isDisplayReferred = false;
  /** Optional swap-chain target when Tonemapping can fuse presentation (no AfterPostProcess layers). */
  directOutput: GPUTextureView | null = null;
  /** Swap-chain format paired with {@link directOutput}. */
  directOutputFormat: GPUTextureFormat | null = null;
  /** True once Tonemapping wrote directly into {@link directOutput} so the pipeline skips the separate present pass. */
  presented = false;
  /** True while running the final scheduled layer of the current stage (lets Bloom fuse into Tonemapping). */
  isLastInStage = false;
  /** Pending bloom mip 0 composite to fuse directly into Tonemapping, or null. */
  fusedBloom: FusedBloomState | null = null;
  /** Monotonic frame/render counter used for idle texture pool eviction. */
  renderIndex = 0;

  /** Reusable scratch object backing {@link fusedBloom} to avoid per-frame allocations. */
  private readonly fusedBloomScratch: FusedBloomState = { view: null as unknown as GPUTextureView, tintR: 0, tintG: 0, tintB: 0, mode: 0 };

  /** Callbacks waiting for the frame's submit. */
  private readonly submitted: Array<() => void> = [];

  /** Pooled textures by name. */
  private readonly pool = new Map<string, PooledTexture>();
  /** O(1) reverse lookup from pooled GPU texture to its cached views. */
  private readonly poolByTexture = new WeakMap<GPUTexture, PooledTexture>();
  /** Reusable uniform slice returned by {@link uniforms} to avoid per-pass allocations. */
  private readonly scratchUniforms = { offset: 0, f: null as unknown as Float32Array, u: null as unknown as Uint32Array, base: 0 };
  /** Scheduled layers (pooled; the first {@link layerCount} are live). */
  private readonly layers: PostLayer[] = [];
  /** Reusable scratch list for sorting one stage's layers without per-frame array allocations. */
  private readonly stageLayers: PostLayer[] = [];
  /** Bound comparator for {@link stageLayers}. */
  private readonly compareLayers = (a: PostLayer, b: PostLayer) => a.order - b.order || a.sequence - b.sequence;
  /** Live entries in {@link layers}. */
  private layerCount = 0;
  /** The current colour view. */
  private current!: GPUTextureView;
  /** The texture behind {@link current}. */
  private currentTexture!: GPUTexture;
  /** View of the main pass colour. */
  private inputView: GPUTextureView | null = null;
  /** The main pass colour texture {@link inputView} was made for. */
  private inputTexture: GPUTexture | null = null;
  /** View of the main pass depth. */
  private depthView: GPUTextureView | null = null;
  /** The depth texture {@link depthView} was made for. */
  private depthTexture: GPUTexture | null = null;

  /** Create the frame state for a pipeline. */
  constructor(readonly gpu: PostGpu, readonly textures: TextureCache) {}

  /** Output width in pixels. */
  get width(): number {
    return this.input.color.width;
  }

  /** Output height in pixels. */
  get height(): number {
    return this.input.color.height;
  }

  /** The device. */
  get device(): GPUDevice {
    return this.gpu.device;
  }

  /** Begin a view. */
  reset(encoder: GPUCommandEncoder, input: PostFrameInput): void {
    this.renderIndex++;
    this.encoder = encoder;
    this.input = input;
    this.isDisplayReferred = false;
    this.directOutput = null;
    this.directOutputFormat = null;
    this.presented = false;
    this.isLastInStage = false;
    this.fusedBloom = null;
    this.exposureSettings = null;
    this.exposure = 1;
    this.layerCount = 0;

    if (this.inputTexture !== input.color) {
      this.inputTexture = input.color;
      this.inputView = input.color.createView();
    }

    if (this.depthTexture !== input.depth) {
      this.depthTexture = input.depth;
      this.depthView = input.depth ? input.depth.createView({ aspect: "depth-only" }) : null;
    }

    this.current = this.inputView!;
    this.currentTexture = input.color;
  }

  /** Sampleable scene depth (reverse-Z, 1 at the near plane, 0 at infinity), or null. */
  get depth(): GPUTextureView | null {
    return this.depthView;
  }

  /** The current colour: read it, or draw over it with blending. */
  get color(): GPUTextureView {
    return this.current;
  }

  /** The texture behind {@link color}. */
  get colorTexture(): GPUTexture {
    return this.currentTexture;
  }

  /** Format of {@link color}. */
  get format(): GPUTextureFormat {
    return this.isDisplayReferred ? POST_LDR_FORMAT : POST_HDR_FORMAT;
  }

  /**
   * A fresh target to write the next colour into (the engine's backbuffer copy + blit). It becomes {@link color}, so
   * read the previous {@link color} before calling this.
   */
  write(): GPUTextureView {
    const prefix = this.isDisplayReferred ? "ldr" : "hdr";
    const a = this.texture(`${prefix}0`, { format: this.format, width: this.width, height: this.height });
    const next = this.currentTexture === a ? this.texture(`${prefix}1`, { format: this.format, width: this.width, height: this.height }) : a;
    this.currentTexture = next;
    this.current = this.view(next);
    return this.current;
  }

  /** Switch the chain to the 8-bit display-referred buffer and return the target to write it into. */
  writeDisplayReferred(): GPUTextureView {
    this.isDisplayReferred = true;
    return this.write();
  }

  /** Queue bloom final mip 0 for fusion inside Tonemapping (eliminating a full-res HDR composite pass). */
  setFusedBloom(view: GPUTextureView, tintR: number, tintG: number, tintB: number, mode: number): void {
    const b = this.fusedBloomScratch;
    b.view = view;
    b.tintR = tintR;
    b.tintG = tintG;
    b.tintB = tintB;
    b.mode = mode;
    this.fusedBloom = b;
  }

  /** Clear pending fused bloom state after Tonemapping consumes it. */
  clearFusedBloom(): void {
    this.fusedBloom = null;
  }

  /** Number of currently allocated textures in the post pool. */
  get poolSize(): number {
    return this.pool.size;
  }

  /** Invalidate only cached bind groups referencing any view of `pooled`. */
  private invalidatePooled(pooled: PooledTexture): void {
    this.gpu.invalidateResource(pooled.full);
    for (let i = 0; i < pooled.views.length; i++) {
      const v = pooled.views[i];
      if (v)
        this.gpu.invalidateResource(v);
    }
  }

  /** A pooled texture, recreated when its description changes (e.g. on resize). */
  texture(name: string, desc: PostTextureDesc): GPUTexture {
    const key = `${desc.format}:${desc.width}x${desc.height}x${desc.depth ?? 1}:${desc.mips ?? 1}:${desc.usage ?? 0}:${desc.dimension ?? "2d"}`;
    const pooled = this.pool.get(name);
    if (pooled && pooled.key === key) {
      pooled.lastUsedRender = this.renderIndex;
      return pooled.texture;
    }

    if (pooled) {
      this.invalidatePooled(pooled);
      pooled.texture.destroy();
    }

    const texture = this.device.createTexture({
      label: `post ${name}`,
      size: [Math.max(1, desc.width), Math.max(1, desc.height), desc.depth ?? 1],
      dimension: desc.dimension ?? "2d",
      format: desc.format,
      mipLevelCount: desc.mips ?? 1,
      usage: GPUTextureUsage.TEXTURE_BINDING | (desc.dimension === "3d" ? 0 : GPUTextureUsage.RENDER_ATTACHMENT) | (desc.usage ?? 0),
    });

    const entry: PooledTexture = { texture, key, views: [], full: texture.createView(), lastUsedRender: this.renderIndex };
    this.pool.set(name, entry);
    this.poolByTexture.set(texture, entry);
    return texture;
  }

  /**
   * Release pooled textures unused for at least `maxIdleRenders` frames (default {@link POST_IDLE_RENDERS_BEFORE_RELEASE}),
   * invalidating only bind groups referencing the destroyed texture views. Returns the number of evicted textures.
   */
  evictIdleTextures(maxIdleRenders = POST_IDLE_RENDERS_BEFORE_RELEASE): number {
    let evicted = 0;
    for (const [name, pooled] of this.pool) {
      if (pooled.texture === this.currentTexture)
        continue;
      if (this.renderIndex - pooled.lastUsedRender >= maxIdleRenders) {
        this.invalidatePooled(pooled);
        pooled.texture.destroy();
        this.pool.delete(name);
        evicted++;
      }
    }
    return evicted;
  }

  /** A view of a pooled texture: all mips, or one mip level. */
  view(texture: GPUTexture, mip = -1): GPUTextureView {
    const pooled = this.poolByTexture.get(texture);
    if (pooled) {
      if (mip < 0)
        return pooled.full;

      return (pooled.views[mip] ??= texture.createView({ baseMipLevel: mip, mipLevelCount: 1 }));
    }

    return mip < 0 ? texture.createView() : texture.createView({ baseMipLevel: mip, mipLevelCount: 1 });
  }

  /** Schedule `run` into `stage` at `order` (lower runs first; ties keep insertion order). */
  insert(stage: RenderStage, order: number, name: string, run: (frame: PostFrame) => void): void {
    let layer = this.layers[this.layerCount];
    if (!layer) {
      layer = { stage, order, sequence: 0, name, run };
      this.layers.push(layer);
    }

    layer.stage = stage;
    layer.order = order;
    layer.sequence = this.layerCount;
    layer.name = name;
    layer.run = run;
    this.layerCount++;
  }

  /** Whether any layer was scheduled into `stage`. */
  hasStage(stage: RenderStage): boolean {
    for (let i = 0; i < this.layerCount; i++)
      if (this.layers[i].stage === stage)
        return true;

    return false;
  }

  /** Run the layers of one stage in order. */
  runStage(stage: RenderStage): void {
    const active = this.stageLayers;
    active.length = 0;
    for (let i = 0; i < this.layerCount; i++) {
      const layer = this.layers[i];
      if (layer.stage === stage)
        active.push(layer);
    }
    if (active.length > 1)
      active.sort(this.compareLayers);
    for (let i = 0; i < active.length; i++) {
      const layer = active[i];
      this.isLastInStage = i === active.length - 1;
      this.encoder.pushDebugGroup(layer.name);
      layer.run(this);
      this.encoder.popDebugGroup();
    }
    this.isLastInStage = false;
    active.length = 0;
  }

  /** Allocate a uniform block of `bytes` and return its offset plus float / uint views to fill it. */
  uniforms(bytes: number): { offset: number; f: Float32Array; u: Uint32Array; base: number } {
    const arena = this.gpu.uniforms;
    const offset = arena.alloc(bytes);
    const out = this.scratchUniforms;
    out.offset = offset;
    out.f = arena.floats;
    out.u = arena.uints;
    out.base = offset / 4;
    return out;
  }

  /**
   * Run `callback` once the frame's command buffer has been submitted (buffer mapping must wait for that). The
   * renderer submits synchronously at the end of `render`, so a microtask is late enough.
   */
  onSubmitted(callback: () => void): void {
    if (this.submitted.length === 0)
      queueMicrotask(() => {
        const callbacks = this.submitted.splice(0);
        for (const c of callbacks)
          c();
      });

    this.submitted.push(callback);
  }

  /** Release every pooled texture. */
  destroy(): void {
    for (const pooled of this.pool.values()) {
      this.invalidatePooled(pooled);
      pooled.texture.destroy();
    }

    this.pool.clear();
  }
}
