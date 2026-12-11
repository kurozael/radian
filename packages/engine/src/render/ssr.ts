import { lazyComputePipelines, shaderModules, type LazyPipelines } from "./pipeline-cache.ts";
import { SSR_REFLECTION_MIPS } from "./render-settings.ts";
import { ggxDownsampleWgsl, SsrDispatchArgs, ssrWgsl } from "./shaders/ssr.ts";

/** Stop tracing rays at this roughness: very rough surfaces are unlikely to show any reflection. */
export const SSR_ROUGHNESS_CUTOFF = 0.5;

/** Mips of the lit-scene history the trace samples (engine grabs `LastFrameColor` with `maxMips: 6`). */
export const SSR_HISTORY_MIPS = 6;

const COLOR_FORMAT: GPUTextureFormat = "rgba16float";

/** Initial indirect arguments: no groups along x, one along y and z (engine `InitialDispatchArgs`). */
const INITIAL_DISPATCH_ARGS = new Uint32Array([0, 1, 1, 0, 1, 1]);

/** GGX-filtered mip generation for a colour texture (engine `Graphics.GenerateMipMaps` with `DownsampleMethod.GGX`). */
export class GgxMipGenerator {
  /** The GGX downsample pipeline. */
  private readonly pipeline: GPUComputePipeline;
  /** Bilinear clamp, for the 2x2 average tap. */
  private readonly sampler: GPUSampler;
  /** Per texture, one bind group per mip step. */
  private readonly bindGroups = new WeakMap<GPUTexture, GPUBindGroup[]>();

  /** Create the downsample pipeline. */
  constructor(private readonly device: GPUDevice) {
    const hasSubgroups = device.features?.has?.("subgroups") ?? false;
    const module = device.createShaderModule({ label: "downsample ggx", code: ggxDownsampleWgsl(hasSubgroups) });
    this.pipeline = device.createComputePipeline({ label: "downsample ggx", layout: "auto", compute: { module, entryPoint: "ggx" } });
    this.sampler = device.createSampler({ label: "bilinear clamp", magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
  }

  /**
   * Fill mips `firstMip + 1` onwards of `texture` (rgba16float, STORAGE_BINDING) from the mip above each, in one
   * compute pass. Each 8x8 group writes 16x16 texels.
   */
  generate(encoder: GPUCommandEncoder, texture: GPUTexture, firstMip = 0): void {
    let groups = this.bindGroups.get(texture);
    if (!groups) {
      groups = [];
      for (let mip = 0; mip + 1 < texture.mipLevelCount; mip++) {
        groups.push(this.device.createBindGroup({
          label: `${texture.label} mip ${mip + 1}`,
          layout: this.pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: texture.createView({ baseMipLevel: mip, mipLevelCount: 1 }) },
            { binding: 1, resource: texture.createView({ baseMipLevel: mip + 1, mipLevelCount: 1 }) },
            { binding: 2, resource: this.sampler },
          ],
        }));
      }

      this.bindGroups.set(texture, groups);
    }

    const pass = encoder.beginComputePass({ label: `${texture.label} mips` });
    pass.setPipeline(this.pipeline);
    for (let mip = firstMip; mip + 1 < texture.mipLevelCount; mip++) {
      const width = Math.max(1, texture.width >> (mip + 1));
      const height = Math.max(1, texture.height >> (mip + 1));
      pass.setBindGroup(0, groups[mip]);
      // GGX threads write 2x2 texels each.
      pass.dispatchWorkgroups(Math.ceil(Math.ceil(width / 2) / 8), Math.ceil(Math.ceil(height / 2) / 8));
    }

    pass.end();
  }
}

/** What a camera keeps between frames: last frame's lit scene and where the camera was. */
export interface ReflectionHistory {
  /** The lit scene after opaque, GGX mipped (engine `LastFrameColor`); null until the view is first sized. */
  color: GPUTexture | null;
  /** {@link color}'s first mip, which the main pass resolves into. */
  mip0: GPUTextureView | null;
  /** Last frame's camera-relative view-projection. */
  readonly viewProjection: Float32Array;
  /** Last frame's camera position; null before the first frame. */
  position: [number, number, number] | null;
}

/** The inputs of one trace. */
export interface ReflectionTraceInput {
  /** The screen-space view uniform (see `ScreenSpaceViewLayout`). */
  view: GPUBuffer;
  /** The depth chain (RG32F min/max mips). */
  depthChain: GPUTextureView;
  /** The depth-normals G-buffer (`rgb10a2unorm`: octahedral normal in rg, roughness in b, validity in a). */
  normals: GPUTextureView;
  /** Whether {@link normals} is multisampled. */
  msaaNormals: boolean;
  /** The camera's history, sampled for reflected colour. */
  history: ReflectionHistory;
  /** Viewport width. */
  width: number;
  /** Viewport height. */
  height: number;
  /** `ScreenSpaceReflectionsPass.Ratio`: 1 full, 2 half, 4 quarter resolution trace. */
  ratio: number;
}

/**
 * Screen-space reflections, ported from the engine `engine/Sandbox.Engine/Systems/Render/ScreenSpaceReflectionsPass.cs`
 * (engine, MIT): classify 8x8 tiles that have something glossy, trace one cone per texel of the tiles into the mip
 * matching the resolution ratio, bilaterally upscale into mip 0 and rebuild the mips with a GGX filter. The result is
 * premultiplied colour and confidence, which materials composite over the envmap through
 * `DynamicReflections_Sample` (see `shaders/lighting.ts`). {@link captureHistory} keeps the lit scene after opaque as
 * the next frame's source.
 */
export class ScreenSpaceReflectionsPass {
  /** The trace result for materials (rgba16float, {@link SSR_REFLECTION_MIPS} mips), or null before the first trace. */
  reflection: GPUTexture | null = null;

  /** {@link reflection} viewed across all its mips. */
  reflectionView: GPUTextureView | null = null;

  /** Rebuilds the reflection and history mips. */
  private readonly mips: GgxMipGenerator;
  /** Classify pipelines, by whether the G-buffer is multisampled. */
  private readonly classifyPipelines: LazyPipelines<boolean, GPUComputePipeline>;
  /** Intersect pipelines, by whether the G-buffer is multisampled. */
  private readonly intersectPipelines: LazyPipelines<boolean, GPUComputePipeline>;
  /** Upscale pipelines, by whether the G-buffer is multisampled. */
  private readonly upscalePipelines: LazyPipelines<boolean, GPUComputePipeline>;
  /** The classify, intersect and upscale pipelines of one G-buffer sample count, as {@link trace} uses them. */
  private readonly pipelineSets = new Map<boolean, { classify: GPUComputePipeline; intersect: GPUComputePipeline; upscale: GPUComputePipeline }>();
  /** Indirect dispatch arguments the classify pass fills (engine `SSR_IntersectDispatchArgs`). */
  private readonly dispatchArgs: GPUBuffer;
  /** GPU-resident template holding `[0, 1, 1, 0, 1, 1]` copied into {@link dispatchArgs} each frame (zero writeBuffer IPC). */
  private readonly initialDispatchArgs: GPUBuffer;
  /** Each camera's history. */
  private readonly histories = new WeakMap<object, ReflectionHistory>();
  /** Trace-resolution surface guide for the bilateral upscale (engine `SSR_Guide`). */
  private guide: GPUTexture | null = null;
  /** The classified tile list, count first (engine `SSR_Tiles`). */
  private tiles: GPUBuffer | null = null;
  /** The ratio the targets were sized for. */
  private ratio = 0;
  /** Views of the trace mip, mip 0 and the guide. */
  private views: { traceMip: GPUTextureView; mip0: GPUTextureView; guide: GPUTextureView } | null = null;
  /** Cached trace bind groups, invalidated when inputs or targets change. */
  private traceCache: {
    view: GPUBuffer;
    depthChain: GPUTextureView;
    normals: GPUTextureView;
    history: GPUTexture;
    views: NonNullable<ScreenSpaceReflectionsPass["views"]>;
    msaaNormals: boolean;
    classify: GPUBindGroup;
    intersect: GPUBindGroup;
    upscale: GPUBindGroup | null;
  } | null = null;

  /** Create the mip generator and dispatch argument buffer. */
  constructor(private readonly device: GPUDevice) {
    this.mips = new GgxMipGenerator(device);
    const hasSubgroups = device.features?.has?.("subgroups") ?? false;
    const module = shaderModules<boolean>(device, () => "screen_space_reflections_cs", (msaaNormals) => ssrWgsl(msaaNormals, hasSubgroups));
    const make = (entryPoint: string) => lazyComputePipelines(device, `ssr ${entryPoint}`, (msaaNormals: boolean) => ({ label: `ssr ${entryPoint}`, layout: "auto", compute: { module: module(msaaNormals), entryPoint } }));
    this.classifyPipelines = make("classify");
    this.intersectPipelines = make("intersect");
    this.upscalePipelines = make("upscale");
    this.dispatchArgs = device.createBuffer({
      label: "SSR_IntersectDispatchArgs",
      size: SsrDispatchArgs.size,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    this.initialDispatchArgs = device.createBuffer({
      label: "SSR_InitialDispatchArgs",
      size: SsrDispatchArgs.size,
      usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.initialDispatchArgs, 0, INITIAL_DISPATCH_ARGS);
  }

  /** The history for a camera, created on first use. */
  history(key: object): ReflectionHistory {
    let history = this.histories.get(key);
    if (!history) {
      history = { color: null, mip0: null, viewProjection: new Float32Array(16), position: null };
      this.histories.set(key, history);
    }

    return history;
  }

  /** Trace this view's reflections into {@link reflection}. Needs the depth-normals G-buffer and the depth chain. */
  trace(encoder: GPUCommandEncoder, input: ReflectionTraceInput): void {
    this.ensureTargets(input.width, input.height, input.ratio);
    const views = this.views!;
    const ratio = input.ratio;
    const traceMip = Math.log2(ratio);
    const lowWidth = Math.max(1, input.width >> traceMip);
    const lowHeight = Math.max(1, input.height >> traceMip);
    const pipelines = this.pipelinesFor(input.msaaNormals);
    const history = input.history.color ?? this.blackHistory();

    // Every execution starts the tile counts from zero via GPU-side clear/copy (no per-frame queue.writeBuffer IPC).
    encoder.copyBufferToBuffer(this.initialDispatchArgs, 0, this.dispatchArgs, 0, SsrDispatchArgs.size);
    encoder.clearBuffer(this.tiles!, 0, 4);

    // Classify clears both traceMip and guide in-place, so only full-res mip0 needs a render-pass clear when
    // bilateral upscaling writes sparsely into it (`ratio > 1`).
    if (ratio > 1) {
      encoder.beginRenderPass({
        label: "SSR clear",
        colorAttachments: [{ view: views.mip0, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: "clear", storeOp: "store" }],
      }).end();
    }

    let cache = this.traceCache;
    if (
      !cache ||
      cache.view !== input.view ||
      cache.depthChain !== input.depthChain ||
      cache.normals !== input.normals ||
      cache.history !== history ||
      cache.views !== views ||
      cache.msaaNormals !== input.msaaNormals ||
      (ratio !== 1) !== (cache.upscale !== null)
    ) {
      const shared = (pipeline: GPUComputePipeline, entries: GPUBindGroupEntry[]) => this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: input.view } },
          { binding: 1, resource: input.depthChain },
          { binding: 2, resource: input.normals },
          ...entries,
        ],
      });

      const classify = shared(pipelines.classify, [
        { binding: 5, resource: views.traceMip },
        { binding: 6, resource: { buffer: this.tiles! } },
        { binding: 7, resource: { buffer: this.dispatchArgs } },
        { binding: 9, resource: views.guide },
      ]);

      const intersect = shared(pipelines.intersect, [
        { binding: 3, resource: this.mipSampler },
        { binding: 4, resource: history.createView() },
        { binding: 5, resource: views.traceMip },
        { binding: 8, resource: { buffer: this.tiles! } },
        { binding: 9, resource: views.guide },
      ]);

      const upscale = ratio !== 1
        ? shared(pipelines.upscale, [
          { binding: 5, resource: views.mip0 },
          { binding: 8, resource: { buffer: this.tiles! } },
          { binding: 10, resource: views.traceMip },
          { binding: 11, resource: views.guide },
        ])
        : null;

      cache = { view: input.view, depthChain: input.depthChain, normals: input.normals, history, views, msaaNormals: input.msaaNormals, classify, intersect, upscale };
      this.traceCache = cache;
    }

    const pass = encoder.beginComputePass({ label: "Screen-space reflections" });
    pass.setPipeline(pipelines.classify);
    pass.setBindGroup(0, cache.classify);
    pass.dispatchWorkgroups(Math.ceil(lowWidth / 8), Math.ceil(lowHeight / 8));

    pass.setPipeline(pipelines.intersect);
    pass.setBindGroup(0, cache.intersect);
    pass.dispatchWorkgroupsIndirect(this.dispatchArgs, SsrDispatchArgs.intersect);

    if (cache.upscale) {
      pass.setPipeline(pipelines.upscale);
      pass.setBindGroup(0, cache.upscale);
      pass.dispatchWorkgroupsIndirect(this.dispatchArgs, SsrDispatchArgs.upscale);
    }

    pass.end();

    // Rebuild from the bilateral-upscaled mip 0 so the raw trace doesn't bleed across edges.
    this.mips.generate(encoder, this.reflection!);
  }

  /**
   * Clear every mip of {@link reflection} to transparent black (confidence 0). Used on frame 0 or right after a
   * resize / MSAA switch in temporal MRT normals mode before previous-frame normals exist.
   */
  clearReflection(encoder: GPUCommandEncoder, width: number, height: number, ratio: number): void {
    this.ensureTargets(width, height, ratio);
    const tex = this.reflection;
    if (!tex)
      return;

    const clear = { r: 0, g: 0, b: 0, a: 0 };
    for (let mip = 0; mip < tex.mipLevelCount; mip++) {
      const view = mip === 0 && this.views ? this.views.mip0 : tex.createView({ baseMipLevel: mip, mipLevelCount: 1 });
      encoder.beginRenderPass({
        label: "SSR clear empty",
        colorAttachments: [{ view, clearValue: clear, loadOp: "clear", storeOp: "store" }],
      }).end();
    }
  }

  /**
   * Keep the lit scene after opaque as the next frame's history (engine `CaptureHistory`): copy `source` (rgba16float,
   * single sample, the view's size) into {@link historyMip0}, or pass null when the main pass resolved straight into
   * it, then GGX filter the mips (unless `generateMips` is false so the caller can defer mip generation past graphics
   * passes).
   */
  captureHistory(encoder: GPUCommandEncoder, history: ReflectionHistory, source: GPUTexture | null, generateMips = true): void {
    const color = history.color;
    if (!color)
      return;

    if (source)
      encoder.copyTextureToTexture({ texture: source }, { texture: color, mipLevel: 0 }, [color.width, color.height]);

    if (generateMips)
      this.mips.generate(encoder, color);
  }

  /** Run deferred GGX mip generation on `history.color` after its mip 0 has been populated. */
  generateHistoryMips(encoder: GPUCommandEncoder, history: ReflectionHistory): void {
    if (history.color)
      this.mips.generate(encoder, history.color);
  }

  /**
   * Fill `history` with a flat colour instead of the lit scene (`RenderSettings.screenSpaceReflectionHistory` `clear`:
   * the colour target as it is before opaque draws).
   */
  clearHistory(encoder: GPUCommandEncoder, history: ReflectionHistory, color: GPUColor): void {
    const texture = history.color;
    if (!texture)
      return;

    for (let mip = 0; mip < texture.mipLevelCount; mip++) {
      const view = mip === 0 && history.mip0 ? history.mip0 : texture.createView({ baseMipLevel: mip, mipLevelCount: 1 });
      encoder.beginRenderPass({ label: "SSR history clear", colorAttachments: [{ view, clearValue: color, loadOp: "clear", storeOp: "store" }] }).end();
    }
  }

  /**
   * The first mip of the texture the main pass resolves (or copies) the opaque scene into for `history`, sized to
   * the view. A new one starts transparent, like the engine's `Texture.Transparent` before the first capture.
   */
  historyMip0(history: ReflectionHistory, width: number, height: number): GPUTextureView {
    const current = history.color;
    if (current && history.mip0 && current.width === width && current.height === height)
      return history.mip0;

    current?.destroy();
    const fullMips = Math.floor(Math.log2(Math.max(width, height)));
    history.color = this.device.createTexture({
      label: "LastFrameColor",
      size: [width, height],
      format: COLOR_FORMAT,
      mipLevelCount: Math.max(1, Math.min(SSR_HISTORY_MIPS, fullMips)),
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
    });

    history.mip0 = history.color.createView({ baseMipLevel: 0, mipLevelCount: 1 });
    return history.mip0;
  }

  /** Release sizable screen-space targets while keeping pipelines and uniform buffers reusable. */
  releaseTargets(): void {
    this.reflection?.destroy();
    this.reflection = null;
    this.reflectionView = null;
    this.guide?.destroy();
    this.guide = null;
    this.tiles?.destroy();
    this.tiles = null;
    this.views = null;
    this.ratio = 0;
  }

  /** Release GPU resources. */
  destroy(): void {
    this.releaseTargets();
    this.dispatchArgs.destroy();
    this.initialDispatchArgs.destroy();
    this.black?.destroy();
  }

  /** A transparent 1x1 history. */
  private black: GPUTexture | null = null;

  /** the engine's `Texture.Transparent` stand-in for a camera's first frame. */
  private blackHistory(): GPUTexture {
    this.black ??= this.device.createTexture({ label: "transparent", size: [1, 1], format: COLOR_FORMAT, usage: GPUTextureUsage.TEXTURE_BINDING });
    return this.black;
  }

  /** Backing field of {@link mipSampler}. */
  private _mipSampler: GPUSampler | null = null;

  /** g_sTrilinearClamp. */
  private get mipSampler(): GPUSampler {
    this._mipSampler ??= this.device.createSampler({ label: "trilinear clamp", magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
    return this._mipSampler;
  }

  /** Size the trace's targets for a view and ratio, returning the result's view. */
  ensureTargets(width: number, height: number, ratio: number): GPUTextureView {
    const reflection = this.reflection;
    if (reflection && reflection.width === width && reflection.height === height && this.ratio === ratio)
      return this.reflectionView!;

    if (!reflection || reflection.width !== width || reflection.height !== height) {
      reflection?.destroy();
      this.reflection = this.device.createTexture({
        label: "SSR_Reflection",
        size: [width, height],
        format: COLOR_FORMAT,
        mipLevelCount: Math.max(1, Math.min(SSR_REFLECTION_MIPS, Math.floor(Math.log2(Math.min(width, height))) + 1)),
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
      });
      this.reflectionView = this.reflection.createView();
    }

    const traceMip = Math.min(Math.log2(ratio), this.reflection!.mipLevelCount - 1);
    const lowWidth = Math.max(1, width >> traceMip);
    const lowHeight = Math.max(1, height >> traceMip);

    this.guide?.destroy();
    this.guide = this.device.createTexture({
      label: "SSR_Guide",
      size: [lowWidth, lowHeight],
      format: COLOR_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    });

    // The count, then one slot per 8x8 tile of the trace resolution.
    const tileCount = Math.ceil(lowWidth / 8) * Math.ceil(lowHeight / 8);
    this.tiles?.destroy();
    this.tiles = this.device.createBuffer({ label: "SSR_Tiles", size: 4 * (1 + tileCount), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });

    this.views = {
      traceMip: this.reflection!.createView({ baseMipLevel: traceMip, mipLevelCount: 1 }),
      mip0: this.reflection!.createView({ baseMipLevel: 0, mipLevelCount: 1 }),
      guide: this.guide.createView(),
    };
    this.ratio = ratio;
    return this.reflectionView!;
  }

  /** Compile the trace pipelines for a G-buffer sample count ahead of the first {@link trace}. */
  warmPipelines(msaaNormals: boolean): Promise<unknown> {
    return Promise.all([this.classifyPipelines.warm(msaaNormals), this.intersectPipelines.warm(msaaNormals), this.upscalePipelines.warm(msaaNormals)]);
  }

  /** The SSR pipelines for a G-buffer sample count, compiled on first use unless {@link warmPipelines} did. */
  private pipelinesFor(msaaNormals: boolean): { classify: GPUComputePipeline; intersect: GPUComputePipeline; upscale: GPUComputePipeline } {
    let pipelines = this.pipelineSets.get(msaaNormals);
    if (!pipelines) {
      pipelines = { classify: this.classifyPipelines.get(msaaNormals), intersect: this.intersectPipelines.get(msaaNormals), upscale: this.upscalePipelines.get(msaaNormals) };
      this.pipelineSets.set(msaaNormals, pipelines);
    }

    return pipelines;
  }
}
