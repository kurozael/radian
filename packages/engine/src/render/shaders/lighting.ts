/**
 * the engine's real-time lighting in WGSL (engine, MIT). Ported from `game/core/shaders`:
 *
 * - `common/material.hlsl` (`Material`), `common/utils/normal.hlsl` (`TransformNormal`, `DecodeNormal`)
 * - `common/shadingmodel.hlsl` (`ShadingModelStandard`)
 * - `vr_common_ps_code.fxc` (`PS_InitFinalCombiner`, metalness conversion, diffuse/specular AO)
 * - `vr_lighting.fxc` (`ComputeDiffuseAndSpecularTerms`, `ComputeDirectLightingForLight`, `ComputeDirectionalLight`,
 *   `CalculateIndirectLighting`)
 * - `common/BRDF.hlsl` (GGX, BRDF lookup, geometric roughness)
 * - `common/lightbinner.hlsl` (`BinnedLight`, `BinnedEnvMap`, `AmbientLightColor`), `Shadows/Obsolete.hlsl` (falloff)
 * - `Shadows/DirectionalLightShadow.hlsl` and `Shadows/ShadowFiltering.hlsl` (cascaded shadows, PCF)
 * - `common/classes/EnvMap.hlsl`, `common/classes/AmbientLight.hlsl`, `vr_environment_map.fxc` (IBL)
 * - `common/classes/Fog.hlsl` (distance and height fog)
 * - `Shadows/ProjectedShadow.hlsl` and `Shadows/ProjectedShadowCube.hlsl` (spot and point light shadow maps, see
 *   `local-shadows.ts`)
 * - `common/classes/DynamicReflections.hlsl` (screen-space reflections, see `ssr.ts`), `common/GBuffer.hlsl`
 *   (`DepthNormals`, the depth-normals prepass output), `common/utils/MSAAUtils.hlsl` and the contact shadow term of
 *   `DirectionalLightShadow.hlsl` (`SampleScreenSpaceShadow`, see `contact-shadows.ts`)
 *
 * HLSL `Struct::Function` becomes `Struct_Function` and `inout` parameters become `ptr<function, T>`, so a ported
 * Engine shader reads nearly line for line:
 *
 * ```wgsl
 * @fragment fn fs(in: VertexOut) -> @location(0) vec4f {
 *   var m = Material_From(in);
 *   let uv = in.uv;
 *   m.Albedo = textureSample(t_TextureColor, materialSampler, uv).rgb;
 *   m.Normal = TransformNormal(DecodeNormal(textureSample(t_TextureNormal, materialSampler, uv).rgb), m.GeometricNormal, m.WorldTangentU, m.WorldTangentV);
 *   m.Roughness = textureSample(t_TextureRoughness, materialSampler, uv).r;
 *   return ShadingModelStandard_Shade(m);
 * }
 * ```
 *
 * Positions: `Material.WorldPosition` is absolute (f32), `Material.WorldPositionWithOffset` is camera relative.
 * Lights, shadows and envmaps are uploaded camera relative, so lighting stays precise far from the origin.
 * `ShadingModelStandard_Shade` takes screen-space derivatives, so call it from uniform control flow (as in the engine).
 */

import { BINNED_LIGHT_FLOATS, LightType } from "../light-packing.ts";
import { MAX_CUBE_SHADOWS, MAX_SPOT_SHADOWS } from "../local-shadows.ts";

export { BINNED_LIGHT_FLOATS, LightType };

/** Dynamic point/spot lights shaded per view. engine bins them into clusters; we loop one flat list. */
export const MAX_DYNAMIC_LIGHTS = 64;

/** Cascades in the directional light's shadow map array (engine `MAX_CASCADE_COUNT`). */
export const MAX_CASCADE_COUNT = 4;

/** Float offsets into the `ViewLighting` uniform (group 2, binding 0), mirrored by {@link LIGHTING_WGSL}. */
export const LightingLayout = {
  ambientLightColor: 0,
  counts: 4,
  sunColor: 8,
  sunDirection: 12,
  shadowRows: 16,
  cascadeSpheres: 16 + MAX_CASCADE_COUNT * 12,
  cascadeHardness: 16 + MAX_CASCADE_COUNT * 16,
  shadowBias: 20 + MAX_CASCADE_COUNT * 16,
  shadowParams: 24 + MAX_CASCADE_COUNT * 16,
  envMapWorldToLocal: 28 + MAX_CASCADE_COUNT * 16,
  envMapBoxMins: 40 + MAX_CASCADE_COUNT * 16,
  envMapBoxMaxs: 44 + MAX_CASCADE_COUNT * 16,
  envMapColor: 48 + MAX_CASCADE_COUNT * 16,
  envMapParams: 52 + MAX_CASCADE_COUNT * 16,
  fogControl: 56 + MAX_CASCADE_COUNT * 16,
  fogDistance: 60 + MAX_CASCADE_COUNT * 16,
  fogHeight: 64 + MAX_CASCADE_COUNT * 16,
  fogColor: 68 + MAX_CASCADE_COUNT * 16,
  fogHeightColor: 72 + MAX_CASCADE_COUNT * 16,
  screenSpace: 76 + MAX_CASCADE_COUNT * 16,
  volumetricFog: 80 + MAX_CASCADE_COUNT * 16,
  /** {@link MAX_SPOT_SHADOWS} `ProjectedShadow`s of {@link PROJECTED_SHADOW_FLOATS}. */
  spotShadows: 84 + MAX_CASCADE_COUNT * 16,
  /** {@link MAX_CUBE_SHADOWS} `ProjectedShadowCube`s of {@link PROJECTED_SHADOW_CUBE_FLOATS}. */
  cubeShadows: 84 + MAX_CASCADE_COUNT * 16 + MAX_SPOT_SHADOWS * 20,
  lights: 84 + MAX_CASCADE_COUNT * 16 + MAX_SPOT_SHADOWS * 20 + MAX_CUBE_SHADOWS * 104,
  /** Total floats. */
  size: 84 + MAX_CASCADE_COUNT * 16 + MAX_SPOT_SHADOWS * 20 + MAX_CUBE_SHADOWS * 104 + MAX_DYNAMIC_LIGHTS * BINNED_LIGHT_FLOATS,
} as const;

/** Floats per `ProjectedShadow` (WorldToShadow matrix, then 1 / resolution, hardness and array layer). */
export const PROJECTED_SHADOW_FLOATS = 20;

/** Floats per `ProjectedShadowCube` (six face matrices, the light position and cube index, 1 / resolution and hardness). */
export const PROJECTED_SHADOW_CUBE_FLOATS = 104;

/**
 * Compile-time WGSL `override` specialization configuration for lit pipelines (`shaders/lighting.ts`).
 * Dawn/Tint constant-folds these before backend codegen so unused PCF loops, local shadows, SSR, contact shadows,
 * and volumetric fog fetches are completely stripped.
 */
export interface LightingOverrideConfig {
  /** Directional/local shadow PCF filter tier (0 = 1-tap, 1 = 5-tap, 2 = 12-tap, 3 = 16-tap tent / 29-tap cube). */
  shadowFilterQuality: number;
  /** Whether spot and point light shadow maps are sampled. */
  enableLocalShadows: boolean;
  /** Whether screen-space reflections are sampled. */
  enableSsr: boolean;
  /** Whether screen-space contact shadows are sampled. */
  enableContactShadows: boolean;
  /** Whether volumetric fog froxel lookup is enabled in shaders. */
  enableVolumetricFog: boolean;
}

/** Safe defaults matching the WGSL `override` initializers in {@link LIGHTING_WGSL}. */
export const DEFAULT_LIGHTING_OVERRIDES: Readonly<LightingOverrideConfig> = {
  shadowFilterQuality: 2,
  enableLocalShadows: true,
  enableSsr: true,
  enableContactShadows: true,
  enableVolumetricFog: true,
};

/** Names of the five lighting specialization `override` constants declared in {@link LIGHTING_WGSL}. */
export const LIGHTING_OVERRIDE_NAMES = [
  "S_SHADOW_FILTER_QUALITY",
  "S_ENABLE_LOCAL_SHADOWS",
  "S_ENABLE_SSR",
  "S_ENABLE_CONTACT_SHADOWS",
  "S_ENABLE_VOLUMETRIC_FOG",
] as const;

/** Compact canonical cache/manifest key for a {@link LightingOverrideConfig}. */
export function lightingOverrideKey(config: LightingOverrideConfig): string {
  const q = Math.max(0, Math.min(3, Math.trunc(config.shadowFilterQuality)));
  return `q${q}_ls${config.enableLocalShadows ? 1 : 0}_ssr${config.enableSsr ? 1 : 0}_cs${config.enableContactShadows ? 1 : 0}_vf${config.enableVolumetricFog ? 1 : 0}`;
}

/**
 * Find the matching closing brace index for an opening brace at `openBrace` in WGSL source, skipping `//` comments
 * and `/* ... *\/` block comments.
 */
function findMatchingBrace(code: string, openBrace: number): number {
  let depth = 0;
  const len = code.length;
  for (let i = openBrace; i < len; i++) {
    const ch = code.charCodeAt(i);
    if (ch === 47 /* / */ && i + 1 < len) {
      const next = code.charCodeAt(i + 1);
      if (next === 47 /* / */) {
        const nl = code.indexOf("\n", i + 2);
        if (nl < 0)
          return -1;
        i = nl;
        continue;
      }
      if (next === 42 /* * */) {
        const end = code.indexOf("*/", i + 2);
        if (end < 0)
          return -1;
        i = end + 1;
        continue;
      }
    }
    if (ch === 123 /* { */) {
      depth++;
    } else if (ch === 125 /* } */) {
      depth--;
      if (depth === 0)
        return i;
    }
  }
  return -1;
}

/** Cached per-module call graph of WGSL functions -> bodies for fast static override reachability checks. */
const wgslFnBodyCache = new Map<string, Map<string, string>>();

/** Extract a map of WGSL function name -> body text for `code` (cached per shader source). */
function wgslFunctionBodies(code: string): Map<string, string> {
  let cached = wgslFnBodyCache.get(code);
  if (cached)
    return cached;

  cached = new Map();
  const fnRe = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = fnRe.exec(code)) !== null) {
    const name = match[1]!;
    const openBrace = code.indexOf("{", fnRe.lastIndex);
    if (openBrace < 0)
      break;
    const closeBrace = findMatchingBrace(code, openBrace);
    if (closeBrace < 0)
      break;
    cached.set(name, code.slice(openBrace + 1, closeBrace));
    fnRe.lastIndex = closeBrace + 1;
  }

  // Keep cache bounded across hot reloads.
  if (wgslFnBodyCache.size > 256)
    wgslFnBodyCache.clear();
  wgslFnBodyCache.set(code, cached);
  return cached;
}

/**
 * Collect the set of candidate `override` names statically reachable from `entryPoint` in `code`.
 * WebGPU rejects any key in `stage.constants` not statically referenced by that entry point.
 */
export function reachableOverridesForEntry(code: string, entryPoint: string, candidates: readonly string[]): Set<string> {
  const found = new Set<string>();
  const bodies = wgslFunctionBodies(code);
  if (!bodies.has(entryPoint))
    return found;

  const declared = candidates.filter((name) => new RegExp(`\\boverride\\s+${name}\\b`).test(code));
  if (declared.length === 0)
    return found;

  const visited = new Set<string>([entryPoint]);
  const queue: string[] = [entryPoint];
  const identRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;

  while (queue.length > 0 && found.size < declared.length) {
    const fnName = queue.pop()!;
    const body = bodies.get(fnName);
    if (!body)
      continue;

    identRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = identRe.exec(body)) !== null) {
      const id = m[1]!;
      if (declared.includes(id))
        found.add(id);
      else if (bodies.has(id) && !visited.has(id)) {
        visited.add(id);
        queue.push(id);
      }
    }
  }

  return found;
}

/**
 * Build a WebGPU `GPUProgrammableStage.constants` record containing ONLY the lighting specialization overrides
 * statically reached by `entryPoint` in `code`, or `undefined` when none are reached.
 */
export function lightingOverridesForCode(code: string, config: LightingOverrideConfig, entryPoint = "fs"): Record<string, number> | undefined {
  const reachable = reachableOverridesForEntry(code, entryPoint, LIGHTING_OVERRIDE_NAMES);
  if (reachable.size === 0)
    return undefined;

  const out: Record<string, number> = {};
  if (reachable.has("S_SHADOW_FILTER_QUALITY"))
    out.S_SHADOW_FILTER_QUALITY = Math.max(0, Math.min(3, Math.trunc(config.shadowFilterQuality)));
  if (reachable.has("S_ENABLE_LOCAL_SHADOWS"))
    out.S_ENABLE_LOCAL_SHADOWS = config.enableLocalShadows ? 1 : 0;
  if (reachable.has("S_ENABLE_SSR"))
    out.S_ENABLE_SSR = config.enableSsr ? 1 : 0;
  if (reachable.has("S_ENABLE_CONTACT_SHADOWS"))
    out.S_ENABLE_CONTACT_SHADOWS = config.enableContactShadows ? 1 : 0;
  if (reachable.has("S_ENABLE_VOLUMETRIC_FOG"))
    out.S_ENABLE_VOLUMETRIC_FOG = config.enableVolumetricFog ? 1 : 0;
  return out;
}

/** Group 2 bindings every lit mesh pipeline gets: the view's lights, shadow maps, envmap and BRDF lookup. */
export const LIGHTING_BINDINGS_WGSL = /* wgsl */ `
// Engine BinnedLight (common/lightbinner.hlsl), camera relative.
struct BinnedLight {
  // xyz position relative to the camera, w radius.
  PositionRadius: vec4f,
  // xyz direction the light points (spot), w LightType.
  DirectionType: vec4f,
  // rgb color (tint * intensity * temperature), w LightFlags.
  ColorFlags: vec4f,
  // x linear falloff, y quadratic falloff, z falloff bias, w radius squared.
  Falloff: vec4f,
  // x cos inner, y cos outer, z 1 / (cos inner - cos outer), w tan outer.
  SpotLightInnerOuterConeCosines: vec4f,
  // x: shadow map index (ShadowMapIndex) into SpotShadows or CubeShadows by type, -1 for none.
  Shadow: vec4f,
};

// Engine ProjectedShadowStruct (Shadows/ProjectedShadow.hlsl), camera relative.
struct ProjectedShadow {
  // Camera-relative position to (u, v, depth) * w in the spot shadow map (ScaleBias * view-projection).
  WorldToShadow: mat4x4f,
  // x: 1 / shadow map resolution, y: hardness (1 + ShadowHardness * 4), z: layer of g_tProjectedShadows.
  Params: vec4f,
};

// Engine ProjectedShadowCubeStruct (Shadows/ProjectedShadowCube.hlsl), camera relative.
struct ProjectedShadowCube {
  // Per GPU cube face, camera-relative position to clip (reverse-Z, 1 at 1 unit, 0 at the radius).
  Faces: array<mat4x4f, 6>,
  // xyz: light position relative to the camera, w: cube of g_tProjectedShadowCubes.
  LightPosition: vec4f,
  // x: 1 / shadow map resolution, y: hardness.
  Params: vec4f,
};

// Engine DirectionalLightCB (Shadows/DirectionalLightShadow.hlsl).
struct DirectionalLightCB {
  // rgb color, w fog strength.
  Color: vec4f,
  // xyz direction the light travels, w 1 when enabled.
  Direction: vec4f,
  // Per cascade: rows mapping a camera-relative position to (u, v, depth) in the shadow map.
  ShadowRows: array<vec4f, ${MAX_CASCADE_COUNT * 3}>,
  // xyz camera-relative center, w selection radius squared.
  CascadeSpheres: array<vec4f, ${MAX_CASCADE_COUNT}>,
  CascadeHardness: vec4f,
  ShadowBias: vec4f,
  // x cascade count, y 1 / shadow map size, z filter quality (r.shadows.quality), w cascadeHasCasters 4-bit mask.
  Params: vec4f,
};

// Engine BinnedEnvMap (common/lightbinner.hlsl), camera relative.
struct BinnedEnvMap {
  // Rows mapping a camera-relative position (w = 1) or direction (w = 0) into the envmap's local space.
  WorldToLocal: array<vec4f, 3>,
  BoxMins: vec4f,
  BoxMaxs: vec4f,
  // rgb tint, w edge feathering.
  Color: vec4f,
  // x mip levels.
  Params: vec4f,
};

// Engine FogConstants (common/classes/Fog.hlsl), distance and height terms.
struct FogConstants {
  // Weight, maximum opacity, distance mode (0 ramp, 1 exponential), height contribution.
  FogControl: vec4f,
  // Start distance, end distance, ramp exponent, exponential attenuation distance.
  FogDistance: vec4f,
  // Base height, signed gradient length, height exponent, unused.
  FogHeight: vec4f,
  // rgb color, w opacity scale (0 disables fog).
  FogColor: vec4f,
  FogHeightColor: vec4f,
};

struct ViewLighting {
  // rgb flat ambient, w lerp between envmap diffuse (0) and flat ambient (1).
  AmbientLightColor: vec4f,
  // x dynamic light count, y envmap count.
  Counts: vec4f,
  Sun: DirectionalLightCB,
  EnvMap: BinnedEnvMap,
  Fog: FogConstants,
  // x: screen-space reflections traced (DynamicReflections::IsEnabled), y: the sun has a contact shadow mask
  // (g_DirectionalLightScreenSpaceShadowIndex != 0), z: MSAA sample count (g_nMSAASampleCount).
  ScreenSpace: vec4f,
  // The volumetric fog volume's slices (g_tVolumetricFog): x 1 / drawDistance, y drawDistance, z slice-space dither
  // scale, w 1 when the view has volumetric fog.
  VolumetricFog: vec4f,
  SpotShadows: array<ProjectedShadow, ${MAX_SPOT_SHADOWS}>,
  CubeShadows: array<ProjectedShadowCube, ${MAX_CUBE_SHADOWS}>,
  Lights: array<BinnedLight, ${MAX_DYNAMIC_LIGHTS}>,
};

@group(2) @binding(0) var<uniform> lighting: ViewLighting;
@group(2) @binding(1) var g_tDirectionalLightShadowMap: texture_depth_2d_array;
@group(2) @binding(2) var ShadowDepthPCFSampler: sampler_comparison;
@group(2) @binding(3) var g_tEnvMap: texture_cube<f32>;
@group(2) @binding(4) var g_sTrilinearClamp: sampler;
@group(2) @binding(5) var BRDFLookup: texture_2d<f32>;
// The SSR result (PipelineTextureSlotSSR): premultiplied colour and confidence, with mips for rough surfaces.
@group(2) @binding(6) var g_tDynamicReflections: texture_2d<f32>;
// The sun's contact shadow mask, 1 lit and 0 shadowed (g_DirectionalLightScreenSpaceShadowIndex).
@group(2) @binding(7) var g_tDirectionalLightScreenSpaceShadow: texture_2d<f32>;
// The depth chain (DepthChainDownsample): r min, g max depth per mip; mip 0 is the depth's first sample.
@group(2) @binding(8) var g_tDepthChain: texture_2d<f32>;
// Spot light shadow maps (ProjectedShadowStruct.ShadowMapTextureIndex) and point light shadow cubes.
@group(2) @binding(9) var g_tProjectedShadows: texture_depth_2d_array;
@group(2) @binding(10) var g_tProjectedShadowCubes: texture_depth_cube_array;
// Clustered light culling parameters (light-binner.ts, group 2 bindings 12..15).
struct ClusterParams {
  // xyz: clustersX, clustersY, clustersZ; w: totalClusters.
  counts: vec4f,
  // xyz: 1/clustersX, 1/clustersY, 1/clustersZ; w: totalClusterLightCount.
  invCounts: vec4f,
  // x: logScale, y: logBias, z: zNear, w: zFar.
  zParams: vec4f,
  // x: viewportWidth, y: viewportHeight, z: slotStridePerCluster, w: activeLightCap (0 = fallback to flat lighting.Lights).
  screenAndCap: vec4f,
};

// The froxel fog volume (post/volumetric-fog.ts): in-scattered light in rgb, transmittance in a.
@group(2) @binding(11) var g_tVolumetricFog: texture_3d<f32>;
// Clustered dynamic light buffers (light-binner.ts).
@group(2) @binding(12) var<storage, read> g_ClusterLights: array<BinnedLight>;
@group(2) @binding(13) var<storage, read> g_ClusterCounts: array<u32>;
@group(2) @binding(14) var<storage, read> g_ClusterIndices: array<u32>;
@group(2) @binding(15) var<uniform> g_ClusterParams: ClusterParams;
`;

/** The shading model and lighting helpers. Requires {@link LIGHTING_BINDINGS_WGSL} and the frame uniform. */
export const LIGHTING_WGSL = /* wgsl */ `
const M_PI: f32 = 3.14159265358979;

// Compile-time pipeline specialization constants (constant-folded by Dawn/Tint to strip unused branches & taps).
override S_SHADOW_FILTER_QUALITY: u32 = 2u;
override S_ENABLE_LOCAL_SHADOWS: bool = true;
override S_ENABLE_SSR: bool = true;
override S_ENABLE_CONTACT_SHADOWS: bool = true;
override S_ENABLE_VOLUMETRIC_FOG: bool = true;

// LightFlags (common/lightbinner.hlsl).
const LightFlags_DiffuseEnabled: u32 = 0x2u;
const LightFlags_SpecularEnabled: u32 = 0x4u;
const LightFlags_TransmissiveEnabled: u32 = 0x8u;

// The camera's world position (engine g_vCameraPositionWs). Also the high precision lighting offset: positions
// "with offset" are relative to it.
fn CameraPositionWs() -> vec3f {
  return frame.cameraWorld.xyz;
}

fn ClampToPositive(x: f32) -> f32 {
  return max(x, 0.0);
}

fn RelativeLuminance(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

fn RemapValClamped(value: f32, a: f32, b: f32, c: f32, d: f32) -> f32 {
  if (a == b) {
    return select(c, d, value >= b);
  }
  return c + (d - c) * saturate((value - a) / (b - a));
}

fn NormalizeSafe(v: vec3f) -> vec3f {
  let len = length(v);
  return select(vec3f(0.0), v / len, len > 0.0);
}

fn CalculatePositionToCameraDirWs(positionWs: vec3f) -> vec3f {
  return normalize(CameraPositionWs() - positionWs);
}

fn CalculateCameraReflectionDirWs(positionWs: vec3f, normalWs: vec3f) -> vec3f {
  return reflect(normalize(positionWs - CameraPositionWs()), normalWs);
}

// ---- common/material.hlsl -------------------------------------------------------------------------------------

struct Material {
  Albedo: vec3f,
  Metalness: f32,
  Roughness: f32,
  Emission: vec3f,
  // World normal.
  Normal: vec3f,
  TintMask: f32,
  AmbientOcclusion: f32,
  Transmission: vec3f,
  Opacity: f32,
  // Absolute world position (f32: use WorldPositionWithOffset where precision matters).
  WorldPosition: vec3f,
  // World position relative to the camera.
  WorldPositionWithOffset: vec3f,
  // SV_Position: pixel xy, depth z.
  ScreenPosition: vec4f,
  TangentNormal: vec3f,
  // Tangent along +U and along +V (engine convention: +V points down the image, see TransformNormal).
  WorldTangentU: vec3f,
  WorldTangentV: vec3f,
  LightmapUV: vec2f,
  TextureCoords: vec2f,
  // World-space geometric normal before normal mapping; zero when unknown.
  GeometricNormal: vec3f,
};

// Material::Init. relativeWorldPosition is camera relative.
fn Material_Init(relativeWorldPosition: vec3f, screenPosition: vec4f) -> Material {
  var m: Material;
  m.Albedo = vec3f(1.0);
  m.Metalness = 0.0;
  m.Roughness = 1.0;
  m.Emission = vec3f(0.0);
  m.Normal = vec3f(0.0, 0.0, 1.0);
  m.TintMask = 1.0;
  m.AmbientOcclusion = 1.0;
  m.Transmission = vec3f(0.0);
  m.Opacity = 1.0;
  m.WorldPosition = relativeWorldPosition + CameraPositionWs();
  m.WorldPositionWithOffset = relativeWorldPosition;
  m.ScreenPosition = screenPosition;
  m.TangentNormal = vec3f(0.0, 0.0, 1.0);
  m.GeometricNormal = vec3f(0.0);
  m.WorldTangentU = vec3f(1.0, 0.0, 0.0);
  m.WorldTangentV = vec3f(0.0, 1.0, 0.0);
  m.LightmapUV = vec2f(0.5);
  m.TextureCoords = vec2f(0.0);
  return m;
}

// Material::lerp.
fn Material_lerp(a: Material, b: Material, amount: f32) -> Material {
  var o = a;
  o.Albedo = mix(a.Albedo, b.Albedo, amount);
  o.Emission = mix(a.Emission, b.Emission, amount);
  o.Opacity = mix(a.Opacity, b.Opacity, amount);
  o.TintMask = mix(a.TintMask, b.TintMask, amount);
  o.Normal = normalize(mix(a.Normal, b.Normal, amount));
  o.Roughness = mix(a.Roughness, b.Roughness, amount);
  o.Metalness = mix(a.Metalness, b.Metalness, amount);
  o.AmbientOcclusion = mix(a.AmbientOcclusion, b.AmbientOcclusion, amount);
  o.Transmission = mix(a.Transmission, b.Transmission, amount);
  return o;
}

// ---- common/utils/normal.hlsl ---------------------------------------------------------------------------------

fn Vec3TsToWs(vectorTs: vec3f, normalWs: vec3f, tangentUWs: vec3f, tangentVWs: vec3f) -> vec3f {
  return vectorTs.x * tangentUWs + vectorTs.y * tangentVWs + vectorTs.z * normalWs;
}

fn Vec3TsToWsNormalized(vectorTs: vec3f, normalWs: vec3f, tangentUWs: vec3f, tangentVWs: vec3f) -> vec3f {
  return normalize(Vec3TsToWs(vectorTs, normalWs, tangentUWs, tangentVWs));
}

// Tangent-space normal to world space. the engine's tangent V points down the image, so like the engine this flips the
// normal map's Y: normal maps read as OpenGL style (+Y up the image), whatever their file name says.
fn TransformNormal(normalTsIn: vec3f, normalWs: vec3f, tangentUWs: vec3f, tangentVWs: vec3f) -> vec3f {
  var normalTs = normalTsIn;
  normalTs.y = -normalTs.y;
  return Vec3TsToWsNormalized(normalTs, normalWs, normalize(tangentUWs), normalize(tangentVWs));
}

// [0, 1] texture value to a unit normal.
fn DecodeNormal(encoded: vec3f) -> vec3f {
  // Two-channel normal maps (compiled BC5 / EAC RG11 / RG8) sample blue as 0 and store only X and Y, so Z is rebuilt.
  // Three-channel maps decode as the engine does; their blue never drops below 0.5 (Z >= 0).
  let xy = 2.0 * encoded.xy - 1.0;
  let z = select(2.0 * encoded.z - 1.0, sqrt(saturate(1.0 - dot(xy, xy))), encoded.z < 0.25);
  return normalize(vec3f(xy, z));
}

// World normal back into the tangent basis, given the geometric normal (handles mirrored bases).
fn NormalWorldToTangent(normalWs: vec3f, tangentUIn: vec3f, tangentVIn: vec3f, geometricNormalWs: vec3f) -> vec3f {
  let tangentU = NormalizeSafe(tangentUIn);
  let tangentV = NormalizeSafe(tangentVIn);
  let cofactorU = cross(tangentV, geometricNormalWs);
  let cofactorV = cross(geometricNormalWs, tangentU);
  let cofactorN = cross(tangentU, tangentV);
  let determinant = dot(tangentU, cofactorU);
  if (abs(determinant) < 0.000001) {
    let n = NormalizeSafe(normalWs);
    let xy = vec2f(dot(n, tangentU), dot(n, tangentV));
    return NormalizeSafe(vec3f(xy, sqrt(saturate(1.0 - dot(xy, xy)))));
  }
  let normalTs = vec3f(dot(normalWs, cofactorU), dot(normalWs, cofactorV), dot(normalWs, cofactorN));
  return NormalizeSafe(normalTs * sign(determinant));
}

// ---- common/BRDF.hlsl -----------------------------------------------------------------------------------------

fn SampleBRDF(lookup: vec2f) -> vec4f {
  return textureSampleLevel(BRDFLookup, g_sTrilinearClamp, lookup, 0.0);
}

// GGX D and Schlick-Smith G. Returns D * PI * G / (4 N.L N.V), for two roughnesses at once.
fn ComputeGGXBRDF(roughness: vec2f, NdotL: f32, NdotV: f32, NdotH: f32) -> vec2f {
  let alpha = roughness * roughness;
  let denom = NdotH * NdotH * (alpha * alpha - vec2f(1.0)) + vec2f(1.0);
  var k = roughness + vec2f(1.0);
  k = k * k / 8.0;
  var ooG = vec2f(4.0);
  ooG *= (vec2f(NdotL) * (vec2f(1.0) - k) + k);
  ooG *= (vec2f(NdotV) * (vec2f(1.0) - k) + k);
  return (alpha * alpha) / (max(denom * denom, vec2f(1e-30)) * ooG);
}

// Split-sum environment BRDF: specular * scale + bias from the engine lookup texture (stored square-rooted).
fn CalcBRDFReflectionFactor(NdotV: f32, roughness: f32, specularColor: vec3f) -> vec3f {
  var terms = SampleBRDF(vec2f(NdotV, roughness)).rg;
  terms *= terms;
  return specularColor * terms.x + terms.y;
}

fn IsotropicRoughnessFromAnisotropicRoughness(roughness: vec2f) -> f32 {
  return dot(roughness, vec2f(0.5));
}

// Uses screen-space derivatives: uniform control flow only.
fn CalculateGeometricRoughnessFactor(geometricNormalWs: vec3f) -> f32 {
  let ddxN = dpdx(geometricNormalWs);
  let ddyN = dpdy(geometricNormalWs);
  return pow(saturate(max(dot(ddxN, ddxN), dot(ddyN, ddyN))), 0.333);
}

// Raise roughness where the normal changes quickly across a pixel, to fight specular aliasing.
fn AdjustRoughnessByGeometricNormal(roughness: vec2f, geometricNormalWs: vec3f) -> vec2f {
  let factor = CalculateGeometricRoughnessFactor(geometricNormalWs);
  return max(roughness, vec2f(factor));
}

// ---- vr_common_ps_code.fxc / vr_lighting.fxc ------------------------------------------------------------------

// Engine FinalCombinerInput_t (CombinerInput), the subset the standard shading model uses.
struct CombinerInput {
  vAlbedo: vec3f,
  vDiffuseColor: vec3f,
  vSpecularColor: vec3f,
  flOpacity: f32,
  vNormalWs: vec3f,
  vNormalTs: vec3f,
  vTangentUWs: vec3f,
  vTangentVWs: vec3f,
  vRoughness: vec2f,
  vEmissive: vec3f,
  flAmbientOcclusion: f32,
  flFresnelExponent: f32,
  flAmbientOcclusionDirectDiffuse: f32,
  flAmbientOcclusionDirectSpecular: f32,
  vTransmissiveMask: vec3f,
  vPositionWs: vec3f,
  vPositionWithOffsetWs: vec3f,
  vPositionSs: vec4f,
  vLightmapUV: vec2f,
  vTextureCoords: vec2f,
};

fn PS_InitFinalCombiner() -> CombinerInput {
  var o: CombinerInput;
  o.vAlbedo = vec3f(1.0);
  o.vDiffuseColor = vec3f(1.0);
  o.vSpecularColor = vec3f(0.0);
  o.flOpacity = 1.0;
  o.vNormalWs = vec3f(0.0, 0.0, 1.0);
  o.vNormalTs = vec3f(0.0, 0.0, 1.0);
  o.vTangentUWs = vec3f(1.0, 0.0, 0.0);
  o.vTangentVWs = vec3f(0.0, 1.0, 0.0);
  o.vRoughness = vec2f(0.0);
  o.vEmissive = vec3f(0.0);
  o.flAmbientOcclusion = 1.0;
  o.flFresnelExponent = 5.0;
  o.flAmbientOcclusionDirectDiffuse = 0.0;
  o.flAmbientOcclusionDirectSpecular = 1.0;
  o.vTransmissiveMask = vec3f(0.0);
  o.vPositionWs = vec3f(0.0);
  o.vPositionWithOffsetWs = vec3f(0.0);
  o.vPositionSs = vec4f(0.0);
  o.vLightmapUV = vec2f(0.0);
  o.vTextureCoords = vec2f(0.0);
  return o;
}

struct LightingTerms_t {
  vDiffuse: vec3f,
  vSpecular: vec3f,
  vIndirectDiffuse: vec3f,
  vIndirectSpecular: vec3f,
  vTransmissive: vec3f,
  flBakedAmbientOcclusion: f32,
  flDynamicAmbientOcclusion: f32,
};

fn InitLightingTerms() -> LightingTerms_t {
  var o: LightingTerms_t;
  o.vDiffuse = vec3f(1.0);
  o.vSpecular = vec3f(0.0);
  o.vIndirectDiffuse = vec3f(0.0);
  o.vIndirectSpecular = vec3f(0.0);
  o.vTransmissive = vec3f(0.0);
  o.flBakedAmbientOcclusion = 1.0;
  o.flDynamicAmbientOcclusion = 1.0;
  return o;
}

// Metals have no diffuse; dielectrics reflect 4%.
fn CalculateDiffuseAndSpecularFromAlbedoAndMetalness(fIn: CombinerInput, albedo: vec3f, metalness: f32) -> CombinerInput {
  var f = fIn;
  f.vAlbedo = albedo;
  f.vDiffuseColor = albedo * (1.0 - metalness);
  f.vSpecularColor = mix(vec3f(0.04), albedo, metalness);
  return f;
}

struct DiffuseSpecularTerms {
  diffuse: vec3f,
  specular: vec3f,
  transmissive: vec3f,
};

// Valve's diffuse (a roughness-dependent N.L exponent, energy normalized) and GGX specular with Schlick fresnel.
fn ComputeDiffuseAndSpecularTerms(diffuseEnabled: bool, specularEnabled: bool, f: CombinerInput, positionToLightDirWs: vec3f, positionToCameraDirWs: vec3f, diffuseExponent: vec2f, NdotL: f32) -> DiffuseSpecularTerms {
  var o: DiffuseSpecularTerms;
  o.diffuse = vec3f(0.0);
  o.specular = vec3f(0.0);
  o.transmissive = vec3f(0.0);
  let normalWs = f.vNormalWs;

  if (diffuseEnabled) {
    let flDiffuseExponent = (diffuseExponent.x + diffuseExponent.y) * 0.5;
    o.diffuse = vec3f(pow(NdotL, flDiffuseExponent) * ((flDiffuseExponent + 1.0) * 0.5));
  }

  if (specularEnabled) {
    let halfAngleDirWs = normalize(positionToLightDirWs + positionToCameraDirWs);
    let NdotH = dot(halfAngleDirWs, normalWs);
    let NdotV = ClampToPositive(dot(normalWs, positionToCameraDirWs));
    let spec = ComputeGGXBRDF(f.vRoughness.xx, NdotL, NdotV, NdotH).x * NdotL;
    let LdotH = ClampToPositive(dot(positionToLightDirWs, halfAngleDirWs));
    let fresnel = f.vSpecularColor + (1.0 - f.vSpecularColor) * pow(1.0 - LdotH, f.flFresnelExponent);
    o.specular = fresnel * spec;
  }

  return o;
}

// Shadows/Obsolete.hlsl. Reaches exactly zero at the radius through the bias. With no falloff terms engine divides
// by zero into a NaN that saturate() turns into 0, so such a light is dark there too.
fn CalculateDistanceFalloff(distToLightSqIn: f32, linearFalloff: f32, quadraticFalloff: f32, truncation: f32, minDistance: f32) -> f32 {
  let distToLightSq = max(distToLightSqIn, minDistance);
  let d = dot(vec2f(sqrt(distToLightSq), distToLightSq), vec2f(linearFalloff, quadraticFalloff));
  if (d <= 0.0) {
    return 0.0;
  }
  return saturate(1.0 / d - truncation);
}

// ---- Shadows/ShadowFiltering.hlsl -----------------------------------------------------------------------------

const g_vPoissonDisk5 = array<vec2f, 5>(
  vec2f(0.000000, 0.000000), vec2f(-0.707107, -0.707107), vec2f(0.707107, -0.707107), vec2f(0.707107, 0.707107), vec2f(-0.707107, 0.707107));

const g_vPoissonDisk12 = array<vec2f, 12>(
  vec2f(-0.326212, -0.405805), vec2f(-0.840144, -0.073580), vec2f(-0.695914, 0.457137), vec2f(-0.203345, 0.620716),
  vec2f(0.962340, -0.194983), vec2f(0.473434, -0.480026), vec2f(0.519456, 0.767022), vec2f(0.185461, -0.893124),
  vec2f(0.507431, 0.064425), vec2f(0.896420, 0.412458), vec2f(-0.321940, -0.932615), vec2f(-0.791559, -0.597705));

const g_vPoissonDisk16 = array<vec2f, 16>(
  vec2f(-0.942016, -0.399062), vec2f(-0.094184, -0.938988), vec2f(0.310720, -0.371712), vec2f(-0.545396, -0.589939),
  vec2f(0.140388, -0.040836), vec2f(0.667325, 0.174626), vec2f(-0.527440, 0.056346), vec2f(0.346120, -0.935218),
  vec2f(-0.267592, 0.406868), vec2f(-0.850940, 0.424726), vec2f(0.206578, 0.570748), vec2f(-0.413360, 0.855142),
  vec2f(0.654718, -0.521624), vec2f(0.954892, 0.016536), vec2f(0.439138, 0.898128), vec2f(0.878554, -0.397416));

struct ShadowPCFInput {
  // 0: the directional light's cascades, 1: a spot light's map (stands in for HLSL's Texture2D ShadowMap).
  Source: i32,
  // Array layer of the cascade (stands in for HLSL's Texture2D ShadowMap).
  Cascade: i32,
  ShadowPos: vec3f,
  InvShadowMapRes: f32,
  Bias: f32,
  Hardness: f32,
  ScreenPos: vec2f,
};

fn UserShadowFilterQuality() -> i32 {
  return i32(S_SHADOW_FILTER_QUALITY);
}

// Face normal of the receiver from position derivatives. Uniform control flow only.
fn ComputeShadowReceiverNormal(positionWs: vec3f) -> vec3f {
  let n = cross(dpdy(positionWs), dpdx(positionWs));
  let lengthSq = dot(n, n);
  return select(vec3f(0.0), n * inverseSqrt(lengthSq), lengthSq > 0.0);
}

// Holbert 2011: offset the receiver along its face normal by about the PCF kernel radius (kills slope acne).
fn ApplyShadowNormalOffset(positionWs: vec3f, normalWs: vec3f, texelWorldSize: f32, hardness: f32) -> vec3f {
  let radiusTexels = 1.5 * f32(min(UserShadowFilterQuality(), 3)) / max(hardness, 1.0) + 1.0;
  return positionWs + normalWs * (texelWorldSize * radiusTexels);
}

// R2 quasi-random sequence (Martin Roberts 2018).
fn ShadowNoise(screenPos: vec2f) -> f32 {
  let alpha = vec2f(0.7548776662466927, 0.5698402909980532);
  return fract(0.5 + dot(floor(screenPos), alpha));
}

fn SampleShadowCmp(i: ShadowPCFInput, uv: vec2f, compareDepth: f32) -> f32 {
  if (i.Source == 1) {
    return textureSampleCompareLevel(g_tProjectedShadows, ShadowDepthPCFSampler, uv, i.Cascade, compareDepth);
  }
  return textureSampleCompareLevel(g_tDirectionalLightShadowMap, ShadowDepthPCFSampler, uv, i.Cascade, compareDepth);
}

fn ShadowRotation(screenPos: vec2f) -> mat2x2f {
  let angle = ShadowNoise(screenPos) * 6.283185307;
  let s = sin(angle);
  let c = cos(angle);
  // HLSL float2x2( c, -s, s, c ) is row major; mul( m, v ) = ( c * x - s * y, s * x + c * y ).
  return mat2x2f(vec2f(c, s), vec2f(-s, c));
}

fn SampleShadowPCF_Poisson5(i: ShadowPCFInput) -> f32 {
  let rotation = ShadowRotation(i.ScreenPos);
  let filterScale = 1.5 * i.Hardness * vec2f(i.InvShadowMapRes);
  let compareDepth = saturate(i.ShadowPos.z + i.Bias);
  var shadow = 0.0;
  for (var s = 0; s < 5; s++) {
    shadow += SampleShadowCmp(i, i.ShadowPos.xy + (rotation * g_vPoissonDisk5[s]) * filterScale, compareDepth);
  }
  return shadow / 5.0;
}

fn SampleShadowPCF_Poisson12(i: ShadowPCFInput) -> f32 {
  let rotation = ShadowRotation(i.ScreenPos);
  let filterScale = 3.0 * i.Hardness * vec2f(i.InvShadowMapRes);
  let compareDepth = saturate(i.ShadowPos.z + i.Bias);
  var shadow = 0.0;
  for (var s = 0; s < 12; s++) {
    shadow += SampleShadowCmp(i, i.ShadowPos.xy + (rotation * g_vPoissonDisk12[s]) * filterScale, compareDepth);
  }
  return shadow / 12.0;
}

fn SampleShadowPCF_Poisson16(i: ShadowPCFInput) -> f32 {
  let rotation = ShadowRotation(i.ScreenPos);
  let filterScale = 4.5 * i.Hardness * vec2f(i.InvShadowMapRes);
  let compareDepth = saturate(i.ShadowPos.z + i.Bias);
  var shadow = 0.0;
  for (var s = 0; s < 16; s++) {
    shadow += SampleShadowCmp(i, i.ShadowPos.xy + (rotation * g_vPoissonDisk16[s]) * filterScale, compareDepth);
  }
  return shadow / 16.0;
}

// Hard shadows: a smooth 8x8 texel tent (16 bilinear taps), sharpened around 0.5 by hardness.
fn SampleDirectionalShadowTent16(iIn: ShadowPCFInput) -> f32 {
  var i = iIn;
  if (i.Hardness <= 1.0) {
    i.Hardness = 1.0 / i.Hardness;
    return SampleShadowPCF_Poisson16(i);
  }

  let texelPosition = i.ShadowPos.xy / i.InvShadowMapRes - 0.5;
  let baseTexel = floor(texelPosition) - 3.0;
  let phase = fract(texelPosition);
  let compareDepth = saturate(i.ShadowPos.z + i.Bias);
  var visibility = 0.0;
  for (var s = 0; s < 16; s++) {
    let k = 2.0 * vec2f(f32(s % 4), f32(s / 4));
    let w0 = 4.0 - abs(k - 3.0 - phase);
    let w1 = 4.0 - abs(k - 2.0 - phase);
    let uv = (baseTexel + k + w1 / (w0 + w1) + 0.5) * i.InvShadowMapRes;
    visibility += (w0.x + w1.x) * (w0.y + w1.y) * SampleShadowCmp(i, uv, compareDepth);
  }
  return saturate((visibility / 256.0 - 0.5) * i.Hardness + 0.5);
}

fn SampleShadowPCF(iIn: ShadowPCFInput) -> f32 {
  var i = iIn;
  let filterQuality = UserShadowFilterQuality();
  i.Hardness = 1.0 / i.Hardness;
  if (filterQuality <= 0) {
    return SampleShadowCmp(i, i.ShadowPos.xy, saturate(i.ShadowPos.z + i.Bias));
  } else if (filterQuality == 1) {
    return SampleShadowPCF_Poisson5(i);
  } else if (filterQuality == 2) {
    return SampleShadowPCF_Poisson12(i);
  }
  return SampleShadowPCF_Poisson16(i);
}

// ---- Shadows/DirectionalLightShadow.hlsl ----------------------------------------------------------------------

fn DirectionalLightCascadeCount() -> i32 {
  return i32(lighting.Sun.Params.x);
}

// Bitmask in lighting.Sun.Params.w: bit c = 1 when cascade c has shadow casters (0 skips PCF taps completely).
fn CascadeHasCasters(cascadeIndex: i32) -> bool {
  return (u32(lighting.Sun.Params.w) & (1u << u32(cascadeIndex))) != 0u;
}

// Camera-relative position to shadow map (u, v, depth).
fn CascadeShadowPosition(cascadeIndex: i32, positionWithOffsetWs: vec3f) -> vec3f {
  let p = vec4f(positionWithOffsetWs, 1.0);
  let base = cascadeIndex * 3;
  return vec3f(dot(lighting.Sun.ShadowRows[base], p), dot(lighting.Sun.ShadowRows[base + 1], p), dot(lighting.Sun.ShadowRows[base + 2], p));
}

fn FindCascadeWithOffset(positionWithOffsetWs: vec3f) -> i32 {
  let count = DirectionalLightCascadeCount();
  for (var i = 0; i < ${MAX_CASCADE_COUNT}; i++) {
    if (i >= count) {
      break;
    }
    let toCenter = positionWithOffsetWs - lighting.Sun.CascadeSpheres[i].xyz;
    if (dot(toCenter, toCenter) < lighting.Sun.CascadeSpheres[i].w) {
      return i;
    }
  }
  return -1;
}

fn CascadeBlendWeight(cascadeIndex: i32, positionWithOffsetWs: vec3f) -> f32 {
  let sphere = lighting.Sun.CascadeSpheres[cascadeIndex];
  let toCenter = positionWithOffsetWs - sphere.xyz;
  return 1.0 - smoothstep(0.81 * sphere.w, sphere.w, dot(toCenter, toCenter));
}

fn DirectionalLightShadow_SampleCascadeWithOffset(cascadeIndex: i32, positionWithOffsetWsIn: vec3f, normalWs: vec3f, screenPos: vec2f) -> f32 {
  if (!CascadeHasCasters(cascadeIndex)) {
    return 1.0;
  }
  let hardness = lighting.Sun.CascadeHardness[cascadeIndex];
  let uRow = lighting.Sun.ShadowRows[cascadeIndex * 3].xyz;
  let positionWithOffsetWs = ApplyShadowNormalOffset(positionWithOffsetWsIn, normalWs, lighting.Sun.Params.y / length(uRow), hardness);

  var pcfInput: ShadowPCFInput;
  pcfInput.Cascade = cascadeIndex;
  pcfInput.ShadowPos = CascadeShadowPosition(cascadeIndex, positionWithOffsetWs);
  pcfInput.InvShadowMapRes = lighting.Sun.Params.y;
  pcfInput.Bias = lighting.Sun.ShadowBias[cascadeIndex];
  pcfInput.Hardness = hardness;
  pcfInput.ScreenPos = screenPos;

  if (UserShadowFilterQuality() >= 3) {
    return SampleDirectionalShadowTent16(pcfInput);
  }
  return SampleShadowPCF(pcfInput);
}

// MSAAUtils::GetSampleIndex: which texel of the 2x2 gather quad (lanes x (0,1), y (1,1), z (1,0), w (0,0)) to
// composite a non-MSAA texture with; the one whose depth matches this sample's best (MSAA edges).
fn MSAAUtils_GetSampleIndex(positionSs: vec4f, base: vec2i) -> i32 {
  let size = vec2i(textureDimensions(g_tDepthChain, 0)) - 1;
  let gathered = vec4f(
    textureLoad(g_tDepthChain, clamp(base + vec2i(0, 1), vec2i(0), size), 0).r,
    textureLoad(g_tDepthChain, clamp(base + vec2i(1, 1), vec2i(0), size), 0).r,
    textureLoad(g_tDepthChain, clamp(base + vec2i(1, 0), vec2i(0), size), 0).r,
    textureLoad(g_tDepthChain, clamp(base, vec2i(0), size), 0).r);
  let depthDiffs = abs(positionSs.z - gathered);

  // Branchless argmin: pairwise tournament, index assembled as bit0 + 2 * bit1.
  let sel = step(depthDiffs.yw, depthDiffs.xz);
  let best = min(depthDiffs.xz, depthDiffs.yw);
  let pair = step(best.y, best.x);
  return i32(dot(vec2f(mix(sel.x, sel.y, pair), pair), vec2f(1.0, 2.0)));
}

// MSAAUtils::SampleRed: a full- or half-resolution single-channel texture, matching depth at MSAA edges at full
// resolution or smoothly bilinearly sampling when the mask is half-resolution.
fn MSAAUtils_SampleRed(tex: texture_2d<f32>, positionSs: vec4f) -> f32 {
  let texDims = textureDimensions(tex, 0);
  let size = vec2i(texDims) - 1;
  if (f32(texDims.x) < frame.viewport.x * 0.75) {
    let fCoord = positionSs.xy * (vec2f(texDims) * frame.viewport.zw) - 0.5;
    let base = vec2i(floor(fCoord));
    let frac = fract(fCoord);
    let s00 = textureLoad(tex, clamp(base, vec2i(0), size), 0).r;
    let s10 = textureLoad(tex, clamp(base + vec2i(1, 0), vec2i(0), size), 0).r;
    let s01 = textureLoad(tex, clamp(base + vec2i(0, 1), vec2i(0), size), 0).r;
    let s11 = textureLoad(tex, clamp(base + vec2i(1, 1), vec2i(0), size), 0).r;
    return mix(mix(s00, s10, frac.x), mix(s01, s11, frac.x), frac.y);
  }

  let pixel = vec2i(floor(positionSs.xy));
  // Without MSAA, the texture already has a value for this pixel; no depth match is needed.
  if (lighting.ScreenSpace.z <= 1.0) {
    return textureLoad(tex, clamp(pixel, vec2i(0), size), 0).r;
  }

  let lanes = array<vec2i, 4>(vec2i(0, 1), vec2i(1, 1), vec2i(1, 0), vec2i(0, 0));
  let lane = MSAAUtils_GetSampleIndex(positionSs, pixel);
  return textureLoad(tex, clamp(pixel + lanes[lane], vec2i(0), size), 0).r;
}

// DirectionalLightShadow::SampleScreenSpaceShadow: the contact shadow mask, 1 (no occlusion) for translucent
// surfaces or when the sun has none.
fn DirectionalLightShadow_SampleScreenSpaceShadow(positionSs: vec4f) -> f32 {
  if (!S_ENABLE_CONTACT_SHADOWS || frame.renderMode.y > 0.5 || lighting.ScreenSpace.y < 0.5) {
    return 1.0;
  }
  return MSAAUtils_SampleRed(g_tDirectionalLightScreenSpaceShadow, positionSs);
}

// Sun visibility at a camera-relative position, blending into the next cascade near each cascade's edge and out
// to unshadowed past the last, times the contact shadows.
fn DirectionalLightShadow_GetVisibilityWithOffset(positionWithOffsetWs: vec3f, normalWs: vec3f, positionSs: vec4f) -> f32 {
  let ssShadow = DirectionalLightShadow_SampleScreenSpaceShadow(positionSs);
  if (ssShadow <= 0.001) {
    return 0.0;
  }

  let count = DirectionalLightCascadeCount();
  if (count == 0 || u32(lighting.Sun.Params.w) == 0u) {
    return ssShadow;
  }

  let cascade = FindCascadeWithOffset(positionWithOffsetWs);
  if (cascade < 0) {
    return ssShadow;
  }

  var visibility = DirectionalLightShadow_SampleCascadeWithOffset(cascade, positionWithOffsetWs, normalWs, positionSs.xy);
  let weight = CascadeBlendWeight(cascade, positionWithOffsetWs);
  if (weight < 1.0) {
    let next = cascade + 1;
    var nextVisibility = 1.0;
    if (next < count) {
      nextVisibility = DirectionalLightShadow_SampleCascadeWithOffset(next, positionWithOffsetWs, normalWs, positionSs.xy);
    }
    visibility = mix(nextVisibility, visibility, weight);
  }

  return visibility * ssShadow;
}

// ---- Direct lighting (vr_lighting.fxc) ------------------------------------------------------------------------

// ---- Shadows/ProjectedShadow.hlsl ----------------------------------------------------------------------------

// ProjectedShadow::GetVisibility: a spot light's shadow map, PCF filtered and squared for a softer falloff.
fn ProjectedShadow_GetVisibility(shadowIndex: i32, positionWithOffsetWsIn: vec3f, normalWs: vec3f, screenPos: vec2f) -> f32 {
  let m = lighting.SpotShadows[shadowIndex].WorldToShadow;
  let params = lighting.SpotShadows[shadowIndex].Params;

  // A texel spans 2 * w * tan( cone ) / res. The u row is 0.5 * cot( cone ) * right plus the scale-bias's 0.5 * w, so
  // taking that out leaves the UV covered per world unit at unit depth: 0.5 * cot( cone ).
  let uvPerUnit = length(vec3f(m[0][0], m[1][0], m[2][0]) - 0.5 * vec3f(m[0][3], m[1][3], m[2][3]));
  let depthW = abs((m * vec4f(positionWithOffsetWsIn, 1.0)).w);
  let positionWithOffsetWs = ApplyShadowNormalOffset(positionWithOffsetWsIn, normalWs, depthW * params.x / uvPerUnit, params.y);

  let shadowPosition = m * vec4f(positionWithOffsetWs, 1.0);

  var pcfInput: ShadowPCFInput;
  pcfInput.Source = 1;
  pcfInput.Cascade = i32(params.z);
  pcfInput.ShadowPos = shadowPosition.xyz / shadowPosition.w;
  pcfInput.InvShadowMapRes = params.x;
  pcfInput.Bias = 0.0;
  pcfInput.Hardness = params.y;
  pcfInput.ScreenPos = screenPos;

  let visibility = SampleShadowPCF(pcfInput);
  return visibility * visibility;
}

// ---- Shadows/ProjectedShadowCube.hlsl ------------------------------------------------------------------------

// GetCubemapFace: the cube face a direction samples.
fn GetCubemapFace(lightDirection: vec3f) -> i32 {
  let a = abs(lightDirection);
  let maxCoord = max(a.x, max(a.y, a.z));
  if (maxCoord == a.x) {
    return select(1, 0, a.x == lightDirection.x);
  } else if (maxCoord == a.y) {
    return select(3, 2, a.y == lightDirection.y);
  }
  return select(5, 4, a.z == lightDirection.z);
}

const PCFDiscSamples5 = array<vec2f, 5>(
  vec2f(0.000000, 2.500000), vec2f(2.377641, 0.772542), vec2f(1.469463, -2.022543), vec2f(-1.469463, -2.022542), vec2f(-2.377641, 0.772543));

const PCFDiscSamples12 = array<vec2f, 12>(
  vec2f(0.000000, 2.500000), vec2f(1.767767, 1.767767), vec2f(2.500000, -0.000000), vec2f(1.767767, -1.767767),
  vec2f(-0.000000, -2.500000), vec2f(-1.767767, -1.767767), vec2f(-2.500000, 0.000000), vec2f(-1.767766, 1.767768),
  vec2f(-1.006119, -0.396207), vec2f(1.000015, 0.427335), vec2f(0.416807, -1.006577), vec2f(-0.408872, 1.024430));

const PCFDiscSamples29 = array<vec2f, 29>(
  vec2f(0.000000, 2.500000), vec2f(1.016842, 2.283864), vec2f(1.857862, 1.672826), vec2f(2.377641, 0.772542),
  vec2f(2.486305, -0.261321), vec2f(2.165063, -1.250000), vec2f(1.469463, -2.022543), vec2f(0.519779, -2.445369),
  vec2f(-0.519779, -2.445369), vec2f(-1.469463, -2.022542), vec2f(-2.165064, -1.250000), vec2f(-2.486305, -0.261321),
  vec2f(-2.377641, 0.772543), vec2f(-1.857862, 1.672827), vec2f(-1.016841, 2.283864), vec2f(0.091021, -0.642186),
  vec2f(0.698035, 0.100940), vec2f(0.959731, -1.169393), vec2f(-1.053880, 1.180380), vec2f(-1.479156, -0.606937),
  vec2f(-0.839488, -1.320002), vec2f(1.438566, 0.705359), vec2f(0.067064, -1.605197), vec2f(0.728706, 1.344722),
  vec2f(1.521424, -0.380184), vec2f(-0.199515, 1.590091), vec2f(-1.524323, 0.364010), vec2f(-0.692694, -0.086749),
  vec2f(-0.082476, 0.654088));

fn SampleShadowCube(cube: i32, direction: vec3f, compareDistance: f32) -> f32 {
  return textureSampleCompareLevel(g_tProjectedShadowCubes, ShadowDepthPCFSampler, direction, cube, compareDistance);
}

// ProjectedShadowCube::GetVisibility: a point light's shadow cube with hardware PCF over a disc around the direction
// to the light, squared since PCF alone is overly blurry.
fn ProjectedShadowCube_GetVisibility(shadowIndex: i32, positionWithOffsetWsIn: vec3f, normalWs: vec3f) -> f32 {
  let lightPosPacked = lighting.CubeShadows[shadowIndex].LightPosition;
  let params = lighting.CubeShadows[shadowIndex].Params;
  let lightPosition = lightPosPacked.xyz;
  let cube = i32(lightPosPacked.w);
  let invShadowMapRes = params.x;

  let positionWithOffsetWs = ApplyShadowNormalOffset(positionWithOffsetWsIn, normalWs, 2.0 * length(lightPosition - positionWithOffsetWsIn) * invShadowMapRes, params.y);

  let worldToLight = lightPosition - positionWithOffsetWs;
  let distance = length(worldToLight);
  let lightDirectionN = worldToLight / distance;

  let upReference = select(vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(lightDirectionN.z) < 0.999);
  var sideVector = normalize(cross(lightDirectionN, upReference));
  var upVector = cross(sideVector, lightDirectionN);
  let hardness = select(1.0, params.y, params.y > 0.0);
  let filterScale = 1.0 / hardness;

  // Bigger radius gives more blur.
  sideVector *= invShadowMapRes * filterScale;
  upVector *= invShadowMapRes * filterScale;

  let face = GetCubemapFace(lightDirectionN);
  let shadowPosition = lighting.CubeShadows[shadowIndex].Faces[face] * vec4f(positionWithOffsetWs, 1.0);
  let compareDistance = shadowPosition.z / shadowPosition.w;

  var shadowVisibility = 0.0;
  let quality = UserShadowFilterQuality();
  if (quality == 0) {
    shadowVisibility = SampleShadowCube(cube, lightDirectionN, compareDistance);
  } else if (quality == 1) {
    for (var i = 0; i < 5; i++) {
      let offset = PCFDiscSamples5[i];
      shadowVisibility += SampleShadowCube(cube, lightDirectionN + sideVector * offset.x + upVector * offset.y, compareDistance);
    }
    shadowVisibility /= 5.0;
  } else if (quality == 2) {
    for (var i = 0; i < 12; i++) {
      let offset = PCFDiscSamples12[i];
      shadowVisibility += SampleShadowCube(cube, lightDirectionN + sideVector * offset.x + upVector * offset.y, compareDistance);
    }
    shadowVisibility /= 12.0;
  } else {
    for (var i = 0; i < 29; i++) {
      let offset = PCFDiscSamples29[i];
      shadowVisibility += SampleShadowCube(cube, lightDirectionN + sideVector * offset.x + upVector * offset.y, compareDistance);
    }
    shadowVisibility /= 29.0;
  }

  // PCF is overly blurry, squaring gets us a tighter shadow.
  return saturate(shadowVisibility * shadowVisibility);
}

fn ComputeDirectLightingForLight(f: CombinerInput, lightIndex: u32, receiverNormalWs: vec3f, terms: ptr<function, LightingTerms_t>) {
  let diffuseExponent = ((1.0 - f.vRoughness) * 0.8) + 0.6;
  let dirType = lighting.Lights[lightIndex].DirectionType;
  let lightType = i32(dirType.w);

  var positionToLightRayWs = lighting.Lights[lightIndex].PositionRadius.xyz - f.vPositionWithOffsetWs;
  if (lightType == ${LightType.Directional}) {
    // No position, falloff or cone. SceneLighting bins none: a scene's one sun takes ComputeDirectionalLight.
    positionToLightRayWs = -dirType.xyz;
  }
  let distToLightSq = dot(positionToLightRayWs, positionToLightRayWs);
  let falloffParams = lighting.Lights[lightIndex].Falloff;
  if (lightType != ${LightType.Directional} && distToLightSq > falloffParams.w) {
    return;
  }

  let positionToCameraDirWs = normalize(-f.vPositionWithOffsetWs);
  let positionToLightDirWs = positionToLightRayWs * inverseSqrt(distToLightSq);
  let NdotL = ClampToPositive(dot(f.vNormalWs, positionToLightDirWs));
  if (NdotL <= 0.0) {
    return;
  }

  var lightMask = 1.0;
  if (lightType != ${LightType.Directional}) {
    let spotCones = lighting.Lights[lightIndex].SpotLightInnerOuterConeCosines;
    let coneToDirection = dot(positionToLightDirWs, -dirType.xyz) - spotCones.y;
    if (coneToDirection <= 0.0) {
      return;
    }
    let spotAtten = coneToDirection * spotCones.z;
    let falloff = CalculateDistanceFalloff(distToLightSq, falloffParams.x, falloffParams.y, falloffParams.z, 1.0);
    lightMask = falloff * spotAtten;
  }

  var shadowScalar = 1.0;
  let shadowIndex = i32(lighting.Lights[lightIndex].Shadow.x);
  if (S_ENABLE_LOCAL_SHADOWS && shadowIndex >= 0) {
    if (lightType == ${LightType.Point}) {
      shadowScalar = ProjectedShadowCube_GetVisibility(shadowIndex, f.vPositionWithOffsetWs, receiverNormalWs);
    } else if (lightType == ${LightType.Spot}) {
      shadowScalar = ProjectedShadow_GetVisibility(shadowIndex, f.vPositionWithOffsetWs, receiverNormalWs, f.vPositionSs.xy);
    }
  }

  // Directional lights use their own CSM shadow path: a binned directional light reads the sun's cascades (and
  // contact shadows), as in the engine.
  if (lightType == ${LightType.Directional} && DirectionalLightCascadeCount() > 0) {
    shadowScalar = DirectionalLightShadow_GetVisibilityWithOffset(f.vPositionWithOffsetWs, receiverNormalWs, f.vPositionSs);
  }

  // If we are shadowed, we can skip the rest of the lighting calculations.
  if (shadowScalar <= 0.0) {
    return;
  }

  let colorFlags = lighting.Lights[lightIndex].ColorFlags;
  let lightColor = colorFlags.rgb;
  let flags = u32(colorFlags.w);
  let t = ComputeDiffuseAndSpecularTerms((flags & LightFlags_DiffuseEnabled) != 0u, (flags & LightFlags_SpecularEnabled) != 0u, f, positionToLightDirWs, positionToCameraDirWs, diffuseExponent, NdotL);
  (*terms).vDiffuse += t.diffuse * shadowScalar * lightMask * lightColor;
  (*terms).vSpecular += t.specular * shadowScalar * lightMask * lightColor;
}

fn ComputeDirectionalLight(f: CombinerInput, receiverNormalWs: vec3f, terms: ptr<function, LightingTerms_t>) {
  if (lighting.Sun.Direction.w < 0.5) {
    return;
  }

  let positionToLightDirWs = -lighting.Sun.Direction.xyz;
  let NdotL = ClampToPositive(dot(f.vNormalWs, positionToLightDirWs));
  // Backfacing pixels receive zero direct diffuse/specular; skip PCF cascades, contact shadows and GGX completely.
  if (NdotL <= 0.0) {
    return;
  }

  let diffuseExponent = ((1.0 - f.vRoughness) * 0.8) + 0.6;
  let lightColor = lighting.Sun.Color.rgb;
  let positionToCameraDirWs = normalize(-f.vPositionWithOffsetWs);

  var shadowScalar = 1.0;
  if (DirectionalLightCascadeCount() > 0) {
    shadowScalar = DirectionalLightShadow_GetVisibilityWithOffset(f.vPositionWithOffsetWs, receiverNormalWs, f.vPositionSs);
  }

  if (shadowScalar <= 0.0) {
    return;
  }

  let t = ComputeDiffuseAndSpecularTerms(true, true, f, positionToLightDirWs, positionToCameraDirWs, diffuseExponent, NdotL);
  (*terms).vDiffuse += t.diffuse * shadowScalar * lightColor;
  (*terms).vSpecular += t.specular * shadowScalar * lightColor;
}

// Evaluate one clustered dynamic light from g_ClusterLights (light-binner.ts).
fn ComputeDirectLightingForClusterLight(f: CombinerInput, lightIndex: u32, receiverNormalWs: vec3f, terms: ptr<function, LightingTerms_t>) {
  let l = g_ClusterLights[lightIndex];
  let diffuseExponent = ((1.0 - f.vRoughness) * 0.8) + 0.6;
  let dirType = l.DirectionType;
  let lightType = i32(dirType.w);

  var positionToLightRayWs = l.PositionRadius.xyz - f.vPositionWithOffsetWs;
  if (lightType == ${LightType.Directional}) {
    positionToLightRayWs = -dirType.xyz;
  }
  let distToLightSq = dot(positionToLightRayWs, positionToLightRayWs);
  let falloffParams = l.Falloff;
  if (lightType != ${LightType.Directional} && distToLightSq > falloffParams.w) {
    return;
  }

  let positionToCameraDirWs = normalize(-f.vPositionWithOffsetWs);
  let positionToLightDirWs = positionToLightRayWs * inverseSqrt(distToLightSq);
  let NdotL = ClampToPositive(dot(f.vNormalWs, positionToLightDirWs));
  if (NdotL <= 0.0) {
    return;
  }

  var lightMask = 1.0;
  if (lightType != ${LightType.Directional}) {
    let spotCones = l.SpotLightInnerOuterConeCosines;
    let coneToDirection = dot(positionToLightDirWs, -dirType.xyz) - spotCones.y;
    if (coneToDirection <= 0.0) {
      return;
    }
    let spotAtten = coneToDirection * spotCones.z;
    let falloff = CalculateDistanceFalloff(distToLightSq, falloffParams.x, falloffParams.y, falloffParams.z, 1.0);
    lightMask = falloff * spotAtten;
  }

  var shadowScalar = 1.0;
  let shadowIndex = i32(l.Shadow.x);
  if (S_ENABLE_LOCAL_SHADOWS && shadowIndex >= 0) {
    if (lightType == ${LightType.Point}) {
      shadowScalar = ProjectedShadowCube_GetVisibility(shadowIndex, f.vPositionWithOffsetWs, receiverNormalWs);
    } else if (lightType == ${LightType.Spot}) {
      shadowScalar = ProjectedShadow_GetVisibility(shadowIndex, f.vPositionWithOffsetWs, receiverNormalWs, f.vPositionSs.xy);
    }
  }

  if (lightType == ${LightType.Directional} && DirectionalLightCascadeCount() > 0) {
    shadowScalar = DirectionalLightShadow_GetVisibilityWithOffset(f.vPositionWithOffsetWs, receiverNormalWs, f.vPositionSs);
  }

  if (shadowScalar <= 0.0) {
    return;
  }

  let colorFlags = l.ColorFlags;
  let lightColor = colorFlags.rgb;
  let flags = u32(colorFlags.w);
  let t = ComputeDiffuseAndSpecularTerms((flags & LightFlags_DiffuseEnabled) != 0u, (flags & LightFlags_SpecularEnabled) != 0u, f, positionToLightDirWs, positionToCameraDirWs, diffuseExponent, NdotL);
  (*terms).vDiffuse += t.diffuse * shadowScalar * lightMask * lightColor;
  (*terms).vSpecular += t.specular * shadowScalar * lightMask * lightColor;
}

// Compute the 1D cluster index for a fragment using reverse-Z infinite-far depth (matching light-binner.ts).
fn ClusterIndexForFragment(positionSs: vec4f) -> u32 {
  let counts = vec3u(g_ClusterParams.counts.xyz);
  let uv = saturate(positionSs.xy / max(g_ClusterParams.screenAndCap.xy, vec2f(1.0)));
  let cx = min(u32(uv.x * g_ClusterParams.counts.x), counts.x - 1u);
  let cy = min(u32(uv.y * g_ClusterParams.counts.y), counts.y - 1u);
  let zNear = g_ClusterParams.zParams.z;
  let linearZ = clamp(zNear / max(positionSs.z, 1e-7), zNear, g_ClusterParams.zParams.w);
  let sliceF = floor(g_ClusterParams.zParams.x * log(linearZ) + g_ClusterParams.zParams.y);
  let cz = u32(clamp(i32(sliceF), 0, i32(counts.z) - 1));
  return (cz * counts.y + cy) * counts.x + cx;
}

// The sun and every dynamic light. Takes the shadow receiver normal from derivatives: uniform control flow only.
fn ComputeDirectLighting(terms: ptr<function, LightingTerms_t>, f: CombinerInput) {
  (*terms).vDiffuse = vec3f(0.0);
  (*terms).vSpecular = vec3f(0.0);
  (*terms).vTransmissive = vec3f(0.0);

  let receiverNormalWs = ComputeShadowReceiverNormal(f.vPositionWithOffsetWs);
  ComputeDirectionalLight(f, receiverNormalWs, terms);

  let activeLightCap = u32(g_ClusterParams.screenAndCap.w);
  if (activeLightCap > 0u) {
    let totalLights = u32(g_ClusterParams.invCounts.w);
    if (totalLights > 0u) {
      let clusterIdx = ClusterIndexForFragment(f.vPositionSs);
      let slotStride = u32(g_ClusterParams.screenAndCap.z);
      let count = min(g_ClusterCounts[clusterIdx], min(activeLightCap, slotStride));
      let base = clusterIdx * slotStride;
      for (var i = 0u; i < count; i++) {
        let lightIndex = g_ClusterIndices[base + i];
        if (lightIndex < totalLights) {
          ComputeDirectLightingForClusterLight(f, lightIndex, receiverNormalWs, terms);
        }
      }
    }
  } else {
    let count = u32(lighting.Counts.x);
    for (var i = 0u; i < count; i++) {
      ComputeDirectLightingForLight(f, i, receiverNormalWs, terms);
    }
  }
}

// ---- Environment maps (vr_environment_map.fxc, common/classes/EnvMap.hlsl) -----------------------------------

fn EnvMapNumLevels() -> f32 {
  return lighting.EnvMap.Params.x;
}

fn EnvMapWorldToLocalPosition(positionWithOffsetWs: vec3f) -> vec3f {
  let p = vec4f(positionWithOffsetWs, 1.0);
  return vec3f(dot(lighting.EnvMap.WorldToLocal[0], p), dot(lighting.EnvMap.WorldToLocal[1], p), dot(lighting.EnvMap.WorldToLocal[2], p));
}

fn EnvMapWorldToLocalDirection(directionWs: vec3f) -> vec3f {
  return vec3f(dot(lighting.EnvMap.WorldToLocal[0].xyz, directionWs), dot(lighting.EnvMap.WorldToLocal[1].xyz, directionWs), dot(lighting.EnvMap.WorldToLocal[2].xyz, directionWs));
}

fn EnvMapFeathering() -> f32 {
  return lighting.EnvMap.Color.w;
}

// flLevel is 0-1 across the mip chain: engine samples sqrt(roughness) for specular and 1 for diffuse.
fn SampleEnvironmentMapLevel(reflectionDirWs: vec3f, level: f32) -> vec3f {
  return textureSampleLevel(g_tEnvMap, g_sTrilinearClamp, reflectionDirWs, level * EnvMapNumLevels()).rgb * lighting.EnvMap.Color.rgb;
}

// Parallax correction: where the reflection ray leaves the envmap's box.
fn CubeMapBoxProjection(reflectionCubemapLocal: vec3f, positionCubemapLocalIn: vec3f, boxMins: vec3f, boxMaxs: vec3f) -> vec3f {
  let positionCubemapLocal = clamp(positionCubemapLocalIn, boxMins, boxMaxs);
  let intersectA = (boxMaxs - positionCubemapLocal) / reflectionCubemapLocal;
  let intersectB = (boxMins - positionCubemapLocal) / reflectionCubemapLocal;
  var intersect = max(intersectA, intersectB);
  intersect = select(vec3f(3.402823466e+38), intersect, reflectionCubemapLocal != vec3f(0.0));
  let distance = min(intersect.x, min(intersect.y, intersect.z));
  return positionCubemapLocal + reflectionCubemapLocal * distance;
}

fn CalcParallaxReflectionCubemapLocal(positionWithOffsetWs: vec3f, normalWs: vec3f) -> vec3f {
  let reflectionWs = reflect(normalize(positionWithOffsetWs), normalWs);
  return CubeMapBoxProjection(EnvMapWorldToLocalDirection(reflectionWs), EnvMapWorldToLocalPosition(positionWithOffsetWs), lighting.EnvMap.BoxMins.xyz, lighting.EnvMap.BoxMaxs.xyz);
}

// Signed distance into the envmap's box (positive inside), with the engine's half-unit edge offset.
fn EnvMapBoxDistance(positionWithOffsetWs: vec3f) -> f32 {
  let cubePos = EnvMapWorldToLocalPosition(positionWithOffsetWs);
  let mins = lighting.EnvMap.BoxMins.xyz;
  let maxs = lighting.EnvMap.BoxMaxs.xyz;
  let intersectA = min(cubePos - mins, maxs - cubePos);
  let intersectB = min(cubePos - maxs, mins - cubePos);
  return min(min(intersectA.x, min(intersectA.y, intersectA.z)), min(-intersectB.x, -min(intersectB.y, intersectB.z))) + 0.5;
}

// EnvMap::From: the specular envmap colour for a surface (no BRDF applied). WorldPosition is absolute.
fn EnvMap_From(worldPosition: vec3f, positionSs: vec4f, worldNormal: vec3f, roughness: vec2f) -> vec3f {
  if (lighting.Counts.y < 0.5) {
    return vec3f(0.0);
  }
  let positionWithOffsetWs = worldPosition - CameraPositionWs();
  let distance = EnvMapBoxDistance(positionWithOffsetWs);
  if (distance + max(EnvMapFeathering(), 0.0) < 0.0) {
    return vec3f(0.0);
  }
  let level = sqrt(roughness);
  let parallax = CalcParallaxReflectionCubemapLocal(positionWithOffsetWs, worldNormal);
  let normalLocal = normalize(EnvMapWorldToLocalDirection(worldNormal));
  let normalWarp = normalize(mix(parallax, normalLocal, level.x));
  return SampleEnvironmentMapLevel(normalWarp, level.x);
}

// AmbientLight::From: diffuse ambient for a normal, the roughest envmap mip blended with the flat ambient colour.
fn AmbientLight_From(worldPosition: vec3f, positionSs: vec4f, worldNormal: vec3f) -> vec3f {
  var ambient = vec3f(0.0);
  if (lighting.Counts.y >= 0.5) {
    let positionWithOffsetWs = worldPosition - CameraPositionWs();
    let distance = EnvMapBoxDistance(positionWithOffsetWs);
    if (distance + max(EnvMapFeathering(), 0.0) >= 0.0) {
      ambient = SampleEnvironmentMapLevel(EnvMapWorldToLocalDirection(worldNormal), 1.0);
    }
  }
  return mix(ambient, lighting.AmbientLightColor.rgb, lighting.AmbientLightColor.a);
}

// DynamicReflections::IsEnabled: whether this view traced screen-space reflections.
// Disabled in the translucent/refraction pass (frame.renderMode.y > 0.5) where binding 6 may hold the HDR scene copy.
fn DynamicReflections_IsEnabled() -> bool {
  return S_ENABLE_SSR && lighting.ScreenSpace.x > 0.5 && frame.renderMode.y < 0.5;
}

// DynamicReflections::Sample (common/classes/DynamicReflections.hlsl): screen-space reflections, rgb colour and a
// confidence in a, at mip roughness * (levels - 1) for rougher surfaces. screenPosition is in pixels.
fn DynamicReflections_Sample(screenPosition: vec2f, roughness: f32) -> vec4f {
  if (!DynamicReflections_IsEnabled()) {
    return vec4f(0.0);
  }

  let levels = f32(textureNumLevels(g_tDynamicReflections));
  let level = roughness * (levels - 1.0);
  var reflection = textureSampleLevel(g_tDynamicReflections, g_sTrilinearClamp, screenPosition * frame.viewport.zw, level);

  // SSR stores premultiplied colour so misses don't darken the mip chain.
  reflection = vec4f(reflection.rgb / max(reflection.a, 1e-4), reflection.a);
  // The lit frame becomes next frame's SSR source: keep it finite.
  let nan = (bitcast<vec4u>(reflection) & vec4u(0x7fffffffu)) > vec4u(0x7f800000u);
  return select(min(reflection, vec4f(65504.0)), vec4f(0.0), nan);
}

// Sample the captured HDR background (opaque + sky + non-refractive translucent + optional editor grid) for
// screen-space refraction. Only valid in shaders/combos marked needsSceneColor: true, where binding 6 holds the live
// HDR scene copy.
fn SceneColor_Sample(uv: vec2f) -> vec3f {
  let clampedUv = clamp(uv, vec2f(0.001), vec2f(0.999));
  let sample = textureSampleLevel(g_tDynamicReflections, g_sTrilinearClamp, clampedUv, 0.0).rgb;
  let nan = (bitcast<vec3u>(sample) & vec3u(0x7fffffffu)) > vec3u(0x7f800000u);
  return select(clamp(sample, vec3f(0.0), vec3f(65504.0)), vec3f(0.0), nan);
}

// ---- common/GBuffer.hlsl ----

// the engine's S_MODE_DEPTH: set on the depth-normals prepass pipeline, so the compiler drops the lighting code and every
// texture sample only the lit output reads. The frame's renderMode.x keeps working for pipelines without it.
override S_MODE_DEPTH: bool = false;

// DepthNormals::WantsDepthNormals: the depth-normals prepass (S_MODE_DEPTH) is drawing.
fn DepthNormals_WantsDepthNormals() -> bool {
  return S_MODE_DEPTH || frame.renderMode.x > 0.5;
}

// Shared MRT fragment output for opaque shaders writing HDR color (@location(0)) and rgb10a2unorm normals/roughness
// (@location(1)) in one forward pass, eliminating the duplicate High/Ultra depth-normals prepass.
struct FragMrtOut {
  @location(0) color: vec4f,
  @location(1) normals: vec4f,
};

// Octahedral encode a unit world normal into [0, 1]^2 for 10-bit unorm RG storage in rgb10a2unorm.
fn PackOctNormal(normal: vec3f) -> vec2f {
  let n = NormalizeSafe(normal);
  let invL1 = 1.0 / max(abs(n.x) + abs(n.y) + abs(n.z), 1e-8);
  var p = n.xy * invL1;
  if (n.z < 0.0) {
    p = (1.0 - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  }
  return saturate(p * 0.5 + 0.5);
}

// Octahedral decode [0, 1]^2 RG storage back to a unit world normal.
fn UnpackOctNormal(encoded: vec2f) -> vec3f {
  let e = encoded * 2.0 - 1.0;
  var n = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  let t = saturate(-n.z);
  n = vec3f(n.xy + select(vec2f(t), vec2f(-t), n.xy >= vec2f(0.0)), n.z);
  return normalize(n);
}

// Pack world normal + roughness into rgb10a2unorm: RG = 10-bit octahedral normal, B = 10-bit roughness, A = 1.0 (valid).
fn PackNormalsRoughness(normal: vec3f, roughness: f32) -> vec4f {
  return vec4f(PackOctNormal(normal), saturate(roughness), 1.0);
}

// DepthNormals::Output: the G-buffer texel in rgb10a2unorm layout (rg octahedral normal, b roughness, a 1.0 valid).
// Cleared pixels hold (0, 0, 1, 0) so a < 0.5 marks unwritten/invalid pixels (Normals_Sample rebuilds from depth and
// Roughness_Sample returns 1.0).
fn DepthNormals_Output(normal: vec3f, roughness: f32, opacity: f32) -> vec4f {
  return PackNormalsRoughness(normal, roughness);
}

// ---- Indirect lighting (vr_lighting.fxc CalculateIndirectLighting, no lightmaps, probes or DDGI) ---------------

fn CalculateIndirectLighting(terms: ptr<function, LightingTerms_t>, f: CombinerInput) {
  let normalWs = f.vNormalWs;
  let roughness = f.vRoughness;
  let isotropicRoughness = IsotropicRoughnessFromAnisotropicRoughness(roughness);
  let positionToCameraDirWs = normalize(-f.vPositionWithOffsetWs);
  let NdotV = ClampToPositive(dot(positionToCameraDirWs, normalWs));

  // No baked lighting: flat ambient, later blended with the envmap's diffuse by AmbientLightColor.a.
  (*terms).vIndirectDiffuse = mix(vec3f(1.0), lighting.AmbientLightColor.rgb, lighting.AmbientLightColor.a);

  var cubeMapTexelDiffuse = vec3f(0.0);
  var cubeMapTexelSpecular = vec3f(0.0);
  let level = sqrt(roughness);

  let brdfFactor = CalcBRDFReflectionFactor(NdotV, isotropicRoughness, f.vSpecularColor);

  if (lighting.Counts.y >= 0.5) {
    var distAccumulated = 0.0;
    let distance = EnvMapBoxDistance(f.vPositionWithOffsetWs);
    let feathering = EnvMapFeathering();
    if (distance + max(feathering, 0.0) >= 0.0) {
      let normalCubemapLocal = normalize(EnvMapWorldToLocalDirection(normalWs));
      let parallaxReflection = CalcParallaxReflectionCubemapLocal(f.vPositionWithOffsetWs, normalWs);

      let normalWarp = normalize(mix(parallaxReflection, normalCubemapLocal, level.x));
      let cubeMapTexel = SampleEnvironmentMapLevel(normalWarp, level.x) * brdfFactor;
      cubeMapTexelSpecular = mix(cubeMapTexelSpecular, cubeMapTexel, 1.0 - distAccumulated);

      if (lighting.AmbientLightColor.w < 0.999) {
        let diffuseTexel = SampleEnvironmentMapLevel(normalCubemapLocal, 1.0);
        cubeMapTexelDiffuse = mix(cubeMapTexelDiffuse, diffuseTexel, 1.0 - distAccumulated);
      }
      distAccumulated += RemapValClamped(distance, min(-feathering, 0.0), max(-feathering, 0.0), 0.0, 1.0);
    }
  }

  // Dynamic reflections over the envmap, by their confidence; rough surfaces (>= 0.55) skip the 2K texture fetch.
  if (DynamicReflections_IsEnabled() && isotropicRoughness < 0.55) {
    let dynamicReflection = DynamicReflections_Sample(f.vPositionSs.xy, level.x);
    let compositeConfidence = dynamicReflection.a;
    let reflected = dynamicReflection.rgb * brdfFactor;
    cubeMapTexelSpecular = mix(cubeMapTexelSpecular, reflected, compositeConfidence);
  }

  (*terms).vIndirectSpecular += cubeMapTexelSpecular;
  (*terms).vIndirectDiffuse = mix(cubeMapTexelDiffuse, (*terms).vIndirectDiffuse, lighting.AmbientLightColor.w);
  (*terms).vTransmissive += f.vTransmissiveMask * (*terms).vIndirectDiffuse;
}

// Jimenez et al. 2016 multi-bounce AO.
fn CalculateDiffuseAmbientOcclusion(f: CombinerInput, terms: LightingTerms_t) -> vec3f {
  var ao = min(f.flAmbientOcclusion, sqrt(terms.flBakedAmbientOcclusion));
  ao = min(terms.flDynamicAmbientOcclusion, ao);
  let albedo = f.vDiffuseColor;
  let a = 2.0404 * albedo - 0.3324;
  let b = -4.7951 * albedo + 0.6417;
  let c = 2.7552 * albedo + 0.6903;
  return max(vec3f(ao), ((ao * a + b) * ao + c) * ao);
}

fn CalculateSpecularAmbientOcclusion(f: CombinerInput, terms: LightingTerms_t) -> vec3f {
  var ao = min(f.flAmbientOcclusion, terms.flBakedAmbientOcclusion);
  ao = min(terms.flDynamicAmbientOcclusion, ao);
  return vec3f(ao);
}

// ---- common/classes/Fog.hlsl (distance and height fog; volumetric fog is a post process) ----------------------

fn Fog_CalculateDistanceOpacity(ray: vec3f) -> f32 {
  let fog = lighting.Fog;
  if (fog.FogControl.y <= 0.0) {
    return 0.0;
  }
  let distance = length(ray);
  var opacity: f32;
  if (fog.FogControl.z > 0.5) {
    opacity = 1.0 - exp(-min(max(0.0, distance - fog.FogDistance.x) / fog.FogDistance.w, 80.0));
  } else {
    let range = fog.FogDistance.y - fog.FogDistance.x;
    let inverseRange = select(1000.0, 1.0 / range, range != 0.0);
    opacity = pow(saturate((distance - fog.FogDistance.x) * inverseRange), fog.FogDistance.z);
  }
  return min(opacity, fog.FogControl.y);
}

fn Fog_CalculateHeightOpacity(height: f32) -> f32 {
  let fog = lighting.Fog;
  if (fog.FogControl.w <= 0.0 || fog.FogHeightColor.a <= 0.0) {
    return 0.0;
  }
  let gradient = select(saturate(1.0 - (height - fog.FogHeight.x) / fog.FogHeight.y), select(0.0, 1.0, height <= fog.FogHeight.x), fog.FogHeight.y == 0.0);
  return pow(gradient, fog.FogHeight.z) * fog.FogHeightColor.a * fog.FogControl.w;
}

// Fog::Calculate: straight-alpha fog colour and opacity for a surface.
fn Fog_Calculate(worldPosition: vec3f) -> vec4f {
  let fog = lighting.Fog;
  if (fog.FogColor.w <= 0.0) {
    return vec4f(0.0);
  }
  let ray = worldPosition - CameraPositionWs();
  let distanceOpacity = Fog_CalculateDistanceOpacity(ray);
  let heightOpacity = Fog_CalculateHeightOpacity(worldPosition.z);
  let opacity = distanceOpacity + heightOpacity * (1.0 - distanceOpacity);
  if (opacity <= 0.0) {
    return vec4f(0.0);
  }
  let color = (fog.FogColor.rgb * distanceOpacity + fog.FogHeightColor.rgb * heightOpacity * (1.0 - distanceOpacity)) / opacity;
  return vec4f(color, opacity * fog.FogColor.w);
}

// Compile-time toggle overridden to false by shader-registry.ts for shaders with fog: false.
const S_INLINE_OPAQUE_VOLUMETRIC_FOG: bool = true;

// CalculateVolumetricFog: the froxel volume at a surface, in-scattered light in rgb and transmittance in a, with the
// quadratic slice lookup and slice-space dither. Applied inline on both opaque (when S_INLINE_OPAQUE_VOLUMETRIC_FOG)
// and translucent surfaces, avoiding a separate 1x->4x MSAA fog composite round-trip.
fn Fog_CalculateVolumetric(worldPosition: vec3f, screenPosition: vec2f) -> vec4f {
  if (!S_ENABLE_VOLUMETRIC_FOG) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let params = lighting.VolumetricFog;
  if (params.w < 0.5) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  if (frame.renderMode.y < 0.5 && !S_INLINE_OPAQUE_VOLUMETRIC_FOG) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }

  let clip = frame.viewProj * vec4f(worldPosition - CameraPositionWs(), 1.0);
  let distNorm = saturate(clip.w * params.x);
  let ditherMask = 1.0 - smoothstep(0.90, 0.995, distNorm);
  let noise = fract(52.9829189 * fract(dot(floor(screenPosition) + 0.5, vec2f(0.06711056, 0.00583715))));
  let w = saturate(sqrt(distNorm) + (noise - 0.5) * params.z * ditherMask);
  let uvw = vec3f(screenPosition * frame.viewport.zw, w);
  return textureSampleLevel(g_tVolumetricFog, g_sTrilinearClamp, uvw, 0.0);
}

// ApplyVolumetricFog for sky pixels (far plane, w = 1.0, ditherMask = 0.0): matches the previous fog apply pass
// identically while running inline in the sky pass with zero extra MSAA passes.
fn Fog_ApplySkyVolumetric(color: vec4f, screenPosition: vec2f) -> vec4f {
  if (!S_ENABLE_VOLUMETRIC_FOG) {
    return color;
  }
  let params = lighting.VolumetricFog;
  if (params.w < 0.5) {
    return color;
  }
  let fog = textureSampleLevel(g_tVolumetricFog, g_sTrilinearClamp, vec3f(screenPosition * frame.viewport.zw, 1.0), 0.0);
  let weight = saturate(color.a);
  return vec4f(color.rgb * mix(1.0, fog.a, weight) + fog.rgb * weight, color.a);
}

// ApplyVolumetricFog: the surface seen through the fog between it and the camera.
fn Fog_ApplyVolumetric(color: vec3f, worldPosition: vec3f, screenPosition: vec2f) -> vec3f {
  let fog = Fog_CalculateVolumetric(worldPosition, screenPosition);
  return color * fog.a + fog.rgb;
}

// Fog::Apply: distance and height fog, then volumetric fog.
fn Fog_Apply(worldPosition: vec3f, screenPosition: vec2f, color: vec3f) -> vec3f {
  let fog = Fog_Calculate(worldPosition);
  return Fog_ApplyVolumetric(mix(color, fog.rgb, fog.a), worldPosition, screenPosition);
}

// Fog::Transmittance, for additive materials: how much of the surface survives the analytic and volumetric fog.
fn Fog_Transmittance(worldPosition: vec3f, screenPosition: vec2f) -> f32 {
  return (1.0 - Fog_Calculate(worldPosition).a) * Fog_CalculateVolumetric(worldPosition, screenPosition).a;
}

// ---- common/shadingmodel.hlsl ---------------------------------------------------------------------------------

fn ShadingModelStandard_MaterialToCombinerInput(m: Material) -> CombinerInput {
  var o = PS_InitFinalCombiner();
  o.vPositionWithOffsetWs = m.WorldPositionWithOffset;
  o.vPositionWs = m.WorldPosition;
  o.vPositionSs = m.ScreenPosition;
  o.vNormalWs = m.Normal;
  o.vNormalTs = NormalWorldToTangent(m.Normal, m.WorldTangentU, m.WorldTangentV, m.GeometricNormal);
  o.vTangentUWs = m.WorldTangentU;
  o.vTangentVWs = m.WorldTangentV;
  o.vRoughness = vec2f(m.Roughness);
  o.vEmissive = m.Emission;
  o.flAmbientOcclusion = m.AmbientOcclusion;
  o.vTransmissiveMask = m.Transmission;
  o.flOpacity = m.Opacity;
  o.vLightmapUV = m.LightmapUV;
  o.vTextureCoords = m.TextureCoords;
  o = CalculateDiffuseAndSpecularFromAlbedoAndMetalness(o, m.Albedo, m.Metalness);
  o.vRoughness = AdjustRoughnessByGeometricNormal(o.vRoughness, o.vNormalWs);
  return o;
}

// ShadingModelStandard::Shade: direct + indirect lighting, AO, emission and fog. Uniform control flow only.
fn ShadingModelStandard_Shade(m: Material) -> vec4f {
  return ShadingModelStandard_ShadeAO(m, 0.0, 1.0);
}

// Shade with explicit direct-light AO weights (FinalCombinerInput flAmbientOcclusionDirectDiffuse / Specular): how
// much the material's AO also darkens direct diffuse and direct specular. Shade uses the engine's defaults, 0 and 1.
fn ShadingModelStandard_ShadeAO(m: Material, aoDirectDiffuse: f32, aoDirectSpecular: f32) -> vec4f {
  // The depth-normals prepass wants the surface, not its lighting (a uniform branch).
  if (DepthNormals_WantsDepthNormals()) {
    return DepthNormals_Output(m.Normal, m.Roughness, m.Opacity);
  }

  var terms = InitLightingTerms();
  var f = ShadingModelStandard_MaterialToCombinerInput(m);
  f.flAmbientOcclusionDirectDiffuse = aoDirectDiffuse;
  f.flAmbientOcclusionDirectSpecular = aoDirectSpecular;

  ComputeDirectLighting(&terms, f);
  CalculateIndirectLighting(&terms, f);

  let diffuseAO = CalculateDiffuseAmbientOcclusion(f, terms);
  terms.vIndirectDiffuse *= diffuseAO;
  terms.vDiffuse *= mix(vec3f(1.0), diffuseAO, f.flAmbientOcclusionDirectDiffuse);

  let specularAO = CalculateSpecularAmbientOcclusion(f, terms);
  terms.vIndirectSpecular *= specularAO;
  terms.vSpecular *= mix(vec3f(1.0), specularAO, f.flAmbientOcclusionDirectSpecular);

  let diffuse = ((terms.vDiffuse + terms.vIndirectDiffuse) * f.vDiffuseColor) + f.vEmissive;
  let specular = terms.vSpecular + terms.vIndirectSpecular;
  var color = vec4f(diffuse + specular, m.Opacity);
  color = vec4f(Fog_Apply(m.WorldPosition, m.ScreenPosition.xy, color.rgb), color.a);
  return color;
}
`;
