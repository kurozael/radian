/**
 * Dynamic SAH AABB spatial tree and squared-distance screen-size culling, ported from Borealis
 * (`Borealis/Culling/SpatialTree.cs`, `SpatialTree.Queries.cs`, `SizeCull.cs`).
 *
 * Uses flat typed arrays (Float64 coordinates for 40km+ open-space precision without jitter, Int32 links)
 * so queries allocate zero objects per frame.
 */

const NULL_NODE = -1;

/** How much of an axis-aligned box a query volume covers. */
export const enum Containment {
  Outside = 0,
  Intersects = 1,
  Inside = 2,
}

/** Query predicate evaluated against tree nodes during traversal. */
export interface SpatialQuery {
  /** Classify a node's padded AABB against the query volume. */
  test(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): Containment;
  /** Conservatively reject an entire subtree (even when already inside the query volume). */
  reject(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): boolean;
}

/**
 * Screen-size culling compared squared to avoid per-object square roots.
 * Supports perspective views (ratio of radius^2 to dist^2), orthographic views,
 * directional shadow cascades (world texel size), and local shadow views.
 */
export class SizeCull {
  readonly cameraX: number;
  readonly cameraY: number;
  readonly cameraZ: number;
  readonly thresholdSq: number;
  readonly minRadiusSq: number;

  private constructor(cameraX: number, cameraY: number, cameraZ: number, thresholdSq: number, minRadiusSq: number) {
    this.cameraX = cameraX;
    this.cameraY = cameraY;
    this.cameraZ = cameraZ;
    this.thresholdSq = thresholdSq;
    this.minRadiusSq = minRadiusSq;
  }

  /** No size culling. */
  static disabled(): SizeCull {
    return SizeCull.DISABLED;
  }

  private static readonly DISABLED = new SizeCull(0, 0, 0, 0, 0);

  /**
   * Perspective screen-size cull: culls objects whose bounding sphere subtends less than
   * `sizeCullThreshold` (fraction of viewport width/height, e.g. 0.004) at `fovDegrees`.
   */
  static perspective(cameraX: number, cameraY: number, cameraZ: number, fovDegrees: number, sizeCullThreshold: number): SizeCull {
    if (sizeCullThreshold <= 0 || fovDegrees <= 0)
      return SizeCull.DISABLED;

    const threshold = sizeCullThreshold * Math.tan((fovDegrees * Math.PI) / 360);
    if (!Number.isFinite(threshold) || threshold <= 0)
      return SizeCull.DISABLED;

    return new SizeCull(cameraX, cameraY, cameraZ, threshold * threshold, 0);
  }

  /** Orthographic screen-size cull: constant minimum bounding-sphere radius independent of depth. */
  static orthographic(orthoWidth: number, sizeCullThreshold: number): SizeCull {
    if (orthoWidth <= 0 || sizeCullThreshold <= 0)
      return SizeCull.DISABLED;

    const minRadius = orthoWidth * sizeCullThreshold * 0.5;
    if (!Number.isFinite(minRadius) || minRadius <= 0)
      return SizeCull.DISABLED;

    return new SizeCull(0, 0, 0, 0, minRadius * minRadius);
  }

  /** Orthographic directional cascade cull: rejects casters smaller than `minTexels` shadow texels. */
  static forCascade(cascadeWorldWidth: number, shadowResolution: number, minTexels = 1.0): SizeCull {
    if (cascadeWorldWidth <= 0 || minTexels <= 0)
      return SizeCull.DISABLED;

    const texel = cascadeWorldWidth / Math.max(shadowResolution, 1);
    const minRadius = texel * minTexels * 0.5;
    if (!Number.isFinite(minRadius) || minRadius <= 0)
      return SizeCull.DISABLED;

    return new SizeCull(0, 0, 0, 0, minRadius * minRadius);
  }

  /** Perspective local shadow (spot/cube face) cull by shadow texels seen from the light. */
  static forLocalShadow(lightX: number, lightY: number, lightZ: number, fovDegrees: number, shadowResolution: number, minTexels = 1.0): SizeCull {
    if (minTexels <= 0 || fovDegrees <= 0)
      return SizeCull.DISABLED;

    const texels = minTexels / Math.max(shadowResolution, 1);
    const threshold = texels * Math.tan((fovDegrees * Math.PI) / 360);
    if (!Number.isFinite(threshold) || threshold <= 0)
      return SizeCull.DISABLED;

    return new SizeCull(lightX, lightY, lightZ, threshold * threshold, 0);
  }

  /** True when culling is active. */
  get enabled(): boolean {
    return this.thresholdSq > 0 || this.minRadiusSq > 0;
  }

  /** Whether an object with center `(cx, cy, cz)` and half-extents `(ex, ey, ez)` is too small to draw. */
  culls(cx: number, cy: number, cz: number, ex: number, ey: number, ez: number): boolean {
    const radiusSq = ex * ex + ey * ey + ez * ez;
    if (this.minRadiusSq > 0)
      return radiusSq < this.minRadiusSq;

    if (this.thresholdSq <= 0)
      return false;

    const dx = cx - this.cameraX;
    const dy = cy - this.cameraY;
    const dz = cz - this.cameraZ;
    const distSq = dx * dx + dy * dy + dz * dz;
    // Camera inside the bounding sphere counts as full screen.
    return distSq > radiusSq && radiusSq < this.thresholdSq * distSq;
  }

  /** Whether a bounding sphere `(cx, cy, cz, radius)` is too small to draw (zero `sqrt`). */
  cullsSphere(cx: number, cy: number, cz: number, radius: number): boolean {
    const radiusSq = radius * radius;
    if (this.minRadiusSq > 0)
      return radiusSq < this.minRadiusSq;

    if (this.thresholdSq <= 0)
      return false;

    const dx = cx - this.cameraX;
    const dy = cy - this.cameraY;
    const dz = cz - this.cameraZ;
    const distSq = dx * dx + dy * dy + dz * dz;
    return distSq > radiusSq && radiusSq < this.thresholdSq * distSq;
  }

  /**
   * Conservatively reject an entire AABB subtree using its maximum possible bounding-sphere radius
   * (half-diagonal) and nearest distance from the camera to the box.
   */
  cullsAll(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): boolean {
    const ex = (maxX - minX) * 0.5;
    const ey = (maxY - minY) * 0.5;
    const ez = (maxZ - minZ) * 0.5;
    const radiusSq = ex * ex + ey * ey + ez * ez;

    if (this.minRadiusSq > 0)
      return radiusSq < this.minRadiusSq;

    if (this.thresholdSq <= 0)
      return false;

    const clampedX = this.cameraX < minX ? minX : this.cameraX > maxX ? maxX : this.cameraX;
    const clampedY = this.cameraY < minY ? minY : this.cameraY > maxY ? maxY : this.cameraY;
    const clampedZ = this.cameraZ < minZ ? minZ : this.cameraZ > maxZ ? maxZ : this.cameraZ;
    const dx = clampedX - this.cameraX;
    const dy = clampedY - this.cameraY;
    const dz = clampedZ - this.cameraZ;
    const distSq = dx * dx + dy * dy + dz * dz;
    return distSq > radiusSq && radiusSq < this.thresholdSq * distSq;
  }
}

/**
 * Classify an AABB against packed frustum planes `[nx, ny, nz, d, ...]` where inside satisfies
 * `nx * x + ny * y + nz * z + d >= 0`.
 */
export function classifyAabbFrustum(
  planes: ArrayLike<number>,
  planeCount: number,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): Containment {
  let allInside = true;
  const limit = planeCount * 4;
  for (let i = 0; i < limit; i += 4) {
    const nx = planes[i];
    const ny = planes[i + 1];
    const nz = planes[i + 2];
    const d = planes[i + 3];

    // Positive vertex (farthest along plane normal): if outside, the entire AABB is outside.
    const px = nx >= 0 ? maxX : minX;
    const py = ny >= 0 ? maxY : minY;
    const pz = nz >= 0 ? maxZ : minZ;
    if (nx * px + ny * py + nz * pz + d < 0)
      return Containment.Outside;

    // Negative vertex (nearest along plane normal): if outside, the AABB straddles this plane.
    if (allInside) {
      const qx = nx >= 0 ? minX : maxX;
      const qy = ny >= 0 ? minY : maxY;
      const qz = nz >= 0 ? minZ : maxZ;
      if (nx * qx + ny * qy + nz * qz + d < 0)
        allInside = false;
    }
  }

  return allInside ? Containment.Inside : Containment.Intersects;
}

/**
 * Frustum query with optional conservative subtree size culling.
 * Planes may be in world space or camera-relative space (set `originX/Y/Z` to the camera position
 * when planes are camera-relative while tree AABBs are in world space).
 */
export class FrustumSpatialQuery implements SpatialQuery {
  planes: ArrayLike<number>;
  planeCount: number;
  size: SizeCull;
  originX: number;
  originY: number;
  originZ: number;

  constructor(
    planes: ArrayLike<number>,
    planeCount: number,
    size: SizeCull = SizeCull.disabled(),
    originX = 0,
    originY = 0,
    originZ = 0,
  ) {
    this.planes = planes;
    this.planeCount = planeCount;
    this.size = size;
    this.originX = originX;
    this.originY = originY;
    this.originZ = originZ;
  }

  test(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): Containment {
    return classifyAabbFrustum(
      this.planes,
      this.planeCount,
      minX - this.originX,
      minY - this.originY,
      minZ - this.originZ,
      maxX - this.originX,
      maxY - this.originY,
      maxZ - this.originZ,
    );
  }

  reject(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): boolean {
    return this.size.cullsAll(minX, minY, minZ, maxX, maxY, maxZ);
  }
}

/** Sphere query with optional conservative subtree size culling (e.g. point light shadow culling). */
export class SphereSpatialQuery implements SpatialQuery {
  centerX: number;
  centerY: number;
  centerZ: number;
  radiusSq: number;
  size: SizeCull;

  constructor(centerX: number, centerY: number, centerZ: number, radius: number, size: SizeCull = SizeCull.disabled()) {
    this.centerX = centerX;
    this.centerY = centerY;
    this.centerZ = centerZ;
    this.radiusSq = radius * radius;
    this.size = size;
  }

  test(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): Containment {
    const cx = this.centerX;
    const cy = this.centerY;
    const cz = this.centerZ;
    const nx = cx < minX ? minX : cx > maxX ? maxX : cx;
    const ny = cy < minY ? minY : cy > maxY ? maxY : cy;
    const nz = cz < minZ ? minZ : cz > maxZ ? maxZ : cz;
    const dx = nx - cx;
    const dy = ny - cy;
    const dz = nz - cz;
    if (dx * dx + dy * dy + dz * dz > this.radiusSq)
      return Containment.Outside;

    const fx = Math.max(Math.abs(cx - minX), Math.abs(maxX - cx));
    const fy = Math.max(Math.abs(cy - minY), Math.abs(maxY - cy));
    const fz = Math.max(Math.abs(cz - minZ), Math.abs(maxZ - cz));
    return fx * fx + fy * fy + fz * fz <= this.radiusSq ? Containment.Inside : Containment.Intersects;
  }

  reject(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): boolean {
    return this.size.cullsAll(minX, minY, minZ, maxX, maxY, maxZ);
  }
}

/** Axis-aligned box query with optional conservative subtree size culling. */
export class AabbSpatialQuery implements SpatialQuery {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  size: SizeCull;

  constructor(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, size: SizeCull = SizeCull.disabled()) {
    this.minX = minX;
    this.minY = minY;
    this.minZ = minZ;
    this.maxX = maxX;
    this.maxY = maxY;
    this.maxZ = maxZ;
    this.size = size;
  }

  test(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): Containment {
    if (maxX < this.minX || minX > this.maxX || maxY < this.minY || minY > this.maxY || maxZ < this.minZ || minZ > this.maxZ)
      return Containment.Outside;

    if (minX >= this.minX && maxX <= this.maxX && minY >= this.minY && maxY <= this.maxY && minZ >= this.minZ && maxZ <= this.maxZ)
      return Containment.Inside;

    return Containment.Intersects;
  }

  reject(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): boolean {
    return this.size.cullsAll(minX, minY, minZ, maxX, maxY, maxZ);
  }
}

function surfaceArea(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): number {
  const sx = maxX - minX;
  const sy = maxY - minY;
  const sz = maxZ - minZ;
  return 2.0 * (sx * sy + sy * sz + sz * sx);
}

function containsBox(
  outerMinX: number,
  outerMinY: number,
  outerMinZ: number,
  outerMaxX: number,
  outerMaxY: number,
  outerMaxZ: number,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): boolean {
  return (
    minX >= outerMinX &&
    minY >= outerMinY &&
    minZ >= outerMinZ &&
    maxX <= outerMaxX &&
    maxY <= outerMaxY &&
    maxZ <= outerMaxZ
  );
}

/**
 * Dynamic SAH AABB tree based on Box2D's `b2DynamicTree` / Borealis `SpatialTree`.
 * Leaves carry fat AABBs with shrink hysteresis so slow-moving objects avoid reinsertion churn.
 */
export class SpatialTree {
  private minX: Float64Array;
  private minY: Float64Array;
  private minZ: Float64Array;
  private maxX: Float64Array;
  private maxY: Float64Array;
  private maxZ: Float64Array;
  private parent: Int32Array;
  private child1: Int32Array;
  private child2: Int32Array;
  private heights: Int32Array;
  private leafCounts: Int32Array;
  private items: Int32Array;

  private root = NULL_NODE;
  private freeList = NULL_NODE;
  private _nodeCount = 0;
  private _version = 0;
  private queryStack = new Int32Array(64);

  constructor(initialCapacity = 64) {
    const cap = Math.max(8, initialCapacity);
    this.minX = new Float64Array(cap);
    this.minY = new Float64Array(cap);
    this.minZ = new Float64Array(cap);
    this.maxX = new Float64Array(cap);
    this.maxY = new Float64Array(cap);
    this.maxZ = new Float64Array(cap);
    this.parent = new Int32Array(cap);
    this.child1 = new Int32Array(cap);
    this.child2 = new Int32Array(cap);
    this.heights = new Int32Array(cap);
    this.leafCounts = new Int32Array(cap);
    this.items = new Int32Array(cap);
    this.buildFreeList(0);
  }

  /** Nodes in use (leaves and internal branches). */
  get nodeCount(): number {
    return this._nodeCount;
  }

  /** Increments on every structural mutation or item renumbering; validates {@link mark} buffers. */
  get version(): number {
    return this._version;
  }

  /** Longest path from root to a leaf, or 0 when empty. */
  get height(): number {
    return this.root === NULL_NODE ? 0 : this.heights[this.root];
  }

  /** Current node storage capacity. */
  get capacity(): number {
    return this.parent.length;
  }

  /** Clear all nodes while retaining allocated backing arrays. */
  clear(): void {
    this.root = NULL_NODE;
    this._nodeCount = 0;
    this._version++;
    this.buildFreeList(0);
  }

  /** Add bounds for `item` and return the leaf handle for {@link move} / {@link remove}. */
  add(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, item: number): number {
    const leaf = this.allocateNode();
    const mx = Math.max((maxX - minX) * 0.1, 1.0);
    const my = Math.max((maxY - minY) * 0.1, 1.0);
    const mz = Math.max((maxZ - minZ) * 0.1, 1.0);

    this.minX[leaf] = minX - mx;
    this.minY[leaf] = minY - my;
    this.minZ[leaf] = minZ - mz;
    this.maxX[leaf] = maxX + mx;
    this.maxY[leaf] = maxY + my;
    this.maxZ[leaf] = maxZ + mz;
    this.items[leaf] = item;
    this.insertLeaf(leaf);
    return leaf;
  }

  /** Remove a leaf previously returned by {@link add}. */
  remove(leaf: number): void {
    this.removeLeaf(leaf);
    this.freeNode(leaf);
  }

  /**
   * Reinsert `leaf` if the new bounds escape its fat AABB or the old fat AABB has become oversized
   * (Box2D shrink hysteresis). Returns true when reinserted.
   */
  move(leaf: number, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): boolean {
    const mx = Math.max((maxX - minX) * 0.1, 1.0);
    const my = Math.max((maxY - minY) * 0.1, 1.0);
    const mz = Math.max((maxZ - minZ) * 0.1, 1.0);
    const fatMinX = minX - mx;
    const fatMinY = minY - my;
    const fatMinZ = minZ - mz;
    const fatMaxX = maxX + mx;
    const fatMaxY = maxY + my;
    const fatMaxZ = maxZ + mz;

    const curMinX = this.minX[leaf];
    const curMinY = this.minY[leaf];
    const curMinZ = this.minZ[leaf];
    const curMaxX = this.maxX[leaf];
    const curMaxY = this.maxY[leaf];
    const curMaxZ = this.maxZ[leaf];

    if (
      containsBox(curMinX, curMinY, curMinZ, curMaxX, curMaxY, curMaxZ, minX, minY, minZ, maxX, maxY, maxZ) &&
      containsBox(
        fatMinX - 4.0 * mx,
        fatMinY - 4.0 * my,
        fatMinZ - 4.0 * mz,
        fatMaxX + 4.0 * mx,
        fatMaxY + 4.0 * my,
        fatMaxZ + 4.0 * mz,
        curMinX,
        curMinY,
        curMinZ,
        curMaxX,
        curMaxY,
        curMaxZ,
      )
    ) {
      return false;
    }

    this.removeLeaf(leaf);
    this.minX[leaf] = fatMinX;
    this.minY[leaf] = fatMinY;
    this.minZ[leaf] = fatMinZ;
    this.maxX[leaf] = fatMaxX;
    this.maxY[leaf] = fatMaxY;
    this.maxZ[leaf] = fatMaxZ;
    this.insertLeaf(leaf);
    return true;
  }

  /** Update the item ID stored in a leaf (e.g. after swap-remove renumbering). */
  setItem(leaf: number, item: number): void {
    this.items[leaf] = item;
    this._version++;
  }

  /** Read the item ID stored in a leaf. */
  getItem(leaf: number): number {
    return this.items[leaf];
  }

  /**
   * Mark each node with 1 if its subtree contains at least one leaf whose item `leftOut` keeps
   * (`leftOut[item] === 0` or `item >= leftOut.length`). Pass the returned buffer to {@link queryClassified}
   * while {@link version} is unchanged to prune excluded subtrees in O(1).
   */
  mark(leftOut: Uint8Array, kept?: Uint8Array): Uint8Array {
    const buf = kept && kept.length >= this.parent.length ? kept : new Uint8Array(this.parent.length);
    if (this.root !== NULL_NODE)
      this.markSubtree(this.root, leftOut, buf);
    return buf;
  }

  private markSubtree(index: number, leftOut: Uint8Array, kept: Uint8Array): number {
    const c1 = this.child1[index];
    if (c1 === NULL_NODE) {
      const item = this.items[index];
      const keep = item < 0 || item >= leftOut.length || leftOut[item] === 0 ? 1 : 0;
      kept[index] = keep;
      return keep;
    }

    const k1 = this.markSubtree(c1, leftOut, kept);
    const k2 = this.markSubtree(this.child2[index], leftOut, kept);
    const keep = k1 | k2;
    kept[index] = keep;
    return keep;
  }

  /** Append matching item IDs to `results`. Returns the number of leaves rejected by `query.reject`. */
  query(query: SpatialQuery, results: number[], kept?: Uint8Array | null): number {
    return this.runQuery(query, results, false, kept ?? null);
  }

  /**
   * Append `(item << 1) | inside` to `results`, where bit 0 (`inside = 1`) guarantees the item's exact bounds
   * are fully inside the query volume (callers can skip per-object plane tests!).
   * Returns the number of leaves rejected by `query.reject`.
   */
  queryClassified(query: SpatialQuery, results: number[], kept?: Uint8Array | null): number {
    return this.runQuery(query, results, true, kept ?? null);
  }

  private runQuery(query: SpatialQuery, results: number[], classified: boolean, kept: Uint8Array | null): number {
    if (this.root === NULL_NODE)
      return 0;

    const needed = this.height + 2;
    if (this.queryStack.length < needed)
      this.queryStack = new Int32Array(Math.max(64, needed * 2));

    const stack = this.queryStack;
    const minX = this.minX;
    const minY = this.minY;
    const minZ = this.minZ;
    const maxX = this.maxX;
    const maxY = this.maxY;
    const maxZ = this.maxZ;
    const child1 = this.child1;
    const child2 = this.child2;
    const leafCounts = this.leafCounts;
    const items = this.items;

    let rejected = 0;
    let sp = 1;
    stack[0] = this.root << 1;

    while (sp > 0) {
      const entry = stack[--sp];
      const index = entry >> 1;
      if (kept !== null && kept[index] === 0)
        continue;

      const x0 = minX[index];
      const y0 = minY[index];
      const z0 = minZ[index];
      const x1 = maxX[index];
      const y1 = maxY[index];
      const z1 = maxZ[index];

      let inside = (entry & 1) !== 0;
      if (!inside) {
        const containment = query.test(x0, y0, z0, x1, y1, z1);
        if (containment === Containment.Outside)
          continue;
        inside = containment === Containment.Inside;
      }

      if (query.reject(x0, y0, z0, x1, y1, z1)) {
        rejected += leafCounts[index];
        continue;
      }

      const c1 = child1[index];
      if (c1 === NULL_NODE) {
        results.push(classified ? (items[index] << 1) | (inside ? 1 : 0) : items[index]);
        continue;
      }

      const flag = inside ? 1 : 0;
      stack[sp++] = (c1 << 1) | flag;
      stack[sp++] = (child2[index] << 1) | flag;
    }

    return rejected;
  }

  private buildFreeList(from: number): void {
    const len = this.parent.length;
    for (let i = from; i < len - 1; i++) {
      this.parent[i] = i + 1;
      this.heights[i] = -1;
    }

    this.parent[len - 1] = NULL_NODE;
    this.heights[len - 1] = -1;
    this.freeList = from;
  }

  private allocateNode(): number {
    if (this.freeList === NULL_NODE) {
      const oldCap = this.parent.length;
      const newCap = oldCap * 2;
      this.minX = growF64(this.minX, newCap);
      this.minY = growF64(this.minY, newCap);
      this.minZ = growF64(this.minZ, newCap);
      this.maxX = growF64(this.maxX, newCap);
      this.maxY = growF64(this.maxY, newCap);
      this.maxZ = growF64(this.maxZ, newCap);
      this.parent = growI32(this.parent, newCap);
      this.child1 = growI32(this.child1, newCap);
      this.child2 = growI32(this.child2, newCap);
      this.heights = growI32(this.heights, newCap);
      this.leafCounts = growI32(this.leafCounts, newCap);
      this.items = growI32(this.items, newCap);
      this.buildFreeList(oldCap);
    }

    const id = this.freeList;
    this.freeList = this.parent[id];
    this.parent[id] = NULL_NODE;
    this.child1[id] = NULL_NODE;
    this.child2[id] = NULL_NODE;
    this.heights[id] = 0;
    this.leafCounts[id] = 1;
    this.items[id] = NULL_NODE;
    this._nodeCount++;
    return id;
  }

  private freeNode(id: number): void {
    this.parent[id] = this.freeList;
    this.heights[id] = -1;
    this.freeList = id;
    this._nodeCount--;
  }

  private insertLeaf(leaf: number): void {
    this._version++;
    if (this.root === NULL_NODE) {
      this.root = leaf;
      this.parent[leaf] = NULL_NODE;
      return;
    }

    const lMinX = this.minX[leaf];
    const lMinY = this.minY[leaf];
    const lMinZ = this.minZ[leaf];
    const lMaxX = this.maxX[leaf];
    const lMaxY = this.maxY[leaf];
    const lMaxZ = this.maxZ[leaf];

    let index = this.root;
    while (this.child1[index] !== NULL_NODE) {
      const c1 = this.child1[index];
      const c2 = this.child2[index];

      const area = surfaceArea(this.minX[index], this.minY[index], this.minZ[index], this.maxX[index], this.maxY[index], this.maxZ[index]);
      const combinedArea = surfaceArea(
        Math.min(this.minX[index], lMinX),
        Math.min(this.minY[index], lMinY),
        Math.min(this.minZ[index], lMinZ),
        Math.max(this.maxX[index], lMaxX),
        Math.max(this.maxY[index], lMaxY),
        Math.max(this.maxZ[index], lMaxZ),
      );

      const cost = 2.0 * combinedArea;
      const inheritance = 2.0 * (combinedArea - area);

      const cost1 = this.childCost(c1, lMinX, lMinY, lMinZ, lMaxX, lMaxY, lMaxZ) + inheritance;
      const cost2 = this.childCost(c2, lMinX, lMinY, lMinZ, lMaxX, lMaxY, lMaxZ) + inheritance;

      if (cost < cost1 && cost < cost2)
        break;

      index = cost1 < cost2 ? c1 : c2;
    }

    const sibling = index;
    const oldParent = this.parent[sibling];
    const newParent = this.allocateNode();

    this.parent[newParent] = oldParent;
    this.minX[newParent] = Math.min(lMinX, this.minX[sibling]);
    this.minY[newParent] = Math.min(lMinY, this.minY[sibling]);
    this.minZ[newParent] = Math.min(lMinZ, this.minZ[sibling]);
    this.maxX[newParent] = Math.max(lMaxX, this.maxX[sibling]);
    this.maxY[newParent] = Math.max(lMaxY, this.maxY[sibling]);
    this.maxZ[newParent] = Math.max(lMaxZ, this.maxZ[sibling]);
    this.heights[newParent] = this.heights[sibling] + 1;
    this.child1[newParent] = sibling;
    this.child2[newParent] = leaf;

    if (oldParent !== NULL_NODE) {
      if (this.child1[oldParent] === sibling)
        this.child1[oldParent] = newParent;
      else
        this.child2[oldParent] = newParent;
    } else {
      this.root = newParent;
    }

    this.parent[sibling] = newParent;
    this.parent[leaf] = newParent;
    this.refit(this.parent[leaf]);
  }

  private childCost(child: number, lMinX: number, lMinY: number, lMinZ: number, lMaxX: number, lMaxY: number, lMaxZ: number): number {
    const combined = surfaceArea(
      Math.min(this.minX[child], lMinX),
      Math.min(this.minY[child], lMinY),
      Math.min(this.minZ[child], lMinZ),
      Math.max(this.maxX[child], lMaxX),
      Math.max(this.maxY[child], lMaxY),
      Math.max(this.maxZ[child], lMaxZ),
    );
    if (this.child1[child] === NULL_NODE)
      return combined;

    return combined - surfaceArea(this.minX[child], this.minY[child], this.minZ[child], this.maxX[child], this.maxY[child], this.maxZ[child]);
  }

  private removeLeaf(leaf: number): void {
    this._version++;
    if (leaf === this.root) {
      this.root = NULL_NODE;
      return;
    }

    const parent = this.parent[leaf];
    const grandParent = this.parent[parent];
    const sibling = this.child1[parent] === leaf ? this.child2[parent] : this.child1[parent];

    if (grandParent !== NULL_NODE) {
      if (this.child1[grandParent] === parent)
        this.child1[grandParent] = sibling;
      else
        this.child2[grandParent] = sibling;

      this.parent[sibling] = grandParent;
      this.freeNode(parent);
      this.refit(grandParent);
    } else {
      this.root = sibling;
      this.parent[sibling] = NULL_NODE;
      this.freeNode(parent);
    }
  }

  private refit(index: number): void {
    while (index !== NULL_NODE) {
      index = this.balance(index);

      const c1 = this.child1[index];
      const c2 = this.child2[index];

      this.heights[index] = 1 + Math.max(this.heights[c1], this.heights[c2]);
      this.leafCounts[index] = this.leafCounts[c1] + this.leafCounts[c2];
      this.minX[index] = Math.min(this.minX[c1], this.minX[c2]);
      this.minY[index] = Math.min(this.minY[c1], this.minY[c2]);
      this.minZ[index] = Math.min(this.minZ[c1], this.minZ[c2]);
      this.maxX[index] = Math.max(this.maxX[c1], this.maxX[c2]);
      this.maxY[index] = Math.max(this.maxY[c1], this.maxY[c2]);
      this.maxZ[index] = Math.max(this.maxZ[c1], this.maxZ[c2]);

      index = this.parent[index];
    }
  }

  private balance(iA: number): number {
    if (this.child1[iA] === NULL_NODE || this.heights[iA] < 2)
      return iA;

    const iB = this.child1[iA];
    const iC = this.child2[iA];
    const bal = this.heights[iC] - this.heights[iB];

    if (bal > 1)
      return this.rotate(iA, iC, iB, true);
    if (bal < -1)
      return this.rotate(iA, iB, iC, false);
    return iA;
  }

  private rotate(iA: number, iUp: number, iKeep: number, upWasChild2: boolean): number {
    const iF = this.child1[iUp];
    const iG = this.child2[iUp];

    this.child1[iUp] = iA;
    this.parent[iUp] = this.parent[iA];
    this.parent[iA] = iUp;

    const upParent = this.parent[iUp];
    if (upParent !== NULL_NODE) {
      if (this.child1[upParent] === iA)
        this.child1[upParent] = iUp;
      else
        this.child2[upParent] = iUp;
    } else {
      this.root = iUp;
    }

    const tallF = this.heights[iF] > this.heights[iG];
    const iStay = tallF ? iF : iG;
    const iMove = tallF ? iG : iF;

    this.child2[iUp] = iStay;
    if (upWasChild2)
      this.child2[iA] = iMove;
    else
      this.child1[iA] = iMove;
    this.parent[iMove] = iA;

    this.minX[iA] = Math.min(this.minX[iKeep], this.minX[iMove]);
    this.minY[iA] = Math.min(this.minY[iKeep], this.minY[iMove]);
    this.minZ[iA] = Math.min(this.minZ[iKeep], this.minZ[iMove]);
    this.maxX[iA] = Math.max(this.maxX[iKeep], this.maxX[iMove]);
    this.maxY[iA] = Math.max(this.maxY[iKeep], this.maxY[iMove]);
    this.maxZ[iA] = Math.max(this.maxZ[iKeep], this.maxZ[iMove]);
    this.heights[iA] = 1 + Math.max(this.heights[iKeep], this.heights[iMove]);
    this.leafCounts[iA] = this.leafCounts[iKeep] + this.leafCounts[iMove];

    return iUp;
  }

  /** Validate parent links, heights, leaf counts, and enclosing bounds (for tests). */
  validate(): void {
    if (this.root === NULL_NODE) {
      if (this._nodeCount !== 0)
        throw new Error("Empty tree has live nodes");
      return;
    }

    if (this.parent[this.root] !== NULL_NODE)
      throw new Error("Root has a parent");

    if (2 * this.validateNode(this.root) - 1 !== this._nodeCount)
      throw new Error("Tree has unreachable nodes");
  }

  private validateNode(index: number): number {
    const c1 = this.child1[index];
    if (c1 === NULL_NODE) {
      if (this.heights[index] !== 0)
        throw new Error(`Leaf ${index} has height ${this.heights[index]}`);
      if (this.leafCounts[index] !== 1 || this.child2[index] !== NULL_NODE)
        throw new Error(`Leaf ${index} has invalid children`);
      return 1;
    }

    const c2 = this.child2[index];
    if (this.parent[c1] !== index || this.parent[c2] !== index)
      throw new Error(`Node ${index} children do not point back`);

    const expectedHeight = 1 + Math.max(this.heights[c1], this.heights[c2]);
    if (this.heights[index] !== expectedHeight)
      throw new Error(`Node ${index} height ${this.heights[index]} != ${expectedHeight}`);

    if (this.leafCounts[index] !== this.leafCounts[c1] + this.leafCounts[c2])
      throw new Error(`Node ${index} has wrong leaf count`);

    if (
      Math.min(this.minX[c1], this.minX[c2]) !== this.minX[index] ||
      Math.min(this.minY[c1], this.minY[c2]) !== this.minY[index] ||
      Math.min(this.minZ[c1], this.minZ[c2]) !== this.minZ[index] ||
      Math.max(this.maxX[c1], this.maxX[c2]) !== this.maxX[index] ||
      Math.max(this.maxY[c1], this.maxY[c2]) !== this.maxY[index] ||
      Math.max(this.maxZ[c1], this.maxZ[c2]) !== this.maxZ[index]
    ) {
      throw new Error(`Node ${index} bounds do not fit children`);
    }

    return this.validateNode(c1) + this.validateNode(c2);
  }
}

function growF64(src: Float64Array, size: number): Float64Array {
  const dst = new Float64Array(size);
  dst.set(src);
  return dst;
}

function growI32(src: Int32Array, size: number): Int32Array {
  const dst = new Int32Array(size);
  dst.set(src);
  return dst;
}

/** Handle into a {@link SpatialIndex} pairing the tree partition with its leaf index. */
export interface SpatialHandle {
  isStatic: boolean;
  leaf: number;
}

/**
 * Dual static/dynamic spatial index. Separating static geometry (asteroids, stations) from dynamic
 * geometry (ships, drones) keeps the static tree untouched and balanced while dynamic leaves churn.
 */
export class SpatialIndex {
  readonly staticTree: SpatialTree;
  readonly dynamicTree: SpatialTree;

  constructor(staticCapacity = 64, dynamicCapacity = 64) {
    this.staticTree = new SpatialTree(staticCapacity);
    this.dynamicTree = new SpatialTree(dynamicCapacity);
  }

  add(item: number, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, isStatic: boolean): SpatialHandle {
    const tree = isStatic ? this.staticTree : this.dynamicTree;
    return { isStatic, leaf: tree.add(minX, minY, minZ, maxX, maxY, maxZ, item) };
  }

  move(handle: SpatialHandle, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): boolean {
    const tree = handle.isStatic ? this.staticTree : this.dynamicTree;
    return tree.move(handle.leaf, minX, minY, minZ, maxX, maxY, maxZ);
  }

  remove(handle: SpatialHandle): void {
    const tree = handle.isStatic ? this.staticTree : this.dynamicTree;
    tree.remove(handle.leaf);
  }

  /** Migrate an item between static and dynamic trees without losing its item ID. */
  setStatic(handle: SpatialHandle, isStatic: boolean, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): SpatialHandle {
    if (handle.isStatic === isStatic) {
      this.move(handle, minX, minY, minZ, maxX, maxY, maxZ);
      return handle;
    }

    const oldTree = handle.isStatic ? this.staticTree : this.dynamicTree;
    const item = oldTree.getItem(handle.leaf);
    oldTree.remove(handle.leaf);
    handle.isStatic = isStatic;
    handle.leaf = (isStatic ? this.staticTree : this.dynamicTree).add(minX, minY, minZ, maxX, maxY, maxZ, item);
    return handle;
  }

  /** Query both static and dynamic trees, appending `(item << 1) | inside` to `results`. */
  queryClassified(query: SpatialQuery, results: number[]): number {
    return this.staticTree.queryClassified(query, results) + this.dynamicTree.queryClassified(query, results);
  }

  /** Query both static and dynamic trees, appending raw item IDs to `results`. */
  query(query: SpatialQuery, results: number[]): number {
    return this.staticTree.query(query, results) + this.dynamicTree.query(query, results);
  }

  clear(): void {
    this.staticTree.clear();
    this.dynamicTree.clear();
  }
}
