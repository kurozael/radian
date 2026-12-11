import { Color } from "../../math/color.ts";
import { Curve } from "../../math/curve.ts";
import { Vector2 } from "../../math/vector2.ts";
import { Vector3 } from "../../math/vector3.ts";
import {
  BlendMode,
  BlitOverlay,
  Blur,
  ChromaticAberration,
  ColorAdjustments,
  ColorGrading,
  ColorGradingColorSpace,
  FilmGrain,
  GradingType,
  MotionBlur,
  Pixelate,
  Sharpen,
  Vignette,
} from "../../components/post-processing.ts";
import type { BasePostProcess } from "../../components/post-processing.ts";
import type { PostEffect } from "./effect.ts";
import { RenderStage, type PostFrame } from "./frame.ts";
import { POST_HDR_FORMAT, POST_LDR_FORMAT, type PostBinding, type PostGpu, type PostResource } from "./gpu.ts";
import { GRADING_CURVE_FLOATS, packGradingCurve, temperatureToRgb } from "./post-math.ts";
import { getWeighted, type WeightedEffect } from "./post-stack.ts";
import { POST_PRELUDE_WGSL } from "./wgsl.ts";

/**
 * The single-blit engine post effects, each ported from its shader in `game/core/shaders/postprocess/` and its
 * component in `engine/Sandbox.Engine/Scene/Components/PostProcessing/Effects/` (engine, MIT).
 */

/** Empty binding/resource arrays reused by simple single-input post effects. */
const NO_EXTRA_BINDINGS: readonly PostBinding[] = [];
const NO_EXTRA_RESOURCES: readonly PostResource[] = [];

/** Reusable 2-element resource list for zero-extra {@link blitWithBackbuffer} calls. */
const SCRATCH_BLIT_RESOURCES: [PostResource, PostResource] = [null as unknown as PostResource, null as unknown as PostResource];

/** Draw `entry` of `code` over the current colour into a fresh target (engine `BlitMode.WithBackbuffer`). */
function blitWithBackbuffer(frame: PostFrame, key: string, code: string, entry: string, uniformOffset: number, extra: readonly PostBinding[], resources: readonly PostResource[]): void {
  const gpu = frame.gpu;
  const pipeline = gpu.renderPipeline(`${key}-${frame.format}`, { code, entry, bindings: extra.length === 0 ? BASE_BLIT_BINDINGS : ["texture", "sampler", ...extra], format: frame.format });
  const source = frame.color;
  if (resources.length === 0) {
    SCRATCH_BLIT_RESOURCES[0] = source;
    SCRATCH_BLIT_RESOURCES[1] = gpu.bilinearMirror;
    gpu.fullscreen(frame.encoder, key, pipeline, uniformOffset, SCRATCH_BLIT_RESOURCES, frame.write());
    return;
  }
  gpu.fullscreen(frame.encoder, key, pipeline, uniformOffset, [source, gpu.bilinearMirror, ...resources], frame.write());
}

/** Shared binding list for single-input post effects. */
const BASE_BLIT_BINDINGS: readonly PostBinding[] = ["texture", "sampler"];
const COLOR_GRADING_EXTRA_BINDINGS: readonly PostBinding[] = ["texture", "sampler"];
const COLOR_GRADING_BINDINGS: readonly PostBinding[] = ["texture", "sampler", "texture", "sampler"];

/** Copy `source` into mip 0 of a pooled mipped texture and box-filter the remaining mips (engine `GrabFrameTexture( mips )`). */
function grabWithMips(frame: PostFrame, name: string, mips: number): GPUTexture {
  const gpu = frame.gpu;
  const levels = Math.max(1, Math.min(mips, Math.floor(Math.log2(Math.max(frame.width, frame.height))) + 1));
  const texture = frame.texture(name, { format: frame.format, width: frame.width, height: frame.height, mips: levels });
  const pipeline = gpu.renderPipeline(`copy-${frame.format}`, { code: COPY_WGSL, entry: "copy", bindings: ["texture", "sampler"], format: frame.format });
  const offset = frame.uniforms(16).offset;
  gpu.fullscreen(frame.encoder, `${name} copy`, pipeline, offset, [frame.color, gpu.bilinearClamp], frame.view(texture, 0));
  for (let i = 1; i < levels; i++)
    gpu.fullscreen(frame.encoder, `${name} mip ${i}`, pipeline, offset, [frame.view(texture, i - 1), gpu.bilinearClamp], frame.view(texture, i));

  return texture;
}

const COPY_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

@group(0) @binding(0) var<uniform> unused: vec4f;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var bilinear: sampler;

// Bilinear at the target pixel centre averages the 2x2 source block beneath it.
@fragment fn copy(in: ScreenOut) -> @location(0) vec4f {
  return textureSampleLevel(source, bilinear, in.uv, 0.0);
}
`;

/** pp_sharpen.shader. */
const SHARPEN_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct SharpenParams {
  // x: strength * 25, y: size, zw: 1 / render target size.
  settings: vec4f,
  // x: 0 = intermediate LDR, 1 = direct present (sRGB encode + <=0.5 LSB IGN dither), 2 = direct present (-srgb swapchain).
  present: vec4f,
};

@group(0) @binding(0) var<uniform> p: SharpenParams;
@group(0) @binding(1) var colorBuffer: texture_2d<f32>;
@group(0) @binding(2) var bilinearMirror: sampler;

fn fetch(uv: vec2f) -> vec4f {
  return textureSampleLevel(colorBuffer, bilinearMirror, uv, 0.0);
}

@fragment fn sharpen(in: ScreenOut) -> @location(0) vec4f {
  let uv = in.uv;
  let k = p.settings.x;
  let texel = p.settings.y * p.settings.zw;

  let c = fetch(uv);
  let n = fetch(uv + vec2f(0.0, -texel.y));
  let s = fetch(uv + vec2f(0.0, texel.y));
  let e = fetch(uv + vec2f(texel.x, 0.0));
  let w = fetch(uv + vec2f(-texel.x, 0.0));
  let ne = fetch(uv + texel);
  let nw = fetch(uv + vec2f(-texel.x, texel.y));
  let se = fetch(uv + vec2f(texel.x, -texel.y));
  let sw = fetch(uv - texel);

  // 3x3 tent weights: center*4, axial*2, diagonal*1, normalized by 16.
  let blur = (c * 4.0 + (n + s + e + w) * 2.0 + (ne + nw + se + sw)) * (1.0 / 16.0);

  // Luminance edge mask to cut halos in flat areas.
  let lc = dot(c.rgb, vec3f(0.299, 0.587, 0.114));
  let lb = dot(blur.rgb, vec3f(0.299, 0.587, 0.114));
  let edge = saturate(abs(lc - lb) * 4.0);

  let outColor = saturate(c + k * edge * (c - blur));
  if (p.present.x > 1.5) {
    return vec4f(outColor.rgb, 1.0);
  }
  if (p.present.x > 0.5) {
    let ign = fract(52.9829189 * fract(dot(in.position.xy, vec2f(0.06711056, 0.00583715))));
    let dither = (ign - 0.5) / 255.0;
    let srgb = linearToSrgb(outColor.rgb);
    return vec4f(saturate(srgb + vec3f(dither) * step(vec3f(1e-5), srgb)), 1.0);
  }
  return outColor;
}
`;

/** Engine `Sharpen`: AfterPostProcess, order 1. */
export class SharpenEffect implements PostEffect<Sharpen> {
  /** The component type. */
  readonly type = Sharpen;
  /** This frame's weighted scale. */
  private scale = 0;
  /** This frame's weighted sample size. */
  private size = 1;
  /** The scheduled pass, bound once so building a frame allocates no closures. */
  private readonly run = (frame: PostFrame) => this.render(frame);

  /** Read settings and schedule. */
  build(frame: PostFrame, group: readonly WeightedEffect<Sharpen>[]): void {
    this.scale = getWeighted(group, (e) => e.scale, 0);
    if (this.scale <= 0)
      return;

    this.size = getWeighted(group, (e) => e.texelSize, 0);
    frame.insert(RenderStage.AfterPostProcess, 1, "Sharpen", this.run);
  }

  /** Record this effect's passes. */
  private render(frame: PostFrame): void {
    const direct = frame.isLastInStage && frame.directOutput !== null && frame.directOutputFormat !== null;
    const format = direct ? frame.directOutputFormat! : frame.format;
    const presentMode = direct ? (format.endsWith("-srgb") ? 2 : 1) : 0;
    const u = frame.uniforms(32);
    u.f[u.base] = this.scale * 25;
    u.f[u.base + 1] = this.size;
    u.f[u.base + 2] = 1 / frame.width;
    u.f[u.base + 3] = 1 / frame.height;
    u.f[u.base + 4] = presentMode;
    if (direct) {
      const gpu = frame.gpu;
      const pipeline = gpu.renderPipeline(`sharpen-${format}`, { code: SHARPEN_WGSL, entry: "sharpen", bindings: BASE_BLIT_BINDINGS, format });
      SCRATCH_BLIT_RESOURCES[0] = frame.color;
      SCRATCH_BLIT_RESOURCES[1] = gpu.bilinearMirror;
      frame.presented = true;
      gpu.fullscreen(frame.encoder, "sharpen", pipeline, u.offset, SCRATCH_BLIT_RESOURCES, frame.directOutput!);
      return;
    }
    blitWithBackbuffer(frame, "sharpen", SHARPEN_WGSL, "sharpen", u.offset, NO_EXTRA_BINDINGS, NO_EXTRA_RESOURCES);
  }
}

/** ColorGrading.shader. Colour temperature is converted on the CPU ({@link temperatureToRgb}). */
const COLOR_GRADING_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct GradingCurve {
  // (time, value, in, out) per frame.
  frames: array<vec4f, 4>,
  // Reciprocal time deltas between successive frames.
  divisors: vec4f,
  // x: frame count.
  count: vec4f,
};

struct GradingParams {
  // x: BlendFactor, y: D_CGRAD_PASS, z: D_COLORSPACE, w: 0 = intermediate LDR, 1 = direct present sRGB+dither, 2 = direct present (-srgb).
  settings: vec4f,
  // rgb: TemperatureToRGB( ColorTempK ).
  temperature: vec4f,
  // R, G, B or H, S, V.
  curves: array<GradingCurve, 3>,
};

@group(0) @binding(0) var<uniform> p: GradingParams;
@group(0) @binding(1) var colorBuffer: texture_2d<f32>;
@group(0) @binding(2) var bilinearMirror: sampler;
@group(0) @binding(3) var lookupTexture: texture_2d<f32>;
@group(0) @binding(4) var lutSampler: sampler;

fn gradingLut(color: vec3f) -> vec3f {
  let dims = vec2f(textureDimensions(lookupTexture));
  let halfTexel = 1.0 / (2.0 * dims);

  let xOffset = halfTexel.x + color.r * 0.05859375;
  let yOffset = halfTexel.y + color.g * 0.9375;

  let b = saturate(color.b) * 15.0;
  let cell0 = floor(b);
  let cell1 = min(cell0 + 1.0, 15.0);
  let f = b - cell0;

  let c0 = textureSampleLevel(lookupTexture, lutSampler, vec2f(cell0 * 0.0625 + xOffset, yOffset), 0.0).rgb;
  let c1 = textureSampleLevel(lookupTexture, lutSampler, vec2f(cell1 * 0.0625 + xOffset, yOffset), 0.0).rgb;
  return mix(c0, c1, f);
}

// Must match Curve.cs maths (and evaluateGradingCurve in post-math.ts).
fn getYOnCurve(x: f32, index: u32) -> f32 {
  let curve = p.curves[index];
  let count = i32(curve.count.x);
  if (count == 0) {
    return 0.0;
  }

  let last = count - 1;
  if (curve.frames[0].x > x) {
    return curve.frames[0].y;
  }

  if (curve.frames[last].x <= x) {
    return curve.frames[last].y;
  }

  var y = 0.0;
  for (var i = 1; i <= last; i++) {
    if (curve.frames[i].x >= x) {
      let t = (x - curve.frames[i - 1].x) * curve.divisors[i - 1];
      let it = curve.frames[i].z * -1.0;
      let ot = curve.frames[i - 1].w;
      let dxdy = curve.frames[i].xy - curve.frames[i - 1].xy;
      y = curve.frames[i - 1].y + t * (t * (t * ((it + ot) * dxdy.x - 2.0 * dxdy.y) + (-it - 2.0 * ot) * dxdy.x + 3.0 * dxdy.y) + ot * dxdy.x);
      break;
    }
  }

  return y;
}

@fragment fn grade(in: ScreenOut) -> @location(0) vec4f {
  let originalColor = textureSampleLevel(colorBuffer, bilinearMirror, in.uv, 0.0);
  var color = originalColor.rgb;

  let method = i32(p.settings.y + 0.5);
  if (method == 1) {
    color = color * p.temperature.rgb;
  } else if (method == 2) {
    color = gradingLut(color);
  }

  let space = i32(p.settings.z + 0.5);
  if (space == 1) {
    color = vec3f(getYOnCurve(color.r, 0u), getYOnCurve(color.g, 1u), getYOnCurve(color.b, 2u));
  } else if (space == 2) {
    var hsv = rgb2hsv(color);
    hsv = vec3f(getYOnCurve(hsv.x, 0u), getYOnCurve(hsv.y, 1u), getYOnCurve(hsv.z, 2u));
    color = hsv2rgb(hsv);
  }

  color = mix(originalColor.rgb, color, p.settings.x);
  if (p.settings.w > 1.5) {
    return vec4f(saturate(color), 1.0);
  }
  if (p.settings.w > 0.5) {
    let c = saturate(color);
    let ign = fract(52.9829189 * fract(dot(in.position.xy, vec2f(0.06711056, 0.00583715))));
    let dither = (ign - 0.5) / 255.0;
    let srgb = linearToSrgb(c);
    return vec4f(saturate(srgb + vec3f(dither) * step(vec3f(1e-5), srgb)), 1.0);
  }
  return vec4f(color, originalColor.a);
}
`;

/** Engine `ColorGrading`: AfterPostProcess, order 4000. */
export class ColorGradingEffect implements PostEffect<ColorGrading> {
  /** The component type. */
  readonly type = ColorGrading;
  /** This frame's weighted blend factor. */
  private blendFactor = 0;
  /** This frame's weighted white balance multiplier. */
  private temperature: [number, number, number] = [1, 1, 1];
  /** The first effect's grading method. */
  private method = GradingType.None;
  /** The first effect's curve colour space. */
  private space = ColorGradingColorSpace.None;
  /** The first effect's lookup texture path. */
  private lut: string | null = null;
  /** The first effect's curves, packed for the shader. */
  private readonly curves = new Float32Array(GRADING_CURVE_FLOATS * 3);
  /** Cached colour temperature input so unchanged temperatures skip recomputing RGB. */
  private cachedTempK = Number.NaN;
  /** Cached curve sources and colour space so unchanged curves skip per-frame Curve.from() repacking. */
  private cachedCurveSpace: ColorGradingColorSpace | -1 = -1;
  private cachedCurve0: unknown = undefined;
  private cachedCurve1: unknown = undefined;
  private cachedCurve2: unknown = undefined;
  /** Reusable resource list for direct-to-swapchain grading. */
  private readonly scratchDirectResources: [PostResource, PostResource, PostResource, PostResource] = [
    null as unknown as PostResource,
    null as unknown as PostResource,
    null as unknown as PostResource,
    null as unknown as PostResource,
  ];
  /** Reusable extra resource list for intermediate grading. */
  private readonly scratchExtraResources: [PostResource, PostResource] = [
    null as unknown as PostResource,
    null as unknown as PostResource,
  ];
  /** The scheduled pass, bound once so building a frame allocates no closures. */
  private readonly run = (frame: PostFrame) => this.render(frame);

  /** Read settings and schedule. */
  build(frame: PostFrame, group: readonly WeightedEffect<ColorGrading>[]): void {
    const first = group[0].effect;
    if (first.gradingMethod === GradingType.None && first.colorSpace === ColorGradingColorSpace.None)
      return;

    this.blendFactor = getWeighted(group, (e) => e.blendFactor, 0);
    if (this.blendFactor <= 0)
      return;

    const tempK = getWeighted(group, (e) => e.colorTempK, 0);
    if (tempK !== this.cachedTempK) {
      this.cachedTempK = tempK;
      this.temperature = temperatureToRgb(tempK);
    }

    this.method = first.gradingMethod;
    this.space = first.colorSpace;
    this.lut = this.method === GradingType.LUT ? first.lookupTexture?.path ?? null : null;

    if (this.space !== ColorGradingColorSpace.None) {
      const c0 = this.space === ColorGradingColorSpace.RGB ? first.redCurve : first.hueCurve;
      const c1 = this.space === ColorGradingColorSpace.RGB ? first.greenCurve : first.saturationCurve;
      const c2 = this.space === ColorGradingColorSpace.RGB ? first.blueCurve : first.valueCurve;
      if (this.cachedCurveSpace !== this.space || this.cachedCurve0 !== c0 || this.cachedCurve1 !== c1 || this.cachedCurve2 !== c2) {
        this.cachedCurveSpace = this.space;
        this.cachedCurve0 = c0;
        this.cachedCurve1 = c1;
        this.cachedCurve2 = c2;
        packGradingCurve(Curve.from(c0), this.curves, 0);
        packGradingCurve(Curve.from(c1), this.curves, GRADING_CURVE_FLOATS);
        packGradingCurve(Curve.from(c2), this.curves, GRADING_CURVE_FLOATS * 2);
      }
    }

    frame.insert(RenderStage.AfterPostProcess, 4000, "ColorGrading", this.run);
  }

  /** Record this effect's passes. */
  private render(frame: PostFrame): void {
    const direct = frame.isLastInStage && frame.directOutput !== null && frame.directOutputFormat !== null;
    const format = direct ? frame.directOutputFormat! : frame.format;
    const presentMode = direct ? (format.endsWith("-srgb") ? 2 : 1) : 0;

    const u = frame.uniforms(32 + this.curves.byteLength);
    u.f[u.base] = this.blendFactor;
    u.f[u.base + 1] = this.method;
    u.f[u.base + 2] = this.space;
    u.f[u.base + 3] = presentMode;
    u.f[u.base + 4] = this.temperature[0];
    u.f[u.base + 5] = this.temperature[1];
    u.f[u.base + 6] = this.temperature[2];
    u.f.set(this.curves, u.base + 8);

    // the engine's LookupTexture defaults to white. LUT colours are data, so they are read without sRGB decoding.
    const lut = frame.textures.get(this.lut, "linear", "white").view;
    if (direct) {
      const gpu = frame.gpu;
      const pipeline = gpu.renderPipeline(`color-grading-${format}`, { code: COLOR_GRADING_WGSL, entry: "grade", bindings: COLOR_GRADING_BINDINGS, format });
      this.scratchDirectResources[0] = frame.color;
      this.scratchDirectResources[1] = gpu.bilinearMirror;
      this.scratchDirectResources[2] = lut;
      this.scratchDirectResources[3] = gpu.bilinearClamp;
      frame.presented = true;
      gpu.fullscreen(frame.encoder, "color-grading", pipeline, u.offset, this.scratchDirectResources, frame.directOutput!);
      return;
    }

    this.scratchExtraResources[0] = lut;
    this.scratchExtraResources[1] = frame.gpu.bilinearClamp;
    blitWithBackbuffer(frame, "color-grading", COLOR_GRADING_WGSL, "grade", u.offset, COLOR_GRADING_EXTRA_BINDINGS, this.scratchExtraResources);
  }
}

/** pp_vignette.shader: multiplied over the HDR colour. */
const VIGNETTE_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct VignetteParams {
  color: vec4f,
  // x: intensity, y: smoothness, z: roundness, w: render target aspect.
  settings: vec4f,
  // xy: centre.
  center: vec4f,
};

@group(0) @binding(0) var<uniform> p: VignetteParams;

fn computeVignetteAmount(uv: vec2f) -> f32 {
  var offset = abs(uv - p.center.xy);

  // Roundness / aspect correction.
  let aspect = vec2f(p.settings.w, 1.0);
  offset *= mix(vec2f(1.0), aspect, p.settings.z);

  // Scale radius by intensity.
  let dist = length(offset) * (0.5 + p.settings.x);

  // Smooth feathered falloff.
  return smoothstep(0.0, 1.0, pow(saturate(dist), mix(1.0, 6.0, 1.0 - p.settings.y)));
}

@fragment fn vignette(in: ScreenOut) -> @location(0) vec4f {
  let v = computeVignetteAmount(in.uv);
  return mix(vec4f(1.0), p.color, v * p.color.a);
}
`;

/** Destination times source colour; alpha untouched. */
const MULTIPLY: GPUBlendState = {
  color: { srcFactor: "zero", dstFactor: "src", operation: "add" },
  alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" },
};

/** Engine `Vignette`: BeforePostProcess, order 5000. */
export class VignetteEffect implements PostEffect<Vignette> {
  /** The component type. */
  readonly type = Vignette;
  /** This frame's weighted intensity. */
  private intensity = 0;
  /** This frame's weighted colour. */
  private color = Color.black;
  /** This frame's weighted smoothness. */
  private smoothness = 1;
  /** This frame's weighted roundness. */
  private roundness = 1;
  /** This frame's weighted centre. */
  private center = new Vector2(0.5, 0.5);
  /** The scheduled pass, bound once so building a frame allocates no closures. */
  private readonly run = (frame: PostFrame) => this.render(frame);

  /** Read settings and schedule. */
  build(frame: PostFrame, group: readonly WeightedEffect<Vignette>[]): void {
    this.intensity = getWeighted(group, (e) => e.intensity, 0);
    if (Math.abs(this.intensity) < 0.0001)
      return;

    this.color = getWeighted(group, (e) => e.color, Color.transparent);
    if (Math.abs(this.color.a) < 0.0001)
      return;

    this.smoothness = getWeighted(group, (e) => e.smoothness, 0, true);
    this.roundness = getWeighted(group, (e) => e.roundness, 0, true);
    this.center = getWeighted(group, (e) => e.center, Vector2.zero, true);
    frame.insert(RenderStage.BeforePostProcess, 5000, "Vignette", this.run);
  }

  /** Record this effect's passes. */
  private render(frame: PostFrame): void {
    const u = frame.uniforms(48);
    const f = u.f;
    const b = u.base;
    f[b] = this.color.r;
    f[b + 1] = this.color.g;
    f[b + 2] = this.color.b;
    f[b + 3] = this.color.a;
    f[b + 4] = this.intensity;
    f[b + 5] = this.smoothness;
    f[b + 6] = this.roundness;
    f[b + 7] = frame.width / frame.height;
    f[b + 8] = this.center.x;
    f[b + 9] = this.center.y;
    const pipeline = frame.gpu.renderPipeline("vignette", { code: VIGNETTE_WGSL, entry: "vignette", bindings: NO_EXTRA_BINDINGS, format: POST_HDR_FORMAT, blend: MULTIPLY });
    frame.gpu.fullscreen(frame.encoder, "vignette", pipeline, u.offset, NO_EXTRA_RESOURCES, frame.color, true);
  }
}

/** pp_chromaticaberration.shader. */
const CHROMATIC_ABERRATION_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct CaParams {
  // xyz: amount per channel, w: scale.
  settings: vec4f,
};

@group(0) @binding(0) var<uniform> p: CaParams;
@group(0) @binding(1) var colorBuffer: texture_2d<f32>;
@group(0) @binding(2) var bilinearMirror: sampler;

@fragment fn chromaticAberration(in: ScreenOut) -> @location(0) vec4f {
  let uv = in.uv;
  let offsetScale = (uv - 0.5) * p.settings.w * 10.0;
  let r = textureSampleLevel(colorBuffer, bilinearMirror, uv - offsetScale * p.settings.x, 0.0);
  let g = textureSampleLevel(colorBuffer, bilinearMirror, uv - offsetScale * p.settings.y, 0.0);
  let b = textureSampleLevel(colorBuffer, bilinearMirror, uv - offsetScale * p.settings.z, 0.0);
  return vec4f(r.r, g.g, b.b, (r.a + g.a + b.a) / 3.0);
}
`;

/** Engine `ChromaticAberration`: AfterPostProcess, order 1000. */
export class ChromaticAberrationEffect implements PostEffect<ChromaticAberration> {
  /** The component type. */
  readonly type = ChromaticAberration;
  /** This frame's weighted scale. */
  private scale = 0;
  /** This frame's weighted per-channel offset. */
  private offset = Vector3.zero;
  /** The scheduled pass, bound once so building a frame allocates no closures. */
  private readonly run = (frame: PostFrame) => this.render(frame);

  /** Read settings and schedule. */
  build(frame: PostFrame, group: readonly WeightedEffect<ChromaticAberration>[]): void {
    this.scale = getWeighted(group, (e) => e.scale, 0);
    this.offset = getWeighted(group, (e) => e.offset, Vector3.zero);
    if (this.scale <= 0 || (this.offset.x === 0 && this.offset.y === 0 && this.offset.z === 0))
      return;

    frame.insert(RenderStage.AfterPostProcess, 1000, "ChromaticAberration", this.run);
  }

  /** Record this effect's passes. */
  private render(frame: PostFrame): void {
    const u = frame.uniforms(16);
    const f = u.f;
    const b = u.base;
    f[b] = this.offset.x / 1000;
    f[b + 1] = this.offset.y / 1000;
    f[b + 2] = this.offset.z / 1000;
    f[b + 3] = this.scale;
    blitWithBackbuffer(frame, "chromatic-aberration", CHROMATIC_ABERRATION_WGSL, "chromaticAberration", u.offset, NO_EXTRA_BINDINGS, NO_EXTRA_RESOURCES);
  }
}

/**
 * pp_filmgrain.shader. engine samples a 256x256 blue noise texture (`textures/dev/blue_noise_256`); this port
 * substitutes interleaved gradient noise over the same 256 texel tiling, which has a similar blue-ish spectrum.
 */
const FILM_GRAIN_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct GrainParams {
  // x: intensity, y: response, z: time, w: unused.
  settings: vec4f,
  // xy: render target size.
  size: vec4f,
};

@group(0) @binding(0) var<uniform> p: GrainParams;
@group(0) @binding(1) var colorBuffer: texture_2d<f32>;
@group(0) @binding(2) var bilinearMirror: sampler;

// Stands in for one channel of a wrapped 256x256 blue noise texture.
fn noise(uv: vec2f, seed: f32) -> f32 {
  let texel = floor(fract(uv) * 256.0) + seed;
  return fract(52.9829189 * fract(dot(texel, vec2f(0.06711056, 0.00583715))));
}

fn filmGrain(colorIn: vec3f, sampledGrain: f32, intensityIn: f32, response: f32) -> vec3f {
  // Rescale by luminance and response.
  let lum = 1.0 - (getLuminance(colorIn) * 5.0);
  let intensity = intensityIn * saturate(mix(1.0, saturate(lum), response));

  let fullGrain = saturate((vec3f(sampledGrain) - 0.1) * 2.0) - 0.7;
  let color = mix(colorIn, vec3f(getLuminance(colorIn) * 0.1), intensity);
  return mix(color, fullGrain, intensity);
}

@fragment fn grain(in: ScreenOut) -> @location(0) vec4f {
  var color = textureSampleLevel(colorBuffer, bilinearMirror, in.uv, 0.0);
  let scale = p.size.xy / 128.0;
  let t = p.settings.z;
  let grainUv = in.uv * scale + vec2f(fract(t * 4.042), fract(t * 34.054));

  // Engine: b of one tap plus g of a second, scaled tap (the shader only keeps the blue channel).
  let g = (noise(grainUv, 0.0) + noise(-grainUv * 5.0, 17.0)) * 0.5;
  color = vec4f(filmGrain(color.rgb, g, p.settings.x, p.settings.y), color.a);
  return color;
}
`;

/** Engine `FilmGrain`: AfterPostProcess, order 200. */
export class FilmGrainEffect implements PostEffect<FilmGrain> {
  /** The component type. */
  readonly type = FilmGrain;
  /** This frame's weighted intensity. */
  private intensity = 0;
  /** This frame's weighted response. */
  private response = 1;
  /** The scheduled pass, bound once so building a frame allocates no closures. */
  private readonly run = (frame: PostFrame) => this.render(frame);

  /** Read settings and schedule. */
  build(frame: PostFrame, group: readonly WeightedEffect<FilmGrain>[]): void {
    this.intensity = getWeighted(group, (e) => e.intensity, 0);
    if (Math.abs(this.intensity) < 0.0001)
      return;

    this.response = getWeighted(group, (e) => e.response, 1);
    frame.insert(RenderStage.AfterPostProcess, 200, "FilmGrain", this.run);
  }

  /** Record this effect's passes. */
  private render(frame: PostFrame): void {
    const u = frame.uniforms(32);
    const f = u.f;
    const b = u.base;
    f[b] = this.intensity;
    f[b + 1] = this.response;
    f[b + 2] = frame.input.time;
    f[b + 3] = 0;
    f[b + 4] = frame.width;
    f[b + 5] = frame.height;
    blitWithBackbuffer(frame, "film-grain", FILM_GRAIN_WGSL, "grain", u.offset, NO_EXTRA_BINDINGS, NO_EXTRA_RESOURCES);
  }
}

/** pp_blur.shader: a trilinear fetch from the mipped backbuffer. */
const BLUR_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct BlurParams {
  // x: mip level.
  settings: vec4f,
};

@group(0) @binding(0) var<uniform> p: BlurParams;
@group(0) @binding(1) var colorBuffer: texture_2d<f32>;
@group(0) @binding(2) var trilinearMirror: sampler;

@fragment fn blur(in: ScreenOut) -> @location(0) vec4f {
  return textureSampleLevel(colorBuffer, trilinearMirror, in.uv, p.settings.x);
}
`;

/** Engine `Blur`: BeforePostProcess, order 4000, with backbuffer mips. */
export class BlurEffect implements PostEffect<Blur> {
  /** The component type. */
  readonly type = Blur;
  /** This frame's weighted sample size. */
  private size = 0;
  /** The scheduled pass, bound once so building a frame allocates no closures. */
  private readonly run = (frame: PostFrame) => this.render(frame);

  /** Read settings and schedule. */
  build(frame: PostFrame, group: readonly WeightedEffect<Blur>[]): void {
    this.size = getWeighted(group, (e) => e.size, 0);
    if (this.size <= 0)
      return;

    frame.insert(RenderStage.BeforePostProcess, 4000, "Blur", this.run);
  }

  /** Record this effect's passes. */
  private render(frame: PostFrame): void {
    const mipped = grabWithMips(frame, "blur", 16);
    const u = frame.uniforms(16);
    // FetchSceneColorBlur: size * 2 (MainPs) * Quality 4.
    u.f[u.base] = this.size * 2 * 4;
    const pipeline = frame.gpu.renderPipeline("blur", { code: BLUR_WGSL, entry: "blur", bindings: ["texture", "sampler"], format: POST_HDR_FORMAT });
    frame.gpu.fullscreen(frame.encoder, "blur", pipeline, u.offset, [frame.view(mipped), frame.gpu.trilinearMirror], frame.write());
  }
}

/** pp_pixelate.shader. */
const PIXELATE_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct PixelateParams {
  // x: scale, zw: render target size.
  settings: vec4f,
};

@group(0) @binding(0) var<uniform> p: PixelateParams;
@group(0) @binding(1) var colorBuffer: texture_2d<f32>;
@group(0) @binding(2) var trilinearClamp: sampler;

fn pixelateUv(uv: vec2f, scale01: f32) -> vec2f {
  // Map scale to pixel count across X: higher scale, fewer pixels.
  let gamma = 0.25;
  let minPixAcross = 8.0;
  let W = p.settings.z;
  let H = p.settings.w;
  let t = pow(saturate(scale01), gamma);
  let pixAcrossX = mix(W, minPixAcross, t);

  // Square pixels: integer Y count from aspect.
  let pixAcrossY = round(pixAcrossX * H / W);
  let count = vec2f(pixAcrossX, pixAcrossY);
  return (floor(uv * count) + 0.5) / count;
}

@fragment fn pixelate(in: ScreenOut) -> @location(0) vec4f {
  let scale = p.settings.x;
  let enabled = step(1e-5, scale);
  let uv = mix(in.uv, pixelateUv(in.uv, scale), enabled);
  return textureSampleLevel(colorBuffer, trilinearClamp, uv, scale);
}
`;

/** Engine `Pixelate`: AfterPostProcess, order 10000, with backbuffer mips. */
export class PixelateEffect implements PostEffect<Pixelate> {
  /** The component type. */
  readonly type = Pixelate;
  /** This frame's weighted scale. */
  private scale = 0;
  /** The scheduled pass, bound once so building a frame allocates no closures. */
  private readonly run = (frame: PostFrame) => this.render(frame);

  /** Read settings and schedule. */
  build(frame: PostFrame, group: readonly WeightedEffect<Pixelate>[]): void {
    this.scale = getWeighted(group, (e) => e.scale, 0);
    if (Math.abs(this.scale) < 0.0001)
      return;

    frame.insert(RenderStage.AfterPostProcess, 10000, "Pixelate", this.run);
  }

  /** Record this effect's passes. */
  private render(frame: PostFrame): void {
    // The shader samples at LOD = scale (at most 1), so two mips cover it.
    const mipped = grabWithMips(frame, "pixelate", 2);
    const u = frame.uniforms(16);
    const f = u.f;
    const b = u.base;
    f[b] = this.scale;
    f[b + 1] = 0;
    f[b + 2] = frame.width;
    f[b + 3] = frame.height;
    const pipeline = frame.gpu.renderPipeline("pixelate", { code: PIXELATE_WGSL, entry: "pixelate", bindings: BASE_BLIT_BINDINGS, format: POST_LDR_FORMAT });
    frame.gpu.fullscreen(frame.encoder, "pixelate", pipeline, u.offset, [frame.view(mipped), frame.gpu.trilinearClamp], frame.write());
  }
}

/** pp_color.shader. */
const COLOR_ADJUSTMENTS_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct ColorParams {
  // x: blend, y: hue rotate, z: brightness, w: contrast.
  settings: vec4f,
  // x: saturation.
  saturation: vec4f,
};

@group(0) @binding(0) var<uniform> p: ColorParams;
@group(0) @binding(1) var colorBuffer: texture_2d<f32>;
@group(0) @binding(2) var bilinearMirror: sampler;

@fragment fn adjust(in: ScreenOut) -> @location(0) vec4f {
  var color = textureSampleLevel(colorBuffer, bilinearMirror, in.uv, 0.0);
  let oc = color;

  color = vec4f((color.rgb - 0.5) * p.settings.w + 0.5, color.a);
  var hsv = rgb2hsv(color.rgb);
  hsv.x = (hsv.x + (p.settings.y / 360.0)) % 1.0;
  hsv.z *= p.settings.z;
  hsv.y *= p.saturation.x;
  color = vec4f(hsv2rgb(hsv), color.a);

  return mix(oc, color, p.settings.x);
}
`;

/** Engine `ColorAdjustments`: AfterPostProcess, order 3000. */
export class ColorAdjustmentsEffect implements PostEffect<ColorAdjustments> {
  /** The component type. */
  readonly type = ColorAdjustments;
  /** This frame's weighted blend, saturation, hue, brightness and contrast. */
  private blend = 0;
  private saturation = 1;
  private hue = 0;
  private brightness = 1;
  private contrast = 1;
  /** The scheduled pass, bound once so building a frame allocates no closures. */
  private readonly run = (frame: PostFrame) => this.render(frame);

  /** Read settings and schedule. */
  build(frame: PostFrame, group: readonly WeightedEffect<ColorAdjustments>[]): void {
    const blend = getWeighted(group, (e) => e.blend, 0);
    if (blend === 0)
      return;

    const saturation = getWeighted(group, (e) => e.saturation, 1);
    const hue = getWeighted(group, (e) => e.hueRotate, 0, true);
    const brightness = getWeighted(group, (e) => e.brightness, 1);
    const contrast = getWeighted(group, (e) => e.contrast, 1);

    // Neutral adjustments need no pass.
    if (saturation === 1 && hue === 0 && brightness === 1 && contrast === 1)
      return;

    this.blend = blend;
    this.saturation = saturation;
    this.hue = hue;
    this.brightness = brightness;
    this.contrast = contrast;
    frame.insert(RenderStage.AfterPostProcess, 3000, "ColorAdjustments", this.run);
  }

  /** Record this effect's passes. */
  private render(frame: PostFrame): void {
    const u = frame.uniforms(32);
    const f = u.f;
    const b = u.base;
    f[b] = this.blend;
    f[b + 1] = this.hue;
    f[b + 2] = this.brightness;
    f[b + 3] = this.contrast;
    f[b + 4] = this.saturation;
    blitWithBackbuffer(frame, "color-adjustments", COLOR_ADJUSTMENTS_WGSL, "adjust", u.offset, NO_EXTRA_BINDINGS, NO_EXTRA_RESOURCES);
  }
}

/** pp_blitoverlay.shader: the material's colour texture over the screen, alpha scaled by blend. */
const BLIT_OVERLAY_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct OverlayParams {
  // x: blend.
  settings: vec4f,
};

@group(0) @binding(0) var<uniform> p: OverlayParams;
@group(0) @binding(1) var overlay: texture_2d<f32>;
@group(0) @binding(2) var bilinearMirror: sampler;

@fragment fn overlayBlit(in: ScreenOut) -> @location(0) vec4f {
  var color = textureSampleLevel(overlay, bilinearMirror, in.uv, 0.0);
  color.a *= p.settings.x;
  return color;
}
`;

/** Blend states for the engine `common/blendmode.hlsl` D_BLENDMODE 0..3. */
const OVERLAY_BLENDS: Record<BlendMode, GPUBlendState> = {
  [BlendMode.Normal]: { color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" }, alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" } },
  [BlendMode.Multiply]: { color: { srcFactor: "dst", dstFactor: "zero" }, alpha: { srcFactor: "one", dstFactor: "zero" } },
  [BlendMode.Lighten]: { color: { srcFactor: "src-alpha", dstFactor: "one" }, alpha: { srcFactor: "one", dstFactor: "one" } },
  [BlendMode.PremultipliedAlpha]: { color: { srcFactor: "one", dstFactor: "one-minus-src-alpha" }, alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" } },
};

/** Engine `BlitOverlay`: AfterPostProcess at its own `Order`. One pass per component in the group's first slot. */
export class BlitOverlayEffect implements PostEffect<BlitOverlay> {
  /** The component type. */
  readonly type = BlitOverlay;
  /** This frame's weighted blend. */
  private blend = 0;
  /** The first effect's blend mode. */
  private mode = BlendMode.Normal;
  /** The first effect's overlay texture path. */
  private texture: string | null = null;
  /** The scheduled pass, bound once so building a frame allocates no closures. */
  private readonly run = (frame: PostFrame) => this.render(frame);

  /** Read settings and schedule. */
  build(frame: PostFrame, group: readonly WeightedEffect<BlitOverlay>[]): void {
    const first = group[0].effect;
    const material = first.material;
    if (!material?.isLoaded)
      return;

    this.blend = getWeighted(group, (e) => e.blend, 0);
    if (Math.abs(this.blend) < 0.0001)
      return;

    this.mode = first.blendMode;
    const value = material.textures.ColorTexture ?? material.textures.TextureColor ?? material.params.ColorTexture ?? material.params.g_tColor;
    this.texture = typeof value === "string" ? value : null;
    frame.insert(RenderStage.AfterPostProcess, first.order, `Overlay (${material.path})`, this.run);
  }

  /** Record this effect's passes. */
  private render(frame: PostFrame): void {
    const u = frame.uniforms(16);
    u.f[u.base] = this.blend;
    const mode = OVERLAY_BLENDS[this.mode] ? this.mode : BlendMode.Normal;
    const pipeline = frame.gpu.renderPipeline(`blit-overlay-${mode}`, { code: BLIT_OVERLAY_WGSL, entry: "overlayBlit", bindings: ["texture", "sampler"], format: POST_LDR_FORMAT, blend: OVERLAY_BLENDS[mode] });
    const texture = frame.textures.get(this.texture, "srgb", "white").view;
    frame.gpu.fullscreen(frame.encoder, "blit overlay", pipeline, u.offset, [texture, frame.gpu.bilinearMirror], frame.color, true);
  }
}

/** postprocess_standard_p1.shader with D_MOTION_BLUR: camera motion blur by reprojecting depth into last frame. */
const MOTION_BLUR_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct MotionParams {
  inverseViewProjection: mat4x4f,
  previousViewProjection: mat4x4f,
  // xyz: camera position minus last frame's, w: sample count.
  delta: vec4f,
};

@group(0) @binding(0) var<uniform> p: MotionParams;
@group(0) @binding(1) var colorBuffer: texture_2d<f32>;
@group(0) @binding(2) var bilinearMirror: sampler;
@group(0) @binding(3) var depthTexture: texture_depth_2d;

// Where this pixel's surface was on screen last frame (ReprojectFromLastFrameSs), as a UV.
fn previousUv(uv: vec2f, pixel: vec2u) -> vec2f {
  let depth = textureLoad(depthTexture, pixel, 0);
  let world = p.inverseViewProjection * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  let previous = p.previousViewProjection * vec4f(world.xyz + p.delta.xyz * world.w, world.w);
  if (previous.w <= 1e-6) {
    return uv;
  }

  let ndc = previous.xy / previous.w;
  return vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
}

@fragment fn motionBlur(in: ScreenOut) -> @location(0) vec4f {
  let previous = previousUv(in.uv, vec2u(in.position.xy));
  let samples = max(p.delta.w, 1.0);
  let invSamples = 1.0 / samples;

  var color = vec4f(0.0);
  var t = invSamples;
  for (var i = 0.0; i < samples; i += 1.0) {
    color += textureSampleLevel(colorBuffer, bilinearMirror, mix(in.uv, previous, t), 0.0);
    t += invSamples;
  }

  return color * invSamples;
}
`;

/** Engine `MotionBlur`: BeforePostProcess, order 50. Needs scene depth; skipped without it. */
export class MotionBlurEffect implements PostEffect<MotionBlur> {
  /** The component type. */
  readonly type = MotionBlur;

  /** Sample count (engine `r_motionblur_quality` 2 = 12). */
  samples = 12;

  /** The scheduled pass, bound once so building a frame allocates no closures. */
  private readonly run = (frame: PostFrame) => this.render(frame);

  /** Read settings and schedule. */
  build(frame: PostFrame, group: readonly WeightedEffect<MotionBlur>[]): void {
    // Engine passes the scale but the shader only switches on it.
    if (getWeighted(group, (e) => e.scale, 0) <= 0 || !frame.depth)
      return;

    frame.insert(RenderStage.BeforePostProcess, 50, "MotionBlur", this.run);
  }

  /** Record this effect's passes. */
  private render(frame: PostFrame): void {
    const view = frame.input.view;
    const u = frame.uniforms(144);
    u.f.set(view.inverseViewProjection, u.base);
    u.f.set(view.previousViewProjection, u.base + 16);
    const d = view.cameraDelta;
    u.f[u.base + 32] = d[0];
    u.f[u.base + 33] = d[1];
    u.f[u.base + 34] = d[2];
    u.f[u.base + 35] = this.samples;
    blitWithBackbuffer(frame, "motion-blur", MOTION_BLUR_WGSL, "motionBlur", u.offset, ["texture-depth"], [frame.depth!]);
  }
}

/** Asynchronously prewarm fused AfterPostProcess pipelines (Sharpen and ColorGrading into both LDR and swapchain). */
export function warmAfterPostPipelines(gpu: PostGpu, outputFormat: GPUTextureFormat): Promise<unknown> {
  const formats = outputFormat === POST_LDR_FORMAT ? [outputFormat] : [outputFormat, POST_LDR_FORMAT];
  const tasks: Array<Promise<unknown>> = [];
  for (const format of formats) {
    tasks.push(gpu.renderPipelineAsync(`sharpen-${format}`, { code: SHARPEN_WGSL, entry: "sharpen", bindings: BASE_BLIT_BINDINGS, format }));
    tasks.push(gpu.renderPipelineAsync(`color-grading-${format}`, { code: COLOR_GRADING_WGSL, entry: "grade", bindings: COLOR_GRADING_BINDINGS, format }));
  }
  return Promise.all(tasks);
}

/** Every simple effect, ready to register. */
export function createSimpleEffects(): PostEffect<BasePostProcess>[] {
  return [
    new SharpenEffect(),
    new ColorGradingEffect(),
    new VignetteEffect(),
    new ChromaticAberrationEffect(),
    new FilmGrainEffect(),
    new BlurEffect(),
    new PixelateEffect(),
    new ColorAdjustmentsEffect(),
    new BlitOverlayEffect(),
    new MotionBlurEffect(),
  ] as PostEffect<BasePostProcess>[];
}
