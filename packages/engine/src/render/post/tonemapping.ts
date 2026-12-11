import { Tonemapping } from "../../components/post-processing.ts";
import type { PostEffect } from "./effect.ts";
import { RenderStage, type PostFrame } from "./frame.ts";
import { POST_LDR_FORMAT, type PostBinding, type PostGpu, type PostResource } from "./gpu.ts";
import { HISTOGRAM_BINS, HISTOGRAM_BLACK, HISTOGRAM_MAX_LOG2, HISTOGRAM_MIN_LOG2, adaptExposure, computeExposureTarget, exposureOutput, type ExposureSettings } from "./post-math.ts";
import { getWeighted, type WeightedEffect } from "./post-stack.ts";
import { POST_PRELUDE_WGSL } from "./wgsl.ts";

/** Shared tonemapping curve helpers used by both standalone tonemap and fused bloom-tonemap shaders. */
const TONEMAP_CURVES_WGSL = /* wgsl */ `
fn replaceLuminanceInRgb(rgb: vec3f, originalLuminance: f32) -> vec3f {
  var hsv = rgb2hsv(rgb);
  hsv.z = originalLuminance;
  return hsv2rgb(hsv);
}

// Only used for Hable.
fn remapForExposureBias(rgb: vec3f, exposureMethod: f32) -> vec3f {
  if (exposureMethod > 0.5) {
    return replaceLuminanceInRgb(rgb, calculateLuminance(rgb));
  }

  return rgb;
}

fn toneMappingReinhardJodie(color: vec3f) -> vec3f {
  let l = calculateLuminance(color);
  let tv = color / (1.0 + color);
  return mix(color / (1.0 + l), tv, tv);
}

fn uncharted2TonemapPartial(x: vec3f) -> vec3f {
  let A = 0.15;
  let B = 0.50;
  let C = 0.10;
  let D = 0.20;
  let E = 0.02;
  let F = 0.30;
  return ((x * (A * x + C * B) + D * E) / (x * (A * x + B) + D * F)) - E / F;
}

fn toneMappingHableFilmic(colorIn: vec3f, exposureMethod: f32) -> vec3f {
  let color = remapForExposureBias(colorIn, exposureMethod);
  let curr = uncharted2TonemapPartial(color);
  let whiteScale = 1.0 / uncharted2TonemapPartial(vec3f(11.2));
  return curr * whiteScale;
}

// HLSL mul( v, M ) with M written row by row is M' * v here, M' taking the same entries column by column.
fn toneMappingAces(color: vec3f) -> vec3f {
  let m1 = mat3x3f(
    0.59719, 0.07600, 0.02840,
    0.35458, 0.90834, 0.13383,
    0.04823, 0.01566, 0.83777);
  let m2 = mat3x3f(
    1.60475, -0.10208, -0.00327,
    -0.53108, 1.10813, -0.07276,
    -0.07367, -0.00605, 1.07602);

  let v = m1 * color;
  let a = v * (v + 0.0245786) - 0.000090537;
  let b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return saturate(m2 * (a / b));
}

fn agxTonescale(v: vec3f) -> vec3f {
  let v2 = v * v;
  let v4 = v2 * v2;
  return -0.20687445 * v + 6.80888933 * v2 - 37.60519607 * v2 * v + 93.32681938 * v4 - 95.2780858 * v4 * v + 33.96372259 * v4 * v2;
}

fn toneMappingAgx(colorIn: vec3f) -> vec3f {
  let mAgx = mat3x3f(
    0.856627153315983, 0.137318972929847, 0.11189821299995,
    0.0951212405381588, 0.761241990602591, 0.0767994186031903,
    0.0482516061458583, 0.101439036467562, 0.811302368396859);

  var color = max(colorIn, vec3f(0.0));
  color = mAgx * color;

  let exposureMin = -12.47393;
  let exposureMax = 4.026069;
  color = max(color, vec3f(1e-10));
  color = clamp(log2(color), vec3f(exposureMin), vec3f(exposureMax));
  color = (color - exposureMin) / (exposureMax - exposureMin);
  color = agxTonescale(color);

  // AgX Punchy look.
  color = pow(max(color, vec3f(0.0)), vec3f(1.35));
  let luma = calculateLuminance(color);
  color = luma + 1.4 * (color - luma);

  // AgX outset matrix combined with Rec2020 to linear sRGB.
  let mAgxInv = mat3x3f(
    1.19687900512017, -0.0528968517574562, -0.0529716355144438,
    -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
    -0.0990297440797205, -0.0989611768448433, 1.15107367264116);

  color = mAgxInv * color;
  color = pow(max(color, vec3f(0.0)), vec3f(2.2));
  return max(color, vec3f(0.0));
}

fn applyTonemapAndPresent(hdrRgb: vec3f, alpha: f32, screenPos: vec2f, settings: vec4f) -> vec4f {
  var rgb = max(vec3f(0.0), hdrRgb) * settings.x;

  let mode = i32(settings.y + 0.5);
  if (mode == 3) {
    rgb = toneMappingReinhardJodie(rgb);
  } else if (mode == 1) {
    rgb = toneMappingHableFilmic(rgb, settings.z);
  } else if (mode == 2) {
    rgb = toneMappingAces(rgb);
  } else if (mode == 5) {
    rgb = toneMappingAgx(rgb);
  }

  rgb = saturate(rgb);
  if (settings.w > 0.5) {
    let ign = fract(52.9829189 * fract(dot(screenPos, vec2f(0.06711056, 0.00583715))));
    let dither = (ign - 0.5) / 255.0;
    let srgb = linearToSrgb(rgb);
    return vec4f(saturate(srgb + vec3f(dither) * step(vec3f(1e-5), srgb)), 1.0);
  }
  return vec4f(rgb, alpha);
}
`;

/**
 * Tonemapping, ported from the engine `game/core/shaders/tonemapping/tonemapping.shader` (MIT). Writes clamped linear [0, 1]
 * into the display-referred buffer (or directly to the swap chain with sRGB encoding and <= 0.5 LSB post-gamma IGN
 * dithering when no AfterPostProcess passes follow). Mode 0 (no Tonemapping component) is a plain clamp/copy.
 */
const TONEMAP_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct TonemapParams {
  // x: exposure (g_flToneMapScalarLinear), y: D_TONEMAPPING, z: D_EXPOSUREMETHOD, w: 1 to encode sRGB + <=0.5 LSB dither.
  settings: vec4f,
};

@group(0) @binding(0) var<uniform> p: TonemapParams;
@group(0) @binding(1) var colorBuffer: texture_2d<f32>;

${TONEMAP_CURVES_WGSL}

@fragment fn tonemap(in: ScreenOut) -> @location(0) vec4f {
  let color = textureLoad(colorBuffer, vec2u(in.position.xy), 0);
  return applyTonemapAndPresent(color.rgb, color.a, in.position.xy, p.settings);
}
`;

/** Fused Bloom composite + Tonemapping pass: samples final bloom mip 0 directly inside tonemapping (0 extra HDR passes). */
const TONEMAP_BLOOM_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct TonemapBloomParams {
  // x: exposure, y: D_TONEMAPPING, z: D_EXPOSUREMETHOD, w: 1 to encode sRGB + <=0.5 LSB dither.
  settings: vec4f,
  // rgb: Tint * BloomScale, w: CompositeMode (0 additive, 1 screen, 2 lerp).
  bloomTint: vec4f,
};

@group(0) @binding(0) var<uniform> p: TonemapBloomParams;
@group(0) @binding(1) var colorBuffer: texture_2d<f32>;
@group(0) @binding(2) var bloomTexture: texture_2d<f32>;
@group(0) @binding(3) var bilinearMirror: sampler;

${TONEMAP_CURVES_WGSL}

fn screenHdr(baseIn: vec3f, blendIn: vec3f) -> vec3f {
  let base = max(baseIn, vec3f(0.0));
  let blend = max(blendIn, vec3f(0.0));
  let screenTerm = 1.0 - (1.0 - saturate(base)) * (1.0 - saturate(blend));
  let excessBase = max(base - 1.0, vec3f(0.0));
  let excessBlend = max(blend - 1.0, vec3f(0.0));
  return screenTerm + excessBase + excessBlend;
}

@fragment fn tonemapBloom(in: ScreenOut) -> @location(0) vec4f {
  let baseColor = textureLoad(colorBuffer, vec2u(in.position.xy), 0);
  let bloom = textureSampleLevel(bloomTexture, bilinearMirror, in.uv, 0.0).rgb * p.bloomTint.rgb;

  var hdrColor: vec3f;
  let bloomMode = i32(p.bloomTint.w + 0.5);
  if (bloomMode == 0) {
    hdrColor = baseColor.rgb + bloom;
  } else if (bloomMode == 1) {
    hdrColor = screenHdr(baseColor.rgb, bloom);
  } else {
    hdrColor = mix(baseColor.rgb, bloom, saturate(calculateLuminance(bloom)));
  }

  let alpha = max(baseColor.a, calculateLuminance(hdrColor));
  return applyTonemapAndPresent(hdrColor, alpha, in.position.xy, p.settings);
}
`;

const TONEMAP_BINDINGS: readonly PostBinding[] = ["texture-unfilterable"];
const TONEMAP_BLOOM_BINDINGS: readonly PostBinding[] = ["texture-unfilterable", "texture", "sampler"];
const SCRATCH_TONEMAP_RES1: [PostResource] = [null as unknown as PostResource];
const SCRATCH_TONEMAP_RES3: [PostResource, PostResource, PostResource] = [null as unknown as PostResource, null as unknown as PostResource, null as unknown as PostResource];

/** Luminance histogram of the HDR frame for auto exposure. Mirrors `histogramBin` in `post-math.ts`. */
const HISTOGRAM_WGSL = /* wgsl */ `
struct HistogramParams {
  // xy: source size in pixels.
  size: vec4u,
};

@group(0) @binding(0) var<uniform> p: HistogramParams;
@group(0) @binding(1) var hdr: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> histogram: array<atomic<u32>, ${HISTOGRAM_BINS}>;

var<workgroup> localBins: array<atomic<u32>, ${HISTOGRAM_BINS}>;

fn histogramBin(l: f32) -> u32 {
  if (!(l > ${HISTOGRAM_BLACK.toExponential()})) {
    return 0u;
  }

  let t = (log2(l) - (${HISTOGRAM_MIN_LOG2.toFixed(1)})) / (${(HISTOGRAM_MAX_LOG2 - HISTOGRAM_MIN_LOG2).toFixed(1)});
  return 1u + u32(clamp(floor(t * ${(HISTOGRAM_BINS - 1).toFixed(1)}), 0.0, ${(HISTOGRAM_BINS - 2).toFixed(1)}));
}

// One sample per 2x2 block keeps the cost down without biasing the distribution.
@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) li: u32) {
  if (li < ${HISTOGRAM_BINS}u) {
    atomicStore(&localBins[li], 0u);
  }

  workgroupBarrier();

  let pixel = id.xy * 2u;
  if (pixel.x < p.size.x && pixel.y < p.size.y) {
    let c = max(textureLoad(hdr, pixel, 0).rgb, vec3f(0.0));
    atomicAdd(&localBins[histogramBin(dot(c, vec3f(0.2126, 0.7152, 0.0722)))], 1u);
  }

  workgroupBarrier();

  if (li < ${HISTOGRAM_BINS}u) {
    let n = atomicLoad(&localBins[li]);
    if (n > 0u) {
      atomicAdd(&histogram[li], n);
    }
  }
}
`;

/** Subgroups fast-path for luminance histogram: collapses uniform dark-space warps into 1 atomicAdd instead of 32. */
const HISTOGRAM_SUBGROUPS_WGSL = /* wgsl */ `
enable subgroups;

struct HistogramParams {
  // xy: source size in pixels.
  size: vec4u,
};

@group(0) @binding(0) var<uniform> p: HistogramParams;
@group(0) @binding(1) var hdr: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> histogram: array<atomic<u32>, ${HISTOGRAM_BINS}>;

var<workgroup> localBins: array<atomic<u32>, ${HISTOGRAM_BINS}>;

fn histogramBin(l: f32) -> u32 {
  if (!(l > ${HISTOGRAM_BLACK.toExponential()})) {
    return 0u;
  }

  let t = (log2(l) - (${HISTOGRAM_MIN_LOG2.toFixed(1)})) / (${(HISTOGRAM_MAX_LOG2 - HISTOGRAM_MIN_LOG2).toFixed(1)});
  return 1u + u32(clamp(floor(t * ${(HISTOGRAM_BINS - 1).toFixed(1)}), 0.0, ${(HISTOGRAM_BINS - 2).toFixed(1)}));
}

@compute @workgroup_size(16, 16)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) li: u32,
  @builtin(subgroup_size) sgSize: u32,
) {
  if (li < ${HISTOGRAM_BINS}u) {
    atomicStore(&localBins[li], 0u);
  }

  workgroupBarrier();

  let pixel = id.xy * 2u;
  let inBounds = pixel.x < p.size.x && pixel.y < p.size.y;
  var bin = 0u;
  if (inBounds) {
    let c = max(textureLoad(hdr, pixel, 0).rgb, vec3f(0.0));
    bin = histogramBin(dot(c, vec3f(0.2126, 0.7152, 0.0722)));
  }

  let firstBin = subgroupBroadcastFirst(bin);
  let allIn = subgroupAll(inBounds);
  let allSame = subgroupAll(bin == firstBin);
  let elected = subgroupElect();
  if (allIn && allSame) {
    if (elected) {
      atomicAdd(&localBins[firstBin], sgSize);
    }
  } else if (inBounds) {
    atomicAdd(&localBins[bin], 1u);
  }

  workgroupBarrier();

  if (li < ${HISTOGRAM_BINS}u) {
    let n = atomicLoad(&localBins[li]);
    if (n > 0u) {
      atomicAdd(&histogram[li], n);
    }
  }
}
`;

/** Auto exposure state for one camera, carried across frames like the engine's per-camera tonemap system. */
export class ExposureState {
  /** Adapted exposure before compensation. */
  adapted = 1;
  /** False until the first adaptation, which snaps instead of fading in. */
  initialized = false;
  /**
   * The settings the camera's Tonemapping effect last gave it (engine `CameraComponent.AutoExposure`), kept while
   * the camera's post processing is off so exposure keeps adapting; null when auto exposure is off.
   */
  settings: ExposureSettings | null = null;
  /** Backing storage for {@link copySettings}, avoiding per-frame allocations while keeping per-camera isolation. */
  private readonly storedSettings: ExposureSettings = { compensation: 0, minimum: 1, maximum: 3, rate: 1 };
  /** The newest histogram read back from the GPU, or null before the first one lands. */
  histogram: Uint32Array | null = null;
  /** Buffers being read back; the engine's exposure likewise trails the frame it measured. */
  readonly readbacks: { buffer: GPUBuffer; busy: boolean }[] = [];

  /** Copy `source` into this camera's stored exposure settings without allocating. */
  copySettings(source: ExposureSettings): void {
    const s = this.storedSettings;
    s.compensation = source.compensation;
    s.minimum = source.minimum;
    s.maximum = source.maximum;
    s.rate = source.rate;
    this.settings = s;
  }

  /** Free GPU resources. */
  destroy(): void {
    for (const r of this.readbacks)
      r.buffer.destroy();

    this.readbacks.length = 0;
  }
}

const HISTOGRAM_BYTES = HISTOGRAM_BINS * 4;

/**
 * Engine `Tonemapping` (MIT): sets the camera's auto exposure from its weighted settings and blits the tonemap
 * curve in {@link RenderStage.Tonemapping}. Auto exposure itself is native in the engine; here a GPU luminance histogram
 * is read back and {@link computeExposureTarget} / {@link adaptExposure} run on the CPU, a frame or two behind.
 */
export class TonemappingEffect implements PostEffect<Tonemapping> {
  /** The component type. */
  readonly type = Tonemapping;

  /** The first effect's tonemapping mode. */
  private mode = 1;
  /** The first effect's exposure method (RGB or luminance). */
  private method = 0;
  /** This frame's auto exposure settings, or null when it is off. */
  private settings: ExposureSettings | null = null;
  /** Reusable exposure settings object populated during {@link build} to avoid per-frame allocations. */
  private readonly scratchSettings: ExposureSettings = { compensation: 0, minimum: 1, maximum: 3, rate: 1 };
  /** GPU histogram the measure pass accumulates into. */
  private histogramBuffer: GPUBuffer | null = null;
  /** The scheduled pass, bound once so building a frame allocates no closures. */
  private readonly run = (frame: PostFrame) => this.render(frame);

  /** Read the settings, update exposure and schedule the tonemap blit. */
  build(frame: PostFrame, group: readonly WeightedEffect<Tonemapping>[]): void {
    const first = group[0].effect;
    this.mode = first.mode;
    this.method = first.exposureMethod;
    if (first.autoExposureEnabled) {
      const s = this.scratchSettings;
      s.compensation = getWeighted(group, (e) => e.exposureCompensation, 0);
      s.minimum = getWeighted(group, (e) => e.minimumExposure, 1);
      s.maximum = getWeighted(group, (e) => e.maximumExposure, 3);
      s.rate = getWeighted(group, (e) => e.rate, 1);
      this.settings = s;
    } else {
      this.settings = null;
    }

    frame.exposureSettings = this.settings;
    frame.insert(RenderStage.Tonemapping, 0, "Tonemapping", this.run);
  }

  /** Record this effect's passes. */
  private render(frame: PostFrame): void {
    renderTonemap(frame, this.mode, this.method, frame.exposure);
  }

  /** Advance a camera's exposure by one frame and return the scale shaders should use. */
  static updateExposure(state: ExposureState, settings: ExposureSettings | null, deltaTime: number): number {
    if (!settings) {
      state.initialized = false;
      return 1;
    }

    const target = state.histogram ? computeExposureTarget(state.histogram, settings) : Math.min(Math.max(1, settings.minimum), settings.maximum);
    state.adapted = state.initialized ? adaptExposure(state.adapted, target, settings.rate, deltaTime) : target;
    state.initialized = state.histogram !== null;
    return exposureOutput(state.adapted, settings.compensation);
  }

  /** Measure the HDR frame (call after the HDR stages, before the chain switches to display-referred) and read it back. */
  measure(frame: PostFrame, state: ExposureState, hdr: GPUTextureView): void {
    let readback = state.readbacks.find((r) => !r.busy);
    if (!readback) {
      if (state.readbacks.length >= 3)
        return;

      readback = { buffer: frame.device.createBuffer({ label: "exposure readback", size: HISTOGRAM_BYTES, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), busy: false };
      state.readbacks.push(readback);
    }

    this.histogramBuffer ??= frame.device.createBuffer({ label: "exposure histogram", size: HISTOGRAM_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });

    const gpu = frame.gpu;
    const u = frame.uniforms(16);
    u.u[u.base] = frame.width;
    u.u[u.base + 1] = frame.height;

    frame.encoder.clearBuffer(this.histogramBuffer);
    const histKey = gpu.hasSubgroups ? "exposure-histogram-sg" : "exposure-histogram";
    const histCode = gpu.hasSubgroups ? HISTOGRAM_SUBGROUPS_WGSL : HISTOGRAM_WGSL;
    const pipeline = gpu.computePipeline(histKey, { code: histCode, entry: "main", bindings: ["texture", "storage"] });
    gpu.dispatch(frame.encoder, "exposure histogram", pipeline, u.offset, [hdr, this.histogramBuffer], Math.ceil(frame.width / 32), Math.ceil(frame.height / 32));
    frame.encoder.copyBufferToBuffer(this.histogramBuffer, 0, readback.buffer, 0, HISTOGRAM_BYTES);

    readback.busy = true;
    const target = readback;
    frame.onSubmitted(() => {
      target.buffer
        .mapAsync(GPUMapMode.READ)
        .then(() => {
          state.histogram ??= new Uint32Array(HISTOGRAM_BINS);
          state.histogram.set(new Uint32Array(target.buffer.getMappedRange()));
          target.buffer.unmap();
          target.busy = false;
        })
        .catch(() => {
          target.busy = false;
        });
    });
  }
}

/**
 * Tonemap (or, with mode 0, just copy) the HDR chain into the display-referred buffer, or directly into
 * {@link PostFrame.directOutput} when no AfterPostProcess stage follows (fusing presentation into one pass).
 * When {@link PostFrame.fusedBloom} is set, samples bloom mip 0 directly inside the tonemap pass, removing a full-res
 * HDR composite pass.
 */
export function renderTonemap(frame: PostFrame, mode: number, method: number, exposure: number): void {
  const gpu = frame.gpu;
  const direct = frame.directOutput !== null && frame.directOutputFormat !== null;
  const format = direct ? frame.directOutputFormat! : POST_LDR_FORMAT;
  const encodeSrgb = direct && !format.endsWith("-srgb");
  const fused = frame.fusedBloom;
  const source = frame.color;
  const target = direct ? frame.directOutput! : frame.writeDisplayReferred();
  if (direct) {
    frame.isDisplayReferred = true;
    frame.presented = true;
  }

  if (fused) {
    const tintR = fused.tintR;
    const tintG = fused.tintG;
    const tintB = fused.tintB;
    const bloomMode = fused.mode;
    const bloomView = fused.view;
    frame.clearFusedBloom();

    const u = frame.uniforms(32);
    u.f[u.base] = exposure;
    u.f[u.base + 1] = mode;
    u.f[u.base + 2] = method;
    u.f[u.base + 3] = encodeSrgb ? 1 : 0;
    u.f[u.base + 4] = tintR;
    u.f[u.base + 5] = tintG;
    u.f[u.base + 6] = tintB;
    u.f[u.base + 7] = bloomMode;

    const pipeline = gpu.renderPipeline(`tonemap-bloom-${format}`, { code: TONEMAP_BLOOM_WGSL, entry: "tonemapBloom", bindings: TONEMAP_BLOOM_BINDINGS, format });
    SCRATCH_TONEMAP_RES3[0] = source;
    SCRATCH_TONEMAP_RES3[1] = bloomView;
    SCRATCH_TONEMAP_RES3[2] = gpu.bilinearMirror;
    gpu.fullscreen(frame.encoder, "tonemap+bloom", pipeline, u.offset, SCRATCH_TONEMAP_RES3, target);
    return;
  }

  const u = frame.uniforms(16);
  u.f[u.base] = exposure;
  u.f[u.base + 1] = mode;
  u.f[u.base + 2] = method;
  u.f[u.base + 3] = encodeSrgb ? 1 : 0;

  const pipeline = gpu.renderPipeline(`tonemap-${format}`, { code: TONEMAP_WGSL, entry: "tonemap", bindings: TONEMAP_BINDINGS, format });
  SCRATCH_TONEMAP_RES1[0] = source;
  gpu.fullscreen(frame.encoder, "tonemap", pipeline, u.offset, SCRATCH_TONEMAP_RES1, target);
}

/** Asynchronously prewarm tonemap, fused bloom-tonemap, and auto-exposure histogram pipelines. */
export function warmTonemapPipelines(gpu: PostGpu, outputFormat: GPUTextureFormat): Promise<unknown> {
  const formats = outputFormat === POST_LDR_FORMAT ? [outputFormat] : [outputFormat, POST_LDR_FORMAT];
  const histKey = gpu.hasSubgroups ? "exposure-histogram-sg" : "exposure-histogram";
  const histCode = gpu.hasSubgroups ? HISTOGRAM_SUBGROUPS_WGSL : HISTOGRAM_WGSL;
  const tasks: Array<Promise<unknown>> = [
    gpu.computePipelineAsync(histKey, { code: histCode, entry: "main", bindings: ["texture", "storage"] }),
  ];
  for (const format of formats) {
    tasks.push(gpu.renderPipelineAsync(`tonemap-${format}`, { code: TONEMAP_WGSL, entry: "tonemap", bindings: TONEMAP_BINDINGS, format }));
    tasks.push(gpu.renderPipelineAsync(`tonemap-bloom-${format}`, { code: TONEMAP_BLOOM_WGSL, entry: "tonemapBloom", bindings: TONEMAP_BLOOM_BINDINGS, format }));
  }
  return Promise.all(tasks);
}
