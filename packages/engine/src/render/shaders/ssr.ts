import { SCREEN_SPACE_VIEW_WGSL, screenSpaceAccessorsWgsl } from "./screen-space.ts";

/**
 * Indirect dispatches are laid out in rows of this many workgroups (WebGPU caps a dispatch dimension at 65535;
 * Engine dispatches the whole tile list along x).
 */
export const SSR_GROUPS_PER_ROW = 65535;

/** Byte offsets of the two indirect dispatch argument triples in the SSR dispatch buffer. */
export const SsrDispatchArgs = {
  intersect: 0,
  upscale: 12,
  /** Bytes. */
  size: 24,
} as const;

/**
 * the engine's cone-traced screen-space reflections in WGSL (engine, MIT): `game/core/shaders/screen_space_reflections_cs.shader`
 * (intersect and bilateral upscale), `screen_space_reflections_classify_cs.shader` (tile classification) and
 * `common/classes/ScreenSpaceTrace.hlsl` (the hierarchical depth trace). Entry points `classify`, `intersect` and
 * `upscale` share the module; each pipeline uses an `auto` layout so it only binds what it reads.
 *
 * The classified tile list is a storage buffer whose first word is the tile count, and the indirect dispatches are
 * rows of {@link SSR_GROUPS_PER_ROW} workgroups whose group index is checked against that count, instead of the engine's
 * single-row `R32_UINT` texture list. `encoded_normals.fxc` is not in upstream engine, so the guide packs its normal with
 * octahedral encoding.
 */
export function ssrWgsl(msaaNormals: boolean, subgroups = false): string {
  const classifyReduce = subgroups
    ? `  let anyGlossy = subgroupAny(glossy);
  let elected = subgroupElect();
  if (anyGlossy && elected) {
    atomicOr(&groupHasReflection, 1u);
  }`
    : `  if (glossy) {
    atomicOr(&groupHasReflection, 1u);
  }`;

  return /* wgsl */ `
${subgroups ? "enable subgroups;\n" : ""}${SCREEN_SPACE_VIEW_WGSL}

@group(0) @binding(0) var<uniform> view: ScreenSpaceView;
@group(0) @binding(1) var g_tDepthChain: texture_2d<f32>;
@group(0) @binding(2) var g_tNormalsGBuffer: ${msaaNormals ? "texture_multisampled_2d<f32>" : "texture_2d<f32>"};
@group(0) @binding(3) var g_sTrilinearClamp: sampler;
@group(0) @binding(4) var PreviousFrameColor: texture_2d<f32>;
@group(0) @binding(5) var OutRadiance: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var<storage, read_write> ClassifiedTilesRW: ClassifiedTileList;
@group(0) @binding(7) var<storage, read_write> DispatchArgsRW: IndirectDispatchArgs;
@group(0) @binding(8) var<storage, read> ClassifiedTiles: ClassifiedTileListRead;
@group(0) @binding(9) var OutGuide: texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var Radiance: texture_2d<f32>;
@group(0) @binding(11) var Guide: texture_2d<f32>;

struct ClassifiedTileList {
  count: atomic<u32>,
  tiles: array<u32>,
};

struct ClassifiedTileListRead {
  count: u32,
  tiles: array<u32>,
};

// Two indirect dispatches: intersect (one group per tile) and bilateral upscale (groupsPerTile per tile).
struct IndirectDispatchArgs {
  intersect: array<atomic<u32>, 3>,
  upscale: array<atomic<u32>, 3>,
};

const GROUPS_PER_ROW: u32 = ${SSR_GROUPS_PER_ROW}u;
const TILE_COORD_MASK: u32 = 0xFFFFu;
const TILE_COORD_SHIFT: u32 = 16u;

${screenSpaceAccessorsWgsl({ normals: true, msaaNormals })}

fn RoughnessCutoff() -> f32 {
  return view.ssr.x;
}

fn Scale() -> f32 {
  return view.ssr.y;
}

fn ScaleInv() -> f32 {
  return view.ssr.z;
}

fn Dimensions() -> vec2f {
  return view.viewport.xy;
}

// Octahedral unit normal encoding (stands in for encoded_normals.fxc EncodeNormal2D / DecodeNormal2D).
fn EncodeNormal2D(n: vec3f) -> vec2f {
  let p = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
  if (n.z >= 0.0) {
    return p;
  }
  return (1.0 - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
}

fn DecodeNormal2D(e: vec2f) -> vec3f {
  var n = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  let t = saturate(-n.z);
  n = vec3f(n.xy + select(vec2f(t), vec2f(-t), n.xy >= vec2f(0.0)), n.z);
  return normalize(n);
}

// ---- common/classes/ScreenSpaceTrace.hlsl ----

struct TraceResult {
  HitUv: vec2f,
  // Zero on a miss; fades at screen edges and the thickness limit.
  Confidence: f32,
};

fn ScreenSpace_CellExit(position: vec2f, direction: vec2f, cellSize: f32) -> f32 {
  let edge = (floor(position / cellSize) + select(vec2f(0.0), vec2f(1.0), direction > vec2f(0.0))) * cellSize;
  let distance = (edge - position) * sign(direction) / max(abs(direction), vec2f(1e-20));
  return min(select(distance.x, 1e30, direction.x == 0.0), select(distance.y, 1e30, direction.y == 0.0));
}

fn ScreenSpace_Trace(positionWs: vec3f, directionWs: vec3f, maxSteps: u32) -> TraceResult {
  var result = TraceResult(vec2f(0.0), 0.0);
  let size = textureDimensions(g_tDepthChain, 0);
  let levels = i32(textureNumLevels(g_tDepthChain));
  let screenSize = vec2f(size);

  let clip = Position4WsToPs(vec4f(positionWs, 1.0));
  if (clip.w <= 0.0 || clip.z <= 0.0 || clip.z >= clip.w) {
    return result;
  }

  let ndc = clip.xyz / clip.w;
  let clipDirection = Position4WsToPs(vec4f(directionWs, 0.0));
  // Project the direction analytically: projecting a second point can cross the camera plane.
  var direction = clipDirection.xyz - ndc * clipDirection.w;
  direction = vec3f(direction.xy * vec2f(0.5, -0.5) * screenSize, direction.z);
  let pixelSpeed = max(abs(direction.x), abs(direction.y));
  if (pixelSpeed < 1e-6 || !IsFinite3(direction)) {
    return result;
  }
  direction /= pixelSpeed;

  let origin = vec3f((ndc.xy * vec2f(0.5, -0.5) + 0.5) * screenSize, ndc.z);
  let limit = select((select(0.0, 1.0, direction.z > 0.0) - origin.z) / direction.z, 1e30, direction.z == 0.0);
  // Skip only the source pixel; the epsilon is in pixels, not a fraction of a coarse cell.
  var t = ScreenSpace_CellExit(origin.xy, direction.xy, 1.0) + 0.001;
  var mip = 0;

  for (var i = 0u; i < maxSteps; i++) {
    let pos = origin + direction * t;
    if (!all(pos.xy >= vec2f(0.0)) || !all(pos.xy < screenSize) || t >= limit) {
      return result;
    }

    let cellSize = f32(1u << u32(mip));
    let cell = vec2i(pos.xy / cellSize);
    // The 2x2 reduction drops odd trailing rows/columns. Trace those at a finer mip.
    if (any(cell >= vec2i(size >> vec2u(u32(mip))))) {
      mip--;
      continue;
    }

    let exit = t + ScreenSpace_CellExit(pos.xy, direction.xy, cellSize);
    let end = min(exit, limit);
    let surfaceZ = Depth_Normalize(textureLoad(g_tDepthChain, cell, mip).y);

    // Reverse Z: skip only when the entire segment is in front of the nearest depth.
    if (surfaceZ > 0.0 && min(pos.z, origin.z + direction.z * end) <= surfaceZ) {
      if (mip > 0) {
        mip--;
        continue;
      }

      let hitT = select((surfaceZ - origin.z) / direction.z, t, pos.z <= surfaceZ);
      let hit = origin + direction * hitT;
      let surfaceDepth = Depth_Linearize(surfaceZ);
      let behind = max(0.0, Depth_Linearize(hit.z) - surfaceDepth);
      // One depth layer with bounded thickness; hidden surfaces need geometry tracing.
      let thickness = clamp(surfaceDepth * 0.04, 6.0, 20.0);
      // Rasterized depth can overlap a ray leaving its own surface. Skip it and keep tracing.
      if (hitT < exit && hitT < limit && behind < thickness && dot(Normals_Sample(cell), directionWs) < 0.0) {
        result.HitUv = hit.xy / screenSize;
        let border = smoothstep(vec2f(0.0), vec2f(0.05), min(result.HitUv, 1.0 - result.HitUv));
        result.Confidence = (1.0 - behind / thickness) * border.x * border.y;
        return result;
      }
    }

    t = exit + 0.001;
    mip = min(mip + 1, levels - 1);
  }

  return result;
}

// ---- screen_space_reflections_classify_cs.shader ----

var<workgroup> groupHasReflection: atomic<u32>;

fn PackTileCoord(tileCoord: vec2u) -> u32 {
  return (tileCoord.x & TILE_COORD_MASK) | ((tileCoord.y & TILE_COORD_MASK) << TILE_COORD_SHIFT);
}

@compute @workgroup_size(8, 8, 1)
fn classify(@builtin(global_invocation_id) dispatchThreadId: vec3u, @builtin(local_invocation_id) groupThreadId: vec3u, @builtin(workgroup_id) groupId: vec3u) {
  let vDispatch = vec2i(dispatchThreadId.xy);
  if (groupThreadId.x == 0u && groupThreadId.y == 0u) {
    atomicStore(&groupHasReflection, 0u);
  }

  workgroupBarrier();

  let radianceSize = textureDimensions(OutRadiance);
  var glossy = false;
  if (all(vec2u(vDispatch) < radianceSize)) {
    // Clear both the trace mip and guide in classify, avoiding a separate full-screen render pass clear.
    textureStore(OutRadiance, vDispatch, vec4f(0.0));
    textureStore(OutGuide, vDispatch, vec4f(0.0));

    // Same representative full-res pixel as the intersect pass.
    // Early-out on sky pixels (depth <= 0.0001) BEFORE Roughness_Sample to avoid Motion_Get + 4x MSAA G-buffer loads.
    let scaleInv = i32(ScaleInv());
    let vPixel = min(vDispatch * scaleInv + scaleInv / 2, vec2i(Dimensions()) - 1);
    let depth = Depth_GetNormalized(vec2f(vPixel));
    if (depth > 0.0001) {
      let roughness = Roughness_Sample(vPixel);
      glossy = roughness < RoughnessCutoff();
    }
  }
${classifyReduce}

  workgroupBarrier();

  if (groupThreadId.x != 0u || groupThreadId.y != 0u || atomicLoad(&groupHasReflection) == 0u) {
    return;
  }

  let writeIndex = atomicAdd(&ClassifiedTilesRW.count, 1u);
  let tileCount = writeIndex + 1u;
  atomicMax(&DispatchArgsRW.intersect[0], min(tileCount, GROUPS_PER_ROW));
  atomicMax(&DispatchArgsRW.intersect[1], (tileCount + GROUPS_PER_ROW - 1u) / GROUPS_PER_ROW);

  // Bilateral upscale dispatches groupsPerTile groups per classified tile.
  let groupsPerAxis = max(1u, u32(round(ScaleInv())));
  let upscaleGroups = tileCount * groupsPerAxis * groupsPerAxis;
  atomicMax(&DispatchArgsRW.upscale[0], min(upscaleGroups, GROUPS_PER_ROW));
  atomicMax(&DispatchArgsRW.upscale[1], (upscaleGroups + GROUPS_PER_ROW - 1u) / GROUPS_PER_ROW);

  if (writeIndex >= arrayLength(&ClassifiedTilesRW.tiles)) {
    return;
  }
  ClassifiedTilesRW.tiles[writeIndex] = PackTileCoord(groupId.xy);
}

// ---- screen_space_reflections_cs.shader ----

// The full-res pixel a low-res texel stands for, shared by classify, intersect and upscale.
fn SurfacePixel(vLowRes: vec2i) -> vec2i {
  let scaleInv = i32(ScaleInv());
  return min(vLowRes * scaleInv + scaleInv / 2, vec2i(Dimensions()) - 1);
}

// Classified tile list -> pixel coordinate; ~0 past the list, which the bounds checks drop.
fn GetDispatchThreadId(groupId: vec3u, groupThreadId: vec3u, isUpscale: bool) -> vec2u {
  let linearGroup = groupId.y * GROUPS_PER_ROW + groupId.x;
  var groupsPerAxis = 1u;
  var tileListIndex = linearGroup;
  var subGroupCoord = vec2u(0u);
  if (isUpscale) {
    // Each classified tile spawns groupsPerTile full-res dispatch groups.
    groupsPerAxis = max(1u, u32(round(ScaleInv())));
    let groupsPerTile = groupsPerAxis * groupsPerAxis;
    tileListIndex = linearGroup / groupsPerTile;
    let subGroupIndex = linearGroup - tileListIndex * groupsPerTile;
    subGroupCoord = vec2u(subGroupIndex % groupsPerAxis, subGroupIndex / groupsPerAxis);
  }

  if (tileListIndex >= ClassifiedTiles.count || tileListIndex >= arrayLength(&ClassifiedTiles.tiles)) {
    return vec2u(0xFFFFFFFFu);
  }

  let packedTileCoord = ClassifiedTiles.tiles[tileListIndex];
  let tileCoord = vec2u(packedTileCoord & TILE_COORD_MASK, (packedTileCoord >> TILE_COORD_SHIFT) & TILE_COORD_MASK);
  return (tileCoord * groupsPerAxis + subGroupCoord) * 8u + groupThreadId.xy;
}

// Decode world normal from an already-loaded G-buffer texel, falling back to depth reconstruction when unwritten.
fn DecodeNormalFromGbuf(vPixel: vec2i, gbuf: vec4f) -> vec3f {
  if (gbuf.a < 0.5 || all(gbuf.xy == vec2f(0.0))) {
    return Normals_SampleFromDepth(vPixel);
  }
  return UnpackOctNormal(gbuf.xy);
}

// Reconstruct camera-relative world position from a pre-fetched normalized depth.
fn Depth_WorldPositionFromNormalized(screenPosition: vec2f, depth: f32) -> vec3f {
  var ray = vec3f(screenPosition * view.viewport.zw, depth);
  ray.y = 1.0 - ray.y;
  ray = vec3f(2.0 * ray.xy - 1.0, ray.z);
  let world = view.invViewProj * vec4f(ray, 1.0);
  return world.xyz / max(world.w, 1e-10);
}

// Intersect: one mirror trace, cone footprint at the hit picks the color mip.
fn Pass_Intersect(vPixel: vec2i, depth: f32, roughness: f32, normal: vec3f) -> vec4f {
  let dimensions = Dimensions();
  let positionWs = Depth_WorldPositionFromNormalized(vec2f(vPixel) + 0.5, depth);
  // Camera relative: the camera is at the origin.
  let rayWs = normalize(positionWs);

  let fade = 1.0 - smoothstep(RoughnessCutoff() * 0.8, RoughnessCutoff(), roughness);
  if (dot(normal, -rayWs) <= 0.01) {
    return vec4f(0.0);
  }

  let reflectionWs = reflect(rayWs, normal);
  let trace = ScreenSpace_Trace(positionWs, reflectionWs, 64u);
  if (trace.Confidence <= 0.0) {
    return vec4f(0.0);
  }

  let confidence = trace.Confidence * fade;
  // Reproject the surface under the hit pixel rather than the ray's own depth.
  let hitPixel = vec2i(trace.HitUv * dimensions);
  let hitLastFrameSs = Motion_Get(vec2f(hitPixel) + 0.5);
  let hitLastFrameUv = hitLastFrameSs.xy * view.viewport.zw;
  // Motion_Get returns z = 0 for near-camera surfaces that skip reprojection.
  if (!all(hitLastFrameUv >= vec2f(0.0)) || !all(hitLastFrameUv < vec2f(1.0)) || !(hitLastFrameSs.z >= 0.0 && hitLastFrameSs.z < 1.0)) {
    return vec4f(0.0);
  }

  // Lobe ~ roughness * hit distance, stretched by 1/NdotV along the plane of incidence; one isotropic mip tap at the
  // axes' geometric mean.
  let distPx = length(trace.HitUv * dimensions - (vec2f(vPixel) + 0.5));
  let mip = log2(max(roughness * roughness * distPx * inverseSqrt(dot(normal, -rayWs)), 1.0));

  // Overbright history is Inf in half float and turns NaN in the upscale and mips; keep it finite.
  var color = textureSampleLevel(PreviousFrameColor, g_sTrilinearClamp, hitLastFrameUv, mip);
  color = select(min(color, vec4f(65504.0)), vec4f(0.0), IsNan4(color));

  // Premultiplied so the upscale and mip chain don't blend black misses into hits.
  return vec4f(color.rgb * confidence, confidence);
}

const kDepthSharpness: f32 = 70.0;
const kRoughnessSharpness: f32 = 4.0;
const kNormalSharpness: f32 = 6.0;

// Bilateral upscale from the 2x2 nearest low-res texels.
fn Pass_BilateralUpscale(pixelCoordinate: vec2u) -> vec4f {
  // Early-out on sky before fetching G-buffer normals/motion.
  var centerDepth = Depth_GetNormalized(vec2f(pixelCoordinate));
  if (centerDepth <= 0.0) {
    return vec4f(0.0);
  }

  // Single Normals_Load per pixel supplies both roughness and normal.
  let pixelI = vec2i(pixelCoordinate);
  let gbuf = Normals_Load(pixelI, 0u);
  let centerRoughness = select(gbuf.z, 1.0, gbuf.a < 0.5);
  if (centerRoughness >= RoughnessCutoff()) {
    return vec4f(0.0);
  }
  centerDepth = Depth_Linearize(centerDepth);

  let centerNormal = normalize(DecodeNormalFromGbuf(pixelI, gbuf));

  // Match the representative pixel selected by SurfacePixel, including even downsample factors.
  let lowCoord = (vec2f(pixelCoordinate) - f32(i32(ScaleInv()) / 2)) * Scale();
  let baseCoord = vec2i(floor(lowCoord));
  let fractional = lowCoord - vec2f(baseCoord);

  var accum = vec4f(0.0);
  var accumWeight = 0.0;
  let ssrMax = vec2i(textureDimensions(Radiance, 0)) - 1;

  for (var dy = 0; dy <= 1; dy++) {
    let sampleY = clamp(baseCoord.y + dy, 0, ssrMax.y);
    for (var dx = 0; dx <= 1; dx++) {
      let sampleX = clamp(baseCoord.x + dx, 0, ssrMax.x);

      let bilinear = mix(1.0 - fractional, fractional, vec2f(f32(dx), f32(dy)));
      let spatialWeight = bilinear.x * bilinear.y;

      let lowRadiance = textureLoad(Radiance, vec2i(sampleX, sampleY), 0);
      let guide = textureLoad(Guide, vec2i(sampleX, sampleY), 0);
      if (guide.x <= 0.0) {
        continue;
      }

      let depthWeight = exp(-abs(centerDepth - guide.x) / max(centerDepth, 1e-4) * kDepthSharpness);
      let roughWeight = exp(-abs(centerRoughness - guide.y) * kRoughnessSharpness);
      let normalWeight = pow(saturate(dot(centerNormal, DecodeNormal2D(guide.zw))), kNormalSharpness);

      let weight = spatialWeight * depthWeight * roughWeight * normalWeight;
      accum += lowRadiance * weight;
      accumWeight += weight;
    }
  }

  return select(vec4f(0.0), accum / accumWeight, accumWeight > 1e-6);
}

@compute @workgroup_size(8, 8, 1)
fn intersect(@builtin(local_invocation_id) groupThreadId: vec3u, @builtin(workgroup_id) groupId: vec3u) {
  let vDispatch = GetDispatchThreadId(groupId, groupThreadId, false);
  if (any(vDispatch >= textureDimensions(OutRadiance))) {
    return;
  }

  let pixel = SurfacePixel(vec2i(vDispatch));
  let dimensions = Dimensions();
  if (any(pixel < vec2i(0)) || any(pixel >= vec2i(dimensions))) {
    textureStore(OutGuide, vDispatch, vec4f(0.0));
    textureStore(OutRadiance, vDispatch, vec4f(0.0));
    return;
  }

  let depth = Depth_GetNormalized(vec2f(pixel));
  if (depth <= 0.0) {
    textureStore(OutGuide, vDispatch, vec4f(0.0));
    textureStore(OutRadiance, vDispatch, vec4f(0.0));
    return;
  }

  // Single Normals_Load per pixel shared between OutGuide and Pass_Intersect.
  let gbuf = Normals_Load(pixel, 0u);
  let roughness = select(gbuf.z, 1.0, gbuf.a < 0.5);
  if (roughness >= RoughnessCutoff()) {
    textureStore(OutGuide, vDispatch, vec4f(0.0));
    textureStore(OutRadiance, vDispatch, vec4f(0.0));
    return;
  }

  let normal = normalize(DecodeNormalFromGbuf(pixel, gbuf));
  textureStore(OutGuide, vDispatch, vec4f(Depth_Linearize(depth), roughness, EncodeNormal2D(normal)));
  textureStore(OutRadiance, vDispatch, Pass_Intersect(pixel, depth, roughness, normal));
}

@compute @workgroup_size(8, 8, 1)
fn upscale(@builtin(local_invocation_id) groupThreadId: vec3u, @builtin(workgroup_id) groupId: vec3u) {
  let vDispatch = GetDispatchThreadId(groupId, groupThreadId, true);
  if (any(vDispatch >= textureDimensions(OutRadiance)) || any(vDispatch >= vec2u(Dimensions()))) {
    return;
  }

  textureStore(OutRadiance, vDispatch, Pass_BilateralUpscale(vDispatch));
}
`;
}

/**
 * GGX-like mip generation (engine `downsample_cs.shader`, `D_DOWNSAMPLE_METHOD` GGX): each 8x8 group writes a 16x16
 * tile of the next mip, averaging the source's 2x2 texels with one bilinear tap and blurring them with a long-tailed
 * 9-tap separable kernel, in sRGB gamma like the engine.
 */
export function ggxDownsampleWgsl(subgroups = false): string {
  const tileActiveMark = subgroups
    ? `  let anyNonZero = subgroupAny(hasNonZero);
  let elected = subgroupElect();
  if (anyNonZero && elected) {
    atomicOr(&TileActiveAtomic, 1u);
  }`
    : `  if (hasNonZero) {
    atomicOr(&TileActiveAtomic, 1u);
  }`;

  return /* wgsl */ `
${subgroups ? "enable subgroups;\n" : ""}@group(0) @binding(0) var MipLevel0: texture_2d<f32>;
@group(0) @binding(1) var MipLevel1: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var BilinearClamp: sampler;

// GGX-like long-tailed kernel, 1 / ( 1 + ( x / 1.5 )^2 )^2 normalised.
const GgxWeights = array<f32, 5>(0.430, 0.206, 0.0555, 0.0172, 0.0065);

var<workgroup> GgxTile: array<vec2u, 576>;
var<workgroup> GgxRows: array<vec2u, 384>;
var<workgroup> TileActiveAtomic: atomic<u32>;
var<workgroup> TileActive: u32;

// Fast gamma-2.0 perceptual compression avoids 6 pow() calls per texel during GGX mip filtering.
fn LoadColorSRGB(pixelCoord: vec2i, invTextureSize: vec2f) -> vec4f {
  let color = max(textureSampleLevel(MipLevel0, BilinearClamp, (vec2f(pixelCoord) + 0.5) * invTextureSize, 0.0), vec4f(0.0));
  return vec4f(sqrt(color.rgb), color.a);
}

fn StoreColor(pixelCoord: vec2u, colorIn: vec4f) {
  if (any(pixelCoord >= textureDimensions(MipLevel1))) {
    return;
  }
  let g = max(colorIn.rgb, vec3f(0.0));
  // Clamp to float16 to avoid NaN.
  let color = vec4f(min(g * g, vec3f(65504.0)), colorIn.a);
  textureStore(MipLevel1, pixelCoord, color);
}

fn PackHalf4(v: vec4f) -> vec2u {
  return vec2u(pack2x16float(v.rg), pack2x16float(v.ba));
}

fn UnpackHalf4(p: vec2u) -> vec4f {
  return vec4f(unpack2x16float(p.x), unpack2x16float(p.y));
}

fn BlurPixels(a: vec4f, b: vec4f, c: vec4f, d: vec4f, e: vec4f, f: vec4f, g: vec4f, h: vec4f, i: vec4f) -> vec4f {
  return GgxWeights[0] * e + GgxWeights[1] * (d + f) + GgxWeights[2] * (c + g) + GgxWeights[3] * (b + h) + GgxWeights[4] * (a + i);
}

@compute @workgroup_size(8, 8, 1)
fn ggx(@builtin(workgroup_id) groupId: vec3u, @builtin(local_invocation_id) thread: vec3u) {
  if (thread.x == 0u && thread.y == 0u) {
    atomicStore(&TileActiveAtomic, 0u);
  }
  workgroupBarrier();

  let dstDims = textureDimensions(MipLevel1);
  let invTextureSize = 1.0 / vec2f(dstDims);
  let tileOrigin = vec2i(groupId.xy * 16u) - 4;
  var hasNonZero = false;

  for (var y = 0u; y < 3u; y++) {
    for (var x = 0u; x < 3u; x++) {
      let t = thread.xy * 3u + vec2u(x, y);
      let c = LoadColorSRGB(tileOrigin + vec2i(t), invTextureSize);
      hasNonZero = hasNonZero || any(c != vec4f(0.0));
      GgxTile[t.y * 24u + t.x] = PackHalf4(c);
    }
  }
${tileActiveMark}
  workgroupBarrier();
  if (thread.x == 0u && thread.y == 0u) {
    TileActive = atomicLoad(&TileActiveAtomic);
  }

  // Empty tiles (e.g. 85-95% of SSR_Reflection in space) skip both 9-tap blur passes and the second barrier.
  // workgroupUniformLoad synchronizes the workgroup and proves uniform control flow for the subsequent barrier.
  if (workgroupUniformLoad(&TileActive) == 0u) {
    let base = groupId.xy * 16u + thread.xy * 2u;
    let p00 = base;
    let p10 = base + vec2u(1u, 0u);
    let p01 = base + vec2u(0u, 1u);
    let p11 = base + vec2u(1u, 1u);
    if (all(p00 < dstDims)) { textureStore(MipLevel1, p00, vec4f(0.0)); }
    if (all(p10 < dstDims)) { textureStore(MipLevel1, p10, vec4f(0.0)); }
    if (all(p01 < dstDims)) { textureStore(MipLevel1, p01, vec4f(0.0)); }
    if (all(p11 < dstDims)) { textureStore(MipLevel1, p11, vec4f(0.0)); }
    return;
  }

  for (var r = 0u; r < 3u; r++) {
    let row = thread.y * 3u + r;
    let col = thread.x * 2u;
    var s: array<vec4f, 10>;
    for (var i = 0u; i < 10u; i++) {
      s[i] = UnpackHalf4(GgxTile[row * 24u + col + i]);
    }
    GgxRows[row * 16u + col] = PackHalf4(BlurPixels(s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7], s[8]));
    GgxRows[row * 16u + col + 1u] = PackHalf4(BlurPixels(s[1], s[2], s[3], s[4], s[5], s[6], s[7], s[8], s[9]));
  }

  workgroupBarrier();

  for (var c = 0u; c < 2u; c++) {
    let col = thread.x * 2u + c;
    var s: array<vec4f, 10>;
    for (var i = 0u; i < 10u; i++) {
      s[i] = UnpackHalf4(GgxRows[(thread.y * 2u + i) * 16u + col]);
    }
    let outPixel = groupId.xy * 16u + vec2u(col, thread.y * 2u);
    StoreColor(outPixel, BlurPixels(s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7], s[8]));
    StoreColor(outPixel + vec2u(0u, 1u), BlurPixels(s[1], s[2], s[3], s[4], s[5], s[6], s[7], s[8], s[9]));
  }
}
`;
}

export const GGX_DOWNSAMPLE_WGSL = ggxDownsampleWgsl(false);

/**
 * The depth chain (engine `depthresolve_cs.shader` Sample0 and `downsample_spd.shader` MinMax): the depth's first
 * sample resolved into the first mip as (depth, depth), then each mip the min (r) and max (g) of the 2x2 texels below
 * it. With reverse-Z, g is the nearest surface.
 */
export function depthChainWgsl(msaa: boolean): string {
  return /* wgsl */ `
@group(0) @binding(0) var SourceDepth: ${msaa ? "texture_depth_multisampled_2d" : "texture_depth_2d"};
@group(0) @binding(1) var DestDepth: texture_storage_2d<rg32float, write>;

// Four texels a thread 8 apart, so each load and store covers a whole 8x8 block.
@compute @workgroup_size(8, 8, 1)
fn resolve(@builtin(workgroup_id) groupId: vec3u, @builtin(local_invocation_id) groupThreadId: vec3u) {
  let size = textureDimensions(DestDepth);
  for (var i = 0u; i < 4u; i++) {
    let texel = groupId.xy * 16u + groupThreadId.xy + vec2u(i & 1u, i >> 1u) * 8u;
    if (all(texel < size)) {
      let depth = textureLoad(SourceDepth, texel, 0);
      textureStore(DestDepth, texel, vec4f(depth, depth, 0.0, 1.0));
    }
  }
}
`;
}

/**
 * Half-resolution depth resolve directly into mip 1 (skipping full-resolution mip 0, mips 2..3, and LDS barriers).
 * Used when half-resolution contact shadows are active without SSR, cutting depth-chain memory writes by over 5x.
 */
export function depthChainResolveHalfWgsl(msaa: boolean): string {
  return /* wgsl */ `
@group(0) @binding(0) var SourceDepth: ${msaa ? "texture_depth_multisampled_2d" : "texture_depth_2d"};
@group(0) @binding(1) var DestMip1: texture_storage_2d<rg32float, write>;

fn loadSrc(p: vec2u, maxCoord: vec2u) -> f32 {
  return max(textureLoad(SourceDepth, min(p, maxCoord), 0), 0.0);
}

@compute @workgroup_size(8, 8, 1)
fn resolveHalf(@builtin(global_invocation_id) gid: vec3u) {
  let dstSize = textureDimensions(DestMip1);
  let p1 = gid.xy;
  if (any(p1 >= dstSize)) {
    return;
  }

  let maxSrc = textureDimensions(SourceDepth) - vec2u(1u);
  let base = p1 * 2u;
  let d00 = loadSrc(base, maxSrc);
  let d10 = loadSrc(base + vec2u(1u, 0u), maxSrc);
  let d01 = loadSrc(base + vec2u(0u, 1u), maxSrc);
  let d11 = loadSrc(base + vec2u(1u, 1u), maxSrc);
  let mn = min(min(d00, d10), min(d01, d11));
  let mx = max(max(d00, d10), max(d01, d11));
  textureStore(DestMip1, p1, vec4f(mn, mx, 0.0, 1.0));
}
`;
}

/**
 * Single-pass depth resolve plus 3 hierarchical min/max reductions (mips 0..3 in one dispatch, 4 storage textures
 * staying within WebGPU's baseline limit). Each 8x8 workgroup covers a 16x16 mip-0 block.
 */
export function depthChainResolve4Wgsl(msaa: boolean): string {
  return /* wgsl */ `
@group(0) @binding(0) var SourceDepth: ${msaa ? "texture_depth_multisampled_2d" : "texture_depth_2d"};
@group(0) @binding(1) var DestMip0: texture_storage_2d<rg32float, write>;
@group(0) @binding(2) var DestMip1: texture_storage_2d<rg32float, write>;
@group(0) @binding(3) var DestMip2: texture_storage_2d<rg32float, write>;
@group(0) @binding(4) var DestMip3: texture_storage_2d<rg32float, write>;

var<workgroup> ldsMin1: array<f32, 64>;
var<workgroup> ldsMax1: array<f32, 64>;
var<workgroup> ldsMin2: array<f32, 16>;
var<workgroup> ldsMax2: array<f32, 16>;

fn loadSrc(p: vec2u, maxCoord: vec2u) -> f32 {
  return max(textureLoad(SourceDepth, min(p, maxCoord), 0), 0.0);
}

@compute @workgroup_size(8, 8, 1)
fn resolve4(@builtin(workgroup_id) groupId: vec3u, @builtin(local_invocation_id) tid: vec3u) {
  let size0 = textureDimensions(DestMip0);
  let max0 = size0 - vec2u(1u);
  let base = groupId.xy * 16u + tid.xy * 2u;

  let p00 = base;
  let p10 = base + vec2u(1u, 0u);
  let p01 = base + vec2u(0u, 1u);
  let p11 = base + vec2u(1u, 1u);

  let d00 = loadSrc(p00, max0);
  let d10 = loadSrc(p10, max0);
  let d01 = loadSrc(p01, max0);
  let d11 = loadSrc(p11, max0);

  if (all(p00 < size0)) { textureStore(DestMip0, p00, vec4f(d00, d00, 0.0, 1.0)); }
  if (all(p10 < size0)) { textureStore(DestMip0, p10, vec4f(d10, d10, 0.0, 1.0)); }
  if (all(p01 < size0)) { textureStore(DestMip0, p01, vec4f(d01, d01, 0.0, 1.0)); }
  if (all(p11 < size0)) { textureStore(DestMip0, p11, vec4f(d11, d11, 0.0, 1.0)); }

  let mn1 = min(min(d00, d10), min(d01, d11));
  let mx1 = max(max(d00, d10), max(d01, d11));
  let p1 = groupId.xy * 8u + tid.xy;
  if (all(p1 < textureDimensions(DestMip1))) {
    textureStore(DestMip1, p1, vec4f(mn1, mx1, 0.0, 1.0));
  }

  let idx1 = tid.y * 8u + tid.x;
  ldsMin1[idx1] = mn1;
  ldsMax1[idx1] = mx1;
  workgroupBarrier();

  if (tid.x < 4u && tid.y < 4u) {
    let bx = tid.x * 2u;
    let by = tid.y * 2u;
    let i00 = by * 8u + bx;
    let i10 = i00 + 1u;
    let i01 = i00 + 8u;
    let i11 = i01 + 1u;
    let mn2 = min(min(ldsMin1[i00], ldsMin1[i10]), min(ldsMin1[i01], ldsMin1[i11]));
    let mx2 = max(max(ldsMax1[i00], ldsMax1[i10]), max(ldsMax1[i01], ldsMax1[i11]));
    let p2 = groupId.xy * 4u + tid.xy;
    if (all(p2 < textureDimensions(DestMip2))) {
      textureStore(DestMip2, p2, vec4f(mn2, mx2, 0.0, 1.0));
    }
    let idx2 = tid.y * 4u + tid.x;
    ldsMin2[idx2] = mn2;
    ldsMax2[idx2] = mx2;
  }
  workgroupBarrier();

  if (tid.x < 2u && tid.y < 2u) {
    let bx = tid.x * 2u;
    let by = tid.y * 2u;
    let i00 = by * 4u + bx;
    let i10 = i00 + 1u;
    let i01 = i00 + 4u;
    let i11 = i01 + 1u;
    let mn3 = min(min(ldsMin2[i00], ldsMin2[i10]), min(ldsMin2[i01], ldsMin2[i11]));
    let mx3 = max(max(ldsMax2[i00], ldsMax2[i10]), max(ldsMax2[i01], ldsMax2[i11]));
    let p3 = groupId.xy * 2u + tid.xy;
    if (all(p3 < textureDimensions(DestMip3))) {
      textureStore(DestMip3, p3, vec4f(mn3, mx3, 0.0, 1.0));
    }
  }
}
`;
}

/**
 * Single-pass multi-mip min/max depth chain downsampler producing `outputs` (1..4) mips per dispatch using workgroup
 * shared memory, cutting sequential compute barriers by up to 4x.
 */
export function depthChainDownsampleMultiWgsl(outputs: 1 | 2 | 3 | 4): string {
  const bindings = Array.from({ length: outputs }, (_, i) => `@group(0) @binding(${i + 1}) var Dst${i}: texture_storage_2d<rg32float, write>;`).join("\n");
  const ldsDecls = [
    outputs >= 2 ? "var<workgroup> ldsMin0: array<f32, 64>;\nvar<workgroup> ldsMax0: array<f32, 64>;" : "",
    outputs >= 3 ? "var<workgroup> ldsMin1: array<f32, 16>;\nvar<workgroup> ldsMax1: array<f32, 16>;" : "",
    outputs >= 4 ? "var<workgroup> ldsMin2: array<f32, 4>;\nvar<workgroup> ldsMax2: array<f32, 4>;" : "",
  ].filter(Boolean).join("\n");

  const stage1 = outputs >= 2
    ? `
  let idx0 = tid.y * 8u + tid.x;
  ldsMin0[idx0] = mn0;
  ldsMax0[idx0] = mx0;
  workgroupBarrier();

  if (tid.x < 4u && tid.y < 4u) {
    let i00 = (tid.y * 2u) * 8u + tid.x * 2u;
    let mn1 = min(min(ldsMin0[i00], ldsMin0[i00 + 1u]), min(ldsMin0[i00 + 8u], ldsMin0[i00 + 9u]));
    let mx1 = max(max(ldsMax0[i00], ldsMax0[i00 + 1u]), max(ldsMax0[i00 + 8u], ldsMax0[i00 + 9u]));
    let p1 = groupId.xy * 4u + tid.xy;
    if (all(p1 < textureDimensions(Dst1))) {
      textureStore(Dst1, p1, vec4f(mn1, mx1, 0.0, 1.0));
    }${outputs >= 3 ? "\n    let idx1 = tid.y * 4u + tid.x;\n    ldsMin1[idx1] = mn1;\n    ldsMax1[idx1] = mx1;" : ""}
  }`
    : "";

  const stage2 = outputs >= 3
    ? `
  workgroupBarrier();

  if (tid.x < 2u && tid.y < 2u) {
    let i00 = (tid.y * 2u) * 4u + tid.x * 2u;
    let mn2 = min(min(ldsMin1[i00], ldsMin1[i00 + 1u]), min(ldsMin1[i00 + 4u], ldsMin1[i00 + 5u]));
    let mx2 = max(max(ldsMax1[i00], ldsMax1[i00 + 1u]), max(ldsMax1[i00 + 4u], ldsMax1[i00 + 5u]));
    let p2 = groupId.xy * 2u + tid.xy;
    if (all(p2 < textureDimensions(Dst2))) {
      textureStore(Dst2, p2, vec4f(mn2, mx2, 0.0, 1.0));
    }${outputs >= 4 ? "\n    let idx2 = tid.y * 2u + tid.x;\n    ldsMin2[idx2] = mn2;\n    ldsMax2[idx2] = mx2;" : ""}
  }`
    : "";

  const stage3 = outputs >= 4
    ? `
  workgroupBarrier();

  if (tid.x == 0u && tid.y == 0u) {
    let mn3 = min(min(ldsMin2[0], ldsMin2[1]), min(ldsMin2[2], ldsMin2[3]));
    let mx3 = max(max(ldsMax2[0], ldsMax2[1]), max(ldsMax2[2], ldsMax2[3]));
    let p3 = groupId.xy;
    if (all(p3 < textureDimensions(Dst3))) {
      textureStore(Dst3, p3, vec4f(mn3, mx3, 0.0, 1.0));
    }
  }`
    : "";

  return /* wgsl */ `
@group(0) @binding(0) var SrcMip: texture_2d<f32>;
${bindings}

${ldsDecls}

fn LoadSrc(p: vec2i, maxCoord: vec2i) -> vec2f {
  return max(textureLoad(SrcMip, min(p, maxCoord), 0).rg, vec2f(0.0));
}

@compute @workgroup_size(8, 8, 1)
fn downsample(@builtin(workgroup_id) groupId: vec3u, @builtin(local_invocation_id) tid: vec3u) {
  let maxCoord = vec2i(textureDimensions(SrcMip)) - 1;
  let s = vec2i(groupId.xy * 16u + tid.xy * 2u);
  let a = LoadSrc(s, maxCoord);
  let b = LoadSrc(s + vec2i(1, 0), maxCoord);
  let c = LoadSrc(s + vec2i(0, 1), maxCoord);
  let d = LoadSrc(s + vec2i(1, 1), maxCoord);
  let mn0 = min(min(a.x, b.x), min(c.x, d.x));
  let mx0 = max(max(a.y, b.y), max(c.y, d.y));
  let p0 = groupId.xy * 8u + tid.xy;
  if (all(p0 < textureDimensions(Dst0))) {
    textureStore(Dst0, p0, vec4f(mn0, mx0, 0.0, 1.0));
  }${stage1}${stage2}${stage3}
}
`;
}

/** One min/max step of the depth chain (engine `downsample_spd.shader` MinMax: min in r, max in g). */
export const DEPTH_CHAIN_DOWNSAMPLE_WGSL = depthChainDownsampleMultiWgsl(1);
