/**
 * Cascaded shadow map maths for a {@link DirectionalLight}, ported from the engine's
 * `engine/Sandbox.Engine/Systems/Render/Shadows/ShadowMapper.Directional.cs` (engine, MIT).
 *
 * Everything here is pure scalar maths so it can run every frame without allocating Vector3s and be unit
 * tested. Positions are absolute world space in inches (doubles); the renderer converts the results to
 * camera-relative matrices for the GPU.
 */

/** Most cascades the shaders support (engine `MAX_CASCADE_COUNT`). */
export const MAX_SHADOW_CASCADES = 4;

/**
 * How far a cascade's shadow camera is pulled back toward the light beyond its bounding sphere, to catch
 * casters outside the view (engine `casterExtension`).
 */
export const CASCADE_CASTER_EXTENSION = 4096;

/** The shadow quality settings engine drives from `r.shadows.*` convars (defaults are its High preset). */
export interface ShadowSettings {
  /** `r.shadows.csm.enabled`. */
  enabled: boolean;
  /** `r.shadows.csm.maxcascades`: cap on DirectionalLight.shadowCascadeCount. */
  maxCascades: number;
  /** `r.shadows.csm.maxresolution`: texels per side of each cascade. */
  cascadeResolution: number;
  /** `r.shadows.csm.distance`: how far from the camera cascades reach, in inches. */
  cascadeDistance: number;
  /** `r.shadows.quality`: 0 off (one tap), 1 low, 2 medium, 3 high. */
  filterQuality: number;
  /** `r.shadows.depthbias`: rasterizer constant depth bias (negative pushes away from the light with reverse-Z). */
  depthBias: number;
  /** `r.shadows.slopescale`: rasterizer slope-scaled depth bias. */
  slopeScale: number;
  /** `r.shadows.local.enabled`: point and spot light shadow maps. */
  localEnabled: boolean;
  /** `r.shadows.maxresolution`: texels per side of a point or spot light shadow map. */
  localMaxResolution: number;
  /** Optional VRAM cap in bytes for local spot + cube shadow maps (defaults to 32 MiB). */
  localMaxVramBytes?: number;
  /** Optional Borealis ShadowCache update budget in point-light equivalents per frame (defaults to 2). */
  localMaxUpdatesPerFrame?: number;
  /** Optional minimum caster radius in shadow-map texels before texel-size culling drops it (defaults to 1.5). */
  minCasterTexels?: number;
}

/** the engine's High shadow preset (`game/core/cfg/quality_profiles.json`), which DetectPreset picks for a desktop GPU. */
export function defaultShadowSettings(): ShadowSettings {
  return {
    enabled: true,
    maxCascades: 3,
    cascadeResolution: 2048,
    cascadeDistance: 15000,
    filterQuality: 3,
    depthBias: -1,
    slopeScale: -1.5,
    localEnabled: true,
    localMaxResolution: 1024,
    localMaxVramBytes: 32 * 1024 * 1024,
    localMaxUpdatesPerFrame: 2,
    minCasterTexels: 1.5,
  };
}

/** The camera a set of cascades is fit to. Directions are unit vectors in world space. */
export interface CascadeView {
  /** Camera world position. */
  position: { x: number; y: number; z: number };
  /** Camera forward (+X). */
  forward: { x: number; y: number; z: number };
  /** Camera left (+Y). */
  left: { x: number; y: number; z: number };
  /** Camera up (+Z). */
  up: { x: number; y: number; z: number };
  /** tan(horizontal fov / 2). */
  tanHalfX: number;
  /** tan(vertical fov / 2). */
  tanHalfY: number;
  /** Camera near plane distance. */
  zNear: number;
}

/** The light the cascades face: its travel direction plus a stable right/up basis. */
export interface CascadeLight {
  /** Direction the light travels. */
  forward: { x: number; y: number; z: number };
  /** Shadow map +u axis. */
  right: { x: number; y: number; z: number };
  /** Shadow map +v axis (up the image). */
  up: { x: number; y: number; z: number };
}

/** One orthographic shadow view (engine `ShadowMapper.Cascade`), in absolute world space. */
export interface Cascade {
  /** Shadow camera position X, texel snapped. */
  originX: number;
  /** Shadow camera position Y, texel snapped. */
  originY: number;
  /** Shadow camera position Z, texel snapped. */
  originZ: number;
  /** Ortho depth range: near is 0 at the origin, far along the light. */
  far: number;
  /** Ortho width and height (equal). */
  width: number;
  /** World-space center X of the bounding sphere the cascade covers. */
  sphereX: number;
  /** World-space center Y of the bounding sphere. */
  sphereY: number;
  /** World-space center Z of the bounding sphere. */
  sphereZ: number;
  /** Bounding sphere radius, rounded up to 1/16 inch. */
  sphereRadius: number;
}

/**
 * Normalized [0, 1] split distances for cascade shadow maps (engine `CalculateSplitDistances`): a PSSM blend of
 * logarithmic and uniform splits from 1 to `far`. `lambda` 0 is uniform, 1 fully logarithmic.
 */
export function calculateSplitDistances(splits: Float64Array | number[], count: number, far: number, lambda = 0.91): void {
  const subNear = 1;
  const subRange = far - subNear;
  const subRatio = far / Math.max(subNear, 1);

  for (let i = 0; i < count; i++) {
    const p = (i + 1) / count;
    const logSplit = subNear * Math.pow(subRatio, p);
    const uniformSplit = subNear + subRange * p;
    const d = lambda * (logSplit - uniformSplit) + uniformSplit;
    splits[i] = Math.min(Math.max(d / far, 0), 1);
  }
}

/**
 * FOV compensation for the shadow far distance (engine `CalculateFarPlaneScale`, after Valient's "Rendering
 * Technology of Killzone 2"): intersects the frustum diagonal with a sphere offset along the view axis so
 * cascade sizes stay stable across FOVs. `fov` is in degrees.
 */
export function calculateFarPlaneScale(fov: number, diagonalRatio: number): number {
  const shadowFadeRange = 0.1;
  const maxOffset = (1 - shadowFadeRange) * 0.5;
  const p = maxOffset * Math.min(Math.max(1 - fov / 180, 0), 1);
  const r = 1 - p;
  const c2 = diagonalRatio * diagonalRatio;
  return (Math.sqrt(-c2 * p * p + c2 * r * r + p * p) + p) / c2;
}

/**
 * Filter-kernel scale for cascades past the first (engine `CalculateCascadeHardness`): keeps the world-space
 * softness roughly constant as cascades grow, without clamping the hardness control away.
 */
export function calculateCascadeHardness(shadowHardness: number, cascadeScale: number, shadowFilter: number): number {
  const hardness = Math.min(Math.max(shadowHardness, 0), 1);
  const filterRadius = shadowFilter <= 1 ? 1.5 : shadowFilter === 2 ? 3 : 4.5;
  const maximumHardness = 1 + hardness * (filterRadius - 1);
  return Math.min((1 + hardness * 4) * cascadeScale, maximumHardness);
}

/** Snap a value to a texel grid of `worldUnitsPerTexel` (engine `SnapToTexel`, one axis). */
function snap(value: number, worldUnitsPerTexel: number): number {
  return Math.floor(value / worldUnitsPerTexel) * worldUnitsPerTexel;
}

const scratchSplits = new Float64Array(MAX_SHADOW_CASCADES);
const scratchCorners = new Float64Array(8 * 3);
/** Corner sign pairs (x, y) for the 4 corners of each frustum slice, reused across frames. */
const FRUSTUM_CORNER_SIGNS = [-1, -1, -1, 1, 1, 1, 1, -1] as const;

/**
 * Fit `count` cascades to `view` (engine `GetCascades` with NearClip 1). Cascades are fit in view space and only
 * their centers move into the world, so their sizes depend only on the projection. `casterExtension` pulls each
 * cascade's orthographic near plane back toward the light (scaled by `DirectionalLight.cascadeDistanceScale` so huge
 * sunward casters keep shadowing close-up cascades as the camera zooms in). Writes into `out` (reusing its objects)
 * and returns the number of cascades.
 */
export function computeCascades(
  out: Cascade[],
  view: CascadeView,
  light: CascadeLight,
  count: number,
  farClip: number,
  lambda: number,
  shadowmapSize: number,
  casterExtension = CASCADE_CASTER_EXTENSION,
): number {
  count = Math.max(0, Math.min(count, MAX_SHADOW_CASCADES));
  const nearClip = 1;

  // View-space frustum: corner k is on the ray (1, sx * tanX, sy * tanY) in (forward, right, up) at a depth.
  const cameraNearDepth = view.zNear;
  const cameraFarDepth = farClip;
  const cameraDepthRange = cameraFarDepth - cameraNearDepth;

  const diagonalRatio = Math.sqrt(1 + view.tanHalfX * view.tanHalfX + view.tanHalfY * view.tanHalfY);
  const fov = 2 * Math.atan(view.tanHalfY) * (180 / Math.PI);
  const scaledFar = farClip * calculateFarPlaneScale(fov, diagonalRatio);

  calculateSplitDistances(scratchSplits, count, scaledFar, lambda);

  // Remap the frustum to the shadow coverage range [nearClip, scaledFar] on constant view-depth planes.
  const tNear = (nearClip - cameraNearDepth) / cameraDepthRange;
  const tFar = (scaledFar - cameraNearDepth) / cameraDepthRange;
  const depthNear = cameraNearDepth + (cameraFarDepth - cameraNearDepth) * tNear;
  const depthFar = cameraNearDepth + (cameraFarDepth - cameraNearDepth) * tFar;

  const f = view.forward, l = view.left, u = view.up;
  const signs = FRUSTUM_CORNER_SIGNS;

  for (let cascade = 0; cascade < count; cascade++) {
    const splitNear = cascade === 0 ? 0 : scratchSplits[cascade - 1];
    const splitFar = scratchSplits[cascade];
    const dNear = depthNear + (depthFar - depthNear) * splitNear;
    const dFar = depthNear + (depthFar - depthNear) * splitFar;

    // Corners in view space as (depth, right, up).
    let cx = 0, cy = 0, cz = 0;
    for (let k = 0; k < 8; k++) {
      const depth = k < 4 ? dNear : dFar;
      const sx = signs[(k % 4) * 2], sy = signs[(k % 4) * 2 + 1];
      scratchCorners[k * 3] = depth;
      scratchCorners[k * 3 + 1] = sx * view.tanHalfX * depth;
      scratchCorners[k * 3 + 2] = sy * view.tanHalfY * depth;
      cx += scratchCorners[k * 3];
      cy += scratchCorners[k * 3 + 1];
      cz += scratchCorners[k * 3 + 2];
    }

    cx /= 8;
    cy /= 8;
    cz /= 8;

    let radiusSq = 0;
    for (let k = 0; k < 8; k++) {
      const dx = scratchCorners[k * 3] - cx, dy = scratchCorners[k * 3 + 1] - cy, dz = scratchCorners[k * 3 + 2] - cz;
      radiusSq = Math.max(radiusSq, dx * dx + dy * dy + dz * dz);
    }

    const radius = Math.ceil(Math.sqrt(radiusSq) * 16) / 16;

    // View space (forward, right, up) to world; right is -left.
    const sphereX = view.position.x + f.x * cx - l.x * cy + u.x * cz;
    const sphereY = view.position.y + f.y * cx - l.y * cy + u.y * cz;
    const sphereZ = view.position.z + f.z * cx - l.z * cy + u.z * cz;

    // Shadow camera at the light-facing edge of the sphere, pulled back further for off-screen casters.
    const pull = radius + casterExtension;
    const ox = sphereX - light.forward.x * pull;
    const oy = sphereY - light.forward.y * pull;
    const oz = sphereZ - light.forward.z * pull;

    // Snap to the nearest texel in light space to prevent view-dependent shimmer.
    const texel = (radius * 2) / shadowmapSize;
    const lr = light.right, lu = light.up, lf = light.forward;
    const sx = snap(ox * lr.x + oy * lr.y + oz * lr.z, texel);
    const sy = snap(ox * lu.x + oy * lu.y + oz * lu.z, texel);
    const sz = ox * lf.x + oy * lf.y + oz * lf.z;

    const c = (out[cascade] ??= { originX: 0, originY: 0, originZ: 0, far: 0, width: 0, sphereX: 0, sphereY: 0, sphereZ: 0, sphereRadius: 0 });
    c.originX = lr.x * sx + lu.x * sy + lf.x * sz;
    c.originY = lr.y * sx + lu.y * sy + lf.y * sz;
    c.originZ = lr.z * sx + lu.z * sy + lf.z * sz;
    c.far = radius * 2 + casterExtension;
    c.width = radius * 2;
    c.sphereX = sphereX;
    c.sphereY = sphereY;
    c.sphereZ = sphereZ;
    c.sphereRadius = radius;
  }

  return count;
}

/**
 * The cascade sphere radius used for selection in the shader (engine shrinks every cascade but the last by a
 * 4-texel PCF margin so filtering never reads past the rendered area).
 */
export function cascadeSelectionRadius(cascade: Cascade, index: number, count: number, shadowmapSize: number): number {
  const pcfMarginFraction = (4 * 2) / shadowmapSize;
  return index < count - 1 ? cascade.sphereRadius * (1 - pcfMarginFraction) : cascade.sphereRadius;
}

/**
 * Per-cascade depth bias scale relative to cascade 0 (engine: texel size over depth range), so a light's
 * ShadowBias stays proportional to texel size across cascades.
 */
export function cascadeBiasScale(cascade: Cascade, first: Cascade): number {
  return (cascade.width * first.far) / (first.width * cascade.far);
}

/** World units covered by one texel of `cascade` at `shadowmapSize` resolution. */
export function cascadeTexelSize(cascade: Cascade, shadowmapSize: number): number {
  return cascade.width / Math.max(shadowmapSize, 1);
}
