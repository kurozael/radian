/**
 * Borealis-inspired clustered compute light culling (`LightBinnerFeature.cs` / `LightBinnerFeature.Lights.cs`).
 *
 * Bins up to {@link MAX_CLUSTERED_LIGHTS} dynamic point and spot lights into a 3D log-Z frustum
 * cluster grid (default 16x9x24 = 3,456 clusters) via a WGSL compute shader, with:
 * - `encoder.clearBuffer()` empty-view fast path when zero dynamic lights are active
 * - Power-of-2 hysteresis sizing for `clusterIndices` (grows immediately, shrinks below 1/4 capacity)
 * - Borealis `sortLightsByImportance` screen-size + distance priority ordering
 * - Exact Group 2 bindings 12..15 contract shared with `shaders/lighting.ts`
 */

import { BINNED_LIGHT_FLOATS, LightType } from "./light-packing.ts";
import { PipelineCompiles } from "./pipeline-cache.ts";

/** Default cluster grid X tiles (matches 16:9 aspect ratio with square screen tiles). */
export const CLUSTER_COUNT_X = 16;

/** Default cluster grid Y tiles. */
export const CLUSTER_COUNT_Y = 9;

/** Default logarithmic depth slices along the camera view axis. */
export const CLUSTER_COUNT_Z = 24;

/** Default total clusters (`16 * 9 * 24 = 3456`). */
export const CLUSTER_COUNT = CLUSTER_COUNT_X * CLUSTER_COUNT_Y * CLUSTER_COUNT_Z;

/** Default maximum dynamic lights stored in the clustered storage buffer. */
export const MAX_CLUSTERED_LIGHTS = 512;

/** Maximum dynamic lights assignable to any single cluster. */
export const MAX_LIGHTS_PER_CLUSTER = 64;

/** Float count of the fragment-facing `ClusterParams` uniform (4 vec4f = 64 bytes). */
export const CLUSTER_PARAMS_FLOATS = 16;

/** Float count of the compute culling uniform (7 vec4f = 112 bytes, padded to 128 bytes). */
const CLUSTER_CULL_UNIFORM_FLOATS = 32;

/** Square root of 3 for bounding-sphere screen-size importance estimation. */
const SQRT3 = Math.sqrt(3);

/** Configuration options for {@link LightClusterBinner}. */
export interface LightClusterBinnerOptions {
  clustersX?: number;
  clustersY?: number;
  clustersZ?: number;
  maxLights?: number;
  maxLightsPerCluster?: number;
}

/** Log-Z depth slicing parameters matching Borealis `ClusterConstants.ZParams`. */
export interface ClusterZParams {
  logScale: number;
  logBias: number;
  near: number;
  far: number;
}

/** Camera/view descriptor passed to {@link LightClusterBinner.cull}. */
export interface ClusterCullView {
  /** Camera right unit vector (world space). */
  right: { x: number; y: number; z: number };
  /** Camera up unit vector (world space). */
  up: { x: number; y: number; z: number };
  /** Camera forward unit vector (world space). */
  forward: { x: number; y: number; z: number };
  /** tan(horizontalFov / 2). */
  tanHalfX: number;
  /** tan(verticalFov / 2). */
  tanHalfY: number;
  /** Near clip plane distance. */
  zNear: number;
  /** Far clip plane distance for log-Z cluster slicing. */
  zFar: number;
  /** Viewport width in pixels. */
  viewportWidth: number;
  /** Viewport height in pixels. */
  viewportHeight: number;
}

/** One entry scored for {@link sortLightsByImportance}. */
export interface ImportanceLightEntry<T = unknown> {
  /** Normalized screen size in `[0, 1]`. */
  size: number;
  /** Distance from camera in world units. */
  distance: number;
  /** Light payload or index. */
  light: T;
}

/** Diagnostic snapshot of {@link LightClusterBinner} state. */
export interface LightClusterBinnerStats {
  clustersX: number;
  clustersY: number;
  clustersZ: number;
  clusterCount: number;
  lightCount: number;
  lightCapacity: number;
  indexBufferElements: number;
  bufferVersion: number;
  usedClearFastPath: boolean;
}

/** Compute logarithmic Z-slicing constants for `[zNear, zFar]` across `clustersZ` slices. */
export function computeClusterZParams(zNear: number, zFar: number, clustersZ = CLUSTER_COUNT_Z): ClusterZParams {
  const near = Math.max(zNear, 0.0001);
  const far = Math.max(zFar, near + 0.01);
  const logScale = clustersZ / Math.log(far / near);
  const logBias = -Math.log(near) * logScale;
  return { logScale, logBias, near, far };
}

/** Map a positive linear view depth to its log-Z cluster slice index in `[0, clustersZ - 1]`. */
export function clusterDepthSlice(linearZ: number, logScale: number, logBias: number, clustersZ = CLUSTER_COUNT_Z): number {
  const raw = Math.floor(logScale * Math.log(Math.max(linearZ, 1e-7)) + logBias);
  return raw < 0 ? 0 : raw >= clustersZ ? clustersZ - 1 : raw;
}

/** Return the `[zNearSlice, zFarSlice]` linear view-depth interval for slice `slice`. */
export function clusterSliceDepthBounds(slice: number, near: number, far: number, clustersZ = CLUSTER_COUNT_Z): [number, number] {
  const ratio = far / near;
  return [
    near * Math.pow(ratio, slice / clustersZ),
    near * Math.pow(ratio, (slice + 1) / clustersZ),
  ];
}

/** Flatten 3D cluster coordinates `(cx, cy, cz)` to a linear cluster buffer index. */
export function clusterIndex(cx: number, cy: number, cz: number, clustersX = CLUSTER_COUNT_X, clustersY = CLUSTER_COUNT_Y): number {
  return (cz * clustersY + cy) * clustersX + cx;
}

/**
 * Power-of-two slots per cluster capped at `max` (Borealis `LightBinnerFeature.ClusterCapacity`).
 * Returns 0 when `count <= 0`.
 */
export function clusterCapacity(count: number, max = MAX_LIGHTS_PER_CLUSTER): number {
  if (count <= 0)
    return 0;
  let pow2 = 1;
  while (pow2 < count && pow2 < max)
    pow2 *= 2;
  return Math.min(pow2, max);
}

/**
 * Hysteresis check matching Borealis `LightBinnerFeature.SizeClusterIndices`:
 * grows immediately when `currentElements < needed`, and shrinks only when
 * `Math.floor(currentElements / 4) >= needed` to prevent per-frame buffer thrashing.
 */
export function shouldResizeClusterIndices(currentElements: number, neededElements: number): boolean {
  const needed = Math.max(1, neededElements);
  if (currentElements < needed)
    return true;
  return Math.floor(currentElements / 4) >= needed;
}

/**
 * Compute bounding-sphere screen-size importance factor in `[0, 1]`
 * (Borealis `LightBinnerFeature.ComputeScreenSize`).
 */
export function computeLightScreenSize(distance: number, radius: number, tanHalfFov: number): number {
  const effectiveRadius = radius * SQRT3;
  if (distance < effectiveRadius)
    return 1;
  const denom = distance * Math.max(tanHalfFov, 1e-6);
  const ratio = effectiveRadius / denom;
  return ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
}

function compareImportance(a: ImportanceLightEntry<unknown>, b: ImportanceLightEntry<unknown>): number {
  return b.size - a.size || a.distance - b.distance;
}

/**
 * Order dynamic lights by screen-size importance descending, then camera distance ascending
 * (Borealis `LightBinnerFeature.SortByImportance`). Cluster overflow drops least important lights.
 */
export function sortLightsByImportance<T>(entries: ImportanceLightEntry<T>[], count = entries.length): void {
  if (count <= 1)
    return;
  if (count === entries.length) {
    entries.sort(compareImportance);
    return;
  }
  const prevLen = entries.length;
  entries.length = count;
  entries.sort(compareImportance);
  entries.length = prevLen;
}

/**
 * Pure-CPU reference test mirroring {@link CLUSTER_CULL_WGSL}: whether a camera-relative
 * light sphere (and optional spot cone) intersects cluster `(cx, cy, cz)`.
 */
export function cpuTestLightCluster(
  cx: number,
  cy: number,
  cz: number,
  clustersX: number,
  clustersY: number,
  clustersZ: number,
  view: ClusterCullView,
  lightRelX: number,
  lightRelY: number,
  lightRelZ: number,
  lightRadius: number,
  spotDirX = 0,
  spotDirY = 0,
  spotDirZ = 0,
  cosOuter = -1,
): boolean {
  const [z0, z1] = clusterSliceDepthBounds(cz, Math.max(view.zNear, 0.0001), Math.max(view.zFar, Math.max(view.zNear, 0.0001) + 0.01), clustersZ);
  const vx = lightRelX * view.right.x + lightRelY * view.right.y + lightRelZ * view.right.z;
  const vy = lightRelX * view.up.x + lightRelY * view.up.y + lightRelZ * view.up.z;
  const vz = lightRelX * view.forward.x + lightRelY * view.forward.y + lightRelZ * view.forward.z;

  if (vz + lightRadius < z0 || vz - lightRadius > z1)
    return false;

  const ndcX0 = (cx / clustersX) * 2 - 1;
  const ndcX1 = ((cx + 1) / clustersX) * 2 - 1;
  // WebGPU pixel Y=0 is screen top (NDC +1), pixel Y=H is screen bottom (NDC -1).
  const ndcYTop = 1 - (cy / clustersY) * 2;
  const ndcYBot = 1 - ((cy + 1) / clustersY) * 2;

  const minX = Math.min(ndcX0 * z0, ndcX0 * z1) * view.tanHalfX;
  const maxX = Math.max(ndcX1 * z0, ndcX1 * z1) * view.tanHalfX;
  const minY = Math.min(ndcYBot * z0, ndcYBot * z1) * view.tanHalfY;
  const maxY = Math.max(ndcYTop * z0, ndcYTop * z1) * view.tanHalfY;

  const px = vx < minX ? minX : vx > maxX ? maxX : vx;
  const py = vy < minY ? minY : vy > maxY ? maxY : vy;
  const pz = vz < z0 ? z0 : vz > z1 ? z1 : vz;
  const dx = px - vx;
  const dy = py - vy;
  const dz = pz - vz;
  if (dx * dx + dy * dy + dz * dz > lightRadius * lightRadius)
    return false;

  // Optional spot cone culling when cosOuter > 0 (outer half-angle < 90 degrees).
  if (cosOuter > 0) {
    const dirLen = Math.hypot(spotDirX, spotDirY, spotDirZ);
    if (dirLen > 1e-6) {
      const sdx = (spotDirX * view.right.x + spotDirY * view.right.y + spotDirZ * view.right.z) / dirLen;
      const sdy = (spotDirX * view.up.x + spotDirY * view.up.y + spotDirZ * view.up.z) / dirLen;
      const sdz = (spotDirX * view.forward.x + spotDirY * view.forward.y + spotDirZ * view.forward.z) / dirLen;

      const acx = (minX + maxX) * 0.5;
      const acy = (minY + maxY) * 0.5;
      const acz = (z0 + z1) * 0.5;
      const aabbRadius = Math.hypot((maxX - minX) * 0.5, (maxY - minY) * 0.5, (z1 - z0) * 0.5);

      const tcx = acx - vx;
      const tcy = acy - vy;
      const tcz = acz - vz;
      const distSq = tcx * tcx + tcy * tcy + tcz * tcz;
      const along = tcx * sdx + tcy * sdy + tcz * sdz;
      if (along < -aabbRadius)
        return false;

      const sinOuter = Math.sqrt(Math.max(1 - cosOuter * cosOuter, 0));
      const perp = Math.sqrt(Math.max(distSq - along * along, 0));
      if (perp * cosOuter - along * sinOuter > aabbRadius)
        return false;
    }
  }

  return true;
}

/** WGSL compute shader assigning dynamic point and spot lights into log-Z frustum clusters. */
export const CLUSTER_CULL_WGSL = /* wgsl */ `
struct BinnedLight {
  PositionRadius: vec4f,
  DirectionType: vec4f,
  ColorFlags: vec4f,
  Falloff: vec4f,
  SpotLightInnerOuterConeCosines: vec4f,
  Shadow: vec4f,
};

struct ClusterCullUniform {
  // (clustersX, clustersY, clustersZ, totalClusters)
  counts: vec4f,
  // (1/clustersX, 1/clustersY, 1/clustersZ, lightCount)
  invCounts: vec4f,
  // (logScale, logBias, zNear, zFar)
  zParams: vec4f,
  // (viewportW, viewportH, slotStride, activeCap)
  screenAndCap: vec4f,
  // xyz = camera right, w = tanHalfX
  camRight: vec4f,
  // xyz = camera up, w = tanHalfY
  camUp: vec4f,
  // xyz = camera forward, w = lightCount
  camForward: vec4f,
  _pad: vec4f,
};

@group(0) @binding(0) var<uniform> cull: ClusterCullUniform;
@group(0) @binding(1) var<storage, read> lights: array<BinnedLight>;
@group(0) @binding(2) var<storage, read_write> clusterCounts: array<u32>;
@group(0) @binding(3) var<storage, read_write> clusterIndices: array<u32>;

@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let dims = vec3u(u32(cull.counts.x), u32(cull.counts.y), u32(cull.counts.z));
  if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) {
    return;
  }

  let cx = gid.x;
  let cy = gid.y;
  let cz = gid.z;
  let clusterIdx = (cz * dims.y + cy) * dims.x + cx;
  let lightCount = u32(cull.invCounts.w);
  let slotStride = u32(cull.screenAndCap.z);

  if (lightCount == 0u || slotStride == 0u) {
    clusterCounts[clusterIdx] = 0u;
    return;
  }

  let near = cull.zParams.z;
  let far = cull.zParams.w;
  let zRatio = far / near;
  let z0 = near * pow(zRatio, f32(cz) * cull.invCounts.z);
  let z1 = near * pow(zRatio, f32(cz + 1u) * cull.invCounts.z);

  let ndcX0 = f32(cx) * cull.invCounts.x * 2.0 - 1.0;
  let ndcX1 = f32(cx + 1u) * cull.invCounts.x * 2.0 - 1.0;
  let ndcYTop = 1.0 - f32(cy) * cull.invCounts.y * 2.0;
  let ndcYBot = 1.0 - f32(cy + 1u) * cull.invCounts.y * 2.0;

  let tanX = cull.camRight.w;
  let tanY = cull.camUp.w;
  let minX = min(ndcX0 * z0, ndcX0 * z1) * tanX;
  let maxX = max(ndcX1 * z0, ndcX1 * z1) * tanX;
  let minY = min(ndcYBot * z0, ndcYBot * z1) * tanY;
  let maxY = max(ndcYTop * z0, ndcYTop * z1) * tanY;

  let aabbMin = vec3f(minX, minY, z0);
  let aabbMax = vec3f(maxX, maxY, z1);
  let aabbCenter = (aabbMin + aabbMax) * 0.5;
  let aabbRadius = length((aabbMax - aabbMin) * 0.5);

  let baseOffset = clusterIdx * slotStride;
  var written = 0u;

  for (var i = 0u; i < lightCount; i++) {
    let posRad = lights[i].PositionRadius;
    let radius = posRad.w;
    if (radius <= 0.0) {
      continue;
    }

    let vPos = vec3f(
      dot(posRad.xyz, cull.camRight.xyz),
      dot(posRad.xyz, cull.camUp.xyz),
      dot(posRad.xyz, cull.camForward.xyz),
    );

    if (vPos.z + radius < z0 || vPos.z - radius > z1) {
      continue;
    }

    let closest = clamp(vPos, aabbMin, aabbMax);
    let diff = closest - vPos;
    if (dot(diff, diff) > radius * radius) {
      continue;
    }

    let dirType = lights[i].DirectionType;
    if (i32(dirType.w) == ${LightType.Spot}) {
      let cosOuter = lights[i].SpotLightInnerOuterConeCosines.y;
      if (cosOuter > 0.0) {
        let vDir = vec3f(
          dot(dirType.xyz, cull.camRight.xyz),
          dot(dirType.xyz, cull.camUp.xyz),
          dot(dirType.xyz, cull.camForward.xyz),
        );
        let toCluster = aabbCenter - vPos;
        let distSq = dot(toCluster, toCluster);
        let along = dot(toCluster, vDir);
        if (along < -aabbRadius) {
          continue;
        }
        let sinOuter = sqrt(max(1.0 - cosOuter * cosOuter, 0.0));
        let perp = sqrt(max(distSq - along * along, 0.0));
        if (perp * cosOuter - along * sinOuter > aabbRadius) {
          continue;
        }
      }
    }

    clusterIndices[baseOffset + written] = i;
    written += 1u;
    if (written >= slotStride) {
      break;
    }
  }

  clusterCounts[clusterIdx] = written;
}
`;

/**
 * GPU clustered light binner managing the dynamic light storage buffer, log-Z cluster
 * count/index buffers, power-of-2 hysteresis resizing, and compute culling dispatch.
 */
export class LightClusterBinner {
  readonly clustersX: number;
  readonly clustersY: number;
  readonly clustersZ: number;
  readonly clusterCount: number;
  readonly maxLights: number;
  readonly maxLightsPerCluster: number;

  /** Fragment-facing `ClusterParams` uniform (Group 2, binding 15). */
  readonly paramsBuffer: GPUBuffer;

  /** Dynamic lights storage buffer (Group 2, binding 12). */
  readonly lightsBuffer: GPUBuffer;

  /** Per-cluster light count buffer (Group 2, binding 13). */
  readonly clusterCountsBuffer: GPUBuffer;

  /** Per-cluster light index buffer (Group 2, binding 14), resized with power-of-2 hysteresis. */
  private _clusterIndicesBuffer: GPUBuffer;

  /** Compute-only uniform buffer containing `ClusterParams` + camera basis. */
  private readonly cullUniformBuffer: GPUBuffer;
  private readonly paramsData = new Float32Array(CLUSTER_PARAMS_FLOATS);
  private readonly cullData = new Float32Array(CLUSTER_CULL_UNIFORM_FLOATS);

  private readonly computeLayout: GPUBindGroupLayout;
  private computePipeline: GPUComputePipeline | null = null;
  private computeBindGroup: GPUBindGroup | null = null;

  private _lightCount = 0;
  private _lightCapacity = 0;
  private _indexElements = 1;
  private _bufferVersion = 1;
  private _usedClearFastPath = true;

  constructor(private readonly device: GPUDevice, options: LightClusterBinnerOptions = {}) {
    this.clustersX = Math.max(1, Math.trunc(options.clustersX ?? CLUSTER_COUNT_X));
    this.clustersY = Math.max(1, Math.trunc(options.clustersY ?? CLUSTER_COUNT_Y));
    this.clustersZ = Math.max(1, Math.trunc(options.clustersZ ?? CLUSTER_COUNT_Z));
    this.clusterCount = this.clustersX * this.clustersY * this.clustersZ;
    this.maxLights = Math.max(1, Math.trunc(options.maxLights ?? MAX_CLUSTERED_LIGHTS));
    this.maxLightsPerCluster = Math.max(1, Math.trunc(options.maxLightsPerCluster ?? MAX_LIGHTS_PER_CLUSTER));

    this.paramsBuffer = device.createBuffer({
      label: "cluster lighting params",
      size: CLUSTER_PARAMS_FLOATS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.cullUniformBuffer = device.createBuffer({
      label: "cluster cull uniform",
      size: CLUSTER_CULL_UNIFORM_FLOATS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.lightsBuffer = device.createBuffer({
      label: "clustered dynamic lights",
      size: this.maxLights * BINNED_LIGHT_FLOATS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.clusterCountsBuffer = device.createBuffer({
      label: "cluster light counts",
      size: this.clusterCount * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this._clusterIndicesBuffer = device.createBuffer({
      label: "cluster light indices",
      size: 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    this.computeLayout = device.createBindGroupLayout({
      label: "cluster light culling",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      ],
    });

    // Write safe default inactive params (screenAndCap.w = 0 -> flat fallback until cull() runs).
    this.paramsData[0] = this.clustersX;
    this.paramsData[1] = this.clustersY;
    this.paramsData[2] = this.clustersZ;
    this.paramsData[3] = this.clusterCount;
    this.paramsData[4] = 1 / this.clustersX;
    this.paramsData[5] = 1 / this.clustersY;
    this.paramsData[6] = 1 / this.clustersZ;
    this.paramsData[7] = 0;
    device.queue.writeBuffer(this.paramsBuffer, 0, this.paramsData);

    // Warm the compute pipeline asynchronously without stalling startup.
    const module = device.createShaderModule({ label: "cluster light culling", code: CLUSTER_CULL_WGSL });
    const pipelineLayout = device.createPipelineLayout({ label: "cluster light culling", bindGroupLayouts: [this.computeLayout] });
    if (typeof device.createComputePipelineAsync === "function") {
      void device.createComputePipelineAsync({
        label: "cluster light culling",
        layout: pipelineLayout,
        compute: { module, entryPoint: "main" },
      }).then((pipeline) => {
        if (!this.computePipeline)
          this.computePipeline = pipeline;
      }).catch(() => {
        // Fallback sync compile will run on demand in ensurePipeline().
      });
    }
  }

  /** Active per-cluster light index buffer (may change across frames; watch {@link bufferVersion}). */
  get clusterIndicesBuffer(): GPUBuffer {
    return this._clusterIndicesBuffer;
  }

  /** Monotonic version incremented whenever any exposed GPUBuffer is recreated. */
  get bufferVersion(): number {
    return this._bufferVersion;
  }

  /** Number of lights currently uploaded for the active frame. */
  get lightCount(): number {
    return this._lightCount;
  }

  /** Current per-cluster power-of-2 light slot stride. */
  get lightCapacity(): number {
    return this._lightCapacity;
  }

  /** Diagnostic snapshot of cluster grid, capacities, and fast-path state. */
  get stats(): LightClusterBinnerStats {
    return {
      clustersX: this.clustersX,
      clustersY: this.clustersY,
      clustersZ: this.clustersZ,
      clusterCount: this.clusterCount,
      lightCount: this._lightCount,
      lightCapacity: this._lightCapacity,
      indexBufferElements: this._indexElements,
      bufferVersion: this._bufferVersion,
      usedClearFastPath: this._usedClearFastPath,
    };
  }

  /**
   * Upload `lightCount` packed `BinnedLight` structs (stride {@link BINNED_LIGHT_FLOATS} floats)
   * and size `clusterIndicesBuffer` using Borealis power-of-2 hysteresis.
   * Returns `true` if `clusterIndicesBuffer` was reallocated (caller must invalidate bind groups).
   */
  uploadLights(packedLights: Float32Array, lightCount: number): boolean {
    const count = Math.min(Math.max(0, Math.trunc(lightCount)), this.maxLights);
    this._lightCount = count;
    this._lightCapacity = clusterCapacity(count, this.maxLightsPerCluster);

    const needed = Math.max(1, this.clusterCount * this._lightCapacity);
    let reallocated = false;
    if (shouldResizeClusterIndices(this._indexElements, needed)) {
      this._clusterIndicesBuffer.destroy();
      this._indexElements = needed;
      this._clusterIndicesBuffer = this.device.createBuffer({
        label: "cluster light indices",
        size: needed * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.computeBindGroup = null;
      this._bufferVersion++;
      reallocated = true;
    }

    if (count > 0)
      this.device.queue.writeBuffer(this.lightsBuffer, 0, packedLights.buffer, packedLights.byteOffset, count * BINNED_LIGHT_FLOATS * 4);

    return reallocated;
  }

  /**
   * Run clustered light culling into `clusterCountsBuffer` and `clusterIndicesBuffer` for `view`.
   * Uses `encoder.clearBuffer()` empty-view fast path when zero dynamic lights are active.
   */
  cull(encoder: GPUCommandEncoder, view: ClusterCullView): void {
    const z = computeClusterZParams(view.zNear, view.zFar, this.clustersZ);
    const viewportW = Math.max(view.viewportWidth, 1);
    const viewportH = Math.max(view.viewportHeight, 1);
    const slotStride = Math.max(this._lightCapacity, 1);
    const activeCap = this._lightCount > 0 ? this._lightCapacity : 0;

    const p = this.paramsData;
    p[0] = this.clustersX;
    p[1] = this.clustersY;
    p[2] = this.clustersZ;
    p[3] = this.clusterCount;
    p[4] = 1 / this.clustersX;
    p[5] = 1 / this.clustersY;
    p[6] = 1 / this.clustersZ;
    p[7] = this._lightCount;
    p[8] = z.logScale;
    p[9] = z.logBias;
    p[10] = z.near;
    p[11] = z.far;
    p[12] = viewportW;
    p[13] = viewportH;
    p[14] = slotStride;
    p[15] = activeCap;
    this.device.queue.writeBuffer(this.paramsBuffer, 0, p);

    // Empty-view fast path (Borealis LightBinnerFeature.cs:339): skip compute dispatch completely.
    if (this._lightCount === 0) {
      this._usedClearFastPath = true;
      encoder.clearBuffer(this.clusterCountsBuffer);
      return;
    }

    this._usedClearFastPath = false;
    const c = this.cullData;
    c.set(p, 0);
    c[16] = view.right.x;
    c[17] = view.right.y;
    c[18] = view.right.z;
    c[19] = view.tanHalfX;
    c[20] = view.up.x;
    c[21] = view.up.y;
    c[22] = view.up.z;
    c[23] = view.tanHalfY;
    c[24] = view.forward.x;
    c[25] = view.forward.y;
    c[26] = view.forward.z;
    c[27] = this._lightCount;
    this.device.queue.writeBuffer(this.cullUniformBuffer, 0, c);

    const pipeline = this.ensurePipeline();
    const bindGroup = this.ensureComputeBindGroup();
    const pass = encoder.beginComputePass({ label: "cluster light culling" });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(
      Math.ceil(this.clustersX / 4),
      Math.ceil(this.clustersY / 4),
      Math.ceil(this.clustersZ / 4),
    );
    pass.end();
  }

  /** Destroy all GPU buffers owned by this binner. */
  dispose(): void {
    this.paramsBuffer.destroy();
    this.cullUniformBuffer.destroy();
    this.lightsBuffer.destroy();
    this.clusterCountsBuffer.destroy();
    this._clusterIndicesBuffer.destroy();
    this.computeBindGroup = null;
  }

  /** The culling pipeline's descriptor (explicit layout, so a warmed and a synchronously made pipeline are alike). */
  private pipelineDescriptor(): GPUComputePipelineDescriptor {
    this.cullModule ??= this.device.createShaderModule({ label: "cluster light culling", code: CLUSTER_CULL_WGSL });
    const layout = this.device.createPipelineLayout({ label: "cluster light culling", bindGroupLayouts: [this.computeLayout] });
    return { label: "cluster light culling", layout, compute: { module: this.cullModule, entryPoint: "main" } };
  }

  /** The culling shader module, created once. */
  private cullModule: GPUShaderModule | null = null;

  /** The culling pipeline compiling ahead of the first light, or null. */
  private warming: Promise<void> | null = null;

  /** Compile the culling pipeline ahead of the first frame with clustered lights; resolves when it is ready. */
  warmPipeline(): Promise<void> {
    if (this.computePipeline || typeof this.device.createComputePipelineAsync !== "function")
      return Promise.resolve();

    if (this.warming)
      return this.warming;

    PipelineCompiles.pending++;
    this.warming = this.device.createComputePipelineAsync(this.pipelineDescriptor())
      .then((pipeline) => {
        this.computePipeline ??= pipeline;
      })
      .catch(() => {
        // The synchronous path reports the error on first use.
      })
      .finally(() => {
        PipelineCompiles.pending = Math.max(0, PipelineCompiles.pending - 1);
      });
    return this.warming;
  }

  private ensurePipeline(): GPUComputePipeline {
    this.computePipeline ??= this.device.createComputePipeline(this.pipelineDescriptor());
    return this.computePipeline;
  }

  private ensureComputeBindGroup(): GPUBindGroup {
    if (!this.computeBindGroup) {
      this.computeBindGroup = this.device.createBindGroup({
        label: "cluster light culling",
        layout: this.computeLayout,
        entries: [
          { binding: 0, resource: { buffer: this.cullUniformBuffer } },
          { binding: 1, resource: { buffer: this.lightsBuffer } },
          { binding: 2, resource: { buffer: this.clusterCountsBuffer } },
          { binding: 3, resource: { buffer: this._clusterIndicesBuffer } },
        ],
      });
    }
    return this.computeBindGroup;
  }
}
