import { lazyComputePipelines, lazyRenderPipelines, shaderModules, type LazyPipelines } from "../pipeline-cache.ts";
import type { Scene } from "../../core/scene.ts";
import { Vector3 } from "../../math/vector3.ts";
import type { Rotation } from "../../math/rotation.ts";
import type { TextureCache } from "../textures.ts";
import { AmbientLight, DirectionalLight, SkyBox2D } from "../../components/rendering.ts";
import { VolumetricFogVolume } from "../../components/post-processing.ts";
import { skyTexturePath } from "../lighting.ts";
import { POST_HDR_FORMAT } from "./gpu.ts";
import { POST_PRELUDE_WGSL } from "./wgsl.ts";

/** Froxel grid size; the engine's native `volume_fog_*` defaults (240 x 160 x 64). */
export const VOLUMETRIC_FOG_FROXELS_X = 240;
export const VOLUMETRIC_FOG_FROXELS_Y = 160;
export const VOLUMETRIC_FOG_FROXELS_Z = 64;
const FROXELS_X = VOLUMETRIC_FOG_FROXELS_X;
const FROXELS_Y = VOLUMETRIC_FOG_FROXELS_Y;
const FROXELS_Z = VOLUMETRIC_FOG_FROXELS_Z;

/** Idle frames with no visible fog volumes before releasing the 19.6 MB 3D fog texture (Borealis `IdleFramesBeforeRelease`). */
export const VOLUMETRIC_FOG_IDLE_FRAMES_BEFORE_RELEASE = 100;

/** Fog volumes the shader reads (engine allows 128; Vast uses one). */
const MAX_VOLUMES = 64;

/** Floats per volume in the storage buffer. */
const VOLUME_FLOATS = 28;

/** Projected XY froxel rectangle `[minX, maxX) x [minY, maxY)`. */
export interface FroxelBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/**
 * Frustum-cull one oriented fog volume OBB against the camera frustum (clipped to `drawDist`) and return its tight
 * projected XY froxel bounds, or `null` when completely outside the view or beyond `drawDist`.
 */
export function projectFogVolumeBounds(
  originRelX: number,
  originRelY: number,
  originRelZ: number,
  r0x: number, r0y: number, r0z: number,
  r1x: number, r1y: number, r1z: number,
  r2x: number, r2y: number, r2z: number,
  localCenterX: number, localCenterY: number, localCenterZ: number,
  halfX: number, halfY: number, halfZ: number,
  fwdX: number, fwdY: number, fwdZ: number,
  rightX: number, rightY: number, rightZ: number,
  upX: number, upY: number, upZ: number,
  tanX: number,
  tanY: number,
  drawDist: number,
  out: FroxelBounds,
): boolean {
  // OBB world center relative to camera: originRel + localCenter.x * row0 + localCenter.y * row1 + localCenter.z * row2.
  const crx = originRelX + localCenterX * r0x + localCenterY * r1x + localCenterZ * r2x;
  const cry = originRelY + localCenterX * r0y + localCenterY * r1y + localCenterZ * r2y;
  const crz = originRelZ + localCenterX * r0z + localCenterY * r1z + localCenterZ * r2z;

  // Camera-space center (x right, y up, z forward).
  const cx = crx * rightX + cry * rightY + crz * rightZ;
  const cy = crx * upX + cry * upY + crz * upZ;
  const cz = crx * fwdX + cry * fwdY + crz * fwdZ;

  // Scaled OBB half-axes in camera space.
  const axx = halfX * (r0x * rightX + r0y * rightY + r0z * rightZ);
  const axy = halfX * (r0x * upX + r0y * upY + r0z * upZ);
  const axz = halfX * (r0x * fwdX + r0y * fwdY + r0z * fwdZ);

  const ayx = halfY * (r1x * rightX + r1y * rightY + r1z * rightZ);
  const ayy = halfY * (r1x * upX + r1y * upY + r1z * upZ);
  const ayz = halfY * (r1x * fwdX + r1y * fwdY + r1z * fwdZ);

  const azx = halfZ * (r2x * rightX + r2y * rightY + r2z * rightZ);
  const azy = halfZ * (r2x * upX + r2y * upY + r2z * upZ);
  const azz = halfZ * (r2x * fwdX + r2y * fwdY + r2z * fwdZ);

  const ez = Math.abs(axz) + Math.abs(ayz) + Math.abs(azz);
  const minZ = cz - ez;
  const maxZ = cz + ez;
  if (maxZ <= 0 || minZ >= drawDist)
    return false;

  // Frustum side plane tests (inward normals in camera space):
  // Left:  (+1, 0, tanX)
  if (cx + cz * tanX + Math.abs(axx + axz * tanX) + Math.abs(ayx + ayz * tanX) + Math.abs(azx + azz * tanX) < 0)
    return false;
  // Right: (-1, 0, tanX)
  if (-cx + cz * tanX + Math.abs(-axx + axz * tanX) + Math.abs(-ayx + ayz * tanX) + Math.abs(-azx + azz * tanX) < 0)
    return false;
  // Bottom: (0, +1, tanY)
  if (cy + cz * tanY + Math.abs(axy + axz * tanY) + Math.abs(ayy + ayz * tanY) + Math.abs(azy + azz * tanY) < 0)
    return false;
  // Top: (0, -1, tanY)
  if (-cy + cz * tanY + Math.abs(-axy + axz * tanY) + Math.abs(-ayy + ayz * tanY) + Math.abs(-azy + azz * tanY) < 0)
    return false;

  // Volume straddles or encloses the camera near plane: cover the full froxel XY grid conservatively.
  if (minZ <= 0.05) {
    out.minX = 0;
    out.minY = 0;
    out.maxX = FROXELS_X;
    out.maxY = FROXELS_Y;
    return true;
  }

  // All 8 OBB corners lie strictly in front of the camera: project to tight froxel XY bounds.
  let minFx = Infinity;
  let maxFx = -Infinity;
  let minFy = Infinity;
  let maxFy = -Infinity;
  const invTanX = 1 / Math.max(tanX, 1e-6);
  const invTanY = 1 / Math.max(tanY, 1e-6);

  for (let mask = 0; mask < 8; mask++) {
    const sx = (mask & 1) ? 1 : -1;
    const sy = (mask & 2) ? 1 : -1;
    const sz = (mask & 4) ? 1 : -1;
    const px = cx + sx * axx + sy * ayx + sz * azx;
    const py = cy + sx * axy + sy * ayy + sz * azy;
    const pz = cz + sx * axz + sy * ayz + sz * azz;
    const invZ = 1 / pz;
    const fx = (px * invZ * invTanX * 0.5 + 0.5) * FROXELS_X;
    const fy = (0.5 - py * invZ * invTanY * 0.5) * FROXELS_Y;
    if (fx < minFx) minFx = fx;
    if (fx > maxFx) maxFx = fx;
    if (fy < minFy) minFy = fy;
    if (fy > maxFy) maxFy = fy;
  }

  // Expand by 1 froxel for bilinear lookup safety and clamp to grid bounds.
  const minX = Math.max(0, Math.min(FROXELS_X, Math.floor(minFx) - 1));
  const maxX = Math.max(0, Math.min(FROXELS_X, Math.ceil(maxFx) + 1));
  const minY = Math.max(0, Math.min(FROXELS_Y, Math.floor(minFy) - 1));
  const maxY = Math.max(0, Math.min(FROXELS_Y, Math.ceil(maxFy) + 1));
  if (minX >= maxX || minY >= maxY)
    return false;

  out.minX = minX;
  out.minY = minY;
  out.maxX = maxX;
  out.maxY = maxY;
  return true;
}

/**
 * Builds the froxel fog volume: for each of the 240 x 160 view columns, march 64 linear depth slices from the
 * camera to the draw distance, accumulating in-scattered light and transmittance. The density, slice layout,
 * fade-in and scattering scale follow the engine's managed port of the native fog
 * (`engine/Sandbox.SceneRenderer/Pipeline/Fog/VolumetricFog.cs`, MIT). `cs_volumetric_fog.shader` itself only
 * ships compiled, so the lighting is fitted to the engine captures (reference captures): sunlight with a
 * normalized Henyey-Greenstein phase (g 0.15), unshadowed as `FogMode.WithoutShadows`, scaled by the sun's
 * `FogStrength`, plus the sky's average radiance as indirect light. Extinction is `Strength * 0.0022` per unit,
 * which the captures confirm. Single scattering, no temporal reprojection or jitter.
 */
const FOG_FROXELS_WGSL = /* wgsl */ `
struct FogParams {
  // xyz: camera-relative ray (unit forward depth) through the top-left froxel column; w: volume count.
  corner: vec4f,
  // xyz: ray step per column; w: near slice depth.
  dx: vec4f,
  // xyz: ray step per row; w: depth range covered by the slices.
  dy: vec4f,
  // x: fade-in scale, y: fade-in bias, z: scattering, w: phase anisotropy g.
  fade: vec4f,
  // xyz: direction sunlight travels, w: sun fog strength.
  sun: vec4f,
  sunColor: vec4f,
  // rgb: sky tint, w: indirect strength (0 without a sky).
  ambient: vec4f,
  // xy: dispatch origin (minX, minY); zw: dispatch exclusive max (maxX, maxY).
  dispatchBounds: vec4u,
  // xy: active lit froxels min (minX, minY); zw: active lit froxels exclusive max (maxX, maxY).
  litBounds: vec4u,
};

struct FogVolume {
  // xyz: volume origin relative to the camera, w: 1 for spheres.
  origin: vec4f,
  // World to volume rotation rows.
  row0: vec4f,
  row1: vec4f,
  row2: vec4f,
  // xyz: precomputed local box center, w: strength.
  centerStrength: vec4f,
  // xyz: precomputed 1 / max(localHalfSize, 1e-3), w: falloff exponent.
  invHalfFalloff: vec4f,
  color: vec4f,
};

@group(0) @binding(0) var<uniform> p: FogParams;
@group(0) @binding(1) var<storage, read> volumes: array<FogVolume>;
@group(0) @binding(2) var outFog: texture_storage_3d<rgba16float, write>;
@group(0) @binding(3) var skyTexture: texture_2d<f32>;
@group(0) @binding(4) var trilinearClamp: sampler;

const PI: f32 = 3.14159265359;

// Returns density in w and density-weighted colour in xyz.
fn sampleDensity(position: vec3f) -> vec4f {
  var result = vec4f(0.0);
  let count = u32(p.corner.w);
  for (var i = 0u; i < count; i++) {
    let v = volumes[i];
    let rel = position - v.origin.xyz;
    let local = vec3f(dot(v.row0.xyz, rel), dot(v.row1.xyz, rel), dot(v.row2.xyz, rel));
    let n = abs(local - v.centerStrength.xyz) * v.invHalfFalloff.xyz;
    let d = select(max(n.x, max(n.y, n.z)), length(n), v.origin.w > 0.5);
    if (d > 1.0) {
      continue;
    }

    // FalloffExponent 0 is a hard edge, 1 a linear ramp from the centre to the edge.
    let falloff = select(pow(max(1.0 - d, 0.0), v.invHalfFalloff.w), 1.0, v.invHalfFalloff.w <= 0.0);
    let density = v.centerStrength.w * falloff;
    result += vec4f(v.color.rgb * density, density);
  }

  return result;
}

fn henyeyGreenstein(cosTheta: f32, g: f32) -> f32 {
  let g2 = g * g;
  return (1.0 - g2) / (4.0 * PI * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 1e-4), 1.5));
}

@compute @workgroup_size(8, 8)
fn froxels(@builtin(global_invocation_id) id: vec3u) {
  let coord = id.xy + p.dispatchBounds.xy;
  if (coord.x >= p.dispatchBounds.z || coord.y >= p.dispatchBounds.w) {
    return;
  }

  // Clear previously lit border columns outside the active projected froxel rectangle to identity (0, 0, 0, 1).
  if (coord.x < p.litBounds.x || coord.x >= p.litBounds.z || coord.y < p.litBounds.y || coord.y >= p.litBounds.w) {
    for (var z = 0u; z < ${FROXELS_Z}u; z++) {
      textureStore(outFog, vec3u(coord, z), vec4f(0.0, 0.0, 0.0, 1.0));
    }
    return;
  }

  let ray = p.corner.xyz + p.dx.xyz * (f32(coord.x) + 0.5) + p.dy.xyz * (f32(coord.y) + 0.5);
  let rayLength = length(ray);
  let viewDir = ray / rayLength;
  let drawDist = p.dy.w;
  let invSlices = 1.0 / ${FROXELS_Z}.0;

  // Sunlight scattered towards the camera, plus indirect light from the sky (engine D_INDIRECT_LIGHTING_FROM_IBL),
  // approximated by the sky texture's smallest mip: its average radiance.
  let phase = henyeyGreenstein(dot(p.sun.xyz, -viewDir), p.fade.w);
  let skyAverage = textureSampleLevel(skyTexture, trilinearClamp, vec2f(0.5), 16.0).rgb * p.ambient.rgb;
  let light = p.sunColor.rgb * p.sun.w * phase + skyAverage * p.ambient.w;

  var transmittance = 1.0;
  var scattered = vec3f(0.0);
  var previous = 0.0;

  // Quadratic depth slicing (depth = drawDist * t^2) packs finer froxel resolution into the foreground where
  // perspective depth separation matters most while inverting cleanly with a single sqrt() on lookup.
  for (var z = 0u; z < ${FROXELS_Z}u; z++) {
    let t = (f32(z) + 0.5) * invSlices;
    let depth = drawDist * t * t;
    let mid = (previous + depth) * 0.5;
    let segment = (depth - previous) * rayLength;
    previous = depth;

    let fade = saturate(mid * p.fade.x + p.fade.y);
    let medium = sampleDensity(ray * mid) * (p.fade.z * fade);
    let extinction = medium.w;
    let stepTransmittance = exp(-extinction * segment);

    // Energy-conserving integral of the in-scattering over the segment.
    let integral = select(segment, (1.0 - stepTransmittance) / extinction, extinction > 1e-9);
    scattered += transmittance * medium.rgb * light * integral;
    transmittance *= stepTransmittance;

    textureStore(outFog, vec3u(coord, z), vec4f(scattered, transmittance));
  }
}
`;

/**
 * Composites the fog volume over the opaque scene and sky by scene depth: colour * transmittance + in-scatter, weighted
 * by the fog weight the main pass left in alpha (1 fogged, 0 unfogged; see `ShaderDefinition.fog`).
 */
const FOG_APPLY_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct ApplyParams {
  // x: 1 / drawDistance, y: drawDistance, z: camera zNear, w: slice-space dither scale.
  settings: vec4f,
};

@group(0) @binding(0) var<uniform> p: ApplyParams;
@group(0) @binding(1) var depthTexture: texture_depth_2d;
@group(0) @binding(2) var fogVolume: texture_3d<f32>;
@group(0) @binding(3) var bilinearClamp: sampler;
@group(0) @binding(4) var sceneColor: texture_2d<f32>;

@fragment fn applyFog(in: ScreenOut) -> @location(0) vec4f {
  let color = textureLoad(sceneColor, vec2u(in.position.xy), 0);
  let fog = sampleFog(in);
  let weight = saturate(color.a);
  return vec4f(color.rgb * mix(1.0, fog.a, weight) + fog.rgb * weight, color.a);
}

fn sampleFog(in: ScreenOut) -> vec4f {
  let pixel = vec2u(in.position.xy);
  let d = textureLoad(depthTexture, pixel, 0);
  let viewDepth = select(p.settings.y, p.settings.z / d, d > 0.0);
  let distNorm = saturate(viewDepth * p.settings.x);

  // Subtle slice-space dither to hide slice transitions on foreground geometry, faded cleanly to 0 at sky distance.
  let ditherMask = 1.0 - smoothstep(0.90, 0.995, distNorm);
  let noise = fract(52.9829189 * fract(dot(in.position.xy, vec2f(0.06711056, 0.00583715))));
  let w = saturate(sqrt(distNorm) + (noise - 0.5) * p.settings.w * ditherMask);

  return textureSampleLevel(fogVolume, bilinearClamp, vec3f(in.uv, w), 0.0);
}
`;

/** The camera and lights the fog volume is built for. */
export interface FogViewInput {
  /** The scene. */
  scene: Scene;
  /** Camera world position. */
  position: Vector3;
  /** Camera world rotation. */
  rotation: Rotation;
  /** Vertical field of view in degrees. */
  verticalFov: number;
  /** Width over height. */
  aspect: number;
  /** Near plane distance. */
  zNear: number;
  /** Direction the sun's light travels, or zero without a sun. */
  sunDirection: [number, number, number];
  /** The sun's colour. */
  sunColor: [number, number, number];
  /** Sky textures, for indirect light. */
  textures: TextureCache;
  /** Pre-resolved visible skybox when supplied by the renderer, avoiding a redundant scene query. */
  sky?: SkyBox2D;
  /** Pre-resolved sun fog strength when supplied by the renderer, avoiding a redundant sun query. */
  sunFogStrength?: number;
}

/**
 * Volumetric fog for scenes with a {@link VolumetricFogVolume} (engine `VolumetricFog`). The froxel volume is built
 * before the main pass ({@link prepare}). like the engine, where every material fogs itself (`Fog::Apply` →
 * `ApplyVolumetricFog` at the surface), each surface takes the fog at its own depth: opaque geometry and the sky by
 * one composite over the scene after they draw and before translucency ({@link composite}, weighted by the fog weight
 * shaders leave in the HDR alpha: 1 fogged, 0 for `ShaderDefinition.fog` false), and translucent surfaces in their
 * shaders (`Fog_Apply` in `shaders/lighting.ts` samples {@link volumeView}), so they never take the fog of what is
 * behind them. Camera settings are the engine's fixed `CameraComponent.CopyPostProcessing` values.
 */
export class VolumetricFogRenderer {
  /** Fog draw distance (engine camera `VolumetricFog.DrawDistance`). */
  drawDistance = 4096;
  /** Fade-in start distance. */
  fadeInStart = 64;
  /** Fade-in end distance. */
  fadeInEnd = 256;
  /** Ambient (indirect) light scale. */
  indirectStrength = 1;
  /** Engine camera `VolumetricFog.Anisotropy`. */
  anisotropy = 1;
  /** Engine camera `VolumetricFog.Scattering`, scaled by 0.0022 into the shader like native `SetParams`. */
  scattering = 1;
  /**
   * Henyey-Greenstein g per unit of {@link anisotropy}. The native mapping is unknown; the engine's fixed Anisotropy of 1
   * fits g = 0.15 against captures looking toward, across and away from the sun.
   */
  anisotropyToPhase = 0.15;

  /** Whether {@link prepare} built a volume this frame. */
  active = false;

  /** The froxel volume (in-scattered light in rgb, transmittance in a), or null before the first fogged frame. */
  volumeView: GPUTextureView | null = null;

  /** Near slice depth, slice range and dither scale of this frame's volume, for shaders sampling it. */
  readonly sliceParams: [number, number, number] = [0, 1, 0];

  /** Last active frame's projected XY froxel bounds (for diagnostics and tests). */
  readonly lastLitBounds: FroxelBounds = { minX: 0, minY: 0, maxX: 0, maxY: 0 };

  /** Last active frame's dispatched XY froxel bounds (union with previous frame's lit bounds, or full grid on init). */
  readonly lastDispatchBounds: FroxelBounds = { minX: 0, minY: 0, maxX: 0, maxY: 0 };

  /** CPU copy of the packed fog volumes. */
  private readonly volumeData = new Float32Array(MAX_VOLUMES * VOLUME_FLOATS);
  /** Fog volumes packed this frame. */
  private volumeCount = 0;
  /** CPU copy of the froxel pass parameters (36 dwords = 144 bytes). */
  private readonly froxelData = new Float32Array(36);
  /** Uint32 view over {@link froxelData} for `dispatchBounds` and `litBounds`. */
  private readonly froxelUints = new Uint32Array(this.froxelData.buffer);
  /** CPU copy of the composite parameters. */
  private readonly applyData = new Float32Array(4);
  /** Consecutive idle frames with no active/visible fog volumes. */
  private idleFrames = 0;
  /** Whether the 3D fog texture's unlit froxels have been initialized to (0, 0, 0, 1). */
  private volumeInitialized = false;
  /** Previous frame's lit XY froxel bounds so newly vacated columns get cleared to identity. */
  private readonly prevLitBounds: FroxelBounds = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  /** Reusable per-volume projected bounds scratch. */
  private readonly scratchVolumeBounds: FroxelBounds = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  /** Gathering state used by bound scene component visitors during {@link prepare}. */
  private gatherCam: Vector3 = Vector3.zero;
  private gatherFwdX = 1;
  private gatherFwdY = 0;
  private gatherFwdZ = 0;
  private gatherRightX = 0;
  private gatherRightY = 1;
  private gatherRightZ = 0;
  private gatherUpX = 0;
  private gatherUpY = 0;
  private gatherUpZ = 1;
  private gatherTanX = 1;
  private gatherTanY = 1;
  private gatherDrawDist = 4096;
  private gatherMinX = FROXELS_X;
  private gatherMinY = FROXELS_Y;
  private gatherMaxX = 0;
  private gatherMaxY = 0;
  private gatherCount = 0;
  private gatherSky: SkyBox2D | undefined = undefined;
  private gatherAmbientR = 0;
  private gatherAmbientG = 0;
  private gatherAmbientB = 0;
  private gatherHasAmbient = false;
  /** Bound fog-volume visitor frustum-culling and packing visible volumes into {@link volumeData} with zero allocations. */
  private readonly visitFogVolume = (volume: VolumetricFogVolume) => {
    if (this.gatherCount >= MAX_VOLUMES || volume.strength <= 0)
      return;

    const camera = this.gatherCam;
    const transform = volume.worldTransform;
    const q = transform.rotation;
    const lenSq = q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w;
    const s = lenSq > 0 ? 2 / lenSq : 0;
    const x2 = q.x * s, y2 = q.y * s, z2 = q.z * s;
    const xx = q.x * x2, xy = q.x * y2, xz = q.x * z2;
    const yy = q.y * y2, yz = q.y * z2, zz = q.z * z2;
    const wx = q.w * x2, wy = q.w * y2, wz = q.w * z2;

    const relX = transform.position.x - camera.x;
    const relY = transform.position.y - camera.y;
    const relZ = transform.position.z - camera.z;

    // Rows of the world-to-volume rotation are the volume's world basis axes (columns of R(q)): local.x = dot(row0, rel).
    const r0x = 1 - (yy + zz), r0y = xy + wz, r0z = xz - wy;
    const r1x = xy - wz, r1y = 1 - (xx + zz), r1z = yz + wx;
    const r2x = xz + wy, r2y = yz - wx, r2z = 1 - (xx + yy);

    const b = volume.bounds;
    const lcx = (b.mins.x + b.maxs.x) * 0.5;
    const lcy = (b.mins.y + b.maxs.y) * 0.5;
    const lcz = (b.mins.z + b.maxs.z) * 0.5;
    const hx = Math.max((b.maxs.x - b.mins.x) * 0.5, 1e-3);
    const hy = Math.max((b.maxs.y - b.mins.y) * 0.5, 1e-3);
    const hz = Math.max((b.maxs.z - b.mins.z) * 0.5, 1e-3);

    const bounds = this.scratchVolumeBounds;
    if (!projectFogVolumeBounds(
      relX, relY, relZ,
      r0x, r0y, r0z,
      r1x, r1y, r1z,
      r2x, r2y, r2z,
      lcx, lcy, lcz,
      hx, hy, hz,
      this.gatherFwdX, this.gatherFwdY, this.gatherFwdZ,
      this.gatherRightX, this.gatherRightY, this.gatherRightZ,
      this.gatherUpX, this.gatherUpY, this.gatherUpZ,
      this.gatherTanX, this.gatherTanY, this.gatherDrawDist,
      bounds,
    ))
      return;

    if (bounds.minX < this.gatherMinX) this.gatherMinX = bounds.minX;
    if (bounds.minY < this.gatherMinY) this.gatherMinY = bounds.minY;
    if (bounds.maxX > this.gatherMaxX) this.gatherMaxX = bounds.maxX;
    if (bounds.maxY > this.gatherMaxY) this.gatherMaxY = bounds.maxY;

    const o = this.gatherCount * VOLUME_FLOATS;
    const d = this.volumeData;
    d[o] = relX;
    d[o + 1] = relY;
    d[o + 2] = relZ;
    d[o + 3] = 0;
    d[o + 4] = r0x; d[o + 5] = r0y; d[o + 6] = r0z; d[o + 7] = 0;
    d[o + 8] = r1x; d[o + 9] = r1y; d[o + 10] = r1z; d[o + 11] = 0;
    d[o + 12] = r2x; d[o + 13] = r2y; d[o + 14] = r2z; d[o + 15] = 0;
    d[o + 16] = lcx;
    d[o + 17] = lcy;
    d[o + 18] = lcz;
    d[o + 19] = volume.strength;
    d[o + 20] = 1 / hx;
    d[o + 21] = 1 / hy;
    d[o + 22] = 1 / hz;
    d[o + 23] = volume.falloffExponent;
    d[o + 24] = volume.color.r;
    d[o + 25] = volume.color.g;
    d[o + 26] = volume.color.b;
    d[o + 27] = 1;
    this.gatherCount++;
  };
  /** Bound skybox fallback visitor when {@link FogViewInput.sky} is not provided. */
  private readonly visitFallbackSky = (sky: SkyBox2D) => {
    if (this.gatherSky === undefined)
      this.gatherSky = sky;
  };
  /** Bound ambient-light visitor for indirect fog scatter when the sky has no equirect texture. */
  private readonly visitAmbient = (light: AmbientLight) => {
    const c = light.color;
    this.gatherAmbientR += c.r;
    this.gatherAmbientG += c.g;
    this.gatherAmbientB += c.b;
    this.gatherHasAmbient = true;
  };
  /** Cached froxel compute bind group, invalidated when the sky texture view changes. */
  private froxelGroup: { skyView: GPUTextureView; group: GPUBindGroup } | null = null;
  /** Cached composite bind group, invalidated when colour, depth or sample count change. */
  private applyGroup: { color: GPUTextureView; depth: GPUTextureView; sampleCount: number; group: GPUBindGroup } | null = null;
  /** Device resources, created on first use. */
  private gpu: {
    device: GPUDevice;
    volumes: GPUBuffer;
    froxelParams: GPUBuffer;
    applyParams: GPUBuffer;
    volume: GPUTexture | null;
    froxels: GPUComputePipeline;
    sampler: GPUSampler;
  } | null = null;

  /** Whether the 19.6 MB 3D fog texture is currently allocated on the GPU. */
  get hasVolumeTexture(): boolean {
    return this.gpu?.volume != null;
  }

  /** Number of consecutive idle frames since the last active fog frame. */
  get idleFrameCount(): number {
    return this.idleFrames;
  }

  /**
   * Gather and frustum-cull the scene's fog volumes and, when any survive, build the froxel volume over only their
   * projected XY froxel bounds (`litFroxels`). Releases the 19.6 MB 3D fog texture after
   * {@link VOLUMETRIC_FOG_IDLE_FRAMES_BEFORE_RELEASE} consecutive idle frames. Returns whether fog is active.
   */
  prepare(device: GPUDevice, encoder: GPUCommandEncoder, input: FogViewInput): boolean {
    this.active = false;
    const drawDist = Math.max(this.drawDistance, 1);
    const tanY = Math.tan((input.verticalFov * Math.PI) / 360);
    const tanX = tanY * input.aspect;
    const f = input.rotation.forward;
    const r = input.rotation.right;
    const up = input.rotation.up;

    this.gatherCam = input.position;
    this.gatherFwdX = f.x; this.gatherFwdY = f.y; this.gatherFwdZ = f.z;
    this.gatherRightX = r.x; this.gatherRightY = r.y; this.gatherRightZ = r.z;
    this.gatherUpX = up.x; this.gatherUpY = up.y; this.gatherUpZ = up.z;
    this.gatherTanX = tanX;
    this.gatherTanY = tanY;
    this.gatherDrawDist = drawDist;
    this.gatherMinX = FROXELS_X;
    this.gatherMinY = FROXELS_Y;
    this.gatherMaxX = 0;
    this.gatherMaxY = 0;
    this.gatherCount = 0;
    input.scene.forEachComponent(VolumetricFogVolume, this.visitFogVolume, false);
    const count = this.gatherCount;
    if (count === 0 || this.gatherMinX >= this.gatherMaxX || this.gatherMinY >= this.gatherMaxY) {
      this.volumeCount = 0;
      this.lastLitBounds.minX = 0;
      this.lastLitBounds.minY = 0;
      this.lastLitBounds.maxX = 0;
      this.lastLitBounds.maxY = 0;
      this.lastDispatchBounds.minX = 0;
      this.lastDispatchBounds.minY = 0;
      this.lastDispatchBounds.maxX = 0;
      this.lastDispatchBounds.maxY = 0;
      this.idleFrames++;
      if (this.gpu?.volume && this.idleFrames >= VOLUMETRIC_FOG_IDLE_FRAMES_BEFORE_RELEASE)
        this.releaseVolumeTexture();
      return false;
    }

    this.idleFrames = 0;
    this.volumeCount = count;
    const gpu = this.ensureGpu(device);
    device.queue.writeBuffer(gpu.volumes, 0, this.volumeData, 0, count * VOLUME_FLOATS);

    // The sky's equirect texture, as the main pass's SkyBox2D draws it. When a scene uses a procedural skybox
    // without an equirect texture, sum its AmbientLight radiance so volumetric fog still receives smooth indirect
    // scatter instead of turning black.
    let sky = input.sky;
    if (sky === undefined) {
      this.gatherSky = undefined;
      input.scene.forEachComponent(SkyBox2D, this.visitFallbackSky, false);
      sky = this.gatherSky;
      this.gatherSky = undefined;
    }
    const material = sky?.skyMaterial;
    const skyPath = material ? skyTexturePath(material) : null;
    let skyTintR = 0, skyTintG = 0, skyTintB = 0;
    let hasAmbientFallback = false;
    if (sky && skyPath) {
      skyTintR = sky.tint.r;
      skyTintG = sky.tint.g;
      skyTintB = sky.tint.b;
    } else {
      this.gatherAmbientR = 0;
      this.gatherAmbientG = 0;
      this.gatherAmbientB = 0;
      this.gatherHasAmbient = false;
      input.scene.forEachComponent(AmbientLight, this.visitAmbient, false);
      skyTintR = this.gatherAmbientR;
      skyTintG = this.gatherAmbientG;
      skyTintB = this.gatherAmbientB;
      hasAmbientFallback = this.gatherHasAmbient;
    }
    const skyView = input.textures.get(skyPath, "srgb", hasAmbientFallback ? "white" : "black").view;

    let sunFogStrength: number;
    if (input.sunFogStrength !== undefined && Number.isFinite(input.sunFogStrength)) {
      sunFogStrength = input.sunFogStrength;
    } else {
      const sun = DirectionalLight.sceneSun(input.scene) as (DirectionalLight & { fogStrength?: number }) | null;
      const rawStrength = sun?.fogStrength ?? Number(sun?.extraJson?.FogStrength ?? 1);
      sunFogStrength = Number.isFinite(rawStrength) ? rawStrength : 1;
    }

    const invDrawDist = 1 / drawDist;

    const fadeStart = this.fadeInStart < 0 ? this.fadeInEnd + this.fadeInStart : this.fadeInStart;
    let fadeScale = 0;
    let fadeBias = 1;
    if (this.fadeInEnd > 0 && fadeStart < this.fadeInEnd) {
      fadeScale = 1 / (this.fadeInEnd - fadeStart);
      fadeBias = -fadeStart * fadeScale;
    }

    const litMinX = this.gatherMinX;
    const litMinY = this.gatherMinY;
    const litMaxX = this.gatherMaxX;
    const litMaxY = this.gatherMaxY;

    // First active frame after texture allocation initializes all unlit froxels to identity (0, 0, 0, 1);
    // subsequent frames dispatch only over the union of current and previous lit bounds.
    let dispMinX: number, dispMinY: number, dispMaxX: number, dispMaxY: number;
    if (!this.volumeInitialized) {
      dispMinX = 0;
      dispMinY = 0;
      dispMaxX = FROXELS_X;
      dispMaxY = FROXELS_Y;
      this.volumeInitialized = true;
    } else if (this.prevLitBounds.maxX > this.prevLitBounds.minX && this.prevLitBounds.maxY > this.prevLitBounds.minY) {
      dispMinX = Math.min(litMinX, this.prevLitBounds.minX);
      dispMinY = Math.min(litMinY, this.prevLitBounds.minY);
      dispMaxX = Math.max(litMaxX, this.prevLitBounds.maxX);
      dispMaxY = Math.max(litMaxY, this.prevLitBounds.maxY);
    } else {
      dispMinX = litMinX;
      dispMinY = litMinY;
      dispMaxX = litMaxX;
      dispMaxY = litMaxY;
    }

    this.lastLitBounds.minX = litMinX;
    this.lastLitBounds.minY = litMinY;
    this.lastLitBounds.maxX = litMaxX;
    this.lastLitBounds.maxY = litMaxY;
    this.lastDispatchBounds.minX = dispMinX;
    this.lastDispatchBounds.minY = dispMinY;
    this.lastDispatchBounds.maxX = dispMaxX;
    this.lastDispatchBounds.maxY = dispMaxY;
    this.prevLitBounds.minX = litMinX;
    this.prevLitBounds.minY = litMinY;
    this.prevLitBounds.maxX = litMaxX;
    this.prevLitBounds.maxY = litMaxY;

    const g = Math.max(-0.95, Math.min(0.95, this.anisotropy * this.anisotropyToPhase));
    const u = this.froxelData;
    const uu = this.froxelUints;
    u[0] = f.x - r.x * tanX + up.x * tanY;
    u[1] = f.y - r.y * tanX + up.y * tanY;
    u[2] = f.z - r.z * tanX + up.z * tanY;
    u[3] = count;
    u[4] = (r.x * 2 * tanX) / FROXELS_X;
    u[5] = (r.y * 2 * tanX) / FROXELS_X;
    u[6] = (r.z * 2 * tanX) / FROXELS_X;
    u[7] = 0;
    u[8] = (-up.x * 2 * tanY) / FROXELS_Y;
    u[9] = (-up.y * 2 * tanY) / FROXELS_Y;
    u[10] = (-up.z * 2 * tanY) / FROXELS_Y;
    u[11] = drawDist;
    u[12] = fadeScale;
    u[13] = fadeBias;
    u[14] = this.scattering * 0.0022;
    u[15] = g;
    u[16] = input.sunDirection[0];
    u[17] = input.sunDirection[1];
    u[18] = input.sunDirection[2];
    u[19] = sunFogStrength;
    u[20] = input.sunColor[0];
    u[21] = input.sunColor[1];
    u[22] = input.sunColor[2];
    u[23] = 0;
    u[24] = skyTintR;
    u[25] = skyTintG;
    u[26] = skyTintB;
    u[27] = this.indirectStrength;
    uu[28] = dispMinX;
    uu[29] = dispMinY;
    uu[30] = dispMaxX;
    uu[31] = dispMaxY;
    uu[32] = litMinX;
    uu[33] = litMinY;
    uu[34] = litMaxX;
    uu[35] = litMaxY;
    device.queue.writeBuffer(gpu.froxelParams, 0, u);

    let bindGroup = this.froxelGroup && this.froxelGroup.skyView === skyView ? this.froxelGroup.group : null;
    if (!bindGroup) {
      bindGroup = device.createBindGroup({
        label: "fog froxels",
        layout: gpu.froxels.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: gpu.froxelParams } },
          { binding: 1, resource: { buffer: gpu.volumes } },
          { binding: 2, resource: this.volumeView! },
          { binding: 3, resource: skyView },
          { binding: 4, resource: gpu.sampler },
        ],
      });
      this.froxelGroup = { skyView, group: bindGroup };
    }

    const pass = encoder.beginComputePass({ label: "fog froxels" });
    pass.setPipeline(gpu.froxels);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil((dispMaxX - dispMinX) / 8), Math.ceil((dispMaxY - dispMinY) / 8));
    pass.end();

    // Half-slice jitter in normalized W space keeps depth transitions smooth without adding visible grain.
    const dither = 0.5 / FROXELS_Z;
    this.sliceParams[0] = invDrawDist;
    this.sliceParams[1] = drawDist;
    this.sliceParams[2] = dither;
    this.applyData[0] = invDrawDist;
    this.applyData[1] = drawDist;
    this.applyData[2] = input.zNear;
    this.applyData[3] = dither;
    this.active = true;
    return true;
  }

  /**
   * Fog the opaque scene and sky: read `color` (resolved, single sample, fog weight in alpha) and `depth` (resolved
   * scene depth) and write colour * transmittance + in-scatter into `target`, which may be the multisampled colour
   * the translucent pass continues in (every sample gets the pixel's fogged colour).
   */
  composite(encoder: GPUCommandEncoder, color: GPUTextureView, depth: GPUTextureView, target: GPUTextureView, sampleCount: number): void {
    const gpu = this.gpu;
    if (!gpu || !this.active)
      return;

    gpu.device.queue.writeBuffer(gpu.applyParams, 0, this.applyData);

    const pipeline = this.applyPipeline(sampleCount);
    let bindGroup = this.applyGroup && this.applyGroup.color === color && this.applyGroup.depth === depth && this.applyGroup.sampleCount === sampleCount ? this.applyGroup.group : null;
    if (!bindGroup) {
      bindGroup = gpu.device.createBindGroup({
        label: "fog apply",
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: gpu.applyParams } },
          { binding: 1, resource: depth },
          { binding: 2, resource: this.volumeView! },
          { binding: 3, resource: gpu.sampler },
          { binding: 4, resource: color },
        ],
      });
      this.applyGroup = { color, depth, sampleCount, group: bindGroup };
    }

    const pass = encoder.beginRenderPass({ label: "fog apply", colorAttachments: [{ view: target, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
  }

  /** The froxel and composite pipelines of the device they were made for. */
  private pipelineSet: { device: GPUDevice; froxels: LazyPipelines<number, GPUComputePipeline>; apply: LazyPipelines<number, GPURenderPipeline> } | null = null;

  /** The froxel and composite pipelines for `device`, compiled on first use or by {@link warmPipelines}. */
  private pipelines(device: GPUDevice): NonNullable<VolumetricFogRenderer["pipelineSet"]> {
    if (this.pipelineSet && this.pipelineSet.device === device)
      return this.pipelineSet;

    const froxelModule = shaderModules<number>(device, () => "fog froxels", () => FOG_FROXELS_WGSL);
    const applyModule = shaderModules<number>(device, () => "fog apply", () => FOG_APPLY_WGSL);
    this.pipelineSet = {
      device,
      froxels: lazyComputePipelines(device, "fog froxels", () => ({ label: "fog froxels", layout: "auto", compute: { module: froxelModule(0), entryPoint: "froxels" } })),
      apply: lazyRenderPipelines(device, "fog apply", (sampleCount: number) => ({
        label: "fog apply",
        layout: "auto",
        vertex: { module: applyModule(0), entryPoint: "vsFullscreen" },
        fragment: { module: applyModule(0), entryPoint: "applyFog", targets: [{ format: POST_HDR_FORMAT }] },
        primitive: { topology: "triangle-list" },
        multisample: { count: sampleCount },
      })),
    };
    return this.pipelineSet;
  }

  /**
   * Compile the froxel pipeline and the composite pipelines for `sampleCounts` ahead of the first fog volume coming
   * into view. Resolves when they are ready.
   */
  warmPipelines(device: GPUDevice, sampleCounts: readonly number[]): Promise<unknown> {
    const set = this.pipelines(device);
    return Promise.all([set.froxels.warm(0), ...sampleCounts.map((count) => set.apply.warm(count))]);
  }

  /** The composite pipeline for a target sample count. */
  private applyPipeline(sampleCount: number): GPURenderPipeline {
    return this.pipelines(this.gpu!.device).apply.get(sampleCount);
  }

  /** Release the 19.6 MB 3D fog texture while keeping lightweight buffers and pipelines warm for fast re-entry. */
  releaseVolumeTexture(): void {
    if (!this.gpu?.volume)
      return;
    this.gpu.volume.destroy();
    this.gpu.volume = null;
    this.volumeView = null;
    this.froxelGroup = null;
    this.applyGroup = null;
    this.volumeInitialized = false;
    this.prevLitBounds.minX = 0;
    this.prevLitBounds.minY = 0;
    this.prevLitBounds.maxX = 0;
    this.prevLitBounds.maxY = 0;
  }

  /** Destroy all GPU resources owned by this renderer. */
  destroy(): void {
    this.releaseVolumeTexture();
    if (this.gpu) {
      this.gpu.volumes.destroy();
      this.gpu.froxelParams.destroy();
      this.gpu.applyParams.destroy();
      this.gpu = null;
    }
    this.pipelineSet = null;
  }

  /** Create the volume texture, buffers and froxel pipeline (re-allocating the 3D texture if previously evicted). */
  private ensureGpu(device: GPUDevice): NonNullable<VolumetricFogRenderer["gpu"]> {
    if (this.gpu && this.gpu.device === device) {
      if (!this.gpu.volume) {
        const volume = device.createTexture({
          label: "fog volume",
          size: [FROXELS_X, FROXELS_Y, FROXELS_Z],
          dimension: "3d",
          format: POST_HDR_FORMAT,
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
        });
        this.gpu.volume = volume;
        this.volumeView = volume.createView();
        this.froxelGroup = null;
        this.applyGroup = null;
        this.volumeInitialized = false;
      }
      return this.gpu;
    }

    const volume = device.createTexture({
      label: "fog volume",
      size: [FROXELS_X, FROXELS_Y, FROXELS_Z],
      dimension: "3d",
      format: POST_HDR_FORMAT,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });

    this.volumeView = volume.createView();
    this.volumeInitialized = false;
    this.gpu = {
      device,
      volumes: device.createBuffer({ label: "fog volumes", size: MAX_VOLUMES * VOLUME_FLOATS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }),
      froxelParams: device.createBuffer({ label: "fog froxel params", size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      applyParams: device.createBuffer({ label: "fog apply params", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      volume,
      froxels: this.pipelines(device).froxels.get(0),
      sampler: device.createSampler({ label: "fog bilinear clamp", magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", addressModeW: "clamp-to-edge" }),
    };

    return this.gpu;
  }
}
