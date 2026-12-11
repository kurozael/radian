import { lazyComputePipelines, shaderModules, type LazyPipelines } from "./pipeline-cache.ts";
import { ContactShadowsPass, type ContactShadowsInput } from "./contact-shadows.ts";
import { useHalfResContactShadows } from "./contact-shadow-dispatch.ts";
import { ScreenSpaceReflectionsPass, SSR_ROUGHNESS_CUTOFF, type ReflectionHistory, type ReflectionTraceInput } from "./ssr.ts";
import { ScreenSpaceViewLayout } from "./shaders/screen-space.ts";
import { depthChainDownsampleMultiWgsl, depthChainResolve4Wgsl, depthChainResolveHalfWgsl, depthChainWgsl } from "./shaders/ssr.ts";

/** The depth-normals G-buffer format (`rgb10a2unorm`: 10-bit octahedral normal RG, 10-bit roughness B, 2-bit validity A). */
export const NORMALS_GBUFFER_FORMAT: GPUTextureFormat = "rgb10a2unorm";

/** Persistent per-camera `rgb10a2unorm` normals/roughness G-buffer entry. */
interface NormalsBufferEntry {
  texture: GPUTexture;
  view: GPUTextureView;
  width: number;
  height: number;
  sampleCount: number;
  /** False on allocation, resize, or MSAA sample-count change until written by a pass. */
  valid: boolean;
}

/** Contact shadows for one directional light. */
export interface ContactShadowLight {
  /** Unit direction towards the light, world space (engine `light.WorldDirection`). */
  direction: { x: number; y: number; z: number };
  /** The light's shadow hardness, 0 to 1. */
  hardness: number;
}

/** One view's screen-space work, recorded after the depth prepass. */
export interface ScreenSpaceInput {
  /** Viewport width in pixels. */
  width: number;
  /** Viewport height. */
  height: number;
  /** The prepass depth (depth32float, reverse-Z), multisampled when {@link msaaSamples} > 1. */
  depth: GPUTexture;
  /** Sample count of {@link depth} and the G-buffer. */
  msaaSamples: number;
  /** Camera-relative view-projection, column major. */
  viewProjection: Float32Array;
  /** Its inverse. */
  inverseViewProjection: Float32Array;
  /** Camera world position. */
  position: { x: number; y: number; z: number };
  /** Near plane distance; the projection is reverse-Z with an infinite far plane. */
  zNear: number;
  /** Identity of the camera, for its reflection history. */
  historyKey: object;
  /** `ScreenSpaceReflectionsPass.Ratio` (1, 2 or 4), or 0 when screen-space reflections are off. */
  reflectionRatio: number;
  /** The light to draw contact shadows for, or null. */
  contactShadows: ContactShadowLight | null;
  /**
   * When true, SSR traces before the opaque `mainPass` using the previous frame's MRT `rgb10a2unorm` normals
   * reprojected via `Motion_Get` (matching `LastFrameColor` 1-frame lag), eliminating the duplicate depth-normals
   * prepass completely. Defaults to false for legacy same-frame depth-normals prepass callers.
   */
  temporalNormals?: boolean;
}

/** What the lit passes read this frame. */
export interface ScreenSpaceResult {
  /** The SSR result (premultiplied colour, confidence) for `DynamicReflections_Sample`, or null. */
  reflections: GPUTextureView | null;
  /** The directional light's contact shadow mask (1 lit, 0 shadowed), or null. */
  contactShadows: GPUTextureView | null;
  /** The depth chain. */
  depthChain: GPUTextureView;
}

/**
 * The screen-space passes engine records between the depth prepass and the opaque pass (`RenderSystem.Layers`): the
 * Hi-Z depth chain (`DepthChainLayer`), contact shadows (`ContactShadowLayer`) and screen-space reflections
 * (`ScreenSpaceReflectionsLayer`), plus the depth-normals G-buffer the prepass writes (`DepthPrepassLayer`) and the
 * SSR history the opaque pass leaves (`ScreenSpaceReflectionsHistoryLayer`). Ported from the engine
 * `engine/Sandbox.SceneRenderer/Pipeline/Layers` (MIT).
 */
export class ScreenSpaceEffects {
  /** Screen-space reflections. */
  readonly reflections: ScreenSpaceReflectionsPass;

  /** Contact shadows. */
  readonly contactShadows: ContactShadowsPass;

  /** The screen-space view uniform (`ScreenSpaceViewLayout`). */
  private readonly view: GPUBuffer;
  /** CPU copy of {@link view}. */
  private readonly viewData = new Float32Array(ScreenSpaceViewLayout.size);
  /** Depth chain single-mip resolve pipelines (full-res contact shadows only), by whether depth is multisampled. */
  private readonly resolvePipelines: LazyPipelines<boolean, GPUComputePipeline>;
  /** Depth chain half-res resolve pipelines (writes mip 1 only for half-res contact shadows), by MSAA flag. */
  private readonly resolveHalfPipelines: LazyPipelines<boolean, GPUComputePipeline>;
  /** Depth chain 4-mip resolve+downsample pipelines (mips 0..3 in one dispatch), by whether depth is multisampled. */
  private readonly resolve4Pipelines: LazyPipelines<boolean, GPUComputePipeline>;
  /** Multi-mip depth chain min/max downsample pipelines keyed by output mip count (1..4). */
  private readonly downsamplePipelines: LazyPipelines<1 | 2 | 3 | 4, GPUComputePipeline>;
  /** Reusable prepare result to avoid per-frame object allocations. */
  private readonly scratchResult: ScreenSpaceResult = { reflections: null, contactShadows: null, depthChain: null as unknown as GPUTextureView };
  /** Reusable contact-shadow input to avoid per-frame object allocations. */
  private readonly scratchContactInput: ContactShadowsInput = {
    view: null as unknown as GPUBuffer,
    depthChain: null as unknown as GPUTextureView,
    width: 0,
    height: 0,
    viewProjection: null as unknown as Float32Array,
    light: null as unknown as ContactShadowLight,
  };
  /** Reusable reflection-trace input to avoid per-frame object allocations. */
  private readonly scratchTraceInput: ReflectionTraceInput = {
    view: null as unknown as GPUBuffer,
    depthChain: null as unknown as GPUTextureView,
    normals: null as unknown as GPUTextureView,
    msaaNormals: false,
    history: null as unknown as ReflectionHistory,
    width: 0,
    height: 0,
    ratio: 1,
  };
  /** The depth chain and its cached multi-mip bind groups. */
  private chain: {
    texture: GPUTexture;
    view: GPUTextureView;
    mipViews: GPUTextureView[];
    /** Multi-mip downsample steps starting from mip 4 (after resolve4) or mip 1 (for tiny targets < 4 mips). */
    steps: Array<{ pipeline: GPUComputePipeline; bindGroup: GPUBindGroup; firstOutputMip: number }>;
    resolve1: GPUBindGroup | null;
    resolveHalf: GPUBindGroup | null;
    resolve4: GPUBindGroup | null;
    source: GPUTexture | null;
    sourceView: GPUTextureView | null;
    sourceMsaa: boolean;
  } | null = null;
  /** Persistent per-camera `rgb10a2unorm` normals/roughness G-buffers, keyed by `historyKey`. */
  private normalsByKey = new WeakMap<object, NormalsBufferEntry>();
  /** All allocated normals textures owned by this instance, for clean teardown in {@link destroy}. */
  private readonly normalsTextures = new Set<GPUTexture>();
  /** Fallback key when {@link normalsTarget} is called without an explicit `historyKey`. */
  private readonly defaultNormalsKey = {};

  /** Create the passes and the view uniform. */
  constructor(private readonly device: GPUDevice) {
    this.reflections = new ScreenSpaceReflectionsPass(device);
    this.contactShadows = new ContactShadowsPass(device);
    this.view = device.createBuffer({ label: "screen-space view", size: ScreenSpaceViewLayout.size * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const resolveModule = shaderModules<boolean>(device, () => "depthresolve_cs", (msaa) => depthChainWgsl(msaa));
    const resolveHalfModule = shaderModules<boolean>(device, () => "depthresolve_half_cs", (msaa) => depthChainResolveHalfWgsl(msaa));
    const resolve4Module = shaderModules<boolean>(device, () => "depthresolve4_cs", (msaa) => depthChainResolve4Wgsl(msaa));
    const downsampleModule = shaderModules<1 | 2 | 3 | 4>(device, (outputs) => `depth chain downsample ${outputs}`, (outputs) => depthChainDownsampleMultiWgsl(outputs));
    this.resolvePipelines = lazyComputePipelines(device, "depthresolve_cs", (msaa: boolean) => ({ label: "depthresolve_cs", layout: "auto", compute: { module: resolveModule(msaa), entryPoint: "resolve" } }));
    this.resolveHalfPipelines = lazyComputePipelines(device, "depthresolve_half_cs", (msaa: boolean) => ({ label: "depthresolve_half_cs", layout: "auto", compute: { module: resolveHalfModule(msaa), entryPoint: "resolveHalf" } }));
    this.resolve4Pipelines = lazyComputePipelines(device, "depthresolve4_cs", (msaa: boolean) => ({ label: "depthresolve4_cs", layout: "auto", compute: { module: resolve4Module(msaa), entryPoint: "resolve4" } }));
    this.downsamplePipelines = lazyComputePipelines(device, "depth chain downsample", (outputs: 1 | 2 | 3 | 4) => ({ label: `depth chain downsample ${outputs}`, layout: "auto", compute: { module: downsampleModule(outputs), entryPoint: "downsample" } }));
  }

  /**
   * Compile ahead of play every pipeline {@link run} can use for depth with `msaaSamples` samples: the depth chain's
   * resolves and downsamples, and the reflection pipelines. Resolves when they are ready.
   */
  warmPipelines(msaaSamples: number): Promise<unknown> {
    const msaa = msaaSamples > 1;
    return Promise.all([
      this.resolvePipelines.warm(msaa),
      this.resolveHalfPipelines.warm(msaa),
      this.resolve4Pipelines.warm(msaa),
      this.downsamplePipelines.warm(1),
      this.downsamplePipelines.warm(2),
      this.downsamplePipelines.warm(3),
      this.downsamplePipelines.warm(4),
      this.reflections.warmPipelines(msaa),
    ]);
  }

  /** Allocate or reuse a camera's `rgb10a2unorm` normals G-buffer without marking it valid. */
  private ensureNormals(width: number, height: number, samples: number, historyKey?: object): NormalsBufferEntry {
    const key = historyKey ?? this.defaultNormalsKey;
    const current = this.normalsByKey.get(key);
    if (current && current.width === width && current.height === height && current.sampleCount === samples)
      return current;

    if (current) {
      this.normalsTextures.delete(current.texture);
      current.texture.destroy();
    }

    const texture = this.device.createTexture({
      label: "NormalsGBuffer",
      size: [width, height],
      format: NORMALS_GBUFFER_FORMAT,
      sampleCount: samples,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });

    const entry: NormalsBufferEntry = {
      texture,
      view: texture.createView(),
      width,
      height,
      sampleCount: samples,
      valid: false,
    };
    this.normalsByKey.set(key, entry);
    this.normalsTextures.add(texture);
    return entry;
  }

  /**
   * The `rgb10a2unorm` normals/roughness G-buffer attachment for a view this size and sample count.
   * Layout (`PackNormalsRoughness`): 10-bit octahedral normal in RG, 10-bit roughness in B, 2-bit validity in A.
   * Clear it to `(0, 0, 1, 0)` so unwritten/custom-shader pixels (`a < 0.5`) rebuild normals from depth and skip SSR.
   * Calling this marks the camera's buffer valid for subsequent frames' temporal SSR reads.
   */
  normalsTarget(width: number, height: number, samples: number, historyKey?: object): GPUTextureView {
    const entry = this.ensureNormals(width, height, samples, historyKey);
    entry.valid = true;
    return entry.view;
  }

  /** Whether `historyKey` has a valid `rgb10a2unorm` normals buffer matching its current size and MSAA count. */
  hasValidNormals(historyKey?: object): boolean {
    return this.normalsByKey.get(historyKey ?? this.defaultNormalsKey)?.valid ?? false;
  }

  /** Explicitly mark `historyKey`'s normals buffer as populated (valid for next frame's temporal SSR). */
  markNormalsWritten(historyKey?: object): void {
    const entry = this.normalsByKey.get(historyKey ?? this.defaultNormalsKey);
    if (entry)
      entry.valid = true;
  }

  /** Invalidate `historyKey`'s temporal normals buffer (e.g. after a camera cut). */
  invalidateNormals(historyKey?: object): void {
    const entry = this.normalsByKey.get(historyKey ?? this.defaultNormalsKey);
    if (entry)
      entry.valid = false;
  }

  /** The reflection history of a camera (last frame's lit scene and camera). */
  history(key: object): ReflectionHistory {
    return this.reflections.history(key);
  }

  /**
   * Size this view's targets and return what the lit passes will read, before anything is recorded: the lit passes'
   * bind group must never hold a texture a resize destroyed. Only allocates the normals G-buffer when screen-space
   * reflections are active (contact shadows alone only read depth).
   */
  prepare(input: ScreenSpaceInput): ScreenSpaceResult {
    const chain = this.ensureDepthChain(input.width, input.height);
    const contactShadows = input.contactShadows ? this.contactShadows.ensureMask(input.width, input.height) : null;
    let reflections: GPUTextureView | null = null;
    if (input.reflectionRatio > 0) {
      this.ensureNormals(input.width, input.height, input.msaaSamples, input.historyKey);
      reflections = this.reflections.ensureTargets(input.width, input.height, input.reflectionRatio);
      this.reflections.historyMip0(this.reflections.history(input.historyKey), input.width, input.height);
    }

    const out = this.scratchResult;
    out.reflections = reflections;
    out.contactShadows = contactShadows;
    out.depthChain = chain.view;
    return out;
  }

  /**
   * Record the depth chain, contact shadows and the reflection trace, in the engine's layer order. Call after
   * {@link prepare} and the depth prepass, before the opaque pass.
   */
  run(encoder: GPUCommandEncoder, input: ScreenSpaceInput): void {
    const history = this.reflections.history(input.historyKey);
    this.writeView(input, history);
    const chain = this.buildDepthChain(encoder, input);

    if (input.contactShadows) {
      const halfRes = useHalfResContactShadows(input.width, input.height);
      const sssDepth = halfRes && this.chain!.mipViews.length > 1 ? this.chain!.mipViews[1] : this.chain!.mipViews[0];
      const cs = this.scratchContactInput;
      cs.depthChain = sssDepth;
      cs.width = input.width;
      cs.height = input.height;
      cs.viewProjection = input.viewProjection;
      cs.light = input.contactShadows;
      cs.view = this.view;
      this.contactShadows.render(encoder, cs);
    }

    if (input.reflectionRatio > 0) {
      const normals = this.ensureNormals(input.width, input.height, input.msaaSamples, input.historyKey);
      if (input.temporalNormals && !normals.valid) {
        // First frame (or right after resize/MSAA change): clear reflections to transparent black until mainPass writes MRT normals.
        this.reflections.clearReflection(encoder, input.width, input.height, input.reflectionRatio);
      } else {
        const tr = this.scratchTraceInput;
        tr.view = this.view;
        tr.depthChain = chain;
        tr.normals = normals.view;
        tr.msaaNormals = input.msaaSamples > 1;
        tr.history = history;
        tr.width = input.width;
        tr.height = input.height;
        tr.ratio = input.reflectionRatio;
        this.reflections.trace(encoder, tr);
      }
    }

    // This frame's camera is what next frame's trace reprojects into.
    history.viewProjection.set(input.viewProjection);
    if (history.position) {
      history.position[0] = input.position.x;
      history.position[1] = input.position.y;
      history.position[2] = input.position.z;
    } else {
      history.position = [input.position.x, input.position.y, input.position.z];
    }
  }

  /** Release screen-sized GPU targets when a pooled renderer goes idle while keeping pipelines reusable. */
  releaseTargets(): void {
    this.reflections.releaseTargets();
    this.contactShadows.releaseTargets();
    this.chain?.texture.destroy();
    this.chain = null;
    for (const tex of this.normalsTextures)
      tex.destroy();
    this.normalsTextures.clear();
    this.normalsByKey = new WeakMap();
  }

  /** Release GPU resources. */
  destroy(): void {
    this.reflections.destroy();
    this.contactShadows.destroy();
    this.chain?.texture.destroy();
    this.chain = null;
    for (const tex of this.normalsTextures)
      tex.destroy();
    this.normalsTextures.clear();
    this.view.destroy();
  }

  /** Upload the view uniform: matrices, last frame's camera, depth linearization and SSR scale. */
  private writeView(input: ScreenSpaceInput, history: ReflectionHistory): void {
    const L = ScreenSpaceViewLayout;
    const d = this.viewData;
    d.set(input.viewProjection, L.viewProj);
    d.set(input.inverseViewProjection, L.invViewProj);
    const previous = history.position;
    d.set(previous ? history.viewProjection : input.viewProjection, L.prevViewProj);

    const vp = L.viewport;
    d[vp] = input.width;
    d[vp + 1] = input.height;
    d[vp + 2] = 1 / input.width;
    d[vp + 3] = 1 / input.height;

    const cd = L.cameraDelta;
    if (previous) {
      d[cd] = input.position.x - previous[0];
      d[cd + 1] = input.position.y - previous[1];
      d[cd + 2] = input.position.z - previous[2];
    } else {
      d[cd] = 0;
      d[cd + 1] = 0;
      d[cd + 2] = 0;
    }
    d[cd + 3] = 0;

    // Reverse-Z, infinite far: linear depth = zNear / depth.
    const dp = L.depthParams;
    d[dp] = 1 / input.zNear;
    d[dp + 1] = 0;
    d[dp + 2] = 0;
    d[dp + 3] = 1;

    const ratio = Math.max(1, input.reflectionRatio);
    const sr = L.ssr;
    d[sr] = SSR_ROUGHNESS_CUTOFF;
    d[sr + 1] = 1 / ratio;
    d[sr + 2] = ratio;
    d[sr + 3] = input.temporalNormals ? 1 : 0;
    this.device.queue.writeBuffer(this.view, 0, d);
  }

  /** The depth chain texture for a view this size, with multi-mip downsample bind groups (up to 4 mips per dispatch). */
  private ensureDepthChain(width: number, height: number): NonNullable<ScreenSpaceEffects["chain"]> {
    const current = this.chain;
    if (current && current.texture.width === width && current.texture.height === height)
      return current;

    current?.texture.destroy();
    const mipCount = Math.floor(Math.log2(Math.min(width, height))) + 1;
    const texture = this.device.createTexture({
      label: "DepthChainDownsample",
      size: [width, height],
      format: "rg32float",
      mipLevelCount: mipCount,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });

    const mipViews: GPUTextureView[] = [];
    for (let mip = 0; mip < mipCount; mip++)
      mipViews.push(texture.createView({ baseMipLevel: mip, mipLevelCount: 1 }));

    const steps: NonNullable<ScreenSpaceEffects["chain"]>["steps"] = [];
    // When mipCount >= 4, resolve4 fills mips 0..3 in one dispatch so multi-mip downsampling starts at mip 4.
    let nextMip = mipCount >= 4 ? 4 : 1;
    while (nextMip < mipCount) {
      const outputs = Math.min(4, mipCount - nextMip) as 1 | 2 | 3 | 4;
      const pipeline = this.downsamplePipelineFor(outputs);
      const entries: GPUBindGroupEntry[] = [{ binding: 0, resource: mipViews[nextMip - 1] }];
      for (let i = 0; i < outputs; i++)
        entries.push({ binding: i + 1, resource: mipViews[nextMip + i] });

      steps.push({
        pipeline,
        bindGroup: this.device.createBindGroup({ label: `depth chain mips ${nextMip}..${nextMip + outputs - 1}`, layout: pipeline.getBindGroupLayout(0), entries }),
        firstOutputMip: nextMip,
      });
      nextMip += outputs;
    }

    this.chain = { texture, view: texture.createView(), mipViews, steps, resolve1: null, resolveHalf: null, resolve4: null, source: null, sourceView: null, sourceMsaa: false };
    return this.chain;
  }

  /**
   * Engine `SharedPasses.BuildDepthChain` (Sample0 resolve): resolve depth into mip 0 as (depth, depth), and when SSR
   * needs hierarchical tracing build all min/max mips using 4-mip workgroup-shared dispatches. When only half-res
   * contact shadows are active (`reflectionRatio === 0`), resolves directly into mip 1 with no full-res mip 0 write
   * or workgroup barriers; when full-res contact shadows are active, only mip 0 is written.
   */
  private buildDepthChain(encoder: GPUCommandEncoder, input: ScreenSpaceInput): GPUTextureView {
    const { width, height } = input;
    const msaa = input.msaaSamples > 1;
    const needFullPyramid = input.reflectionRatio > 0;
    const needHalfMip = Boolean(input.contactShadows) && useHalfResContactShadows(width, height);
    const chain = this.ensureDepthChain(width, height);
    const mipCount = chain.texture.mipLevelCount;
    const useResolve4 = needFullPyramid && mipCount >= 4;
    const useResolveHalf = !needFullPyramid && needHalfMip && mipCount >= 2;

    if (chain.source !== input.depth || chain.sourceMsaa !== msaa) {
      chain.source = input.depth;
      chain.sourceView = input.depth.createView({ aspect: "depth-only" });
      chain.sourceMsaa = msaa;
      chain.resolve1 = null;
      chain.resolveHalf = null;
      chain.resolve4 = null;
    }

    const pass = encoder.beginComputePass({ label: "Hi-Z Depth Downsample" });
    if (useResolve4) {
      const resolve4 = this.resolve4Pipeline(msaa);
      if (!chain.resolve4) {
        chain.resolve4 = this.device.createBindGroup({
          label: "depth chain resolve4",
          layout: resolve4.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: chain.sourceView! },
            { binding: 1, resource: chain.mipViews[0] },
            { binding: 2, resource: chain.mipViews[1] },
            { binding: 3, resource: chain.mipViews[2] },
            { binding: 4, resource: chain.mipViews[3] },
          ],
        });
      }
      pass.setPipeline(resolve4);
      pass.setBindGroup(0, chain.resolve4);
      pass.dispatchWorkgroups(Math.ceil(width / 16), Math.ceil(height / 16));
    } else if (useResolveHalf) {
      const resolveHalf = this.resolveHalfPipeline(msaa);
      if (!chain.resolveHalf) {
        chain.resolveHalf = this.device.createBindGroup({
          label: "depth chain resolveHalf",
          layout: resolveHalf.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: chain.sourceView! },
            { binding: 1, resource: chain.mipViews[1] },
          ],
        });
      }
      pass.setPipeline(resolveHalf);
      pass.setBindGroup(0, chain.resolveHalf);
      const halfW = Math.max(1, width >> 1);
      const halfH = Math.max(1, height >> 1);
      pass.dispatchWorkgroups(Math.ceil(halfW / 8), Math.ceil(halfH / 8));
    } else {
      const resolve = this.resolvePipeline(msaa);
      if (!chain.resolve1) {
        chain.resolve1 = this.device.createBindGroup({
          label: "depth chain resolve",
          layout: resolve.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: chain.sourceView! },
            { binding: 1, resource: chain.mipViews[0] },
          ],
        });
      }
      pass.setPipeline(resolve);
      pass.setBindGroup(0, chain.resolve1);
      // Four texels a thread.
      pass.dispatchWorkgroups(Math.ceil(Math.ceil(width / 2) / 8), Math.ceil(Math.ceil(height / 2) / 8));
    }

    if (needFullPyramid) {
      for (const step of chain.steps) {
        pass.setPipeline(step.pipeline);
        pass.setBindGroup(0, step.bindGroup);
        // Each 8x8 workgroup writes an 8x8 tile of firstOutputMip (covering 16x16 of its source mip).
        const outWidth = Math.max(1, width >> step.firstOutputMip);
        const outHeight = Math.max(1, height >> step.firstOutputMip);
        pass.dispatchWorkgroups(Math.ceil(outWidth / 8), Math.ceil(outHeight / 8));
      }
    }

    pass.end();
    return chain.view;
  }

  /** The single-mip depth chain resolve pipeline for a sample count, compiled on first use. */
  private resolvePipeline(msaa: boolean): GPUComputePipeline {
    return this.resolvePipelines.get(msaa);
  }

  /** The half-resolution depth resolve pipeline (writes mip 1 only) for a sample count, compiled on first use. */
  private resolveHalfPipeline(msaa: boolean): GPUComputePipeline {
    return this.resolveHalfPipelines.get(msaa);
  }

  /** The 4-mip depth chain resolve+downsample pipeline for a sample count, compiled on first use. */
  private resolve4Pipeline(msaa: boolean): GPUComputePipeline {
    return this.resolve4Pipelines.get(msaa);
  }

  /** Multi-mip depth chain downsample pipeline producing `outputs` (1..4) mips per dispatch. */
  private downsamplePipelineFor(outputs: 1 | 2 | 3 | 4): GPUComputePipeline {
    return this.downsamplePipelines.get(outputs);
  }
}
