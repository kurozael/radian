/**
 * Shadow map maths for point and spot lights, ported from the engine's `ShadowMapper.Projected.cs`,
 * `ShadowMapper.ProjectedCube.cs` and `ShadowMapper.cs` (`GetDesiredResolution`, `ComputeBiasScale`), with the
 * shader side in `Shadows/ProjectedShadow.hlsl` and `Shadows/ProjectedShadowCube.hlsl` (engine, MIT). Pure maths, no
 * GPU: positions are camera relative (doubles in, column-major Float32Array clip matrices out).
 *
 * Shadow views use the engine's projection: near plane 1, far plane at the light radius, reverse-Z, so depth 1 is the
 * near plane and 0 the radius (`view_z = R / ((R - 1) * depth + 1)` in the shaders).
 */

/** Depth texture format for spot and point local shadow maps (16-bit depth, halves VRAM & BW vs depth32float). */
export const LOCAL_SHADOW_DEPTH_FORMAT = "depth16unorm" as const;

/** Bytes per texel of {@link LOCAL_SHADOW_DEPTH_FORMAT}. */
export const LOCAL_SHADOW_BYTES_PER_TEXEL = 2;

/** Minimum texels per side of an active local shadow map. */
export const LOCAL_SHADOW_MIN_RESOLUTION = 128;

/** Default VRAM cap (32 MiB) for local spot + cube shadow arrays, preventing the 805 MB Ultra cliff. */
export const LOCAL_SHADOW_DEFAULT_VRAM_BUDGET_BYTES = 32 * 1024 * 1024;

/** Consecutive frames of lower demand before local shadow arrays shrink back down. */
export const LOCAL_SHADOW_SHRINK_FRAMES = 60;

/** Spot light shadow maps in the view (layers of one depth array). */
export const MAX_SPOT_SHADOWS = 16;

/** Point light shadow cubes in the view (a cube array). */
export const MAX_CUBE_SHADOWS = 8;

/** `r.shadows.size_cull_threshold`: percent of the screen's area below which a light casts no shadow. */
export const SHADOW_SIZE_CULL_THRESHOLD = 0.25;

/** `r.shadows.maxresolution`: the engine's Medium/High preset. */
export const LOCAL_SHADOW_MAX_RESOLUTION = 1024;

/** The shadow views' near plane (`ShadowViewDesc.ZNear`). */
export const LOCAL_SHADOW_NEAR = 1;

/** Round `count` up to a power of two in `[1, max]`. */
export function nextPow2Clamped(count: number, max: number): number {
  return Math.min(max, count <= 1 ? 1 : 2 ** Math.ceil(Math.log2(count)));
}

/** Total VRAM in bytes for allocated local spot (`spotLayers`) and cube (`cubeCount * 6`) shadow arrays. */
export function localShadowVramBytes(
  resolution: number,
  spotLayers: number,
  cubeCount: number,
  bytesPerTexel = LOCAL_SHADOW_BYTES_PER_TEXEL,
): number {
  return resolution * resolution * (spotLayers + cubeCount * 6) * bytesPerTexel;
}

/**
 * Cap the desired local shadow resolution (power of two, >= 128) so the allocated spot + cube arrays
 * stay within `maxVramBytes`. Returns 1 when no local shadows are requested.
 */
export function capLocalShadowResolution(
  desiredResolution: number,
  spotCount: number,
  cubeCount: number,
  maxVramBytes = LOCAL_SHADOW_DEFAULT_VRAM_BUDGET_BYTES,
  bytesPerTexel = LOCAL_SHADOW_BYTES_PER_TEXEL,
): number {
  if (spotCount <= 0 && cubeCount <= 0)
    return 1;

  const spotLayers = nextPow2Clamped(spotCount, MAX_SPOT_SHADOWS);
  const cubeAlloc = nextPow2Clamped(cubeCount, MAX_CUBE_SHADOWS);

  // Normalize desiredResolution down to a power of two >= LOCAL_SHADOW_MIN_RESOLUTION.
  let res = LOCAL_SHADOW_MIN_RESOLUTION;
  while (res * 2 <= desiredResolution)
    res *= 2;

  if (maxVramBytes <= 0)
    return res;

  while (res > LOCAL_SHADOW_MIN_RESOLUTION && localShadowVramBytes(res, spotLayers, cubeAlloc, bytesPerTexel) > maxVramBytes)
    res >>= 1;

  return res;
}

/**
 * Whether current local shadow allocations are strictly oversized relative to active demand
 * and eligible to shrink once {@link LOCAL_SHADOW_SHRINK_FRAMES} hysteresis elapses.
 */
export function isLocalShadowOversized(
  currentRes: number,
  currentSpots: number,
  currentCubes: number,
  targetRes: number,
  targetSpots: number,
  targetCubes: number,
): boolean {
  const noActiveLights = targetSpots === 0 && targetCubes === 0;
  if (noActiveLights)
    return currentRes > LOCAL_SHADOW_MIN_RESOLUTION || currentSpots > 1 || currentCubes > 1;

  const targetSpotAlloc = nextPow2Clamped(targetSpots, MAX_SPOT_SHADOWS);
  const targetCubeAlloc = nextPow2Clamped(targetCubes, MAX_CUBE_SHADOWS);
  return (
    targetRes <= currentRes / 2
    || targetSpotAlloc <= currentSpots / 2
    || targetCubeAlloc <= currentCubes / 2
  );
}

/** A unit vector, world space. */
export interface Direction {
  /** X component. */
  x: number;
  /** Y component. */
  y: number;
  /** Z component. */
  z: number;
}

/**
 * `ShadowMapper.GetDesiredResolution`: a power of two about the light's size on screen. `screenSizePercent` is the
 * fraction of the screen's area the light covers; `viewportSize` the larger viewport side.
 */
export function getDesiredResolution(screenSizePercent: number, viewportSize: number, maxResolution = LOCAL_SHADOW_MAX_RESOLUTION): number {
  const linearSize = Math.sqrt(Math.max(screenSizePercent, 0)) * viewportSize;
  let pow2 = 1;
  while (pow2 < Math.max(linearSize, 1))
    pow2 *= 2;

  // Round down to the nearest power of two.
  return Math.min(Math.max(pow2 >> 1, 128), maxResolution);
}

/**
 * `ShadowMapper.ComputeBiasScale`: the texel-to-depth ratio (tan(half angle) / resolution) relative to a 45 degree,
 * 1024 texel map, capped at 1.
 */
export function computeBiasScale(halfAngleDegrees: number, resolution: number): number {
  return Math.min(1, (Math.tan((halfAngleDegrees * Math.PI) / 180) * 1024) / Math.max(resolution, 1));
}

/** Write the reverse-Z depth row for a shadow view: clip z = (R - w) / (R - near), so z / w = 1 at near, 0 at R. */
function depthRow(out: Float32Array, w: [number, number, number, number], radius: number): void {
  const far = Math.max(radius, LOCAL_SHADOW_NEAR + 1e-3);
  const scale = 1 / (far - LOCAL_SHADOW_NEAR);
  out[2] = -w[0] * scale;
  out[6] = -w[1] * scale;
  out[10] = -w[2] * scale;
  out[14] = (far - w[3]) * scale;
}

/**
 * The clip matrix of a spot light's shadow view (engine `ShadowViewDesc` with FieldOfView = 2 * ConeOuter, the light's
 * rotation, ZNear 1, ZFar radius), for camera-relative positions. `light` is the light's camera-relative position.
 */
export function spotShadowClip(out: Float32Array, light: Direction, forward: Direction, left: Direction, up: Direction, coneOuterDegrees: number, radius: number): Float32Array {
  const f = 1 / Math.tan((Math.min(Math.max(coneOuterDegrees, 0.5), 89.5) * Math.PI) / 180);
  // Rows: x = -left, y = up (scaled by cot), w = forward, each as dot(p - light, axis).
  const row = (axis: Direction, scale: number): [number, number, number, number] => [
    axis.x * scale,
    axis.y * scale,
    axis.z * scale,
    -(axis.x * light.x + axis.y * light.y + axis.z * light.z) * scale,
  ];

  const x = row(left, -f);
  const y = row(up, f);
  const w = row(forward, 1);
  out[0] = x[0]; out[4] = x[1]; out[8] = x[2]; out[12] = x[3];
  out[1] = y[0]; out[5] = y[1]; out[9] = y[2]; out[13] = y[3];
  out[3] = w[0]; out[7] = w[1]; out[11] = w[2]; out[15] = w[3];
  depthRow(out, w, radius);
  return out;
}

/**
 * D3D/WebGPU cube face selection for a sample direction d: face (+X, -X, +Y, -Y, +Z, -Z) gives (sc, tc, ma) as
 * signed components of d. Texture u = (sc / ma + 1) / 2 runs right, v = (tc / ma + 1) / 2 runs down.
 */
const CUBE_FACES: ReadonlyArray<{ sc: [number, number]; tc: [number, number]; ma: [number, number] }> = [
  { sc: [2, -1], tc: [1, -1], ma: [0, 1] },
  { sc: [2, 1], tc: [1, -1], ma: [0, -1] },
  { sc: [0, 1], tc: [2, 1], ma: [1, 1] },
  { sc: [0, 1], tc: [2, -1], ma: [1, -1] },
  { sc: [0, 1], tc: [1, -1], ma: [2, 1] },
  { sc: [0, -1], tc: [1, -1], ma: [2, -1] },
];

/**
 * The clip matrix for face `face` (0-5, in GPU cube order) of a point light's shadow cube, for camera-relative
 * positions. like the engine (`ProjectedShadowCube.hlsl` samples with the direction from the surface to the light), face f
 * holds the points the sample direction `light - point` selects face f for, so every face keeps the main view's
 * winding. Depth is reverse-Z along the face axis, 1 at the near plane and 0 at the radius.
 */
export function cubeShadowClip(out: Float32Array, light: Direction, face: number, radius: number): Float32Array {
  const spec = CUBE_FACES[face];
  const l = [light.x, light.y, light.z];
  // A component of d = light - p as a row over p: -axis . p + light[axis].
  const row = ([axis, sign]: [number, number]): [number, number, number, number] => {
    const r: [number, number, number, number] = [0, 0, 0, 0];
    r[axis] = -sign;
    r[3] = sign * l[axis];
    return r;
  };

  const x = row(spec.sc);
  const tc = row(spec.tc);
  const y: [number, number, number, number] = [-tc[0], -tc[1], -tc[2], -tc[3]];
  const w = row(spec.ma);
  out[0] = x[0]; out[4] = x[1]; out[8] = x[2]; out[12] = x[3];
  out[1] = y[0]; out[5] = y[1]; out[9] = y[2]; out[13] = y[3];
  out[3] = w[0]; out[7] = w[1]; out[11] = w[2]; out[15] = w[3];
  depthRow(out, w, radius);
  return out;
}

/**
 * the engine's `ScaleBias * viewProjection` for a projected shadow: clip to shadow texture space, u = x / 2 + w / 2,
 * v = -y / 2 + w / 2 (down the texture), z and w unchanged. Column major, like `clip`.
 */
export function shadowTextureMatrix(out: Float32Array, clip: ArrayLike<number>): Float32Array {
  for (let c = 0; c < 4; c++) {
    const x = clip[c * 4], y = clip[c * 4 + 1], z = clip[c * 4 + 2], w = clip[c * 4 + 3];
    out[c * 4] = 0.5 * x + 0.5 * w;
    out[c * 4 + 1] = -0.5 * y + 0.5 * w;
    out[c * 4 + 2] = z;
    out[c * 4 + 3] = w;
  }

  return out;
}

/**
 * The six planes (xyz normal, w distance; inside where dot(n, p) + w >= 0) of a reverse-Z clip matrix: left, right,
 * bottom, top, near (z <= w) and far (z >= 0).
 */
export function clipPlanes(out: Float64Array, clip: ArrayLike<number>): Float64Array {
  const row = (r: number) => [clip[r], clip[4 + r], clip[8 + r], clip[12 + r]];
  const r0 = row(0), r1 = row(1), r2 = row(2), r3 = row(3);
  const planes = [
    r3.map((v, i) => v + r0[i]),
    r3.map((v, i) => v - r0[i]),
    r3.map((v, i) => v + r1[i]),
    r3.map((v, i) => v - r1[i]),
    r3.map((v, i) => v - r2[i]),
    r2,
  ];

  for (let i = 0; i < 6; i++) {
    const p = planes[i];
    const length = Math.hypot(p[0], p[1], p[2]) || 1;
    out[i * 4] = p[0] / length;
    out[i * 4 + 1] = p[1] / length;
    out[i * 4 + 2] = p[2] / length;
    out[i * 4 + 3] = p[3] / length;
  }

  return out;
}

/** Whether a sphere is at least partly inside the planes from {@link clipPlanes}. */
export function sphereInPlanes(planes: Float64Array, x: number, y: number, z: number, radius: number): boolean {
  for (let i = 0; i < 24; i += 4) {
    if (planes[i] * x + planes[i + 1] * y + planes[i + 2] * z + planes[i + 3] < -radius)
      return false;
  }

  return true;
}

/** Transform a camera-relative point by a column-major clip matrix. */
export function transformPoint(m: ArrayLike<number>, x: number, y: number, z: number): [number, number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
    m[3] * x + m[7] * y + m[11] * z + m[15],
  ];
}

/** `GetCubemapFace` (ProjectedShadowCube.hlsl): the face a direction samples, ties going to x then y. */
export function cubemapFace(x: number, y: number, z: number): number {
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  const max = Math.max(ax, ay, az);
  if (max === ax)
    return x >= 0 ? 0 : 1;
  if (max === ay)
    return y >= 0 ? 2 : 3;
  return z >= 0 ? 4 : 5;
}
