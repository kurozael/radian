import { DepthOfField } from "../../components/post-processing.ts";
import type { PostEffect } from "./effect.ts";
import { RenderStage, type PostFrame } from "./frame.ts";
import { POST_HDR_FORMAT } from "./gpu.ts";
import { getWeighted, type WeightedEffect } from "./post-stack.ts";
import { POST_PRELUDE_WGSL } from "./wgsl.ts";

/** Half-resolution pixels per side of a DoF tile. */
const TILE_SIZE = 16;

/** Engine `r_dof_quality` step scales: off, low, medium, high. */
const STEP_SCALES = [0, 3, 2, 1];

/**
 * Depth of field compute passes, ported from the engine `game/core/shaders/postprocess/postprocess_standard_dof_cs.shader`
 * (MIT). engine compacts the tiles that need blurring into lists and dispatches the blur indirectly; WebGPU has
 * indirect dispatch too, but here every tile is dispatched and tiles the classify pass rejected exit early, which
 * writes exactly the same texels.
 */
const DOF_CS_WGSL = /* wgsl */ `
struct DofParams {
  // x: Radius, y: StepScale, z: FocusPlane, w: FocusRange.
  settings: vec4f,
  // xy: half-res Dimensions, zw: InvDimensions.
  dimensions: vec4f,
  // x: EnableBack, y: EnableFront, z: IsFront, w: zNear.
  flags: vec4f,
};

@group(0) @binding(0) var<uniform> p: DofParams;

const HALF_MAX: f32 = 65504.0;
const PI: f32 = 3.14159265359;
const TILE: u32 = ${TILE_SIZE}u;

fn radius() -> f32 { return p.settings.x; }
fn stepScale() -> f32 { return p.settings.y; }
fn focusPlane() -> f32 { return p.settings.z; }
fn focusRange() -> f32 { return p.settings.w; }

// Max blur reach in half-res pixels.
fn maxBlurPixels() -> f32 { return radius() * stepScale(); }

// Tiles whose blur is under half a pixel aren't worth blurring.
fn cocThreshold() -> f32 { return 0.5 / max(maxBlurPixels(), 0.5); }

fn backCoc(depth: f32) -> f32 {
  let c = saturate((depth - focusPlane()) / max(focusRange(), 1e-2));
  return select(0.0, c, c > cocThreshold());
}

fn frontCoc(depth: f32) -> f32 {
  let c = saturate((focusPlane() - depth) / max(focusRange(), 1e-2));
  return select(0.0, c, c > cocThreshold());
}
`;

/** Pass 0: downsample + circle of confusion + per-tile max. */
const DOF_COC_WGSL = /* wgsl */ `
${DOF_CS_WGSL}

@group(0) @binding(1) var color: texture_2d<f32>;
@group(0) @binding(2) var depthTexture: texture_depth_2d;
@group(0) @binding(3) var outBack: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var outFront: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var outTile: texture_storage_2d<rgba16float, write>;

var<workgroup> tileMaxBack: atomic<u32>;
var<workgroup> tileMaxFront: atomic<u32>;

// Reverse-Z with an infinite far plane: depth = zNear / viewDepth.
fn depthLinear(pixel: vec2u) -> f32 {
  let d = textureLoad(depthTexture, pixel, 0);
  return select(HALF_MAX * 1000.0, p.flags.w / d, d > 0.0);
}

fn getColor(pixel: vec2u) -> vec3f {
  let c = textureLoad(color, pixel, 0).rgb;
  return select(min(c, vec3f(HALF_MAX)), vec3f(0.0), c != c);
}

@compute @workgroup_size(${TILE_SIZE}, ${TILE_SIZE})
fn coc(@builtin(global_invocation_id) dispatch: vec3u, @builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) index: u32) {
  if (index == 0u) {
    atomicStore(&tileMaxBack, 0u);
    atomicStore(&tileMaxFront, 0u);
  }

  workgroupBarrier();

  if (all(dispatch.xy < vec2u(p.dimensions.xy))) {
    let dim = textureDimensions(depthTexture);
    var colorAll = vec3f(0.0); var depthAll = 0.0; var samplesAll = 0.0;
    var colorBack = vec3f(0.0); var depthBack = 0.0; var samplesBack = 0.0;

    for (var x = 0u; x < 2u; x++) {
      for (var y = 0u; y < 2u; y++) {
        let pixel = min(dispatch.xy * 2u + vec2u(x, y), dim - 1u);
        let d = depthLinear(pixel);
        let c = getColor(pixel);
        colorAll += c; depthAll += d; samplesAll += 1.0;

        // The back layer only averages samples behind the focus plane so foreground colour doesn't bleed into it.
        if (d >= focusPlane()) {
          colorBack += c; depthBack += d; samplesBack += 1.0;
        }
      }
    }

    var back = 0.0;
    var front = 0.0;

    if (p.flags.x > 0.5 && samplesBack > 0.0) {
      depthBack /= samplesBack;
      back = backCoc(depthBack);
      textureStore(outBack, dispatch.xy, vec4f(min(colorBack / samplesBack, vec3f(HALF_MAX)), back));
    } else if (p.flags.x > 0.5) {
      // No samples behind the focus plane: a huge negative weight keeps the bilinear composite off this texel.
      textureStore(outBack, dispatch.xy, vec4f(min(colorAll / samplesAll, vec3f(HALF_MAX)), -HALF_MAX));
    }

    if (p.flags.y > 0.5) {
      depthAll /= samplesAll;
      front = frontCoc(depthAll);
      textureStore(outFront, dispatch.xy, vec4f(min(colorAll / samplesAll, vec3f(HALF_MAX)), front));
    }

    // Positive floats compare correctly as uints.
    atomicMax(&tileMaxBack, bitcast<u32>(back));
    atomicMax(&tileMaxFront, bitcast<u32>(front));
  }

  workgroupBarrier();

  if (index == 0u) {
    textureStore(outTile, group.xy, vec4f(bitcast<f32>(atomicLoad(&tileMaxBack)), bitcast<f32>(atomicLoad(&tileMaxFront)), 0.0, 0.0));
  }
}
`;

/** Pass 1: tile classification. xy = budget (what can reach the tile), zw = padded (what can reach that). */
const DOF_CLASSIFY_WGSL = /* wgsl */ `
${DOF_CS_WGSL}

@group(0) @binding(1) var tileMax: texture_2d<f32>;
@group(0) @binding(2) var outTile: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn classify(@builtin(global_invocation_id) id: vec3u) {
  let grid = vec2i(ceil(p.dimensions.xy / f32(TILE)));
  let tile = vec2i(id.xy);
  if (any(tile >= grid)) {
    return;
  }

  let maxBlur = maxBlurPixels();
  let reachTiles = i32(ceil((2.0 * maxBlur) / f32(TILE))) + 1;

  var budget = vec2f(0.0);
  var padded = vec2f(0.0);

  for (var y = -reachTiles; y <= reachTiles; y++) {
    for (var x = -reachTiles; x <= reachTiles; x++) {
      let neighbor = tile + vec2i(x, y);
      if (any(neighbor < vec2i(0)) || any(neighbor >= grid)) {
        continue;
      }

      let c = textureLoad(tileMax, neighbor, 0).rg;

      // Conservative tile centre distance minus the tile diagonal.
      let dist = max(0.0, length(vec2f(f32(x), f32(y))) - 1.5) * f32(TILE);
      let reach = vec2f(c.x * maxBlur, maxBlur);
      budget = max(budget, c * step(vec2f(dist), reach));
      padded = max(padded, c * step(vec2f(dist), 2.0 * reach));
    }
  }

  textureStore(outTile, vec2u(tile), vec4f(budget, padded));
}
`;

/** Passes 2 and 3: the two-stage hexagonal bokeh blur. */
const DOF_BLUR_WGSL = /* wgsl */ `
${DOF_CS_WGSL}

@group(0) @binding(1) var tiles: texture_2d<f32>;
@group(0) @binding(2) var sourceA: texture_2d<f32>;
@group(0) @binding(3) var sourceB: texture_2d<f32>;
@group(0) @binding(4) var bilinearClamp: sampler;
@group(0) @binding(5) var out0: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var out1: texture_storage_2d<rgba16float, write>;

fn isFront() -> bool { return p.flags.z > 0.5; }

fn blurTexture(tex: texture_2d<f32>, uvIn: vec2f, direction: vec2f, samplesIn: i32) -> vec4f {
  let center = textureSampleLevel(tex, bilinearClamp, uvIn, 0.0);
  var samples = samplesIn;
  var uv = uvIn;
  let r = radius();

  // The back layer can never gather more than the centre's own CoC.
  if (!isFront()) {
    samples = min(samples, i32(ceil(center.a * r)));
    // Offset the first sample a little to not self-intersect.
    uv += direction * stepScale() * 0.5;
  }

  var total = vec4f(0.0);
  var count = 0.0;
  for (var i = 0; i < samples; i++) {
    let sampleColor = textureSampleLevel(tex, bilinearClamp, uv + direction * f32(i) * stepScale(), 0.0);

    // No hard cutoff for the front blur; the back blur mustn't reach beyond its CoC.
    if (sampleColor.a * r < f32(i) && !isFront()) {
      continue;
    }

    total += sampleColor;
    count += 1.0;
  }

  if (count <= 0.0) {
    return center;
  }

  // Clamp the average, not the accumulator, to preserve HDR highlight energy.
  total /= count;
  return vec4f(min(total.xyz, vec3f(HALF_MAX)), total.w);
}

// The tile's pixel and per-tile sample budget; false for pixels off the edge or tiles classified out.
fn blurTarget(group: vec2u, thread: vec2u, pixel: ptr<function, vec2u>, samples: ptr<function, i32>) -> bool {
  let info = textureLoad(tiles, group, 0);
  let padded = select(info.z, info.w, isFront());
  if (padded <= cocThreshold()) {
    return false;
  }

  *pixel = group * TILE + thread;
  let coc = select(info.x, info.y, isFront());
  *samples = min(i32(radius()), i32(ceil(coc * radius())));
  return all(*pixel < vec2u(p.dimensions.xy));
}

@compute @workgroup_size(${TILE_SIZE}, ${TILE_SIZE})
fn diagonal(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) thread: vec3u) {
  var pixel: vec2u;
  var samples: i32;
  if (!blurTarget(group.xy, thread.xy, &pixel, &samples)) {
    return;
  }

  let inv = p.dimensions.zw;
  let uv = (vec2f(pixel) + 0.5) * inv;
  let vertical = blurTexture(sourceA, uv, inv * vec2f(0.0, 1.0), samples);
  var diagonal = blurTexture(sourceA, uv, inv * vec2f(cos(-PI / 6.0), sin(-PI / 6.0)), samples);

  // Store an average so adding two valid HDR colours cannot overflow the half-float target.
  diagonal = vec4f((diagonal.xyz + vertical.xyz) * 0.5, diagonal.w);
  textureStore(out0, pixel, vertical);
  textureStore(out1, pixel, diagonal);
}

@compute @workgroup_size(${TILE_SIZE}, ${TILE_SIZE})
fn hexagonal(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) thread: vec3u) {
  var pixel: vec2u;
  var samples: i32;
  if (!blurTarget(group.xy, thread.xy, &pixel, &samples)) {
    return;
  }

  let inv = p.dimensions.zw;
  let uv = (vec2f(pixel) + 0.5) * inv;
  var color = blurTexture(sourceA, uv, inv * vec2f(cos(-PI / 6.0), sin(-PI / 6.0)), samples);
  let diagonal = blurTexture(sourceB, uv, inv * vec2f(cos(-5.0 * PI / 6.0), sin(-5.0 * PI / 6.0)), samples);

  // Restore the two RGB contributions while retaining the original CoC alpha weighting.
  color = vec4f(color.xyz + diagonal.xyz * 2.0, color.w + diagonal.w);
  textureStore(out0, pixel, color / 3.0);
}
`;

/**
 * Composite, ported from `postprocess_standard_dof.shader`. engine draws the back layer at the focus plane's depth
 * with a GREATER_EQUAL test; the same test is done here by reading scene depth.
 */
const DOF_COMPOSITE_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct CompositeParams {
  // x: focus plane, y: zNear, z: back layer (1) or front (0), w: debug CoC.
  settings: vec4f,
};

@group(0) @binding(0) var<uniform> p: CompositeParams;
@group(0) @binding(1) var finalColor: texture_2d<f32>;
@group(0) @binding(2) var bilinearClamp: sampler;
@group(0) @binding(3) var depthTexture: texture_depth_2d;

fn remapClamped(v: f32, a: f32, b: f32, c: f32, d: f32) -> f32 {
  return c + (d - c) * saturate((v - a) / (b - a));
}

@fragment fn composite(in: ScreenOut) -> @location(0) vec4f {
  var color = textureSampleLevel(finalColor, bilinearClamp, in.uv, 0.0);
  let isBack = p.settings.z > 0.5;
  let debug = p.settings.w > 0.5;

  // Derivatives need uniform control flow, so take this before any discard or early-out.
  let width = fwidth(color.a);

  if (isBack && !debug) {
    let d = textureLoad(depthTexture, vec2u(in.position.xy), 0);
    let sceneDepth = select(1e30, p.settings.y / d, d > 0.0);
    if (sceneDepth < p.settings.x) {
      discard;
    }
  }

  if (debug) {
    // Grayscale CoC; the front layer only covers pixels with CoC so the back layer stays visible.
    return vec4f(vec3f(saturate(color.a)), select(1.0, 0.0, !isBack && color.a <= 0.0));
  }

  color.a += width;
  color.a = remapClamped(color.a, 0.0, 0.001, 0.0, 1.0);
  return color;
}
`;

const ALPHA_BLEND: GPUBlendState = {
  color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
  alpha: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
};

/**
 * Engine `DepthOfField` (MIT): half-resolution circle of confusion, tile classification, a two-pass hexagonal bokeh
 * blur per layer and an alpha-blended composite, in {@link RenderStage.AfterTransparent} at order 100. Needs scene
 * depth; skipped without it.
 */
export class DepthOfFieldEffect implements PostEffect<DepthOfField> {
  /** The component type. */
  readonly type = DepthOfField;

  /** Engine `r_dof_quality` (0 off, 1 low, 2 medium, 3 high). */
  quality = 3;

  /** This frame's weighted blur size. */
  private blurSize = 0;
  /** This frame's weighted focal distance. */
  private focalDistance = 200;
  /** This frame's weighted focus range. */
  private focusRange = 10000;
  /** This frame's weighted back blur toggle. */
  private back = true;
  /** This frame's weighted front blur toggle. */
  private front = false;
  /** This frame's weighted debug view toggle. */
  private debug = false;
  /** The scheduled pass, bound once so building a frame allocates no closures. */
  private readonly run = (frame: PostFrame) => this.render(frame);

  /** Read settings and schedule. */
  build(frame: PostFrame, group: readonly WeightedEffect<DepthOfField>[]): void {
    const first = group[0].effect;
    if (this.quality === 0 || (!first.backBlur && !first.frontBlur) || !frame.depth)
      return;

    this.blurSize = Math.min(100, Math.max(0, getWeighted(group, (e) => e.blurSize, 0)));
    if (this.blurSize <= 0)
      return;

    this.focalDistance = getWeighted(group, (e) => e.focalDistance, 200);
    this.focusRange = getWeighted(group, (e) => e.focusRange, 10000);
    this.back = first.backBlur;
    this.front = first.frontBlur;
    this.debug = first.debugView;
    frame.insert(RenderStage.AfterTransparent, 100, "Dof", this.run);
  }

  /** Record this effect's passes. */
  private render(frame: PostFrame): void {
    const gpu = frame.gpu;
    const encoder = frame.encoder;
    const stepScale = STEP_SCALES[Math.min(3, Math.max(0, this.quality))];
    const blurPixels = this.blurSize * frame.height / 1080;
    const radius = blurPixels < 0.5 ? 0 : Math.max(1, Math.trunc(blurPixels / stepScale));
    const width = Math.max(1, Math.ceil(frame.width / 2));
    const height = Math.max(1, Math.ceil(frame.height / 2));
    const tilesX = Math.ceil(width / TILE_SIZE);
    const tilesY = Math.ceil(height / TILE_SIZE);
    const storage = GPUTextureUsage.STORAGE_BINDING;
    const layer = (name: string) => frame.texture(name, { format: POST_HDR_FORMAT, width, height, usage: storage });
    const backTexture = layer("dof-back");
    const frontTexture = layer("dof-front");
    const vertical = layer("dof-vertical");
    const diagonal = layer("dof-diagonal");
    const tileMax = frame.texture("dof-tile-max", { format: POST_HDR_FORMAT, width: tilesX, height: tilesY, usage: storage });
    const tileDilated = frame.texture("dof-tile-dilated", { format: POST_HDR_FORMAT, width: tilesX, height: tilesY, usage: storage });

    const clear = (texture: GPUTexture) => encoder.beginRenderPass({ colorAttachments: [{ view: frame.view(texture), clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: "clear", storeOp: "store" }] }).end();
    clear(backTexture);
    clear(frontTexture);

    const params = (isFront: boolean) => {
      const u = frame.uniforms(48);
      u.f.set([radius, stepScale, Math.min(16000, Math.max(0, this.focalDistance)), this.focusRange], u.base);
      u.f.set([width, height, 1 / width, 1 / height], u.base + 4);
      u.f.set([this.back ? 1 : 0, this.front ? 1 : 0, isFront ? 1 : 0, frame.input.view.zNear], u.base + 8);
      return u.offset;
    };

    const storageOut = { storageTexture: POST_HDR_FORMAT } as const;
    const cocPipeline = gpu.computePipeline("dof-coc", { code: DOF_COC_WGSL, entry: "coc", bindings: ["texture", "texture-depth", storageOut, storageOut, storageOut] });
    gpu.dispatch(encoder, "dof coc", cocPipeline, params(false), [frame.color, frame.depth!, frame.view(backTexture), frame.view(frontTexture), frame.view(tileMax)], tilesX, tilesY);

    const classify = gpu.computePipeline("dof-classify", { code: DOF_CLASSIFY_WGSL, entry: "classify", bindings: ["texture", storageOut] });
    gpu.dispatch(encoder, "dof classify", classify, params(false), [frame.view(tileMax), frame.view(tileDilated)], Math.ceil(tilesX / 8), Math.ceil(tilesY / 8));

    const blurBindings = ["texture", "texture", "texture", "sampler", storageOut, storageOut] as const;
    const diagonalPipeline = gpu.computePipeline("dof-diagonal", { code: DOF_BLUR_WGSL, entry: "diagonal", bindings: blurBindings });
    const hexagonalPipeline = gpu.computePipeline("dof-hexagonal", { code: DOF_BLUR_WGSL, entry: "hexagonal", bindings: blurBindings });
    const composite = gpu.renderPipeline("dof-composite", { code: DOF_COMPOSITE_WGSL, entry: "composite", bindings: ["texture", "sampler", "texture-depth"], format: POST_HDR_FORMAT, blend: ALPHA_BLEND });

    // Back layer first so the front layer blends over it.
    for (const isFront of [false, true]) {
      if ((isFront && !this.front) || (!isFront && !this.back))
        continue;

      const target = isFront ? frontTexture : backTexture;
      clear(vertical);
      clear(diagonal);

      const offset = params(isFront);
      const tiles = frame.view(tileDilated);
      gpu.dispatch(encoder, "dof diagonal", diagonalPipeline, offset, [tiles, frame.view(target), frame.view(target), gpu.bilinearClamp, frame.view(vertical), frame.view(diagonal)], tilesX, tilesY);

      // The layer target is both source (unused binding) and destination of the hexagonal pass in the engine; here the
      // pass reads vertical and diagonal and writes the layer.
      gpu.dispatch(encoder, "dof hexagonal", hexagonalPipeline, offset, [tiles, frame.view(vertical), frame.view(diagonal), gpu.bilinearClamp, frame.view(target), frame.view(isFront ? backTexture : frontTexture)], tilesX, tilesY);

      const u = frame.uniforms(16);
      u.f.set([this.focalDistance, frame.input.view.zNear, isFront ? 0 : 1, this.debug ? 1 : 0], u.base);
      gpu.fullscreen(encoder, isFront ? "dof front" : "dof back", composite, u.offset, [frame.view(target), gpu.bilinearClamp, frame.depth!], frame.color, true);
    }
  }
}
