import { Color } from "../../math/color.ts";
import { Bloom } from "../../components/post-processing.ts";
import type { PostEffect } from "./effect.ts";
import { RenderStage, type PostFrame } from "./frame.ts";
import { POST_HDR_FORMAT, type PostBinding, type PostGpu, type PostResource } from "./gpu.ts";
import { getWeighted, type WeightedEffect } from "./post-stack.ts";
import { POST_PRELUDE_WGSL } from "./wgsl.ts";

/** Engine runs bloom over six mips, half resolution down to 1/64th. */
const MIP_COUNT = 6;
/** Shared binding lists reused across bloom pipeline lookups. */
const BLOOM_TEX_SAMPLER: readonly PostBinding[] = ["texture", "sampler"];
const BLOOM_PREFILTER_LAYER_BINDINGS: readonly PostBinding[] = ["texture", "sampler", "texture"];
const BLOOM_COMPOSITE_BINDINGS: readonly PostBinding[] = ["texture", "texture", "sampler"];

/**
 * Bloom mip chain, ported from the engine `game/core/shaders/postprocess/postprocess_bloom_cs.shader` (MIT). engine runs
 * these as compute shaders; here they are fragment passes with identical filters, and the upsample's
 * read-add-write is an additive blend.
 */
const BLOOM_CHAIN_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct BloomParams {
  // xy: input texel size.
  texel: vec4f,
  // x: threshold, y: exposure (g_flToneMapScalarLinear).
  settings: vec4f,
};

@group(0) @binding(0) var<uniform> p: BloomParams;
@group(0) @binding(1) var inputTexture: texture_2d<f32>;
@group(0) @binding(2) var bilinearClamp: sampler;
// The effects bloom layer, bound only for prefilterLayer (engine QuarterResEffectsBloomInputTexture).
@group(0) @binding(3) var effectsBloomLayer: texture_2d<f32>;

fn fetch(uv: vec2f, offset: vec2f) -> vec3f {
  return textureSampleLevel(inputTexture, bilinearClamp, uv + offset * p.texel.xy, 0.0).rgb;
}

fn luma(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

// Soft-knee threshold in exposure-relative space.
fn softThreshold(color: vec3f) -> vec3f {
  let threshold = max(p.settings.x, 0.0);
  let exposure = select(1.0, p.settings.y, p.settings.y > 0.0);
  let l = luma(color) * exposure;
  let knee = max(threshold * 0.5, 1e-4);
  var soft = clamp(l - threshold + knee, 0.0, 2.0 * knee);
  soft = soft * soft / (4.0 * knee);
  return color * (max(soft, l - threshold) / max(l, 1e-4));
}

// 13-tap downsample (Jimenez, SIGGRAPH 2014), offsets in input texels:
//  a . b . c
//  . j . k .
//  d . e . f
//  . l . m .
//  g . h . i
fn fetch13(uv: vec2f) -> array<vec3f, 13> {
  return array<vec3f, 13>(
    fetch(uv, vec2f(-2.0, -2.0)), fetch(uv, vec2f(0.0, -2.0)), fetch(uv, vec2f(2.0, -2.0)),
    fetch(uv, vec2f(-2.0, 0.0)), fetch(uv, vec2f(0.0, 0.0)), fetch(uv, vec2f(2.0, 0.0)),
    fetch(uv, vec2f(-2.0, 2.0)), fetch(uv, vec2f(0.0, 2.0)), fetch(uv, vec2f(2.0, 2.0)),
    fetch(uv, vec2f(-1.0, -1.0)), fetch(uv, vec2f(1.0, -1.0)),
    fetch(uv, vec2f(-1.0, 1.0)), fetch(uv, vec2f(1.0, 1.0)),
  );
}

fn downsample13(uv: vec2f) -> vec3f {
  let t = fetch13(uv);
  var color = (t[9] + t[10] + t[11] + t[12]) * 0.125;
  color += (t[0] + t[2] + t[6] + t[8]) * 0.03125;
  color += (t[1] + t[3] + t[5] + t[7]) * 0.0625;
  color += t[4] * 0.125;
  return color;
}

// Same 13 taps, each overlapping quad weighted by 1/(1+luma) to suppress fireflies on the first downsample.
fn prefilter13(uv: vec2f) -> vec3f {
  let t = fetch13(uv);
  let q0 = max((t[9] + t[10] + t[11] + t[12]) * 0.25, vec3f(0.0));
  let q1 = max((t[0] + t[1] + t[3] + t[4]) * 0.25, vec3f(0.0));
  let q2 = max((t[1] + t[2] + t[4] + t[5]) * 0.25, vec3f(0.0));
  let q3 = max((t[3] + t[4] + t[6] + t[7]) * 0.25, vec3f(0.0));
  let q4 = max((t[4] + t[5] + t[7] + t[8]) * 0.25, vec3f(0.0));

  let w0 = 0.5 / (1.0 + luma(q0));
  let w1 = 0.125 / (1.0 + luma(q1));
  let w2 = 0.125 / (1.0 + luma(q2));
  let w3 = 0.125 / (1.0 + luma(q3));
  let w4 = 0.125 / (1.0 + luma(q4));

  return (q0 * w0 + q1 * w1 + q2 * w2 + q3 * w3 + q4 * w4) / (w0 + w1 + w2 + w3 + w4);
}

// 3x3 tent, offsets in input (lower mip) texels.
fn upsampleTent(uv: vec2f) -> vec3f {
  var sum = fetch(uv, vec2f(-1.0, -1.0));
  sum += fetch(uv, vec2f(0.0, -1.0)) * 2.0;
  sum += fetch(uv, vec2f(1.0, -1.0));
  sum += fetch(uv, vec2f(-1.0, 0.0)) * 2.0;
  sum += fetch(uv, vec2f(0.0, 0.0)) * 4.0;
  sum += fetch(uv, vec2f(1.0, 0.0)) * 2.0;
  sum += fetch(uv, vec2f(-1.0, 1.0));
  sum += fetch(uv, vec2f(0.0, 1.0)) * 2.0;
  sum += fetch(uv, vec2f(1.0, 1.0));
  return sum / 16.0;
}

@fragment fn prefilter(in: ScreenOut) -> @location(0) vec4f {
  // Threshold at (near) full resolution so small bright details survive.
  let color = softThreshold(prefilter13(in.uv));
  return vec4f(max(color, vec3f(0.0)), 1.0);
}

// The prefilter plus the bloom-only effects layer, which is meant to glow and so skips the threshold.
@fragment fn prefilterLayer(in: ScreenOut) -> @location(0) vec4f {
  var color = softThreshold(prefilter13(in.uv));
  color += textureSampleLevel(effectsBloomLayer, bilinearClamp, in.uv, 0.0).rgb;
  return vec4f(max(color, vec3f(0.0)), 1.0);
}

@fragment fn downsample(in: ScreenOut) -> @location(0) vec4f {
  return vec4f(downsample13(in.uv), 1.0);
}

@fragment fn upsample(in: ScreenOut) -> @location(0) vec4f {
  return vec4f(upsampleTent(in.uv), 1.0);
}
`;

/** Bloom composite, ported from the engine `game/core/shaders/postprocess/postprocess_bloom.shader` (MIT). */
const BLOOM_COMPOSITE_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct CompositeParams {
  // rgb: Tint * BloomScale.
  tint: vec4f,
  // x: CompositeMode.
  mode: vec4f,
};

@group(0) @binding(0) var<uniform> p: CompositeParams;
@group(0) @binding(1) var colorBuffer: texture_2d<f32>;
@group(0) @binding(2) var bloomTexture: texture_2d<f32>;
@group(0) @binding(3) var bilinearMirror: sampler;

fn screenHdr(baseIn: vec3f, blendIn: vec3f) -> vec3f {
  let base = max(baseIn, vec3f(0.0));
  let blend = max(blendIn, vec3f(0.0));
  let screenTerm = 1.0 - (1.0 - saturate(base)) * (1.0 - saturate(blend));
  let excessBase = max(base - 1.0, vec3f(0.0));
  let excessBlend = max(blend - 1.0, vec3f(0.0));
  return screenTerm + excessBase + excessBlend;
}

@fragment fn composite(in: ScreenOut) -> @location(0) vec4f {
  let baseColor = textureLoad(colorBuffer, vec2u(in.position.xy), 0);
  let bloom = textureSampleLevel(bloomTexture, bilinearMirror, in.uv, 0.0).rgb * p.tint.rgb;

  var finalColor: vec3f;
  let mode = i32(p.mode.x);
  if (mode == 0) {
    finalColor = baseColor.rgb + bloom;
  } else if (mode == 1) {
    finalColor = screenHdr(baseColor.rgb, bloom);
  } else {
    finalColor = mix(baseColor.rgb, bloom, saturate(calculateLuminance(bloom)));
  }

  // Approximate bloom alpha with brightness so it bleeds fine on translucent backgrounds.
  let alpha = max(baseColor.a, calculateLuminance(finalColor));
  return vec4f(finalColor, alpha);
}
`;

const ADDITIVE: GPUBlendState = {
  color: { srcFactor: "one", dstFactor: "one", operation: "add" },
  alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" },
};

/**
 * Engine `Bloom` (MIT): threshold + Karis-weighted 13-tap prefilter to half resolution, 13-tap downsamples to 1/64th,
 * tent upsamples accumulated back up, then an additive / screen / lerp composite scaled by `Strength / 12`. Runs in
 * {@link RenderStage.BeforePostProcess} at order 100. The threshold compares exposed luminance, so it uses the
 * same exposure as tonemapping.
 */
export class BloomEffect implements PostEffect<Bloom> {
  /** The component type. */
  readonly type = Bloom;

  /** This frame's weighted threshold. */
  private threshold = 1;
  /** This frame's weighted strength. */
  private strength = 1;
  /** This frame's weighted tint. */
  private tint = Color.white;
  /** The first effect's composite mode. */
  private mode = 0;
  /** Reusable resource tuples to avoid per-mip array allocations during bloom rendering. */
  private readonly scratchResources2: [PostResource, PostResource] = [null as unknown as PostResource, null as unknown as PostResource];
  private readonly scratchResources3: [PostResource, PostResource, PostResource] = [null as unknown as PostResource, null as unknown as PostResource, null as unknown as PostResource];
  /** The scheduled pass, bound once so building a frame allocates no closures. */
  private readonly run = (frame: PostFrame) => this.render(frame);

  /** Read the weighted settings and schedule the passes. */
  build(frame: PostFrame, group: readonly WeightedEffect<Bloom>[]): void {
    this.strength = getWeighted(group, (e) => e.strength, 0);
    if (this.strength === 0)
      return;

    this.threshold = getWeighted(group, (e) => e.threshold, 0);
    this.tint = getWeighted(group, (e) => e.tint, Color.white);
    this.mode = group[0].effect.mode;
    frame.insert(RenderStage.BeforePostProcess, 100, "Bloom", this.run);
  }

  /** Write bloom pass uniform parameters into the frame arena and return the byte offset. */
  private writeParams(frame: PostFrame, inputWidth: number, inputHeight: number): number {
    const u = frame.uniforms(32);
    u.f[u.base] = 1 / inputWidth;
    u.f[u.base + 1] = 1 / inputHeight;
    u.f[u.base + 4] = this.threshold;
    u.f[u.base + 5] = frame.exposure;
    return u.offset;
  }

  /** Record this effect's passes. */
  private render(frame: PostFrame): void {
    const gpu = frame.gpu;
    const bloomFormat = gpu.bloomFormat;
    const halfWidth = Math.max(1, frame.width >> 1);
    const halfHeight = Math.max(1, frame.height >> 1);
    const mips = Math.max(1, Math.min(MIP_COUNT, Math.floor(Math.log2(Math.min(halfWidth, halfHeight))) + 1));
    const bloom = frame.texture("bloom", { format: bloomFormat, width: halfWidth, height: halfHeight, mips });

    const res2 = this.scratchResources2;
    const res3 = this.scratchResources3;
    const layer = frame.input.bloomLayer;
    if (layer) {
      const prefilter = gpu.renderPipeline(`bloom-prefilterLayer-${bloomFormat}`, { code: BLOOM_CHAIN_WGSL, entry: "prefilterLayer", bindings: BLOOM_PREFILTER_LAYER_BINDINGS, format: bloomFormat });
      res3[0] = frame.color;
      res3[1] = gpu.bilinearClamp;
      res3[2] = layer;
      gpu.fullscreen(frame.encoder, "bloom prefilter", prefilter, this.writeParams(frame, frame.width, frame.height), res3, frame.view(bloom, 0));
    } else {
      const prefilter = gpu.renderPipeline(`bloom-prefilter-${bloomFormat}`, { code: BLOOM_CHAIN_WGSL, entry: "prefilter", bindings: BLOOM_TEX_SAMPLER, format: bloomFormat });
      res2[0] = frame.color;
      res2[1] = gpu.bilinearClamp;
      gpu.fullscreen(frame.encoder, "bloom prefilter", prefilter, this.writeParams(frame, frame.width, frame.height), res2, frame.view(bloom, 0));
    }

    if (mips > 1) {
      res2[1] = gpu.bilinearClamp;
      const downsample = gpu.renderPipeline(`bloom-downsample-${bloomFormat}`, { code: BLOOM_CHAIN_WGSL, entry: "downsample", bindings: BLOOM_TEX_SAMPLER, format: bloomFormat });
      for (let i = 1; i < mips; i++) {
        const w = Math.max(1, halfWidth >> (i - 1));
        const h = Math.max(1, halfHeight >> (i - 1));
        res2[0] = frame.view(bloom, i - 1);
        gpu.fullscreen(frame.encoder, "bloom down", downsample, this.writeParams(frame, w, h), res2, frame.view(bloom, i));
      }

      const upsample = gpu.renderPipeline(`bloom-upsample-${bloomFormat}`, { code: BLOOM_CHAIN_WGSL, entry: "upsample", bindings: BLOOM_TEX_SAMPLER, format: bloomFormat, blend: ADDITIVE });
      for (let i = mips - 2; i >= 0; i--) {
        const w = Math.max(1, halfWidth >> (i + 1));
        const h = Math.max(1, halfHeight >> (i + 1));
        res2[0] = frame.view(bloom, i + 1);
        gpu.fullscreen(frame.encoder, "bloom up", upsample, this.writeParams(frame, w, h), res2, frame.view(bloom, i), true);
      }
    }

    const scale = this.strength / (2 * MIP_COUNT);
    const tintR = this.tint.r * scale;
    const tintG = this.tint.g * scale;
    const tintB = this.tint.b * scale;

    // When no other BeforePostProcess effect sits between Bloom and Tonemapping, hand mip 0 straight to Tonemapping
    // so it samples bloom directly in the tonemap pass, removing an entire full-res HDR read+write composite pass.
    if (frame.isLastInStage) {
      frame.setFusedBloom(frame.view(bloom, 0), tintR, tintG, tintB, this.mode);
      return;
    }

    const u = frame.uniforms(32);
    u.f[u.base] = tintR;
    u.f[u.base + 1] = tintG;
    u.f[u.base + 2] = tintB;
    u.f[u.base + 4] = this.mode;

    const composite = gpu.renderPipeline("bloom-composite", { code: BLOOM_COMPOSITE_WGSL, entry: "composite", bindings: BLOOM_COMPOSITE_BINDINGS, format: POST_HDR_FORMAT });
    const source = frame.color;
    res3[0] = source;
    res3[1] = frame.view(bloom, 0);
    res3[2] = gpu.bilinearMirror;
    gpu.fullscreen(frame.encoder, "bloom composite", composite, u.offset, res3, frame.write());
  }
}

/** Asynchronously prewarm the bloom mip chain pipelines so cold bloom never stalls gameplay. */
export function warmBloomPipelines(gpu: PostGpu): Promise<unknown> {
  const bloomFormat = gpu.bloomFormat;
  return Promise.all([
    gpu.renderPipelineAsync(`bloom-prefilter-${bloomFormat}`, { code: BLOOM_CHAIN_WGSL, entry: "prefilter", bindings: BLOOM_TEX_SAMPLER, format: bloomFormat }),
    gpu.renderPipelineAsync(`bloom-prefilterLayer-${bloomFormat}`, { code: BLOOM_CHAIN_WGSL, entry: "prefilterLayer", bindings: BLOOM_PREFILTER_LAYER_BINDINGS, format: bloomFormat }),
    gpu.renderPipelineAsync(`bloom-downsample-${bloomFormat}`, { code: BLOOM_CHAIN_WGSL, entry: "downsample", bindings: BLOOM_TEX_SAMPLER, format: bloomFormat }),
    gpu.renderPipelineAsync(`bloom-upsample-${bloomFormat}`, { code: BLOOM_CHAIN_WGSL, entry: "upsample", bindings: BLOOM_TEX_SAMPLER, format: bloomFormat, blend: ADDITIVE }),
    gpu.renderPipelineAsync("bloom-composite", { code: BLOOM_COMPOSITE_WGSL, entry: "composite", bindings: BLOOM_COMPOSITE_BINDINGS, format: POST_HDR_FORMAT }),
  ]);
}
